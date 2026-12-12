#!/usr/bin/env bash
# Noto Sans CJK and Noto Color Emoji (SIL Open Font Licence 1.1), staged in .cache/ports/out/usr/share/fonts/noto: the
# fonts for Chinese, Japanese and Korean text and for emoji, which no other font of the image has. Data only; nothing
# is compiled. Programs that draw text from /usr/share/fonts find them (WebDog's fallback scan); a GTK program's
# fonts.conf names its own directories and so does not.
#
#   NotoSansCJKsc-Regular.otf   16.4 MB, regular weight only. The regional "sc" file of Noto Sans CJK 2.004 (tag
#                               Sans2.004 of notofonts/noto-cjk): every glyph for simplified and traditional Chinese,
#                               kana, kanji and hangul (about 65,000 characters), with the simplified forms where the
#                               regions differ (the character map has one glyph a character; the Han forms of Japan,
#                               Korea and Taiwan are glyph variants a page's language would pick, and WebDog does not
#                               pick). The .ttc of all regions' forms is 4 times the size for the same characters.
#   NotoColorEmoji.ttf          10.7 MB, colour bitmaps (CBDT: PNG strikes of 136 by 128 pixels at 109 ppem), emoji
#                               of Unicode 18 (tag v2026-09-24-unicode18_0 of googlefonts/noto-emoji), the flags and
#                               the sequences (skin tones, families, keycaps) as ligatures.
#   coverage                    one line a font above: its file name, "text" or "emoji", and the characters its
#                               character map has as hexadecimal ranges (of the CJK font only the Hangul Jamo, the
#                               enclosed numbers and U+2E80 up: its Latin, Greek and Cyrillic are other fonts' work). A program that wants a character no other
#                               font has reads this one small file (about 30 KB) instead of opening the fonts, so a
#                               page that wants one odd character fetches neither (the image's files come to the
#                               browser when first read: docs/ref/filesystems.md). Made here from the fonts' own
#                               character maps; the fonts are opened for no other purpose.
#   OFL-*.txt                   each font's licence, as the release has it. (LICENCES in /usr/share/doc says where.)
# To run it alone: toolchains/ports/fonts-noto/build.sh (or `pnpm ports fonts-noto`).
source "$(dirname "$0")/../lib.sh"
up_to_date fonts-noto && [ -f "$out/usr/share/fonts/noto/coverage" ] && exit 0
command -v python3 >/dev/null || { echo "port: fonts-noto needs python3 on the build machine" >&2; exit 1; }

cjk_url=https://github.com/notofonts/noto-cjk/raw/Sans2.004/Sans/OTF/SimplifiedChinese/NotoSansCJKsc-Regular.otf
cjk_sha=2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b
cjk_licence_url=https://github.com/notofonts/noto-cjk/raw/Sans2.004/LICENSE
cjk_licence_sha=6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2
emoji_url=https://github.com/googlefonts/noto-emoji/raw/v2026-09-24-unicode18_0/2D/fonts/NotoColorEmoji.ttf
emoji_sha=15671215ab769fdc7162a045d56fd7d7e477c51b04e6b3c761d914d8fdd6cc44
emoji_licence_url=https://github.com/googlefonts/noto-emoji/raw/v2026-09-24-unicode18_0/LICENSE
emoji_licence_sha=500bb1ccf43df7bbb522112f9133a52b16e1c35e809632f5d8609b179152de5b

# get <url> <sha256>: the file in the cache, downloaded once and checked each time.
get() {
  local file="$ports/fonts-noto-$(basename "$(dirname "$1")")-$(basename "$1")"
  [ -f "$file" ] || curl -fsSL -o "$file" "$1"
  echo "$2  $file" | sha256sum -c - >/dev/null || { echo "port: fonts-noto: $1 is not the file pinned" >&2; exit 1; }
  echo "$file"
}
cjk="$(get $cjk_url $cjk_sha)"
emoji="$(get $emoji_url $emoji_sha)"
cjk_licence="$(get $cjk_licence_url $cjk_licence_sha)"
emoji_licence="$(get $emoji_licence_url $emoji_licence_sha)"

