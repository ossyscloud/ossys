#!/usr/bin/env bash
# `pnpm conformance`: builds musl's libc-test (pinned, fetched into .cache) and our own sweep with
# ossys-cc, runs every test inside OSSys on the whole stack in Node, and compares the outcomes
# with scripts/conformance/baseline.json. Slow (a few minutes) and not part of `pnpm check`.
#   pnpm conformance                       build and run everything
#   pnpm conformance --update              also rewrite the baseline's statuses (notes are kept)
#   pnpm conformance --only=sweep/,functional/fcntl --jobs=6 --timeout=30
set -euo pipefail
cd "$(dirname "$0")/../.."
# (A file of the machine's own, scripts/local.sh, not part of the repository, is read first if it is there.)
# shellcheck source=/dev/null
[ ! -f scripts/local.sh ] || . scripts/local.sh ./scripts/conformance/run.sh "$@"
./toolchains/musl/build.sh
./scripts/conformance/build.sh
exec node packages/personalities/conformance/run.ts "$@"
