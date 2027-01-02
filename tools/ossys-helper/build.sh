#!/bin/sh
# Builds OSSys Helper into .cache/helper: for Windows 11 (OSSysHelper.exe) and for Linux (ossys-helper). Run in the dev container.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
out="$here/../../.cache/helper"
mkdir -p "$out"
flags="-s -w -buildid= -X main.version=$(cat "$here/version") -X main.release=$(sed -n 's/^OSSys \([0-9]*\.[0-9]*\).*/\1/p' "$here/../../packages/image/root/sys/version")"
"$here/go.sh" vet ./...
GOOS=windows GOARCH=amd64 "$here/go.sh" vet ./...
GOOS=linux "$here/go.sh" build -trimpath -buildvcs=false -ldflags "$flags" -o "$out/ossys-helper" .
GOOS=windows GOARCH=amd64 "$here/go.sh" build -trimpath -buildvcs=false -ldflags "$flags -H windowsgui" -o "$out/OSSysHelper.exe" .
ls -l "$out/ossys-helper" "$out/OSSysHelper.exe"
