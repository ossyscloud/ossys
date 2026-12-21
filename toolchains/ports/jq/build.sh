#!/usr/bin/env bash
# jq 1.8.2: /usr/bin/jq. Licence: MIT (jq's COPYING), with the libraries the release carries built in: Oniguruma
# (BSD-2-Clause, the regular expressions of test, match, sub...) and decNumber (the ICU licence, numbers kept as
# written); the texts in /usr/share/doc/jq. Unpatched. jq neither forks nor jumps: built without Asyncify.
source "$(dirname "$0")/../lib.sh"
up_to_date jq && [ -x "$out/usr/bin/jq" ] && exit 0

url=https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-1.8.2.tar.gz sha=71b8d6e8f5fe81f6c6d0d110e3892251f6ce76ed095abd315e26e6e1193af3af
src="$(fetch "$url" "$sha")"
cd "$src"
export OSSYS_CC_NOASYNCIFY=1
quietly configure.log ./configure "${host_args[@]}" --prefix=/usr --with-oniguruma=builtin --disable-docs \
  --disable-valgrind --disable-maintainer-mode --disable-shared --enable-static --enable-all-static CFLAGS="-O2"
quietly build.log make -j"$(nproc)"
install -D -m 755 jq "$out/usr/bin/jq"
doc="$out/usr/share/doc/jq"
rm -rf "$doc" && mkdir -p "$doc"
install -m 644 COPYING "$doc/COPYING"
install -m 644 vendor/oniguruma/COPYING "$doc/oniguruma.COPYING"
cat > "$doc/SOURCE" <<EOT
jq 1.8.2 (https://jqlang.org/): /usr/bin/jq, as built for OSSys.
Source: $url
SHA-256: $sha
Licence: MIT (COPYING). Built in from the release: Oniguruma (BSD-2-Clause: oniguruma.COPYING) and decNumber
(ICU licence), and David M. Gay's dtoa.c: all their notices are in COPYING.
Built for OSSys, unchanged, by toolchains/ports/jq/build.sh in the OSSys source tree (in
/usr/share/doc/ossys-source): static, without its manual.
EOT
mark_built jq
echo "port: jq 1.8.2: $(( $(stat -c %s jq) / 1024 )) KiB"
