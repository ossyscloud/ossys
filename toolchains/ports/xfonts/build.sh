#!/usr/bin/env bash
# The X fonts: a small set of the misc bitmap fonts, as PCF files compressed with gzip, with fonts.dir
# and fonts.alias, staged in .cache/ports/x11/root/usr/share/fonts/X11/misc (where the image would carry
# them). Nothing is compiled for OSSys: every file is made on the build machine. The X server is given the
# directory as its font path (-fp /usr/share/fonts/X11/misc,built-ins in x11-clients/test/test.sh).
#
# Why these: without them the server has only libXfont2's built-in "fixed" (ISO 8859-1) and "cursor".
# In a UTF-8 locale (C.UTF-8, which Xlib's locale.alias takes as en_US.UTF-8) xterm then stops with
# BadFont, as it asks for an ISO 10646 font, and every Xt program warns "Missing charsets in String to
# FontSet conversion": Xt's default font set asks for a font in each of the seventeen character sets the
# locale's XLC_LOCALE lists, falling back to any font of the set ("*"). So the set here is:
#   - 6x13 and 9x15, medium and bold, in ISO 10646-1 (whole), and made into the eight-bit sets the locale
#     lists (ISO 8859-1, -2, -3, -4, -5, -7, -9, -13, -14, -15; KOI8-R for the medium ones) by ucs2any;
#   - 7x14 in JIS X 0201 (half-width katakana) and k14 in JIS X 0208, both from font-misc-misc;
#   - one font each for KS C 5601 (Daewoo's 16-pixel Mincho) and GB 2312 (ISAS's 16-pixel Fangsong);
#   - 10x20 in ISO 10646-1, xterm's font when the X server works at a density above 1 (its X resources say
#     so), where 6x13 would be half the size on the desktop; alias 10x20;
#   - the cursor font, and aliases: fixed and 6x13 (6x13 ISO 8859-1, as on other systems: a program in a
#     UTF-8 locale, xterm among them, finds the ISO 10646 font of the same name), variable and 6x13bold
#     (its bold), 9x15 and 9x15bold.
# The three CJK fonts are 0.66 MiB of the 1.2 MiB; without them only the Xt warning comes back.
#
# Tools: ucs2any is built here from font-util (into .cache/ports/xfonts-host); bdftopcf and mkfontdir are
# the build machine's (Debian's xfonts-utils). To run it alone:
#   toolchains/ports/xfonts/build.sh
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
up_to_date xfonts && exit 0
for t in bdftopcf mkfontdir gzip python3; do
  command -v "$t" >/dev/null || { echo "port: xfonts needs $t on the build machine (xfonts-utils)" >&2; exit 1; }
done

xbase=https://www.x.org/releases/individual/font
misc="$(fetch_xz $xbase/font-misc-misc-1.1.3.tar.xz 79abe361f58bb21ade9f565898e486300ce1cc621d5285bec26e14b6a8618fed)"
cursor="$(fetch_xz $xbase/font-cursor-misc-1.0.4.tar.xz 25d9c9595013cb8ca08420509993a6434c917e53ca1fec3f63acd45a19d4f982)"
util="$(fetch_xz $xbase/font-util-1.4.1.tar.xz 5c9f64123c194b150fee89049991687386e6ff36ef2af7b80ba53efaf368cc95)"
daewoo="$(fetch_xz $xbase/font-daewoo-misc-1.0.4.tar.xz f63c8b3dc8f30098cb868b7db2c2c0c8b5b3fd2cefd044035697a43d4c7a4f31)"
isas="$(fetch_xz $xbase/font-isas-misc-1.0.4.tar.xz 47e595bbe6da444b9f6fcaa26539abc7ba1989e23afa6cdc49e22e484cc438fc)"

host="$ports/xfonts-host"
mkdir -p "$host"
gcc -O2 -o "$host/ucs2any" "$util/ucs2any.c"

work="$ports/xfonts-work"
rm -rf "$work"; mkdir -p "$work"
cd "$work"
for f in 6x13 6x13B 9x15 9x15B 7x14 10x20; do cp "$misc/$f.bdf" .; done
cp "$misc/k14.bdf" "$daewoo/hanglm16.bdf" "$isas/gb16fs.bdf" "$cursor/cursor.bdf" .
eight=(ISO8859-1 ISO8859-2 ISO8859-3 ISO8859-4 ISO8859-5 ISO8859-7 ISO8859-9 ISO8859-13 ISO8859-14 ISO8859-15)
# (One set to a run, as font-misc-misc's own Makefile does: ucs2any 1.4.1 overruns a buffer when it is
# given several.)
for f in 6x13 6x13B 9x15 9x15B; do
  sets=("${eight[@]}")
  case "$f" in *B) ;; *) sets+=(KOI8-R) ;; esac
  for e in "${sets[@]}"; do quietly ucs2any.log "$host/ucs2any" "$f.bdf" "$util/map-$e" "$e"; done
done
quietly ucs2any.log "$host/ucs2any" 7x14.bdf "$util/map-JISX0201.1976-0" JISX0201.1976-0
rm 7x14.bdf

dest="$ports/x11/root/usr/share/fonts/X11/misc"
rm -rf "$dest"; mkdir -p "$dest"
for b in *.bdf; do
  bdftopcf -t "$b" | gzip -9n > "$dest/${b%.bdf}.pcf.gz"
done
(cd "$dest" && mkfontdir .)
cat > "$dest/fonts.alias" <<'ALIAS'
! Short names for the fonts in this directory (toolchains/ports/xfonts/build.sh).
fixed        -misc-fixed-medium-r-semicondensed--13-120-75-75-c-60-iso8859-1
variable     -misc-fixed-bold-r-semicondensed--13-120-75-75-c-60-iso8859-1
6x13         -misc-fixed-medium-r-semicondensed--13-120-75-75-c-60-iso8859-1
6x13bold     -misc-fixed-bold-r-semicondensed--13-120-75-75-c-60-iso8859-1
9x15         -misc-fixed-medium-r-normal--15-140-75-75-c-90-iso8859-1
9x15bold     -misc-fixed-bold-r-normal--15-140-75-75-c-90-iso8859-1
10x20        -misc-fixed-medium-r-normal--20-200-75-75-c-100-iso10646-1
ALIAS
# Each font's licence travels with it (the misc fonts are public domain; the others say so in COPYING).
for d in "$misc" "$cursor" "$daewoo" "$isas"; do
  cp "$d/COPYING" "$dest/COPYING.$(basename "$d" | sed -E 's/-[0-9.]+$//')"
done
rm -rf "$work"
n=$(grep -c . "$dest/fonts.dir"); n=$((n - 1))
mark_built xfonts
echo "port: X fonts: $n fonts, $(du -sk "$dest" | cut -f1) KiB in $dest"
