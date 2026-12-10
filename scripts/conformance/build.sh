#!/usr/bin/env bash
# Builds musl's libc-test (pinned) with ossys-cc into .cache/libc-test/out/<group>/<name>.wasm.
# Run in the build environment (`pnpm conformance` does). The suite is fetched into .cache, never
# into the repository. A test that does not compile or link is recorded in out/build-errors.json.
# Licence: libc-test is MIT (COPYRIGHT in the checkout).
set -euo pipefail
cd "$(dirname "$0")/../.."

# A GitHub mirror of git://repo.or.cz/libc-test, libc-test's home (repo.or.cz refuses some addresses, with HTTP
# 451; musl's own git server does not carry libc-test). The commit below pins what is built, whoever serves it.
REPO=https://github.com/Pandapip1/libc-test
COMMIT=2955dbf5a8efe7db884742f95de190e20c9ddff2
GROUPS_BUILT="${OSSYS_CONF_GROUPS:-functional regression math sweep}"

src=.cache/libc-test/src
out=.cache/libc-test/out
mkdir -p .cache/libc-test
if [ ! -d "$src/.git" ]; then git clone -q "$REPO" "$src"; fi
if [ "$(git -C "$src" rev-parse HEAD)" != "$COMMIT" ]; then
  git -C "$src" fetch -q origin "$COMMIT" 2>/dev/null || true
  git -C "$src" checkout -q "$COMMIT"
fi

cc=./toolchains/musl/ossys-cc
common=(-I"$src/src/common" -pipe -std=c99 -D_POSIX_C_SOURCE=200809L -Wno-unused-function -Wno-missing-braces
        -Wno-unused -Wno-overflow -Wno-unknown-pragmas -fno-builtin -frounding-math -D_FILE_OFFSET_BITS=64 -w
        -Werror=implicit-function-declaration -Werror=implicit-int)

mkdir -p "$out/common/threads"
# The common library: every file in src/common except runtest (a driver we do not use). Twice: the
# tests that start threads are built with -pthread, and every object in
# such a program must be built for threads too.
for kind in "" -threads; do
  objs=()
  for f in "$src"/src/common/*.c; do
    n=$(basename "$f" .c)
    [ "$n" = runtest ] && continue
    o="$out/common/${kind:+threads/}$n.o"
    "$cc" ${kind:+-pthread} "${common[@]}" -O2 -c -o "$o" "$f"
    objs+=("$o")
  done
  rm -f "$out/common/libtest$kind.a"
  "$WASI_SDK_PATH/bin/llvm-ar" rc "$out/common/libtest$kind.a" "${objs[@]}"
done

export src out cc
# (arrays cannot be exported: pass the flags through a string)
export COMMON_FLAGS="${common[*]}"
build_one() {
  group=$1; name=$2
  f="$src/src/$group/$name.c"
  flags="$COMMON_FLAGS"
  # Our own sweep: plain GNU C, in this repository.
  if [ "$group" = sweep ]; then f="scripts/conformance/sweep/$name.c"; flags="-Iscripts/conformance/sweep -w"; fi
  # A test that starts threads (or opens a named semaphore) is a program with threads.
  lib="$out/common/libtest.a"
  if grep -q -E "pthread_create|thrd_create|sem_open" "$f"; then flags="$flags -pthread"; lib="$out/common/libtest-threads.a"; fi
  mkdir -p "$out/$group"
  # The shared objects the dlopen tests load: a library, with
  # threads if a test that names it has them. A test that calls dlopen can load libraries.
  case "$name" in *_dso)
    if grep -l "$name.so" "$src/src/$group/"*.c | xargs -r grep -q -E "pthread_create|thrd_create"; then flags="$flags -pthread"; fi
    rm -f "$out/$group/$name.so"
    # (Not a test of its own: one that does not build leaves its test failing, and says why here.)
    # shellcheck disable=SC2086
    "$cc" $flags -dynamic -fPIC -shared -O2 -o "$out/$group/$name.so" "$f" >"$out/$group/$name.so.log" 2>&1 || true
    return ;;
  esac
  if grep -q -w dlopen "$f"; then flags="$flags -dynamic"; fi
  rm -f "$out/$group/$name.wasm" "$out/$group/$name.err"
  # shellcheck disable=SC2086
  if "$cc" $flags -O2 -Wl,--strip-all -o "$out/$group/$name.wasm" "$f" "$lib" -lm \
      >"$out/$group/$name.err" 2>&1; then
    rm -f "$out/$group/$name.err"
  else
    rm -f "$out/$group/$name.wasm"
  fi
}
export -f build_one

list=$(mktemp)
for g in $GROUPS_BUILT; do
  dir="$src/src/$g"
  [ "$g" = sweep ] && dir=scripts/conformance/sweep
  for f in "$dir"/*.c; do
    n=$(basename "$f" .c)
    echo "$g $n"
  done
done >"$list"
xargs -P "$(nproc)" -L1 bash -c 'build_one "$@"' _ <"$list"
rm -f "$list"

# Record what did not build.
node -e '
  const fs = require("fs"), path = require("path");
  const res = {};
  for (const g of process.argv.slice(2)) {
    const d = path.join(process.argv[1], g);
    for (const f of fs.readdirSync(d).filter((f) => f.endsWith(".err"))) {
      const lines = fs.readFileSync(path.join(d, f), "utf8").split("\n").filter((l) => /error|undefined symbol/i.test(l));
      res[g + "/" + f.slice(0, -4)] = lines.slice(0, 3).join(" | ").slice(0, 400);
    }
  }
  fs.writeFileSync(path.join(process.argv[1], "build-errors.json"), JSON.stringify(res, null, 1));
  console.log(Object.keys(res).length + " tests did not build");
' "$out" $GROUPS_BUILT
