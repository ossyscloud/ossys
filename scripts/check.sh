#!/usr/bin/env bash
# The local check: what must pass before every commit. There is no remote CI.
# Runs where it is started, on a machine set up by scripts/setup-dev.sh.
#
#   ./scripts/check.sh          the everyday check, and the gate before a commit. It looks at
#                               what has changed since the last commit and tests that:
#                                 - only documents changed (*.md, and the help pages,
#                                   packages/apps/Docs/*.html): lint, and nothing else;
#                                 - only applications changed (packages/apps/!Name, a component's
#                                   components/<name>/apps/!Name, and their own tests): those
#                                   applications' tests, and nothing else;
#                                 - anything else (a component's recipes among it): first that
#                                   components.json and each component.json agree with the tree
#                                   (pnpm components check), then the system's tests, in Chromium, with
#                                   Firefox on the specs that try the platform itself, plus
#                                   the tests of any application that also changed, and the
#                                   relay helper's own (tools/ossys-netd) when it changed.
#                               The components' own tests (components/<name>/tests)
#                               are run, in Chromium, only for the components whose files changed:
#                               the base's tests do not depend on them. A component whose tests
#                               alone changed is like an application: only its tests are run.
#                               Tests that need the internet, and the slowest whole-stack
#                               network tests (curl, git remotes, ssh), are left to --full.
#   ./scripts/check.sh --full   everything, the base's and every component's, in both browsers,
#                               whatever changed. Run it before
#                               a milestone, after taking in a batch of work, and after
#                               changing the system-call layer or the window manager (the
#                               applications stand on those, and are not otherwise retested).
set -euo pipefail
cd "$(dirname "$0")/.."

export CI=1
step() { printf '\n== %s ==\n' "$1"; shift; "$@"; }
# What a machine may add, in a file of its own, scripts/local.sh (not part of the repository), read here if it is
# there: local_path <path>, true for a changed path that is the machine's business and not this repository's (it
# is then left out of the sorting below), and local_check [--full], run at the end of a check that passed.
local_path() { return 1; }
local_check() { :; }
# The relay helper's own tests (tools/ossys-netd/test_netd.py: Python's unittest, a few seconds).
relay_tests() { (cd tools/ossys-netd && python3 -m unittest -q test_netd); }
# shellcheck source=/dev/null
[ ! -f scripts/local.sh ] || . scripts/local.sh ./scripts/check.sh "$@"

if [ "${1:-}" = "--full" ]; then
  export OSSYS_FULL=1
  step "install"          pnpm install --frozen-lockfile
  step "bindings"         pnpm --filter @ossys/abi generate:check
  step "components"       pnpm components check
  step "image"            pnpm image
  step "lint"             pnpm lint
  step "typecheck"        pnpm typecheck
  step "unit tests (all)" pnpm test
  step "the relay's own tests" relay_tests
  step "build"            pnpm build
  export OSSYS_PAGE_BUILT=1
  step "e2e tests (all)"  env OSSYS_AUDIO_ALONE=1 pnpm test:e2e
  step "e2e tests (audio, by itself)" pnpm exec playwright test tests/e2e/audio.spec.ts --project=chromium --project=firefox --workers=1
  local_check --full
  printf '\ncheck: all passed (full)\n'
  exit 0
fi

# Applications with tests of their own: the browser spec, and a unit test if there is one.
# The rest (Alarm, Chars, Clock, Configure, Help, Puzzle, SciCalc, Scribble) are tried by the
# desktop's own specs.
declare -A APP_SPEC=([Draw]=draw [Paint]=paint [Patience]=patience [Edit]=edit [Browse]=browse [Git]=git-app [X2Go]=x2go-app [Chat]=chat [TaskList]=applets [Pager]=applets [Clipboard]=applets)
APP_SPEC[Find]=find
APP_SPEC[Notebook]=notebook
declare -A APP_UNIT=([Git]=git-app [X2Go]=x2go-app [Chat]=chat-app [Notebook]=notebook-app)

# What has changed since the last commit: staged, not staged, and new files.
changed="$(git -c safe.directory='*' -c core.quotePath=false status --porcelain --untracked-files=all | cut -c4- | sed 's/.* -> //; s/^"//; s/"$//')"

