#!/usr/bin/env python3
# The "3D" icon set for OSSys: chunky, glossy, shaded sprites drawn from a few
# shared primitives (document page, folder, badge, gloss, shadow).
# Copyright (c) 2026, the OSSys authors. BSD-3-Clause.
# Usage: python3 make.py OUTDIR
import math, os, re, sys

O = "#2a3340"          # outline
FONT = 'font-family="sans-serif" font-weight="bold"'


def hx(c):
    c = c.lstrip("#")
    return [int(c[i:i + 2], 16) for i in (0, 2, 4)]


def mix(c, t, f):
    a, b = hx(c), hx(t)
    return "#%02x%02x%02x" % tuple(round(x + (y - x) * f) for x, y in zip(a, b))


def L(c, f=0.45):
    return mix(c, "#ffffff", f)


def D(c, f=0.3):
    return mix(c, "#000000", f)


def n1(v):
    s = ("%.1f" % v).rstrip("0").rstrip(".")
    return s if s not in ("-0", "") else "0"


def n(v):
    s = ("%.2f" % v).rstrip("0").rstrip(".")
    return s if s not in ("-0", "") else "0"


class Icon:
    def __init__(s, name):
        s.name = name
        s.pre = re.sub(r"[^a-z0-9]", "", name.replace("!", "a")) or "i"
        s.defs, s.out, s.ids = [], [], {}

    # gradients ---------------------------------------------------------
    def _grad(s, key, make):
        if key not in s.ids:
            gid = "%s%d" % (s.pre, len(s.ids))
            s.ids[key] = gid
            s.defs.append(make(gid))
        return "url(#%s)" % s.ids[key]

    @staticmethod
    def _stops(stops):
        o = ""
        for st in stops:
            off, col = st[0], st[1]
            op = '' if len(st) < 3 or st[2] == 1 else ' stop-opacity="%s"' % n(st[2])
            o += '<stop offset="%s" stop-color="%s"%s/>' % (n(off), col, op)
        return o

    def lin(s, stops, x1=0, y1=0, x2=0, y2=1):
        stops = tuple(tuple(x) for x in stops)
        a = "".join(' %s="%s"' % (k, n(v)) for k, v, dflt in
                    (("x1", x1, 0), ("y1", y1, 0), ("x2", x2, 1), ("y2", y2, 0)) if v != dflt)
        return s._grad(("l", stops, x1, y1, x2, y2), lambda g:
                       '<linearGradient id="%s"%s>%s</linearGradient>' % (g, a, s._stops(stops)))

    def rad(s, stops, cx=0.5, cy=0.5, r=0.5, fx=None, fy=None):
        stops = tuple(tuple(x) for x in stops)
        f = "" if fx is None else ' fx="%s" fy="%s"' % (n(fx), n(fy))
        attrs = ""
        if (cx, cy, r) != (0.5, 0.5, 0.5):
            attrs = ' cx="%s" cy="%s" r="%s"' % (n(cx), n(cy), n(r))
        return s._grad(("r", stops, cx, cy, r, fx, fy), lambda g:
                       '<radialGradient id="%s"%s%s>%s</radialGradient>' % (g, attrs, f, s._stops(stops)))

    def body(s, c):          # top-light to bottom-dark
        return s.lin([(0, L(c, 0.5)), (0.55, c), (1, D(c, 0.28))])

    def ball(s, c):          # a sphere lit from the top left
        return s.rad([(0, L(c, 0.75)), (0.5, c), (1, D(c, 0.38))], 0.4, 0.35, 0.7, 0.35, 0.28)

    def gl(s, a=0.75, b=0.0):  # specular gloss, white to clear
        return s.lin([(0, "#fff", a), (1, "#fff", b)])

    # shapes ------------------------------------------------------------
    def raw(s, t):
        s.out.append(t)

    def p(s, d, fill="none", sw=1.1, stroke=O, extra=""):
        st = "" if stroke is None else ' stroke="%s" stroke-width="%s"' % (stroke, n(sw))
        s.out.append('<path d="%s" fill="%s"%s%s/>' % (d, fill, st, extra))

    def line(s, d, col, sw, cap="round", op=1):
        o = "" if op == 1 else ' opacity="%s"' % n(op)
        c = "" if cap == "round" else ' stroke-linecap="%s"' % cap
        s.out.append('<path d="%s" fill="none" stroke="%s" stroke-width="%s"%s%s/>' % (d, col, n(sw), c, o))

    def rect(s, x, y, w, h, r, fill, sw=1.1, stroke=O, extra=""):
        rr = "" if not r else ' rx="%s"' % n(r)
        st = "" if stroke is None else ' stroke="%s" stroke-width="%s"' % (stroke, n(sw))
        s.out.append('<rect x="%s" y="%s" width="%s" height="%s"%s fill="%s"%s%s/>'
                     % (n(x), n(y), n(w), n(h), rr, fill, st, extra))

    def circle(s, cx, cy, r, fill, sw=1.1, stroke=O, extra=""):
        st = "" if stroke is None else ' stroke="%s" stroke-width="%s"' % (stroke, n(sw))
        s.out.append('<circle cx="%s" cy="%s" r="%s" fill="%s"%s%s/>' % (n(cx), n(cy), n(r), fill, st, extra))

    def ell(s, cx, cy, rx, ry, fill, stroke=None, sw=1.1, extra=""):
        st = "" if stroke is None else ' stroke="%s" stroke-width="%s"' % (stroke, n(sw))
        s.out.append('<ellipse cx="%s" cy="%s" rx="%s" ry="%s" fill="%s"%s%s/>'
                     % (n(cx), n(cy), n(rx), n(ry), fill, st, extra))

    def shadow(s, cx=17, cy=31, rx=13, ry=2.4, a=0.42):
        s.ell(cx, cy, rx, ry, s.rad([(0, "#000", a), (1, "#000", 0)]))

    def text(s, x, y, t, size, fill="#fff", fit=None, anchor="middle", shade=True):
        t = t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        extra = '' if fit is None else ' textLength="%s" lengthAdjust="spacingAndGlyphs"' % n(fit)
        if shade:
            s.out.append('<text x="%s" y="%s" font-size="%s" %s text-anchor="%s" fill="#000" opacity=".35"%s>%s</text>'
                         % (n(x + 0.4), n(y + 0.5), n(size), FONT, anchor, extra, t))
        s.out.append('<text x="%s" y="%s" font-size="%s" %s text-anchor="%s" fill="%s"%s>%s</text>'
                     % (n(x), n(y), n(size), FONT, anchor, fill, extra, t))

    def glossrect(s, x, y, w, h, r, a=0.7):
        s.rect(x, y, w, h, r, s.gl(a), stroke=None)

    def svg(s):
        d = "<defs>%s</defs>" % "".join(s.defs) if s.defs else ""
        return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 34 34" width="34" height="34">%s'
                '<g stroke-linejoin="round" stroke-linecap="round">%s</g></svg>\n' % (d, "".join(s.out)))


ICONS = {}


def icon(*names):
    def reg(f):
        for nm in names:
            ICONS[nm] = f
        return f
    return reg


# ======================================================================
# shared primitives
# ======================================================================

def rbox(s, x, y, w, h, r, c, sw=1.1, gloss=True):
    """A glossy rounded block."""
    s.rect(x, y, w, h, r, s.body(c), sw)
    if gloss:
        s.glossrect(x + 1.2, y + 0.9, w - 2.4, h * 0.42, max(r - 1, 0.5))


def sphere(s, cx, cy, r, c, sw=1.1):
    s.circle(cx, cy, r, s.ball(c), sw)
    s.ell(cx - r * 0.12, cy - r * 0.48, r * 0.6, r * 0.34, s.gl(0.8, 0.05))


PAGE = "M6 4a1.6 1.6 0 0 1 1.6-1.6H20.5L27.5 9.4V29.4a1.6 1.6 0 0 1-1.6 1.6H7.6A1.6 1.6 0 0 1 6 29.4Z"
FOLD = "M20.5 2.4V8a1.4 1.4 0 0 0 1.4 1.4h5.6Z"


def page(s, shadow=True):
    if shadow:
        s.shadow(17.5, 31.2, 12, 2.2)
    s.p(PAGE, s.lin([(0, "#ffffff"), (0.6, "#f1f4f8"), (1, "#cfd7e1")], 0, 0, 1, 1))
    s.line("M7.6 29.7H25.6", "#b8c2ce", 1, op=0.8)
    s.p(FOLD, s.lin([(0, "#f7f9fb"), (1, "#aeb9c6")], 1, 0, 0, 1), 0.9)


def badge(s, label, c, fg="#fff", x=2.5, y=18.6, w=22, h=10.6):
    s.rect(x + 0.6, y + 1.2, w, h, 2.6, "#000", stroke=None, extra=' opacity=".2"')
    s.rect(x, y, w, h, 2.6, s.body(c), 0.9, D(c, 0.45))
    s.glossrect(x + 1, y + 0.8, w - 2, h * 0.42, 2, 0.6)
    k = len(label)
    size = 8.6 if k <= 2 else 7.6 if k == 3 else 7.2
    fit = None if k <= 3 else w - 3.2
    s.text(x + w / 2, y + h / 2 + size * 0.36, label, size, fg, fit, shade=(fg == "#fff"))


def doc(s, label=None, c="#6c7a89", pict=None, fg="#fff"):
    page(s)
    if pict:
        pict(s)
    if label:
        badge(s, label, c, fg)


# pictograms drawn in the page's upper part (x 8..25, y 5..18)
def p_lines(s, col="#8794a3", rows=(6.5, 9.5, 12.5, 15.5), widths=(10, 15, 13, 15)):
    for y, w in zip(rows, widths):
        s.line("M9.5 %sh%s" % (n(y), n(w if y > 8 else min(w, 9.5))), col, 1.6)


def p_code(s):
    cols = ["#3d7fd9", "#d9503d", "#3c9a4a", "#8a5cc8"]
    for i, (x, w) in enumerate([(9.5, 6), (12, 9), (12, 6), (9.5, 11)]):
        y = 6.5 + i * 3
        if y < 9 and x + w > 19:
            w = 19 - x
        s.line("M%s %sh%s" % (n(x), n(y), n(w)), cols[i], 1.7)


