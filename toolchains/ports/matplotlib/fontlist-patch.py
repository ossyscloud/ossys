"""Changes matplotlib's font_manager.py (the file named) so that a home with no font list of its own takes the image's.

matplotlib keeps its list of fonts in the user's cache directory and, where there is none, makes it by opening every
font of the system: in OSSys that fetches every font of the image (some 35 MiB) for the first figure of each new home,
and takes seconds (with "Matplotlib is building the font cache" printed after five). The image carries the list
instead, made when it is built (fontlist.sh beside this file) with the names of the system's font files it was made
from: it is used while the files found are exactly those, so a font the user has added, or an image whose fonts
differ, is still found by matplotlib's own scan. Either way the list then goes in the user's cache, as upstream's
does, and is read from there afterwards with no look at the system's files.
"""
import sys

path = sys.argv[1]
text = open(path, encoding="utf-8").read()
old = """    fm = FontManager()
    json_dump(fm, fm_path)
"""
new = '''    fm = _ossys_fontmanager() if try_read_cache else None
    if fm is not None:
        try:
            json_dump(fm, fm_path)
        except Exception:
            pass
        return fm
    fm = FontManager()
    json_dump(fm, fm_path)
'''
added = '''

def _ossys_system_fonts():
    """(OSSys) The font files outside matplotlib's own, as a new FontManager would find them."""
    return sorted({*findSystemFonts(fontext="afm"), *findSystemFonts(fontext="ttf")})


def _ossys_fontmanager():
    """(OSSys) The image's own list of fonts (/usr/share/matplotlib, made when the image was built), if the
    system's font files are those it was made from; None otherwise."""
    listed = f"/usr/share/matplotlib/fontlist-v{FontManager.__version__}"
    try:
        with open(listed + ".files", encoding="utf-8") as fh:
            if json.load(fh) != _ossys_system_fonts():
                return None
        fm = json_load(listed + ".json")
    except Exception:
        return None
    return fm if getattr(fm, "_version", object()) == FontManager.__version__ else None

'''
anchor = "\ndef _load_fontmanager("
if text.count(old) != 1 or text.count(anchor) != 1:
    sys.exit(f"fontlist-patch: {path} is not as expected")
text = text.replace(old, new).replace(anchor, added + anchor)
open(path, "w", encoding="utf-8").write(text)
