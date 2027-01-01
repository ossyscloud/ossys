#!/bin/python
"""!Configure: sets up the desktop.

    !Run [section]         (a section's title, or the path of its file: opens that one)

The Configuration window shows the sections. A double-click on one opens its pane. In a
pane, Set puts the choices into effect and keeps them for later sessions; Cancel leaves
things as they were; Default shows the settings OSSys starts with (Set then makes them so).
Settings that change how the desktop looks (Look and feel, Windows, Pinboard) are seen as they
are chosen: Set keeps them and Cancel puts back what was there.

Sections are plug-ins: each is one JSON file, found in
  - this application's Sections directory (the desktop's own sections);
  - /sys/configure (sections the system's modules supply: the Terminal's);
  - any file an application has given the Filer, which is the desktop and keeps the list,
    in its !Boot: `filer section Clock "$APP/Configure.json"`;
  - any file a personality's manifest names (its "desktop" object's "configure", an absolute path: RISC OS's), listed
    only while the personality is there, the user's and enabled (Configure ▸ System), so a component may bring one.
A section file holds:
  title     the name shown, and the pane's title ("<title> configuration");
  sprite    its picture (a bundled application's is in the system's icon set, Classic's; any other
            application supplies its own with `filer sprites`). Every section's tile
            is a jigsaw piece, as on RISC OS: a sprite named "configure" or "configure_..." is
            taken to be one and shown as it is; any other is drawn into the piece, which is the
            sprite "configure_tile" (the system's, or the theme's if it has one: a <rect
            id="picture"> in it is where the picture goes). The pieces are made when the sections
            are listed and pooled together from a scratch directory, named
            "configure_tile__<sprite>__<hash>" (the plain piece shows until they are in). A sprite
            whose file cannot be found (in the theme's sprites, the application's !Sprites, the
            section's directory or the system's set) gives the piece with the title's first letter;
  colour    (optional) "#rrggbb": the colour of the section's composed piece under Modern, whose
            plain piece is recoloured for each application's section (the gradient that fills it
            and its outline; a piece with no such gradient keeps its own). Without it the colour is
            one of a palette that sits with Modern's own sections and avoids their colours, chosen
            by a hash of the title (two sections share one only when the palette has run out);
            Classic's pieces are never recoloured;
  tile      (optional) a ready-made piece of the section's own, a sprite shown as it is;
  order     where it comes in the list (smaller first; 500 if none);
  style     "both", "Classic" or "Modern": the kind of theme it is shown with (a theme says which
            of the two it belongs to, and the option desktop.style holds that of the one chosen);
  needs     (optional) an option: the section is listed only while it reads something (Account's
            system.account, which only a page behind the sign-in gate sets);
  live      true if its settings are seen as they are chosen (Cancel puts them back);
  at-set    (optional) options of a live section that take effect only at Set, as in a section
            that is not live (Windows' help.tools);
  notify    (optional) a file type: once its settings are stored, the file is offered with
            that type (offer_file), so that the program that supplies the section and claimed
            the type can put them into effect;
  window    (optional) a window of the section's own, for what controls cannot show: the name
            of a Python module beside this program (iconbar: the Icon bar's list; filetypes: the
            Filer's table of what runs each type of file). The pane is
            then an icons window whose contents the module keeps (its Pane class: handle(event),
            close()), with the section's controls along the top as its toolbar;
  part      (optional) a part of the pane that controls alone cannot give: the name of a Python module beside this
            program, whose controls follow the section's, before Default, Cancel and Set (personalities: the System
            section's personalities, enabled and disabled; checkpointing: the suspended sessions and which the start
            resumes). The module has reset() (the pane opened), controls(defaults) (its part, as it stands or as OSSys
            starts), handle(kind, name, values) (a control of its own changed or pressed, or an option it watches
            changed: True if the pane is to be set out again), apply(values) (Set: what it shows stored) and close()
            (the pane gone). Like the section's own controls, its settings are stored only at Set; a button of its
            that does something (Checkpointing's Delete and Rename) does it at once;
  form      (optional) a pane that is a form of a module's own, for a section whose buttons do
            things rather than set options: the name of a Python module beside this program
            (storage: where /home is kept; cron: the scheduled tasks; profiles: the sets of settings of how things look). Its Form class gives the controls (controls()), is
            told the window (attach(pane)), takes what comes for it (handle(event): True if it
            did, option changes and files offered of a type it claimed included), shows things again (refresh()) and is told when the
            pane closes (close()). Such a pane has no Default, Cancel or Set: its buttons act at once;
  options   (optional) further options such a window sets, as [name, default]: kept, put back
            and set to their defaults with the controls'. They are kept and put back as stored,
            and a default "" unsets (the Icon bar's layout then follows the style again);
  follows   (optional) what one control's setting brings with it in the pane, as
            [control, value, other control, its value] with an optional fifth, "only while the
            other reads this": all as shown. (The Filer's: choosing "A new tab" ticks "Tabs
            enabled"; unticking that while "A new tab" is chosen chooses "A new window".)
  controls  a list of [kind, option, label, default, choices] with an optional sixth, the
            style the control belongs to, and an optional seventh, "option=value": the control
            is shown only while that option reads so (the pinboard's corner, only while windows
            iconise to the pinboard). A default "@name" is what the option "name" holds
            (the Pinboard's backdrop is the theme's, "@theme.backdrop"; "@style.<option>" is what the theme's style sets). Kinds are a form's: heading, label, tick, radio,
            number, choice, field. A choice is what is shown, or [shown, stored] where those
            differ; a string in place of the list names an option holding it, comma-separated, or
            (with a "/" in it) is the list itself, a directory in it standing for the themes, the
            icon sets or the pictures it holds ("None,/sys/backdrops,Picture file"), and an item
            "shown=stored" for one whose two differ. A further kind,
            directory, is a field for a directory's path with a Load button at its right, for an option
            that may be a directory of the user's (the theme, the icon set: the built-in ones,
            in /usr/themes and /usr/iconsets, are the choice's; one of the user's is loaded from
            wherever it is, by its path or by dropping the directory on the pane, and is then
            the choice shown).
The theme is the one choice: its theme.json says "style": "Classic" or "Modern"
(Classic if it says neither), and choosing a theme sets desktop.style to that first, so the
theme's ways of working come with it; each can then be changed in its own section.
Configure shows the sections (and controls) of the style in use, and lists them again when it
changes. Another program opens a section by offering its file (or its title)
with the type "configure", or by running this with it: started so, Configure shows only that
section's pane, and ends when it is closed.
"""