def p_picture(s):
    s.rect(9, 6.6, 15.5, 11, 1, s.lin([(0, "#7cc4f5"), (1, "#d8efff")]), 0.9)
    s.circle(20.5, 9.8, 2, "#ffc22e", 0.6, "#a07000")
    s.p("M9.45 16.55V13.5L13.5 9.8l4 4.2 2.3-2 4.25 3.4v1.15Z", s.body("#4aa84a"), 0.8, "#2d6a2d")


def p_note(s):
    s.p("M14 15.5V7.2l8-1.8v8.2", "none", 1.6, "#3a2a5c")
    s.circle(12.3, 15.7, 2.3, s.ball("#9a5cd0"), 0.9)
    s.circle(20.3, 13.8, 2.3, s.ball("#9a5cd0"), 0.9)


def p_film(s):
    s.rect(9, 6.6, 15, 11.2, 1.6, s.body("#3c4450"), 0.9)
    s.raw('<path d="M9.9 8h13.5M9.9 16.2h13.5" stroke="#e8edf3" stroke-width="1.2" stroke-dasharray="1.4 1.6" stroke-linecap="butt"/>')
    s.p("M14.6 9.6v5.6l4.8-2.8Z", "#fff", 0.6, "#fff")


def p_grid(s, head="#3c9a4a"):
    s.rect(9, 6.6, 15.5, 11.2, 0.8, "#fff", 0.9)
    s.rect(9.45, 7.05, 14.6, 2.4, 0, head, stroke=None)
    s.line("M9 11.8h15.5M9 14.8h15.5M14.2 6.6v11.2M19.4 6.6v11.2", "#9aa6b4", 0.8, "butt")
    s.rect(14.6, 12.2, 4.4, 2.2, 0, "#ffd75a", stroke=None)


def p_slide(s):
    s.rect(9, 6.6, 15.5, 11.2, 0.8, "#fff", 0.9)
    s.rect(9.45, 7.05, 14.6, 2.4, 0, "#e8892b", stroke=None)
    s.line("M11 12h7M11 14.8h9", "#9aa6b4", 1.1)
    s.rect(20.2, 12.4, 2.6, 4.2, 0, "#2f6fd0", stroke=None)


def p_chart(s):
    s.line("M16.5 10.2v2.2M12 14.4v-2h9.2v2", "#7a8696", 0.9)
    s.rect(13.2, 6.6, 6.6, 3.6, 0.6, s.body("#f2b93b"), 0.8)
    s.circle(12, 16, 2, s.ball("#3d7fd9"), 0.7)
    s.p("M21.2 13.8l2.2 2.2-2.2 2.2-2.200-2.200Z", s.body("#d9503d"), 0.7)


def p_sigma(s):
    s.line("M15.5 8.600V7H9.500l3.600 5-3.600 5h6v-1.600", "#4a5566", 1.5)
    s.line("M17.2 13.5h1.100l1.300 3.800 1.600-9.800h3.300", "#3d7fd9", 1.2)


def p_gear(s, cx=16.5, cy=11.2, r=5.2, c="#d4a640"):
    gear(s, cx, cy, r, c, teeth=8, sw=0.8)


def p_book(s):
    s.p("M9.5 6.5c2.4-.9 4.8-.9 7 .6v10c-2.2-1.4-4.6-1.4-7-.6Z", s.body("#4a8ad8"), 0.8)
    s.p("M16.5 7.1c2.2-1.5 4.6-1.5 7-.6v10c-2.4-.8-4.8-.8-7 .6Z", s.body("#3a72c0"), 0.8)


def p_bezier(s):
    s.line("M9.5 16C11 6 21 15 23.5 6", "#e0832a", 1.8)
    s.line("M9.5 16 L13 9.5 M23.5 6 L19.5 12", "#7a8696", 0.8)
    for x, y in ((9.5, 16), (23.5, 6)):
        s.rect(x - 1.3, y - 1.3, 2.6, 2.6, 0.3, "#fff", 0.8)
    for x, y in ((13, 9.5), (19.5, 12)):
        s.circle(x, y, 1.2, "#3d7fd9", 0.7)


def p_shapes(s):
    s.p("M10 16.5l4-7 4 7Z", s.body("#3d7fd9"), 0.8)
    s.circle(19.5, 9.5, 3.3, s.ball("#f2b93b"), 0.8)
    s.rect(17.5, 12.5, 6, 5, 0.6, s.body("#d9503d"), 0.8)


# ----------------------------------------------------------------------
# folder
# ----------------------------------------------------------------------
FOLD_C = "#f2b02e"


def folder(s, open_=False, paper=True, back=True):
    if back:
        s.shadow(17, 30.8, 14.5, 2.4)
        s.p("M2.6 8.4a1.6 1.6 0 0 1 1.6-1.6h7.4l2.6 2.6h14.6a1.6 1.6 0 0 1 1.6 1.6V27.4H2.6Z",
            s.lin([(0, "#f4c564"), (1, "#a8700e")]))
    if paper:
        s.p("M6 11h21.5v8H6Z", s.lin([(0, "#fff"), (1, "#dfe5ec")]), 0.8)
    if open_:
        s.p("M1.6 15.2a1.4 1.4 0 0 1 1.4-1.4H32.6a1 1 0 0 1 1 1.2L31.4 28.3a1.6 1.6 0 0 1-1.6 1.3H4.4a1.6 1.6 0 0 1-1.6-1.4Z",
            s.lin([(0, "#ffe390"), (0.5, FOLD_C), (1, "#c07f0c")]))
        s.p("M3.4 15.5H32l-.4 2.4H3.7Z", s.gl(0.7, 0.1), stroke=None)
    else:
        s.p("M2.6 13.3a1.4 1.4 0 0 1 1.4-1.4H30a1.4 1.4 0 0 1 1.4 1.4V28a1.6 1.6 0 0 1-1.6 1.6H4.2A1.6 1.6 0 0 1 2.6 28Z",
            s.lin([(0, "#ffe390"), (0.5, FOLD_C), (1, "#c07f0c")]))
        s.rect(3.8, 13, 26.4, 6, 1.4, s.gl(0.7, 0.05), stroke=None)


def gear(s, cx, cy, r, c, teeth=8, sw=1, hole=True):
    pts = []
    ri, ro = r * 0.78, r
    for i in range(teeth * 4):
        a = (i / (teeth * 4)) * 2 * math.pi - math.pi / 2
        rr = ro if (i % 4) in (1, 2) else ri
        pts.append("%s %s" % (n1(cx + rr * math.cos(a)), n1(cy + rr * math.sin(a))))
    s.p("M" + "L".join(pts) + "Z", s.ball(c), sw)
    if hole:
        s.circle(cx, cy, r * 0.32, s.lin([(0, D(c, 0.5)), (1, L(c, 0.3))]), sw * 0.8)


def arrow_up(s, c, x=17, y0=4, y1=29, w=13, sw=1.2):
    # a chunky upward arrow, x centre
    hw, sh = w / 2, w * 0.28
    d = "M%s %sL%s %sH%sV%sH%sV%sH%sZ" % (
        n(x), n(y0), n(x + hw), n(y0 + hw), n(x + sh), n(y1), n(x - sh), n(y1), n(x - sh))
    d = "M%s %sL%s %sH%sV%sH%sV%sH%sZ" % (n(x), n(y0), n(x + hw + 2), n(y0 + hw + 2), n(x + sh), n(y1),
                                         n(x - sh), n(y0 + hw + 2), n(x - hw - 2))
    s.p(d, s.body(c), sw)


def monitor(s, screen, c="#c9cfd8"):
    s.shadow(17, 31, 11, 2)
    s.p("M13 24h8l1.4 4.6h-10.8Z", s.body("#9aa3ae"), 1)
    s.rect(9.5, 27.6, 15, 2.4, 1.2, s.body("#9aa3ae"), 1)
    s.rect(2.5, 4, 29, 21, 2.6, s.body(c), 1.1)
    s.rect(5, 6.4, 24, 15.6, 1, screen, 0.9)


def envelope(s, c="#f4f6f9", flap="#d6dde6"):
    s.shadow(17, 30, 14, 2.2)
    s.rect(2.5, 8, 29, 20, 2, s.lin([(0, "#ffffff"), (1, "#cdd5df")]), 1.1)
    s.p("M3 9.2L17 19.6 31 9.2", "none", 1.1)
    s.p("M3.3 27.2L13.4 17M30.7 27.2L20.6 17", "none", 0.9, "#8a96a6")


