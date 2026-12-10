"""What the SDL helper libraries' test programs read, made by the recipe (toolchains/ports/sdl2-libs/build.sh).

    python3 -I data.py <dejavu-fonts-ttf-2.37.tar.bz2> <out-dir>

Writes into out-dir:
  DejaVuSans.ttf  from the pinned DejaVu release (for libs.c, and compiled into show.c)
  test.png        16 by 8, RGBA, every pixel known: (16x, 32y, 255 - 8x, 128 where (x + y) % 5 == 0 else 255)
  test.zip        city/data.xml and readme.txt, deflated (for PhysicsFS and libxml2)
  show-data.h     the font and a 24 by 24 picture of four coloured quarters, as C arrays, for show.c
"""
import io
import os
import struct
import sys
import tarfile
import zipfile
import zlib


def png(width, height, rows, colour_type):
    """A PNG of 8-bit rows (bytes, without filter bytes): colour type 2 (RGB) or 6 (RGBA)."""
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    raw = b"".join(b"\0" + r for r in rows)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, colour_type, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def c_array(name, data):
    lines = [f"static const unsigned char {name}[{len(data)}] = {{"]
    for i in range(0, len(data), 24):
        lines.append("  " + ",".join(str(b) for b in data[i:i + 24]) + ",")
    lines.append("};")
    return "\n".join(lines) + "\n"


fonts, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)

with tarfile.open(fonts) as t:
    member = next(m for m in t.getmembers() if m.name.endswith("/ttf/DejaVuSans.ttf"))
    font = t.extractfile(member).read()
with open(os.path.join(out, "DejaVuSans.ttf"), "wb") as f:
    f.write(font)

rows = []
for y in range(8):
    rows.append(bytes(v for x in range(16) for v in (16 * x, 32 * y, 255 - 8 * x, 128 if (x + y) % 5 == 0 else 255)))
with open(os.path.join(out, "test.png"), "wb") as f:
    f.write(png(16, 8, rows, 6))

xml = (b'<?xml version="1.0" encoding="UTF-8"?>\n<city name="Testville" year="1990">\n'
       b'  <building kind="house" x="1" y="2"/>\n  <building kind="farm" x="3" y="4"/>\n'
       b'  <building kind="school" x="5" y="6"/>\n</city>\n')
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("city/data.xml", xml)
    z.writestr("readme.txt", b"PhysicsFS reads this from a zip.\n")
with open(os.path.join(out, "test.zip"), "wb") as f:
    f.write(buf.getvalue())

quarters = [[(220, 30, 30), (30, 200, 30)], [(30, 30, 220), (240, 220, 20)]]
picture = png(24, 24, [bytes(v for x in range(24) for v in quarters[y // 12][x // 12]) for y in range(24)], 2)
with open(os.path.join(out, "show-data.h"), "w") as f:
    f.write("/* Made by toolchains/ports/sdl2-libs/test/data.py: DejaVu Sans 2.37 (Bitstream Vera's licence) and a picture. */\n")
    f.write(c_array("font_ttf", font))
    f.write(c_array("picture_png", picture))
