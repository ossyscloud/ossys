#!/usr/bin/env bash
# Perl 5.44.0: /usr/bin/perl, its core library in /usr/lib/perl5/5.44.0 and its scripts (perldoc, prove, cpan, json_pp,
# shasum, pod2text...) in /usr/bin. Licence: the Artistic License or the GNU General Public License, version 1 or
# later, at the user's choice; shipped under the Artistic License, with both texts in /usr/share/doc/perl. A separate
# program, unchanged: nothing of it is in OSSys's own code, and none of its files is changed.
#
# Cross-compiled by Perl's own method (INSTALL, "Cross-compilation"): a miniperl for the build machine (host/, built
# here as Configure's -Dusecrosscompile builds it) runs every script of the build, with the target's Config, and
# ossys-cc compiles perl and its extensions. What Configure learns by running programs on the target is not asked
# again at each build: config.sh beside this file is its answers, given once by configure.sh, which ran each of
# Configure's test programs inside OSSys (see there), with this checkout's paths put back in here; Configure -S then
# writes config.h and the Makefiles from it.
#
# No dynamic loading: every extension of the release that builds (POSIX, Socket, Fcntl, IO, List::Util, Data::Dumper,
# Digest::MD5 and SHA, Storable, Encode with its tables, Time::HiRes, Compress::Raw::Zlib and Bzip2 with their own
# zlib and bzip2, Unicode::Normalize and Collate, re, B, ...) is linked into perl, so a module from CPAN with XS cannot
# be added (pure Perl ones can, by cpan into a directory on @INC). 64-bit integers, no threads (threads.pm says it
# is not available). perl forks (system, backticks, piped opens, fork), so it keeps Asyncify. Left out of the image:
# the pod/ directory of manuals (perldoc reads a module's own documentation), the headers and libperl.a (CORE/), the
# extensions' static libraries (auto/*/*.a, linked into perl already), and manual pages.
source "$(dirname "$0")/../lib.sh"
here="$(port perl)"
source "$here/version.sh"
up_to_date perl "$here/config.sh" "$here/version.sh" && [ -x "$out/usr/bin/perl" ] && exit 0
[ -f "$here/config.sh" ] || { echo "port: perl has no config.sh: run toolchains/ports/perl/configure.sh" >&2; exit 1; }

src="$(fetch "$perl_url" "$perl_sha")"
cd "$src"
# The build machine's miniperl and generate_uudmap, as Configure makes them for a cross build (its own compiler, not
# ossys-cc: Configure does not read CC).
mkdir host
(cd host && quietly configure.log ../Configure -des -Dusedevel -Dmksymlinks && quietly build.log make -j"$(nproc)" miniperl generate_uudmap)
sed -e "s#@SRC@#$src#g" -e "s#@WASI@#$WASI_SDK_PATH#g" -e "s#@REPO@#$repo#g" "$here/config.sh" > config.sh
quietly configure.log ./Configure -S
quietly depend.log make depend
quietly build.log make -j"$(nproc)" perl
# (The scripts in utils/ are made by running perl; in a cross build that is the build machine's miniperl.)
quietly utils.log make utils/Makefile
quietly utils.log make -C utils PERL=../miniperl REALPERL=../miniperl
quietly build-all.log make -j"$(nproc)"

stage="$src/ossys-stage"
rm -rf "$stage"
quietly install.log ./miniperl -Ilib installperl --destdir="$stage"
lib="$stage/usr/lib/perl5/$perl_version"
rm -rf "$lib/pod" "$lib"/*/CORE
# (And the extensions' static libraries and their link lines, already in perl.)
find "$lib" \( -name '*.a' -o -name extralibs.ld \) -delete
rm -rf "$out/usr/lib/perl5" && mkdir -p "$out/usr/lib/perl5" "$out/usr/bin"
cp -a "$stage/usr/lib/perl5/$perl_version" "$out/usr/lib/perl5/"
for f in "$stage"/usr/bin/*; do
  case "${f##*/}" in
    perl) install -m 755 "$f" "$out/usr/bin/perl" ;;
    perl"$perl_version") ln -sf perl "$out/usr/bin/perl$perl_version" ;;
    *) install -m 755 "$f" "$out/usr/bin/" ;;
  esac
done

doc="$out/usr/share/doc/perl"
rm -rf "$doc" && mkdir -p "$doc/ossys" "$doc/libraries"
install -m 644 Artistic Copying README "$doc/"
install -m 644 "$here/build.sh" "$here/configure.sh" "$here/version.sh" "$here/config.sh" "$doc/ossys/"
install -m 644 cpan/Compress-Raw-Zlib/zlib-src/zlib.h "$doc/libraries/zlib.h"
install -m 644 cpan/Compress-Raw-Bzip2/bzip2-src/LICENSE "$doc/libraries/bzip2.LICENSE"
musl="$(cut -d' ' -f1 "$repo/.cache/sysroot/.built-from")"
tar -xzOf "$repo/.cache/toolchains/musl-$musl.tar.gz" "musl-$musl/COPYRIGHT" > "$doc/libraries/musl.COPYRIGHT"
cat > "$doc/SOURCE" <<EOT
Perl $perl_version (https://www.perl.org/): /usr/bin/perl, its library in /usr/lib/perl5/$perl_version and its scripts in
/usr/bin, as built for OSSys.

Perl is free software under the Artistic License (Artistic) or the GNU General Public License, version 1 or later
(Copying), at your choice; OSSys distributes it under the Artistic License. This is the Standard Version, compiled:

  The release:  $perl_url
                SHA-256 $perl_sha

OSSys changed none of the release's files. It was configured and compiled by ossys/build.sh (OSSys's
toolchains/ports/perl/build.sh, copied here with the files it uses): Perl's cross-compilation, with the answers of
Perl's Configure in ossys/config.sh, which ossys/configure.sh made by running Configure with its test programs run
inside OSSys (for that run only, two of Configure's checks were made to run their program through Configure's own
\$run, as the others do). No dynamic loading (every extension is linked into perl), 64-bit integers, no threads.
Left out: the manuals in pod/, the headers, libperl.a and the extensions' static libraries, manual pages.

Built into perl from the release: Compress::Raw::Zlib's zlib (the zlib licence, at the head of libraries/zlib.h) and
Compress::Raw::Bzip2's bzip2 (libraries/bzip2.LICENSE), each under its own licence as the release says.

Compiled for WebAssembly by OSSys's ossys-cc (clang and wasm-ld of wasi-sdk 34.0, then Binaryen passes over the
linked program: a check for signals in its loops, and Asyncify, as it forks), and statically linked with:
  musl $musl, the C library, with OSSys's port to wasm32 (MIT: libraries/musl.COPYRIGHT);
  compiler-rt's builtins, from LLVM (Apache-2.0 WITH LLVM-exception).
EOT
mark_built perl
echo "port: perl $perl_version: $(( $(stat -c %s "$out/usr/bin/perl") / 1024 )) KiB, library $(du -sk "$out/usr/lib/perl5" | cut -f1) KiB in $(find "$out/usr/lib/perl5" -type f | wc -l) files"