# ======================================================================
# documents (file types)
# ======================================================================
SIMPLE = {
    # name: (label, colour, pictogram, text colour)
    "file_txt": ("TXT", "#7d8794", p_lines, "#fff"),
    "file_md": ("MD", "#43515f", p_lines, "#fff"),
    "file_c": ("C", "#2f6fd0", p_code, "#fff"),
    "file_h": ("H", "#7a4fc8", p_code, "#fff"),
    "file_css": ("CSS", "#1f93cc", p_code, "#fff"),
    "file_html": ("HTML", "#e3622a", p_code, "#fff"),
    "file_js": ("JS", "#f0c81c", p_code, "#2a3340"),
    "file_json": ("{ }", "#5f6f80", p_code, "#fff"),
    "file_py": ("PY", "#3572a5", p_code, "#ffd84a"),
    "file_ffb": ("BAS", "#b03a2e", p_code, "#fff"),
    "file_svg": ("SVG", "#e07a1f", p_bezier, "#fff"),
    "file_wasm": ("WASM", "#654ff0", None, "#fff"),
    "file_binary": ("BIN", "#56606c", None, "#fff"),
    "file_draw": ("DRAW", "#2a8a5a", p_shapes, "#fff"),
    "file_gif": ("GIF", "#1f9a9a", p_picture, "#fff"),
    "file_jpeg": ("JPEG", "#c0442c", p_picture, "#fff"),
    "file_jpg": ("JPG", "#c0442c", p_picture, "#fff"),
    "file_png": ("PNG", "#2f6fd0", p_picture, "#fff"),
    "file_webp": ("WEBP", "#7a4fc8", p_picture, "#fff"),
    "file_abw": ("ABW", "#2f6fd0", p_lines, "#fff"),
    "file_doc": ("DOC", "#2b579a", p_lines, "#fff"),
    "file_docx": ("DOCX", "#2b579a", p_lines, "#fff"),
    "file_odt": ("ODT", "#1f86c8", p_lines, "#fff"),
    "file_rtf": ("RTF", "#5a6fb0", p_lines, "#fff"),
    "file_gnumeric": ("GNUM", "#2e8a3e", p_grid, "#fff"),
    "file_ods": ("ODS", "#3c9a4a", p_grid, "#fff"),
    "file_xls": ("XLS", "#217346", p_grid, "#fff"),
    "file_xlsx": ("XLSX", "#217346", p_grid, "#fff"),
    "file_odp": ("ODP", "#c25b1b", p_slide, "#fff"),
    "file_ppt": ("PPT", "#b7472a", p_slide, "#fff"),
    "file_pptx": ("PPTX", "#b7472a", p_slide, "#fff"),
    "file_odg": ("ODG", "#b8860b", p_chart, "#fff"),
    "file_odf": ("ODF", "#7b3f9a", p_sigma, "#fff"),
    "file_cbz": ("CBZ", "#e07a1f", p_picture, "#fff"),
    "file_eps": ("EPS", "#3f5b8a", p_bezier, "#fff"),
    "file_epub": ("EPUB", "#4a9a3a", p_book, "#fff"),
    "file_ps": ("PS", "#3f5b8a", p_lines, "#fff"),
    "file_xps": ("XPS", "#2b7fb8", p_lines, "#fff"),
    "file_mechanism": ("MECH", "#a8761c", p_gear, "#fff"),
}
for k, nm in [("aac", "AAC"), ("flac", "FLAC"), ("m4a", "M4A"), ("mp3", "MP3"), ("oga", "OGA"),
              ("ogg", "OGG"), ("opus", "OPUS"), ("wav", "WAV")]:
    SIMPLE["file_" + k] = (nm, "#8a3fb8", p_note, "#fff")
for k, nm in [("avi", "AVI"), ("m4v", "M4V"), ("mkv", "MKV"), ("mov", "MOV"), ("mp4", "MP4"), ("webm", "WEBM")]:
    SIMPLE["file_" + k] = (nm, "#c0392b", p_film, "#fff")


def make_simple(lbl, c, pict, fg):
    return lambda s: doc(s, lbl, c, pict, fg)


for k, (lbl, c, pict, fg) in SIMPLE.items():
    ICONS[k] = make_simple(lbl, c, pict, fg)


@icon("file_xxx")
def _(s):
    page(s)


@icon("file_pdf")
def _(s):
    page(s)
    s.p("M6.55 4a1.05 1.05 0 0 1 1.05-1.05H20.3v5.5H6.55Z", s.body("#d6302a"), stroke=None)
    p_lines(s, rows=(12, 15), widths=(15, 12))
    badge(s, "PDF", "#c62828")


@icon("file_zip")
def _(s):
    page(s)
    for i in range(5):
        y = 3.6 + i * 2.6
        s.rect(13.3 if i % 2 else 15.3, y, 2.4, 1.6, 0.4, "#6a7584", stroke=None)
    s.rect(13.6, 16.4, 4.4, 2.2, 0.6, s.body("#c9cfd8"), 0.8)
    badge(s, "ZIP", "#9a6a2a")


@icon("file_sh")
def _(s):
    page(s)
    s.rect(9, 6.6, 15.5, 11, 1.4, s.body("#323a46"), 0.9)
    s.line("M11.5 9.6l2.6 2.4-2.6 2.4M15.5 15h4", "#7cf08c", 1.5)
    badge(s, "SH", "#2d3640")


@icon("file_obey")
def _(s):
    page(s)
    gear(s, 16.5, 11, 5, "#8a96a6", teeth=8, sw=0.8)
    badge(s, "OBEY", "#3c9a4a")


@icon("file_wasm")
def _(s):
    page(s)
    s.rect(10.5, 6.4, 13, 11.2, 1.4, s.body("#654ff0"), 0.9)
    s.p("M12.4 9.4l1.2 5 1.7-3.8 1.7 3.8 1.2-5", "none", 1.3, "#fff")
    s.line("M19.8 14.5l1-5 1 5", "#fff", 1.1)
    badge(s, "WASM", "#654ff0")


@icon("file_binary")
def _(s):
    page(s)
    s.text(16, 10.6, "101", 6.8, "#3a4452", shade=False)
    s.text(16, 17, "010", 6.8, "#3a4452", shade=False)
    badge(s, "BIN", "#56606c")


@icon("file_res")
def _(s):
    page(s)
    for i, c in enumerate(("#4a8ad8", "#f2b93b", "#d9503d")):
        y = 5.2 + i * 4.3
        s.rect(9.4, y, 3.4, 3.4, 0.6, s.body(c), 0.7)
        s.line("M14.6 %sh%s" % (n(y + 1.7), 9 if i else 4.5), "#7d8794", 1.4)
    badge(s, "RES", "#3a6fb8")


@icon("file_ipynb")
def _(s):
    page(s)
    s.rect(9, 5.6, 15.5, 4.4, 1, "#eef2f6", 0.8)
    s.line("M10.8 7.8h6", "#2f6fd0", 1.4)
    s.rect(9, 11.4, 15.5, 6.6, 1, "#fff", 0.8)
    s.line("M10.6 16.4l3.2-2.8 2.6 1.6 4.4-3", "#e8702a", 1.4)
    badge(s, "NB", "#d9702a")


@icon("file_templates")
def _(s):
    page(s)
    s.rect(9, 6.6, 15.5, 11.2, 1, "#fff", 0.9)
    s.rect(9.45, 7.05, 14.6, 2.4, 0, "#4a8ad8", stroke=None)
    s.rect(11, 11, 6, 2, 0.4, "#e3e8ef", 0.6)
    s.rect(11, 14.4, 11, 2, 0.4, "#e3e8ef", 0.6)
    badge(s, "TPL", "#3a6fb8")


# ======================================================================
# system sprites
# ======================================================================
@icon("directory")
def _(s):
    folder(s)


@icon("directory_open")
def _(s):
    # Shown in a viewer: the front leans out, and the papers inside stand up out of it.
    s.shadow(17, 30.8, 14.5, 2.4)
    s.p("M2.6 8.4a1.6 1.6 0 0 1 1.6-1.6h7.4l2.6 2.6h14.6a1.6 1.6 0 0 1 1.6 1.6V27.4H2.6Z",
        s.lin([(0, "#f4c564"), (1, "#a8700e")]))
    s.p("M9.2 6.2l14.6-2 1.6 11.6-14.6 2Z", s.lin([(0, "#f3f5f8"), (1, "#d3dae3")]), 0.8)
    s.p("M6.2 8.6h17v9h-17Z", s.lin([(0, "#fff"), (1, "#e6ebf1")]), 0.8)
    s.line("M8.6 11.4h12.2M8.6 13.6h12.2M8.6 15.8h7.6", "#8c97a5", 1)
    folder(s, open_=True, paper=False, back=False)


@icon("directory_sprites")
def _(s):
    folder(s)
    s.p("M8.5 26l3.8-6.8 3.8 6.8Z", s.body("#3d7fd9"), 0.9)
    s.circle(19.6, 21.8, 3, s.ball("#d9503d"), 0.9)
    s.rect(22.4, 21.4, 4.6, 4.6, 0.8, s.body("#3c9a4a"), 0.9)


@icon("apps", "!apps")
def _(s):
    folder(s)
    rbox(s, 17.5, 16.5, 12, 12.5, 3, "#2f6fd0")
    s.text(23.5, 26.3, "!", 10.5)


@icon("!filer")
def _(s):
    folder(s, open_=True)


@icon("application")
def _(s):
    s.shadow(17, 31, 13, 2.4)
    rbox(s, 4, 3.5, 26, 26, 6.5, "#2f6fd0", 1.2)
    s.text(17, 25.4, "!", 22)


@icon("program")
def _(s):
    s.shadow(17, 31, 13, 2.4)
    rbox(s, 4, 3.5, 26, 26, 6.5, "#7d8794", 1.2)
    s.circle(17, 16.5, 8.4, s.ball("#3cb04a"), 1)
    s.p("M14.6 12v9l7.3-4.5Z", "#fff", 0.8, "#1f5a26")


@icon("harddisc")
def _(s):
    s.shadow(17, 29.5, 15, 2.4)
    s.p("M5.6 9.5h22.8L32 18.5H2Z", s.lin([(0, "#f2f4f7"), (1, "#a9b2be")]), 1.1)
    s.rect(2, 18.2, 30, 9.4, 2, s.body("#9aa4b0"), 1.1)
    s.glossrect(3, 19, 28, 3.4, 1.4, 0.55)
    s.line("M6 23.6h11", "#3a4452", 1.6)
    s.circle(26.6, 23, 1.9, s.ball("#4ae05a"), 0.8)


@icon("host")
def _(s):
    monitor(s, s.lin([(0, "#3a7ad8"), (1, "#1c4a9a")]))
    s.p("M17 8.6v8.4M13.4 13.6l3.6 3.8 3.6-3.8", "none", 2, "#fff")
    s.p("M7 8h12l-6 6Z", s.gl(0.35, 0), stroke=None)


def cloud(s, c="#e9f0fa"):
    s.shadow(17, 29.5, 13, 2)
    d = "M9.4 26.5h15.6a6.4 6.4 0 0 0 1-12.7A8.8 8.8 0 0 0 9.5 12 7.3 7.3 0 0 0 9.4 26.5Z"
    s.p(d, s.lin([(0, "#ffffff"), (0.6, c), (1, "#a9bad2")]), 1.2)
    s.ell(15, 12.5, 6, 2.8, s.gl(0.85, 0), extra=' transform="rotate(-12 15 12.5)"')


@icon("storage", "!storage")
def _(s):
    cloud(s)
    s.p("M17 24.5v-9.2M13.3 19l3.7-3.9 3.7 3.9", "none", 2.6, "#2f6fd0")


