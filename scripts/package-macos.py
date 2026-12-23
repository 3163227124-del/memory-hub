"""Create offline macOS application bundles from the verified portable build.
Requires Python >=3.11 and Pillow. Consumes the native launchers from the macOS build.
"""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import plistlib
import stat
import subprocess
import tarfile
import tempfile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
VERSION = '24.24.0'
# https://nodejs.org/dist/v24.24.0/SHASUMS256.txt
DIGESTS = {
    'arm64': 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
    'x64': '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272',
}
CONTENTS = 'Memory Hub.app/Contents/'
APP = CONTENTS+'Resources/app/'
START = b'''#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
exec "$PWD/runtime/node" "$PWD/scripts/launch.mjs"
'''


def sha(data):
    return hashlib.sha256(data).hexdigest()


def runtime(arch):
    base = f'node-v{VERSION}-darwin-{arch}'
    cache = ROOT / '.test-mac-runtime'
    cache.mkdir(exist_ok=True)
    source = cache / (base+'.tar.gz')
    if not source.exists() or sha(source.read_bytes()) != DIGESTS[arch]:
        url = f'https://nodejs.org/dist/v{VERSION}/{source.name}'
        # Keep the same networking and CA stack as the Windows packaging job.
        payload = subprocess.check_output(['node','--input-type=module','-e',
            'const res=await fetch(process.argv[1],{signal:AbortSignal.timeout(150000),redirect:"error"});'
            'if(!res.ok)throw Error(String(res.status));process.stdout.write(Buffer.from(await res.arrayBuffer()))',url], timeout=160)
        if sha(payload) != DIGESTS[arch]:
            raise ValueError(f'Node for {arch} does not match its published digest')
        source.write_bytes(payload)
    with tarfile.open(source, 'r:gz') as tf:
        exe = tf.extractfile(base+'/bin/node').read()
        license_file = tf.extractfile(base+'/LICENSE').read()
    assert exe[:4]==b'\xcf\xfa\xed\xfe' and len(exe)>30_000_000
    assert int.from_bytes(exe[4:8], 'little')=={'arm64':0x0100000c,'x64':0x01000007}[arch]
    assert b'Permission is hereby granted' in license_file
    print('Verified Node.js', VERSION, arch, 'archive digest, Mach-O CPU and license', flush=True)
    return exe,license_file


def build(arch, exe, license_file):
    target = ROOT / f'Memory-Hub-macOS-{arch}.zip'
    package = json.loads((ROOT/'package.json').read_text(encoding='utf8'))
    info = dict(CFBundleIdentifier='app.memoryhub.desktop', CFBundleName='Memory Hub', CFBundleDisplayName='Memory Hub',
                CFBundleExecutable='MemoryHub', CFBundlePackageType='APPL', CFBundleIconFile='MemoryHub.icns',
                CFBundleShortVersionString=package['version'], CFBundleVersion=package['version'],
                LSMinimumSystemVersion='13.5', NSLocalNetworkUsageDescription='同步已批准设备之间的项目记忆。')
    launcher = (ROOT/'.test-mac-runtime'/('MemoryHub-'+arch)).read_bytes()
    assert launcher[:8] == exe[:8] and len(launcher) > 50000, 'Native launcher architecture mismatch'
    icon=io.BytesIO()
    with Image.open(ROOT/'design/Memory-Hub.png') as im:
        im.convert('RGBA').save(icon,format='ICNS')
    with tempfile.TemporaryDirectory(dir=ROOT,prefix='.test-mac-build-') as temp:
        out = Path(temp)/target.name
        manifest={}
        with ZipFile(out,'w',compression=ZIP_DEFLATED,compresslevel=6) as z:
            def write(name, contents, executable=False):
                assert name not in manifest and not name.startswith('/') and '..' not in PurePosixPath(name).parts
                f=ZipInfo(name)
                f.create_system=3
                f.external_attr=(stat.S_IFREG | (0o755 if executable else 0o644))<<16
                f.compress_type=ZIP_DEFLATED
                z.writestr(f,contents)
                manifest[name]=sha(contents)
            write(CONTENTS+'Info.plist',plistlib.dumps(info))
            write(CONTENTS+'MacOS/MemoryHub',launcher,True)
            write(CONTENTS+'Resources/MemoryHub.icns',icon.getvalue())
            write(APP+'Start Memory Hub.command',START,True)
            write(APP+'runtime/node',exe,True)
            write(APP+'runtime/LICENSE.txt',license_file)
            with ZipFile(ROOT/'Memory-Hub-Windows-x64.zip') as win:
                checks=win.read('Memory-Hub/SHA256SUMS.txt').decode().splitlines()
                for row in checks:
                    expected, name = row.split('  ',1)
                    if name.startswith(('runtime/','webview2/','Memory Hub.exe')) or name.endswith('.cmd'): continue
                    assert not name.startswith(('data/','.git/')) and not name.endswith(('.node','.dll','.exe','.db','.pem','.key'))
                    data=win.read('Memory-Hub/'+name)
                    assert sha(data)==expected and sha((ROOT/name).read_bytes())==expected, name
                    write(APP+name,data)
            assert all(APP+name in manifest for name in ('server/index.mjs','server/mcp.ts','scripts/launch.mjs',
                'server/continuity.mjs','server/peers.mjs','node_modules/express/package.json','dist/index.html','dist/tape.webp'))
            sums=''.join(f'{digest}  {name}\n' for name,digest in sorted(manifest.items()))
            write('SHA256SUMS.txt',sums.encode('utf8'))
        with ZipFile(out) as z:
            assert len(z.namelist())==len(manifest)
            for name,digest in manifest.items():
                assert sha(z.read(name))==digest,name
            for entry in (CONTENTS+'MacOS/MemoryHub',APP+'runtime/node',APP+'Start Memory Hub.command'):
                assert z.getinfo(entry).external_attr>>16 & 0o111==0o111
            assert plistlib.loads(z.read(CONTENTS+'Info.plist'))==info
            assert z.read(CONTENTS+'Resources/MemoryHub.icns').startswith(b'icns')
        os.replace(out,target)
        print(target.name,target.stat().st_size,len(manifest)-1,'files verified',sha(target.read_bytes()),flush=True)


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--arch',choices=[*DIGESTS,'both'],default='both')
    parser.add_argument('--fetch-only',action='store_true')
    args=parser.parse_args()
    for cpu in DIGESTS if args.arch=='both' else [args.arch]:
        binary,license_data=runtime(cpu)
        if not args.fetch_only:
            build(cpu,binary,license_data)
