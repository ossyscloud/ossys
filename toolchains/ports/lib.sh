# Shared by the port recipes. Source it; do not run it.
#
# A recipe fetches a pinned source tarball, builds it with ossys-cc against our musl sysroot,
# and installs the result under .cache/ports/out (which `pnpm image` packs into the image).
# Everything lives in the cache volume; nothing is written to the repo.
#
# Recipes live in more than one directory: the base's toolchains/ports, and each component's
# ports/ (components.json; components/<name>/ports while they are in this tree). A recipe names another, to
# run it, source its helpers or hash its files, as `port <name>`, never by a relative path. A component's
# recipe sources this file as "$OSSYS_ROOT/toolchains/ports/lib.sh".
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# OSSYS_ROOT: the base checkout, where this file, ossys-cc and the cache are.
export OSSYS_ROOT="$repo"
# OSSYS_PORTS_PATH: the directories recipes are found in, separated by colons, searched in order: the base's
# toolchains/ports first, then each component's ports/. `pnpm ports` sets it from components.json (an absent
# component is not on it); unset, it is the base's and every components/<name>/ports of this tree.
if [ -z "${OSSYS_PORTS_PATH:-}" ]; then
  OSSYS_PORTS_PATH="$repo/toolchains/ports"
  for d in "$repo"/components/*/ports; do [ -d "$d" ] && OSSYS_PORTS_PATH+=":$d"; done
fi
export OSSYS_PORTS_PATH
# port <name>: prints the directory of the recipe <name> (or of the base's shared files, `port common`), the
# first found along OSSYS_PORTS_PATH; fails, saying so, if no directory on the path has it.
port() {
  local d IFS=:
  for d in $OSSYS_PORTS_PATH; do [ -d "$d/$1" ] && { printf '%s\n' "$d/$1"; return 0; }; done
  echo "port: no recipe $1 along OSSYS_PORTS_PATH ($OSSYS_PORTS_PATH)" >&2
  return 1
}
ports="$repo/.cache/ports"
out="$ports/out"
export CC="$repo/toolchains/musl/ossys-cc"
export CC_FOR_BUILD=gcc
export AR="$WASI_SDK_PATH/bin/llvm-ar" RANLIB="$WASI_SDK_PATH/bin/llvm-ranlib" STRIP=true
host_args=(--host=wasm32-unknown-linux-musl --build="$(gcc -dumpmachine)")
# The build machine's pkg-config describes the build machine's libraries, never OSSys's: a port's
# configure is given one that finds nothing (as if there were none), unless the recipe names its own
# (the X ports' xorgproto/pkg-config, which reads the .pc files under dev).
export PKG_CONFIG="${PKG_CONFIG:-$(command -v false)}"
mkdir -p "$ports" "$out/bin"

# up_to_date <name> [files...]: true if this recipe, the sysroot, the toolchain's revision and any
# extra input files named are unchanged since the last build. (The toolchain is named by the number in
# toolchains/musl/revision, not by ossys-cc's text: an edit to ossys-cc that changes no program
# rebuilds nothing, and one that does bumps the number.)
up_to_date() {
  local name="$1"; shift
  want="$(cat "$(port "$name")/build.sh" "$repo/toolchains/ports/lib.sh" "$repo/.cache/sysroot/.built-from" "$@" | sha256sum | cut -d' ' -f1) $(grep -v '^#' "$repo/toolchains/musl/revision")"
  [ -f "$ports/.$name.built" ] && [ "$(cat "$ports/.$name.built")" = "$want" ]
}
mark_built() { echo "$want" > "$ports/.$1.built"; }

# fetch <url> <sha256>: downloads (once), verifies, and unpacks a fresh copy; prints the source directory.
fetch() {
  local file="$ports/$(basename "$1")"
  [ -f "$file" ] || curl -fsSL -o "$file" "$1"
  echo "$2  $file" | sha256sum -c - >/dev/null
  local dir="$ports/$(basename "$1" | sed -E 's/\.(tar\.(gz|xz|bz2)|tgz)$//')"
  [ "$dir" != "$file" ] || { echo "port: cannot name a source directory for $file" >&2; exit 1; }
  rm -rf "$dir"
  mkdir -p "$dir"
  tar -xf "$file" -C "$dir" --strip-components=1
  echo "$dir"
}

# quietly <log> <command...>: runs a command, showing its output only if it fails.
quietly() {
  local log="$1"; shift
  "$@" >"$log" 2>&1 || { tail -40 "$log" >&2; echo "port: failed; full log in $log" >&2; exit 1; }
}