def ossys_mark(s):
    s.shadow(17, 31.5, 13, 2)
    # four glossy blue segments of a ring and a golden centre
    c = "#1d5fc4"
    r1, r2 = 14.3, 8.2
    for k in range(4):
        a0 = math.radians(k * 90 - 45 + 8)
        a1 = math.radians(k * 90 + 45 - 8)
        pt = lambda r, a: (17 + r * math.cos(a), 17 + r * math.sin(a))
        x0, y0 = pt(r1, a0); x1, y1 = pt(r1, a1); x2, y2 = pt(r2, a1); x3, y3 = pt(r2, a0)
        d = "M%s %sA%s %s 0 0 1 %s %sL%s %sA%s %s 0 0 0 %s %sZ" % (
            n(x0), n(y0), n(r1), n(r1), n(x1), n(y1), n(x2), n(y2), n(r2), n(r2), n(x3), n(y3))
        s.p(d, s.rad([(0, L(c, 0.55)), (0.55, c), (1, D(c, 0.35))], 0.35, 0.3, 0.8), 1)
    s.ell(12.5, 7.4, 5.2, 1.8, s.gl(0.8, 0), extra=' transform="rotate(-20 12.5 7.4)"')
    sphere(s, 17, 17, 5.2, "#ffb400", 1)


@icon("switcher", "!taskmanager", "!tasks")
def _(s):
    ossys_mark(s)


def term_screen(s, x=5, y=6.4):
    s.line("M%s %sl3.4 3-3.4 3M%s %sh5.6" % (n(x + 3), n(y + 4), n(x + 9), n(y + 10.6)), "#7cf08c", 2.1)


@icon("terminal", "!terminal")
def _(s):
    monitor(s, s.lin([(0, "#34404e"), (1, "#141a22")]), "#b8c0cb")
    term_screen(s)
    s.p("M5.5 7h17l-17 7Z", s.gl(0.22, 0), stroke=None)


@icon("window")
def _(s):
    s.shadow(17, 31, 14, 2.2)
    s.rect(2.5, 4, 29, 25, 2.2, s.lin([(0, "#ffffff"), (1, "#d3dae3")]), 1.1)
    s.p("M2.5 6.2a2.2 2.2 0 0 1 2.2-2.2h24.6a2.2 2.2 0 0 1 2.2 2.2V10.5h-29Z", s.body("#3a7ad8"), 1.1)
    s.glossrect(3.6, 4.8, 26.8, 2.6, 1.2, 0.6)
    s.rect(5, 6, 3.2, 3, 0.6, "#fff", 0.6)
    s.rect(25.6, 13, 3.4, 13.4, 1, s.body("#c3cad4"), 0.8)
    s.line("M6 14.5h15M6 18h12M6 21.5h15", "#a3afbd", 1.6)


# ---- toolbar buttons (22 px) ----------------------------------------
@icon("bar_up")
def _(s):
    s.shadow(17, 31, 9, 2)
    arrow_up(s, "#2f6fd0", 17, 3, 29.5, 18, 1.3)
    s.p("M17 5.5L8.8 13.6h16.4Z", s.gl(0.55, 0.1), stroke=None)


@icon("bar_home")
def _(s):
    s.shadow(17, 31, 13, 2)
    s.rect(6.5, 15, 21, 14.5, 1, s.body("#f1e6cc"), 1.2)
    s.rect(14, 20, 6, 9.5, 0.8, s.body("#8a5a2c"), 1)
    s.p("M2.5 17.2L17 3.8l14.5 13.4-2.2 2.2L17 8.3 4.7 19.4Z", s.body("#d9503d"), 1.2)
    s.rect(23.6, 4.5, 3.6, 7, 0.5, s.body("#8a5a2c"), 1)


def magnifier(s, sign):
    s.shadow(19, 31, 11, 2)
    s.line("M20.5 20.5l8.3 8.3", O, 6.4)
    s.line("M20.5 20.5l8.3 8.3", "#8a5a2c", 4.2)
    s.circle(13.5, 13.5, 10, s.rad([(0, "#ffffff"), (0.7, "#cfe5fb"), (1, "#8fb8e8")], 0.4, 0.35, 0.8), 2.2, "#4a5566")
    s.ell(11, 9.5, 5, 2.6, s.gl(0.9, 0))
    d = "M8.4 13.5h10.2" + ("M13.5 8.4v10.2" if sign == "+" else "")
    s.line(d, "#2a3340", 3)


@icon("bar_larger")
def _(s):
    magnifier(s, "+")


@icon("bar_smaller")
def _(s):
    magnifier(s, "-")


@icon("bar_refresh")
def _(s):
    s.shadow(17, 31, 11, 2)
    c = "#3c9a4a"
    r, th = 10.5, math.radians(-62)
    ex, ey = 17 + r * math.cos(th), 17 + r * math.sin(th)
    d = "M27.5 17A%s %s 0 1 1 %s %s" % (n(r), n(r), n(ex), n(ey))
    s.line(d, O, 6.6, "butt")
    s.line(d, s.body(c), 4.4, "butt")
    tx, ty = -math.sin(th), math.cos(th)
    nx, ny = math.cos(th), math.sin(th)
    bx, by = ex - tx * 0.6, ey - ty * 0.6
    pts = [(bx + nx * 6, by + ny * 6), (bx + tx * 7, by + ty * 7), (bx - nx * 6, by - ny * 6)]
    s.p("M" + "L".join("%s %s" % (n(x), n(y)) for x, y in pts) + "Z", s.body(c), 1.2)
    s.line("M8.6 12A9.6 9.6 0 0 1 14 7.6", "#fff", 1.2, op=0.6)


@icon("bar_details")
def _(s):
    s.shadow(17, 31, 14, 2)
    s.rect(3, 4, 28, 25, 2.2, s.lin([(0, "#ffffff"), (1, "#d3dae3")]), 1.2)
    for y in (9, 16.5, 24):
        s.rect(6, y - 2, 4, 4, 1, s.body("#2f6fd0"), 0.8)
        s.line("M13 %sh14" % n(y), "#56606c", 2.4)


@icon("bar_sort")
def _(s):
    s.shadow(17, 31, 13, 2)
    s.p("M7 3.5h5v17.5h4.3L9.5 30 2.7 21H7Z", s.body("#2f6fd0"), 1.2)
    for i, w in enumerate((13, 10, 7)):
        rbox(s, 18, 5 + i * 8, w, 5, 1.6, "#56606c", 1)


@icon("bar_hidden")
def _(s):
    s.shadow(17, 29, 14, 2)
    s.p("M1.8 17C6 8.8 28 8.8 32.2 17 28 25.2 6 25.2 1.8 17Z", s.lin([(0, "#ffffff"), (1, "#c9d2de")]), 1.3)
    s.circle(17, 17, 6.4, s.ball("#3a7ad8"), 1.1)
    s.circle(17, 17, 2.8, "#141a22", stroke=None)
    s.circle(15, 15, 1.4, "#fff", stroke=None)


def lifebuoy(s, r=13):
    s.shadow(17, 31.5, 12, 2)
    s.circle(17, 17, r, s.ball("#ffffff"), 1.2)
    for k in range(4):
        a0 = math.radians(k * 90 - 20)
        a1 = math.radians(k * 90 + 20)
        pt = lambda rr, a: (17 + rr * math.cos(a), 17 + rr * math.sin(a))
        ri = r * 0.48
        x0, y0 = pt(r, a0); x1, y1 = pt(r, a1); x2, y2 = pt(ri, a1); x3, y3 = pt(ri, a0)
        s.p("M%s %sA%s %s 0 0 1 %s %sL%s %sA%s %s 0 0 0 %s %sZ" % (
            n(x0), n(y0), n(r), n(r), n(x1), n(y1), n(x2), n(y2), n(ri), n(ri), n(x3), n(y3)),
            s.body("#e0302a"), stroke=None)
    s.circle(17, 17, r, "none", 1.2)
    s.circle(17, 17, r * 0.48, "#e2e8ef", 1.2)
    s.ell(13, 9, 6, 2.6, s.gl(0.75, 0), extra=' transform="rotate(-25 13 9)"')


@icon("bar_help")
def _(s):
    lifebuoy(s)


# ======================================================================
# applications
# ======================================================================
@icon("!alarm")
def _(s):
    s.shadow(17, 31.5, 11, 2)
    s.line("M9 26.5l-3 4M25 26.5l3 4", O, 2.4)
    sphere(s, 7.5, 7.5, 4.6, "#f2b93b")
    sphere(s, 26.5, 7.5, 4.6, "#f2b93b")
    s.circle(17, 18, 11.5, s.ball("#e0302a"), 1.2)
    s.circle(17, 18, 8.6, s.lin([(0, "#ffffff"), (1, "#dde3ea")]), 1)
    s.line("M17 12.2V18l3.8 2.6", O, 1.9)


@icon("!clock")
def _(s):
    s.shadow(17, 31.5, 12, 2)
    s.circle(17, 17, 14, s.ball("#2f6fd0"), 1.2)
    s.circle(17, 17, 10.6, s.lin([(0, "#ffffff"), (1, "#dde3ea")]), 1)
    for k in range(12):
        a = math.radians(k * 30)
        r0 = 8.2 if k % 3 else 7.2
        s.line("M%s %sL%s %s" % (n(17 + r0 * math.sin(a)), n(17 - r0 * math.cos(a)),
                                 n(17 + 9.4 * math.sin(a)), n(17 - 9.4 * math.cos(a))), "#56606c", 1.2 if k % 3 else 1.7)
    s.line("M17 10v7l5 3", O, 2)
    s.circle(17, 17, 1.4, "#e0302a", stroke=None)
    s.ell(13.5, 8.4, 6.5, 2.4, s.gl(0.6, 0), extra=' transform="rotate(-18 13.5 8.4)"')


@icon("!chars")
def _(s):
    s.shadow(17, 31.5, 14, 2)
    rbox(s, 2.5, 3, 29, 27, 4, "#7d8794", 1.2)
    for (x, y, t, c) in ((5, 5.5, "A", "#2f6fd0"), (17.5, 5.5, "π", "#d9503d"),
                         (5, 17.5, "é", "#3c9a4a"), (17.5, 17.5, "£", "#8a4fc8")):
        s.rect(x, y, 11.5, 10.5, 1.6, s.lin([(0, "#ffffff"), (1, "#dfe5ec")]), 0.9)
        s.text(x + 5.75, y + 8.6, t, 9.6, c, shade=False)


