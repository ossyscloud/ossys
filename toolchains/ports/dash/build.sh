#!/usr/bin/env bash
# dash 0.5.12: a small POSIX shell, installed as /bin/sh and /bin/dash. Builds unpatched.
source "$(dirname "$0")/../lib.sh"
up_to_date dash && exit 0

src="$(fetch http://gondor.apana.org.au/~herbert/dash/files/dash-0.5.12.tar.gz 6a474ac46e8b0b32916c4c60df694c82058d3297d8b385b74508030ca4a8f28a)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --without-libedit CFLAGS="-O2"
quietly build.log make -j"$(nproc)"
install -m 755 src/dash "$out/bin/dash"
cp "$out/bin/dash" "$out/bin/sh"
mark_built dash
echo "port: dash 0.5.12"