import base64
import importlib
import filer
import json
import os
import personalities
import profiles
import re
import sys
import zlib

from ossys import wimp
from wrapped import wrapped

HERE = os.path.dirname(os.path.abspath(__file__))
PLACES = [os.path.join(HERE, "Sections"), "/sys/configure"]
# The system's icon set: Classic's, which holds the bundled applications' icons, Configure's own among them.
SYSTEM_SPRITES = "/usr/themes/Classic/!Sprites"
KINDS = {"heading", "label", "tick", "radio", "number", "slider", "choice", "field", "directory"}
STYLES = {"both", "Classic", "Modern"}
THEME, STYLE = "desktop.theme", "desktop.style"
THEMES = "/usr/themes"
# The icon set laid over the theme's own: "" is the theme's own, else a directory of sprites.
ICONSET, ICONSETS = "desktop.iconset", "/usr/iconsets"


def read_section(path):
    """A section file as a dict, or None if it is not one."""
    try:
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
        controls = []
        for c in raw["controls"]:
            kind, name, label, default, choices = c[:5]
            style = c[5] if len(c) > 5 else "both"
            when = str(c[6]) if len(c) > 6 and c[6] else ""
            if kind not in KINDS or style not in STYLES or (when and "=" not in when):
                raise ValueError(f"control {c!r}")
            controls.append((kind, name or "", str(label), str(default or ""), choices, style, when))
        style = raw.get("style", "both")
        window = str(raw.get("window") or "")
        form = str(raw.get("form") or "")
        part = str(raw.get("part") or "")
        if not isinstance(raw["title"], str) or not raw["title"] or style not in STYLES or not all(re.fullmatch("[a-z]*", n) for n in (window, form, part)):
            raise ValueError("title, style or window")
        return {"title": raw["title"], "sprite": str(raw.get("sprite") or "configure"), "tile": str(raw.get("tile") or ""),
                "colour": colour if re.fullmatch("#[0-9a-fA-F]{6}", colour := str(raw.get("colour") or "")) else "", "order": float(raw.get("order", 500)),
                "style": style, "live": bool(raw.get("live")), "notify": str(raw.get("notify") or ""),
                "status": str(raw.get("status") or ""), "controls": controls, "path": path,
                "at_set": {str(n) for n in raw.get("at-set", [])},
                "window": window, "form": form, "needs": str(raw.get("needs") or ""), "part": part, "options": [(str(n), str(d)) for n, d in raw.get("options", [])],
                "follows": [[str(x) for x in f] for f in raw.get("follows", []) if 4 <= len(f) <= 5]}
    except Exception as e:  # (a broken section is left out, not the end of Configure)
        print(f"Configure: {path} is not a section ({e})", file=sys.stderr)
        return None


def all_sections():
    """Every section there is, by title (the first found of a title wins)."""
    paths = []
    for place in PLACES:
        try:
            paths += [os.path.join(place, n) for n in sorted(os.listdir(place)) if n.endswith(".json")]
        except OSError:
            pass
    paths += [path for _name, path in sorted(filer.table("sections"))]
    paths += personality_sections()
    found = {}
    for path in paths:
        section = read_section(path)
        if section and section["title"] not in found:
            found[section["title"]] = section
    return found


def personality_sections():
    """The section files the personalities' manifests name, of those the user has and has enabled."""
    out = []
    for p in personalities.known():
        if not p["on"]:
            continue
        try:
            with open(f"/usr/lib/personalities/{p['name']}.json", encoding="utf-8") as f:
                path = (json.load(f).get("desktop") or {}).get("configure")
        except (OSError, ValueError, AttributeError):
            continue
        if isinstance(path, str) and path.startswith("/"):
            out.append(path)
    return out


def style_now():
    return "Modern" if wimp.get_option("desktop.style") == "Modern" else "Classic"


def belongs(style):
    return style in ("both", style_now())


def shown(sections):
    """The titles of the sections for the style in use, in order."""
    return [s["title"] for s in sorted(sections.values(), key=lambda s: (s["order"], s["title"]))
            if belongs(s["style"]) and (not s["needs"] or wimp.get_option(s["needs"]))]