@icon("!configure")
def _(s):
    s.shadow(17, 31.5, 13, 2)
    gear(s, 14.5, 14.5, 11.5, "#9aa4b0", teeth=9, sw=1.2)
    s.line("M20 20l8.6 8.6", O, 6.4)
    s.line("M20 20l8.6 8.6", "#d9503d", 4.2)
    s.line("M21.2 21.2l3.4 3.4", "#fff", 1.2, op=0.6)


@icon("!draw")
def _(s):
    s.shadow(17, 31, 14, 2)
    s.p("M3 27.5l8-14 8 14Z", s.body("#2f6fd0"), 1.2)
    s.circle(22.5, 11.5, 7, s.ball("#f2b93b"), 1.2)
    # pen nib
    s.p("M14.5 23.5l11-11 4 4-11 11-5.4 1.4Z", s.body("#3c9a4a"), 1.1)
    s.p("M14.5 23.5l-1.4 5.4 5.4-1.4", s.body("#e8d0a0"), 1)


def pencil(s, x0, y0, x1, y1, c="#f2b93b", w=4.4):
    # a pencil from tip (x0,y0) to end (x1,y1)
    dx, dy = x1 - x0, y1 - y0
    ln = math.hypot(dx, dy)
    ux, uy = dx / ln, dy / ln
    px, py = -uy * w / 2, ux * w / 2
    tip = 4.2
    bx, by = x0 + ux * tip, y0 + uy * tip
    s.p("M%s %sL%s %sL%s %sL%s %sL%s %sZ" % (
        n(bx + px), n(by + py), n(x1 + px), n(y1 + py), n(x1 - px), n(y1 - py), n(bx - px), n(by - py),
        n(bx + px), n(by + py)), s.lin([(0, L(c, 0.4)), (0.5, c), (1, D(c, 0.3))], 0.5 + uy / 2, 0.5 - ux / 2, 0.5 - uy / 2, 0.5 + ux / 2), 1)
    s.p("M%s %sL%s %sL%s %sZ" % (n(bx + px), n(by + py), n(x0), n(y0), n(bx - px), n(by - py)), "#f0d8b0", 1)
    s.line("M%s %sL%s %s" % (n(x0 + ux * 0.3), n(y0 + uy * 0.3), n(x0 + ux * 1.5), n(y0 + uy * 1.5)), O, 1.6)
    ex, ey = x1 - ux * 2.6, y1 - uy * 2.6
    s.p("M%s %sL%s %sL%s %sL%s %sZ" % (n(ex + px), n(ey + py), n(x1 + px), n(y1 + py), n(x1 - px), n(y1 - py),
                                       n(ex - px), n(ey - py)), "#e86a8a", 1)


def notepad(s, c="#ffffff", lines=True, x=4, y=4, w=21, h=26):
    s.shadow(17, 31, 13, 2)
    s.rect(x, y, w, h, 2, s.lin([(0, c), (1, mix(c, "#9aa8b8", 0.4))], 0, 0, 1, 1), 1.1)
    if lines:
        for k in range(5):
            yy = y + 6 + k * 4
            s.line("M%s %sh%s" % (n(x + 3), n(yy), n(w - 7 if k % 2 else w - 9)), "#8a96a6", 1.5)


@icon("!edit")
def _(s):
    notepad(s)
    s.rect(4, 4, 21, 3.4, 1.6, s.body("#2f6fd0"), 1.1)
    pencil(s, 15, 26, 30, 6)


@icon("!help")
def _(s):
    s.shadow(17, 31.5, 12, 2)
    sphere(s, 17, 16.5, 13.5, "#f5c21b", 1.2)
    s.text(17, 23.5, "?", 19, "#2a3340", shade=False)


@icon("!notebook")
def _(s):
    s.shadow(17.5, 31.2, 12, 2.2)
    rbox(s, 6, 2.6, 23.4, 28.2, 3, "#f0a04a", 1.2)
    for i in range(4):
        y = 7.6 + i * 5.6
        s.line("M3.4 %sh5.4" % n(y), O, 2.8)
        s.line("M3.4 %sh5.4" % n(y), "#dfe5ec", 1.4)
    s.rect(11.6, 6.4, 14.6, 5.8, 1, "#fff", 0.9)
    s.line("M13.6 9.3h7", "#2f6fd0", 1.7)
    s.rect(11.6, 14.8, 14.6, 12.2, 1, "#fff", 0.9)
    s.line("M13.6 24.6l3.4-4.4 3 2.4 4-5", "#d9503d", 1.8)


@icon("!find")
def _(s):
    page(s)
    s.line("M9.5 6.5h7M9.5 9.5h4M9.5 25h5M9.5 28h9", "#8794a3", 1.6)
    s.line("M23 22.5l6.6 6.6", O, 5.6)
    s.line("M23.4 22.9l6 6", "#c8872e", 3.2)
    s.circle(18.5, 17.5, 7.2, s.lin([(0, "#f6fbff"), (1, "#86bdea")], 0, 0, 1, 1), 1.3)
    s.ell(16.6, 14.4, 4.4, 2.4, s.gl(0.85))


@icon("!paint")
def _(s):
    s.shadow(16, 30.5, 14, 2.2)
    s.p("M16 3.5C7 3.5 2 10 2.4 17c.4 6.8 6 11.2 12 11 4-.1 4-3 2.6-4.6-1.4-1.7-.2-3.8 2.2-3.6 5.2.5 10.6-1 10.4-7.5C29.4 7 23.5 3.5 16 3.5Z",
        s.body("#d8a868"), 1.2)
    for (x, y, c) in ((9, 10, "#e0302a"), (15.5, 8, "#f2b93b"), (22, 9.5, "#3c9a4a"), (7.5, 17, "#2f6fd0")):
        s.circle(x, y, 2.6, s.ball(c), 0.8)
    s.ell(19.5, 20.5, 3.2, 2.4, s.lin([(0, "#8a7a60"), (1, "#c8b898")]), O, 1)
    s.line("M20 24.5l11-11", O, 4.2)
    s.line("M20 24.5l11-11", "#8a5a2c", 2.4)
    s.line("M17.6 26.9l2.6-2.6", O, 4.4, "butt")
    s.line("M17.6 26.9l2.6-2.6", "#c3cad4", 2.6, "butt")
    s.p("M13.4 31c-.2-2.6.6-4.6 2.6-5.4l2.2 2.2c-.8 2-2.4 3-4.8 3.2Z", s.body("#e0302a"), 0.9)


@icon("!player")
def _(s):
    s.shadow(17, 31.5, 12.5, 2)
    s.circle(17, 16.5, 14, s.ball("#f07a1a"), 1.2)
    s.circle(17, 16.5, 10.4, s.lin([(0, D("#f07a1a", 0.15)), (1, L("#f07a1a", 0.3))]), 0.9, D("#f07a1a", 0.4))
    s.p("M13.6 10.4v12.2l10-6.1Z", "#fff", 1, "#7a3a08")
    s.ell(13, 7.8, 6.6, 2.4, s.gl(0.7, 0), extra=' transform="rotate(-15 13 7.8)"')


@icon("!scribble")
def _(s):
    notepad(s, lines=False, x=3, y=4, w=24, h=25)
    s.line("M6 22c3-9 5-12 7-7s3 6 5 1 3-8 5-6", "#e0302a", 2.4)
    pencil(s, 19, 23, 31, 9, "#3d7fd9", 4)


@icon("!scicalc")
def _(s):
    s.shadow(17, 31.5, 12, 2)
    rbox(s, 5, 2.5, 24, 28.5, 3.4, "#4a5566", 1.2)
    s.rect(8, 5.5, 18, 6, 1, s.lin([(0, "#b8e8a8"), (1, "#86c070")]), 0.9)
    s.text(24.5, 10.6, "42", 5.6, "#1f3a1a", anchor="end", shade=False)
    for r in range(3):
        for c in range(3):
            col = "#f07a1a" if c == 2 else "#e3e8ef"
            s.rect(8 + c * 6.3, 14 + r * 5.4, 5, 4, 1, s.body(col), 0.7)


@icon("!doom", "!doom2")
def _(s):
    s.shadow(17, 31.5, 13, 2)
    # horns
    s.p("M7.5 13C3 11 2 6 3.4 2.4 5 6 8 7.8 11 8.4Z", s.body("#e8dcc0"), 1)
    s.p("M26.5 13C31 11 32 6 30.6 2.4 29 6 26 7.8 23 8.4Z", s.body("#e8dcc0"), 1)
    # helmet
    s.p("M17 6.5c7 0 10.5 5 10.5 11.5V26c0 2.4-2 4-5 4h-11c-3 0-5-1.6-5-4v-8c0-6.5 3.5-11.5 10.5-11.5Z",
        s.body("#9a2a22"), 1.2)
    s.p("M9.5 17.5h15l-1 4.5H10.5Z", "#1a1010", 1)
    s.p("M11.5 18.8h4l-.6 1.8h-3Zm7 0h4l-.4 1.8h-3Z", "#ffb020", stroke=None)
    s.line("M17 22.5V29", D("#9a2a22", 0.4), 1.2)
    s.ell(13.5, 10.4, 5.2, 2.2, s.gl(0.55, 0), extra=' transform="rotate(-20 13.5 10.4)"')
    if s.name == "!doom2":
        badge(s, "2", "#3a3a3a", x=21, y=21, w=11, h=10.5)


@icon("!mechanism")
def _(s):
    s.shadow(17, 31.5, 14, 2)
    s.p("M2 27l17-6 .8 2.4-17 6Z", s.body("#c8955a"), 1)
    s.rect(16, 23.5, 3, 7, 0.6, s.body("#7d8794"), 0.9)
    gear(s, 22, 10.5, 8, "#f2b93b", teeth=8, sw=1.1)
    sphere(s, 7, 21, 4.2, "#e0302a")


@icon("!patience")
def _(s):
    s.shadow(17, 31.5, 14, 2)
    s.rect(3, 6, 15, 21, 2, s.lin([(0, "#fff"), (1, "#d3dae3")]), 1.1, extra=' transform="rotate(-14 10.5 16.5)"')
    s.rect(12, 4.5, 16, 22.5, 2, s.lin([(0, "#fff"), (1, "#d3dae3")]), 1.1, extra=' transform="rotate(9 20 15.75)"')
    g = ' transform="rotate(9 20 15.75)"'
    s.p("M20 9l4.6 6.8L20 22.6l-4.6-6.8Z", s.body("#e0302a"), 0.9, extra=g)
    s.rect(12.8, 5.4, 14.4, 6, 1.6, s.gl(0.5, 0), stroke=None, extra=g)


