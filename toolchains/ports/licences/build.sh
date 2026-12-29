#!/usr/bin/env bash
# The image's licence notes that belong to no one recipe, staged in .cache/ports/out/usr/share/doc. Run last by
# `pnpm ports`, after every recipe whose releases it reads; it builds nothing and changes no other recipe.
#
#   /usr/share/doc/<name>/        the licence of a component whose own recipe ships none: OpenSSL, musl, Mbed TLS,
#                                 curl, libedit, CPython, QuickJS-ng, Dropbear, LLVM, the X programs and libraries,
#                                 onetrueawk, dash, libjpeg, zlib, libarchive, FreeType, libpng, libogg, libvorbis,
#                                 Opus, opusfile, SpeexDSP, iir1, double-conversion, lcms2,
#                                 SQLite.
#                                 Each text is taken from the release tarball the owning recipe pins (the tarball
#                                 must be in the cache and have the SHA-256 that recipe names, or this fails), with
#                                 a SOURCE note naming the release and the recipe. A directory a recipe has made
#                                 itself is left as it is.
#   /usr/share/doc/ossys/LICENSE  OSSys's own licence (BSD-3-Clause).
#   /usr/share/doc/LICENCES       the index: every component of the image, its licence, where its text is
#                                 (LICENCES beside this file).
#   /usr/share/doc/SOURCES.json   every archive each recipe fetched (name, version, address, SHA-256), its licence
#                                 (from the base's or its component's NOTICE), its patches, and its component's
#                                 repository and pinned commit (sources.ts beside this file, which says how): the
#                                 page's build makes the Source code page from it (ADR 0111).
#                                 Every SOURCE note in the staged tree is also given, as its last lines, where
#                                 OSSys's recipe it names is kept (its component's repository and pinned commit).
#   /usr/share/doc/ossys-source/  ossys-ports.tar.xz, OSSys's build scripts (the recipes and their patches, the
#                                 C library's port and the compiler wrappers, the steps after linking), which the
#                                 SOURCE notes name, and a README saying what it is. Made reproducibly (names
#                                 sorted, times, owners and modes fixed, one xz block), so the same files give
#                                 the same bytes and the image's content hash does not move.
source "$(dirname "$0")/../lib.sh"
here="$(port licences)"
docs="$out/usr/share/doc"
work="$ports/licences"

# What the archive holds: the build scripts, and what of OSSys's own they compile into programs or read; and of each
# component whose recipes are on the path (OSSYS_PORTS_PATH) in this tree, its ports/, component.json, LICENSE and NOTICE.
archived=(toolchains/ports toolchains/musl toolchains/wasi-sdk toolchains/binaryen toolchains/README.md
  packages/cli/src/freeze-build.ts packages/cli/src/freeze-section.ts scripts/build-programs.sh
  packages/c packages/quickjs packages/python/_ossysmodule.c packages/desktop/src/zones.ts LICENSE NOTICE components.json)
