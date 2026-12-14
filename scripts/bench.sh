#!/usr/bin/env bash
# `pnpm bench`: the performance baseline, measured the same way each time.
#   pnpm bench              the whole-stack figures in Node, then the browser figures in Chromium and
#                           Firefox (one browser at a time; needs the dev server, which it starts if
#                           it is not running; boot is timed on the release build, which it builds)
#   pnpm bench node         only the Node figures      (REPS=n for more repetitions, default 5)
#   pnpm bench browser      only the browser figures   (BENCH_RUNS=n, default 5)
# Results: .cache/bench/{node,browser-chromium,browser-firefox}.json and a table on the terminal.
# Not part of `pnpm check`. Run it on a quiet machine: other work shows up in the spread.
set -euo pipefail
cd "$(dirname "$0")/.."
# (A file of the machine's own, scripts/local.sh, not part of the repository, is read first if it is there.)
# shellcheck source=/dev/null
[ ! -f scripts/local.sh ] || . scripts/local.sh ./scripts/bench.sh "$@"
what="${1:-all}"
if [ "$what" = all ] || [ "$what" = node ]; then
  node packages/personalities/bench/bench.ts "--reps=${REPS:-5}"
fi
if [ "$what" = all ] || [ "$what" = browser ]; then
  pnpm -s build
  failed=0
  for browser in chromium firefox; do
    pnpm exec playwright test --config scripts/bench/playwright.config.ts --project="$browser" || failed=1
  done
  exit "$failed"
fi