TILE = "configure_tile"
SPRITE_MOST = 256 * 1024     # (a bigger picture is not drawn into a piece: the letter is)

# The colours of applications' pieces under Modern: (light, middle, dark, outline), as Modern's own sections have
# them. FRESH avoids the colours Modern's own sections use; OWN are those, taken only once FRESH has run out.
FRESH = [
    ("#a8e6ff", "#29a9e0", "#176f9e", "#0f4d6e"),   # sky
    ("#c3c8ff", "#5a67d8", "#343e9e", "#252c70"),   # indigo
    ("#dcf5a0", "#8cc63f", "#5b8a1e", "#3f6114"),   # lime
    ("#ffc8b4", "#f2775a", "#b8472e", "#80301e"),   # coral
    ("#ead2ac", "#b07d45", "#7a5226", "#55391a"),   # bronze
    ("#f2b8f2", "#c14fc4", "#85288a", "#5e1c62"),   # plum
    ("#e8e8a4", "#a8a83a", "#707020", "#4e4e16"),   # olive
    ("#bdf5dc", "#3cc489", "#1f8a5c", "#165f40"),   # mint
    ("#ffb4c4", "#d93a5c", "#9a1f3a", "#6e1629"),   # crimson
]
OWN = [
    ("#a6d2ff", "#4a8fe6", "#2459ad", "#1b3f80"), ("#b4ec9c", "#45b34f", "#217a33", "#17562a"),
    ("#ffcd8a", "#f28f2c", "#c0601a", "#8a4210"), ("#9aeae2", "#31b5ac", "#1b7a75", "#145a56"),
    ("#fff3a8", "#f7c837", "#d09a14", "#8a6410"), ("#d2b8ff", "#8658dc", "#5530a8", "#3d2278"),
    ("#ffa89a", "#e24a3a", "#a82a20", "#7a1d17"), ("#ffb8dc", "#ea5aa6", "#b02a74", "#7c1d52"),
]


def shades(colour):
    """(light, middle, dark, outline) from one "#rrggbb", as a section's own colour."""
    rgb = [int(colour[i:i + 2], 16) for i in (1, 3, 5)]
    mix = lambda to, part: "#" + "".join(f"{round(c + (to - c) * part):02x}" for c in rgb)
    return mix(255, 0.55), colour.lower(), mix(0, 0.35), mix(0, 0.6)


def colours(sections):
    """The colour of each of these sections' pieces, by title: its own, or one of the palette by a hash of its title,
    the next free one where that is taken (titles in order, so the same sections always get the same colours)."""
    given, taken = {}, set()
    for s in sorted(sections, key=lambda s: s["title"]):
        if s["colour"]:
            given[s["title"]] = shades(s["colour"])
            continue
        h = zlib.crc32(s["title"].lower().encode())
        pick = next((p[(h + i) % len(p)] for p in (FRESH, OWN) for i in range(len(p)) if p[(h + i) % len(p)] not in taken),
                    FRESH[h % len(FRESH)])
        taken.add(pick)
        given[s["title"]] = pick
    return given


def recolour(base, colour):
    """The plain piece in a colour: the gradient filling the first outlined shape given (light, middle..., dark) and
    that shape's outline. A piece with no such shape is as it was."""
    for shape in re.finditer(r"<(?:path|rect|circle|ellipse|polygon)\b[^>]*>", base):
        tag = shape.group(0)
        fill = re.search(r"\bfill=\"url\(#([\w.-]+)\)\"", tag)
        if not fill or not re.search(r"\bstroke=\"#[0-9a-fA-F]{3,6}\"", tag):
            continue
        grad = re.search(r"<(linear|radial)Gradient\b[^>]*\bid=\"" + re.escape(fill.group(1)) + r"\"[^>]*>.*?</\1Gradient>", base, re.S)
        if not grad:
            return base
        stops = re.findall(r"stop-color=\"[^\"]*\"", grad.group(0))
        if len(stops) < 2:
            return base
        light, middle, dark, outline = colour
        wanted = iter([light] + [middle] * (len(stops) - 2) + [dark])
        body = re.sub(r"stop-color=\"[^\"]*\"", lambda _m: f'stop-color="{next(wanted)}"', grad.group(0))
        tag = re.sub(r"\bstroke=\"#[0-9a-fA-F]{3,6}\"", f'stroke="{outline}"', tag, count=1)
        out = base[:grad.start()] + body + base[grad.end():]
        at = shape.start() + (len(body) - len(grad.group(0)) if grad.start() < shape.start() else 0)
        return out[:at] + tag + out[at + len(shape.group(0)):]
    return base


def theme_path():
    """The directory of the theme in use (a built-in one by its name, one of the user's by its path)."""
    value = wimp.get_option(THEME) or style_now()
    return value if value.startswith("/") else os.path.join(THEMES, value)


def sprite_file(name, places):
    """A sprite's file in the first of these directories that has one, as (bytes, type), or None."""
    for place in places:
        for n in dict.fromkeys((name, name.lower())):
            for ext, kind in ((".svg", "image/svg+xml"), (".png", "image/png")):
                try:
                    with open(os.path.join(place, n + ext), "rb") as f:
                        data = f.read(SPRITE_MOST + 1)
                except OSError:
                    continue
                return (data, kind) if len(data) <= SPRITE_MOST else None
    return None


