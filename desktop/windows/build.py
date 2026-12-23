"""Build Memory Hub.exe (x64, .NET Framework 4.x WinForms + WebView2) into .test-windows-app/."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.request
from zipfile import ZipFile


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
LOCK_FILE = SCRIPT_DIR / "webview2.lock.json"
APP_CONFIG = SCRIPT_DIR / "App.config"
APP_MANIFEST = SCRIPT_DIR / "app.manifest"
ICON_FILE = REPO_ROOT / "web" / "public" / "Memory-Hub.ico"
DEFAULT_OUTPUT_DIR = REPO_ROOT / ".test-windows-app"
DEFAULT_NUGET_CACHE = REPO_ROOT / ".test-windows-nuget"
EXE_NAME = "Memory Hub.exe"
CONFIG_NAME = "Memory Hub.exe.config"


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha512_b64(data):
    return base64.b64encode(hashlib.sha512(data).digest()).decode("ascii")


def verify_nupkg(path, lock):
    if not path.is_file():
        return False
    data = path.read_bytes()
    return (
        len(data) == lock["size"]
        and sha512_b64(data) == lock["sha512"]
        and sha256_bytes(data) == lock["sha256"]
    )


def ensure_nupkg(cache_dir, lock):
    cache_dir.mkdir(parents=True, exist_ok=True)
    filename = f"{lock['id'].lower()}.{lock['version']}.nupkg"
    nupkg_path = cache_dir / filename
    if verify_nupkg(nupkg_path, lock):
        return nupkg_path
    if nupkg_path.exists():
        print(f"Cached package failed verification, re-downloading: {nupkg_path}", flush=True)
        nupkg_path.unlink()

    print(f"Downloading {lock['id']} {lock['version']} into {cache_dir}", flush=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".download-", suffix=".nupkg", dir=str(cache_dir))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            with urllib.request.urlopen(lock["url"], timeout=120) as response:
                shutil.copyfileobj(response, handle)
        if not verify_nupkg(tmp_path, lock):
            raise RuntimeError("Downloaded NuGet package failed locked size/SHA-512/SHA-256 verification")
        os.replace(str(tmp_path), str(nupkg_path))
    finally:
        if tmp_path.exists():
            tmp_path.unlink()
    return nupkg_path


def extract_locked_files(nupkg_path, lock, output_dir):
    extracted = {}
    with ZipFile(nupkg_path, "r") as archive:
        for entry in lock["files"]:
            data = archive.read(entry["source"])
            if len(data) != entry["size"] or sha256_bytes(data) != entry["sha256"]:
                raise RuntimeError(f"Package member failed verification: {entry['source']}")
            target_path = output_dir / entry["target"]
            target_path.parent.mkdir(parents=True, exist_ok=True)
            target_path.write_bytes(data)
            extracted[entry["target"]] = target_path
    return extracted


def find_csc():
    windir = Path(os.environ.get("WINDIR", r"C:\Windows"))
    framework_dir = windir / "Microsoft.NET" / "Framework64"
    candidates = sorted(framework_dir.glob("v4*/csc.exe"), reverse=True)
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    raise RuntimeError(f"Could not find .NET Framework 4.x x64 csc.exe under {framework_dir}")


def inspect_pe(exe_path):
    data = exe_path.read_bytes()
    if data[:2] != b"MZ":
        raise RuntimeError(f"Output is not a valid PE executable: {exe_path}")
    pe_offset = struct.unpack_from("<I", data, 0x3C)[0]
    if data[pe_offset : pe_offset + 4] != b"PE\x00\x00":
        raise RuntimeError(f"Missing PE signature: {exe_path}")
    machine = struct.unpack_from("<H", data, pe_offset + 4)[0]
    optional_offset = pe_offset + 24
    optional_magic = struct.unpack_from("<H", data, optional_offset)[0]
    subsystem = struct.unpack_from("<H", data, optional_offset + 68)[0]
    if machine != 0x8664:
        raise RuntimeError(f"Expected x64 PE machine (0x8664), got {hex(machine)}")
    if optional_magic != 0x20B:
        raise RuntimeError(f"Expected PE32+ header (0x20B), got {hex(optional_magic)}")
    if subsystem != 2:
        raise RuntimeError(f"Expected Windows GUI subsystem (2), got {subsystem}")


def build(output_dir, cache_dir):
    if not ICON_FILE.is_file():
        raise RuntimeError(f"Missing icon file: {ICON_FILE}")
    if not LOCK_FILE.is_file():
        raise RuntimeError(f"Missing lock file: {LOCK_FILE}")

    lock = json.loads(LOCK_FILE.read_text(encoding="utf-8"))
    nupkg_path = ensure_nupkg(cache_dir, lock)
    output_dir.mkdir(parents=True, exist_ok=True)
    extracted = extract_locked_files(nupkg_path, lock, output_dir)

    config_path = output_dir / CONFIG_NAME
    shutil.copy2(str(APP_CONFIG), str(config_path))

    csc = find_csc()
    sources = sorted(str(path) for path in SCRIPT_DIR.glob("*.cs"))
    if not sources:
        raise RuntimeError(f"No C# source files found in {SCRIPT_DIR}")

    exe_path = output_dir / EXE_NAME
    core_dll = extracted["webview2/Microsoft.Web.WebView2.Core.dll"]
    winforms_dll = extracted["webview2/Microsoft.Web.WebView2.WinForms.dll"]

    command = [
        str(csc),
        "/nologo",
        "/target:winexe",
        "/platform:x64",
        "/optimize+",
        "/warn:4",
        "/utf8output",
        "/langversion:5",
        f"/win32icon:{ICON_FILE}",
        f"/win32manifest:{APP_MANIFEST}",
        f"/out:{exe_path}",
        "/r:System.dll",
        "/r:System.Core.dll",
        "/r:System.Drawing.dll",
        "/r:System.Windows.Forms.dll",
        f"/r:{core_dll}",
        f"/r:{winforms_dll}",
        *sources,
    ]
    result = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if result.stdout.strip():
        print(result.stdout.strip())
    if result.stderr.strip():
        print(result.stderr.strip(), file=sys.stderr)
    if result.returncode != 0:
        raise RuntimeError(f"csc.exe failed with exit code {result.returncode}")

    inspect_pe(exe_path)
    artifacts = [EXE_NAME, CONFIG_NAME, *sorted(extracted.keys())]
    print(f"Built {exe_path} ({exe_path.stat().st_size} bytes)")
    print(f"NuGet cache: {nupkg_path}")
    print("Packaging files:")
    for rel in artifacts:
        full = output_dir / rel
        print(f"  {rel} ({full.stat().st_size} bytes, sha256={sha256_bytes(full.read_bytes())})")


def main():
    parser = argparse.ArgumentParser(description="Build Memory Hub Windows x64 native shell")
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR)
    parser.add_argument("--nuget-cache", type=Path, default=DEFAULT_NUGET_CACHE)
    args = parser.parse_args()
    build(args.output_dir.resolve(), args.nuget_cache.resolve())


if __name__ == "__main__":
    main()
