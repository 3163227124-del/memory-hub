#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SOURCE="$SCRIPT_DIR/MemoryHubApp.swift"
ARCH="universal"
MIN_OS="13.5"
OUT_PATH="$SCRIPT_DIR/build/MemoryHub"

usage() {
  echo "Usage: $0 [--arch arm64|x64|universal] [--out <path>] [--min-os <version>]" >&2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --arch)
      [ "$#" -ge 2 ] || { usage; exit 1; }
      ARCH="$2"
      shift 2
      ;;
    --out)
      [ "$#" -ge 2 ] || { usage; exit 1; }
      OUT_PATH="$2"
      shift 2
      ;;
    --min-os)
      [ "$#" -ge 2 ] || { usage; exit 1; }
      MIN_OS="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
done

if [ "$(uname -s)" != "Darwin" ]; then
  echo "This script must run on macOS with Xcode Command Line Tools." >&2
  exit 1
fi

if [ ! -f "$SOURCE" ]; then
  echo "Missing Swift source: $SOURCE" >&2
  exit 1
fi

if command -v xcrun >/dev/null 2>&1; then
  SWIFTC=$(xcrun --find swiftc)
  SDK_PATH=$(xcrun --show-sdk-path --sdk macosx)
else
  SWIFTC=$(command -v swiftc || true)
  SDK_PATH=""
fi

if [ -z "$SWIFTC" ] || [ ! -x "$SWIFTC" ]; then
  echo "swiftc not found. Install Xcode Command Line Tools." >&2
  exit 1
fi

OUT_DIR=$(dirname -- "$OUT_PATH")
mkdir -p "$OUT_DIR"

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/memory-hub-mac-build.XXXXXX")
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

compile_slice() {
  slice_arch="$1"
  slice_triple="$2"
  slice_out="$3"

  if [ -n "$SDK_PATH" ]; then
    "$SWIFTC" \
      -swift-version 5 \
      -O \
      -whole-module-optimization \
      -sdk "$SDK_PATH" \
      -target "$slice_triple" \
      -framework Cocoa \
      -framework WebKit \
      -o "$slice_out" \
      "$SOURCE"
  else
    "$SWIFTC" \
      -swift-version 5 \
      -O \
      -whole-module-optimization \
      -target "$slice_triple" \
      -framework Cocoa \
      -framework WebKit \
      -o "$slice_out" \
      "$SOURCE"
  fi
  echo "Compiled $slice_arch ($slice_triple)"
}

case "$ARCH" in
  arm64)
    compile_slice "arm64" "arm64-apple-macos${MIN_OS}" "$OUT_PATH"
    ;;
  x64|x86_64)
    compile_slice "x86_64" "x86_64-apple-macos${MIN_OS}" "$OUT_PATH"
    ;;
  universal)
    ARM_BIN="$TMP_DIR/MemoryHub-arm64"
    X64_BIN="$TMP_DIR/MemoryHub-x86_64"
    compile_slice "arm64" "arm64-apple-macos${MIN_OS}" "$ARM_BIN"
    compile_slice "x86_64" "x86_64-apple-macos${MIN_OS}" "$X64_BIN"
    if command -v xcrun >/dev/null 2>&1; then
      xcrun lipo -create -output "$OUT_PATH" "$ARM_BIN" "$X64_BIN"
    else
      lipo -create -output "$OUT_PATH" "$ARM_BIN" "$X64_BIN"
    fi
    ;;
  *)
    echo "Unsupported architecture: $ARCH (expected arm64, x64, or universal)" >&2
    exit 1
    ;;
esac

chmod 755 "$OUT_PATH"
echo "Built: $OUT_PATH"
if command -v lipo >/dev/null 2>&1; then
  lipo -info "$OUT_PATH"
fi
if command -v vtool >/dev/null 2>&1; then
  vtool -show-build "$OUT_PATH" | head -n 20 || true
elif command -v otool >/dev/null 2>&1; then
  otool -l "$OUT_PATH" | grep -A 5 -E "LC_BUILD_VERSION|LC_VERSION_MIN_MACOSX" || true
fi
