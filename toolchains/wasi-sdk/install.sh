#!/bin/sh
# Installs the pinned wasi-sdk into the directory given as $1 (/opt/wasi-sdk if none is given). Run by
# scripts/setup-dev.sh.
# Bumping the version is its own change, with test results.
set -eu

VERSION=34.0
dest="${1:-/opt/wasi-sdk}"
TAG=wasi-sdk-34

case "$(uname -m)" in
  x86_64)        ARCH=x86_64; SHA256=b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4 ;;
  aarch64|arm64) ARCH=arm64;  SHA256=f7e243dff54d60bcc576e94d6166b69f410f2500ae4a9ceef34315be10e77971 ;;
  *) echo "wasi-sdk: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac

[ -x "$dest/bin/clang" ] && [ "$(cat "$dest/.version" 2>/dev/null)" = "$VERSION" ] && exit 0

tmp="$(mktemp)"
curl -fsSL -o "$tmp" \
  "https://github.com/WebAssembly/wasi-sdk/releases/download/${TAG}/wasi-sdk-${VERSION}-${ARCH}-linux.tar.gz"
echo "${SHA256}  $tmp" | sha256sum -c -
rm -rf "$dest"
mkdir -p "$dest"
tar -xzf "$tmp" -C "$dest" --strip-components=1
rm "$tmp"
echo "$VERSION" > "$dest/.version"
