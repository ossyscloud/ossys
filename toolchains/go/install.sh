#!/bin/sh
# Installs the pinned Go (it builds tools/ossys-helper, for Windows and Linux, and nothing else of OSSys) into the
# directory given as $1. Bumping the version is its own change, with test results.
set -eu

VERSION=1.27.5
dest="${1:?usage: install.sh <directory>}"
[ -x "$dest/bin/go" ] && [ "$(cat "$dest/.version" 2>/dev/null)" = "$VERSION" ] && exit 0

case "$(uname -m)" in
  x86_64)        ARCH=amd64; SHA256=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91 ;;
  aarch64|arm64) ARCH=arm64; SHA256=6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb ;;
  *) echo "go: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac

tmp="$(mktemp)"
curl -fsSL -o "$tmp" "https://go.dev/dl/go${VERSION}.linux-${ARCH}.tar.gz"
echo "${SHA256}  $tmp" | sha256sum -c - >/dev/null
rm -rf "$dest"
mkdir -p "$dest"
tar -xzf "$tmp" -C "$dest" --strip-components=1
rm "$tmp"
echo "$VERSION" > "$dest/.version"