def sprite_places(section, theme):
    """Where a section's sprite may be: the theme's sprites, the !Sprites of the
    application the section's file is in (one of the user's: the bundled applications' are
    in the system's set), the section's own directory, the system's set (Classic's)."""
    places = [os.path.join(theme, "!Sprites"), os.path.join(theme, "sprites")]
    here = os.path.dirname(section["path"])
    app = here
    while app not in ("/", "") and not os.path.basename(app).startswith("!"):
        app = os.path.dirname(app)
    if app.startswith("/") and app != "/":
        places.append(os.path.join(app, "!Sprites"))
    return places + [here, SYSTEM_SPRITES]


def piece(section, theme, base, colour=None):
    """A section's tile drawn into the plain piece `base` (the SVG text), recoloured if a colour is given:
    (sprite name, SVG bytes), or None if the piece has no place for a picture."""
    if colour:
        base = recolour(base, colour)
    hole = re.search(r"<rect\b[^>]*\bid=\"picture\"[^>]*/>", base)
    if not hole:
        return None
    box = dict(re.findall(r"(?<![\w-])(x|y|width|height|data-letter)=\"([^\"]*)\"", hole.group(0)))
    try:
        x, y, w, h = (float(box.get(k, d)) for k, d in (("x", 0), ("y", 0), ("width", 34), ("height", 34)))
    except ValueError:
        return None
    sprite = re.sub(r"[^\w!.-]", "", section["sprite"]).lower()
    found = sprite_file(sprite, sprite_places(section, theme)) if sprite else None
    if found:
        data, kind = found
        inner = (f'<image href="data:{kind};base64,{base64.b64encode(data).decode()}" x="{x:g}" y="{y:g}" '
                 f'width="{w:g}" height="{h:g}" preserveAspectRatio="xMidYMid meet"/>')
    else:
        letter = section["title"][:1].upper().replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        ink = re.sub(r"[^#\w]", "", box.get("data-letter", "")) or "#1c1c1c"
        inner = (f'<text x="{x + w / 2:g}" y="{y + h * 0.78:g}" font-family="sans-serif" font-weight="bold" '
                 f'font-size="{h * 0.8:g}" text-anchor="middle" fill="{ink}">{letter}</text>')
    svg = (base[:hole.start()] + inner + base[hole.end():]).encode()
    return f"{TILE}__{sprite or 'none'}__{zlib.crc32(svg):08x}", svg


class Tiles:
    """The tiles of the sections: each composed piece is made once a run (again only if the theme's piece
    differs), and those still to be pooled go in one `filer sprites` call."""

    def __init__(self):
        self.made = {}       # (sprite, section path, theme, piece) -> name

    @staticmethod
    def composed(section, base):
        """Whether a section's tile is drawn into the plain piece."""
        sprite = section["sprite"]
        return not (section["tile"] or sprite == "configure" or sprite.startswith("configure_") or base is None)

    def of(self, section, theme, base, colour):
        if not self.composed(section, base):
            return section["tile"] or section["sprite"]
        sprite = section["sprite"]
        key = (sprite, section["path"], theme, base, colour)
        if key not in self.made:
            made = piece(section, theme, base, colour)
            self.made[key] = made[0] if made else sprite
            if made:
                self.waiting.append(made)
        return self.made[key]

    def names(self, sections, titles):
        """The tile of each section listed, by title."""
        theme = theme_path()
        found = sprite_file(TILE, [os.path.join(theme, "!Sprites"), os.path.join(theme, "sprites"), SYSTEM_SPRITES])
        base = found[0].decode(errors="replace") if found and found[1] == "image/svg+xml" else None
        self.waiting = []
        # (Under Modern each application's piece has a colour of its own, as Modern's own sections have.)
        tinted = colours([sections[t] for t in titles if self.composed(sections[t], base)]) if style_now() == "Modern" else {}
        return {t: self.of(sections[t], theme, base, tinted.get(t)) for t in titles}

    def pool(self):
        """Puts the pieces just made into the sprite pool (the plain piece shows until then)."""
        made, self.waiting = self.waiting, []
        if not made:
            return
        # (In /run, which no confined program reaches: in /tmp one could put sprites of its own among them. ADR 0178.)
        where = f"/run/configure-{os.urandom(8).hex()}"
        try:
            os.mkdir(where, 0o700)
            for name, svg in made:
                with open(os.path.join(where, name + ".svg"), "xb") as f:
                    f.write(svg)
            filer.ask("sprites", where)
        except OSError as e:
            print(f"Configure: the sections' tiles: {e}", file=sys.stderr)
        finally:
            for name, _ in made:
                try:
                    os.unlink(os.path.join(where, name + ".svg"))
                except OSError:
                    pass
            try:
                os.rmdir(where)
            except OSError:
                pass


def applies(when):
    """Whether a control shown only while an option reads so ("option=value") is shown now."""
    name, _, value = when.partition("=")
    return not when or wimp.get_option(name) == value


def theme_style(value):
    """The style a theme belongs to, from its theme.json: "Modern" if it says so, else "Classic". None if
    the theme cannot be read (a directory of the user's that is no longer there): the style is then left."""
    path = value if value.startswith("/") else os.path.join(THEMES, value)
    try:
        with open(os.path.join(path, "theme.json"), "rb") as f:
            facts = json.loads(f.read(65536))
    except (OSError, ValueError):
        return None
    return "Modern" if isinstance(facts, dict) and facts.get("style") == "Modern" else "Classic"