@icon("!puzzle")
def _(s):
    s.shadow(17, 31.5, 14, 2)
    rbox(s, 2.5, 2.5, 29, 28, 3, "#8a5a2c", 1.2)
    for (x, y, t, c) in ((5, 5, "1", "#f2b93b"), (17.5, 5, "2", "#f2b93b"), (5, 17.5, "3", "#f2b93b")):
        rbox(s, x, y, 11.5, 11, 2, c, 0.9)
        s.text(x + 5.75, y + 8.8, t, 9.5, "#5a3410", shade=False)
    s.rect(17.5, 17.5, 11.5, 11, 1.6, "#4a2c10", 0.9)


@icon("!scrapyard")
def _(s):
    s.shadow(17, 31.5, 13, 2)
    s.line("M17 7V3", O, 1.6)
    sphere(s, 17, 3.2, 2.2, "#e0302a", 0.8)
    rbox(s, 4, 7, 26, 18, 6, "#f2b02e", 1.2)
    s.rect(6.5, 25, 6, 5.5, 1.6, s.body("#4a5566"), 1)
    s.rect(21.5, 25, 6, 5.5, 1.6, s.body("#4a5566"), 1)
    s.circle(17, 16.5, 6.2, s.body("#2a3340"), 1)
    s.circle(17, 16.5, 4.2, s.ball("#5ad8f0"), 0.8)


@icon("!xplanet")
def _(s):
    s.shadow(17, 31.5, 12, 2)
    s.circle(17, 16.5, 14, s.ball("#2f7fd9"), 1.2)
    s.p("M8 8.5c3 1.5 5 0 6.5 2.5s-1 4 1 6 4 1.5 4.5 4.5-2 4.5-1 7c-6 1-12-3-13.5-8.5C4 15 5 11 8 8.5Z"
        "M20 4c2 2 5 1.6 6.4 4 .8 1.6-1 3 .6 4.6 1.2 1.2 3 .6 3.6 2.6.2-4.6-2-8.8-5.8-11.2Z",
        s.lin([(0, "#7cd060"), (1, "#2f7a2a")]), 0.8, "#1f4a1a")
    s.p("M23 4.5A14 14 0 0 1 17 30.5 18 18 0 0 0 23 4.5Z", "#0a1430", stroke=None, extra=' opacity=".55"')
    s.ell(12.5, 8.4, 6.5, 2.6, s.gl(0.7, 0), extra=' transform="rotate(-25 12.5 8.4)"')
    s.circle(17, 16.5, 14, "none", 1.2)


def globe(s, cx=16, cy=16, r=13):
    s.circle(cx, cy, r, s.ball("#2f7fd9"), 1.2)
    s.ell(cx, cy, r * 0.45, r, "none", "#cfe6ff", 1.1)
    s.line("M%s %sh%sM%s %sh%sM%s %sh%s" % (n(cx - r), n(cy), n(2 * r), n(cx - r * 0.85), n(cy - r * 0.5),
                                            n(1.7 * r), n(cx - r * 0.85), n(cy + r * 0.5), n(1.7 * r)), "#cfe6ff", 1.1)
    s.line("M%s %sv%s" % (n(cx), n(cy - r), n(2 * r)), "#cfe6ff", 1.1)
    s.ell(cx - 3.5, cy - 7.5, r * 0.5, r * 0.2, s.gl(0.75, 0), extra=' transform="rotate(-22 %s %s)"' % (n(cx - 3.5), n(cy - 7.5)))
    s.circle(cx, cy, r, "none", 1.2)


@icon("!browse")
def _(s):
    s.shadow(17, 31.5, 13, 2)
    globe(s, 15, 15, 12.5)
    s.line("M22.5 22.5l7 7", O, 6)
    s.line("M22.5 22.5l7 7", "#f2b93b", 3.8)


@icon("!calendar")
def _(s):
    s.shadow(17, 31.5, 14, 2)
    s.rect(3, 5, 28, 25, 2.6, s.lin([(0, "#ffffff"), (1, "#d3dae3")]), 1.2)
    s.p("M3 7.6A2.6 2.6 0 0 1 5.6 5h22.8A2.6 2.6 0 0 1 31 7.6V12H3Z", s.body("#e0302a"), 1.2)
    s.glossrect(4.2, 5.8, 25.6, 2.6, 1.4, 0.6)
    for x in (9, 25):
        s.rect(x - 1.3, 2, 2.6, 6, 1.3, s.body("#9aa4b0"), 0.9)
    s.text(17, 27, "31", 12.5, "#2a3340", shade=False)


@icon("!mail")
def _(s):
    envelope(s)
    sphere(s, 26, 25, 6, "#2f6fd0")
    s.line("M23.2 25.2l2 2 3.8-4.2", "#fff", 1.8)


@icon("!chat")
def _(s):
    s.shadow(17, 31, 14, 2)
    s.p("M14 12.5h14.5a2.5 2.5 0 0 1 2.5 2.5v8a2.5 2.5 0 0 1-2.5 2.5H27v4l-4.5-4H14a2.5 2.5 0 0 1-2.5-2.5v-8a2.5 2.5 0 0 1 2.5-2.5Z",
        s.body("#2f6fd0"), 1.1)
    for x in (17.5, 21.3, 25.1):
        s.circle(x, 19.6, 1.15, "#fff", stroke=None)
    s.p("M5.5 4h15a2.5 2.5 0 0 1 2.5 2.5V15a2.5 2.5 0 0 1-2.5 2.5h-9L7 21.5v-4H5.5A2.5 2.5 0 0 1 3 15V6.5A2.5 2.5 0 0 1 5.5 4Z",
        s.lin([(0, "#ffffff"), (1, "#cdd5df")]), 1.1)
    s.glossrect(4.2, 4.8, 17.6, 3.2, 1.6, 0.7)
    s.line("M7 9.5h12M7 13h8", "#8a96a6", 1.4)


@icon("!angus")
def _(s):
    # Angus: a Samoyed, white, fluffy and smiling (drawn for OSSys).
    s.shadow(17, 31.5, 13, 2)
    s.p("M5.5 17l1-11.5q.3-2 2.1-1l5 3.5q3.4-1.3 6.8 0l5-3.5q1.8-1 2.1 1l1 11.5q4 1 2.1 4 2 2.6-1.6 4 .5 3.4-3.6 3-1.8 3.4-5.4 2-3 2.6-6 0-3.6 1.4-5.4-2-4.1.4-3.6-3-3.6-1.4-1.6-4-1.9-3 2.1-4Z",
        s.lin([(0, "#ffffff"), (0.55, "#f3f6fa"), (1, "#c3ccd8")]), 1.1)
    s.p("M8.5 7.5l-.5 5.6 4.2-3.2ZM25.5 7.5l.5 5.6-4.2-3.2Z", "#f0a8a2", 0, "none")
    s.line("M9.5 22.5q-.8 1.5-2.5 1.7M24.5 22.5q.8 1.5 2.5 1.7M15.2 10.8l1.8 1.7 1.8-1.7", "#a3afbf", 1.1)
    s.p("M14.7 24.1q.2 4.2 2.3 4.2t2.3-4.2q-1.2 0-2.3-.9-1.1.9-2.3.9Z", s.body("#ef6f84"), 0.6)
    s.line("M17 21.5v1.7M11 21.8q1.2 3.8 6 1.4 4.8 2.4 6-1.4", O, 1.4)
    for x in (12, 22):
        s.circle(x, 16.4, 1.9, "#1f2530", stroke=None)
        s.circle(x + 0.6, 15.6, 0.65, "#fff", stroke=None)
    s.p("M14.5 19.5q2.5-1.4 5 0 .3 2.3-2.5 2.6-2.8-.3-2.5-2.6Z", "#1f2530", 0, "none")


@icon("!clawsmail")
def _(s):
    envelope(s)
    for k in range(3):
        s.line("M%s 4.5l-6 11" % n(20 + k * 4.2), "#c62828", 2.6)
        s.line("M%s 5.2l-2.4 4.4" % n(19.8 + k * 4.2), "#fff", 0.8, op=0.6)


@icon("!webdog")
def _(s):
    s.shadow(17, 31.5, 12, 2)
    c = "#c8873a"
    s.p("M6 6c-4 1-5 9-2.5 14 1 2 3.5 1.6 4-.5L9.5 9Z", s.body("#7a4a1c"), 1.1)
    s.p("M28 6c4 1 5 9 2.5 14-1 2-3.5 1.6-4-.5L24.5 9Z", s.body("#7a4a1c"), 1.1)
    s.p("M17 4.5c6.5 0 10 4.6 10 11 0 4.5-2 7.5-5 9.4l-.6 3.2c-.4 1.6-1.6 2.4-4.4 2.4s-4-.8-4.4-2.4l-.6-3.2C9 23 7 20 7 15.5 7 9.1 10.5 4.5 17 4.5Z",
        s.body(c), 1.2)
    s.p("M12 21c1-3 3-4 5-4s4 1 5 4c0 3.6-2 5.4-5 5.4S12 24.6 12 21Z", s.lin([(0, "#fff"), (1, "#e6d6c0")]), 0.9)
    s.circle(12.6, 13.6, 1.9, "#2a3340", stroke=None)
    s.circle(21.4, 13.6, 1.9, "#2a3340", stroke=None)
    s.circle(12.1, 13, 0.6, "#fff", stroke=None)
    s.circle(20.9, 13, 0.6, "#fff", stroke=None)
    s.ell(17, 19.2, 2.6, 1.8, "#2a3340")
    s.ell(16.4, 18.6, 1, 0.5, "#fff", extra=' opacity=".7"')
    s.ell(14, 7.5, 4.5, 1.8, s.gl(0.55, 0), extra=' transform="rotate(-15 14 7.5)"')


@icon("!x2go")
def _(s):
    monitor(s, s.lin([(0, "#3a7ad8"), (1, "#1c4a9a")]))
    s.rect(7.5, 9, 10, 7.5, 0.6, "#fff", 0.6)
    s.rect(7.5, 9, 10, 2, 0, "#f2b93b", stroke=None)
    s.p("M16 14h8V10.5l5 5-5 5V17h-8Z", s.body("#3cb04a"), 1)


