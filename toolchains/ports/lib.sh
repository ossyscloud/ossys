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
# ---- not hashed ----
# What follows changes no recipe's build. up_to_date, defined again here, keys a build by this file only down to the
# line above (so the text above must not change unless every recipe is to be rebuilt); what is added below rebuilds
# nothing.
up_to_date() {
  local name="$1"; shift
  want="$(cat "$(port "$name")/build.sh" <(sed '/^# ---- not hashed ----$/,$d' "$repo/toolchains/ports/lib.sh") "$repo/.cache/sysroot/.built-from" "$@" | sha256sum | cut -d' ' -f1) $(grep -v '^#' "$repo/toolchains/musl/revision")"
  [ -f "$ports/.$name.built" ] && [ "$(cat "$ports/.$name.built")" = "$want" ]
}

# What each recipe fetched: .cache/ports/sources/<recipe>.tsv, a line an archive, "<url> <sha256> <file>" (tabs
# between), noted each time a recipe's fetch step runs (fetch, fetch_file, and a recipe's own `curl -o`, below). The
# licences recipe gathers these, with what it reads of the recipes themselves for those built before this was noted,
# into /usr/share/doc/SOURCES.json (toolchains/ports/licences/sources.ts). The recipe is the directory of the script
# that was run.
fetch_recipe="$(basename "$(dirname "$0")")"
note_fetched() {
  local notes="$ports/sources/$fetch_recipe.tsv"
  mkdir -p "$ports/sources"
  # (One line an archive: a line for the same SHA-256 under an older address is replaced.)
  { grep -v -F "	$2	" "$notes" 2>/dev/null || true; printf '%s\t%s\t%s\n' "$1" "$2" "$(basename "$3")"; } > "$notes.new"
  mv "$notes.new" "$notes"
}
# fetch_file <url> <sha256>: downloads (once) into .cache/ports and checks the file against its SHA-256 (a file that
# is not that is deleted, so that the next run fetches it again), notes it, and prints its path; fails, saying so,
# otherwise. Unpacks nothing.
fetch_file() {
  local file="$ports/$(basename "$1")"
  [ -f "$file" ] || curl -fsSL -o "$file" "$1" || { rm -f "$file"; echo "port: could not fetch $1" >&2; return 1; }
  echo "$2  $file" | sha256sum -c - >/dev/null 2>&1 || { rm -f "$file"; echo "port: $1 is not the release pinned (SHA-256 $2): deleted" >&2; return 1; }
  note_fetched "$1" "$2" "$file"
  printf '%s\n' "$file"
}
# fetch, as above, but its check of the SHA-256 now stops the recipe: it runs in a command substitution, where a
# failing command did not stop it before (bash leaves set -e out of a substitution).
eval "fetch_unchecked() $(declare -f fetch | tail -n +2)"
fetch() {
  fetch_file "$1" "$2" >/dev/null || exit 1
  fetch_unchecked "$@"
}
# A recipe's own download (`[ -f "$file" ] || curl -fsSL -o "$file" <url>`, checked by its SHA-256 on the next line)
# is noted with the file's SHA-256; the licences recipe keeps only those the recipe names.
curl() {
  # (Tried again for about a minute, waiting longer each time: a build from an empty cache fetches some hundreds of files over hours, and one site
  # that did not answer once would otherwise stop it.)
  command curl --retry 6 --retry-all-errors "$@" || return
  local a prev="" file="" url=""
  for a in "$@"; do
    [ "$prev" = -o ] && file="$a"
    case "$a" in http://*|https://*) url="$a" ;; esac
    prev="$a"
  done
  if [ -n "$file" ] && [ -n "$url" ] && [ -f "$file" ]; then note_fetched "$url" "$(sha256sum "$file" | cut -d' ' -f1)" "$file"; fi
  return 0
}

# A large program linked statically by a build of its own (LibreOffice, Inkscape, GIMP) holds libraries whose recipes
# its own recipe's stamp does not all name, and its build does not see that one of them has changed. So the recipe
# notes what the program was linked with, by what each library held, and asks before it says there is nothing to do.
# note_linked <name> <build tree> <.extracted file>...: writes .cache/ports/.<name>.linked, the SHA-256 of every
# library the link took something from (the files OSSYS_CC_LINKED had ossys-cc leave), less the build tree's own.
note_linked() {
  local name="$1" tree="$2"; shift 2
  cut -f2 "$@" | sed -n 's|^\(/.*\.a\)(.*|\1|p' | sort -u | xargs -r -d '\n' realpath | sort -u | { grep -v -F "$tree/" || true; } \
    | xargs -r -d '\n' sha256sum > "$ports/.$name.linked"
  [ -s "$ports/.$name.linked" ] || { echo "port: $name: the link named no library" >&2; exit 1; }
}
# same_linked <name>: true if every library noted still holds what it held (its date does not matter). About 0.1 s.
same_linked() { [ -s "$ports/.$1.linked" ] && sha256sum -c --status "$ports/.$1.linked" 2>/dev/null; }