def options_of(section):
    """The section's controls that set options, for the style in use."""
    return [c for c in section["controls"] if c[1] and c[0] != "directory" and belongs(c[5])]


def stored(section):
    """What a section's options hold now, by the name each is read by. (Those of its own window are read as
    stored, "stored.<name>": unset is "" there, and putting that back leaves the option following the style.)"""
    # (A preset of the style's is kept as stored too: unset, it is put back unset, and goes on following the theme.)
    names = [("stored." if c[3].startswith("@style.") else "") + c[1] for c in options_of(section)]
    if THEME in names:
        # (The style goes with the theme, and is put back before it: setting a style sets its own theme.)
        names.insert(0, STYLE)
    return {name: wimp.get_option(name) for name in names + ["stored." + n for n, _ in section["options"]]}


def listed(place):
    """What a directory offers as choices, as (shown, stored): its themes (directories holding a theme.json:
    one of the system's is stored by its name, any other by its path) and its pictures (the backdrop
    textures, by the names they are chosen by: "brushed-metal.svg" is "Brushed metal")."""
    out = []
    try:
        names = sorted(os.listdir(place))
    except OSError:
        return out
    for n in names:
        path = os.path.join(place, n)
        if os.path.isfile(os.path.join(path, "theme.json")):
            out.append((n, n if place == THEMES else path))
        elif os.path.isdir(os.path.join(path, "!Sprites")):
            # (An icon set: its sprites are in its !Sprites, which is what is stored.)
            out.append((n, os.path.join(path, "!Sprites")))
        elif os.path.isfile(path) and "." in n:
            stem = n.rsplit(".", 1)[0]
            out.append((stem[:1].upper() + stem[1:].replace("-", " "),) * 2)
    return out


def pairs(choices):
    """Choices as (shown, stored) pairs. A string names an option holding the list, separated by commas;
    or, if it has a "/" in it, is itself the list, in which a directory stands for what it holds (listed)."""
    if isinstance(choices, str) and "/" in choices:
        return [pair for c in choices.split(",") for pair in (listed(c) if c.startswith("/") else [tuple(c.split("=", 1)) if "=" in c else (c, c)])]
    if isinstance(choices, str):
        choices = [c for c in wimp.get_option(choices).split(",") if c]
    return [(c, c) if isinstance(c, str) else (c[0], c[1]) for c in choices or []]


def network_status():
    """What the Net module says carries traffic now, for the Network pane."""
    try:
        from ossys import net
        return "Now: " + net.status()["message"]
    except Exception as e:  # (no Net module, or it failed: say so rather than stop)
        return f"Now: not known ({e})"


BOOT_DIR = "/home/!Boot"


def boot_status():
    """What runs at the start, for the System pane: the system's own, then the user's /home/!Boot."""
    system = "The system's: each application's !Boot in /apps, and the services in /sys/services. Part of OSSys, not changed here."
    provider, _, rest = wimp.get_option("system.home").partition(" ")
    if provider in ("", "memory") or not rest.startswith("online"):
        return [system, "Yours: none while /home is in memory. Once your storage is connected (Storage), /home/!Boot runs at the start."]
    return [system, f"Yours: {BOOT_DIR}. Its !Boot runs when /home connects and its !Run as the desktop starts; open it to edit them."
            if os.path.isdir(BOOT_DIR) else f"Yours: {BOOT_DIR}, made when you press Open !Boot or Set."]


def make_boot():
    """/home/!Boot made if it is not there and /home is kept somewhere (the Filer makes it: `filer home make`). Why not, or None."""
    try:
        filer.ask("home", "make")
        return None
    except OSError as e:
        return str(e)


def controls(section, defaults=False, over=None):
    """The controls of a section's pane, showing the stored options (or the defaults; or, for those `over`
    names, what it says they show: a pane set out again with what it held)."""
    out = []
    for kind, name, label, default, choices, style, when in section["controls"]:
        if not belongs(style) or not applies(when):
            continue
        if default.startswith("@"):
            # (What an option holds is what is stored: shown as its choice is.)
            default = wimp.get_option(default[1:])
            default = next((s for s, v in pairs(choices) if v == default), default) if choices and kind not in ("number", "slider") else default
        if kind in ("heading", "label"):
            out.append({"kind": kind, "label": label})
            continue
        # (A default written as it is stored is shown as its choice is.)
        value = next((s for s, v in pairs(choices) if v == default), default) if choices and kind not in ("number", "slider") else default
        now = "" if defaults else wimp.get_option(name)
        if kind == "directory":
            # The path of the user's own, if that is what is chosen (not one of the choice's), and the button that loads the one typed.
            offered = {v for c in section["controls"] if c[0] == "choice" and c[1] == name for _, v in pairs(c[4])}
            out += [{"kind": "field", "name": "from:" + name, "label": label, "value": now if now.startswith("/") and now not in offered else ""},
                    {"kind": "button", "name": "load:" + name, "label": "Load", "options": ["here"]}]
            continue
        if over and name in over:
            value = over[name]
        elif now:
            value = next((s for s, v in pairs(choices) if v == now), now) if choices else now
        shown_choices = [s for s, _ in pairs(choices)]
        # (What is chosen may be none of the listed: a theme of the user's, by its directory.)
        # (A field whose choices are ["secret"] shows nothing of what is typed: a token. Its window is then the system's
        # asking a secret, which the desktop marks so (ADR 0135).)
        if kind == "field" and choices == ["secret"]:
            out.append({"kind": kind, "name": name, "label": label, "value": value, "options": ["secret"]})
            continue
        out.append({"kind": kind, "name": name, "label": label, "value": value, "options": shown_choices + ([value] if choices and kind not in ("number", "slider") and value not in shown_choices else [])})
    if section["status"] == "network":
        # Test sets what the pane shows (as Set does) and asks again what carries traffic.
        out += [{"kind": "label", "label": network_status()}, {"kind": "button", "name": "test", "label": "Test"}]
    if section["status"] == "boot":
        # The user's own !Boot: opened as a directory, made first if need be.
        out += [{"kind": "label", "label": line} for line in boot_status()] + [{"kind": "button", "name": "open-boot", "label": "Open !Boot"}]
        # (The suspended sessions are the Checkpointing section's: checkpointing.py.)
    if section["part"]:
        out += part_of(section).controls(defaults)
    if said := profiles.note([c[1] for c in options_of(section)]):
        out.append({"kind": "label", "label": said})
    out += [{"kind": "button", "name": "default", "label": "Default"}, {"kind": "button", "name": "cancel", "label": "Cancel"},
            {"kind": "button", "name": "set", "label": "Set"}]
    return wrapped(out)


