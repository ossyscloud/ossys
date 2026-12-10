#!/bin/sh
# Installs the pinned Binaryen (wasm-opt, used for the Asyncify pass that makes fork work)
# into the directory given as $1. Bumping the version is its own change, with test results.
set -eu

VERSION=133
dest="${1:?usage: install.sh <directory>}"
[ -x "$dest/bin/wasm-opt" ] && [ "$(cat "$dest/.version" 2>/dev/null)" = "$VERSION" ] && exit 0

case "$(uname -m)" in
  x86_64)        ARCH=x86_64;  SHA256=2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489 ;;
  aarch64|arm64) ARCH=aarch64; SHA256=89c07ea56faf38d0fbecf36ca8ec0721756716185f265b568e133d427f299bf8 ;;
  *) echo "binaryen: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac

tmp="$(mktemp)"
curl -fsSL -o "$tmp" "https://github.com/WebAssembly/binaryen/releases/download/version_${VERSION}/binaryen-version_${VERSION}-${ARCH}-linux.tar.gz"
echo "${SHA256}  $tmp" | sha256sum -c - >/dev/null
rm -rf "$dest"
mkdir -p "$dest"
tar -xzf "$tmp" -C "$dest" --strip-components=1
rm "$tmp"
echo "$VERSION" > "$dest/.version"