dest="$out/usr/share/fonts/noto"
rm -rf "$dest" && mkdir -p "$dest"
install -m 644 "$cjk" "$dest/NotoSansCJKsc-Regular.otf"
install -m 644 "$emoji" "$dest/NotoColorEmoji.ttf"
install -m 644 "$cjk_licence" "$dest/OFL-NotoSansCJK.txt"
install -m 644 "$emoji_licence" "$dest/OFL-NotoColorEmoji.txt"
cat > "$dest/SOURCE" <<EOF
Noto Sans CJK 2.004 (NotoSansCJKsc-Regular.otf), from
  $cjk_url
  SHA-256 $cjk_sha
Noto Color Emoji, Unicode 18 release (NotoColorEmoji.ttf), from
  $emoji_url
  SHA-256 $emoji_sha
Both are unmodified, under the SIL Open Font License 1.1 (OFL-*.txt). "coverage" is made from their character maps by
toolchains/ports/fonts-noto/build.sh, in /usr/share/doc/ossys-source/ossys-ports.tar.xz.
EOF

# The character maps: the Unicode subtable of format 12 (else 4) of each font, as ranges.
python3 -I - "$dest/coverage" "NotoSansCJKsc-Regular.otf=text=$dest/NotoSansCJKsc-Regular.otf" \
    "NotoColorEmoji.ttf=emoji=$dest/NotoColorEmoji.ttf" <<'PY'
import struct, sys

def cmap_chars(path):
    d = open(path, "rb").read()
    n = struct.unpack(">H", d[4:6])[0]
    cm = None
    for i in range(n):
        tag, _, off, ln = struct.unpack(">4sIII", d[12 + 16 * i:28 + 16 * i])
        if tag == b"cmap":
            cm = off
    if cm is None:
        raise SystemExit("no cmap in " + path)
    nt = struct.unpack(">H", d[cm + 2:cm + 4])[0]
    best = None
    for i in range(nt):
        plat, enc, off = struct.unpack(">HHI", d[cm + 4 + 8 * i:cm + 12 + 8 * i])
        fmt = struct.unpack(">H", d[cm + off:cm + off + 2])[0]
        if (plat, enc, fmt) == (3, 10, 12) or (plat == 0 and fmt == 12):
            best = (12, cm + off)
        elif best is None and fmt == 4 and (plat, enc) in ((3, 1), (0, 3), (0, 4)):
            best = (4, cm + off)
    if best is None:
        raise SystemExit("no Unicode character map in " + path)
    fmt, at = best
    out = []
    if fmt == 12:
        ng = struct.unpack(">I", d[at + 12:at + 16])[0]
        for g in range(ng):
            a, b, gid = struct.unpack(">III", d[at + 16 + 12 * g:at + 28 + 12 * g])
            if gid + (b - a) > 0 and not (gid == 0 and a == b):
                out.append((a, b))
    else:
        segx2 = struct.unpack(">H", d[at + 6:at + 8])[0]
        seg = segx2 // 2
        ends = struct.unpack(">%dH" % seg, d[at + 14:at + 14 + segx2])
        starts = struct.unpack(">%dH" % seg, d[at + 16 + segx2:at + 16 + 2 * segx2])
        for a, b in zip(starts, ends):
            if a != 0xffff:
                out.append((a, b))
    out.sort()
    merged = []
    for a, b in out:
        if merged and a <= merged[-1][1] + 1:
            merged[-1] = (merged[-1][0], max(b, merged[-1][1]))
        else:
            merged.append((a, b))
    return merged

with open(sys.argv[1], "w") as f:
    f.write("# fonts-noto coverage: file, text or emoji, then the characters of its character map as hexadecimal ranges\n")
    for spec in sys.argv[2:]:
        name, kind, path = spec.split("=", 2)
        r = cmap_chars(path)
        if name.startswith("NotoSansCJK"):
            # Only what the CJK font is for: its Latin, Greek, Cyrillic and symbols are the other fonts' business,
            # and a page that misses one of those must not make the browser fetch 16 MB for it.
            keep = [(0x1100, 0x11ff), (0x2460, 0x24ff), (0x2e80, 0x10ffff)]
            r = [(max(a, lo), min(b, hi)) for a, b in r for lo, hi in keep if a <= hi and b >= lo]
        f.write("%s %s %s\n" % (name, kind, ",".join("%x" % a if a == b else "%x-%x" % (a, b) for a, b in r)))
PY
chmod 644 "$dest/coverage"
mark_built fonts-noto
echo "port: fonts-noto -> $(du -sk "$dest" | cut -f1) KiB (coverage $(stat -c %s "$dest/coverage") bytes)"