IFS=: read -ra path_dirs <<< "$OSSYS_PORTS_PATH"
for d in "${path_dirs[@]}"; do
  case "$d" in "$repo/toolchains/ports") ;; "$repo"/*) c="$(dirname "${d#"$repo"/}")"; archived+=("$c/ports" "$c/component.json" "$c/LICENSE" "$c/NOTICE") ;; esac
done
# (In a repository, its files there and any new ones not ignored; outside one, every file but compiled Python.)
list_files() {
  if git -C "$repo" rev-parse --git-dir >/dev/null 2>&1; then
    git -C "$repo" ls-files -co --exclude-standard -- "${archived[@]}"
  else
    (cd "$repo" && find "${archived[@]}" -type f -not -path '*/__pycache__/*')
  fi | while IFS= read -r f; do [ -f "$repo/$f" ] && printf '%s\n' "$f"; done | LC_ALL=C sort -u
}
mapfile -t files < <(list_files)
[ "${#files[@]}" -gt 100 ] || { echo "licences: only ${#files[@]} files to archive" >&2; exit 1; }
# (Each SOURCE note says where its recipe is kept, every time: a recipe run since may have written its note again.)
node "$here/sources.ts" --notes "$out"
# (What the recipes noted they fetched counts as input too: sources.ts reads it.)
noted=()
for f in "$ports"/sources/*.tsv; do [ -f "$f" ] && noted+=("$f"); done
# (Whether lldb is staged decides whether its licence is.)
lldb="$ports/lldb/root/usr/bin/lldb"
[ -f "$lldb" ] && noted+=("$ports/.lldb.built")
up_to_date licences "${files[@]/#/$repo/}" "${noted[@]}" && [ -f "$docs/LICENCES" ] && [ -f "$docs/SOURCES.json" ] && [ -f "$docs/ossys-source/ossys-ports.tar.xz" ] && exit 0

rm -rf "$work" && mkdir -p "$work"
# The directories this recipe made last time, which it makes again; any other that is there is a recipe's own.
made="$ports/.licences.made"
touch "$made"
mine=()

# release <recipe> <name prefix>: finds the release tarball a recipe pins whose name starts with the prefix, among the
# URLs the recipe names (its simple NAME=value variables filled in, and any given as release_vars, "NAME=value" a
# line); sets url, file and sha, and checks that the
# tarball is in the cache and that its SHA-256 is one the recipe names.
release() {
  local recipe prefix="$2" text k v u
  case "$1" in ports/*) recipe="$(port "$(cut -d/ -f2 <<<"$1")")/${1#ports/*/}" ;; *) recipe="$repo/toolchains/$1" ;; esac
  text="$(cat "$recipe")"
  while IFS='=' read -r k v; do
    v="${v%\"}"; v="${v#\"}"
    text="${text//\$\{$k\}/$v}"; text="${text//\$$k/$v}"
  done < <(grep -oE '(^|[[:space:]])[A-Za-z_][A-Za-z0-9_]*=("[^$" ]*"|[^$"'"'"' ;)]+)' "$recipe" | sed 's/^[[:space:]]*//'
    printf '%s' "${release_vars:-}")
  url=""
  for u in $(grep -oE 'https?://[^ "'"'"')]+' <<<"$text"); do
    case "$(basename "$u")" in "$prefix"*.tar.*|"$prefix"*.tgz) url="$u"; break ;; esac
  done
  [ -n "$url" ] || { echo "licences: no release named $prefix* in toolchains/$1" >&2; exit 1; }
  file="$ports/$(basename "$url")"
  [ -f "$file" ] || file="$repo/.cache/toolchains/$(basename "$url")"
  [ -f "$file" ] || { echo "licences: $(basename "$url") is not in the cache: run toolchains/$1 first" >&2; exit 1; }
  sha="$(sha256sum "$file" | cut -d' ' -f1)"
  grep -q "$sha" "$recipe" || { echo "licences: $file is not the release toolchains/$1 pins (SHA-256 $sha)" >&2; exit 1; }
}

# stage <doc> <recipe> <name prefix> <member[:as]>...: copies files of the release (paths below its top directory)
# into /usr/share/doc/<doc>, each under its own name or the one after the colon, and names the release in the
# directory's list for its SOURCE note.
stage() {
  local doc="$1" recipe="$2" prefix="$3"; shift 3
  if [ -d "$docs/$doc" ] && ! grep -qx "$doc" "$made" && [[ " ${mine[*]} " != *" $doc "* ]]; then
    echo "licences: /usr/share/doc/$doc is its recipe's own: left as it is"; return 0
  fi
  if [[ " ${mine[*]} " != *" $doc "* ]]; then
    rm -rf "${docs:?}/$doc"; mkdir -p "$docs/$doc"; mine+=("$doc")
    grep -qx "$doc" "$made" || echo "$doc" >> "$made"
  fi
  release "$recipe" "$prefix"
  local top tmp="$work/x" m as members=() tarball="$file"
  # (No bzip2 program is assumed on the build machine: Python unpacks a .tar.bz2, as the recipes do.)
  case "$file" in *.bz2) tarball="$work/release.tar"; python3 -I -c 'import bz2, sys; sys.stdout.buffer.write(bz2.open(sys.argv[1]).read())' "$file" > "$tarball" ;; esac
  top="$({ tar -tf "$tarball" 2>/dev/null || true; } | head -1)"; top="${top%%/*}"
  for m in "$@"; do members+=("$top/${m%%:*}"); done
  rm -rf "$tmp" && mkdir -p "$tmp"
  tar -xf "$tarball" -C "$tmp" "${members[@]}"
  for m in "$@"; do
    as="${m#*:}"; [ "$as" != "$m" ] || as="$(basename "$m")"
    install -m 644 "$tmp/$top/${m%%:*}" "$docs/$doc/$as"
  done
  printf '  %s\n    SHA-256 %s, built by toolchains/%s\n' "$url" "$sha" "$recipe" >> "$work/$doc.releases"
}