def part_of(section):
    """The module that gives a section's part of its pane (its "part"), or None."""
    return importlib.import_module(section["part"]) if section["part"] else None


def choose(name, value, follow=True):
    """Sets an option. A theme brings the style it belongs to (unless `follow` is false: what was there is
    being put back, style and theme each as it was): the style is set first, as setting one sets its own
    theme. A theme of the user's (a directory) is handed over whole, which also chooses it: the screen
    reads only the system image."""
    if name == THEME and follow:
        style = theme_style(value)
        if style and style != style_now():
            wimp.set_option(STYLE, style)
    if name == THEME and value.startswith("/") and os.path.isdir(value):
        wimp.supply_theme(value)
    elif name == ICONSET and users(value):
        # (A set of the user's is handed over, as a theme is; one in the image the screen reads for itself.)
        wimp.supply_iconset(value)
    else:
        wimp.set_option(name, value)


def users(path):
    """Whether a path is a directory of the user's: there, and not on the system image (which holds /)."""
    try:
        return path.startswith("/") and os.path.isdir(path) and os.stat(path).st_dev != os.stat("/").st_dev
    except OSError:
        return False


def sprites_in(path):
    """The icon set a directory is or holds (its !Sprites), if it has sprites: SVG or PNG files. None if not."""
    for where in (os.path.join(path, "!Sprites"), path):
        try:
            if os.path.isdir(where) and any(n.lower().endswith((".svg", ".png")) for n in os.listdir(where)):
                return where
        except OSError:
            pass
    return None


def load(name, path):
    """Loads what a directory holds as the option `name` (the theme, the icon set). Returns None, or why it could not be."""
    path = os.path.normpath(path.strip()) if path.strip() else ""
    what = "icon set" if name == ICONSET else "theme"
    if not path.startswith("/") or not os.path.isdir(path):
        return f"'{path}' is not a directory. Give the whole path of the {what}'s directory." if path else f"Give the path of the {what}'s directory."
    if name == THEME and not os.path.isfile(os.path.join(path, "theme.json")):
        return f"'{path}' is not a theme: a theme is a directory that holds a theme.json."
    if name == ICONSET:
        path = sprites_in(path)
        if not path:
            return "That is not an icon set: an icon set is a directory of sprites (SVG or PNG files named as the sprites), such as a !Sprites."
    try:
        choose(name, path)
    except OSError as e:
        return f"'{path}' could not be loaded: {e}"
    return None


def apply(section, values, only=None, live=False):
    """Stores what a pane shows (or only the control named `only`). Options the desktop understands take effect at once.
    `live`: as it is chosen, before Set, so not those of the section's that wait for Set."""
    shown_values = dict(values)
    # What the screen cannot read for itself (it reads only the system image) is handed to it: a backdrop
    # picture of the user's here, before the options that show it; a theme of the user's below.
    picture = shown_values.get("pinboard.picture", "")
    if shown_values.get("pinboard.backdrop") == "Picture file" and only in (None, "pinboard.picture", "pinboard.backdrop") and os.path.isfile(picture):
        try:
            if os.path.getsize(picture) <= 16 << 20:
                with open(picture, "rb") as f:
                    wimp.supply("backdrop", [(picture, f.read())])
        except OSError as e:
            print(f"Configure: {picture}: {e}", file=sys.stderr)
    for kind, name, _label, default, choices, _style, _when in options_of(section):
        if name in shown_values and (only is None or name == only) and not (live and name in section["at_set"]):
            value = shown_values[name]
            value = next((v for s, v in pairs(choices) if s == value), value) if choices else value
            if (default.startswith("@style.") or default == "@theme.ask-leaving") and not wimp.get_option("stored." + name) and value == wimp.get_option(default[1:]):
                # (Never set, and shown as the theme's style has it, or as this device does: left unset, to follow the theme chosen, or each device.)
                continue
            # (Only what has changed is set, so that nothing is redrawn for no reason.)
            changed = wimp.get_option(name) != value
            # (A theme of the user's is handed over again at Set, for one being made, if its directory is still there:
            # after a reload it is not, and the screen's kept copy is left alone.)
            again = only is None and ((name == THEME and value.startswith("/") and os.path.isdir(value)) or (name == ICONSET and users(value)))
            if changed or again:
                try:
                    choose(name, value)
                except OSError as e:
                    print(f"Configure: theme {value}: {e}", file=sys.stderr)
    if section["notify"]:
        wimp.offer_file(section["path"], section["notify"])