@icon("!abiword")
def _(s):
    notepad(s, x=4, y=3, w=21, h=27)
    s.text(11, 13, "A", 10, "#2f6fd0", shade=False)
    pencil(s, 15, 27, 30.5, 7, "#3d7fd9", 4.4)


@icon("!gnumeric")
def _(s):
    s.shadow(17, 31.5, 14, 2)
    s.rect(2.5, 4, 29, 25, 2, "#fff", 1.2)
    s.p("M2.5 6a2 2 0 0 1 2-2h25a2 2 0 0 1 2 2v4h-29Z", s.body("#2e8a3e"), 1.2)
    s.line("M2.5 16.3h29M2.5 22.6h29M11 10v19M20.5 10v19", "#9aa6b4", 1, "butt")
    s.rect(11.5, 16.8, 8.5, 5.3, 0, "#ffd75a", stroke=None)
    s.p("M4.5 27.5l7.5-5.5 4 2.2 7-9 7 3", "none", 2, "#d9503d")


@icon("!write")
def _(s):
    notepad(s, x=4, y=3, w=21, h=27)
    s.rect(4, 3, 21, 4.2, 2, s.body("#1d6fa5"), 1.1)
    pencil(s, 15, 27, 30.5, 7, "#f2b93b", 4.4)


@icon("!sheets")
def _(s):
    s.shadow(17, 31.5, 14, 2)
    s.rect(2.5, 4, 29, 25, 2, "#fff", 1.2)
    s.p("M2.5 6a2 2 0 0 1 2-2h25a2 2 0 0 1 2 2v4h-29Z", s.body("#1d6f42"), 1.2)
    s.line("M2.5 16.3h29M10.5 10v19", "#9aa6b4", 1, "butt")
    s.rect(12.5, 21, 4, 7, 0.6, s.body("#2f6fd0"), 0.9)
    s.rect(18, 17.5, 4, 10.5, 0.6, s.body("#2f6fd0"), 0.9)
    s.rect(23.5, 20, 4, 8, 0.6, s.body("#2f6fd0"), 0.9)


@icon("!slides")
def _(s):
    monitor(s, "#fff")
    s.rect(5.4, 6.4, 23.2, 4, 0, "#e8892b", stroke=None)
    s.line("M8 14h8M8 17.5h8", "#8a96a6", 1.5)
    s.rect(19, 15.5, 3, 5.5, 0.4, s.body("#2f6fd0"), 0.8)
    s.rect(23.4, 13, 3, 8, 0.4, s.body("#2f6fd0"), 0.8)


@icon("!diagrams")
def _(s):
    s.shadow(17, 31.5, 14, 2)
    s.rect(2.5, 4, 29, 25, 2, "#fff", 1.2)
    s.p("M2.5 6a2 2 0 0 1 2-2h25a2 2 0 0 1 2 2v4h-29Z", s.body("#c7961c"), 1.2)
    s.line("M17 17.2v2.600M9.500 22v-2.200h15V22", "#5a6676", 1.2)
    s.rect(12, 12.6, 10, 4.6, 0.8, s.body("#f2b93b"), 0.9)
    s.circle(9.5, 24.3, 2.8, s.ball("#2f6fd0"), 0.9)
    s.p("M24.5 21.3l3 3-3 3-3-3Z", s.body("#d9503d"), 0.9)


@icon("!formula")
def _(s):
    s.shadow(17, 31.5, 14, 2)
    s.rect(2.5, 4, 29, 25, 2, "#fff", 1.2)
    s.p("M2.5 6a2 2 0 0 1 2-2h25a2 2 0 0 1 2 2v4h-29Z", s.body("#7b3f9a"), 1.2)
    s.line("M15 15.300v-1.800H7.200l4.600 6.200-4.600 6.200H15v-1.800", "#2a3340", 1.8)
    s.line("M17.300 20.800h1.500l1.800 5 2.200-12h5", "#2f6fd0", 1.5)
    s.line("M24.300 18l3.200 4.800M27.500 18l-3.200 4.800", "#d9503d", 1.3)


@icon("!pdf")
def _(s):
    page(s)
    s.p("M6.55 4a1.05 1.05 0 0 1 1.05-1.05H20.3v5.5H6.55Z", s.body("#d6302a"), stroke=None)
    p_lines(s, rows=(12, 15, 18), widths=(15, 12, 9))
    s.line("M23 23.5l6 6", O, 5.4)
    s.line("M23 23.5l6 6", "#8a5a2c", 3.4)
    s.circle(19.6, 20.2, 5.4, s.rad([(0, "#ffffff"), (0.7, "#cfe5fb"), (1, "#8fb8e8")], 0.4, 0.35, 0.8), 1.6, "#4a5566")


@icon("!geany")
def _(s):
    page(s)
    p_code(s)
    sphere(s, 22, 22.5, 8, "#f5a51b")
    s.p("M23.5 16.6l-4.6 6.8h3.4l-1.2 5.4 4.8-7.2h-3.4Z", "#fff", 0.7, "#8a4a00")


@icon("!inkscape")
def _(s):
    s.shadow(17, 31, 14, 2)
    # a curve with its nodes, and the nib that draws it
    s.line("M5 26c4-13 10 3 15.5-8", O, 4.4)
    s.line("M5 26c4-13 10 3 15.5-8", "#4a8fe8", 2.4)
    s.rect(3.2, 24.2, 3.6, 3.6, 0.6, "#fff", 1)
    s.rect(10.4, 18.2, 3.6, 3.6, 0.6, "#fff", 1)
    s.p("M20.5 18.5l1.8-8.2 5.2-5.3 4 4-5.3 5.2Z", s.body("#4a5566"), 1.2)
    s.line("M20.9 18.1l4.6-4.6", "#fff", 0.9, op=0.85)
    s.circle(25.9, 11.1, 1.2, "#fff", 0.6)


@icon("!gimp")
def _(s):
    s.shadow(16, 31, 14, 2)
    # a picture on its layers, and the brush that paints on it
    s.rect(10.5, 3, 20.5, 15, 1.4, s.body("#e0302a"), 1.1)
    s.rect(6.8, 7, 20.5, 15, 1.4, s.body("#f2b93b"), 1.1)
    s.rect(3, 11, 20.5, 15.5, 1.4, s.lin([(0, "#6fb2f2"), (1, "#cfe8ff")]), 1.1)
    s.p("M3.8 25.7l5.4-7.300 3.800 4.600 2.600-3 5.300 5.700Z", s.body("#3c9a4a"), 0.8)
    s.glossrect(4, 11.9, 18.5, 4.5, 1, 0.55)
    s.line("M21.500 25.500l8.800-11.300", O, 4.4)
    s.line("M21.500 25.500l8.800-11.300", "#b9783a", 2.4)
    s.line("M19.900 27.500l1.800-2.300", O, 4.6, cap="butt")
    s.line("M19.900 27.500l1.800-2.300", "#c3cad4", 2.8, cap="butt")
    s.p("M12.8 31.300c1.900-1 2-3.300 5.200-4.600l3 2.300c-1 2-4 3-8.200 2.300Z", s.body("#4a5566"), 0.9)


@icon("!archives")
def _(s):
    s.shadow(17, 31, 14, 2)
    # a box with its lid on, zipped shut
    s.rect(5, 11, 24, 18.8, 1.6, s.body("#d8a868"), 1.1)
    s.rect(2.8, 4, 28.4, 8, 1.6, s.body("#e2b878"), 1.1)
    s.glossrect(3.9, 4.8, 26.2, 3.2, 1, 0.7)
    for i in range(5):
        s.rect(17 if i % 2 else 14.6, 4.8 + i * 2.2, 2.4, 1.6, 0.3, "#3a4452", stroke=None)
    s.rect(14.3, 16, 5.4, 8.6, 1.6, s.body("#c9cfd8"), 1)
    s.rect(15.9, 20.2, 2.2, 2.7, 0.7, "#fff", 0.8)


@icon("!pia")
def _(s):
    s.shadow(17, 31, 15, 2)
    # a tunnel through a hill, a road going in
    s.p("M2 29.5c1.500-13 6-23.500 15-23.500s13.500 10.500 15 23.500Z", s.body("#6fa05a"), 1.1)
    s.p("M7.500 29.500v-8.500a9.500 9.500 0 0 1 19 0v8.500Z", s.body("#c9cfd8"), 1.1)
    s.p("M10.500 29.500v-8.300a6.500 6.500 0 0 1 13 0v8.300Z", "#232a35", 0.9)
    s.p("M11.500 29.500l4.300-8.500h2.400l4.300 8.500Z", "#7d8794", 0.6)
    s.line("M17 22.500v1.500M17 26v2.500", "#fff", 1.1, cap="butt")


@icon("!git")
def _(s):
    s.shadow(17, 31.5, 12, 2)
    s.line("M9 5.5V28.5M9 23c0-6 15-4 15-11", O, 4.6)
    s.line("M9 5.5V28.5M9 23c0-6 15-4 15-11", "#9aa4b0", 2.6)
    sphere(s, 9, 6, 4, "#e0502a")
    sphere(s, 9, 27.5, 4, "#e0502a")
    sphere(s, 24, 10.5, 4, "#3c9a4a")


@icon("!mousepad")
def _(s):
    notepad(s, "#fff4b0", x=3, y=3, w=22, h=27)
    s.rect(3, 3, 22, 3.6, 1.6, s.body("#8a96a6"), 1.1)
    # a mouse
    s.p("M30.5 31c-2 0-4.4-.4-6-1.2-2.4-1.2-3.2-3.8-2-5.6 1.4-2 4.4-2.2 7-1 2.6 1.2 3.4 3.8 2.6 5.6Z",
        s.body("#9aa4b0"), 1)
    s.circle(23.4, 22.4, 2, s.ball("#c8ced6"), 0.9)
    s.circle(24.1, 26, 0.8, "#2a3340", stroke=None)