# note <doc> <text>: the directory's SOURCE: the text, then the releases its files came from.
note() {
  local doc="$1"
  [ -f "$work/$doc.releases" ] || return 0
  {
    printf '%s\n\nThe licence text here is taken unchanged from the release:\n\n' "$2"
    cat "$work/$doc.releases"
    printf '\nThe recipe named, with any patch or file of OSSys'"'"'s beside it, is in\n/usr/share/doc/ossys-source/ossys-ports.tar.xz (its README says what is there).\n'
  } > "$docs/$doc/SOURCE"
}

stage openssl ports/openssl/build.sh openssl- LICENSE.txt
note openssl "OpenSSL, as built for OSSys, unmodified: /bin/openssl, and libssl and libcrypto, linked into the
programs that use TLS or OpenSSL's ciphers (Python, OpenSSH, Alpine, Lynx, NeoMutt, wget, HexChat, WebDog, the X
server and others). Licence: Apache-2.0 (LICENSE.txt). This one copy serves every program that links it."

stage musl musl/build.sh musl- COPYRIGHT
note musl "musl, the C library every program of OSSys is linked with, with OSSys's port of it to WebAssembly
(wasm32): toolchains/musl in the archive below, whose overlay/ directories hold the files it adds or replaces,
some of them changed copies of musl's own. Licence: MIT (COPYRIGHT, which also lists the files under other
permissive terms)."

stage mbedtls ports/mbedtls/build.sh mbedtls- LICENSE
note mbedtls "Mbed TLS, unmodified, linked into curl (/bin/curl and the libcurl in git and ELinks). Licence: Apache-2.0
OR GPL-2.0-or-later (LICENSE). It is used under Apache-2.0 in /bin/curl and /bin/carrierd, and under GPL-2.0-or-later where it is
linked into a program under the GPL, version 2 (git)."

stage curl ports/curl/build.sh curl- COPYING
note curl "curl, as built for OSSys: /bin/curl, and libcurl, linked into git, ELinks, /bin/carrierd and other programs. Licence: curl's
(an MIT/X derivative; COPYING). OSSys's one change, a message in lib/cf-socket.c, is made by the recipe."

stage libedit ports/libedit/build.sh libedit- COPYING
note libedit "libedit (NetBSD's line editor), unmodified, linked into Python, sqlite3 and OpenSSH's tools. Licence:
BSD-3-Clause (COPYING)."

stage python ports/python/build.sh Python- LICENSE
note python "CPython, as built for OSSys: /bin/python and /bin/python-sci, and the standard library in
/usr/lib/python3.14. Licence: the PSF licence and the others LICENSE lists for parts of it. OSSys's changes are made
by toolchains/ports/python/patches.py (and, for python-sci, by toolchains/ports/python-sci)."

stage quickjs ports/quickjs/build.sh v LICENSE
note quickjs "QuickJS-ng, as built for OSSys: /bin/qjs, with OSSys's module (packages/quickjs in the archive below).
Licence: MIT (LICENSE). Two edits of qjs.c are made by the recipe."

stage dropbear ports/dropbear/build.sh dropbear- LICENSE
note dropbear "Dropbear's SSH client (dbclient, dropbearkey, dropbearconvert: one program, dropbearmulti), with OSSys's
x11-forwarding.patch beside the recipe. Licence: MIT, with libtomcrypt and libtommath in the public domain
(LICENSE)."