docs_only=1; apps_only=1; desktop_apps=""; relay=""
declare -A touched=() components=()
while IFS= read -r path; do
  [ -n "$path" ] || continue
  local_path "$path" && continue
  # (The help pages, packages/apps/Docs/*.html, are documents too: plain HTML, packed into the image as they are.)
  case "$path" in *.md|packages/apps/Docs/*.html) continue ;; esac
  docs_only=""
  app=""
  case "$path" in tools/ossys-netd/*) relay=1 ;; esac
  # (A component whose files changed has its own tests run. Its tests alone changed are like an application's own.)
  case "$path" in components/*/*)
    component="${path#components/}"; components[${component%%/*}]=1
    case "$path" in components/*/tests/*) continue ;; esac ;;
  esac
  # (A component's application is one like any other: components/<name>/apps/... is read as packages/apps/....)
  case "$path" in components/*/apps/*) path="packages/apps/${path#components/*/apps/}" ;; esac
  case "$path" in
    # (The Filer is an application only in where it lives: the others are opened through it, so a change to it is a change to the system.)
    packages/apps/\!Filer/*) ;;
    packages/apps/\!*/*) app="${path#packages/apps/!}"; app="${app%%/*}" ;;
    packages/apps/Games/\!*/*) app="${path#packages/apps/Games/!}"; app="${app%%/*}" ;;
    packages/apps/Internet/\!*/*) app="${path#packages/apps/Internet/!}"; app="${app%%/*}" ;;
    packages/apps/Office/\!*/*) app="${path#packages/apps/Office/!}"; app="${app%%/*}" ;;
    packages/apps/Programming/\!*/*) app="${path#packages/apps/Programming/!}"; app="${app%%/*}" ;;
    packages/apps/Utilities/\!*/*) app="${path#packages/apps/Utilities/!}"; app="${app%%/*}" ;;
    *) for name in "${!APP_SPEC[@]}"; do
         [ "$path" = "tests/e2e/${APP_SPEC[$name]}.spec.ts" ] && app="$name"
         [ -n "${APP_UNIT[$name]:-}" ] && [ "$path" = "packages/personalities/test/${APP_UNIT[$name]}.test.ts" ] && app="$name"
       done ;;
  esac
  if [ -n "$app" ]; then
    if [ -n "${APP_SPEC[$app]:-}" ]; then touched[$app]=1; else desktop_apps=1; fi
  else
    apps_only=""
  fi
done <<< "$changed"

if [ -z "$changed" ] || [ -n "$docs_only" ]; then
  step "lint" pnpm lint
  local_check
  printf '\ncheck: all passed (only documents changed: nothing else was run)\n'
  exit 0
fi

# The specs and unit tests of the applications that changed.
specs=(); units=()
for name in "${!touched[@]}"; do
  specs+=("tests/e2e/${APP_SPEC[$name]}.spec.ts")
  [ -n "${APP_UNIT[$name]:-}" ] && units+=("packages/personalities/test/${APP_UNIT[$name]}.test.ts")
done

[ -n "$apps_only" ] || step "components" pnpm components check
step "image" pnpm image
step "lint"  pnpm lint
# Which components' tests the configurations take in (packages/image/src/components.ts): those whose files changed.
export OSSYS_COMPONENT_TESTS="${!components[*]}"

if [ -n "$apps_only" ]; then
  # Nothing but applications: their own tests, in Chromium. (One without tests of its own is tried by the desktop's.)
  [ -n "$desktop_apps" ] && specs+=(tests/e2e/desktop.spec.ts tests/e2e/look.spec.ts)
  step "typecheck" pnpm typecheck
  [ "${#units[@]}" -gt 0 ] && step "unit tests (${!touched[*]})" pnpm exec vitest run "${units[@]}"
  [ "${#specs[@]}" -gt 0 ] && step "e2e tests (applications: ${!touched[*]}${desktop_apps:+ and the desktop})" pnpm exec playwright test "${specs[@]}" --project=chromium
  for name in "${!components[@]}"; do step "component $name" pnpm components check "$name"; done
  local_check
  printf '\ncheck: all passed (only applications or components'"'"' tests changed: only their tests were run)\n'
  exit 0
fi

# The system changed: its tests, without those of applications that did not.
skip=""; exclude=(--exclude '**/node_modules/**' --exclude '**/{curl,git-remote,git-https,dropbear-e2e}.test.ts')
for name in "${!APP_SPEC[@]}"; do
  [ -n "${touched[$name]:-}" ] && continue
  skip="${skip:+$skip|}${APP_SPEC[$name]}"
  [ -n "${APP_UNIT[$name]:-}" ] && exclude+=(--exclude "**/${APP_UNIT[$name]}.test.ts")
done
export OSSYS_SKIP_SPECS="$skip"

step "install"    pnpm install --frozen-lockfile
step "bindings"   pnpm --filter @ossys/abi generate:check
step "typecheck"  pnpm typecheck
step "unit tests" pnpm exec vitest run "${exclude[@]}"
# (The relay's own, when it changed: the unit tests above reach it only through the sockets they open.)
[ -z "$relay" ] || step "the relay's own tests" relay_tests
step "build"      pnpm build
export OSSYS_PAGE_BUILT=1
step "e2e tests"  env OSSYS_AUDIO_ALONE=1 pnpm test:e2e
step "e2e tests (audio, by itself)" pnpm exec playwright test tests/e2e/audio.spec.ts --project=chromium --project=firefox --workers=1

local_check
printf '\ncheck: all passed\n'
