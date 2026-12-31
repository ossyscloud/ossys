#!/usr/bin/env bash
# Sets up a Debian or Ubuntu machine (or a plain container of either) to build and test OSSys.
#
#   scripts/setup-dev.sh [--print] [--prefix <dir>] [--skip-root]
#
#   --print       list the steps and the commands they would run, and change nothing
#   --prefix      where the tools go (default: ~/.local/share/ossys-tools, or /opt/ossys-tools when run as root)
#   --skip-root   leave out the steps that need root (the system's packages), for when they are already done
#
# What it installs:
#   [root] the system's packages, with apt-get: compilers and build tools for the programs some ports run on the
#          building machine, Python, git and curl, Xvfb and Mesa (headless Firefox finds a GL driver only through
#          an X display, so WebGL needs one), fontconfig at FONTCONFIG_VERSION (below; for the Linux root's font
#          cache), and the libraries and fonts Playwright's Chromium and Firefox need
#   Node.js NODE_VERSION (below), from nodejs.org, checked against the SHA-256 pinned below
#   pnpm, at the version package.json's "packageManager" names
#   wasi-sdk, at the version toolchains/wasi-sdk/install.sh pins (with its SHA-256)
#   Binaryen, at the version toolchains/binaryen/install.sh pins, into this checkout's .cache (pnpm sysroot would
#          fetch it there anyway); only when run from a git checkout
#   (Not Go: tools/ossys-helper/build.sh, the only thing that needs it, fetches the version toolchains/go/install.sh
#          pins into .cache at its first run)
#   Playwright's Chromium and Firefox, at the version of @playwright/test in package.json
#   <prefix>/env.sh, which sets PATH, WASI_SDK_PATH and PLAYWRIGHT_BROWSERS_PATH: source it in each shell
#
# Only the steps marked [root] need root. Run as root, they run directly; otherwise through sudo, which asks
# first. Everything else is written under the prefix and in this checkout, as the user who runs the script.
# Nothing is configured for a site, no port is opened and no service is started.
#
# After it: `. <prefix>/env.sh`, then `pnpm install`, `pnpm components fetch`, `pnpm image` (one command builds everything,
# the compilers that run inside OSSys included, with no step by hand: many hours the first time; `OSSYS_LLVM=0` leaves
# the compilers out, `OSSYS_RISCOS_MODULES=1` adds RISC OS 5's files, fetched by the recipe), `pnpm dev`.
# For WebGL in headless Firefox on a machine without a display: `Xvfb :99 -screen 0 1280x1024x24 -nolisten tcp &`
# and `export DISPLAY=:99`.
set -euo pipefail

# Node.js: the release the project is built and tested with. Changing it is its own change, with test results.
NODE_VERSION=26.13.1
# (The release's tarballs, pinned by SHA-256: change them with the version.)
NODE_SHA256_X64=5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864
NODE_SHA256_ARM64=89e1853138db51e8b82d3e98ba9c0d3f2956a28e5e55ea1b7e12d25aae92d5dd
# fontconfig: the release of the Linux root's (components/ossys-linux's packages.lock), whose fc-cache makes the root's
# font cache in that release's format. Installed as fontconfig=<version>.*: a system without it (Debian 12 has 2.14)
# stops at the packages' step rather than build a root whose cache fontconfig would not read.
FONTCONFIG_VERSION=2.15

root="$(cd "$(dirname "$0")/.." && pwd)"
print=""; skip_root=""; prefix=""
while [ $# -gt 0 ]; do
  case "$1" in
    --print) print=1 ;;
    --skip-root) skip_root=1 ;;
    --prefix) prefix="${2:?--prefix needs a directory}"; shift ;;
    --prefix=*) prefix="${1#--prefix=}" ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) echo "setup-dev: unknown option $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done
if [ -z "$prefix" ]; then
  if [ "$(id -u)" = 0 ]; then prefix=/opt/ossys-tools; else prefix="${XDG_DATA_HOME:-$HOME/.local/share}/ossys-tools"; fi
fi
case "$prefix" in /*) ;; *) prefix="$(pwd)/$prefix" ;; esac

# The pins that live elsewhere in the tree, read from there so that there is one place for each.
pnpm_version="$(sed -n 's/.*"packageManager": *"pnpm@\([^"]*\)".*/\1/p' "$root/package.json")"
playwright_version="$(sed -n 's/.*"@playwright\/test": *"\([^"]*\)".*/\1/p' "$root/package.json")"
[ -n "$pnpm_version" ] || { echo "setup-dev: no pnpm version in package.json's packageManager" >&2; exit 1; }
[ -n "$playwright_version" ] || { echo "setup-dev: no @playwright/test version in package.json" >&2; exit 1; }

case "$(uname -m)" in
  x86_64) node_arch=x64 ;;
  aarch64|arm64) node_arch=arm64 ;;
  *) echo "setup-dev: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac

# The system's packages: what the build and the tests use from the machine itself.
PACKAGES=(
  ca-certificates curl wget git openssh-client less procps                  # fetching, sources, the shell
  gcc g++ libc6-dev make cmake ninja-build patch pkg-config perl            # programs ports run on the building machine
  xz-utils zstd tar gzip                                                    # releases' archives
  python3 python3-venv                                                      # the build's Python scripts
  gperf flex bison zip unzip xsltproc bzip2                                 # LibreOffice's build (ossys-office)
  "fontconfig=$FONTCONFIG_VERSION.*"                                        # fc-cache, for the Linux root's font cache
  # (fontconfig wants a font, DejaVu unless another it accepts is named with it. Liberation, which Playwright's
  # browsers get below anyway, is named here so that DejaVu stays out: with DejaVu Sans Mono the browsers' default
  # monospace font, a character is a fraction of a pixel wide and the tests that count columns and place windows fail.)
  fonts-liberation
  xvfb xauth libgl1-mesa-dri libegl1 libglx-mesa0                           # an X display and Mesa's GL for headless browsers
)

if [ "$(id -u)" = 0 ]; then as_root=(); else as_root=(sudo --); fi
if [ "$(id -u)" != 0 ] && [ -z "$skip_root" ] && [ -z "$print" ] && ! command -v sudo >/dev/null; then
  echo "setup-dev: two steps need root and there is no sudo: run them as root first (see --print), then this with --skip-root" >&2
  exit 1
fi
node_dir="$prefix/node"
browsers="$prefix/ms-playwright"
wasi="$prefix/wasi-sdk"
tool_path="$node_dir/bin:$PATH"

n=0
step() { # step <needs root: root|user> <what> -- command...
  local who="$1" what="$2"; shift 3
  n=$((n + 1))
  if [ "$who" = root ] && [ -n "$skip_root" ]; then
    printf '%2d. [root, skipped] %s\n' "$n" "$what"; return 0
  fi
  if [ -n "$print" ]; then
    printf '%2d. [%s] %s\n      %s\n' "$n" "$who" "$what" "$*"; return 0
  fi
  printf '\n== %d. [%s] %s ==\n' "$n" "$who" "$what"
  if [ "$who" = root ]; then "${as_root[@]}" "$@"; else "$@"; fi
}

install_node() {
  [ "$("$node_dir/bin/node" --version 2>/dev/null)" = "v$NODE_VERSION" ] && return 0
  local base="https://nodejs.org/dist/v$NODE_VERSION" name="node-v$NODE_VERSION-linux-$node_arch.tar.xz" tmp
  tmp="$(mktemp -d)"
  local sha
  case "$node_arch" in
    x64) sha=$NODE_SHA256_X64 ;;
    arm64) sha=$NODE_SHA256_ARM64 ;;
    *) echo "setup-dev: no pinned checksum of Node.js for $node_arch" >&2; return 1 ;;
  esac
  curl -fsSL -o "$tmp/$name" "$base/$name"
  echo "$sha  $tmp/$name" | sha256sum -c - >/dev/null
  rm -rf "$node_dir" && mkdir -p "$node_dir"
  tar -xJf "$tmp/$name" -C "$node_dir" --strip-components=1
  rm -rf "$tmp"
}

install_pnpm() {
  [ "$(PATH="$tool_path" pnpm --version 2>/dev/null)" = "$pnpm_version" ] && return 0
  PATH="$tool_path" npm install --global --no-fund --no-audit "pnpm@$pnpm_version"
}

install_binaryen() {
  if [ -e "$root/.git" ]; then "$root/toolchains/binaryen/install.sh" "$root/.cache/toolchains/binaryen"
  else echo "(not a git checkout: left to pnpm sysroot, which fetches it into the checkout's .cache)"; fi
}

write_env() {
  mkdir -p "$prefix"
  cat > "$prefix/env.sh" <<EOT
# Written by OSSys's scripts/setup-dev.sh: the tools it installed. Source it: . "$prefix/env.sh"
export PATH="$node_dir/bin:\$PATH"
export WASI_SDK_PATH="$wasi"
export PLAYWRIGHT_BROWSERS_PATH="$browsers"
EOT
  echo "wrote $prefix/env.sh"
}

[ -n "$print" ] && printf 'setup-dev: would install into %s (Node %s, pnpm %s, Playwright %s)\n\n' \
  "$prefix" "$NODE_VERSION" "$pnpm_version" "$playwright_version"

step root "the system's packages (apt-get)" -- \
  sh -c "apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $(printf '%q ' "${PACKAGES[@]}")"
step user "Node.js $NODE_VERSION into $node_dir" -- install_node
step user "pnpm $pnpm_version into $node_dir" -- install_pnpm
step user "wasi-sdk into $wasi" -- "$root/toolchains/wasi-sdk/install.sh" "$wasi"
step user "Binaryen into $root/.cache/toolchains/binaryen" -- install_binaryen
step root "the libraries and fonts Playwright's Chromium and Firefox need (playwright install-deps)" -- \
  env "PATH=$tool_path" DEBIAN_FRONTEND=noninteractive npx --yes "playwright@$playwright_version" install-deps chromium firefox
step user "Playwright $playwright_version's Chromium and Firefox into $browsers" -- \
  env "PATH=$tool_path" "PLAYWRIGHT_BROWSERS_PATH=$browsers" npx --yes "playwright@$playwright_version" install chromium firefox
step user "the environment file $prefix/env.sh" -- write_env

[ -n "$print" ] || printf '\nsetup-dev: done. In each shell: . "%s/env.sh"\n' "$prefix"