stage llvm ports/llvm/build.sh llvm-project- llvm/LICENSE.TXT:llvm-LICENSE.TXT clang/LICENSE.TXT:clang-LICENSE.TXT \
  lld/LICENSE.TXT:lld-LICENSE.TXT mlir/LICENSE.TXT:mlir-LICENSE.TXT flang/LICENSE.TXT:flang-LICENSE.TXT \
  flang-rt/LICENSE.TXT:flang-rt-LICENSE.TXT libcxx/LICENSE.TXT:libcxx-LICENSE.TXT \
  libcxxabi/LICENSE.TXT:libcxxabi-LICENSE.TXT libunwind/LICENSE.TXT:libunwind-LICENSE.TXT \
  openmp/LICENSE.TXT:openmp-LICENSE.TXT compiler-rt/LICENSE.TXT:compiler-rt-LICENSE.TXT
note llvm "The LLVM project's parts in OSSys: the compiler in the image (clang, lld, the LLVM tools as /usr/bin/llvm,
MLIR's tools, flang and its runtime), and the C++ runtime (libc++, libc++abi, libunwind) and OpenMP's runtime that
programs are linked with. Licence: Apache-2.0 WITH LLVM-exception (each part's LICENSE.TXT, with the notices of
what it includes). OSSys changed files of the release: toolchains/ports/llvm/patches and
toolchains/ports/openmp/patches, in the archive below, are the changes, each a notice of the files it modifies.
The compiler that built every program (wasi-sdk's clang and its compiler-rt builtins, linked into programs) is
the same project's, under the same licence; the archive's README names it."

if [ -f "$lldb" ]; then
  stage lldb ports/lldb/build.sh llvm-project- lldb/LICENSE.TXT
  # (libxml2's own text goes with it: the image has no other copy where the components that link it are left out.)
  tar -xJf "$ports/libxml2-2.15.4.tar.xz" -O libxml2-2.15.4/Copyright > "$docs/lldb/libxml2-Copyright"
  note lldb "LLDB, LLVM's debugger, as built for OSSys: /usr/bin/lldb. It contains LLVM's and clang's libraries. Licence:
Apache-2.0 WITH LLVM-exception (LICENSE.TXT). OSSys changed two files of the release: toolchains/ports/lldb/patches, in
the archive below, are the changes, each a notice of the file it modifies. Linked into it are libedit (BSD-3-Clause:
/usr/share/doc/libedit), ncurses (MIT, X11-style: /usr/share/doc/ncurses) and libxml2 2.15.4 (MIT: libxml2-Copyright)."
elif grep -qx lldb "$made"; then rm -rf "${docs:?}/lldb"
fi

stage xossys ports/xorg-server/build.sh xorg-server- COPYING
note xossys "Xossys, the X server on OSSys's desktop: the kdrive server of the X.Org server's release, with OSSys's own
display driver (toolchains/ports/xossys/src) and patches. Licence: MIT/X11 and the related terms in COPYING."
stage xterm ports/xterm/build.sh xterm- COPYING
note xterm "xterm, unmodified. Licence: MIT/X11 (COPYING)."
stage twm ports/twm/build.sh twm- COPYING
note twm "twm, unmodified. Licence: MIT/X11 (COPYING)."
stage xkbcomp ports/xkbcomp/build.sh xkbcomp- COPYING
note xkbcomp "xkbcomp, unmodified. Licence: MIT/X11 and HPND (COPYING)."
# The clients (one program, xclients, under their names), from the releases x11-clients/build.sh lists as `app`.
while read -r _ tar _; do
  release_vars="tar=$tar"$'\n' stage x11-clients ports/x11-clients/build.sh "${tar%-*}-" "COPYING:COPYING.${tar%-*}"
done < <(grep -E '^app [a-z]+-[0-9.]+ [0-9a-f]{64}' "$(port x11-clients)/build.sh")
note x11-clients "The X clients xclock, xeyes, xev, xdpyinfo, xwininfo, xprop, xwd, xauth and xsetroot: one program here,
/usr/bin/xclients, each compiled unmodified with its names given a prefix. Licence: MIT/X11 (COPYING.<name>)."
for lib in libx11:libX11 libxcb:libxcb libxau:libXau libxext:libXext libxt:libXt libxaw:libXaw libxmu:libXmu \
  libxpm:libXpm libice:libICE libsm:libSM libxi:libXi libxtst:libXtst libxrandr:libXrandr libxrender:libXrender \
  libxfixes:libXfixes libxcursor:libXcursor libxkbfile:libxkbfile libxfont2:libXfont2 libfontenc:libfontenc \
  pixman:pixman xtrans:xtrans; do
  stage x11-libraries "ports/${lib%%:*}/build.sh" "${lib#*:}-" "COPYING:COPYING.${lib#*:}"
done
note x11-libraries "The X libraries linked into the X server and the X programs (and the GTK applications, which carry
their own copies of these texts). Licence: MIT/X11 and the related terms in each COPYING.<library>. libXt's
wait-for-something.patch is OSSys's, beside its recipe."