@icon("!resed")
def _(s):
    notepad(s, lines=False, x=3, y=3, w=22, h=27)
    for i, c in enumerate(("#4a8ad8", "#f2b93b", "#d9503d", "#3c9a4a")):
        y = 6.5 + i * 5.6
        s.rect(6, y, 4, 4, 0.8, s.body(c), 0.8)
        s.line("M12.5 %sh%s" % (n(y + 2), 9 if i % 2 else 6), "#7d8794", 1.6)
    pencil(s, 17, 27, 30.5, 9, "#f2b93b", 4.2)


@icon("!wined")
def _(s):
    s.shadow(17, 31, 13, 2)
    s.rect(2.5, 4, 25, 24, 2, s.lin([(0, "#ffffff"), (1, "#d3dae3")]), 1.1)
    s.p("M2.5 6a2 2 0 0 1 2-2h21a2 2 0 0 1 2 2v3.6h-25Z", s.body("#3a7ad8"), 1.1)
    s.rect(6, 13, 9, 3.6, 0.8, s.body("#c3cad4"), 0.8)
    s.rect(6, 19.5, 14, 3.6, 0.8, "#fff", 0.8)
    pencil(s, 18, 27, 31, 10, "#f2b93b", 4.2)


@icon("!usage")
def _(s):
    s.shadow(17, 31, 14, 2)
    s.rect(2.5, 4, 29, 25, 2.4, s.lin([(0, "#1c2a3e"), (1, "#0e1622")]), 1.2)
    s.p("M3.1 27.8V21l5-4 4.5 2.6 5-8 4.5 4 4.5-6.6 4.3 3v15.8Z",
        s.lin([(0, "#7ce08c"), (1, "#1f7a3a")]), 0.9, "#9cf0a8")
    s.p("M3.5 5h27v5.5h-27Z", s.gl(0.3, 0), stroke=None)


@icon("!pager")
def _(s):
    s.shadow(17, 31, 14, 2)
    for i, (x, y) in enumerate(((2.5, 3), (18, 3), (2.5, 17.5), (18, 17.5))):
        rbox(s, x, y, 13.5, 12.5, 2, "#2f6fd0" if i == 0 else "#9aa4b0", 1.1)
    s.rect(4.8, 7.5, 6.8, 5.5, 0.6, "#fff", 0.8)
    s.rect(20.5, 21.6, 8, 6, 0.6, "#fff", 0.8)


@icon("!clipboard")
def _(s):
    s.shadow(17, 31, 13, 2)
    rbox(s, 5.5, 5.5, 23, 25, 2.4, "#b9824a", 1.2, gloss=False)
    s.rect(8.5, 9, 17, 18.5, 0.8, s.lin([(0, "#ffffff"), (1, "#dfe5ec")]), 0.9)
    s.p("M12 6V4.4h3.1a2 2 0 0 1 3.8 0H22V6l1.1 3.6H10.9Z", s.lin([(0, "#eef1f5"), (1, "#9aa4b0")]), 1)
    for y, w in ((14.5, 10), (18.5, 10), (22.5, 6.5)):
        s.line("M12 %sh%s" % (n(y), n(w)), "#2f6fd0", 1.6)


@icon("!tasklist")
def _(s):
    s.shadow(17, 31, 14, 2)
    rbox(s, 2.5, 7, 29, 19, 3, "#c3cad4", 1.2)
    for i, c in enumerate(("#2f6fd0", "#3c9a4a", "#e07a1f")):
        x = 5 + i * 8.6
        s.rect(x, 10.5, 7, 7, 1.4, s.body(c), 0.9)
        s.line("M%s 21.5h7" % n(x), "#56606c", 1.6)


@icon("!openttd")
def _(s):
    s.shadow(17, 30.5, 15, 2)
    # a lorry: cab and box
    rbox(s, 1.5, 6, 20, 16, 1.6, "#e0302a", 1.1)
    s.p("M21.5 11h5.6l4.4 5.6V24h-10Z", s.body("#f2b93b"), 1.1)
    s.p("M23 12.6h3.4l3 3.8H23Z", s.lin([(0, "#cfe8ff"), (1, "#6aa0d8")]), 0.8)
    s.rect(1.5, 21.5, 30, 3.6, 1, s.body("#4a5566"), 1)
    for x in (7, 15, 26):
        s.circle(x, 26.5, 3.4, s.ball("#3a4452"), 1)
        s.circle(x, 26.5, 1.3, "#c3cad4", stroke=None)
    s.text(11.5, 17.2, "TT", 8, "#fff")


def skyline(s, c1, c2, c3, ground):
    s.shadow(17, 31, 15, 2)
    s.rect(1.5, 26, 31, 4, 1.4, s.body(ground), 1)
    rbox(s, 3, 13, 8, 14, 1, c1, 1)
    rbox(s, 12.5, 4, 9, 23, 1, c2, 1)
    rbox(s, 23, 10, 8.5, 17, 1, c3, 1)
    d = ""
    for (x, y0, y1, g) in ((5.9, 16, 24, 2.6), (15.4, 7, 24, 3.8), (25.9, 13, 24, 2.6)):
        for xx in (x, x + g):
            d += "M%s %sV%s" % (n(xx), n(y0), n(y1))
    s.raw('<path d="%s" stroke="#fff6b0" stroke-width="1.8" stroke-dasharray="2 2" stroke-linecap="butt"/>' % d)


@icon("!lincity")
def _(s):
    skyline(s, "#3c9a4a", "#2f6fd0", "#e07a1f", "#6aa83a")


@icon("!lincityx")
def _(s):
    skyline(s, "#8a96a6", "#5a6f8a", "#a07a4a", "#7a8a5a")
    badge(s, "X", "#c62828", x=20, y=20, w=12, h=11)


@icon("!widelands")
def _(s):
    s.shadow(17, 31, 15, 2)
    s.p("M1.5 29c3-7 9-10 15.5-10S29.5 22 32.5 29Z", s.body("#5aa83a"), 1.1)
    rbox(s, 10, 10, 14, 13.5, 1, "#c9b48a", 1.1)
    s.p("M8 11.5L17 3l9 8.5Z", s.body("#c0442c"), 1.1)
    s.rect(15, 16.5, 4, 7, 2, s.body("#6a4220"), 0.9)
    s.line("M26 4v9", O, 1.4)
    s.p("M26.6 4h5l-1.6 2 1.6 2h-5Z", s.body("#2f6fd0"), 0.9)


# ---- ResEd object classes ------------------------------------------
@icon("resed_window")
def _(s):
    ICONS["window"](s)


@icon("resed_menu")
def _(s):
    s.shadow(17, 31, 11, 2)
    s.rect(6, 3, 22, 27, 1.6, s.lin([(0, "#ffffff"), (1, "#d3dae3")]), 1.1)
    s.p("M6 4.6A1.6 1.6 0 0 1 7.6 3h18.8A1.6 1.6 0 0 1 28 4.6V8.5H6Z", s.body("#2f6fd0"), 1.1)
    s.rect(7, 14, 20, 4.4, 0, s.body("#f2b93b"), stroke=None)
    for y in (11.5, 16.2, 21.5, 26):
        s.line("M9.5 %sh%s" % (n(y), 12 if y != 21.5 else 9), "#3a4452", 1.6)


@icon("resed_proginfo")
def _(s):
    s.shadow(17, 31.5, 12, 2)
    sphere(s, 17, 16.5, 13.5, "#2f6fd0", 1.2)
    s.circle(17, 9.6, 2.2, "#fff", stroke=None)
    s.rect(15, 13.5, 4, 12, 1, "#fff", stroke=None)


@icon("resed_saveas")
def _(s):
    s.shadow(17, 31.5, 13, 2)
    rbox(s, 3, 3, 28, 27, 3, "#2f6fd0", 1.2)
    s.rect(9, 3.6, 16, 9, 0.6, s.lin([(0, "#e8edf3"), (1, "#b8c2ce")]), 0.9)
    s.rect(19.5, 5, 3, 6, 0.4, "#3a4452", stroke=None)
    s.rect(7, 17, 20, 12.4, 1.2, "#fff", 0.9)
    s.line("M10 21h14M10 25h10", "#9aa6b4", 1.4)


@icon("resed_fileinfo")
def _(s):
    page(s)
    p_lines(s, rows=(6.5, 9.5, 12.5), widths=(10, 15, 13))
    sphere(s, 22, 22.5, 7.5, "#2f6fd0")
    s.circle(22, 18.6, 1.4, "#fff", stroke=None)
    s.rect(20.8, 20.8, 2.4, 6.4, 0.6, "#fff", stroke=None)


@icon("resed_quit")
def _(s):
    s.shadow(17, 31.5, 12, 2)
    sphere(s, 17, 16.5, 13.5, "#e0302a", 1.2)
    s.p("M11.6 10.5a8 8 0 1 0 10.8 0", "none", 2.6, "#fff", ' stroke-linecap="round"')
    s.line("M17 6.5v9", "#fff", 2.6)


@icon("resed_dcs")
def _(s):
    s.shadow(17, 31, 14, 2)
    s.rect(2, 5, 30, 23, 2.4, s.lin([(0, "#ffffff"), (1, "#d3dae3")]), 1.1)
    s.line("M5.5 10h20M5.5 14h14", "#7d8794", 1.6)
    for x, c in ((4.5, "#e0302a"), (13.5, "#9aa4b0"), (22.5, "#3c9a4a")):
        rbox(s, x, 19, 7.5, 6, 1.6, c, 0.9)


@icon("resed_iconbar")
def _(s):
    s.shadow(17, 29, 15, 2)
    rbox(s, 1.5, 15, 31, 12, 2, "#c3cad4", 1.1)
    sphere(s, 8, 21, 4, "#2f6fd0", 0.9)
    s.rect(14, 17, 7, 8, 1.2, s.body("#f2b02e"), 0.9)
    sphere(s, 27, 21, 4, "#3c9a4a", 0.9)
    s.p("M17.5 5v7.5M14 9.2l3.5 3.6 3.5-3.6", "none", 2.2, "#2a3340")


def main():
    outdir = sys.argv[1]
    os.makedirs(outdir, exist_ok=True)
    for name, f in sorted(ICONS.items()):
        s = Icon(name)
        f(s)
        with open(os.path.join(outdir, name + ".svg"), "w") as fh:
            fh.write(s.svg())
    print(len(ICONS), "sprites")


if __name__ == "__main__":
    main()