def set_defaults(section):
    """Sets the options of a section's own window to their defaults ("": unset, so what the style has)."""
    for name, default in section["options"]:
        value = wimp.get_option(default[1:]) if default.startswith("@") else default
        if wimp.get_option("stored." + name) != value:
            wimp.set_option(name, value)


def main(argv):
    sections = all_sections()
    names = shown(sections)
    window = None       # the Configuration window, unless started for one section
    main_id = None
    style = style_now()
    theme = wimp.get_option(THEME)
    tiles = Tiles()
    panes = {}          # window id -> (section, window)
    before = {}         # window id -> what a live section held when its pane opened
    own = {}            # window id -> the section's own window's keeper (its module's Pane)
    forms = {}          # window id -> the keeper of a section's own form (its module's Form)
    boxes = {}          # window id -> a message box that is open
    # Other programs open a section by offering it as a "configure" file.
    claim = wimp.claim_files(["configure"])
    watch = wimp.watch_options([profiles.PROFILE])

    def list_sections():
        if window is not None:
            sprites = tiles.names(sections, names)
            window.set_items([{"name": t, "sprite": sprites[t], "data": t, "detail": "", "x": 0, "y": 0} for t in names])
            tiles.pool()

    def open_main():
        nonlocal window, main_id
        window = wimp.create_icons("Configuration")
        main_id = window.id()
        list_sections()

    def open_pane(title):
        section = sections[title]
        if any(s["title"] == title for s, _ in panes.values()):
            return
        if section["part"]:
            part_of(section).reset()
        if section["form"]:
            # A form of the section's own: its module gives the controls and does what its buttons say.
            keeper = importlib.import_module(section["form"]).Form()
            pane = wimp.create_form(f"{title} configuration", keeper.controls())
            keeper.attach(pane)
            forms[pane.id()] = keeper
        elif section["window"]:
            # A window of the section's own: its module keeps what it shows, the controls are its toolbar.
            pane = wimp.create_icons(f"{title} configuration")
            wimp.set_toolbar(pane, controls(section))
            own[pane.id()] = importlib.import_module(section["window"]).Pane(pane)
        else:
            pane = wimp.create_form(f"{title} configuration", controls(section))
        panes[pane.id()] = (section, pane)
        if section["live"]:
            before[pane.id()] = stored(section)

    def open_named(what):
        """A section by its title, or by the path of its file. ("Storage#mount /home": the section, and what its own form is asked.)"""
        if "#" in what and not what.startswith("/"):
            title, _, asked = what.partition("#")
            if title in sections and sections[title]["form"]:
                open_pane(title)
                for target, keeper in forms.items():
                    if panes[target][0]["title"] == title:
                        keeper.asked(asked)
            return
        for title, section in sections.items():
            if what in (title, section["path"]) or os.path.basename(section["path"]) == os.path.basename(what):
                return open_pane(title)

    def set_out(target, defaults=False):
        """Shows a pane's controls again."""
        if target in forms:
            return forms[target].refresh()
        section, pane = panes[target]
        (wimp.set_toolbar if target in own else wimp.set_controls)(pane, controls(section, defaults))

    def shut(target):
        if target in panes and panes[target][0]["part"]:
            part_of(panes[target][0]).close()
        if target in own:
            own.pop(target).close()
        if target in forms:
            forms.pop(target).close()

    def restyle():
        """The style changed: list the sections for the new one, and set out the open panes again."""
        nonlocal names, style, theme
        if style_now() == style:
            if wimp.get_option(THEME) != theme:
                # (The same sections, but the theme's piece may differ.)
                theme = wimp.get_option(THEME)
                list_sections()
            return
        style, theme = style_now(), wimp.get_option(THEME)
        # (The panes first: their controls are made again, and a press on a button as that happens is lost. Once the list
        # has changed, all has.)
        for target in panes:
            set_out(target)
        names = shown(sections)
        list_sections()

    def revert(target):
        """Puts a live section back as it was (only what differs, so nothing flickers)."""
        for name, value in before.pop(target, {}).items():
            if wimp.get_option(name) != value:
                choose(name.removeprefix("stored."), value, follow=False)
        restyle()

    def load_into(target, name, path):
        """Loads a directory as an option of a pane (its Load button, or a directory dropped on it), or says why not."""
        why = load(name, path)
        if why:
            box = wimp.create_box("Message from Configure", why)
            boxes[box.id()] = box
        else:
            set_out(target)
            restyle()

    for what in argv[1:]:
        open_named(what)
    if not panes:
        open_main()
    while True:
        if window is None and not panes:
            claim.close()
            return
        event = wimp.poll()
        kind, target = event["kind"], event["target"]
        if kind == "window-closed":
            if target == main_id:
                claim.close()
                return
            shut(target)
            panes.pop(target, None)
            revert(target)
            # (A section's own form may have windows of its own: Storage's Add a folder.)
            for keeper in list(forms.values()):
                keeper.handle(event)
        elif target in forms and kind in ("form-button", "form-changed"):
            forms[target].handle(event)
        elif kind == "box-choice":
            boxes.pop(target, None)
            # (A section's own form may have asked: Storage's, when changes kept here are no longer to be.)
            for keeper in list(forms.values()):
                keeper.handle(event)
        elif kind == "file-offered":
            # (A section's own form may claim a type of its own: Scheduled tasks' cron-changed.)
            # (So may a section's part: Network's, when OSSys Helper has answered.)
            waiting = next(((s, p) for s, p in panes.values() if s["part"] and event["text"] == getattr(part_of(s), "WAKE", None)), None)
            if waiting:
                part_of(waiting[0]).handle(kind, event["text"], waiting[1].get_values())
                wimp.set_controls(waiting[1], controls(waiting[0], over=dict(waiting[1].get_values())))
            elif not any(keeper.handle(event) for keeper in list(forms.values())):
                open_named(event["text"])
        elif kind == "item-drop" and target in panes and target not in own:
            # A directory dropped on a pane that loads one (Look and feel's: a theme, or an icon set if it is not one).
            path = next((p for p in event["text"].split("\n") if p.startswith("/")), "")
            loads = [c[1] for c in panes[target][0]["controls"] if c[0] == "directory"]
            name = next((n for n in loads if n == ICONSET and not os.path.isfile(os.path.join(path, "theme.json")) and sprites_in(path)), None) or next(iter(loads), None)
            if name and path:
                load_into(target, name, path)
        elif kind == "item-open" and target == main_id and event["button"] == 1 and 0 <= event["index"] < len(names):
            open_pane(names[event["index"]])
        elif kind in ("form-changed", "form-button") and target in panes and panes[target][0]["part"] and part_of(panes[target][0]).handle(kind, event["text"], panes[target][1].get_values()):
            # (A section's part: the personalities' two lists, a row chosen or one moved across; Checkpointing's sessions.
            # Stored at Set, as the rest is; what the section's own controls show is kept.)
            section, pane = panes[target]
            wimp.set_controls(pane, controls(section, over=dict(pane.get_values())))
        elif kind == "form-changed" and target in panes and (target in before or panes[target][0]["follows"]):
            section, pane = panes[target]
            values = dict(pane.get_values())
            # What this setting brings with it: the pane is set out again showing both.
            brought = [f[2] for f in section["follows"] if f[0] == event["text"] and values.get(f[0]) == f[1] and values.get(f[2]) != f[3] and (len(f) < 5 or values.get(f[2]) == f[4])]
            for f in section["follows"]:
                if f[2] in brought and f[0] == event["text"] and values.get(f[0]) == f[1]:
                    values[f[2]] = f[3]
            if brought:
                (wimp.set_toolbar if target in own else wimp.set_controls)(pane, controls(section, over=values))
            if target not in before:
                continue
            # Seen at once. (Set is what keeps it: until then Cancel can put it back.)
            for name in [event["text"]] + brought:
                apply(section, values, only=name, live=True)
            if any(c[6].partition("=")[0] == event["text"] for c in section["controls"]):
                # (A control that shows only while this option reads so comes or goes.)
                set_out(target)
            if event["text"] == THEME:
                # A theme brings its style: show the sections that go with it.
                restyle()
        elif kind == "form-button" and target in panes:
            section, pane = panes[target]
            if event["text"].startswith("load:"):
                name = event["text"][5:]
                load_into(target, name, dict(pane.get_values()).get("from:" + name, ""))
                continue
            if event["text"] == "open-boot":
                why = make_boot()
                try:
                    if why is None:
                        filer.ask("open", BOOT_DIR)
                except OSError as e:
                    why = str(e)
                if why:
                    box = wimp.create_box("Message from Configure", why)
                    boxes[box.id()] = box
                set_out(target)
                continue
            if event["text"] == "test":
                apply(section, pane.get_values())
                set_out(target)
                continue
            if event["text"] == "default":
                set_out(target, defaults=True)
                if target in before:
                    apply(section, pane.get_values(), live=True)
                    set_defaults(section)
                    restyle()
                continue
            if event["text"] == "set":
                apply(section, pane.get_values())
                if section["part"]:
                    part_of(section).apply(pane.get_values())
                if section["part"] == "personalities":
                    # (A personality enabled or disabled brings or takes away its own section.)
                    sections = all_sections()
                    names = shown(sections)
                    list_sections()
                # (Where /home is kept, the settings go to /home/!Boot: made here if it is not there yet.)
                make_boot()
                before.pop(target, None)
                restyle()
            else:
                revert(target)
            shut(target)
            del panes[target]
            pane.close()
        else:
            # Whatever else comes is for a section's own window, if one takes it; an option a part watches, for its pane.
            if kind == "option-changed" and event["text"] == profiles.PROFILE:
                # Another profile is in use: every pane shows its settings, and Cancel puts back those, not the last one's.
                for t, (section, _pane) in panes.items():
                    if t in before:
                        before[t] = stored(section)
                    if t not in forms:
                        set_out(t)
                restyle()
            if kind == "option-changed":
                for section, pane in list(panes.values()):
                    if section["part"] and part_of(section).handle(kind, event["text"], pane.get_values()):
                        wimp.set_controls(pane, controls(section, over=dict(pane.get_values())))
            any(keeper.handle(event) for keeper in list(own.values()) + list(forms.values()))


if __name__ == "__main__":
    main(sys.argv)