stage awk ports/awk/build.sh 2 LICENSE
note awk "The One True Awk (onetrueawk), unmodified: /bin/awk. Licence: its own, MIT-like (LICENSE)."
stage dash ports/dash/build.sh dash- COPYING
note dash "dash, unmodified: /bin/dash and /bin/sh. Licence: BSD-3-Clause, with the files COPYING names under other
terms (mksignames.c, under the GPL, is used only while building)."
stage libjpeg ports/libjpeg/build.sh jpegsrc. README
note libjpeg "The Independent JPEG Group's libjpeg, unmodified, linked into the programs that read JPEG (WebDog,
xplanet, AbiWord, nxproxy and others). Its terms are under LEGAL ISSUES in README. As they ask:
this software is based in part on the work of the Independent JPEG Group."
stage zlib ports/zlib/build.sh zlib- LICENSE
note zlib "zlib, unmodified, linked into most programs that compress. Licence: Zlib (LICENSE)."
stage libarchive ports/libarchive/build.sh libarchive- COPYING
note libarchive "libarchive, unmodified, linked into /bin/archivefs, which opens archives as directories. Licence:
BSD-2-Clause, with the files COPYING names under other permissive terms (COPYING)."
stage freetype ports/freetype/build.sh freetype- LICENSE.TXT docs/FTL.TXT
note freetype "FreeType, unmodified, linked into the programs that draw text from fonts. Licence: the FreeType
Licence (FTL.TXT) or GPL-2.0-or-later, at the user's choice (LICENSE.TXT); OSSys's programs under the GPL take it
under the GPL, the others under the FTL. Portions of this software are copyright The FreeType Project
(www.freetype.org). All rights reserved."
stage libpng ports/libpng/build.sh libpng- LICENSE
note libpng "libpng, unmodified, linked into the programs that read or write PNG. Licence: libpng-2.0 (LICENSE)."
stage libogg ports/libogg/build.sh libogg- COPYING
note libogg "libogg, unmodified, linked into FFmpeg and the games that play Ogg Vorbis. Licence: BSD-3-Clause (COPYING)."
stage libvorbis ports/libvorbis/build.sh libvorbis- COPYING
note libvorbis "libvorbis, unmodified, linked into FFmpeg and the games that play Ogg Vorbis. Licence: BSD-3-Clause
(COPYING)."
stage opus ports/opus/build.sh opus- COPYING
note opus "Opus, unmodified, linked into DOSBox Staging (the MS-DOS personality) through opusfile. Licence: BSD-3-Clause,
with the patent licences COPYING names (COPYING)."
stage opusfile ports/opusfile/build.sh opusfile- COPYING
note opusfile "opusfile, unmodified, linked into DOSBox Staging (the MS-DOS personality), which reads CD audio kept as Opus
files with it. Licence: BSD-3-Clause (COPYING)."
stage speexdsp ports/speexdsp/build.sh speexdsp- COPYING
note speexdsp "SpeexDSP, unmodified, linked into DOSBox Staging (the MS-DOS personality), whose mixer resamples with it.
Licence: BSD-3-Clause (COPYING)."
stage iir1 ports/iir1/build.sh 1.11.1 COPYING
note iir1 "iir1, unmodified, linked into DOSBox Staging (the MS-DOS personality), whose mixer filters with it. Licence:
MIT (COPYING)."
stage double-conversion ports/double-conversion/build.sh double-conversion- LICENSE
note double-conversion "double-conversion, unmodified, linked into Inkscape (the optional graphics component), whose geometry
library reads and writes numbers with it. Licence: BSD-3-Clause (LICENSE)."
stage lcms2 ports/lcms2/build.sh lcms2- LICENSE
note lcms2 "Little CMS 2, unmodified and without its plugins, linked into Inkscape (the optional graphics component) for
colour management. Licence: MIT (LICENSE)."

