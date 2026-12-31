#!/bin/sh
# Runs the pinned Go for this program, installing it under .cache the first time: go.sh test ./... , go.sh vet ./...
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
tools="${OSSYS_GO:-$root/.cache/toolchains/go}"
"$root/toolchains/go/install.sh" "$tools"
export GOPATH="$root/.cache/helper/go" GOCACHE="$root/.cache/helper/build" GOTOOLCHAIN=local GOTELEMETRY=off GOFLAGS=-mod=readonly CGO_ENABLED="${CGO_ENABLED:-0}"
cd "$here"
exec "$tools/bin/go" "$@"