# SQLite has no licence file: its sources carry the dedication to the public domain, quoted here.
stage sqlite ports/sqlite/build.sh sqlite-autoconf- sqlite3.h:.sqlite3.h
if [ -f "$docs/sqlite/.sqlite3.h" ]; then
  sed -n '2,10p' "$docs/sqlite/.sqlite3.h" | sed 's/^\*\* \{0,1\}//' > "$docs/sqlite/NOTICE"
  rm "$docs/sqlite/.sqlite3.h"
  grep -q 'disclaims copyright' "$docs/sqlite/NOTICE" || { echo "licences: SQLite's dedication not found in sqlite3.h" >&2; exit 1; }
fi
note sqlite "SQLite, unmodified: /usr/bin/sqlite3 and the library in Python. SQLite is in the public domain; NOTICE is
the dedication at the head of its sources (sqlite3.h)."

# OSSys's own licence.
rm -rf "$docs/ossys" && mkdir -p "$docs/ossys"
install -m 644 "$repo/LICENSE" "$docs/ossys/LICENSE"

# The index.
install -m 644 "$here/LICENCES" "$docs/LICENCES"

# What each recipe fetched, with its licence and its component's repository and commit.
node "$here/sources.ts" "$docs/SOURCES.json"
chmod 644 "$docs/SOURCES.json"
# (And the notes written above end the same way as the recipes' own.)
node "$here/sources.ts" --notes "$out"

# ---- The build scripts ----
src="$docs/ossys-source"
rm -rf "$src" && mkdir -p "$src"
# (Nothing secret goes in: no environment file, no private key.)
for f in "${files[@]}"; do
  case "$(basename "$f")" in .env|.env.*) [ "$(basename "$f")" = .env.example ] || { echo "licences: $f would be archived" >&2; exit 1; } ;; esac
  ! grep -q -e '-----BEGIN [A-Z ]*PRIVATE KEY-----' "$repo/$f" || { echo "licences: $f holds a private key" >&2; exit 1; }
done
printf '%s\n' "${files[@]}" > "$work/files"
(cd "$repo" && tar --create --format=gnu --no-recursion --verbatim-files-from --files-from="$work/files" \
  --mtime=@0 --owner=0 --group=0 --numeric-owner --mode='u=rwX,go=rX' --transform='s,^,ossys/,' \
  | xz -9e -T1 -c > "$src/ossys-ports.tar.xz")
chmod 644 "$src/ossys-ports.tar.xz"
wasi="$(sed -n 's/^VERSION=//p' "$repo/toolchains/wasi-sdk/install.sh")"
binaryen="$(sed -n 's/^VERSION=//p' "$repo/toolchains/binaryen/install.sh")"
musl="$(sed -n 's/^MUSL_VERSION=//p' "$repo/toolchains/musl/build.sh")"
cat > "$src/README" <<EOT
OSSys's build scripts
=====================

ossys-ports.tar.xz holds the scripts OSSys built this image's ported programs with, as they were when the image
was made (unpack it with: tar -xJf ossys-ports.tar.xz; everything is under ossys/):

  ossys/toolchains/ports/<name>/      one recipe a port: build.sh, which fetches the release, configures, builds
                                      and installs it; the patches, OSSys's own source files and other inputs
                                      beside it; and, for a program whose waits can be frozen, its wait-path
                                      list (<name>.freeze). lib.sh is shared by every recipe.
  ossys/components/<component>/ports/<name>/
                                      the same, for the recipes of a component of OSSys (components.json names
                                      them: the GNU userland, WebDog, the GTK stack and applications, the games,
                                      MuPDF and Ghostscript), each with its component.json, LICENSE and NOTICE
                                      (which of its files are under which licence).
  ossys/toolchains/musl/              the C library's port to WebAssembly (build.sh and the overlay of files
                                      added to or replacing musl $musl's), the compiler wrappers ossys-cc and
                                      ossys-c++, and the steps they run after linking.
  ossys/toolchains/wasi-sdk/, ossys/toolchains/binaryen/
                                      the install scripts that pin the toolchain (below).
  ossys/packages/cli/src/freeze-build.ts, freeze-section.ts
                                      the step after linking for a program with a section "ossys.freeze".
  ossys/packages/c/, packages/quickjs/, packages/python/_ossysmodule.c, packages/desktop/src/zones.ts
                                      files of OSSys's own that recipes compile into programs or read.
  ossys/scripts/build-programs.sh     builds OSSys's own C programs.
  ossys/LICENSE                       OSSys's licence.

Every SOURCE note in /usr/share/doc (and in an application's doc/) that names a path under OSSys's toolchains/,
components/ or packages/, refers to a file in this archive.

The releases. Each recipe names the release it builds by its URL and SHA-256, and checks the download against
that hash before it unpacks it; the SOURCE notes repeat them. Those releases are the upstream projects' own,
from the places their URLs name.

The toolchain. Programs were compiled by ossys-cc and ossys-c++, which run the clang and lld of wasi-sdk
$wasi (the WebAssembly project's, published at https://github.com/WebAssembly/wasi-sdk/releases), and
Binaryen version $binaryen (wasm-opt; https://github.com/WebAssembly/binaryen/releases) for the steps after
linking. toolchains/wasi-sdk/install.sh and toolchains/binaryen/install.sh name the exact files and their
SHA-256.

The step after linking. A program built with a wait-path list (a file <name>.freeze beside its recipe) was
post-processed by packages/cli/src/freeze-build.ts with that list, or by ossys-cc itself where the recipe sets
OSSYS_CC_FREEZE_LIST: Binaryen's Asyncify is applied to the functions listed and the program gains a section
"ossys.freeze" naming them. This changes how the program can be paused, not what it does. Programs with a section
"ossys.freeze" were post-processed in this way with the list beside their recipe, whether or not their SOURCE
note says so (WebDog's, FFmpeg's, MuPDF's and others').

Licences. OSSys's own files in the archive (the recipes, the scripts, the C library's port where it is not
musl's, the wait-path lists) are under OSSys's licence, BSD-3-Clause (ossys/LICENSE). A patch, and a file
changed from an upstream one or compiled into an upstream program from that program's own source, is under the
licence of the work it patches or comes from, as the file's header or the recipe says. /usr/share/doc/LICENCES
lists every component of the image with its licence.

The OSSys project. To reach the project that made this image: https://github.com/ossyscloud. Other notes here
(the SOURCE notes, /usr/share/doc/LICENCES) say "ask the OSSys project", or name it as the contact for a program
it modified: that is the address.
EOT
chmod 644 "$src/README"

printf '%s\n' "${mine[@]}" > "$made"
# (The index names files other recipes ship too: say which are not in this build.)
while read -r path; do
  for root in "$out" "$ports/x11/root" "$ports/llvm/root" "$ports/npm/root" "$repo/packages/image/root"; do
    [ -e "$root$path" ] && continue 2
  done
  # (A group's directory, /usr/systems/<name>, is staged apart, in .cache/ports/systems/<name>.)
  case "$path" in /usr/systems/*) [ -e "$ports${path#/usr}" ] && continue ;; esac
  case "$path" in *'*'*) continue ;; /apps/*) [ -e "$repo/packages${path}" ] && continue; for d in "${path_dirs[@]}"; do [ -e "$(dirname "$d")$path" ] && continue 3; done ;; /usr/share/doc/iconset-*) continue ;; esac
  echo "licences: the index names $path, not in this build"
done < <(grep -oE '/(usr|apps|etc)/[^ ]*' "$here/LICENCES" | sed 's/[,;.)]*$//' | sort -u)
mark_built licences
echo "port: licences -> $docs: ${#mine[@]} directories, LICENCES, ossys-source ($(( $(stat -c %s "$src/ossys-ports.tar.xz") / 1024 )) KiB, ${#files[@]} files)"
