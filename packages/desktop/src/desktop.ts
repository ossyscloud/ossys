// The desktop on the page: windows and the icon bar, drawn in the DOM. This is the screen
// half of the window manager; the Wimp module in the kernel is the other.
//
// Moving, resizing, stacking and closing windows all happen here, at once, without asking the
// kernel or any program: the desktop is preemptive, and a busy program cannot hold it up. The
// kernel is told afterwards.
import { BarStatus } from "./bar-status.ts";
import { BAR_EDITING, BAR_LAYOUT, BAR_LAYOUTS, barKey, barTask, fitPlace, formatBarLayout, ImageStore, isProfileOption, isStoredOption, openBlobCache, parseBarLayout, PROFILE_OPTION, SAVED_OPTION, shadowsOn, STYLES, styleOf, tabsOn, UNSAVED_KEY, UNSAVED_OPTION, type BarPlace } from "@ossys/abi";
import type { DisplayCommand, DisplayEvent, FormControl, FormLayout } from "@ossys/kernel";
import type { ScreenCommand, ScreenEvent } from "@ossys/modules";
import { TerminalView } from "./console.ts";
import { LiveCanvas, keysTaken } from "./live-canvas.ts";
import { WorkArea, fineFor, fineOf, sizeCanvas, unfine } from "./extent.ts";
import { TextLayer } from "./textlayer.ts";
import { cleanInto, DOCUMENT_SANDBOX, DOCUMENT_STYLE, SITE_SANDBOX } from "./document.ts";
import { element } from "./dom.ts";
import { startDocument } from "./trusted/frame.ts";
import { BACKDROPS_DIR, BASE_THEME_DIR, backdropNames, CLASSIC_THEME, filesIn, iconsetDir, MAX_KEPT, MAX_SUPPLY, pack, pictureType, readIconset, readTheme, themeDir, unpack, type Files, type Picture, type Theme, type ThemeFacts } from "./look.ts";
import { cleanThemeCss, kindOfSprite } from "./theme.ts";
import { FullScreen } from "./full-screen.ts";
import { drawOwner, marksSurvive, ownerHost, ownerWords, type Owner } from "./owner-mark.ts";
import { posixZone } from "./zones.ts";
import { HostFiles } from "./host.ts";
import { Notices } from "./notices.ts";
import { DragOut, dragOutOffered, OWN_DRAG } from "./dragout.ts";
import { FormEdit, keepTo, layoutForm, remakeControl, type Made } from "./placed.ts";
import { adoptSheet } from "./sheets.ts";
import { FetchAhead } from "./ahead.ts";
import type { Consent } from "./consent.ts";
import type { Pointing } from "./pointing.ts";
import type { Touch } from "./touch.ts";
import { isLines, linesField } from "./lines.ts";
import { notePasted } from "./pasted.ts";
import { keepViewerSize, viewerSize, type Size } from "./viewer-sizes.ts";

const OPTIONS_KEY = "ossys-options";
/** How long a submenu is kept open after each move towards it across its siblings (#aim). */
const AIM_HOLD_MS = 300;
/**
 * The theme a program last handed over, kept for the next visit's first screen:
 * configuration, as the stored options are, in a store of its own beside the image's. It is read
 * and cleaned again like any theme each time; choosing a theme that is not the user's drops it.
 * (`KEPT_KEY` in localStorage says there is one, so that a boot without one opens nothing.)
 */
const KEPT_KEY = "ossys-theme-kept";
/** The browser's own reduced-motion preference, as a media query. */
const REDUCE_MOTION = "(prefers-reduced-motion: reduce)";
/** How long the desktop has been up before the page begins to keep, for the next visit, the files of the look it fetched. */
const KEEP_AFTER_MS = 5000;
/** After the desktop is shown, how long before the cache is swept of what the image no longer names (ImageStore's sweep): use first, tidiness later. */
const SWEEP_AFTER_MS = 30000;
/** The SHA-256 of the image manifest this build was made with (vite.config.ts): offline, the look reads only that one. "" on the dev server. */
const BUILT_IMAGE = (import.meta.env as Record<string, string | undefined>).OSSYS_IMAGE ?? "";
/** (One at a time, in the order asked: a theme dropped and one kept just after must not finish the other way round.) */
let keeping: Promise<void> = Promise.resolve();
function keepTheme(files: ReadonlyMap<string, Uint8Array> | null): Promise<void> {
  return keeping = keeping.then(async () => {
    try {
      if (!files && !localStorage.getItem(KEPT_KEY)) return;
      const packed = files ? pack(files) : new Uint8Array();
      if (packed.length > MAX_KEPT) return;
      await (await openBlobCache("ossys-look")).put("theme", packed);
      if (files) localStorage.setItem(KEPT_KEY, "1"); else localStorage.removeItem(KEPT_KEY);
    } catch { /* not kept: the theme lasts for this session only */ }
  });
}
async function keptTheme(): Promise<Map<string, Uint8Array> | null> {
  try {
    const packed = localStorage.getItem(KEPT_KEY) ? await (await openBlobCache("ossys-look")).get("theme") : null;
    return packed?.length ? unpack(packed) : null;
  } catch { return null; }
}
/**
 * An icon set of the user's, as a program handed it over: its directory (from the root, as iconsetDir gives it)
 * and its sprite files by name. The last one chosen is kept for the next visit's first screen as the theme is,
 * beside it ("iconset", said by `KEPT_ICONSET_KEY`), until a set that is not the user's is chosen.
 */
interface UserIconset { dir: string; files: Map<string, Uint8Array> }
const KEPT_ICONSET_KEY = "ossys-iconset-kept";
function keepIconset(set: UserIconset | null): Promise<void> {
  return keeping = keeping.then(async () => {
    try {
      if (!set && !localStorage.getItem(KEPT_ICONSET_KEY)) return;
      const packed = set ? pack(new Map([...set.files].map(([name, bytes]) => [`${set.dir}/${name}`, bytes]))) : new Uint8Array();
      if (packed.length > MAX_KEPT) return;
      await (await openBlobCache("ossys-look")).put("iconset", packed);
      if (set) localStorage.setItem(KEPT_ICONSET_KEY, "1"); else localStorage.removeItem(KEPT_ICONSET_KEY);
    } catch { /* not kept: the set lasts for this session only */ }
  });
}
/** Files handed over or kept under their whole paths, as an icon set: the directory they share, and each by name. Null if they are not one directory's. */
function iconsetOf(files: ReadonlyMap<string, Uint8Array>): UserIconset | null {
  const paths = [...files.keys()].map((p) => p.replace(/^\/+/, ""));
  const dir = paths[0]?.replace(/\/[^/]*$/, "") ?? "";
  if (!dir || paths.some((p) => p.replace(/\/[^/]*$/, "") !== dir) || iconsetDir(`/${dir}`) !== dir) return null;
  return { dir, files: new Map([...files].map(([p, bytes]) => [p.replace(/^.*\//, ""), bytes])) };
}
async function keptIconset(): Promise<UserIconset | null> {
  try {
    const packed = localStorage.getItem(KEPT_ICONSET_KEY) ? await (await openBlobCache("ossys-look")).get("iconset") : null;
    const files = packed?.length ? unpack(packed) : null;
    return files ? iconsetOf(files) : null;
  } catch { return null; }
}
/**
 * The backdrop picture a program last handed over (a picture of the user's, not in the image), kept for the next
 * visit's first screen as the theme is, beside it ("backdrop", said by `KEPT_PICTURE_KEY`), so that a restart shows
 * it before /home is connected and the Filer hands it over again (and also where /home is in memory and the file is
 * gone). Dropped when the backdrop chosen is no longer that picture. 16 MiB at most, the Filer's own limit.
 */
const KEPT_PICTURE_KEY = "ossys-backdrop-kept";
const MAX_KEPT_PICTURE = 16 * 1024 * 1024;
function keepPicture(picture: { path: string; bytes: Uint8Array } | null): Promise<void> {
  return keeping = keeping.then(async () => {
    try {
      if (!picture && !localStorage.getItem(KEPT_PICTURE_KEY)) return;
      const packed = picture ? pack(new Map([[picture.path, picture.bytes]])) : new Uint8Array();
      if (packed.length > MAX_KEPT_PICTURE) return;
      await (await openBlobCache("ossys-look")).put("backdrop", packed);
      if (picture) localStorage.setItem(KEPT_PICTURE_KEY, picture.path); else localStorage.removeItem(KEPT_PICTURE_KEY);
    } catch { /* not kept: the picture shows once the Filer hands it over again */ }
  });
}
async function keptPicture(path: string): Promise<{ path: string; bytes: Uint8Array } | null> {
  try {
    if (localStorage.getItem(KEPT_PICTURE_KEY) !== path) return null;
    const packed = await (await openBlobCache("ossys-look")).get("backdrop");
    const bytes = packed?.length ? unpack(packed)?.get(path) : undefined;
    return bytes ? { path, bytes } : null;
  } catch { return null; }
}
/** The parts of a title bar, and their order in the Classic theme. */
const TITLEBAR_PARTS = ["back", "close", "title", "iconise", "toggle"];
const CLASSIC_TITLEBAR = TITLEBAR_PARTS;
const MIN_WIDTH = 200;
const MIN_HEIGHT = 80;

// Pictures for icon bar icons, by sprite name. Drawn in a 34 by 34 box.
/** What is drawn for a sprite nobody has supplied: a plain box, as RISC OS showed a blank icon. */
const BLANK = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 34 34"><rect x="5" y="5" width="24" height="24" fill="#eee" stroke="#000" stroke-width="2"/></svg>');

/**
 * The sprite pool: pictures by name, from sprite files (SVG or PNG). Names follow RISC OS: "!app"
 * for an application, "file_xxx" for a file type, and plain names ("directory", "harddisc") for
 * the rest. One rule: the sprite of a name applied last is the one shown. The
 * pool is what has been applied, in order: first the system's set (Classic's !Sprites, which the
 * Wimp pools at boot), then the theme's own icon set and the one chosen in Configure
 * (desktop.iconset) over it, the page's own reading, then whatever is applied after (applications'
 * !Boot files, `filer sprites` from anywhere, a double-click on a !Sprites: the Wimp's
 * `iconsprites`). When the theme or the chosen set changes, their sprites are applied again at that
 * moment, over everything: their earlier application is taken out of the order, so what the old
 * theme's set drew and the new one does not is again what was beneath it.
 */
/** The system's set, beneath everything (the Wimp's pool at boot, which may come after the page's first reading). */
const systemPool = new Map<string, string>();
/** What was applied before the theme's set and the chosen one were last put up (the last of a name winning). */
const beneathLook = new Map<string, string>();
/** The theme's own set and the chosen one over it, as last put up. */
const lookPool = new Map<string, string>();
/** What has been applied since. */
const abovePool = new Map<string, string>();
/** The picture applied last for a sprite name, if any. */
const pooled = (name: string) => abovePool.get(name) ?? lookPool.get(name) ?? beneathLook.get(name) ?? systemPool.get(name);
/**
 * The name a sprite name is drawn from: itself, its kind's (a thumbnail's type), a personality's file type's own, or the
 * generic one for its kind (an application or a file type nobody drew); undefined if nothing is, and a plain box shows.
 */
function spriteKey(name: string): string | undefined {
  // ("file_png__1a2b" is a thumbnail of a PNG: the type's own picture shows until it is loaded.)
  const kind = name.replace(/__.*$/, "");
  if (pooled(name) !== undefined) return name;
  if (pooled(kind) !== undefined) return kind;
  // ("x_!help" and "x_file_123" are a personality's, under the prefix its manifest gives (a word and "_"), kept apart
  // from OSSys's sprites: one not supplied falls back to a file type's own sprite, then by kind, never to an OSSys
  // application's of the same name.)
  const base = kind.replace(/^[a-z0-9]+_(?=!|file_)/, "");
  if (base !== kind && base.startsWith("file_") && pooled(base) !== undefined) return base;
  // (An application drawn as another sprite of the same sets, unless a set draws it: the Welcome window as the OSSys icon.)
  const same = SAME_AS[kind];
  if (same !== undefined && pooled(same) !== undefined) return same;
  const generic = base.startsWith("!") ? "application" : base.startsWith("file_") ? "file_xxx" : "";
  return pooled(generic) !== undefined ? generic : undefined;
}
/** Applications whose sprite is another's in every set (spriteKey): no drawing of their own to fetch. */
const SAME_AS: Record<string, string> = { "!welcome": "switcher" };
/** The picture for a sprite name, falling back by kind: an application or a file type nobody drew. */
function spriteUrl(name: string): string {
  const key = spriteKey(name);
  return key === undefined ? BLANK : pooled(key)!;
}

/**
 * A sprite may have a companion at twice the pixels, a PNG named as it with "@2x" ("riscos_file_ae9@2x"), in the same set.
 * Where one is there, an image of the sprite offers both to the browser as a set by width ("34w" and "68w") with
 * `sizes="auto"`, which makes the browser choose by the size actually drawn, in device pixels: a 34 pixel icon on an
 * ordinary screen shows the plain picture pixel for pixel, a 48 pixel one, a larger `filer.icon-size` or a screen at twice
 * the pixels the companion, and a change of size or of screen is followed by the browser. (`sizes="auto"` goes with lazy
 * loading.) A sprite with no companion is an image as before. A set that supplies a sprite without a companion hides a
 * lower set's companion of that name (an empty entry).
 */
const COMPANION = "@2x";
/** A companion's picture's width in pixels (its PNG's header), by its address. */
const companionWidth = new Map<string, number>();
/** A sprite's picture and its companion as a set by width, or undefined if it has no companion. */
function spriteSrcset(name: string): string | undefined {
  const key = spriteKey(name), big = key === undefined ? undefined : pooled(key + COMPANION), w = big ? companionWidth.get(big) : undefined;
  return big && w ? `${pooled(key!)} ${w / 2}w, ${big} ${w}w` : undefined;
}
/** Sets an image to show a sprite: its picture, and its companion if it has one. */
function setSprite(img: HTMLImageElement, name: string): void {
  const set = spriteSrcset(name);
  img.src = spriteUrl(name);
  if (set) { img.srcset = set; img.sizes = "auto"; img.loading = "lazy"; }
  else if (img.hasAttribute("srcset")) { img.removeAttribute("srcset"); img.removeAttribute("sizes"); img.removeAttribute("loading"); }
}

/** Sprites as pictures a canvas can draw, by where they come from. */
const images = new Map<string, HTMLImageElement>();
function spriteImage(name: string, pixels = 0): HTMLImageElement {
  // (Drawn `pixels` wide on a screen with the page's pixel ratio: the companion if that is more than the picture has.)
  const key = spriteKey(name), big = key === undefined || !pixels ? undefined : pooled(key + COMPANION), w = big ? companionWidth.get(big) : undefined;
  const url = big && w && pixels * devicePixelRatio > w / 2 ? big : spriteUrl(name);
  let img = images.get(url);
  if (!img) {
    img = new Image();
    img.src = url;
    images.set(url, img);
  }
  return img;
}

/** An edge of light and dark one pixel wide inside a rectangle: what makes a button stand proud, or a field sink. */
function bevel(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, topLeft: string, bottomRight: string): void {
  ctx.fillStyle = bottomRight;
  ctx.fillRect(x + 1, y + h - 2, w - 2, 1);
  ctx.fillRect(x + w - 2, y + 1, 1, h - 2);
  ctx.fillStyle = topLeft;
  ctx.fillRect(x + 1, y + 1, w - 3, 1);
  ctx.fillRect(x + 1, y + 1, 1, h - 3);
  ctx.strokeStyle = "#000";
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
}

/** Carries out drawing commands, one to a line (see the wimp interface's `draw`). Bad lines are skipped. */
function paint(ctx: CanvasRenderingContext2D, commands: string): void {
  // (Clipping lasts no longer than the call that asked for it.)
  let clips = 0;
  try { paintLines(ctx, commands, (by) => (clips += by)); } finally { while (clips-- > 0) ctx.restore(); }
}

function paintLines(ctx: CanvasRenderingContext2D, commands: string, clipped: (by: number) => number): void {
  for (const line of commands.split("\n")) {
    const [op, ...rest] = line.trim().split(/\s+/);
    const n = rest.map(Number);
    if (!op) continue;
    switch (op) {
      case "clear": {
        const was = ctx.fillStyle;
        ctx.fillStyle = rest[0] ?? "#fff";
        ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
        ctx.fillStyle = was;
        break;
      }
      case "colour": ctx.fillStyle = ctx.strokeStyle = rest.join(" "); break;
      case "width": ctx.lineWidth = n[0] || 1; break;
      case "font": ctx.font = `${n[0] || 14}px ${rest.slice(1).join(" ") || "sans-serif"}`; break;
      case "rect": ctx.fillRect(n[0]!, n[1]!, n[2]!, n[3]!); break;
      case "box": ctx.strokeRect(n[0]! + 0.5, n[1]! + 0.5, n[2]!, n[3]!); break;
      case "circle": case "ring":
        ctx.beginPath();
        ctx.arc(n[0]!, n[1]!, Math.max(0, n[2]!), 0, Math.PI * 2);
        if (op === "circle") ctx.fill(); else ctx.stroke();
        break;
      case "line":
        ctx.beginPath();
        ctx.lineCap = "round";
        ctx.moveTo(n[0]!, n[1]!);
        ctx.lineTo(n[2]!, n[3]!);
        ctx.stroke();
        break;
      case "poly":
        ctx.beginPath();
        for (let i = 0; i + 1 < n.length; i += 2) if (i === 0) ctx.moveTo(n[i]!, n[i + 1]!); else ctx.lineTo(n[i]!, n[i + 1]!);
        ctx.closePath();
        ctx.fill();
        break;
      // (The text is everything after the position, spaces and all.)
      case "text": ctx.fillText(/^\s*text\s+\S+\s+\S+ ?(.*)$/.exec(line)?.[1] ?? "", n[0]!, n[1]!); break;
      case "align": ctx.textAlign = rest[0] === "right" ? "right" : rest[0] === "centre" ? "center" : "left"; break;
      case "button": {
        // As the desktop's own action buttons: grey, standing proud, or pressed in.
        const [x, y, w, h] = n as [number, number, number, number];
        const down = rest[4] === "down";
        ctx.save();
        ctx.fillStyle = down ? "#c4c4c4" : "#d8d8d8";
        ctx.fillRect(x, y, w, h);
        bevel(ctx, x, y, w, h, down ? "#777" : "#fff", down ? "#fff" : "#777");
        ctx.fillStyle = "#000";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(/^\s*button(?:\s+\S+){5} ?(.*)$/.exec(line)?.[1] ?? "", x + w / 2 + (down ? 1 : 0), y + h / 2 + (down ? 2 : 1));
        ctx.restore();
        break;
      }
      case "field": {
        const [x, y, w, h] = n as [number, number, number, number];
        ctx.save();
        ctx.fillStyle = "#fff";
        ctx.fillRect(x, y, w, h);
        bevel(ctx, x, y, w, h, "#999", "#fff");
        ctx.restore();
        break;
      }
      case "sprite": {
        const [x, y, w, h] = [n[1] ?? 0, n[2] ?? 0, n[3] || 34, n[4] || n[3] || 34];
        const img = spriteImage(rest[0] ?? "", Math.max(w, h));
        if (img.complete && img.naturalWidth > 0) ctx.drawImage(img, x, y, w, h);
        else img.addEventListener("load", () => ctx.drawImage(img, x, y, w, h), { once: true });
        break;
      }
      case "clip":
        ctx.save();
        clipped(1);
        ctx.beginPath();
        ctx.rect(n[0]!, n[1]!, n[2]!, n[3]!);
        ctx.clip();
        break;
      case "unclip": if (clipped(0) > 0) { clipped(-1); ctx.restore(); } break;
    }
  }
}

/** Whether a sprite name is a picture's thumbnail that has been loaded ("file_png__1a2b"): shown larger in viewers. */
const isThumb = (name: string) => /^file_[a-z0-9]+__/.test(name) && pooled(name) !== undefined;
/**
 * An image of a sprite, as an element: the page writes no markup (dom.ts). One is made whole once and copied for each,
 * which costs no more than parsing it did.
 */
let spriteImg: HTMLImageElement | undefined;
function spriteOf(name: string, size = 34): HTMLImageElement {
  spriteImg ??= element("img", "sprite", { width: "34", height: "34", alt: "", draggable: "false" });
  const img = spriteImg.cloneNode() as HTMLImageElement;
  if (isThumb(name)) img.className = "sprite thumb";
  img.setAttribute("data-sprite-name", name.replace(/[^\w!.-]/g, ""));
  setSprite(img, name);
  if (size !== 34) { img.width = size; img.height = size; }
  return img;
}

/**
 * A window's furniture, made once and copied for each window. RISC OS's: back and close on the left of the title bar,
 * toggle size on the right; then the contents, their text, and the scroll bars (an arrow at each end of a trough, and a
 * slider in it: shown for windows that scroll) and the resize corner.
 */
let furniture: DocumentFragment | undefined;
function windowFurniture(): DocumentFragment {
  if (!furniture) {
    const button = (className: string, label: string, title = true) => element("button", className, { type: "button", "aria-label": label, ...(title ? { title: label } : {}) });
    const bar = (way: string, before: string, after: string) => element("div", `scroll ${way}`, {},
      button(`arrow ${before}`, `Scroll ${before}`, false), element("div", "trough", {}, element("div", "slider")), button(`arrow ${after}`, `Scroll ${after}`, false));
    furniture = document.createDocumentFragment();
    furniture.append(
      element("header", "titlebar", {}, button("back", "Send to back"), button("close", "Close"), element("span", "title"), button("iconise", "Iconise"), button("toggle", "Toggle size")),
      element("div", "content"), element("pre", "window-text"),
      bar("vbar", "up", "down"), bar("hbar", "left", "right"),
      element("div", "resize", { title: "Resize" }),
    );
  }
  return furniture.cloneNode(true) as DocumentFragment;
}

/** Moves a phone's menu so that what has opened in it is on the screen (one taller than the screen scrolls). */
function menuFits(inside: HTMLElement): void {
  const menu = inside.closest<HTMLElement>(".menu"), room = menu?.parentElement;
  if (!menu || !room) return;
  menu.style.left = `${Math.max(0, Math.min(menu.offsetLeft, room.clientWidth - menu.offsetWidth))}px`;
  menu.style.top = `${Math.max(0, Math.min(menu.offsetTop, room.clientHeight - menu.offsetHeight))}px`;
}

/** The Wimp's words of a suspended session to the page, as unstored options. */
/** What the page does not keep of a window or icon for a resume: what adds to what is there, or passes. */
const UNRECORDED = new Set(["text-insert", "text-undo", "text-select", "terminal-output", "terminal-paste", "terminal-clear", "terminal-style", "window-select", "window-act", "window-place", "window-room",
  "window-raise", "document-find", "terminal-text", "window-draw", "applet-draw", "pointer-grab", "pointer-lock", "surface-attach", "window-group", "window-workspace", "window-thawed", "icon-thawed", "canvas-drag"]);

/** What says how a canvas is shown, which is one thing in its window and another filling the screen (full-screen.ts). */
const CANVAS_SHAPE = new Set(["window-size", "window-fit", "window-fit-shape", "window-density"]);

const SESSION_WORDS = ["system.suspend", "system.suspend-state", "system.suspended", "system.resume-layout", "system.exact-sessions", "system.sessions-kept"];

/** What a suspend keeps exactly: each Terminal window's shell frozen, the highest pid, the system's version, and those windows' screens. */
export interface Exact { trees: { pid: number; window: number }[]; top: number; system: string; screens: Record<string, string>; records?: Record<string, unknown> }

/** A window as a suspended session keeps it: its owner's task and its kind, its place, size, stacking, workspace, tab group and whether iconised; a terminal's text, scrollback included, and the directory its shell was in. */
export interface LaidOut {
  task: string; kind: string; shell: boolean; title: string; x: number; y: number; width: number; height: number; z: number; workspace: number; iconised: boolean; group: number;
  text?: string; cwd?: string;
  /** The window's number in the session suspended: a Terminal window made again exactly says which it was. */
  id?: number;
  /** A Terminal window whose shell was frozen exactly: it is made again as it was, never matched with one started again. */
  exact?: boolean;
  /** A tab: its place on its frame's strip, and whether it was the one in front (its group is `group`). */
  tab?: number; front?: boolean;
  /** The window that had the keyboard: it has it again at the resume. */
  focused?: boolean;
}

/** The band a system window asking a secret is held in while it has the keyboard: above popups (from 50,000), below the menus (100,001) and the pointer grab's layer. */
const SECRET_Z = 90_000;
/** The page's own question, asking leave (to connect storage, to take a file or a folder of the computer's): marked as the system asking. */
const ASKS: Owner = { task: "OSSys", personality: "", confined: false, system: true, secret: true };

interface Win {
  el: HTMLElement;
  content: HTMLElement;
  terminal: TerminalView | null;
  /** For an icons window: what each icon stands for, by index. */
  data: string[];
  /** Whether closing is asked of the owner instead of done at once. */
  ask?: boolean;
  /** Whether the menu button on its close icon is told to its owner (which then decides what that does). */
  menuClose?: boolean;
  /** For an icons window: the indexes of the selected icons. */
  selected?: Set<number>;
  /** For an icons window: whether its first items have come (its first size is taken from them). */
  sized?: boolean;
  /** For a document window: its frames, and how it is to be shown. */
  doc?: DocumentState;
  /** For a text window: its line numbers and colouring, and its scroll bars made to agree with text it was given. */
  layer?: TextLayer;
  bars?: () => void;
  /** The group it is a tab of, if it shares a frame with other windows. */
  group?: Group;
  /** For a form: its edit mode, once asked for. */
  edit?: FormEdit;
  /** For a form: what each control was made as, by name, for update-controls (desktop 0.23.0); and whether its controls are placed where they say. */
  made?: Made;
  absolute?: boolean;
  /** Whether it (as the tab in front, its frame) is iconised: off the screen, on the pinboard or in a task list. */
  iconised?: boolean;
  /** For the window switcher: its owner's task and a sprite for it, as the window list has them (asked of the Wimp when first wanted). */
  task?: string;
  sprite?: string;
  /** For a canvas drawn finer than the desktop (set-density, desktop 0.32.0): its own pixels to each of the desktop's. Unset is 1. */
  density?: number;
  /** For a canvas shown scaled to fit its window (set-fit, desktop 0.33.0): the size of its picture, which the canvas keeps. */
  fit?: { w: number; h: number; shape?: { w: number; h: number } };
  /** For a canvas: a pixel surface has been shown in it, so it stays one of its pixels to each of the desktop's. */
  surfaced?: boolean;
}

/**
 * Windows that share one frame as tabs. Each member keeps its own `.window`
 * element; only the one in front (`active`) is shown, in the frame's place and size, with the
 * group's tab strip moved under its title bar. The others are hidden (`.tab-hidden`) and take
 * the frame's place and size when they come to the front.
 */
interface Group {
  /** A number for the window list. */
  id: number;
  /** The members' window ids, in the order of their tabs. */
  members: number[];
  active: number;
  strip: HTMLElement;
}
/** The kinds of window that can be tabs: not boxes, save boxes, forms or the pinboard. */
const GROUPABLE = new Set(["terminal", "icons", "text", "table", "canvas", "document"]);
/** Windows that come and go with what the user is doing: shown on every workspace. */
const TRANSIENT = new Set(["box", "save", "form"]);
/** The kinds of window the window switcher lists: the window list's, and forms (not boxes, save boxes, popups or the pinboard). */
const SWITCHABLE = new Set([...GROUPABLE, "form"]);
/** How long the window switcher's key is held before its list shows (a quicker press and release only swaps to the window before). */
const SWITCHER_SHOW_MS = 120;
/** The Ask bar's key until windows.ask-key says another (ADR 0187). */
const ASK_KEY = "ctrl-shift-space";
/** What is typed after it is kept for the bar this long at most: its first opening starts a program. */
const ASK_HOLD_MS = 15_000;
/** The most workspaces there can be, and how long a drag's moves are gathered before the window list hears of them. */
const MAX_WORKSPACES = 9;
const MOVES_MS = 250;
/** An applet on the icon bar: its drawing area, and what it was last asked to show. */
interface Applet {
  el: HTMLElement; canvas: HTMLCanvasElement; picture: string; text: HTMLElement; /** Its owner hears the wheel (icon.set-wheel). */ wheel?: boolean;
  /** The size its owner was last told; and, made finer for the screen, its canvas's pixels to each of the desktop's. */
  w?: number; h?: number; fine?: number;
}

/** A document window's two frames (the cleaned document's, and a framed site's) and its look. */
interface DocumentState {
  reader: HTMLIFrameElement;
  site: HTMLIFrameElement | null;
  /** Resolves with the reader frame's document once it has loaded. */
  ready: Promise<Document>;
  /** Puts the scroll bar right. */
  update: () => void;
  size: number;
  font: string;
  invert: boolean;
  /** Its editor, if it has one (edit-in-document, desktop 0.41.0). */
  editor?: DocumentEditor;
}

/**
 * A document window's editor: a text area of the desktop's own in the frame's document, in place of the element whose
 * id is `at` (hidden while the editor stands for it). It is no part of what the owner's HTML made: a new document is
 * cleaned into the frame without it, and it is put back.
 */
interface DocumentEditor {
  at: string;
  host: HTMLElement;
  area: HTMLTextAreaElement;
  layer: TextLayer;
  /** Makes it as tall as its text. */
  fit: () => void;
}

/** Whether this browser can frame another site from a cross-origin isolated page (an iframe that is credentialless). */
const CREDENTIALLESS = typeof HTMLIFrameElement !== "undefined" && "credentialless" in HTMLIFrameElement.prototype;
/** How long a click or key counts as the user's say-so for opening a browser tab (the browser's own limit is about five seconds). */
const GESTURE_MS = 3000;

/** A status line's words; those after a tab stand at its right, and give way last. */
function statusWords(line: HTMLElement, text: string): void {
  const at = text.indexOf("\t"), part = (words: string) => { const s = document.createElement("span"); s.textContent = words; return s; };
  line.classList.toggle("split", at >= 0);
  if (at < 0) line.textContent = text;
  else line.replaceChildren(part(text.slice(0, at)), "\t", part(text.slice(at + 1)));
}

/** The unstored option by which the Wimp says a start the user waits for is under way, and how long one goes on before the busy dots show. */
const STARTING = "desktop.starting";
const STARTING_DELAY_MS = 250;

export class Desktop {
  readonly #windows: HTMLElement;
  readonly #icons: HTMLElement;
  readonly #appIcons: HTMLElement;
  readonly #systemIcons: HTMLElement;
  readonly #send: (event: DisplayEvent) => void;
  /** Whether the icon bar may be edited in place (a program holds a bar-edit), and the entry whose icon the menu button was last pressed on while it may. */
  #barEditing = false;
  #barMenu: { entry: string; at: number } | null = null;
  /** The busy dots beside the pointer while a start the user waits for is under way: made when first wanted. */
  #busy: { el: HTMLElement; timer: ReturnType<typeof setTimeout> | null; on: boolean } | null = null;
  /** Where the pointer was last seen (page pixels), for the busy dots. */
  #pointer = { x: 0, y: 0 };
  readonly #open = new Map<number, Win>();
  /** The desktop's stored options: kept in the browser between sessions, as RISC OS kept its configuration in CMOS RAM. */
  readonly #options = new Map<string, string>();
  /** The stored options changed since the Filer last wrote the user's Choices files, kept with them
   * (UNSAVED_KEY): at the next connection the Filer leaves these as they are stored here, newer than the files. */
  readonly #unsaved = new Set<string>();
  #iconiseTo = "Top right";
  /** The line above an icon the pointer rests on. */
  readonly #barStatus: BarStatus;
  /** The icon bar's icon size the user chose (iconbar.icon-size), in pixels; 0 for the theme's. */
  #barIcon = 0;
  #beep = false;
  /** Where a beep is made (the page's audio half: the same path as a program's `tone`). */
  onTone: ((frequencyHz: number, durationMs: number, volume: number) => void) | null = null;
  #top = 10;
  /** Popups are stacked above every ordinary window, below the desktop's menus and drags. */
  #popupTop = 50_000;
  /** Canvases made with create-canvas-with: where their contents were last said to be. */
  readonly #managed = new Map<number, string>();
  /** Forms opened beside another window: which (the windows so joined are set out clear of one another). */
  readonly #besides = new Map<number, number>();
  #bottom = 9;
  /** Popups stacked with a window, by that window (set-pane-of, desktop 0.29.0): directly above it, wherever it goes. */
  readonly #panes = new Map<number, number[]>();
  #placed = 0;
  #focused: number | null = null;
  readonly #root: HTMLElement;
  /** Where the menu button was last pressed: where the next menu opens. */
  #menuAt = { x: 0, y: 0 };
  /** Where the user was last typing: what !Chars types into. */
  #typing: HTMLElement | null = null;
  /** Whether anyone is watching for interactive help, and what was last said. */
  #helping = false;
  #helpSaid = "";
  #describeTools = true;
  #menu: HTMLElement | null = null;
  /** How much the whole desktop is magnified (the display.scale option). */
  #scale = 1;
  /** The screen's pixels to each of the desktop's (devicePixelRatio times the Zoom): canvases drawn by commands, and applets, are made that much finer. */
  #fine = +devicePixelRatio.toFixed(3);
  /** What was last cut or copied, and whether the browser's own clipboard could not be given it. */
  #clip = "";
  /** The backdrop picture, if there is one, and what to call when a window's size has been set for it. */
  #backdrop = "";
  readonly #resizers = new Map<number, () => void>();
  #clipOurs = false;
  /** When the user last pressed a button or a key anywhere on the desktop (or in a document). */
  #gestureAt = -Infinity;
  /** Notifications from programs (desktop 0.36.0): boxes in a corner, or the browser's while the tab is hidden. */
  readonly #notices: Notices;
  #nextLocal = -1;
  /** The page's half of HostFS: the user's own files brought in, and downloads saved. */
  readonly #host = new HostFiles({
    ask: (title, message, go, then) => {
      // (Cancel last, the default Return presses: a program cannot time its request to meet a Return meant for something else.)
      const id = this.#nextLocal--;
      this.#openBox(id, title, message, null, [go, "Cancel"], (index) => { if (index === 0) then(); });
      this.#open.get(id)?.el.classList.add("ask-open", "ask-host");
      this.#setOwner(id, ASKS);
    },
    chosen: (owner, paths) => this.#send({ type: "host-chosen", owner, paths }),
    say: (message) => this.#openBox(this.#nextLocal--, "Message from the desktop", message, null, ["OK"], () => {}),
    mountFolder: (writable) => this.onMountFolder?.(writable) ?? Promise.resolve(null),
    allowFolders: () => this.onAllowFolders?.(),
  });
  /** The user's storage (storage.ts): a host folder chosen to be mounted, and every host folder allowed again. */
  onMountFolder: ((writable: boolean) => Promise<{ id: string; name: string } | null>) | null = null;
  onAllowFolders: (() => void) | null = null;
  /** HostFS's worker has started: the port the page talks to it on. */
  hostPort(port: MessagePort): void { this.#host.attach(port); }
  /** Where files may be dragged out of viewers onto the computer: the reading ahead their drags need. */
  readonly #dragOut = dragOutOffered() ? new DragOut(this.#host) : null;
  /** A box asking the user before something the page does for a program (the button pressed is the user's own gesture). */
  ask(title: string, message: string, go: string, then: () => void, cancel = "Cancel", declined?: () => void): void {
    const id = this.#nextLocal--;
    this.#openBox(id, title, message, null, [go, cancel], (index) => { if (index === 0) then(); else declined?.(); });
    this.#open.get(id)?.el.classList.add("ask-open");
    this.#setOwner(id, ASKS);
  }
  /** A box that only says something (the page's own: what could not be saved to the user's storage). */
  tell(title: string, message: string): void { this.#openBox(this.#nextLocal--, title, message, null, ["OK"], () => {}); }
  /** Called with every option stored (Storage hands the further folders to CloudFS again when their list changes). */
  onOptionsStored: ((options: [string, string][]) => void) | null = null;
  /** What was last asked about leaving the page ("reload 1765…": how, and when), and whether Leave was then chosen. */
  #leaving = "";
  #leaveNow = false;
  /** A new version of OSSys waits for the next start (boot.ts, noticeUpdates): the Wimp says so as "system.update", and the task manager offers Restart. */
  updateReady(): void { this.#send({ type: "update-ready" }); }
  /** Asked by the Wimp (an unstored option: "system.graphics" and "system.power" "probe", "system.update" "check"); boot.ts finds out and answers with `tellSystem`. */
  onSystem: ((name: string, value: string) => void) | null = null;
  tellSystem(name: string, value: string): void { this.#send({ type: "system", name, value }); }
  /** The order of a title bar's parts, from the theme (Classic: back and close, the title, iconise and toggle size). */
  #titlebar: string[] = [...CLASSIC_TITLEBAR];
  /** The theme's style sheet, scoped to the desktop (see theme.ts), and the theme's pictures as blob: URLs. */
  #themeSheet: CSSStyleSheet | null = null;
  /**
   * Whose each window is (ADR 0135): what the Wimp module said of its owner, and the marks drawn from it: in its title
   * bar, at its corner while it has none, and the frame of a system window asking a secret. Never anything the program said.
   */
  readonly #owners = new Map<number, { owner: Owner | null; bar: HTMLElement; corner?: HTMLElement }>();
  /** Whether the theme in effect has been tried on probe windows (marksSurvive), or waits for the desktop to be shown. */
  #marksTried = false;
  /** The last press on the page: when, and in which window (none: elsewhere). */
  #pressAt = -Infinity;
  #pressIn: Element | null = null;
  /** Who (the Wimp's number for an owner) each window's owner is, and who asked for the menu about to be shown. */
  readonly #ownerWho = new Map<number, number>();
  #menuFrom: number | null = null;
  /** Whose windows not yet opened here are, as the Wimp said before opening them. */
  readonly #ownerSoon = new Map<number, { owner: Owner; who?: number }>();
  #themePictures: string[] = [];
  /**
   * The look: the image, read here for the theme's and the backdrop's files; the
   * theme in use and what desktop.theme said when it was put up; which reading is the latest; and
   * what programs have handed over (`supply`): the user's own theme and backdrop picture, which
   * the page cannot read for itself, whole or still arriving.
   */
  #image: Promise<ImageStore | null> = Promise.resolve(null);
  /** What the applications a viewer shows would download as they start, fetched ahead (ahead.ts, ADR 0113). */
  readonly #ahead = new FetchAhead(() => this.#image);
  /** Done when the first screen has been shown (boot.ts says so), or five seconds on. */
  #shown: Promise<void> = Promise.resolve();
  lookShown: () => void = () => {};
  #theme: ThemeFacts = CLASSIC_THEME;
  #themeNamed = "";
  #lookTurn = 0;
  #userTheme: Map<string, Uint8Array> | null = null;
  #keptTheme: Map<string, Uint8Array> | null = null;
  /** What had been handed over when the theme that is up was read (so that a theme handed over since is read). */
  #themeFiles: Map<string, Uint8Array> | null = null;
  #userPicture: { path: string; bytes: Uint8Array } | null = null;
  /** The theme's own icon set as last read; the icon set desktop.iconset named when it was put up, its sprites, and the user's set it was read from (if it was). */
  #themeSprites: (Picture & { name: string })[] = [];
  #iconsetNamed = "";
  #iconsetSprites: (Picture & { name: string })[] = [];
  #iconsetFiles: UserIconset | null = null;
  #userIconset: UserIconset | null = null;
  #keptIconset: UserIconset | null = null;
  /** Counts icons and applets as they come to the bar (`data-born`). */
  #barBorn = 0;
  readonly #supplying = new Map<string, { files: Map<string, Uint8Array[]>; bytes: number }>();
  /** Whether the theme colours names by kind (the option desktop.kind-colours can say otherwise). */
  #kindColours = false;
  /** Windows sharing frames as tabs; whether the style is Modern, and what windows.tabs says (tabs: Modern, unless "off"). */
  readonly #groups = new Set<Group>();
  #modern = false;
  #tabsOption = "";
  /** What desktop.window-shadows says ("" for the style's own: Modern on, Classic off). */
  #shadowsOption = "";
  /** For a window whose toggle size icon has made it large: where it was, and its size, to put back. */
  readonly #was = new Map<number, { left: string; top: string; width: string; height: string; outer: { w: number; h: number }; viewer?: { path: string; size: Size | undefined } }>();
  #nextGroup = 1;
  /**
   * Workspaces: how many (desktop.workspaces, else 4 in Modern and 1 in
   * Classic), the one shown, and which window had the keyboard on each. A window's workspace is
   * `data-workspace` on its element (-1: every one); a frame's tabs are all on its workspace.
   */
  #workspaces = 1;
  #workspacesOption = "";
  #workspace = 0;
  readonly #keyboardOn = new Map<number, number | null>();
  /** Where an iconised window goes: to the pinboard, or (while a task list shows them) off the screen alone. */
  #iconiseMode: "pinboard" | "task list" = "pinboard";
  /** The window list: windows whose state the Wimp module has yet to hear, what it last heard of each, and when it hears next. */
  readonly #dirty = new Set<number>();
  readonly #reported = new Map<number, string>();
  readonly #sizes = new Map<number, { w: number; h: number }>();
  #reportTimer: ReturnType<typeof setTimeout> | undefined;
  #reportSoon = false;
  /** Applets on the icon bar, and the theme's values as last reported (for them). */
  readonly #applets = new Map<number, Applet>();
  /** Canvas windows' surfaces, raw input and pointers, by window. */
  readonly #live = new Map<number, LiveCanvas>();
  /** Canvases whose owners gave them a work area (set-extent, desktop 0.25.0). */
  readonly #extents = new Map<number, WorkArea>();
  /** Canvases whose owners hear the wheel over them (window.set-wheel, desktop 0.27.0). */
  readonly #wheels = new Set<number>();
  #themeSaid = "";
  #themeDue = false;
  #listening = false;

  /**
   * The busy dots: three dots just under the pointer, lit one after the next, while
   * a program the user started is starting. They show only once a start has gone on for a quarter
   * of a second (STARTING_DELAY_MS), so a quick start shows nothing, and follow the pointer while shown.
   * They never take a click (pointer-events: none, in the style sheet).
   */
  #starting(on: boolean): void {
    const busy = (this.#busy ??= (() => {
      const el = document.createElement("div");
      el.id = "busy";
      el.hidden = true;
      el.setAttribute("aria-hidden", "true");
      for (let i = 0; i < 3; i++) el.append(document.createElement("span"));
      this.#root.append(el);
      return { el, timer: null, on: false };
    })());
    if (busy.on === on) return;
    busy.on = on;
    if (on) this.#ahead.starting();
    if (busy.timer) clearTimeout(busy.timer);
    busy.timer = null;
    if (!on) {
      busy.el.hidden = true;
      return;
    }
    busy.timer = setTimeout(() => {
      busy.timer = null;
      this.#placeBusy();
      busy.el.hidden = false;
    }, STARTING_DELAY_MS);
  }
  /**
   * Where the pointer is, kept always (not only while the dots show, so that they appear under it and not
   * where the start was asked for): from the page, in capture so that no window's own handling hides it,
   * and from document frames, whose events never reach the page (`#listenToDocument`). A press while the
   * dots show ends every start awaited: the user has stopped waiting (or the program's window came by a
   * way the Wimp cannot see). A press before they show is taken as part of the gesture that asked.
   */
  #pointerAt(x: number, y: number, down: boolean): void {
    this.#pointer = { x, y };
    const busy = this.#busy;
    if (!busy || busy.el.hidden) return;
    if (!down) return this.#placeBusy();
    this.#starting(false);
    this.#send({ type: "starting-over" });
  }
  #placeBusy(): void {
    // (In the desktop's own pixels: the desktop may be magnified.)
    this.#busy?.el.style.setProperty("translate", `${this.#pointer.x / this.#scale}px ${this.#pointer.y / this.#scale}px`);
  }

  /**
   * The window switcher: Ctrl-` (or Alt-`, the option windows.switch-key) held, the key left of 1 pressed
   * again for each window further down the list (with Shift, back up it), the modifier let go to bring the
   * one chosen to the user (its workspace shown, restored, its tab in front: as the window list's raise).
   * The list is every window of the workspace shown that the window list would have, and forms, most recently
   * given the keyboard first (iconised ones last). Escape, or a click outside it, puts it away.
   * `#recent` is the order windows were given the keyboard in, newest first.
   */
  readonly #recent: number[] = [];
  #switch: { ids: number[]; at: number; el: HTMLElement | null; timer: ReturnType<typeof setTimeout> | null; tapped?: boolean } | null = null;
  #switchAlt = false;
  /** The Ask bar's key, by its modifiers ("none": it has none), and whether it is down. */
  #askKey = ASK_KEY;
  #askUp = false;
  /** What has been typed since that key, for the field that is on its way (null: nothing is waited for). */
  #askHeld: string | null = null;
  #askTimer: ReturnType<typeof setTimeout> | undefined;
  /** Whether the switcher's key went down, so its key-up is the desktop's too. */
  #switchUp = false;

  /** The windows of the workspace shown the switcher lists, most recently given the keyboard first (one never given it after them, newest first). */
  #switchable(): number[] {
    const ids: number[] = [];
    for (const [id, w] of this.#open) {
      // (Not the page's own boxes, popups, or a window not yet shown: a console shown only if its program prints.)
      if (id < 0 || !SWITCHABLE.has(w.el.dataset.kind ?? "") || w.el.classList.contains("popup")) continue;
      if (w.el.hidden && this.#open.get(w.group?.active ?? id)?.iconised !== true) continue;
      // (Only the workspace shown: -1 is a window on every one.)
      const workspace = Number(w.el.dataset.workspace ?? 0);
      if (workspace !== -1 && workspace !== this.#workspace) continue;
      ids.push(id);
    }
    const rank = (id: number) => { const i = this.#recent.indexOf(id); return i < 0 ? Infinity : i; };
    return ids.sort((a, b) => rank(a) - rank(b) || b - a);
  }

  /** A key going down while the switcher is up, or the switcher's own: whether it was the switcher's to have. */
  #switchKeyDown(event: KeyboardEvent): boolean {
    const held = this.#switchAlt ? event.altKey && !event.ctrlKey : event.ctrlKey && !event.altKey;
    const s = this.#switch;
    if (event.code === "Backquote" && held && !event.metaKey) {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.#switchUp = true;
      if (s) {
        s.at = (s.at + (event.shiftKey ? -1 : 1) + s.ids.length) % s.ids.length;
        if (s.el) this.#drawSwitcher();
        return true;
      }
      const ids = this.#switchable();
      if (ids.length === 0) return true;
      if (this.#menu) this.#closeMenu();
      // The window before the one with the keyboard (with Shift, the one used longest ago).
      const at = event.shiftKey ? ids.length - 1 : ids[0] === this.#focused ? Math.min(1, ids.length - 1) : 0;
      const switching = { ids, at, el: null, timer: null as ReturnType<typeof setTimeout> | null };
      this.#switch = switching;
      switching.timer = setTimeout(() => { switching.timer = null; if (this.#switch === switching) this.#drawSwitcher(); }, SWITCHER_SHOW_MS);
      // (Each window's task is the Wimp's to say; asked once for each window.)
      const unnamed = ids.filter((id) => this.#open.get(id)?.task === undefined);
      if (unnamed.length) this.#send({ type: "window-tasks", ids: unnamed });
      return true;
    }
    if (!s) return false;
    // Any other key while the switcher is up is the switcher's: Escape puts it away, the arrows move, Return chooses.
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!held && !["Shift", "Control", "Alt"].includes(event.key)) this.#endSwitch(true);
    else if (event.key === "Escape") this.#endSwitch(false);
    else if (event.key === "Enter") this.#endSwitch(true);
    else if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(event.key)) {
      s.at = (s.at + (event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1) + s.ids.length) % s.ids.length;
      if (s.el) this.#drawSwitcher();
    }
    return true;
  }

  /**
   * The key that calls up the Ask bar (the option windows.ask-key; ADR 0187): the owner of the system's icon hears "ask". True
   * if it was. A window that fills the screen keeps it, as the bar would open behind it. By where the key is, as what Space
   * types with Shift is another character in some layouts; and never what an input method is in the middle of.
   */
  #askKeyDown(event: KeyboardEvent): boolean {
    if (event.code !== "Space" || event.metaKey || event.isComposing || event.getModifierState("AltGraph")) return false;
    if (`${event.ctrlKey ? "ctrl-" : ""}${event.altKey ? "alt-" : ""}${event.shiftKey ? "shift-" : ""}space` !== this.#askKey || this.#root.dataset.full !== undefined) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return true;
    this.#askUp = true;
    if (this.#menu) this.#closeMenu();
    // (Though it be open already: it may be on its way out, and what is typed next would go to the window behind it. Its owner knows, and makes its field anew.)
    this.#send({ type: "hotkey", name: "ask" });
    this.#askHeld = "";
    clearTimeout(this.#askTimer);
    this.#askTimer = setTimeout(() => { this.#askHeld = null; }, ASK_HOLD_MS);
    return true;
  }

  /** Whether a window is the system's own Angus's, by the kernel's account of its owner: any program may make a field with `arrows`, and none but the bar may be given what was typed for it. */
  #isAngus(id: number): boolean {
    const o = this.#owners.get(id)?.owner;
    return o?.system === true && !o.confined && o.task === "Angus";
  }

  /** While the bar is on its way, what is typed is for it, and not for the program that still has the keyboard: a Return least of all, which is let fall. */
  #askHolds(event: KeyboardEvent): boolean {
    if (this.#askHeld === null || ["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock"].includes(event.key)) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    const command = (event.ctrlKey || event.altKey) && !event.getModifierState("AltGraph");
    if (event.key === "Escape") this.#askHeld = null;
    else if (event.key === "Backspace") this.#askHeld = [...this.#askHeld].slice(0, -1).join("");
    else if ([...event.key].length === 1 && !command && !event.metaKey) this.#askHeld += event.key;
    return true;
  }

  /** The Ask bar's key coming up is nobody else's either: not of the window with the keyboard by then. */
  #askKeyUp(event: KeyboardEvent): void {
    if (!this.#askUp || event.code !== "Space") return;
    this.#askUp = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  /** A key coming up: the switcher's modifier let go chooses the window; the switcher's other keys are its own. */
  #switchKeyUp(event: KeyboardEvent): void {
    if (event.code === "Backquote") {
      this.#switchUp = false;
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (!this.#switch) return;
    if (event.key === (this.#switchAlt ? "Alt" : "Control")) {
      // (Let through: a window with raw input heard the modifier go down. Alt's default, the browser's menu bar, is not wanted.)
      event.preventDefault();
      return this.#endSwitch(true);
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  /** Puts the switcher away, bringing the window chosen (`go`) to the user as the window list's raise does. */
  #endSwitch(go: boolean): void {
    const s = this.#switch;
    if (!s) return;
    this.#switch = null;
    if (s.timer) clearTimeout(s.timer);
    s.el?.remove();
    const id = s.ids[s.at];
    if (go && id !== undefined && this.#open.has(id)) this.#act(id, "raise");
  }

  /** The switcher by its tool in a phone's title bars (touch.ts): it stays until a window is tapped, each with a way to close it, or it is tapped away. */
  #tapSwitcher(): void {
    const ids = this.#switchable();
    if (ids.length === 0) return;
    this.#switch = { ids, at: 0, el: null, timer: null, tapped: true };
    this.#drawSwitcher();
    const unnamed = ids.filter((id) => this.#open.get(id)?.task === undefined);
    if (unnamed.length) this.#send({ type: "window-tasks", ids: unnamed });
  }

  /** A tap in that switcher: on a window's close button, or on the window. */
  #switcherTapped(target: HTMLElement): void {
    const s = this.#switch, row = target.closest<HTMLElement>(".switch-row");
    if (!s?.tapped || !row) return;
    s.at = Number(row.dataset.at);
    const id = s.ids[s.at]!;
    if (!target.closest(".switch-close")) return this.#endSwitch(true);
    // (One that asks first is brought to the user with its question; otherwise the list stays, for the next.)
    if (this.#open.get(id)?.ask || s.ids.length === 1) this.#endSwitch(true);
    else { s.ids.splice(s.at, 1); s.at = 0; this.#drawSwitcher(); }
    this.#closeOne(id);
  }

  /** Draws the switcher's list, centred over the desktop, in the theme's menu colours. */
  #drawSwitcher(): void {
    const s = this.#switch;
    if (!s) return;
    if (!s.el) {
      s.el = document.createElement("div");
      s.el.id = "switcher";
      s.el.setAttribute("role", "listbox");
      s.el.setAttribute("aria-label", "Windows");
      // A click on a window in the list chooses it.
      s.el.addEventListener("click", (event) => this.#switcherTapped(event.target as HTMLElement));
      s.el.addEventListener("pointerdown", (event) => {
        // (Opened by a tap, it hears the tap when the finger lifts: a finger may be there to scroll it.)
        if (this.#switch?.tapped) return;
        event.preventDefault();
        event.stopPropagation();
        const row = (event.target as HTMLElement).closest<HTMLElement>(".switch-row");
        const switching = this.#switch;
        if (!row || !switching) return;
        switching.at = Number(row.dataset.at);
        this.#endSwitch(true);
      });
      this.#root.append(s.el);
    }
    const heading = document.createElement("div");
    heading.className = "switch-heading";
    heading.textContent = "Windows";
    const rows = s.ids.map((id, at) => {
      const win = this.#open.get(id);
      const row = document.createElement("div");
      row.className = at === s.at ? "switch-row chosen" : "switch-row";
      row.dataset.window = String(id);
      row.dataset.at = String(at);
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(at === s.at));
      const kind = win?.el.dataset.kind;
      const notes = [win?.task ?? "", this.#open.get(win?.group?.active ?? id)?.iconised ? "iconised" : ""];
      row.append(
        spriteOf(win?.sprite ?? (kind === "terminal" ? "terminal" : kind === "icons" ? "directory" : "application")),
        element("span", "switch-title", {}, win?.el.querySelector(".titlebar .title")?.textContent || "(untitled)"),
        element("span", "switch-task", {}, notes.filter(Boolean).join(", ")),
        // (Whose it is by the kernel's account, as its mark says, whatever the task calls itself: ADR 0135.)
        element("span", "switch-owner", {}, ownerWords(this.#owners.get(id)?.owner ?? null)),
      );
      if (notes[1]) row.classList.add("iconised");
      if (s.tapped) row.append(element("button", "switch-close", { type: "button", "aria-label": "Close" }));
      return row;
    });
    s.el.replaceChildren(heading, ...rows);
    rows[s.at]?.scrollIntoView({ block: "nearest" });
  }

  /** What has been typed into a directory viewer to find a name, and when the last key came. */
  #found: { id: number; text: string; at: number } | null = null;
  /** The viewer whose Ctrl-V waits for the browser's paste event (files from the computer take its place). */
  #pasteFor: number | null = null;
  /**
   * Type to find, in a viewer with the keyboard: each key adds to what was typed, and the first name in
   * the viewer's order that starts with it (in any case) is selected, alone, and brought into view; with
   * none, the selection stays where the shorter text put it. A pause of a second starts afresh (as in
   * Windows' and GTK's file windows: long enough for a word typed at an ordinary pace, short enough that
   * a new search does not run into the last); Backspace takes a character off. The owner hears the
   * selection as after a click on no icon (item-click, index -1). Keys with Ctrl, Alt or Meta are not
   * typing, and a space only continues a search, as it otherwise presses the icon that has the focus.
   */
  #typeToFind(event: KeyboardEvent, win: Win, id: number): boolean {
    if (this.#menu || event.ctrlKey || event.altKey || event.metaKey) return false;
    const now = performance.now();
    let text = this.#found && this.#found.id === id && now - this.#found.at < 1000 ? this.#found.text : "";
    if (event.key === "Backspace") {
      if (!text) return false;
      text = text.slice(0, -1);
    } else if ([...event.key].length === 1 && (event.key !== " " || text)) text += event.key;
    else return false;
    event.preventDefault();
    this.#found = { id, text, at: now };
    if (!text) return true;
    const want = text.toLowerCase();
    const item = [...win.content.querySelectorAll<HTMLElement>(".item")].find((el) => (el.querySelector("span")?.textContent ?? "").toLowerCase().startsWith(want));
    if (!item) return true;
    const index = Number(item.dataset.index);
    win.selected = new Set([index]);
    for (const el of win.content.querySelectorAll<HTMLElement>(".item")) el.classList.toggle("selected", el === item);
    // Into view, as little moved as will do (in the desktop's own pixels: it may be magnified).
    const box = win.content.getBoundingClientRect(), at = item.getBoundingClientRect();
    if (at.top < box.top) win.content.scrollTop -= (box.top - at.top) / this.#scale;
    else if (at.bottom > box.top + win.content.clientHeight * this.#scale) win.content.scrollTop += (at.bottom - box.top) / this.#scale - win.content.clientHeight;
    if (at.left < box.left) win.content.scrollLeft -= (box.left - at.left) / this.#scale;
    else if (at.right > box.left + win.content.clientWidth * this.#scale) win.content.scrollLeft += (at.right - box.left) / this.#scale - win.content.clientWidth;
    this.#send({ type: "item-click", id, index: -1, button: 1, double: false, selection: [index] });
    return true;
  }

  /** The page's own question, for Angus (consent.ts, ADR 0171): loaded when the first is asked. */
  #consent: Promise<Consent> | null = null;
  #asks: Consent | null = null;
  #pointing: Pointing | null = null;
  #consents(command: Extract<ScreenCommand, { type: "consent-ask" | "consent-withdraw" | "consent-point" }>): void {
    const answer = (id: number, yes: boolean, also: boolean, chosen?: boolean[]) => (this.#send as (event: ScreenEvent) => void)({ type: "consent-answer", id, yes, also, chosen });
    this.#consent ??= import("./consent.ts").then((m) => (this.#asks = new m.Consent(answer)));
    const take = () => {
      const had = this.#focused;
      this.#focus(null);
      return () => { if (had !== null && this.#focused === null && this.#open.has(had)) this.#focus(had, false); };
    };
    void this.#consent.then(async (c) => {
      if (command.type === "consent-ask") return c.ask(command, this.#scale, take);
      // (The user is to point at a window: pointing.ts, loaded when that is first asked.)
      if (command.type === "consent-point") {
        const { Pointing } = await import("./pointing.ts");
        this.#pointing ??= new Pointing(c, () => [...this.#open].filter(([id, w]) => id > 0 && w.el.dataset.kind !== "pinboard" && !w.el.classList.contains("popup")
          // (Not one never shown: the console of a program the Filer started that has printed nothing.)
          && !(w.el.hidden && this.#open.get(w.group?.active ?? id)?.iconised !== true))
          .map(([id, w]) => ({ id, el: w.el, content: w.content, terminal: w.terminal, reader: w.doc?.reader ?? null, site: !!w.doc?.site, owner: this.#owners.get(id)?.owner ?? null })),
        (id, window) => (this.#send as (event: ScreenEvent) => void)({ type: "consent-window", id, window }));
        return this.#pointing.ask(command, this.#scale, take);
      }
      this.#pointing?.withdraw(command.id);
      c.withdraw(command.id);
    }).catch(() => { this.#consent = null; if (command.type !== "consent-withdraw") answer(command.id, false, false); });
  }

  /** What a finger needs of the desktop (touch.ts, ADR 0168): null until one has pressed, or is the main pointer. A mouse never loads it. */
  #touch: Touch | null = null;
  /** Whether a finger has pressed, or is this device's main pointer. */
  touched = false;
  #fingers(): void {
    if (this.touched) return;
    this.touched = true;
    const id = (window: HTMLElement) => Number(window.dataset.window);
    void import("./touch.ts").then((m) => {
      this.#touch = new m.Touch({
        root: this.#root, scale: () => this.#scale,
        focused: () => (this.#focused === null ? null : this.#open.get(this.#focused)?.el ?? null),
        terminal: (window) => this.#open.get(id(window))?.terminal ?? null,
        windows: () => [...this.#open.values()].map((w) => w.el),
        resized: (window) => this.#resizers.get(id(window))?.(),
        moved: (window, sized) => { if (sized) this.#resizers.get(id(window))?.(); this.#changed(id(window)); },
        fitForm: (window) => this.#fitForm(window),
        switcher: () => this.#tapSwitcher(),
        closeMenu: () => this.#closeMenu(),
        // (X's windows, and those with raw input that want text: SDL's, WebDog among them, and RISC OS's. Not Paint, or a plot.)
        scrolls: (window) => { const live = this.#live.get(id(window)); return live?.raw === true && (this.#managed.has(id(window)) || live.focusTarget !== live.canvas); },
        drawn: (window) => this.#live.get(id(window)) ?? null,
        personality: (window) => this.#owners.get(id(window))?.owner?.personality ?? "",
        presents: (window) => this.#live.get(id(window))?.presents ?? null,
        askApp: (window) => (this.#send as (event: ScreenEvent) => void)({ type: "window-app", id: id(window) }),
      });
      // (What is in force where the user has not said, for Configure: ask-leaving, #themeValues.)
      this.#themeChanged();
    }).catch((e: unknown) => console.warn("the desktop under a finger:", e));
  }

  /**
   * Larger title bars, menus, tabs, scroll bars and rows (#desktop[data-large], page.css): the option desktop.large-furniture,
   * "on" or "off", or unset as the device has it, which is so where the main pointer is a finger. (A phone has them always.)
   */
  #furniture(): void {
    const said = this.#options.get("desktop.large-furniture"), large = said === "on" || (said !== "off" && matchMedia("(pointer: coarse)").matches);
    if (large === this.#root.hasAttribute("data-large")) return;
    this.#root.toggleAttribute("data-large", large);
    for (const id of this.#open.keys()) this.#holdLeast(id);
    this.#touch?.refit();
  }

  /** The window that fills the screen, if any (set-full-screen, desktop 0.43.0, ADR 0172). */
  readonly #full: FullScreen;
  /** Its canvas's size, density and scaling to fit, as they are to be when it no longer does. */
  #keepCanvas(id: number): () => void {
    const win = this.#open.get(id)!, canvas = win.content.querySelector("canvas")!;
    // (A window never resized is as large as its canvas: it is given that size, for the canvas is to be another.)
    const { width, height } = getComputedStyle(win.content);
    if (win.content.style.width === "" && parseFloat(width) > 0) Object.assign(win.content.style, { width, height });
    const was = { density: win.density, fit: win.fit, smooth: win.el.classList.contains("smooth"), w: canvas.width, h: canvas.height };
    return () => {
      if (this.#open.get(id) !== win) return;
      win.density = was.density;
      win.fit = was.fit;
      win.el.classList.toggle("fit", was.fit !== undefined);
      win.el.classList.toggle("smooth", was.smooth);
      if (was.fit) this.#canvasSize(id, canvas, was.fit.w, was.fit.h);
      else canvas.style.margin = canvas.style.width = canvas.style.height = "";
    };
  }

  constructor(root: HTMLElement, send: (event: DisplayEvent) => void) {
    this.#send = send;
    this.#root = root;
    this.#full = new FullScreen({
      root, focused: () => this.#focused, window: (id) => this.#open.get(id)?.el, owner: (id) => this.#owners.get(id)?.owner ?? null,
      resized: (id) => { const seen = (this.#open.get(id)?.content.clientWidth ?? 0) > 0; if (seen) this.#resizers.get(id)?.(); return seen; }, ended: (id) => this.#send({ type: "full-screen-ended", id }), keep: (id) => this.#keepCanvas(id), touched: () => this.touched,
    });
    this.#notices = new Notices(root);
    // The browser's own menu never shows on the desktop: the menu button gives the desktop's menu where
    // there is one (handlers on the elements run first), and nothing anywhere else (title bars, scroll
    // bars, fields, the backdrop).
    root.addEventListener("contextmenu", (e) => e.preventDefault());
    // A file dragged in from the host computer and dropped anywhere on the page must not make the
    // browser open it in the tab (which ends the session): it is brought in instead
    // (#dropFromHost).
    for (const kind of ["dragover", "drop"]) window.addEventListener(kind, (e) => {
      const data = (e as DragEvent).dataTransfer;
      if (!data?.types.includes("Files")) return;
      e.preventDefault();
      if (kind === "dragover") data.dropEffect = "copy";
      else this.#dropFromHost(e as DragEvent);
    });
    // Files pasted into a directory viewer are brought in and dropped on it, as if dragged there.
    window.addEventListener("paste", (e) => {
      const viewer = this.#focused === null ? undefined : this.#open.get(this.#focused);
      if (document.body.dataset.view !== "desktop" || viewer?.el.dataset.kind !== "icons" || !e.clipboardData?.files.length) return;
      e.preventDefault();
      const id = this.#focused!;
      // (The browser's files win: the Filer's own Ctrl-V, waiting for this, is not sent.)
      this.#pasteFor = null;
      void this.#host.grab(e.clipboardData).then((entries) => {
        const paths = this.#host.bring(entries);
        if (paths.length) this.#send({ type: "item-drop", id, index: -1, data: paths.join("\n"), from: 0 });
      });
    });
    // (Where the pointer is, for the busy dots: see #pointerAt.)
    window.addEventListener("pointermove", (e) => this.#pointerAt(e.clientX, e.clientY, false), { capture: true, passive: true });
    window.addEventListener("pointerdown", (e) => {
      this.#pointerAt(e.clientX, e.clientY, true);
      this.#askHeld = null;
      if (e.pointerType === "touch" && !this.touched) this.#fingers();
    }, { capture: true, passive: true });
    const coarse = matchMedia("(pointer: coarse)");
    if (coarse.matches) this.#fingers();
    coarse.addEventListener("change", () => { if (coarse.matches) this.#fingers(); this.#furniture(); });
    this.#furniture();
    root.dataset.style = "classic";
    root.dataset.windowShadows = "off";
    try { for (const [name, value] of JSON.parse(localStorage.getItem(OPTIONS_KEY) ?? "[]") as [string, string][]) this.#options.set(name, value); } catch { /* none kept */ }
    // (A browser told that it has seen the Welcome window, as the tests' configuration tells theirs, has: !Welcome.)
    if (!this.#options.has("welcome.seen") && localStorage.getItem("ossys-welcome") === "seen") this.#options.set("welcome.seen", "on");
    try { for (const name of JSON.parse(localStorage.getItem(UNSAVED_KEY) ?? "[]") as string[]) if (this.#options.has(name)) this.#unsaved.add(name); } catch { /* none kept */ }
    // Keys the desktop keeps for itself: Ctrl-F2 closes the window with the keyboard, and
    // Shift-Ctrl-F12 shuts down. Escape puts a menu away. Ctrl-` (or Alt-`) is the window switcher.
    window.addEventListener("keydown", (event) => {
      if (this.#asks?.keysIn(event) || this.#pointing?.keysIn(event)) return;
      // (Nor while the page's card covers the desktop: the chooser of suspended sessions, sessions.ts, has the keys.)
      if (document.body.dataset.view !== "desktop" || document.body.dataset.covered !== undefined) return;
      // The window switcher (Ctrl-`, or Alt-`): before anything else, and kept from every window, raw input's too.
      if ((this.#switch || event.code === "Backquote") && this.#switchKeyDown(event)) return;
      if (event.key === "Escape" && this.#menu) return this.#closeMenu();
      if (event.ctrlKey && event.shiftKey && event.key === "F12") {
        event.preventDefault();
        event.stopImmediatePropagation();
        return this.#send({ type: "hotkey", name: "shutdown" });
      }
      // A window that takes the desktop's keys (set-capture-keys, ADR 0125) has the rest of them while it has the keyboard.
      if (keysTaken()) return;
      if (event.code === "Space" && this.#askKeyDown(event)) return;
      if (this.#askHolds(event)) return;
      const focused = this.#focused === null ? undefined : this.#open.get(this.#focused);
      // Ctrl-S is the owner's to save with, and never the browser's "save page": a text window's or a viewer's owner hears it
      // (a text window's typing has been sent already); a terminal's and raw input's own keys stay theirs.
      if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "s" && focused?.el.dataset.kind !== "terminal" && !this.#live.get(this.#focused ?? -1)?.raw) {
        event.preventDefault();
        if (focused?.el.dataset.kind === "text" || focused?.el.dataset.kind === "icons") this.#send({ type: "key", id: this.#focused!, key: "Ctrl+s" });
        return;
      }
      // Alt-T is New tab where windows share frames: a terminal's, a text window's or a directory viewer's owner hears it
      // (Terminal, Edit, the Filer), and a terminal's program does not have it as Esc t. So is Ctrl-T, which a page has
      // only in full screen (Chromium then gives a page every shortcut of its own but leaving full screen and quitting,
      // and acts on one only if the page lets it pass; Firefox never gives a page Ctrl-T): its owner hears Alt-T, so no
      // program need know the difference, and a terminal's program does not have it as ^T while tabs are on.
      if (this.#tabs && event.altKey !== event.ctrlKey && !event.shiftKey && !event.metaKey && event.code === "KeyT" && !this.#live.get(this.#focused ?? -1)?.raw
        && ["terminal", "text", "icons"].includes(focused?.el.dataset.kind ?? "")) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return this.#send({ type: "key", id: this.#focused!, key: "Alt+t" });
      }
      // (Escape in a viewer's or a document window's toolbar field is the owner's too: the file chooser cancels with it,
      // ADR 0139, and Angus stops. Not one that ends what an input method is composing.)
      if ((focused?.el.dataset.kind === "icons" || focused?.el.dataset.kind === "document") && event.key === "Escape" && !event.isComposing && (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) && event.target.closest(".toolbar") && !this.#menu) {
        event.preventDefault();
        return this.#send({ type: "key", id: this.#focused!, key: "Escape" });
      }
      // (And the arrows up and down in a field with the option `arrows`, which choose from what the window lists: the Ask bar.)
      if (focused?.el.dataset.kind === "document" && (event.key === "ArrowDown" || event.key === "ArrowUp") && !event.isComposing && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
        && event.target instanceof HTMLInputElement && event.target.dataset.arrows !== undefined && !this.#menu) {
        event.preventDefault();
        return this.#send({ type: "key", id: this.#focused!, key: event.key });
      }
      if (focused?.el.dataset.kind === "icons" && !(event.target instanceof HTMLInputElement)) {
        // In a directory viewer: Ctrl-A selects everything, Escape nothing, and F4 (open a terminal here) and F5 (refresh) are the owner's.
        if (this.#typeToFind(event, focused, this.#focused!)) return;
        // Return opens the one selected item, as a double-click on it would (Shift-Return as Shift-double-click).
        if (event.key === "Enter" && !this.#menu && !event.ctrlKey && !event.altKey && !event.metaKey && focused.selected?.size === 1) {
          event.preventDefault();
          this.#found = null;
          const index = [...focused.selected][0]!;
          this.#send({ type: "item-click", id: this.#focused!, index, button: 1, double: true, shift: event.shiftKey });
          return;
        }
        if ((event.ctrlKey && event.key.toLowerCase() === "a") || event.key === "Escape") {
          event.preventDefault();
          this.#found = null;
          const all = event.key !== "Escape";
          focused.selected = new Set(all ? focused.data.map((_, i) => i) : []);
          for (const item of focused.content.querySelectorAll(".item")) item.classList.toggle("selected", all);
          // The owner hears the selection, as after a click on no icon, and Escape itself (the Filer drops a cut with it).
          this.#send({ type: "item-click", id: this.#focused!, index: -1, button: 1, double: false, selection: [...focused.selected] });
          if (!all) this.#send({ type: "key", id: this.#focused!, key: "Escape" });
          return;
        }
        if (event.key === "F5" || event.key === "F4") { event.preventDefault(); return this.#send({ type: "key", id: this.#focused!, key: event.key }); }
        // Delete is the owner's too, where something is selected: the Filer asks, then deletes.
        if (event.key === "Delete" && !event.repeat && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && !this.#menu && focused.selected?.size) {
          event.preventDefault();
          return this.#send({ type: "key", id: this.#focused!, key: "Delete" });
        }
        // Ctrl-C, Ctrl-X and Ctrl-V are the owner's (the Filer's copy, cut and paste of files). Ctrl-V is let through
        // to the browser first: a paste that carries files from the computer is those files (the paste listener),
        // otherwise the owner hears the key once the browser has had its paste (within the same task, so a timer of
        // no delay comes after it).
        if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && !this.#menu && ["c", "x", "v"].includes(event.key.toLowerCase())) {
          const id = this.#focused!, key = `Ctrl+${event.key.toLowerCase()}`;
          if (key !== "Ctrl+v") { event.preventDefault(); return this.#send({ type: "key", id, key }); }
          this.#pasteFor = id;
          setTimeout(() => { if (this.#pasteFor === id) { this.#pasteFor = null; this.#send({ type: "key", id, key }); } }, 0);
          return;
        }
      }
      // Ctrl-Alt-Left and Ctrl-Alt-Right show the workspace before or after (round and round).
      if (event.ctrlKey && event.altKey && !event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight") && this.#workspaces > 1) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return this.#showWorkspace((this.#workspace + (event.key === "ArrowLeft" ? -1 : 1) + this.#workspaces) % this.#workspaces);
      }
      // In a frame of tabs, Ctrl-PageUp and Ctrl-PageDown bring the tab before or after to the front; so do Shift-Ctrl-Tab
      // and Ctrl-Tab, which a page has only in full screen (as Ctrl-T above).
      const group = focused?.group;
      const step = event.key === "Tab" ? (event.shiftKey ? -1 : 1) : event.shiftKey ? 0 : event.key === "PageUp" ? -1 : event.key === "PageDown" ? 1 : 0;
      if (group && event.ctrlKey && !event.altKey && !event.metaKey && step) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const i = group.members.indexOf(group.active) + step;
        return this.#focus(group.members[(i + group.members.length) % group.members.length]!);
      }
      if (event.ctrlKey && !event.shiftKey && event.key === "F2" && this.#focused !== null) {
        event.preventDefault();
        // (Of a frame of tabs, only the tab in front.)
        if (group) return this.#closeOne(this.#focused);
        this.#open.get(this.#focused)?.el.querySelector<HTMLElement>(".titlebar .close")?.click();
      }
    }, true);
    window.addEventListener("keyup", (event) => { this.#askKeyUp(event); if (this.#switch || this.#switchUp) this.#switchKeyUp(event); }, true);
    // (The page losing the keyboard to another program of the computer: the modifier's release would never be seen.)
    window.addEventListener("blur", () => this.#endSwitch(false));
    // A press anywhere outside a menu puts it away (and outside the window switcher, that).
    root.addEventListener("pointerdown", (event) => {
      if (this.#menu && !this.#menu.contains(event.target as Node)) this.#closeMenu();
      if (this.#switch && !this.#switch.el?.contains(event.target as Node)) this.#endSwitch(false);
    }, true);
    this.#windows = root.querySelector<HTMLElement>("#windows")!;
    this.#icons = root.querySelector<HTMLElement>("#iconbar-left")!;
    this.#appIcons = root.querySelector<HTMLElement>("#iconbar-right")!;
    this.#systemIcons = root.querySelector<HTMLElement>("#iconbar-system")!;
    this.#barEvents(root.querySelector<HTMLElement>("#iconbar")!);
    this.#barStatus = new BarStatus(root, root.querySelector<HTMLElement>("#iconbar")!, () => this.#scale);
    // An icon whose picture is much wider than tall (a program's own clock) keeps its shape at the bar's icon height.
    root.querySelector<HTMLElement>("#iconbar")!.addEventListener("load", (e) => {
      const img = e.target;
      if (img instanceof HTMLImageElement && img.classList.contains("sprite")) img.classList.toggle("wide", img.naturalWidth > img.naturalHeight * 1.5);
    }, true);
    for (const [name, value] of this.#options) this.#applyOption(name, value);
    // Remember where the user types, so that text can be typed there for them (!Chars).
    root.addEventListener("focusin", (event) => {
      const target = event.target as HTMLElement;
      if (target.classList.contains("raw-paste")) return;   // (a canvas's, for the moment a paste takes)
      if (target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement && target.type === "text")) this.#typing = target;
    });
    // Interactive help: say what is under the pointer, when it changes, while someone is listening.
    let helpDue = false;
    const at = { x: 0, y: 0 };
    root.addEventListener("pointermove", (event) => {
      // Where the pointer has got to by the time we look, not where it was when it set off.
      at.x = event.clientX;
      at.y = event.clientY;
      if (!this.#helping || helpDue) return;
      helpDue = true;
      setTimeout(() => {
        helpDue = false;
        const text = this.#helpFor(document.elementFromPoint(at.x, at.y));
        if (text === this.#helpSaid || !this.#helping) return;
        this.#helpSaid = text;
        // (Also kept where a screen reader, or a test, can find it.)
        root.dataset.helpSaid = text;
        this.#send({ type: "help", text });
      }, 120);
    });
    // Cut and copy fill the clipboard every program shares; paste takes from it when the
    // browser would not let a program's own copy into its clipboard.
    const copied = (event: Event) => {
      const t = event.target;
      const text = t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement ? t.value.slice(t.selectionStart ?? 0, t.selectionEnd ?? 0) : getSelection()?.toString() ?? "";
      if (!text) return;
      this.#clip = text;
      this.#clipOurs = false;
      this.#send({ type: "clipboard", text });
    };
    root.addEventListener("copy", copied);
    root.addEventListener("cut", copied);
    root.addEventListener("paste", (event) => {
      if (!this.#clipOurs || !(event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement)) return;
      event.preventDefault();
      document.execCommand("insertText", false, this.#clip);
    });
    // A real press of a button or a key: what lets a program open a browser tab without asking first.
    for (const type of ["pointerdown", "keydown"]) root.addEventListener(type, (event) => { if (event.isTrusted) this.#gestureAt = performance.now(); }, true);
    // (Where the user last pressed: a menu over a system window asking a secret is shown only for a press elsewhere, ADR 0135.)
    root.addEventListener("pointerdown", (event) => { if (event.isTrusted) { this.#pressAt = performance.now(); this.#pressIn = (event.target as Element | null)?.closest?.(".window") ?? null; } }, true);
    // Ask before leaving (the option desktop.ask-leaving). A page cannot put a box of its own before a tab that is
    // closing: the browser's own question is all there can be, and only if the user stays does the page hear of it
    // (the timer set here runs then), when whoever owns the system's icon offers Suspend. The keys that reload, if no
    // window took them, and Back (an entry of the page's own put under the history once the user has pressed
    // something: browsers pass over one put there before) are asked about with no question of the browser's.
    // (Unset, it is on once a finger has pressed: a phone's Back and its gestures leave a page too easily.)
    const guarded = () => (this.#options.get("desktop.ask-leaving") || (this.touched ? "on" : "off")) === "on" && !this.#leaveNow && document.body.dataset.view === "desktop";
    const leaving = (how: string) => { this.#leaving = `${how} ${Date.now()}`; this.#send({ type: "hotkey", name: `leaving ${this.#leaving}` }); };
    window.addEventListener("beforeunload", (event) => { if (guarded()) { event.preventDefault(); setTimeout(() => leaving("close"), 300); } });
    window.addEventListener("keydown", (event) => {
      if (!guarded() || event.defaultPrevented || event.altKey) return;
      if (event.key === "F5" || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "r")) { event.preventDefault(); leaving("reload"); }
    });
    let trapped = false;
    // (A finger's press counts with the browser as the user's only when it lifts.)
    for (const type of ["pointerdown", "pointerup", "keydown"]) window.addEventListener(type, (event) => {
      if (trapped || !event.isTrusted || (type === "pointerdown" && (event as PointerEvent).pointerType === "touch") || !guarded()) return;
      trapped = true;
      try { history.pushState({ ossys: "stay" }, ""); } catch { trapped = false; }
    }, true);
    window.addEventListener("popstate", () => {
      if (!trapped) return;
      if (!guarded()) { trapped = false; return; }
      try { history.pushState({ ossys: "stay" }, ""); } catch { trapped = false; }
      leaving("back");
    });
    // A click on the bare desktop takes the typing away from every window.
    this.#windows.addEventListener("pointerdown", (event) => { if (event.target === this.#windows) this.#focus(null); });
    // Applets are told the room windows have (a pager draws it to scale).
    window.addEventListener("resize", () => this.#themeChanged());
    // The browser's own reduced-motion preference: the Wimp hears it with the theme's values (system.reduced-motion follows it while desktop.reduced-motion is unset).
    matchMedia(REDUCE_MOTION).addEventListener("change", () => this.#themeChanged());
    // The screen's density, which changes without a resize when the browser's window goes to another monitor.
    const density = () => matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener("change", () => { this.#themeChanged(); density(); }, { once: true });
    density();
  }

  /** Carries out what the Wimp module asks for. (Showing and hiding is the page's business.) */
  handle(command: ScreenCommand): void {
    this.#handleCommand(command);
    this.#record(command as DisplayCommand);
    // (A resumed session's windows are put where their predecessors were.)
    if (command.type === "window-open" && command.kind === "terminal" && command.was !== undefined) this.#wasOpen(command.id, command.was);
    else if (command.type === "window-open" && this.#resuming.length > 0) this.#resumedOpen(command.id, command.kind, command.kind === "terminal" && command.lazy === true);
  }

  /**
   * What each window and icon was last told, of each kind: with what its elements hold, a frozen
   * program's windows are made again from it at a resume. What adds to what is there (text typed in, drawing) is not
   * kept: the elements' state at the suspend stands for it.
   */
  readonly #records = new Map<number, Map<string, DisplayCommand>>();
  #recorded = 0;
  #record(command: DisplayCommand): void {
    const id = (command as { id?: unknown }).id;
    if (typeof id !== "number" || UNRECORDED.has(command.type)) return;
    // (What a canvas is made while it fills the screen is undone when it no longer does, and it does not at a resume.)
    if (this.#full.holds(id) && CANVAS_SHAPE.has(command.type)) return;
    if (command.type === "window-close" || command.type === "icon-remove") { this.#records.delete(id); return; }
    let r = this.#records.get(id);
    if (!r) this.#records.set(id, (r = new Map()));
    // (A form's controls changed in place are kept in order after its whole set, which replaces them.)
    if (command.type === "window-controls") for (const k of [...r.keys()]) if (k.startsWith("form-update")) r.delete(k);
    const key = command.type === "form-update" ? `form-update ${++this.#recorded}` : command.type;
    r.delete(key);
    // (A secret field's text, should its owner have set one, is not kept with the rest.)
    const controls = (command as { controls?: { kind?: string; options?: string[]; value?: string }[] }).controls;
    if (Array.isArray(controls) && controls.some((c) => c.kind === "field" && c.options?.[0] === "secret" && c.value)) {
      command = { ...command, controls: controls.map((c) => (c.kind === "field" && c.options?.[0] === "secret" ? { ...c, value: "" } : c)) } as DisplayCommand;
    }
    r.set(key, command);
  }

  /** What a frozen program's window or icon is, for its snapshot: what it was told, and what its elements hold. */
  #pageOf(id: number): unknown {
    // (As JSON carries it to the Wimp: a pointer's picture as a list of numbers, not as a typed array, which JSON makes an object.)
    const commands = [...(this.#records.get(id)?.values() ?? [])].map((c) => (c.type === "window-pointer-image" ? { ...c, rgba: [...c.rgba] } : c));
    const win = this.#open.get(id);
    if (!win) return { commands };
    const area = win.content.querySelector("textarea");
    // (Never what a password field holds: a snapshot is kept in /home.)
    const fields = [...win.content.querySelectorAll<HTMLInputElement>("input, select, textarea")].map((f) => ({ value: f.type === "password" ? "" : f.value, checked: f.checked === true }));
    const canvas = win.content.querySelector("canvas");
    return {
      commands, fields, scroll: [win.content.scrollTop, win.content.scrollLeft],
      ...(area ? { text: area.value, selection: [area.selectionStart, area.selectionEnd], textScroll: [area.scrollTop, area.scrollLeft], focused: document.activeElement === area } : {}),
      ...(canvas && canvas.width > 0 ? { pixels: canvas.toDataURL(), ...(fineOf(canvas) !== 1 ? { fine: fineOf(canvas) } : {}) } : {}),
    };
  }

  /** A frozen program's window or icon made again at a resume, and its window put where it was. */
  #thawed(id: number, page: unknown, window: boolean): void {
    const p = page as { commands: DisplayCommand[]; fields?: { value: string; checked: boolean }[]; scroll?: [number, number]; text?: string; selection?: [number, number]; textScroll?: [number, number]; focused?: boolean; pixels?: string; fine?: number } | null;
    for (let c of p?.commands ?? []) {
      // (A pointer's picture comes as numbers; one kept by an earlier build, as the object JSON made of its bytes, is read as that.)
      if (c.type === "window-pointer-image") { const rgba = c.rgba as unknown; c = { ...c, rgba: Uint8Array.from(Array.isArray(rgba) ? rgba as number[] : Object.values(rgba ?? {}) as number[]) }; }
      // (One that will not do is passed over: the window is still put where it was, with what it held.)
      // (A window that filled the screen comes back as the window it was, and its program is told.)
      if ((c as ScreenCommand).type === "window-full-screen") { if ((c as { on?: boolean }).on) this.#full.none(id); continue; }
      try { this.#handleCommand(c); this.#record(c); } catch (e) { console.warn(`resume: window ${id}: ${c.type} not made again (${String(e)})`); }
    }
    const win = window ? this.#open.get(id) : undefined;
    if (!win || !p) return;
    const fields = [...win.content.querySelectorAll<HTMLInputElement>("input, select, textarea")];
    if (p.fields?.length === fields.length) fields.forEach((f, i) => { f.value = p.fields![i]!.value; if (f.type === "checkbox" || f.type === "radio") f.checked = p.fields![i]!.checked; });
    const area = win.content.querySelector("textarea");
    if (area && p.text !== undefined) {
      area.value = p.text;
      win.layer?.update();
      win.bars?.();
      if (p.selection) area.setSelectionRange(p.selection[0], p.selection[1]);
      if (p.focused) area.focus({ preventScroll: true });
    }
    const canvas = win.content.querySelector("canvas");
    if (canvas && p.pixels) {
      const img = new Image();
      // (At its size on the desktop, however fine it was kept and is now.)
      img.onload = () => canvas.getContext("2d")?.drawImage(img, 0, 0, img.width / (p.fine ?? 1), img.height / (p.fine ?? 1));
      img.src = p.pixels;
    }
    requestAnimationFrame(() => {
      if (p.scroll) [win.content.scrollTop, win.content.scrollLeft] = p.scroll;
      if (area && p.textScroll) [area.scrollTop, area.scrollLeft] = p.textScroll;
    });
    const l = this.#resuming.find((r) => !r.used && r.id === id && r.exact);
    if (l) { l.used = true; this.#placeResumed(id, { ...l, text: "" }); }
    else this.#thawedWas.set(id, id);
  }

  /** A Terminal window made again exactly: put where the window it was had been, now if the layout has come, else when it does. */
  #wasOpen(id: number, was: number): void {
    const l = this.#resuming.find((r) => !r.used && r.id === was && r.exact);
    if (l) { l.used = true; this.#placeResumed(id, { ...l, text: "" }); }
    else this.#thawedWas.set(id, was);
  }

  /** Terminal windows made again exactly, each with the number of the window it was, until placed. */
  readonly #thawedWas = new Map<number, number>();

  /** A session is being suspended: the name, what is to start again, and how the windows were laid out. */
  onSuspend: ((name: string, resume: string[], layout: LaidOut[], exact: Exact) => void) | null = null;
  /** Whether sessions with exact parts are kept (the Filer says at each start): the page holds a waiting update back while they are. */
  onExactSessions: ((some: boolean) => void) | null = null;
  /** How keeping it goes ("uploading", "failed <why>"), or (`name`) that it is kept and the session is ending, and (`lost`) which programs were not kept as they were. */
  onSuspendState: ((word: string, name?: string, lost?: string[]) => void) | null = null;
  /** The sessions kept, which the Filer offers at a start, and how a resume chosen goes: for the page's chooser. */
  onSessionsKept: ((value: string) => void) | null = null;

  /** The Wimp's words of a suspended session (SESSION_WORDS). */
  #session(name: string, value: string): void {
    if (name === "system.suspend") {
      const asked = JSON.parse(value) as { name: string; resume: string[]; windows: { id: number; task: string; kind: string; shell: boolean }[]; exact?: { pid: number; window: number }[]; programs?: number[]; top?: number; system?: string };
      const exact = asked.exact ?? [];
      // (The windows and icons of desktop programs frozen exactly: what the page has of each, for the Wimp, which seals it with them.)
      const records = Object.fromEntries((asked.programs ?? []).map((id) => [String(id), this.#pageOf(id)]));
      // (The screens of the windows whose shells were frozen exactly: for the Wimp, which seals them with the processes.)
      void Promise.all(exact.map(async (e) => [String(e.window), await this.#open.get(e.window)?.terminal?.screen() ?? ""] as const)).then((screens) => {
        const kept = new Set([...exact.map((e) => e.window), ...(asked.programs ?? [])]);
        const layout = this.#laidOut(asked.windows).map((l) => (kept.has(l.id!) ? { ...l, exact: true, text: "" } : l));
        this.onSuspend?.(asked.name, asked.resume, layout, { trees: exact, top: asked.top ?? 0, system: asked.system ?? "", screens: Object.fromEntries(screens), records });
      });
    } else if (name === "system.exact-sessions") this.onExactSessions?.(value === "some");
    else if (name === "system.suspend-state") this.onSuspendState?.(value);
    // (Its name, then a line for each program not kept as it was.)
    else if (name === "system.suspended") { const [kept = "", ...lost] = value.split("\n"); this.onSuspendState?.("", kept, lost); }
    else if (name === "system.sessions-kept") this.onSessionsKept?.(value);
    // (A resumed session's layout, which the Filer read from its snapshot: windows are placed as they come.)
    else this.resumeLayout(JSON.parse(value) as LaidOut[]);
  }

  /** How the windows named were laid out, as a suspended session keeps it (their order is the Wimp's: the order they were made). */
  #laidOut(list: { id: number; task: string; kind: string; shell: boolean }[]): LaidOut[] {
    // (The one of them that had the keyboard last: Suspend...'s own form has had it since.)
    this.#full.pause();
    const listed = new Set(list.map((w) => w.id)), keyboard = this.#recent.find((id) => listed.has(id));
    return list.flatMap(({ id, task, kind, shell }) => {
      const win = this.#open.get(id);
      if (!win) return [];
      const lead = win.group?.active ?? id;
      const el = this.#open.get(lead)?.el ?? win.el;
      // (Its size as `#placeResumed` sets it, the content's own, without its padding and border: measured with them, a
      // window put back grew by them at each resume, and a Terminal's rows changed every other one.)
      const style = getComputedStyle(win.content);
      const width = parseFloat(style.width) || parseFloat(win.content.style.width) || 0, height = parseFloat(style.height) || parseFloat(win.content.style.height) || 0;
      return [{
        id, task, kind, shell, title: win.el.querySelector(".titlebar .title")?.textContent ?? "", x: Math.round(parseFloat(el.style.left) || 0), y: Math.round(parseFloat(el.style.top) || 0),
        width, height, z: Number(el.style.zIndex) || 0, workspace: Number(el.dataset.workspace ?? 0), iconised: this.#open.get(lead)?.iconised === true, group: win.group?.id ?? 0,
        ...(win.group ? { tab: win.group.members.indexOf(id), front: win.group.active === id } : {}),
        ...(win.terminal ? { text: win.terminal.text(), cwd: win.terminal.cwd } : {}),
        ...(keyboard === id ? { focused: true } : {}),
      }];
    });
  }

  /** A resumed session's layout, its windows not yet matched; and the windows waiting for their task to be named, to be matched. */
  #resuming: (LaidOut & { used?: boolean })[] = [];
  readonly #awaitingTask = new Map<number, string>();
  #restacked: [id: number, z: number][] = [];
  /** The window put back that had the keyboard at the suspend, which keeps it while the others come back. */
  #refocus: number | null = null;

  /** Puts the windows of a resumed session where their predecessors were, matched by task and kind in the order they come (for a minute at most). */
  resumeLayout(layout: LaidOut[]): void {
    this.#resuming = layout.map((l) => ({ ...l }));
    // (Terminal windows made again exactly come before the layout does: each goes where the window it was had been.)
    for (const [id, was] of this.#thawedWas) {
      const l = this.#resuming.find((r) => !r.used && r.id === was && r.exact);
      if (l) { l.used = true; this.#placeResumed(id, { ...l, text: "" }); }
    }
    this.#thawedWas.clear();
    setTimeout(() => { this.#resuming = []; this.#awaitingTask.clear(); this.#regrouping.clear(); this.#refocus = null; }, 60_000);
  }

  /** A resumed session's tab groups, by the group's number in the session suspended: the windows put back so far, with their places on the strip. */
  readonly #regrouping = new Map<number, { id: number; tab: number; front: boolean }[]>();

  /** A window put back where it was a tab: it joins the window of its old group put back before it, in its place on the strip; the one in front is put in front. */
  #regroup(id: number, l: LaidOut): void {
    const mates = (this.#regrouping.get(l.group) ?? []).filter((m) => this.#open.has(m.id));
    const tab = l.tab ?? mates.length;
    const lead = mates[0];
    if (lead) this.#join(id, lead.id, mates.filter((m) => m.tab < tab).length);
    mates.push({ id, tab, front: l.front === true });
    mates.sort((a, b) => a.tab - b.tab);
    this.#regrouping.set(l.group, mates);
    const group = this.#open.get(id)?.group, front = mates.find((m) => m.front);
    if (group && front && group.members.includes(front.id)) this.#show(group, front.id);
  }

  #resumedOpen(id: number, kind: string, lazy: boolean): void {
    if (kind === "terminal") {
      // (A Terminal's window is matched at once, before its shell writes: its old text goes above the new prompt. A console, made lazily, is not.)
      const l = lazy ? undefined : this.#resuming.find((r) => !r.used && r.kind === "terminal" && r.shell && !r.exact);
      if (l) { l.used = true; this.#placeResumed(id, l); }
      return;
    }
    this.#awaitingTask.set(id, kind);
    this.#send({ type: "window-tasks", ids: [id] });
  }

  #resumedTask(id: number, task: string): void {
    const kind = this.#awaitingTask.get(id);
    if (kind === undefined) return;
    this.#awaitingTask.delete(id);
    const l = this.#resuming.find((r) => !r.used && r.kind === kind && r.task === task && !r.exact);
    if (l) { l.used = true; this.#placeResumed(id, l); }
  }

  #placeResumed(id: number, l: LaidOut): void {
    const win = this.#open.get(id);
    if (!win) return;
    win.el.style.left = `${l.x}px`;
    win.el.style.top = `${l.y}px`;
    if (l.width > 0 && l.height > 0 && win.el.dataset.kind !== "form") {
      win.content.style.width = `${l.width}px`;
      win.content.style.height = `${l.height}px`;
      this.#holdLeast(id, false);
      this.#resizers.get(id)?.();
    }
    // (Stacked among the windows put back as they were, all of them above what was there.)
    this.#restacked.push([id, l.z]);
    this.#restacked = this.#restacked.filter(([w]) => this.#open.has(w)).sort((a, b) => a[1] - b[1]);
    for (const [w] of this.#restacked) this.#open.get(w)!.el.style.zIndex = String(++this.#top);
    if (l.workspace > 0 && l.workspace !== Number(win.el.dataset.workspace ?? 0)) this.#moveToWorkspace(id, l.workspace);
    if (l.text) win.terminal?.write(new TextEncoder().encode(`${l.text.replace(/\n/g, "\r\n")}\r\n`));
    this.#touch?.placed(win.el);
    // (Windows that were tabs of one frame share one again, as they were.)
    if (l.group > 0) this.#regroup(id, l);
    if (l.iconised) this.#iconise(id);
    // (The keyboard goes back to the window that had it, and stays there as the others come.)
    if (l.focused && !l.iconised) this.#refocus = id;
    const back = this.#refocus === null ? undefined : this.#open.get(this.#refocus);
    if (back && (this.#focused !== this.#refocus || !back.el.contains(document.activeElement))) {
      this.#focus(this.#refocus, false);
      // (In a text window, its text: where the caret was.)
      if (!back.terminal) back.content.querySelector("textarea")?.focus({ preventScroll: true });
    }
    this.#changed(id);
  }

  #handleCommand(command: ScreenCommand): void {
    // (The Wimp module is listening once it has sent anything: it hears the theme's values for applets.)
    if (!this.#listening) {
      this.#listening = true;
      this.#themeChanged();
    }
    // (Meant for the screen, which the window no longer fills: its owner is yet to hear.)
    if (CANVAS_SHAPE.has(command.type) && this.#full.over((command as { id: number }).id)) return;
    switch (command.type) {
      case "window-open":
        if (command.kind === "terminal") return this.#openTerminal(command.id, command.title, command.cols, command.rows, command.lazy === true, command.screen);
        if (command.kind === "box") return this.#openBox(command.id, command.title, command.message, command.field, command.buttons);
        if (command.kind === "save") return this.#openSave(command.id, command.title, command.name, command.sprite);
        if (command.kind === "form") {
          const el = this.#frame(command.id, command.title, "form", () => {});
          this.#open.set(command.id, { el, content: el.querySelector<HTMLElement>(".content")!, terminal: null, data: [] });
          // (A form of placed controls may have no close icon.)
          if (command.layout && !command.layout.closable) el.querySelector<HTMLElement>(".titlebar .close")!.hidden = true;
          this.#setControls(command.id, command.controls, command.layout);
          if (command.beside !== undefined || command.x !== undefined) {
            // Placed (desktop 0.21.0): beside one of its owner's windows, or at a place; all of it on the desktop, and its owner told where it went.
            this.#managed.set(command.id, "");
            if (command.beside !== undefined) this.#placeBeside(el, command.beside);
            else this.#placeContents(command.id, command.x!, command.y ?? 0);
            this.#keepInRoom(el);
            requestAnimationFrame(() => this.#reportMove(command.id));
          } else {
            // All of a form is kept on the screen, its buttons above all: moved up if it would run off the bottom.
            this.#fitForm(el);
            const room = this.#windows.clientHeight;
            if (el.offsetTop + el.offsetHeight > room) el.style.top = `${Math.max(0, room - el.offsetHeight)}px`;
          }
          this.#focus(command.id);
          // A form with somewhere to type takes the keyboard, with the caret in its first field.
          el.querySelector<HTMLInputElement>('.form-body input[type="text"], .form-body input[type="password"]')?.focus();
          return;
        }
        if (command.kind === "canvas") return this.#openCanvas(command.id, command.title, command.width, command.height, command);
        if (command.kind === "table") {
          const id = command.id;
          const el = this.#frame(id, command.title, "table", () => {});
          const content = el.querySelector<HTMLElement>(".content")!;
          this.#open.set(id, { el, content, terminal: null, data: [] });
          this.#bars(el, content);
          // The menu button on a row asks the owner for that row's menu.
          content.addEventListener("contextmenu", (event) => {
            event.preventDefault();
            this.#menuAt = this.#at(event);
            const index = Number((event.target as HTMLElement).closest<HTMLElement>(".row")?.dataset.index ?? -1);
            this.#send({ type: "item-click", id, index, button: 2, double: false });
          });
          return this.#focus(command.id);
        }
        if (command.kind === "document") return this.#openDocument(command.id, command.title);
        return command.kind === "text" ? this.#openText(command.id, command.title) : this.#openIcons(command.id, command.title);
      case "window-toolbar": return this.#setToolbar(command.id, command.controls);
      case "window-bottom-bar": return this.#setToolbar(command.id, command.controls, true);
      case "window-status": return this.#setStatus(command.id, command.text);
      case "document-set": return void this.#setDocument(command.id, command.html, command.base, command.at);
      case "document-editor": return void this.#editDocument(command.id, command.at, command.text, command.language);
      case "document-frame": return this.#frameSite(command.id, command.url);
      case "document-find": {
        const doc = this.#open.get(command.id)?.doc;
        const view = doc && !doc.site ? doc.reader.contentWindow as (Window & { find?: (text: string, matchCase: boolean, backwards: boolean, wrap: boolean) => boolean }) | null : null;
        let found = false;
        try { found = view?.find?.(command.text, command.matchCase, command.backwards, true) ?? false; } catch { /* nothing to search */ }
        return this.#send({ type: "document-found", request: command.request, found });
      }
      case "terminal-text": return (this.#send as (event: ScreenEvent) => void)({ type: "terminal-text", request: command.request, text: (this.#open.get(command.id)?.terminal?.text() ?? "").slice(-command.most).toWellFormed() });
      case "consent-ask": case "consent-withdraw": case "consent-point": return this.#consents(command);
      case "open-url": return this.#openUrl(command.url, command.gesture);
      case "host-choose": return this.#host.choose(command.owner, command.what, command.gesture);
      case "download": return this.#host.download(command.token, command.gesture);
      case "window-rows": return this.#setRows(command.id, command.rows);
      case "window-controls": return this.#setControls(command.id, command.controls, command.layout);
      case "form-update": return this.#updateControls(command.id, command.controls);
      case "form-edit": {
        const win = this.#open.get(command.id);
        if (!win || win.el.dataset.kind !== "form") return;
        win.edit ??= new FormEdit(win.el, (why, controls, text) => this.#send({ type: "controls-edited", id: command.id, why, controls, ...(text === undefined ? {} : { text }) }), () => this.#scale,
          (key) => this.#send({ type: "key", id: command.id, key }));
        return win.edit.set(command.on, command.grid);
      }
      case "option":
        // (Not an option to keep: whether the bar may be edited in place, while a program says so.)
        if (command.name === BAR_EDITING) {
          this.#barEditing = command.value === "on";
          this.#root.classList.toggle("bar-editing", this.#barEditing);
          return;
        }
        // (Nor this: whether a start the user waits for is under way.)
        if (command.name === STARTING) return this.#starting(command.value === "on");
        // (Nor these: questions for the page, answered as "system" events.)
        if (command.name === "system.graphics" || command.name === "system.power" || command.name === "system.device" || command.name === "system.update") return this.onSystem?.(command.name, command.value);
        // (Nor this: Leave chosen where leaving was asked about. The page's own word of that asking, back again.)
        if (command.name === "system.leave") {
          if (command.value !== this.#leaving || !command.value) return;
          this.#leaveNow = true;
          if (command.value.startsWith("back")) history.go(-2); else location.reload();
          return;
        }
        // (Nor this: the list of this session's notifications asked for, from the OSSys menu.)
        if (command.name === "system.notifications") return this.#notices.list();
        if (SESSION_WORDS.includes(command.name)) { try { this.#session(command.name, command.value); } catch { /* not what was expected */ } return; }
        // (Nor this: the Filer has written these names to the Choices files as they are stored now.)
        if (command.name === SAVED_OPTION) {
          for (const name of command.value.split("\n")) this.#unsaved.delete(name);
          try { localStorage.setItem(UNSAVED_KEY, JSON.stringify([...this.#unsaved])); } catch { /* kept for this session only */ }
          return;
        }
        // (Marked unsaved first: a tab that ends between the two writes then has the name marked, never the value unmarked.)
        // (Not one set to what it was, as the Wimp module has it too.)
        if (this.#options.get(command.name) !== command.value && isStoredOption(command.name) && !this.#unsaved.has(command.name)) {
          this.#unsaved.add(command.name);
          try { localStorage.setItem(UNSAVED_KEY, JSON.stringify([...this.#unsaved])); } catch { /* kept for this session only */ }
        }
        this.#options.set(command.name, command.value);
        try { localStorage.setItem(OPTIONS_KEY, JSON.stringify([...this.#options])); } catch { /* kept for this session only */ }
        this.onOptionsStored?.([...this.#options]);
        this.#applyOption(command.name, command.value);
        // The look follows the options that choose it; and new programs the time zone chosen (the Wimp module sets TZ from what it is told here).
        if (/^(desktop\.(theme|style|iconset)|pinboard\.(backdrop|picture|picture-mode))$/.test(command.name)) void this.#look();
        if (command.name === "time.zone") this.#send({ type: "time-zone", rule: this.timeZone() });
        return;
      case "surface-attach": {
        // (A canvas a surface is shown in is one of its pixels to each of the desktop's from then on, as its owner draws them.)
        const win = this.#open.get(command.id), canvas = win?.content.querySelector("canvas");
        if (win && command.buffer) { win.surfaced = true; if (canvas && fineOf(canvas) !== 1) unfine(canvas); }
        return this.#live.get(command.id)?.attach(command.buffer ?? null, command.owner, command.token);
      }
      case "window-input": {
        const live = this.#live.get(command.id);
        live?.setInput(command.raw, command.text);
        if (live && this.#touch) this.#touch.input(this.#open.get(command.id)!.el);
        return;
      }
      case "window-app": {
        const win = this.#open.get(command.id);
        if (win) this.#touch?.named(win.el, command.app);
        return;
      }
      case "window-pointer": return this.#live.get(command.id)?.setPointer(command.shape);
      case "window-pointer-image": return this.#live.get(command.id)?.setPointerImage(command.width, command.height, command.rgba, command.hotX, command.hotY);
      case "pointer-lock": return this.#live.get(command.id)?.lock(command.on);
      case "pointer-grab": return this.#live.get(command.id)?.grab(command.on);
      case "window-position": {
        // (Any window of the owner's since desktop 0.21.0; the Wimp module keeps boxes and the pinboard out.)
        this.#placeContents(command.id, command.x, command.y);
        if (this.#managed.has(command.id)) this.#reportMove(command.id);
        return this.#changed(command.id);
      }
      case "window-raise": {
        // (A pane goes up with its window.)
        const pane = this.#paneParent(command.id);
        if (pane !== undefined) return this.#handleCommand({ type: "window-raise", id: pane });
        const win = this.#open.get(command.id);
        if (!win) return;
        win.el.style.zIndex = String(win.el.classList.contains("popup") ? ++this.#popupTop : ++this.#top);
        this.#raiseTransients(command.id);
        return this.#changed(command.id);
      }
      case "window-draw": {
        const canvas = this.#open.get(command.id)?.content.querySelector("canvas");
        if (canvas) paint(canvas.getContext("2d")!, command.commands);
        return;
      }
      case "sprites": return this.#addSprites(command.sprites, command.system ? "system" : "applied");
      case "profile": return this.#useProfile(command.profile, command.values);
      case "supply": {
        // Files a program hands over, a piece at a time (a call carries at most a mebibyte): taken when the last has come.
        const set = this.#supplying.get(command.what) ?? { files: new Map<string, Uint8Array[]>(), bytes: 0 };
        this.#supplying.set(command.what, set);
        if ((set.bytes += command.bytes.length) <= MAX_SUPPLY) set.files.set(command.path, [...(set.files.get(command.path) ?? []), command.bytes]);
        if (command.more) return;
        this.#supplying.delete(command.what);
        const files = new Map<string, Uint8Array>();
        for (const [path, parts] of set.files) {
          const whole = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
          let at = 0;
          for (const part of parts) { whole.set(part, at); at += part.length; }
          files.set(path, whole);
        }
        if (command.what === "theme") this.#userTheme = files;
        else if (command.what === "iconset") this.#userIconset = iconsetOf(files) ?? this.#userIconset;
        else if (command.what === "backdrop") {
          const was = this.#userPicture;
          this.#userPicture = [...files].map(([path, bytes]) => ({ path, bytes }))[0] ?? null;
          // (The Filer hands the picture over at each start: kept again only when it differs from what was.)
          const same = was && this.#userPicture && was.path === this.#userPicture.path && was.bytes.length === this.#userPicture.bytes.length && was.bytes.every((b, i) => b === this.#userPicture!.bytes[i]);
          if (!same) void keepPicture(this.#userPicture);
        }
        else return;
        void this.#look();
        return;
      }
      case "window-select": {
        const win = this.#open.get(command.id);
        if (!win) return;
        if (win.terminal) return win.terminal.selectAll(command.all);
        win.selected = new Set(command.all ? win.data.map((_, i) => i) : []);
        for (const item of win.content.querySelectorAll<HTMLElement>(".item")) item.classList.toggle("selected", command.all);
        return;
      }
      case "window-layout": {
        const win = this.#open.get(command.id);
        if (win) win.content.dataset.layout = command.layout;
        return;
      }
      case "pinboard": return this.#openPinboard(command.id);
      case "window-thawed": return this.#thawed(command.id, command.page, true);
      case "icon-thawed": return this.#thawed(command.id, command.page, false);
      case "power": return;
      case "window-text": {
        const area = this.#open.get(command.id)?.content.querySelector("textarea");
        if (area) area.value = command.text;
        this.#open.get(command.id)?.layer?.update();
        this.#open.get(command.id)?.bars?.();
        return;
      }
      case "window-items": return this.#setItems(command.id, command.items);
      case "menu-show": return this.#showMenu(command.title, command.entries);
      case "window-mark": return;
      case "window-title": {
        const win = this.#open.get(command.id);
        const title = win?.el.querySelector(".title");
        if (title) title.textContent = command.title;
        if (win?.group) this.#drawStrip(win.group);
        // (A task list knows titles from the Wimp module; an iconised window's pinboard icon shows it.)
        const pinned = this.#windows.querySelector(`.iconised[data-iconised="${command.id}"] span`);
        if (pinned) pinned.textContent = command.title;
        return;
      }
      case "window-close": this.#ahead.closed(command.id); return this.#remove(command.id);
      case "window-size": {
        const win = this.#open.get(command.id);
        if (!win) return;
        if (win.fit) return this.#fitSize(command.id, win, command.width, command.height);
        // (While it is the screen's size, and to be the size it was, its owner's say changes nothing.)
        if (this.#full.asked(command.id)) return;
        win.content.style.width = `${command.width / (win.density ?? 1)}px`;
        win.content.style.height = `${command.height / (win.density ?? 1)}px`;
        // (Held to the least width its furniture needs: the owner then hears the size it got.)
        this.#holdLeast(command.id, false);
        this.#resizers.get(command.id)?.();
        this.#changed(command.id);
        return;
      }
      case "rasterise": {
        // A picture file as pixels: drawn by the browser on a canvas nobody sees, and read back.
        const { request, width, height } = command;
        const url = URL.createObjectURL(new Blob([command.picture.bytes as BlobPart], { type: command.picture.type }));
        const img = new Image();
        const answer = (w: number, h: number, pixels: Uint8Array | null) => { URL.revokeObjectURL(url); this.#send({ type: "rasterised", request, width: w, height: h, pixels }); };
        img.onerror = () => answer(0, 0, null);
        img.onload = () => {
          // (An SVG with no size of its own is given a sprite's.)
          const w = Math.min(1024, width || img.naturalWidth || 34), h = Math.min(1024, height || img.naturalHeight || 34);
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          if (!ctx) return answer(0, 0, null);
          ctx.drawImage(img, 0, 0, w, h);
          answer(w, h, new Uint8Array(ctx.getImageData(0, 0, w, h).data.buffer));
        };
        img.src = url;
        return;
      }
      case "window-extent": {
        // A canvas's work area (desktop 0.25.0): made only when first asked for, so other canvases have nothing of it.
        const win = this.#open.get(command.id);
        if (!win || win.el.dataset.kind !== "canvas" || win.el.classList.contains("popup") || win.density || (this.#live.get(command.id)?.raw && !command.surface)) return;
        let area = this.#extents.get(command.id);
        if (!area && !command.width) return;
        if (!area) this.#extents.set(command.id, area = new WorkArea(command.id, win.el, win.content, (event) => this.#send(event)));
        area.set(command.width, command.height, command.surface === true);
        this.#resizers.get(command.id)?.();
        return;
      }
      case "window-fixed": {
        const win = this.#open.get(command.id);
        win?.el.classList.toggle("fixed", command.fixed);
        // (A window that keeps its size cannot share a frame: it becomes a window of its own.)
        if (command.fixed && win?.group) this.#leave(command.id);
        if (command.fixed && win) this.#touch?.fixed(win.el);
        return;
      }
      case "window-group": return this.#join(command.id, command.with);
      case "clipboard":
        this.#clip = command.text;
        this.#clipOurs = true;
        // The browser's clipboard too, where it lets us (it may want a key or a click first).
        void navigator.clipboard?.writeText(command.text).then(() => { this.#clipOurs = false; }, () => {});
        return;
      case "window-ask": {
        const win = this.#open.get(command.id);
        if (win) win.ask = command.ask;
        return;
      }
      case "window-menu-close": {
        const win = this.#open.get(command.id);
        if (win) win.menuClose = command.tell;
        return;
      }
      case "icon-add": {
        const el = this.#icon(command.name, command.sprite, (button, ctrl) => this.#send({ type: "icon-click", id: command.id, button, ...(ctrl ? { ctrl } : {}) }));
        el.dataset.icon = String(command.id);
        if (command.kept) el.dataset.kept = "1";
        // What is always there on the left, running tasks on the right, the system at the far right.
        (command.side === "left" ? this.#icons : command.side === "right" ? this.#appIcons : this.#systemIcons).append(el);
        return this.#placeOnBar(el, command.side, command);
      }
      case "applet-add":
        this.#addApplet(command.id, command.name, command.width, command.side);
        return this.#placeOnBar(this.#applets.get(command.id)!.el, command.side, command);
      case "applet-width": {
        const applet = this.#applets.get(command.id);
        if (applet) this.#appletWidth(applet, command.width);
        return;
      }
      case "applet-wheel": {
        const applet = this.#applets.get(command.id);
        if (applet) applet.wheel = command.on;
        return;
      }
      case "window-scroll": return this.#extents.get(command.id)?.scrollTo(command.x, command.y);
      case "canvas-drag": return this.#dragCanvas(command.id, command.width, command.height, command.rgba, command.name);
      case "window-wheel":
        if (command.on) this.#wheels.add(command.id); else this.#wheels.delete(command.id);
        return;
      case "applet-draw": {
        const applet = this.#applets.get(command.id);
        if (!applet) return;
        applet.picture = command.commands;
        this.#paintApplet(applet);
        return;
      }
      case "window-act": return this.#act(command.id, command.act);
      case "window-place": return this.#place(command.id, command);
      case "window-room":
        return (this.#send as (event: ScreenEvent) => void)({ type: "window-room", ask: command.ask, width: this.#windows.clientWidth, height: this.#windows.clientHeight, phone: this.#touch?.small === true, seen: document.visibilityState === "visible" });
      // (Desktop 0.29.0, for RISC OS's windows: a press that leaves a canvas where it is in the stack; a pane; a menu at a place.)
      case "window-click-raise": return void this.#open.get(command.id)?.el.classList.toggle("stays", !command.raise);
      case "window-density": {
        // (Shown at the size it has now; the canvas then holds so many more pixels, and its owner hears its size in them.)
        const win = this.#open.get(command.id);
        if (!win || win.el.dataset.kind !== "canvas" || this.#extents.get(command.id)?.on || (win.density ?? 1) === command.density) return;
        win.density = command.density === 1 ? undefined : command.density;
        return this.#resizers.get(command.id)?.();
      }
      // (Desktop 0.38.0, ADR 0125: a canvas that takes the desktop's keys while it has the keyboard.)
      case "window-keys": return this.#live.get(command.id)?.captureKeys(command.capture);
      case "window-full-screen": {
        const el = this.#open.get(command.id)?.el;
        if (el?.dataset.kind === "canvas" && !el.classList.contains("popup")) this.#full.set(command.id, command.on);
        return;
      }
      case "window-owner": return this.#setOwner(command.id, { task: command.task, personality: command.personality, confined: command.confined, system: command.system, secret: command.secret }, command.who);
      case "menu-from": this.#menuFrom = command.who; return;
      case "window-fit": {
        // (The canvas keeps the size it has, or the owner's next set-size gives: shown scaled to the window's, its shape kept.)
        const win = this.#open.get(command.id), canvas = win?.content.querySelector("canvas");
        if (!win || !canvas || win.el.dataset.kind !== "canvas" || win.el.classList.contains("popup") || !!win.fit === command.fit) return;
        if (command.fit) {
          if (this.#extents.get(command.id)?.on || win.density) return;
          win.el.classList.add("fit");
          win.fit = { w: canvas.width, h: canvas.height };
          // (A press in a black bar is not the program's, but gives it the keyboard.)
          if (!win.content.dataset.fitFocus) {
            win.content.dataset.fitFocus = "1";
            win.content.addEventListener("pointerdown", (event) => { if (win.fit && event.target === win.content) canvas.focus(); });
          }
          if (fineOf(canvas) !== 1) unfine(canvas);
          return this.#fitSize(command.id, win, canvas.width, canvas.height);
        }
        win.el.classList.remove("fit", "smooth");
        win.fit = undefined;
        canvas.style.margin = canvas.style.width = canvas.style.height = "";
        return this.#resizers.get(command.id)?.();
      }
      case "window-fit-shape": {
        // (Desktop 0.40.0, ADR 0154: the picture's shape apart from its pixels', and the window's size the user's from then on.)
        const win = this.#open.get(command.id);
        if (!win?.fit) return;
        win.fit.shape = command.width > 0 && command.height > 0 ? { w: command.width, h: command.height } : undefined;
        win.el.classList.toggle("smooth", command.smooth);
        return this.#resizers.get(command.id)?.();
      }
      case "window-pane": return this.#setPane(command.id, command.parent);
      case "window-furniture": {
        // (Each tool the owner leaves out is hidden, as a RISC OS window's flags leave it out: desktop 0.35.0.)
        const win = this.#open.get(command.id);
        if (!win || win.el.dataset.kind !== "canvas" || win.el.classList.contains("popup")) return;
        // (Its contents stay where they are: a title bar taken away does not move them up.)
        const f = command.furniture, at = win.el.hidden ? undefined : this.#contentsAt(win);
        for (const [name, on] of [["title", f.title], ["back", f.back], ["close", f.close], ["toggle", f.toggle], ["vbar", f.vertical], ["hbar", f.horizontal], ["resize", f.resize]] as const) win.el.classList.toggle(`without-${name}`, !on);
        this.#placeMarks(command.id);
        win.bars?.();
        if (at) this.#placeContents(command.id, at.x, at.y);
        return;
      }
      case "menu-show-at": {
        const room = this.#windows.getBoundingClientRect();
        this.#menuAt = { x: room.left / this.#scale + command.x, y: room.top / this.#scale + command.y };
        return this.#showMenu(command.title, command.entries);
      }
      case "window-workspace": return this.#moveToWorkspace(command.id, command.workspace);
      case "workspace-show": return this.#showWorkspace(command.workspace);
      case "window-tasks":
        for (const { id, task, sprite } of command.tasks) {
          const win = this.#open.get(id);
          if (win) { win.task = task; win.sprite = sprite; }
          if (this.#awaitingTask.size > 0) this.#resumedTask(id, task);
        }
        if (this.#switch?.el) this.#drawSwitcher();
        return;
      case "iconise-to": {
        this.#iconiseMode = command.where;
        // No task list to show them: windows iconised to it get pinboard icons, so that none is lost.
        if (command.where === "pinboard") for (const [id, win] of this.#open) if (win.iconised && !this.#windows.querySelector(`.iconised[data-iconised="${id}"]`)) this.#pin(id);
        return;
      }
      case "icon-name": {
        const label = this.#root.querySelector(`#iconbar [data-icon="${command.id}"] span`);
        if (label) label.textContent = command.name;
        return;
      }
      case "icon-status": {
        const el = this.#root.querySelector<HTMLElement>(`#iconbar [data-icon="${command.id}"]`);
        if (el) this.#barStatus.said(el, command.text);
        return;
      }
      case "text-select": {
        const area = this.#areaOf(command.id);
        if (!area) return;
        area.focus();
        area.setSelectionRange(command.start, command.end);
        // (Said at once, not left to the browser: so that where the caret goes next is always news.)
        area.dispatchEvent(new Event("select"));
        // (A document's editor is as tall as its text: there is nothing of its own to scroll.)
        if (this.#open.get(command.id)?.doc) return;
        // Bring it into view: scroll to the line the selection starts on.
        const line = area.value.slice(0, command.start).split("\n").length - 1;
        const height = parseFloat(getComputedStyle(area).lineHeight) || 20;
        if (line * height < area.scrollTop || line * height > area.scrollTop + area.clientHeight - height) area.scrollTop = Math.max(0, line * height - area.clientHeight / 2);
        return;
      }
      case "text-wrap": {
        const area = this.#open.get(command.id)?.content.querySelector("textarea");
        if (area) area.style.whiteSpace = command.wrap ? "pre-wrap" : "pre";
        this.#open.get(command.id)?.layer?.restyle();
        return;
      }
      case "text-view": {
        const layer = this.#open.get(command.id)?.layer;
        layer?.setLanguage(command.language);
        layer?.setNumbers(command.numbers);
        return;
      }
      case "help-watch":
        this.#helping = command.on;
        this.#helpSaid = "";
        return;
      case "window-help": {
        const win = this.#open.get(command.id);
        if (!win) return;
        const was = win.el.dataset.help ?? "";
        win.el.dataset.help = command.text;
        // (The Filer says a viewer's folder after its toolbar and before its items: it is given its size before it is filled.)
        if (!win.sized) this.#keptSize(command.id, win);
        else if (was.startsWith("/") && was !== command.text && this.#options.get("filer.resize") === "on") this.#keptSize(command.id, win, true);
        return;
      }
      case "notify": return this.#notices.show(command);
      case "type-text": {
        const target = this.#typing;
        if (!target?.isConnected) return;
        // A terminal's keyboard is a hidden text area: what is typed goes to the terminal itself.
        const into = Number(target.closest<HTMLElement>(".window")?.dataset.window ?? -1), terminal = this.#open.get(into)?.terminal;
        if (terminal) return terminal.type(command.text, "other");
        // (Never into the system's directory windows, the file chooser among them (ADR 0139): no program types a path there.)
        if (this.#owners.get(into)?.owner?.system && this.#open.get(into)?.el.dataset.kind === "icons") return;
        target.focus();
        document.execCommand("insertText", false, command.text);
        return;
      }
      case "text-insert":
      case "text-undo": {
        // Done as the browser's own editing commands, so that each is one step of its undo history.
        // (In the document the text area is in: a document window's editor is in its frame's.)
        const area = this.#areaOf(command.id);
        if (!area) return;
        const within = area.ownerDocument;
        area.focus();
        if (command.type === "text-undo") within.execCommand(command.redo ? "redo" : "undo");
        else if (command.text === "") { if (area.selectionStart !== area.selectionEnd) within.execCommand("delete"); }
        else within.execCommand("insertText", false, command.text);
        return;
      }
      case "text-style": {
        const doc = this.#open.get(command.id)?.doc;
        if (doc) {
          Object.assign(doc, { size: command.size, font: command.font, invert: command.invert });
          return void doc.ready.then((d) => this.#styleDocument(d, doc));
        }
        const area = this.#open.get(command.id)?.content.querySelector("textarea");
        if (!area) return;
        area.style.fontFamily = command.font;
        area.style.fontSize = `${command.size}px`;
        area.classList.toggle("inverted", command.invert);
        this.#open.get(command.id)?.layer?.restyle();
        return;
      }
      case "icon-remove":
        this.#barStatus.gone(this.#root.querySelector(`#iconbar [data-icon="${command.id}"]`));
        this.#root.querySelector(`#iconbar [data-icon="${command.id}"]`)?.remove();
        this.#arrangeBar();
        this.#applets.delete(command.id);
        return;
      case "terminal-style": {
        const win = this.#open.get(command.id);
        if (!win?.terminal) return;
        // A terminal in use keeps its window's size, and has more or fewer characters; a new one keeps its characters.
        if (command.keep && !win.el.hidden && !win.content.style.width && win.terminal.fontSize !== command.style.fontSize) {
          const now = getComputedStyle(win.content);
          Object.assign(win.content.style, { width: now.width, height: now.height });
        }
        win.terminal.setStyle(command.style);
        win.content.style.background = command.style.background;
        if (win.content.style.width) win.terminal.fit();
        return;
      }
      case "terminal-paste": return this.#open.get(command.id)?.terminal?.paste(command.text);
      case "terminal-clear": return this.#open.get(command.id)?.terminal?.clear();
      case "terminal-output": {
        const win = this.#open.get(command.id);
        // A console comes into sight with the first thing written to it.
        if (win?.el.hidden && !win.iconised) {
          win.el.hidden = false;
          // (Where the user is now.)
          this.#placeOn(win.el, this.#workspace);
          this.#focus(command.id);
          this.#changed(command.id);
        }
        win?.terminal?.write(command.bytes);
        return;
      }
      case "show":
        return;
    }
  }

  /**
   * New sprites, each replacing the one of its name, and every icon redrawn. `as` says what they are: the
   * system's set (beneath everything, whenever it comes), the theme's and the chosen set put up again (their
   * earlier application taken out of the order; `merge` false only for the start's first reading, which keeps the
   * start's order: anything applied before it had come stays over it), or anything else, applied now.
   */
  #addSprites(sprites: (Picture & { name: string })[], as: "system" | "look" | "applied", merge = true): void {
    performance.mark(`ossys:page sprites(${sprites.length})`);
    let into = abovePool;
    if (as === "system") { into = systemPool; into.clear(); }
    else if (as === "look") {
      if (merge) { for (const [name, url] of abovePool) beneathLook.set(name, url); abovePool.clear(); }
      into = lookPool;
      into.clear();
    }
    const companions = new Set(sprites.filter((sp) => sp.name.endsWith(COMPANION)).map((sp) => sp.name));
    const replaced: string[] = [];
    for (const sp of sprites) {
      const url = URL.createObjectURL(new Blob([sp.bytes as BlobPart], { type: sp.type }));
      const old = into.get(sp.name);
      if (old) replaced.push(old);
      into.set(sp.name, url);
      // (A companion is a PNG: its width is in its header. One set puts up a sprite and its companion together; a sprite put up
      // without one hides the companion of a set beneath.)
      if (sp.name.endsWith(COMPANION)) { if (sp.bytes.length > 24) companionWidth.set(url, new DataView(sp.bytes.buffer, sp.bytes.byteOffset).getUint32(16)); }
      else if (!companions.has(sp.name + COMPANION) && pooled(sp.name + COMPANION)) into.set(sp.name + COMPANION, "");
    }
    for (const img of this.#root.querySelectorAll<HTMLImageElement>("img.sprite")) {
      setSprite(img, img.dataset.spriteName ?? "");
      img.classList.toggle("thumb", isThumb(img.dataset.spriteName ?? ""));
    }
    // Window tools are sprites too ("tool_close" and so on): the style sheet draws them from these.
    for (const tool of ["close", "back", "iconise", "toggle", "resize"]) {
      const url = pooled(`tool_${tool}`);
      if (url) this.#root.style.setProperty(`--tool-${tool}`, `url("${url}")`);
    }
    this.#root.classList.toggle("tools", pooled("tool_close") !== undefined);
    // A picture replaced and held by no pool is let go (a program that redraws its icon, a clock, puts one up a second).
    if (replaced.length) {
      const held = new Set([systemPool, beneathLook, lookPool, abovePool].flatMap((m) => [...m.values()]));
      for (const url of replaced) if (url.startsWith("blob:") && !held.has(url)) { URL.revokeObjectURL(url); companionWidth.delete(url); }
    }
    performance.mark("ossys:page sprites done");
  }

  /** The TZ rule programs are to have: the zone chosen in Configure (time.zone), or the browser's. */
  timeZone(): string {
    return posixZone(this.#options.get("time.zone") ?? "", { name: Intl.DateTimeFormat().resolvedOptions().timeZone, minutesEast: -new Date().getTimezoneOffset() });
  }

  /**
   * Begins reading the image (its manifest, as the kernel is started) and puts up the look the
   * stored options ask for. Done when the first screen can be shown with the right look.
   */
  startLook(): Promise<void> {
    this.#shown = new Promise((done) => { this.lookShown = done; setTimeout(done, 5000); });
    this.#image = (async () => {
      try {
        // What is fetched is kept for the next visit, and never in the way of this one. The browser's file storage
        // is one queue for the whole origin (in Firefox a read waits behind every write begun before it), and the
        // kernel's filing system reads through it whatever a program opens. So nothing is written until the desktop
        // has been up for KEEP_AFTER_MS (boot services and the style's applets start in that time), and then one
        // file at a time, each when the page is idle: a read never has more than one of these before it.
        const kept = await openBlobCache();
        const waiting: [string, Uint8Array][] = [];
        let keeping = false;
        const pause = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); });
        const idle = () => new Promise<void>((done) => { if (typeof requestIdleCallback === "function") requestIdleCallback(() => done(), { timeout: 1000 }); else setTimeout(done, 50); });
        const keep = async () => {
          if (keeping) return;
          keeping = true;
          await this.#shown;
          await pause(KEEP_AFTER_MS);
          for (let next = waiting.shift(); next; next = waiting.shift()) {
            await idle();
            await kept.put(...next).catch(() => {});
          }
          keeping = false;
        };
        const cache = { get: kept.get, put: async (name: string, data: Uint8Array) => { waiting.push([name, data]); void keep(); }, ...(kept.names && kept.remove ? { names: kept.names, remove: kept.remove } : {}) };
        const image = new ImageStore({ base: new URL("/img/", location.href).href, cache, fetch: (...a) => fetch(...a), log: (m) => console.log(`[look] ${m}`), keepManifest: false, ...(BUILT_IMAGE ? { image: BUILT_IMAGE } : {}) });
        await image.load();
        // Once per changed manifest, late, a step at a time when idle: what earlier releases left in the cache goes.
        void this.#shown.then(() => pause(SWEEP_AFTER_MS)).then(() => image.sweep(async () => { while (keeping) await pause(200); await idle(); })).catch(() => {});
        return image;
      } catch (e) {
        console.warn("the desktop's look: the image could not be read", e);
        return null;
      }
    })();
    return this.#look(true);
  }

  /**
   * Puts into effect the theme and the backdrop the options ask for. The theme is
   * the one desktop.theme names, else the style's own: from the image, or, for a directory of the
   * user's, what a program handed over (or, at the start, what was kept of it); one that cannot
   * be had is the style's, then Classic. Its sprites, and the chosen icon set's, are applied, its style
   * sheet is cleaned and applied, and its backdrop is shown if the user has chosen none. A theme
   * already up is left alone unless it was handed over anew since it was read.
   */
  async #look(starting = false): Promise<void> {
    const turn = ++this.#lookTurn;
    const option = (name: string) => this.#options.get(name) ?? "";
    const preset = STYLES[styleOf(option("desktop.style"))]!["desktop.theme"]!;
    const named = option("desktop.theme") || preset;
    const own = named.startsWith("/");
    const image = await this.#image;
    let theme: Theme | null = null;
    // (The page starts with Classic's look: at the start, Classic needs nothing read.)
    const wanted = named !== this.#themeNamed && !(named === CLASSIC_THEME.name && !this.#themeSheet) || (own && this.#userTheme !== null && this.#userTheme !== this.#themeFiles);
    // The icon set chosen, read together with the theme: "" is the theme's own.
    const setNamed = option("desktop.iconset");
    const setWanted = setNamed !== this.#iconsetNamed || (iconsetDir(setNamed) !== null && this.#userIconset !== null && this.#userIconset !== this.#iconsetFiles);
    const setReading = setWanted ? this.#readIconset(setNamed, image, starting) : null;
    // The user's files the theme was read from, if it is the user's.
    let from: Map<string, Uint8Array> | null = null;
    for (const name of wanted ? [named, ...(own ? [preset] : []), CLASSIC_THEME.name] : []) {
      const dir = themeDir(name);
      const fallback = name.split("/").filter(Boolean).pop() ?? name;
      const under: Files | null = dir && image ? { read: (path) => image.read(`${dir}/${path}`), list: (sub) => image.list(`${dir}/${sub}`) } : null;
      // (Classic's icon set is the system's, which the Wimp pools at boot first of all: not read again.)
      theme = under ? await readTheme(under, fallback, dir !== BASE_THEME_DIR) : null;
      if (!theme && name.startsWith("/")) {
        // The user's own: handed over in this session, or kept from the last.
        const tried = this.#userTheme ?? (starting ? this.#keptTheme = await keptTheme() : null);
        theme = tried ? await readTheme(filesIn(tried), fallback) : null;
        if (theme) from = tried;
      }
      if (theme) break;
      console.warn(`theme '${name}' not found`);
    }
    const facts = theme ?? this.#theme;
    // The backdrop: a texture by name (the theme's, if none is chosen), a picture file, or the colour alone.
    const chosen = option("pinboard.backdrop") || facts.backdrop;
    const file = chosen === "Picture file";
    const texture = file || !image ? undefined : backdropNames(await image.list(BACKDROPS_DIR)).get(chosen);
    const path = file ? option("pinboard.picture") : texture ? `/${BACKDROPS_DIR}/${texture}` : "";
    const type = pictureType(path);
    // (A picture of the user's: as handed over in this session, else, at the start, as kept from the last.)
    if (file && starting && !this.#userPicture && path) this.#userPicture = await keptPicture(path);
    const bytes = !path || !type ? null : file && this.#userPicture?.path === path ? this.#userPicture.bytes : await image?.read(path.replace(/^\/+/, "")) ?? null;
    // (What is kept follows the choice: another backdrop chosen drops it.)
    // (Not on a picture's path changing: a new picture is handed over before the option names it.)
    if (!starting && !file && localStorage.getItem(KEPT_PICTURE_KEY)) void keepPicture(null);
    const mode = file ? ({ Tiled: "tiled", Centred: "centred" } as const)[option("pinboard.picture-mode")] ?? "scaled" : "tiled";
    const set = await setReading;
    // (Options may have changed while files were read: the latest reading is the one that shows.)
    if (turn !== this.#lookTurn) return;
    // What is kept for the next visit follows the reading that shows, never one that was overtaken: the
    // user's own theme as last read (kept again only when it is a new one); any other choice drops it.
    if (wanted && own) this.#themeFiles = this.#userTheme;
    if (!own) { this.#keptTheme = null; void keepTheme(null); }
    else if (from && from !== this.#keptTheme) void keepTheme(this.#keptTheme = from);
    if (set) {
      this.#iconsetNamed = setNamed;
      this.#iconsetSprites = set.sprites;
      this.#iconsetFiles = set.from;
      if (!set.from) { this.#keptIconset = null; void keepIconset(null); }
      else if (set.from !== this.#keptIconset) void keepIconset(this.#keptIconset = set.from);
    }
    if (theme) this.#themeSprites = theme.sprites;
    // The theme's own icon set, then the one chosen over it, applied now over whatever is there: at the start
    // before applications' !Boot files apply theirs (the first screen is up before the Filer starts), later over them.
    if (theme || set) this.#addSprites([...this.#themeSprites, ...this.#iconsetSprites], "look", !starting);
    if (theme) {
      this.#theme = theme;
      this.#themeNamed = named;
      performance.mark("ossys:page theme");
      this.#applyTheme(theme);
      performance.mark("ossys:page theme done");
    }
    // (At the start there is nothing to take down.)
    if (!bytes && starting) return;
    // A picture behind everything: a texture repeated, or a picture stretched over the screen or set in the middle.
    const url = bytes ? URL.createObjectURL(new Blob([bytes as BlobPart], { type })) : "";
    // (A new picture is decoded before it takes the old one's place, so the backdrop does not flash empty between
    // them: a picture handed over again and again, as `filer backdrop` does for one rewritten every few minutes. Not
    // at the start, which waits for nothing.)
    if (url && !starting) {
      const picture = new Image();
      picture.src = url;
      await picture.decode().catch(() => undefined);
      if (turn !== this.#lookTurn) { URL.revokeObjectURL(url); return; }
    }
    if (this.#backdrop) URL.revokeObjectURL(this.#backdrop);
    this.#backdrop = url;
    if (this.#backdrop) this.#root.style.setProperty("--backdrop-picture", `url("${this.#backdrop}")`);
    else this.#root.style.removeProperty("--backdrop-picture");
    this.#root.dataset.backdrop = this.#backdrop ? mode : "none";
  }

  /**
   * The icon set desktop.iconset names, as its sprites and the user's files they came from (null for
   * one in the image): what a program handed over for that directory, else the image's directory of
   * that path, else (at the start) what was kept of the user's from the last visit. "" is none.
   */
  async #readIconset(named: string, image: ImageStore | null, starting: boolean): Promise<{ sprites: (Picture & { name: string })[]; from: UserIconset | null }> {
    const dir = iconsetDir(named);
    if (!dir) return { sprites: [], from: null };
    const handed = this.#userIconset?.dir === dir ? this.#userIconset : null;
    if (handed) return { sprites: await readIconset(filesIn(handed.files)), from: handed };
    const inImage = image ? await readIconset({ read: (path) => image.read(`${dir}/${path}`), list: (sub) => image.list(sub ? `${dir}/${sub}` : dir) }) : [];
    if (inImage.length > 0) return { sprites: inImage, from: null };
    const kept = starting ? this.#keptIconset = await keptIconset() : null;
    if (kept?.dir === dir) return { sprites: await readIconset(filesIn(kept.files)), from: kept };
    console.warn(`icon set '${named}' not found`);
    return { sprites: [], from: null };
  }

  /** The stored options changed since the Filer last wrote the Choices files, for the Wimp module to be told at the start (UNSAVED_OPTION). */
  unsavedOption(): [string, string] { return [UNSAVED_OPTION, [...this.#unsaved].join("\n")]; }

  /**
   * Another profile is in use (ADR 0182): its options and its name kept in one write, so that a tab lost at any moment has
   * one profile or the other whole; then the look, once. (Nothing changed here in the profile left waits by now: the Wimp
   * module sees to that, or the profile is gone and what waited goes with it.)
   */
  #useProfile(profile: string, values: [string, string][]): void {
    const waited = [...this.#unsaved].filter(isProfileOption);
    for (const name of waited) this.#unsaved.delete(name);
    for (const [name, value] of values) if (value) this.#options.set(name, value); else this.#options.delete(name);
    if (profile) this.#options.set(PROFILE_OPTION, profile); else this.#options.delete(PROFILE_OPTION);
    try {
      localStorage.setItem(OPTIONS_KEY, JSON.stringify([...this.#options]));
      if (waited.length) localStorage.setItem(UNSAVED_KEY, JSON.stringify([...this.#unsaved]));
    } catch { /* kept for this session only */ }
    this.onOptionsStored?.([...this.#options]);
    // (First what several of them go by together, so that no window leaves its frame or its workspace on the way.)
    this.#modern = this.#options.get("desktop.style") === "Modern";
    this.#tabsOption = this.#options.get("windows.tabs") ?? "";
    this.#workspacesOption = this.#options.get("desktop.workspaces") ?? "";
    for (const [name, value] of values) this.#applyOption(name, value);
    void this.#look();
  }

  /** The options kept from earlier sessions, for the Wimp module to be told at the start. */
  storedOptions(): [string, string][] {
    // (Not stored: what this browser can frame, for !Browse to choose how to show a page.)
    // (sound.volume was once Quiet, Normal or Loud; it is a percentage now, and the old words are read as one.)
    const legacy: Record<string, string> = { Quiet: "30", Normal: "70", Loud: "100" };
    return [...this.#options.entries()].map(([n, v]): [string, string] => [n, n === "sound.volume" ? (legacy[v] ?? v) : v]).concat([["document.framing", CREDENTIALLESS ? "any" : "isolated"]]);
  }

  /** Puts into effect an option the desktop itself understands. Others are only kept. */
  #applyOption(name: string, value: string): void {
    const root = this.#root;
    const set = (property: string) => { if (value) root.style.setProperty(property, value); else root.style.removeProperty(property); };
    switch (name) {
      case "pinboard.colour": return set("--backdrop");
      case "windows.iconise": root.classList.toggle("no-iconise", value === "off"); return;
      case "mouse.pointer": root.classList.toggle("system-pointer", value === "system"); return;
      // (Without names the icons take the room the names had: applets hear the new size.)
      case "apps.resident": return this.#arrangeBar();
      case "iconbar.status": return this.#barStatus.allow(value !== "off");
      case "iconbar.names": root.classList.toggle("no-bar-names", value === "off"); this.#barSize(); this.#themeChanged(); return;
      // The bar's own colour over the theme's (texture and gradient too), its names and edge light following it; "" is the theme's.
      // (A colour of the user's own, "#rrggbb", wins over the one chosen from the list; and how much of the bar is
      // seen through, a percentage, whichever colour it has.)
      case "iconbar.background": case "iconbar.background-custom": case "iconbar.transparency": this.#barColour(); return this.#themeChanged();
      // The bar's icon size and height over the theme's ("" each): everything that hangs on --bar-height follows.
      case "iconbar.icon-size": case "iconbar.height": this.#barSize(); return this.#themeChanged();
      // The space about each icon of the bar, pixels ("": as the page and the theme have it).
      case "iconbar.spacing": {
        const n = value === "" ? NaN : Number(value);
        if (Number.isInteger(n) && n >= 0 && n <= 32) { root.dataset.barPad = String(n); root.style.setProperty("--bar-pad", `${n}px`); }
        else { delete root.dataset.barPad; root.style.removeProperty("--bar-pad"); }
        return this.#themeChanged();
      }
      // Large icons in viewers, on the pinboard and in save boxes, over the theme's size ("" is the theme's).
      case "filer.icon-size": case "filer.small-icon-size": case "filer.thumbnail-size": this.#itemSize(); return;
      case BAR_LAYOUT: return this.#arrangeBar();
      case "mouse.submenus": root.classList.toggle("click-submenus", value === "click"); return;
      // The browser's notifications while the tab is hidden: allowed by the tick, which asks the browser's leave when
      // it is set by the user (a click a moment ago), never at the start. Refused, the tick stays but nothing shows.
      case "desktop.notifications":
        this.#notices.allowed = value === "on";
        if (value === "on" && typeof Notification === "function" && Notification.permission === "default" && performance.now() - this.#gestureAt < GESTURE_MS) void Notification.requestPermission().catch(() => {});
        return;
      case "pinboard.iconise-to": this.#iconiseTo = value || "Top right"; return;
      case "sound.beep": this.#beep = value === "on"; return;
      case "desktop.large-furniture": return this.#furniture();
      case "windows.textures": root.classList.toggle("no-textures", value === "off"); return;
      // The desktop style: the one place on the page that style-dependent behaviour looks.
      case "desktop.style":
        root.dataset.style = value === "Modern" ? "modern" : "classic";
        this.#modern = value === "Modern";
        this.#arrangeBar();
        this.#countWorkspaces();
        this.#shadowsChanged();
        return this.#tabsChanged();
      case "desktop.workspaces": this.#workspacesOption = value; return this.#countWorkspaces();
      case "windows.focus-colour": case "fonts.desktop":
        set(name === "fonts.desktop" ? "--font" : "--focus");
        return this.#themeChanged();
      case "windows.tabs": this.#tabsOption = value; return this.#tabsChanged();
      // Window shadows (#desktop[data-window-shadows], page.css): on or off, or unset for the style's own.
      case "desktop.window-shadows": this.#shadowsOption = value; return this.#shadowsChanged();
      case "desktop.kind-colours": root.toggleAttribute("data-kind-colours", value === "on" || (value !== "off" && this.#kindColours)); return;
      case "help.tools": this.#describeTools = value !== "off"; return;
      case "windows.switch-key": this.#switchAlt = value === "alt"; return;
      case "windows.ask-key": this.#askKey = value || ASK_KEY; return;
      // Reduced motion: "on" or "off" overrides the browser's prefers-reduced-motion in the page's own style sheet (the splash, the busy dots); unset follows it.
      case "desktop.reduced-motion":
        if (value === "on" || value === "off") document.documentElement.dataset.reducedMotion = value;
        else delete document.documentElement.dataset.reducedMotion;
        return;
      // Reduced transparency, as reduced motion: "on" or "off" overrides the browser's prefers-reduced-transparency
      // for a theme with glass (Frost's, html[data-reduced-transparency]); unset follows it.
      case "desktop.reduced-transparency":
        if (value === "on" || value === "off") document.documentElement.dataset.reducedTransparency = value;
        else delete document.documentElement.dataset.reducedTransparency;
        return;
      // Glass title bars, for a theme that has them (Frost: #desktop[data-glass-titles]); off unless "on".
      case "desktop.glass-titles": root.toggleAttribute("data-glass-titles", value === "on"); return;
      // Scroll bars only where there is something to scroll to (#desktop[data-auto-bars]; #bars marks each window); off unless "on".
      case "windows.auto-scrollbars": root.toggleAttribute("data-auto-bars", value === "on"); return;
      case "display.scale":
        this.#scale = Math.min(3, Math.max(0.5, (parseInt(value, 10) || 100) / 100));
        root.style.setProperty("zoom", String(this.#scale));
        this.#touch?.measure();
        // Forms stay all on the screen at the new size, as when they opened (Configure's Zoom is in a tall pane).
        for (const { el } of this.#open.values()) if (el.dataset.kind === "form") { this.#fitForm(el); this.#keepInRoom(el); }
        this.#touch?.refit();
        return this.#themeChanged();
    }
  }

  /**
   * The icon bar's colour (the option iconbar.background, "#rrggbb" or "#rgb"; anything else is the theme's): set on
   * the desktop over the theme's --bar-bg, with the bar's picture (Classic's texture, Modern's gradient) taken away,
   * its light edge a lighter shade of it and its names black or white, whichever reads better on it. Applets hear
   * these as theme.bar-bg, theme.bar-light and theme.bar-text.
   */
  #barColour(): void {
    const root = this.#root;
    const hexOf = (name: string) => { const v = (this.#options.get(name) ?? "").trim().replace(/^(?=[0-9a-f]{3}$|[0-9a-f]{6}$)/i, "#"); return /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v) ? v.slice(1) : ""; };
    const hex = hexOf("iconbar.background-custom") || hexOf("iconbar.background");
    // (Seen through: the bar's colour, the theme's or the user's, mixed with nothing, and no picture over it.)
    const through = Number(this.#options.get("iconbar.transparency") ?? "");
    if (Number.isInteger(through) && through > 0 && through <= 100) { root.dataset.barThrough = ""; root.style.setProperty("--bar-opacity", `${100 - through}%`); }
    else { delete root.dataset.barThrough; root.style.removeProperty("--bar-opacity"); }
    if (!hex) {
      for (const property of ["--bar-bg", "--bar-light", "--bar-text"]) root.style.removeProperty(property);
      delete root.dataset.barColour;
      return;
    }
    const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
    // (Relative luminance, WCAG's: black text above the point where both contrast alike.)
    const lin = (c: number) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    const luminance = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    const lighter = (c: number) => Math.round(c + (255 - c) * 0.6);
    root.style.setProperty("--bar-bg", `rgb(${r}, ${g}, ${b})`);
    root.style.setProperty("--bar-light", `rgb(${lighter(r)}, ${lighter(g)}, ${lighter(b)})`);
    root.style.setProperty("--bar-text", luminance > 0.179 ? "#000000" : "#ffffff");
    root.dataset.barColour = "";
  }

  /** The size of items' large icons the user chose (the option filer.icon-size, pixels), over the theme's --icon-size, of their small icons (filer.small-icon-size) and of pictures' thumbnails (filer.thumbnail-size). */
  #itemSize(): void {
    const n = Number(this.#options.get("filer.icon-size") ?? "");
    // (An item's box follows its icon, in the theme's proportion, so that smaller icons stand closer: never narrower
    // than the icon and a little about it.)
    this.#root.style.removeProperty("--item-width");
    if (Number.isInteger(n) && n >= 16 && n <= 128) {
      const style = getComputedStyle(this.#root);
      const width = parseFloat(style.getPropertyValue("--item-width")) || 96, icon = parseFloat(style.getPropertyValue("--icon-size")) || 34;
      this.#root.style.setProperty("--item-icon-size", `${n}px`);
      this.#root.style.setProperty("--item-width", `${Math.max(n + 8, Math.round(width * n / icon))}px`);
    } else this.#root.style.removeProperty("--item-icon-size");
    // (Small icons, and those of full info: the option filer.small-icon-size, over the theme's --small-icon-size.)
    const small = Number(this.#options.get("filer.small-icon-size") ?? "");
    if (Number.isInteger(small) && small >= 12 && small <= 64) this.#root.style.setProperty("--item-small-icon-size", `${small}px`);
    else this.#root.style.removeProperty("--item-small-icon-size");
    // (A picture's thumbnail in a viewer of large icons: 128 pixels unless another size is chosen.)
    const t = Number(this.#options.get("filer.thumbnail-size") ?? "");
    if (Number.isInteger(t) && t >= 16 && t <= 512) this.#root.style.setProperty("--thumb-size", `${t}px`);
    else this.#root.style.removeProperty("--thumb-size");
  }

  /**
   * The icon bar's icon size and height (the options iconbar.icon-size, pixels, and iconbar.height, pixels or "fit"),
   * set on the desktop over the theme's --bar-icon-size and --bar-height; neither chosen, the theme's stand untouched.
   * The bar always holds its icons and their names: a height too small for them (the theme's, or one chosen) is
   * raised to fit, and "fit" is exactly that. Room for names is a line of the small font and 14 pixels (30 for
   * Classic's 12 pixel font, as its 64 pixel bar has for its 34 pixel icons); without names, 14 pixels (as
   * page.css's no-bar-names rule, which makes the theme's icons as large as the bar allows, a chosen size winning).
   */
  #barSize(): void {
    const root = this.#root;
    root.style.removeProperty("--bar-icon-size");
    root.style.removeProperty("--bar-height");
    const number = (name: string, least: number, most: number) => {
      const n = Number(this.#options.get(name) ?? "");
      return Number.isInteger(n) && n >= least && n <= most ? n : 0;
    };
    const icon = this.#barIcon = number("iconbar.icon-size", 16, 128);
    const fit = this.#options.get("iconbar.height") === "fit";
    const height = number("iconbar.height", 24, 256);
    if (!icon && !fit && !height) return;
    // (The theme's own values, read with names shown: without them the theme's icon size is worked out from the height.)
    const names = !root.classList.contains("no-bar-names");
    if (!names) root.classList.remove("no-bar-names");
    const style = getComputedStyle(root);
    const themeHeight = parseFloat(style.getPropertyValue("--bar-height")) || 64;
    const themeIcon = parseFloat(style.getPropertyValue("--bar-icon-size")) || 34;
    const font = parseFloat(style.getPropertyValue("--small-font-size")) || 12;
    if (!names) root.classList.add("no-bar-names");
    const room = names ? Math.ceil(font * 1.3) + 14 : 14;
    // (Without names and with the theme's icon size, the icons fill whatever height there is: only "fit" needs the theme's size.)
    const needs = icon || names || fit ? (icon || themeIcon) + room : 0;
    const wanted = fit ? 0 : height || themeHeight;
    if (icon) root.style.setProperty("--bar-icon-size", `${icon}px`);
    root.style.setProperty("--bar-height", `${Math.max(wanted, needs)}px`);
  }

  /**
   * Puts a theme into effect: its style sheet, made safe and confined to the
   * desktop, in a constructed sheet of its own; its title bar order for every window; whether
   * names are coloured by kind. The theme before it is taken away entirely.
   */
  #applyTheme(theme: Theme): void {
    for (const url of this.#themePictures) URL.revokeObjectURL(url);
    const pictures = new Map(theme.pictures.map((p) => [p.path, URL.createObjectURL(new Blob([p.bytes as BlobPart], { type: p.type }))]));
    this.#themePictures = [...pictures.values()];
    const { css, refused } = cleanThemeCss(theme.css, pictures);
    if (refused.length) console.warn(`theme ${theme.name}: left out`, refused);
    if (!this.#themeSheet) {
      this.#themeSheet = new CSSStyleSheet();
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, this.#themeSheet];
    }
    this.#themeSheet.replaceSync(css);
    // (The bar's size the user chose is worked out against this theme's.)
    this.#barSize();
    this.#itemSize();
    const root = this.#root;
    root.dataset.theme = theme.name;
    root.dataset.titleAlign = theme.titleAlign === "left" ? "left" : "centre";
    this.#kindColours = theme.kindColours;
    this.#applyOption("desktop.kind-colours", this.#options.get("desktop.kind-colours") ?? "");
    this.#titlebar = theme.titlebar.includes("title") ? theme.titlebar.filter((p) => TITLEBAR_PARTS.includes(p)) : [...CLASSIC_TITLEBAR];
    for (const bar of root.querySelectorAll<HTMLElement>(".window > .titlebar")) this.#arrangeTitlebar(bar);
    this.#themeChanged();
    // (The page's own look needs no trying: only a theme's sheet can hide a mark.)
    if (css) this.#tryMarks(theme.name); else this.#marksTried = true;
  }

  /** Interactive help: what the thing under the pointer is, and what can be done with it. */
  #helpFor(target: Element | null): string {
    const el = target as HTMLElement | null;
    if (!el) return "";
    const tools: [string, string][] = [
      [".titlebar .close", "This is the close icon. Click to close the window."],
      [".titlebar .back", "This is the back icon. Click to put the window behind the others."],
      [".titlebar .iconise", "This is the iconise icon. Click to put the window away as an icon on the pinboard; double-click that icon to bring it back."],
      [".titlebar .toggle", "This is the toggle size icon. Click to make the window as large as it needs to be; click again to put it back."],
      [".tabstrip .tab-close", "This is a tab's close icon. Click to close this tab; the others stay."],
      [".tabstrip .tab", "This is a tab. Click to bring it to the front; drag it along the tabs to move it, onto another window's title bar or tabs to join that window, or anywhere else to make it a window of its own. Ctrl-PageUp and Ctrl-PageDown go from tab to tab."],
      [".titlebar", `This is the title bar. Drag it to move the window. ${this.#switchAlt ? "Alt" : "Ctrl"}-\` (held, with the key left of 1) switches between windows.`],
      [".window .resize", "This is the adjust size icon. Drag it to change the size of the window."],
      [".menu .entry", "This is a menu entry. Click to choose it; move onto an arrow for its submenu. Ctrl-click chooses and keeps the menu open."],
    ];
    if (this.#describeTools) for (const [selector, text] of tools) if (el.closest(selector)) return text;
    const applet = el.closest<HTMLElement>("#iconbar .applet");
    if (applet) return this.#describeTools ? `This is ${applet.dataset.appletName ?? ""}. Press the menu button for its menu.` : "";
    const icon = el.closest<HTMLElement>("#iconbar .icon");
    if (icon) return this.#describeTools ? `This is the ${icon.dataset.iconName ?? ""} icon. Click to open it; press the menu button for its menu.` : "";
    const win = el.closest<HTMLElement>(".window");
    const item = el.closest<HTMLElement>(".item");
    // (A !Sprites is an icon set.)
    if (item?.dataset.sprite === "directory_open") return `This is '${item.querySelector("span")?.textContent ?? ""}', a directory open in a viewer. Double-click to open it again; drag it to another directory to copy it (with Shift, to move it); press the menu button for more.`;
    if (item?.dataset.mount) {
      const clouds: Record<string, string> = { dropbox: "Dropbox", gdrive: "Google Drive", onedrive: "OneDrive", s3: "an S3-compatible bucket" };
      const where = clouds[item.dataset.mount] ? `a folder in ${clouds[item.dataset.mount]}` : item.dataset.mount === "memory" ? "a folder in memory, emptied by a reload" : item.dataset.mount === "ssh" ? "a directory on an SSH server" : "a folder on this computer (a host folder)";
      return `This is '${item.querySelector("span")?.textContent ?? ""}'${item.dataset.sprite === "directory_mount_open" ? ", open in a viewer" : ""}, a directory kept elsewhere: ${where}. Double-click to open it${item.dataset.sprite === "directory_mount_open" ? " again" : ""}; drag it to another directory to copy it (with Shift, to move it); press the menu button for more. Configure's Storage changes where.`;
    }
    if (item?.dataset.sprite === "directory_sprites") return `This is '${item.querySelector("span")?.textContent ?? ""}', an icon set: its pictures are icons, named as the icons they replace. Double-click to use it until the next start (each replaces the icon of its name, the rest stay); Shift-double-click to open it. Configure's Look and feel chooses an icon set to keep.`;
    if (item?.parentElement?.matches(".control.drag")) return "Drag this to a directory viewer, or onto a directory in one, to put it there under the name below it.";
    if (item) return `This is '${item.querySelector("span")?.textContent ?? ""}'. Double-click to open or run it; drag it to another directory to copy it (with Shift, to move it); press the menu button for more.`;
    // What the window's owner says about it (or one of its form's controls), or what such windows are.
    const gadget = el.closest<HTMLElement>(".gadget[data-help]");
    if (gadget?.dataset.help) return gadget.dataset.help;
    if (win?.dataset.help) return win.dataset.help;
    switch (win?.dataset.kind) {
      case "icons": return "This is a directory viewer. Press the menu button for the Filer menu; drag to select several files.";
      case "text": return "This is a text window. Type to change the text; press the menu button for the menu.";
      case "terminal": return "This is a terminal. Type commands at the prompt; drag to select text; press the menu button for the Terminal menu.";
      case "table": return "This is a list. Press the menu button on a row for what can be done with it.";
      case "box": return "This is a message. Click a button to answer it; Return chooses the highlighted one and Escape cancels.";
      case "form": return "This is a dialogue box. Set the controls, then click a button.";
      case "save": return "This is a save box. Drag the icon to a directory viewer to save there, or type a full path and click OK.";
      case "canvas": return "This is an application's window. Press the menu button for its menu.";
      case "document": return "This is a document. Click a link to follow it; drag to select text; press the menu button for the menu.";
    }
    if (el.closest("#iconbar")) return this.#describeTools ? "This is the icon bar. Filing systems and the Terminal are on the left, running applications on the right." : "";
    return el.closest("#desktop") ? "This is the pinboard. Drag files here to pin them; press the menu button for its menu." : "";
  }

  /** A short beep, for an error box (if the user has asked for one), or (`always`) a terminal's bell. */
  #sound(always = false): void {
    if (!this.#beep && !always) return;
    // (The master volume and mute are the Audio module's, and apply to this as to any sound.)
    this.onTone?.(660, 120, 0.25);
  }

  /** Builds a form's controls: groups under headings, then the action buttons in a row. (With `layout`, placed controls: placed.ts.) */
  #setControls(id: number, controls: FormControl[], layout?: FormLayout): void {
    const win = this.#open.get(id);
    if (!win || win.el.dataset.kind !== "form") return;
    const restore = this.#scrolled(win), { el } = win, room = this.#windows.clientHeight, all = el.offsetHeight > 0 && el.offsetTop + el.offsetHeight <= room;
    this.#makeControls(id, win, controls, layout);
    restore();
    // (One that was all on the screen and is now longer still is: its buttons are at the bottom.)
    if (all && el.offsetTop + el.offsetHeight > room) {
      this.#fitForm(el);
      this.#keepInRoom(el);
      if (this.#managed.has(id)) this.#reportMove(id);
    }
  }

  /**
   * Where a form's lists (and the form itself) are scrolled to, by control name, to be put back once its controls
   * have been made again: a click on a row of a long list must not send the list back to its top.
   */
  #scrolled(win: Win): () => void {
    const scroller = (el: HTMLElement | undefined): HTMLElement | null => (el ? (el.matches("fieldset") ? el : el.querySelector<HTMLElement>("fieldset")) : null);
    const kept = new Map<string, number>();
    for (const [name, { el }] of win.made ?? []) { const top = scroller(el)?.scrollTop; if (top) kept.set(name, top); }
    const body = win.content.querySelector<HTMLElement>(":scope > .form-body")?.scrollTop ?? 0;
    return () => {
      for (const [name, top] of kept) { const at = scroller(win.made?.get(name)?.el); if (at) at.scrollTop = top; }
      const now = win.content.querySelector<HTMLElement>(":scope > .form-body");
      if (body && now) now.scrollTop = body;
    };
  }

  #makeControls(id: number, win: Win, controls: FormControl[], layout?: FormLayout): void {
    if (layout) {
      const { body, buttons, made } = layoutForm(controls, layout, (c) => this.#control(id, c));
      win.content.replaceChildren(...(buttons ? [body, buttons] : [body]));
      win.el.classList.toggle("placed-form", layout.absolute);
      [win.made, win.absolute] = [made, layout.absolute];
      win.edit?.mark();
      win.el.onkeydown = (event) => {
        const cancel = win.content.querySelector<HTMLElement>('button[data-name="cancel"]');
        // (The default action as the form is now: a control may have been made again since, update-controls.)
        const fallback = layout.absolute ? body.querySelector<HTMLElement>(".gadget > button.default") : buttons?.lastElementChild as HTMLElement | null;
        if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) fallback?.click();
        else if (event.key === "Escape") cancel?.click();
      };
      return;
    }
    const body = document.createElement("div");
    body.className = "form-body";
    const buttons = document.createElement("div");
    buttons.className = "buttons";
    win.made = new Map();
    win.absolute = false;
    for (const c of controls) {
      const el = this.#control(id, c);
      win.made.set(c.name, { c, el });
      // (A button with the option "here" goes at the right of the control listed before it, which it acts on; the
      // rest are the row at the foot.)
      const here = c.kind === "button" && c.options?.[0] === "here", before = body.lastElementChild as HTMLElement | null;
      // (And "between": the buttons stand in a column between the control listed before them and the one after, the
      // three kept together as one row of the form (the page's sheet stacks them): two lists, and what moves a row from one to the other.)
      const open = before?.classList.contains("side-by-side") && before.dataset.open === "1" ? before : null;
      if (c.kind === "button" && c.options?.[0] === "between" && before) {
        el.classList.add("here");
        if (open) open.lastElementChild!.append(el);
        else {
          const row = document.createElement("div"), column = document.createElement("div");
          row.className = "side-by-side";
          row.dataset.open = "1";
          column.className = "between";
          before.replaceWith(row);
          column.append(el);
          row.append(before, column);
        }
      } else if (open) {
        delete open.dataset.open;
        open.append(el);
      } else if (here && before) {
        const row = document.createElement("div");
        row.className = "with-button";
        el.classList.add("here");
        before.replaceWith(row);
        row.append(before, el);
      } else (c.kind === "button" ? buttons : body).append(el);
    }
    win.content.replaceChildren(body, buttons);
    // Return does the default action (the last button); Escape presses Cancel.
    win.el.onkeydown = (event) => {
      const cancel = buttons.querySelector<HTMLElement>('button[data-name="cancel"]');
      if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement) && !(event.target as HTMLElement).closest(".toolbar")) (buttons.lastElementChild as HTMLElement | null)?.click();
      else if (event.key === "Escape") cancel?.click();
    };
  }

  /**
   * Some of a form's controls made again where they are (update-controls, desktop 0.23.0): the others, what the user left
   * in them, and the keyboard's place are untouched; a control that had the keyboard keeps it.
   */
  #updateControls(id: number, controls: FormControl[]): void {
    const win = this.#open.get(id);
    if (!win?.made || win.el.dataset.kind !== "form") return;
    const restore = this.#scrolled(win);
    for (const given of controls) {
      const was = win.made.get(given.name);
      if (!was?.el.isConnected) continue;
      const c: FormControl = { ...was.c, kind: given.kind, label: given.label, value: given.value, options: given.options };
      const focused = was.el.contains(document.activeElement);
      const make = (x: FormControl) => this.#control(id, x);
      let el: HTMLElement;
      if (was.c.place) el = remakeControl(was, c, win.absolute === true, make);
      else was.el.replaceWith(el = make(c));
      win.made.set(c.name, { c, el });
      if (focused) (el.matches("input, select, textarea, button") ? el : el.querySelector<HTMLElement>("input, select, textarea, button"))?.focus({ preventScroll: true });
    }
    restore();
    win.edit?.mark();
  }

  /**
   * A row of controls along the top of a window, above its contents, or along its bottom (none: taken away).
   * Buttons and Return in a field send form-button; changes send form-changed, as in a form.
   */
  #setToolbar(id: number, controls: FormControl[], bottom = false): void {
    const win = this.#open.get(id);
    if (!win) return;
    this.#keepFrame(win, () => this.#placeToolbar(id, win, controls, bottom));
  }

  #placeToolbar(id: number, win: Win, controls: FormControl[], bottom: boolean): void {
    let bar = win.el.querySelector<HTMLElement>(`:scope > .toolbar${bottom ? ".bottom" : ":not(.bottom)"}`);
    if (controls.length === 0) { bar?.remove(); if (!bottom) win.el.classList.remove("has-toolbar"); return; }
    if (!bar) {
      bar = document.createElement("div");
      bar.className = bottom ? "toolbar bottom" : "toolbar";
      bar.setAttribute("role", "toolbar");
      if (bottom) { win.content.after(bar); requestAnimationFrame(() => this.#seeBottom(id)); }
      else { win.el.querySelector(".titlebar")!.after(bar); win.el.classList.add("has-toolbar"); }
      // The menu button on the toolbar asks the owner for its menu: it works whatever the window
      // shows (a framed site keeps the menu button for itself).
      const menu = (event: MouseEvent) => {
        event.preventDefault();
        this.#menuAt = this.#at(event);
        this.#send({ type: "item-click", id, index: -1, button: 2, double: false });
      };
      bar.addEventListener("contextmenu", menu);
      bar.addEventListener("auxclick", (event) => { if (event.button === 1) menu(event); });
    }
    const writes = controls.findIndex(isLines);
    if (writes >= 0) {
      this.#placeLines(id, win, bar, controls, writes);
      requestAnimationFrame(() => this.#holdLeast(id));
      return;
    }
    bar.replaceChildren(...controls.map((c) => this.#control(id, c, true)));
    // (A field with the option `focus` takes the keyboard as it is made, if its window has it, a file's name selected up to
    // its extension: the file chooser's, to save as.)
    const first = controls.find((c) => c.kind === "field" && c.options[0] === "focus");
    const field = first && this.#focused === id ? [...bar.querySelectorAll("input")].find((i) => i.dataset.name === first.name) : undefined;
    if (field) { field.focus(); field.setSelectionRange(0, field.value.lastIndexOf(".") > 0 ? field.value.lastIndexOf(".") : field.value.length); }
    // (The Ask bar's: what was typed while it was on its way goes in, as the typing it was.)
    if (field?.dataset.arrows !== undefined && this.#askHeld !== null && this.#isAngus(id)) {
      field.value = this.#askHeld;
      this.#askHeld = null;
      clearTimeout(this.#askTimer);
      field.setSelectionRange(field.value.length, field.value.length);
      if (field.value) this.#send({ type: "form-changed", id, name: field.dataset.name ?? "", value: field.value });
    }
    // (Its rows wrap; a control wider than the window widens the window, once it is laid out.)
    requestAnimationFrame(() => this.#holdLeast(id));
  }

  /** A window has been given a bottom bar: its contents give way, and all of it comes into the room, or what is written there would be out of sight. */
  #seeBottom(id: number): void {
    const win = this.#open.get(id), bar = win?.el.querySelector<HTMLElement>(":scope > .toolbar.bottom");
    if (!win || !bar || win.iconised || win.el.hidden || this.#touch?.small || this.#full.fills(id)) return;
    const { el, content } = win, room = this.#windows.clientHeight, grouped = (win.group?.members.length ?? 1) > 1;
    const less = grouped ? 0 : Math.max(bar.offsetHeight, el.offsetHeight - room);
    if (less > 0) content.style.height = `${Math.max(MIN_HEIGHT, parseFloat(getComputedStyle(content).height) - less)}px`;
    if (!grouped && el.offsetTop + el.offsetHeight > room) el.style.top = `${Math.max(0, room - el.offsetHeight)}px`;
    this.#resizers.get(id)?.();
    this.#changed(id);
  }

  /** A toolbar with a field of several lines (lines.ts), the button after it at its side: the field that is there stays where it is, with the keyboard if it has it. */
  #placeLines(id: number, win: Win, bar: HTMLElement, controls: FormControl[], at: number): void {
    const c = controls[at]!, beside = controls[at + 1]?.kind === "button" ? controls[at + 1] : undefined;
    const area = linesField(c, bar, win.el, {
      changed: (value) => this.#send({ type: "form-changed", id, name: c.name, value }),
      entered: () => this.#send({ type: "form-button", id, name: c.name }),
      pasted: (pasted) => (this.#send as (event: ScreenEvent) => void)({ type: "field-pasted", id, name: c.name, pasted }),
      // (On a phone the window fills the room, and its contents take what is left.)
      grew: (by) => {
        if (this.#root.dataset.small === undefined) win.content.style.height = `${Math.max(MIN_HEIGHT, parseFloat(getComputedStyle(win.content).height) - by)}px`;
        this.#resizers.get(id)?.();
      },
    });
    const row = area.parentElement ?? element("div", "lines", {}, area);
    for (const other of [...row.children]) if (other !== area) other.remove();
    if (beside) row.append(this.#control(id, beside, true));
    for (const other of [...bar.children]) if (other !== row) other.remove();
    const made = (some: FormControl[]) => some.map((o) => this.#control(id, o, true));
    if (row.parentElement !== bar) bar.replaceChildren(row);
    row.before(...made(controls.slice(0, at)));
    row.after(...made(controls.slice(at + (beside ? 2 : 1))));
    if (c.options.includes("focus") && this.#focused === id && document.activeElement !== area) area.focus({ preventScroll: true });
  }

  /** A line of text along the bottom of a window: what it is doing ("" takes it away). */
  #setStatus(id: number, text: string): void {
    const win = this.#open.get(id);
    if (!win) return;
    this.#keepFrame(win, () => this.#placeStatus(win, text));
  }

  #placeStatus(win: Win, text: string): void {
    let line = win.el.querySelector<HTMLElement>(":scope > .status");
    if (!line) {
      line = document.createElement("div");
      line.className = "status";
      line.setAttribute("role", "status");
      win.el.append(line);
    }
    line.dataset.text = text;
    statusWords(line, text);
    win.el.classList.toggle("has-status", text !== "");
  }

  /** One control of a form or a toolbar. (`inline`: in a toolbar, where Return in a field is a button of its own.) */
  #control(id: number, c: FormControl, inline = false): HTMLElement {
    const changed = (name: string, value: string) => this.#send({ type: "form-changed", id, name, value });
    const labelled = (control: HTMLElement) => {
      const row = document.createElement("label");
      row.className = `control ${c.kind}`;
      const text = document.createElement("span");
      text.textContent = c.label;
      row.append(text, control);
      return row;
    };
    // (Kinds of desktop 0.20.0: a display field, a sprite, a slider; a radio of a group. A label box is
    // placed.ts's in an absolute form, and a heading elsewhere.)
    if (c.kind === "display") {
      const shown = document.createElement("output");
      shown.className = "display-field";
      shown.dataset.name = c.name;
      shown.textContent = c.value;
      return labelled(shown);
    }
    if (c.kind === "sprite" && c.options[0] === "drag") {
      // An icon to drag to a directory viewer, as a save box's. Its name is what the field named by the second option
      // holds when it is let go, else its label. Its owner is told where it went with item-sent, the path the name has there.
      const holder = document.createElement("div"), item = document.createElement("div");
      holder.className = "control drag";
      item.className = "item";
      item.dataset.index = "0";
      item.title = "Drag to a directory viewer";
      item.append(spriteOf(c.value));
      holder.append(item);
      const named = () => this.#open.get(id)?.made?.get(c.options[1] ?? "")?.el.querySelector("input")?.value ?? c.label;
      this.#dragItems(holder, id, () => `save:${named().trim().split("/").pop()}`);
      return holder;
    }
    if (c.kind === "sprite") {
      const img = document.createElement("img");
      img.className = "sprite";
      img.dataset.spriteName = c.value.replace(/[^\w!.-]/g, "");
      setSprite(img, c.value);
      img.alt = c.label;
      img.draggable = false;
      return img;
    }
    if (c.kind === "slider") {
      const input = document.createElement("input");
      input.type = "range";
      input.dataset.name = c.name;
      input.min = c.options[0] ?? "0";
      input.max = c.options[1] ?? "100";
      input.value = c.value;
      input.addEventListener("input", () => changed(c.name, input.value));
      return labelled(input);
    }
    if (c.kind === "radio" && c.place?.group) {
      // One radio icon of a group: choosing it puts the others of the group off.
      const input = document.createElement("input");
      input.type = "radio";
      input.name = `form${id}-group-${c.place.group}`;
      input.dataset.name = c.name;
      input.checked = c.value === "on";
      input.addEventListener("change", () => {
        if (!input.checked) return;
        for (const other of document.getElementsByName(input.name)) {
          const name = (other as HTMLElement).dataset.name;
          if (other !== input && name) changed(name, "off");
        }
        changed(c.name, "on");
      });
      const row = labelled(input);
      row.prepend(input);
      // (A double-click on one of a group, a row of a list, is the default action, as Return is.)
      row.addEventListener("dblclick", () => row.closest(".form-body")?.querySelector<HTMLElement>(".gadget > button.default:not(:disabled)")?.click());
      return row;
    }
    if (c.kind === "heading" || c.kind === "label" || c.kind === "label-box") {
      const el = document.createElement(c.kind === "label" ? "p" : "h3");
      el.textContent = c.label;
      if (inline) el.dataset.name = c.name;
      // (A label with the option "wrap" keeps to a width of its own and flows onto the next line, with room for two
      // always: a form whose words change stays the size it is.)
      if (c.kind === "label" && c.options[0] === "wrap") el.className = "wrap";
      // (And in a form that is not placed, a label's second option names a sprite drawn at its left, as a message's
      // icon: ssh-askpass's padlock.)
      if (c.kind === "label" && c.options[1] && !c.place && !inline) {
        const row = document.createElement("div"), img = document.createElement("img");
        row.className = "with-sprite";
        img.className = "sprite";
        img.dataset.spriteName = c.options[1].replace(/[^\w!.-]/g, "");
        setSprite(img, c.options[1]);
        img.alt = "";
        img.draggable = false;
        row.append(img, el);
        return row;
      }
      return el;
    }
    if (c.kind === "button") {
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.name = c.name;
      b.textContent = c.label;
      // On a toolbar, `options[0]` names a sprite to draw in place of the label (which becomes the tooltip);
      // `options[1]` of "on" shows the button pressed in, for a switch.
      if (inline && c.options[0]) {
        b.textContent = "";
        b.title = c.label;
        b.setAttribute("aria-label", c.label);
        b.classList.add("bar-sprite");
        b.prepend(spriteOf(c.options[0], 22));
        if (c.options[1] === "on") { b.classList.add("on"); b.setAttribute("aria-pressed", "true"); }
      }
      b.disabled = c.value === "disabled";
      b.addEventListener("click", () => this.#send({ type: "form-button", id, name: c.name }));
      // (A placed form's button may be dragged to another of its owner's windows: desktop 0.23.0.)
      if (c.place && !inline) this.#dragButton(id, b, c.name);
      return b;
    }
    if (c.kind === "tick") {
      // An option icon: a tick box, with its label after it.
      const input = document.createElement("input");
      input.type = "checkbox";
      input.dataset.name = c.name;
      input.checked = c.value === "on";
      input.addEventListener("change", () => changed(c.name, input.checked ? "on" : "off"));
      const row = labelled(input);
      row.prepend(input);
      return row;
    }
    if (c.kind === "radio") {
      const group = document.createElement("fieldset");
      group.className = "control radio";
      const legend = document.createElement("legend");
      legend.textContent = c.label;
      group.append(legend, ...c.options.map((option) => {
        const row = document.createElement("label");
        const input = document.createElement("input");
        input.type = "radio";
        input.name = `form${id}-${c.name}`;
        input.dataset.name = c.name;
        input.value = option;
        input.checked = option === c.value;
        input.addEventListener("change", () => { if (input.checked) changed(c.name, option); });
        row.append(input, option);
        return row;
      }));
      return group;
    }
    if (c.kind === "choice") {
      // A display field with a pop-up menu of the choices.
      const select = document.createElement("select");
      select.dataset.name = c.name;
      // (Its value said too: without one it is the text with runs of spaces made one, which the program does not know as its option.)
      select.append(...c.options.map((option) => { const o = document.createElement("option"); o.textContent = o.value = option; o.selected = option === c.value; return o; }));
      select.addEventListener("change", () => changed(c.name, select.value));
      // (The browser's own list never opens: the desktop's menu does, with the value ticked.)
      select.addEventListener("pointerdown", (e) => { if (e.button !== 0) return; e.preventDefault(); select.focus(); this.#choiceMenu(select, changed); });
      select.addEventListener("keydown", (e) => { if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(e.key) && !e.altKey && !e.ctrlKey && !e.metaKey) { e.preventDefault(); this.#choiceMenu(select, changed); } });
      return labelled(select);
    }
    const input = document.createElement("input");
    input.type = "text";
    input.spellcheck = false;
    input.dataset.name = c.name;
    input.value = c.value;
    // (A field with the option `secret` shows nothing of what is typed: a password, which ssh-askpass asks for.)
    if (c.kind === "field" && c.options[0] === "secret") { input.type = "password"; input.autocomplete = "off"; }
    if (inline && c.options.includes("arrows")) input.dataset.arrows = "";
    // (What may be typed, desktop 0.24.0: kept to before the owner hears of it.)
    if (c.place?.allow || c.place?.most) keepTo(input, c.place.allow ?? "", c.place.most ?? 0);
    // (Whether its text was typed: was-pasted. A toolbar set again with the text it had keeps what was said of it.)
    if (c.kind === "field") notePasted(input, this.#open.get(id)?.el, (pasted) => (this.#send as (event: ScreenEvent) => void)({ type: "field-pasted", id, name: c.name, pasted }));
    input.addEventListener("input", () => changed(c.name, input.value));
    if (inline) input.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); this.#send({ type: "form-button", id, name: c.name }); } });
    if (c.kind === "field" && c.options[0] === "centre") {
      // (A field in the middle of its row, with no label beside it: the name under an icon to drag.)
      const row = labelled(input);
      row.classList.add("centred");
      row.firstElementChild!.remove();
      input.setAttribute("aria-label", c.label);
      return row;
    }
    if (c.kind !== "number") return labelled(input);
    // A number has bump arrows: down, then up.
    input.inputMode = "numeric";
    const [least, most] = [Number(c.options[0] ?? -Infinity), Number(c.options[1] ?? Infinity)];
    const bump = (by: number) => {
      input.value = String(Math.min(most, Math.max(least, (Number(input.value) || 0) + by)));
      changed(c.name, input.value);
    };
    const holder = document.createElement("span");
    holder.className = "bumped";
    const down = document.createElement("button"), up = document.createElement("button");
    down.type = up.type = "button";
    down.textContent = "\u25bd";
    up.textContent = "\u25b3";
    down.setAttribute("aria-label", "Less");
    up.setAttribute("aria-label", "More");
    down.addEventListener("click", () => bump(-1));
    up.addEventListener("click", () => bump(1));
    holder.append(input, down, up);
    return labelled(holder);
  }

  /** Gives the keyboard back to the window that had it (after the console has been shown). */
  refocus(): void {
    // (A theme that came while the desktop was not shown is tried on probe windows now: ADR 0135.)
    if (!this.#marksTried && this.#themeSheet?.cssRules.length) this.#tryMarks(this.#root.dataset.theme ?? "");
    if (this.#focused !== null) this.#open.get(this.#focused)?.terminal?.focus();
  }

  /** Takes everything off the screen: the kernel behind it has gone. */
  clear(): void {
    for (const id of [...this.#open.keys()]) this.#remove(id);
    this.#closeMenu();
    this.#icons.replaceChildren();
    this.#appIcons.replaceChildren();
    this.#systemIcons.replaceChildren();
    this.#applets.clear();
    this.#themeSaid = "";
    this.#listening = false;
  }

  #icon(name: string, sprite: string, click: (button: number, ctrl?: boolean) => void): HTMLElement {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "icon";
    el.dataset.iconName = name;
    el.append(spriteOf(sprite), element("span", "", {}, name));
    // Select is 1 and menu is 2, as RISC OS numbers them. The menu button is the middle one,
    // or the right one.
    el.addEventListener("click", (event) => click(1, event.ctrlKey));
    const menu = (event: MouseEvent) => { event.preventDefault(); this.#menuAt = this.#at(event); this.#barMenuOn(el); click(2); };
    el.addEventListener("auxclick", (event) => { if (event.button === 1) menu(event); });
    el.addEventListener("contextmenu", menu);
    return el;
  }

  /** A window's frame: title bar, close button, resize corner. `resized` is called as its content changes size. */
  /**
   * What the Wimp module (or the page, for its own windows) says of a window's owner, drawn in its marks (ADR 0135):
   * the title bar's always, the corner's while it has no title bar, and a system window
   * asking a secret is held above every program's window while it has the keyboard.
   */
  #setOwner(id: number, owner: Owner, who?: number): void {
    const marks = this.#owners.get(id);
    // (Told before the window is opened here: kept for #frame.)
    if (!marks) { this.#ownerSoon.set(id, { owner, who }); return; }
    marks.owner = owner;
    if (who !== undefined) this.#ownerWho.set(id, who);
    drawOwner(marks.bar, owner);
    if (marks.corner) drawOwner(marks.corner, owner);
    this.#placeMarks(id);
    this.#full.redraw(id);
    this.#holdSecret();
    if (this.#switch?.el) this.#drawSwitcher();
  }

  /** The corner's mark, for a window that shows no title bar (a popup, one whose owner left the title out). */
  #placeMarks(id: number): void {
    const marks = this.#owners.get(id), win = this.#open.get(id);
    if (!marks || !win) return;
    const titleless = win.el.classList.contains("popup") || win.el.classList.contains("without-title");
    if (titleless && !marks.corner) { marks.corner = ownerHost("corner"); drawOwner(marks.corner, marks.owner); win.el.append(marks.corner); }
    else if (!titleless && marks.corner) { marks.corner.remove(); delete marks.corner; }
  }

  /** Whether a window is the system's, asking a secret (ADR 0135). */
  #askingSecret(id: number): boolean {
    const o = this.#owners.get(id)?.owner;
    return o?.system === true && o.secret;
  }

  /** A system window asking a secret that has the keyboard is above every program's window and popup (below the page's menus). */
  #holdSecret(): void {
    if (this.#focused === null || !this.#askingSecret(this.#focused)) return;
    const win = this.#open.get(this.#focused);
    if (win) win.el.style.zIndex = String(SECRET_Z);
  }

  /** Whose a window is, in words (the window switcher's rows). */
  ownerOf(id: number): string { return ownerWords(this.#owners.get(id)?.owner ?? null); }

  /**
   * Tries the theme in effect on probe windows (marksSurvive, owner-mark.ts): one under which a window's mark
   * cannot be seen is not kept, the page's own look taking its place, and
   * the user is told. Tried again when the desktop is first shown, if it was not shown when the theme came.
   */
  #tryMarks(name: string): void {
    // (Measured at the page's own zoom: at 75% a mark is 75% of its size, and that is not the theme's doing.)
    const failed = marksSurvive(this.#windows, this.#scale);
    if (failed === undefined) { this.#marksTried = false; return; }
    this.#marksTried = true;
    if (failed === null) return;
    this.#themeSheet?.replaceSync("");
    console.warn(`theme ${name}: not used, as it hides ${failed}`);
    this.tell("Message from the desktop", `The theme ${name} is not used: it hides ${failed}, which says whose the window is. The desktop's own look is shown instead; choose another theme in Configure > Look and feel.`);
  }

  #frame(id: number, title: string, kind: string, resized: () => void): HTMLElement {
    const el = document.createElement("section");
    el.className = "window";
    el.dataset.window = String(id);
    el.dataset.kind = kind;
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", title);
    el.append(windowFurniture());
    el.querySelector(".title")!.textContent = title;
    // Whose it is (ADR 0135): a mark in the title bar, drawn when the Wimp says (the page's own windows are OSSys's at once).
    const bar = ownerHost("bar");
    el.querySelector(".title")!.before(bar);
    this.#owners.set(id, { owner: null, bar });
    const soon = this.#ownerSoon.get(id);
    this.#ownerSoon.delete(id);
    if (id < 0) this.#setOwner(id, { task: "OSSys", personality: "", confined: false, system: true, secret: false });
    // (What the Wimp said before it was opened here: drawn once it is in the page's list of windows, just after this.)
    else if (soon) queueMicrotask(() => this.#setOwner(id, soon.owner, soon.who));
    this.#arrangeTitlebar(el.querySelector<HTMLElement>(".titlebar")!);
    // Each new window opens a little down and right of the last.
    const step = (this.#placed++ % 8) * 28;
    el.style.left = `${60 + step}px`;
    el.style.top = `${40 + step}px`;
    // On the workspace in use; a dialogue box on every one (it is wherever the user is).
    this.#placeOn(el, TRANSIENT.has(kind) ? -1 : this.#workspace);
    const content = el.querySelector<HTMLElement>(".content")!;
    this.#windows.append(el);
    this.#resizers.set(id, resized);
    this.#touch?.framed(el);
    this.#changed(id);

    // (A press in the contents of a canvas that stays where it is, as RISC OS's windows do, gives it the keyboard only: desktop 0.29.0.)
    el.addEventListener("pointerdown", (event) => {
      if (el.classList.contains("popup")) return;
      const furniture = !content.contains(event.target as Node);
      // (A press on its furniture raises a canvas that stays where it is; when it has the keyboard already, its owner hears of the raise all the same.)
      if (furniture && el.classList.contains("stays") && this.#focused === id) this.#live.get(id)?.raisedWithKeyboard();
      this.#focus(id, !el.classList.contains("stays") || furniture);
    }, true);
    el.querySelector(".close")!.addEventListener("click", () => {
      // The close icon of a frame of tabs closes every tab (each that asks first is asked).
      const group = this.#open.get(id)?.group;
      if (group) { for (const member of [...group.members]) this.#closeOne(member); return; }
      this.#closeOne(id);
    });
    // The menu button on the close icon is the owner's to act on, if it asked to hear of it (the Filer: the parent directory).
    const closeMenu = (event: Event) => { if (this.#open.get(id)?.menuClose) { event.preventDefault(); event.stopPropagation(); this.#send({ type: "window-close-menu", id }); } };
    el.querySelector(".close")!.addEventListener("contextmenu", closeMenu);
    el.querySelector(".close")!.addEventListener("auxclick", (event) => { if ((event as MouseEvent).button === 1) closeMenu(event); });
    // Back: behind every other window. The next window down gets the keyboard.
    el.querySelector(".back")!.addEventListener("click", () => {
      el.style.zIndex = String(--this.#bottom);
      if (this.#panes.size) this.#panesFollow(id);
      this.#changed(id);
      const front = [...this.#open].filter(([, w]) => !w.el.hidden && !w.el.classList.contains("tab-hidden") && !w.el.classList.contains("off-workspace")).sort(([, a], [, b]) => Number(b.el.style.zIndex) - Number(a.el.style.zIndex))[0];
      if (front && front[0] !== id) this.#focus(front[0]);
    });
    // Iconise: the window leaves the screen for an icon on the backdrop; a double-click on that brings it back.
    el.querySelector(".iconise")!.addEventListener("click", () => this.#iconise(id));
    // Toggle size: as large as its contents need (or the desktop allows), then back to what it was.
    // (What to put back is kept by window, and passes to the next tab of a frame with the frame.)
    el.querySelector(".toggle")!.addEventListener("click", () => {
      const was = this.#was.get(id);
      if (was) {
        Object.assign(el.style, { left: was.left, top: was.top });
        Object.assign(content.style, { width: was.width, height: was.height });
        if (was.width === "") { const win = this.#open.get(id); if (win) this.#fit(win, was.outer.w, was.outer.h); }
        this.#was.delete(id);
        // (A directory viewer put back: what was remembered of its folder before is too.)
        if (was.viewer) keepViewerSize(was.viewer.path, was.viewer.size);
      } else {
        // (The size is noted in pixels: a terminal has no set size until it is first resized.)
        const now = getComputedStyle(content);
        const path = this.#viewerPath(id);
        this.#was.set(id, { left: el.style.left, top: el.style.top, width: now.width, height: now.height, outer: { w: el.offsetWidth, h: el.offsetHeight }, viewer: path === null ? undefined : { path, size: viewerSize(path) } });
        const extra = { w: el.offsetWidth - content.clientWidth, h: el.offsetHeight - content.clientHeight };
        // Icons and tables grow only as far as it takes to show everything; the rest fill the desktop.
        const fits = kind === "icons" || kind === "table";
        const room = { w: this.#windows.clientWidth - extra.w, h: this.#windows.clientHeight - extra.h };
        if (fits) { content.style.width = `${room.w}px`; content.style.height = "auto"; }
        // (A canvas with a work area grows only as far as it takes to show all of it.)
        const most = this.#extents.get(id)?.most();
        const want = fits ? { w: Math.min(room.w, content.scrollWidth), h: Math.min(room.h, content.scrollHeight + 4) } : most ? { w: Math.min(room.w, most.w), h: Math.min(room.h, most.h) } : room;
        if ((!fits && !most) || el.offsetLeft + want.w + extra.w > this.#windows.clientWidth || el.offsetTop + want.h + extra.h > this.#windows.clientHeight) Object.assign(el.style, { left: "0px", top: "0px" });
        content.style.width = `${want.w}px`;
        content.style.height = `${want.h}px`;
        if (path !== null) keepViewerSize(path, want);
      }
      requestAnimationFrame(() => { resized(); this.#changed(id); });
      // The button took the keyboard when it was pressed: give it back to the window.
      this.#focus(id);
    });
    this.#drag(el.querySelector<HTMLElement>(".titlebar")!, (dx, dy, from) => {
      // Keep the title bar where it can be reached.
      const maxX = this.#windows.clientWidth - 60, maxY = this.#windows.clientHeight - 24;
      el.style.left = `${Math.min(Math.max(from.left + dx, 60 - el.offsetWidth), maxX)}px`;
      el.style.top = `${Math.min(Math.max(from.top + dy, 0), maxY)}px`;
      this.#moved(id);
    }, el);
    let due = false;
    // (Measured once a drag, at its first move: the least width the furniture and toolbar allow, and the toolbar's height then.)
    // (And the contents' size as CSS has it, without their padding, so that the window does not jump as the drag starts.)
    let sizing: { from: object; least: number; bars: HTMLElement[]; tall: number; w: number; h: number } | null = null;
    this.#drag(el.querySelector<HTMLElement>(".resize")!, (dx, dy, from) => {
      if (sizing?.from !== from) {
        const bars = [...el.querySelectorAll<HTMLElement>(":scope > .toolbar")];
        const now = getComputedStyle(content);
        sizing = { from, least: this.#leastWidth(el, content), bars, tall: bars.reduce((n, b) => n + b.offsetHeight, 0), w: parseFloat(now.width), h: parseFloat(now.height) };
      }
      content.style.width = `${Math.max(MIN_WIDTH, sizing.least, sizing.w + dx)}px`;
      // A toolbar that wraps onto more lines (or fewer) takes its room from the work area (or gives it back): the window's bottom stays with the pointer.
      const grew = sizing.bars.reduce((n, b) => n + b.offsetHeight, 0) - sizing.tall;
      content.style.height = `${Math.max(MIN_HEIGHT, sizing.h + dy - grew)}px`;
      this.#moved(id);
      if (due) return;
      due = true;
      requestAnimationFrame(() => { due = false; resized(); });
    }, el, content, () => {
      const path = this.#viewerPath(id);
      if (path !== null) keepViewerSize(path, { w: parseFloat(content.style.width), h: parseFloat(content.style.height) });
    });
    // (A window made smaller than its title bar's tools, or its toolbar's widest control, is widened once it is laid out.)
    requestAnimationFrame(() => this.#holdLeast(id));
    return el;
  }

  /**
   * The least width (as the contents' CSS width) at which nothing of a window's furniture spills out of it: its title
   * bar's tools with a little of the title, and its toolbar's widest control (the toolbar wraps its rows, but cannot
   * break a control). 0 for a window not shown or without furniture (a popup). It lays the window out: never per frame.
   */
  #leastWidth(el: HTMLElement, content: HTMLElement): number {
    const title = el.querySelector<HTMLElement>(":scope > .titlebar");
    const inner = title?.offsetWidth ?? 0;
    if (!title || inner === 0) return 0;
    let need = 24;
    for (const part of title.children) if (!part.classList.contains("title")) need += (part as HTMLElement).offsetWidth;
    for (const bar of el.querySelectorAll<HTMLElement>(":scope > .toolbar")) {
      bar.style.minWidth = "0";
      bar.style.width = "min-content";
      need = Math.max(need, bar.offsetWidth);
      bar.style.minWidth = bar.style.width = "";
    }
    return Math.ceil(parseFloat(getComputedStyle(content).width) - inner + need);
  }

  /**
   * A canvas shown scaled to fit (set-fit): its picture is `w` by `h`, and the window is made that size, or the largest of
   * that shape the room has, so the picture is scaled down with no bars; the window's own size is the user's after that.
   */
  #fitSize(id: number, win: Win, w: number, h: number): void {
    const canvas = win.content.querySelector("canvas")!;
    const shape = win.fit?.shape;
    win.fit = { w, h, shape };
    this.#canvasSize(id, canvas, w, h);
    // (Filling the screen, the picture is scaled to that.)
    if (this.#full.asked(id)) return this.#resizers.get(id)?.();
    // (With a shape of its own, the picture has new pixels and the window stays as the user has it.)
    if (shape) return;
    const roomW = this.#windows.clientWidth, roomH = this.#windows.clientHeight;
    const k = Math.min(1, roomW > 0 ? (roomW - (win.el.offsetWidth - win.content.clientWidth)) / w : 1, roomH > 0 ? (roomH - (win.el.offsetHeight - win.content.clientHeight)) / h : 1);
    win.content.style.width = `${Math.max(MIN_WIDTH, Math.floor(w * k))}px`;
    win.content.style.height = `${Math.max(MIN_HEIGHT, Math.floor(h * k))}px`;
    this.#holdLeast(id, false);
    if (roomH > 0 && win.el.offsetTop + win.el.offsetHeight > roomH) win.el.style.top = `${Math.max(0, roomH - win.el.offsetHeight)}px`;
    if (roomW > 0 && win.el.offsetLeft + win.el.offsetWidth > roomW) win.el.style.left = `${Math.max(0, roomW - win.el.offsetWidth)}px`;
    this.#resizers.get(id)?.();
    this.#changed(id);
  }

  /** Gives a canvas a size in its own pixels, keeping what was drawn. */
  #canvasSize(id: number, canvas: HTMLCanvasElement, w: number, h: number): void {
    if (canvas.width === w && canvas.height === h) return;
    const kept = document.createElement("canvas");
    kept.width = canvas.width;
    kept.height = canvas.height;
    kept.getContext("2d")!.drawImage(canvas, 0, 0);
    canvas.width = w;
    canvas.height = h;
    canvas.getContext("2d")!.drawImage(kept, 0, 0);
    this.#live.get(id)?.resized();
  }

  /** The screen's pixels to each of a canvas's own: its size on the screen over its size (the desktop's magnification, its density, or the fit). */
  #unitOf(id: number, down = false): number {
    const win = this.#open.get(id);
    if (win?.fit) {
      const canvas = win.content.querySelector("canvas");
      // (A picture shown in a shape of its own has one scale across and another down.)
      if (down && win.fit.shape && canvas && canvas.height > 0 && canvas.getBoundingClientRect().height > 0) return canvas.getBoundingClientRect().height / canvas.height;
      return canvas && canvas.width > 0 && canvas.getBoundingClientRect().width > 0 ? canvas.getBoundingClientRect().width / canvas.width : this.#scale;
    }
    return this.#scale / (win?.density ?? 1);
  }

  /** Widens a window whose title bar or toolbar spills out of it to the least width that holds them. Returns whether it did. */
  #holdLeast(id: number, tell = true): boolean {
    const win = this.#open.get(id);
    if (!win || win.el.hidden || win.el.classList.contains("popup") || win.el.dataset.kind === "pinboard") return false;
    const title = win.el.querySelector<HTMLElement>(":scope > .titlebar");
    const spills = (part: HTMLElement | null) => part !== null && part.clientWidth > 0 && part.scrollWidth > part.clientWidth + 1;
    if (!spills(title) && ![...win.el.querySelectorAll<HTMLElement>(":scope > .toolbar")].some(spills)) return false;
    const least = this.#leastWidth(win.el, win.content);
    if (least <= parseFloat(getComputedStyle(win.content).width)) return false;
    win.content.style.width = `${least}px`;
    if (tell) { this.#resizers.get(id)?.(); this.#changed(id); }
    return true;
  }

  /**
   * Puts a title bar's tools and title in the order the theme gives (theme.json's "title-bar"):
   * each tool says which side of the title it is on (`data-side`), and a tool the theme leaves
   * out is hidden. The buttons keep their classes (close, back, iconise, toggle).
   */
  #arrangeTitlebar(bar: HTMLElement): void {
    const order = this.#titlebar;
    const at = order.indexOf("title");
    for (const part of TITLEBAR_PARTS) {
      const el = bar.querySelector<HTMLElement>(`:scope > .${part}`);
      if (!el) continue;
      const i = order.indexOf(part);
      if (part !== "title") {
        el.hidden = i < 0;
        el.dataset.side = i > at ? "right" : "left";
      }
    }
    // (Tools the theme leaves out go first, out of sight, so that the last part shown is the last child.)
    for (const part of [...TITLEBAR_PARTS.filter((p) => !order.includes(p)), ...order]) {
      const el = bar.querySelector<HTMLElement>(`:scope > .${part}`);
      if (el) bar.append(el);
    }
    // (The owner's mark stays just before the title, wherever the theme puts that: ADR 0135.)
    const mark = bar.querySelector(":scope > ossys-owner"), title = bar.querySelector(":scope > .title");
    if (mark && title && mark.nextElementSibling !== title) title.before(mark);
  }

  /** Where a mouse event happened, in the desktop's own pixels (which a magnified desktop stretches). */
  #at(event: { clientX: number; clientY: number }): { x: number; y: number } {
    return { x: event.clientX / this.#scale, y: event.clientY / this.#scale };
  }

  /**
   * Gives a window RISC OS scroll bars for `scroller`, the part of it that scrolls: down the
   * right and along the bottom, with the adjust size icon where they meet. A slider's
   * length shows how much is in view, so it fills its trough when everything is.
   */
  #bars(el: HTMLElement, scroller: HTMLElement, lines?: { size(): number; view(): number; at(): number; to(v: number): void }): () => void {
    el.classList.add("barred");
    scroller.classList.add("scrolled");
    const sides = [
      { bar: el.querySelector<HTMLElement>(".vbar")!, vertical: true },
      { bar: el.querySelector<HTMLElement>(".hbar")!, vertical: false },
    ].map(({ bar, vertical }) => ({
      vertical, trough: bar.querySelector<HTMLElement>(".trough")!, slider: bar.querySelector<HTMLElement>(".slider")!, arrows: [...bar.querySelectorAll<HTMLElement>(".arrow")],
      // (`lines`: what scrolls up and down is not the element but something its owner keeps, as a terminal keeps its scrollback.)
      size: () => (vertical ? lines?.size() ?? scroller.scrollHeight : scroller.scrollWidth), view: () => (vertical ? lines?.view() ?? scroller.clientHeight : scroller.clientWidth),
      at: () => (vertical ? lines?.at() ?? scroller.scrollTop : scroller.scrollLeft), to: (v: number) => { if (!vertical) scroller.scrollLeft = v; else if (lines) lines.to(v); else scroller.scrollTop = v; },
    }));
    const update = () => {
      // (For "Scroll bars only when needed": a bar with everything in view. Not a terminal's or a document's, whose
      // bars are laid out their own way, and whose width a terminal's lines are counted from.) Which bars show is
      // settled first: a slider is measured against its trough as laid out with them, not as it was, hidden or not.
      // (A bar its owner left out, set-furniture, counts as one with everything in view.)
      const alls = sides.map((s) => s.size() <= s.view() + 1 || el.classList.contains(s.vertical ? "without-vbar" : "without-hbar"));
      sides.forEach((s, i) => el.classList.toggle(s.vertical ? "no-vbar" : "no-hbar", alls[i]! && el.dataset.kind !== "terminal" && el.dataset.kind !== "document"));
      sides.forEach((s) => {
        const room = s.vertical ? s.trough.clientHeight : s.trough.clientWidth;
        const all = s.size() <= s.view() + 1;
        const length = all ? room : Math.max(14, Math.round((room * s.view()) / s.size()));
        const start = all ? 0 : Math.round(((room - length) * s.at()) / (s.size() - s.view()));
        Object.assign(s.slider.style, s.vertical ? { height: `${length}px`, top: `${start}px` } : { width: `${length}px`, left: `${start}px` });
      });
    };
    for (const s of sides) {
      // An arrow moves a little, and goes on moving while it is held.
      s.arrows.forEach((arrow, i) => arrow.addEventListener("pointerdown", (down) => {
        down.preventDefault();
        const step = () => s.to(s.at() + (i === 0 ? -24 : 24));
        step();
        let repeat: ReturnType<typeof setInterval> | undefined;
        const wait = setTimeout(() => { repeat = setInterval(step, 50); }, 300);
        // (pointercancel: the browser took the gesture, to scroll with; no pointerup comes then.)
        const end = () => {
          clearTimeout(wait);
          clearInterval(repeat);
          for (const type of ["pointerup", "pointercancel"]) window.removeEventListener(type, end);
        };
        for (const type of ["pointerup", "pointercancel"]) window.addEventListener(type, end);
      }));
      // A press in the trough moves by a windowful; the slider is dragged.
      s.trough.addEventListener("pointerdown", (down) => {
        down.preventDefault();
        if (down.target !== s.slider) {
          const box = s.slider.getBoundingClientRect();
          return s.to(s.at() + ((s.vertical ? down.clientY < box.top : down.clientX < box.left) ? -s.view() : s.view()));
        }
        const from = s.at();
        const room = (s.vertical ? s.trough.clientHeight - s.slider.offsetHeight : s.trough.clientWidth - s.slider.offsetWidth) || 1;
        s.slider.setPointerCapture(down.pointerId);
        const move = (e: PointerEvent) => s.to(from + (((s.vertical ? e.clientY - down.clientY : e.clientX - down.clientX) / this.#scale) * (s.size() - s.view())) / room);
        const end = () => { s.slider.removeEventListener("pointermove", move); s.slider.removeEventListener("pointerup", end); s.slider.removeEventListener("pointercancel", end); };
        s.slider.addEventListener("pointermove", move);
        s.slider.addEventListener("pointerup", end);
        s.slider.addEventListener("pointercancel", end);
      });
    }
    scroller.addEventListener("scroll", update);
    scroller.addEventListener("input", update);
    new ResizeObserver(update).observe(scroller);
    new MutationObserver(update).observe(scroller, { childList: true, subtree: true });
    update();
    return update;
  }

  /**
   * Takes a window off the screen: to an icon on the backdrop, or (while a task list shows
   * iconised windows) to nowhere on the screen, the task list showing it.
   */
  #iconise(id: number): void {
    const win = this.#open.get(id);
    if (!win || win.el.hidden) return;
    win.el.hidden = true;
    win.iconised = true;
    if (this.#panes.size) this.#panesFollow(id);
    if (this.#iconiseMode === "pinboard") this.#pin(id);
    if (this.#focused === id) this.#focus(null);
    // (Last in the window switcher's order, as the window put out of the way.)
    const recent = this.#recent.indexOf(id);
    if (recent >= 0) { this.#recent.splice(recent, 1); this.#recent.push(id); }
    this.#changed(id);
  }

  /** Puts an iconised window back, as a double-click on its pinboard icon does. */
  #restore(id: number): void {
    const win = this.#open.get(id);
    if (!win?.iconised) return;
    this.#windows.querySelector(`.iconised[data-iconised="${id}"]`)?.remove();
    win.iconised = false;
    win.el.hidden = false;
    if (this.#panes.size) this.#panesFollow(id);
    this.#focus(id);
    this.#changed(id);
  }

  /** An iconised window's icon on the backdrop. */
  #pin(id: number): void {
    const win = this.#open.get(id);
    if (!win) return;
    const icon = document.createElement("button");
    icon.type = "button";
    icon.className = "item iconised";
    icon.dataset.iconised = String(id);
    icon.append(spriteOf("window"), element("span", "", {}, win.el.querySelector(".title")?.textContent ?? ""));
    // Iconised windows stack down the right-hand side of the backdrop.
    const others = this.#windows.querySelectorAll(".iconised").length;
    // (A step down is the icon's size and 36 pixels for its name and spacing: 70 for the usual 34.)
    const size = parseFloat(getComputedStyle(this.#root).getPropertyValue("--icon-size")) || 34;
    const across = `${12 + Math.floor(others / 6) * 100}px`, down = `${12 + (others % 6) * (size + 36)}px`;
    icon.style[this.#iconiseTo.includes("left") ? "left" : "right"] = across;
    icon.style[this.#iconiseTo.startsWith("Bottom") ? "bottom" : "top"] = down;
    // (Whose icon it is is looked up when it is used: a frame of tabs can pass its icon to another tab.)
    icon.addEventListener("dblclick", () => {
      const back = Number(icon.dataset.iconised);
      icon.remove();
      this.#restore(back);
    });
    // (It belongs to the window's workspace, as the window does.)
    this.#placeOn(icon, Number(win.el.dataset.workspace ?? 0));
    this.#windows.append(icon);
  }

  #openTerminal(id: number, title: string, cols: number, rows: number, lazy: boolean, screen?: string): void {
    let terminal: TerminalView | null = null;
    const el = this.#frame(id, title, "terminal", () => terminal?.fit());
    const content = el.querySelector<HTMLElement>(".content")!;
    let scrolled = () => {};
    const view = terminal = new TerminalView(content, el.querySelector<HTMLElement>(".window-text")!, {
      cols, rows,
      onInput: (bytes, origin) => (this.#send as (event: ScreenEvent) => void)({ type: "terminal-input", id, bytes, origin }),
      onSize: (r, c) => this.#send({ type: "terminal-size", id, rows: r, cols: c }),
      onCopy: (text) => this.#copied(text),
      onKey: (key) => this.#send({ type: "key", id, key }),
      onSelection: (text) => this.#send({ type: "terminal-selection", id, text }),
      onScroll: () => scrolled(),
      onBell: () => this.#sound(true),
    });
    this.#open.set(id, { el, content, terminal, data: [] });
    // A suspended session's window made again exactly: its screen as it was (placed by `handle`).
    if (screen) view.write(new TextEncoder().encode(screen));
    // The window's scroll bar moves over the terminal's scrollback: a line for each step of
    // an arrow. (The emulator's own bar is hidden, and nothing scrolls sideways.)
    const LINE = 24;
    scrolled = this.#bars(el, content.querySelector<HTMLElement>(".xterm-viewport") ?? content, { size: () => view.scroll.lines * LINE, view: () => view.scroll.rows * LINE, at: () => view.scroll.top * LINE, to: (v) => view.scrollTo(v / LINE) });
    // The menu button asks the owner for its menu, and what is selected is the owner's to
    // know by then. Nowhere on the window does the browser show a menu of its own.
    let middle = false;
    let middleOver: ReturnType<typeof setTimeout> | undefined;
    const menu = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (!content.contains(event.target as Node)) return;
      this.#menuAt = this.#at(event);
      this.#send({ type: "terminal-selection", id, text: view.selection });
      this.#send({ type: "item-click", id, index: -1, button: 2, double: false });
    };
    el.addEventListener("contextmenu", menu, true);
    el.addEventListener("auxclick", (event) => { if (event.button === 1) menu(event); }, true);
    // The menu button is not the emulator's business (it would drop the selection, or tell the program).
    for (const type of ["mousedown", "mouseup"] as const) {
      content.addEventListener(type, (event) => {
        if (event.button === 0) return;
        if (event.button === 1) {
          middle = true;
          clearTimeout(middleOver);
          middleOver = setTimeout(() => { middle = false; }, 500);
        }
        event.preventDefault();
        event.stopPropagation();
      }, true);
    }
    // Pasting (Ctrl-Shift-V, Shift-Insert) goes to the terminal as typing: from the clipboard
    // programs share when the browser's could not be given it. (Not what the middle button
    // would paste where it is a paste button: here it is the menu button.)
    content.addEventListener("keydown", () => { middle = false; }, true);
    content.addEventListener("paste", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (middle) return;
      view.paste(this.#clipOurs ? this.#clip : event.clipboardData?.getData("text/plain") ?? "");
    }, true);
    if (lazy) el.hidden = true;
    else this.#focus(id);
  }

  /**
   * The browser's clipboard, as the user pastes in a window that draws itself: text copied outside OSSys becomes the
   * desktop's, where the window's program looks for it. (Not while the browser has yet to be given the desktop's own.)
   */
  #copiedOutside(pasted: string): void {
    const text = pasted.replace(/\r\n/g, "\n");
    if (this.#clipOurs || text === this.#clip) return;
    this.#clip = text;
    this.#send({ type: "clipboard", text });
  }

  /** Text the page itself copied (a terminal's selection): onto the clipboard every program shares, and the browser's. */
  #copied(text: string): void {
    if (!text) return;
    this.#clip = text;
    this.#clipOurs = true;
    this.#send({ type: "clipboard", text });
    void navigator.clipboard?.writeText(text).then(() => { this.#clipOurs = false; }, () => {});
  }

  /** A box: a message, perhaps a field to type in, and buttons. A button press closes it. */
  #openBox(id: number, title: string, message: string, field: string | null, buttons: string[], answer?: (index: number) => void): void {
    if (title.startsWith("Message from")) this.#sound();
    const el = this.#frame(id, title, "box", () => {});
    const content = el.querySelector<HTMLElement>(".content")!;
    // A message from an application shows whose it is: "Message from Edit" carries !edit.
    const from = /^Message from (.+)$/.exec(title)?.[1];
    if (from) {
      content.classList.add("with-sprite");
      content.append(spriteOf(`!${from.toLowerCase().replace(/\s+/g, "")}`));
    }
    const text = document.createElement("p");
    text.textContent = message;
    content.append(text);
    let input: HTMLInputElement | null = null;
    if (field !== null) {
      input = document.createElement("input");
      input.type = "text";
      input.spellcheck = false;
      input.value = field;
      content.append(input);
    }
    const row = document.createElement("div");
    row.className = "buttons";
    // (A box the desktop puts up for itself is answered here, not by a program.)
    const choose = (index: number) => {
      if (!answer) return this.#send({ type: "box-choice", id, index, text: input?.value ?? "" });
      this.#remove(id);
      answer(index);
    };
    row.append(...buttons.map((label, index) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.addEventListener("click", () => choose(index));
      return b;
    }));
    content.append(row);
    // Return presses the default button (the last, which by convention goes ahead); Escape
    // presses Cancel, if the box has one.
    el.addEventListener("keydown", (event) => {
      const cancel = buttons.findIndex((b) => b === "Cancel");
      if (event.key === "Enter") { event.preventDefault(); choose(buttons.length - 1); }
      else if (event.key === "Escape" && cancel >= 0) choose(cancel);
    });
    this.#open.set(id, { el, content, terminal: null, data: [] });
    // In the middle of the screen, in front.
    el.style.left = `${Math.max(0, (this.#windows.clientWidth - el.offsetWidth) / 2)}px`;
    el.style.top = `${Math.max(0, (this.#windows.clientHeight - el.offsetHeight) / 3)}px`;
    this.#focus(id);
    if (input) { input.focus(); input.select(); } else (row.lastElementChild as HTMLElement).focus();
  }

  /** A window of icons (a directory viewer). Its owner supplies the icons with window-items. */
  #openIcons(id: number, title: string): void {
    const el = this.#frame(id, title, "icons", () => {});
    const content = el.querySelector<HTMLElement>(".content")!;
    this.#open.set(id, { el, content, terminal: null, data: [] });
    this.#bars(el, content);
    this.#itemEvents(content, id);
    this.#focus(id);
  }

  /** Clicks, selection, the menu button and dragging for a set of icons (a viewer's, or the pinboard's). */
  #itemEvents(content: HTMLElement, id: number): void {
    const indexAt = (target: EventTarget | null) => Number((target as HTMLElement).closest<HTMLElement>(".item")?.dataset.index ?? -1);
    const selected = () => (this.#open.get(id)!.selected ??= new Set<number>());
    const show = () => { for (const item of content.querySelectorAll<HTMLElement>(".item")) item.classList.toggle("selected", selected().has(Number(item.dataset.index))); };
    /** A plain click selects one icon (or none); with Ctrl it adds or removes one. */
    const select = (index: number, toggle = false) => {
      const set = selected();
      if (!toggle) set.clear();
      if (index >= 0) { if (toggle && set.has(index)) set.delete(index); else set.add(index); }
      show();
    };
    /** Set when a selection box has just been drawn, so that the click ending it does not clear it. */
    let banded = false;
    content.addEventListener("click", (event) => {
      if (banded) { banded = false; return; }
      const index = indexAt(event.target);
      const toggle = event.ctrlKey || event.metaKey;
      select(index, toggle);
      // The owner hears the selection with each click. A click that only changed the selection
      // (Ctrl-click, or one on no icon) is item-click with index -1, so it is not taken for an open.
      if (event.detail <= 1) this.#send({ type: "item-click", id, index: toggle ? -1 : index, button: 1, double: false, shift: event.shiftKey, selection: [...selected()].sort((a, b) => a - b) });
    });
    content.addEventListener("dblclick", (event) => {
      const index = indexAt(event.target);
      if (index >= 0) this.#send({ type: "item-click", id, index, button: 1, double: true, shift: event.shiftKey });
    });
    // The menu button: the middle one as on RISC OS, or the right one.
    const menu = (event: MouseEvent) => {
      event.preventDefault();
      const index = indexAt(event.target);
      // The menu is for the selection; pressing on an icon outside it selects that one instead.
      if (index >= 0 && !selected().has(index)) select(index);
      this.#menuAt = this.#at(event);
      this.#send({ type: "item-click", id, index, button: 2, double: false, selection: [...selected()].sort((a, b) => a - b) });
    };
    content.addEventListener("contextmenu", menu);
    content.addEventListener("auxclick", (event) => { if (event.button === 1) menu(event); });
    // A drag that starts on no icon draws a box: whatever it touches is selected.
    content.addEventListener("pointerdown", (down) => {
      if (down.button !== 0 || (down.target as HTMLElement).closest(".item") || down.target !== content || this.#touch?.waits(down)) return;
      const band = document.createElement("div");
      band.className = "rubber-band";
      const from = content.getBoundingClientRect();
      const at = (e: PointerEvent) => ({ x: (e.clientX - from.left) / this.#scale + content.scrollLeft, y: (e.clientY - from.top) / this.#scale + content.scrollTop });
      const start = at(down);
      const before = [...selected()];
      let drawn = false;
      const onMove = (e: PointerEvent) => {
        const now = at(e);
        if (!drawn && Math.hypot(now.x - start.x, now.y - start.y) < 6) return;
        if (!drawn) { drawn = true; content.append(band); }
        const box = { left: Math.min(start.x, now.x), top: Math.min(start.y, now.y), right: Math.max(start.x, now.x), bottom: Math.max(start.y, now.y) };
        Object.assign(band.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.right - box.left}px`, height: `${box.bottom - box.top}px` });
        const set = selected();
        set.clear();
        for (const item of content.querySelectorAll<HTMLElement>(".item")) {
          const touches = item.offsetLeft < box.right && item.offsetLeft + item.offsetWidth > box.left && item.offsetTop < box.bottom && item.offsetTop + item.offsetHeight > box.top;
          if (touches) set.add(Number(item.dataset.index));
        }
        show();
      };
      const end = (e: PointerEvent) => {
        band.remove();
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        // (The browser took the gesture, to scroll with: nothing was chosen, and no click comes.)
        if (e.type === "pointercancel") {
          if (drawn) { selected().clear(); for (const i of before) selected().add(i); show(); }
          return;
        }
        // (No click follows a finger's.)
        banded = drawn && e.pointerType === "mouse";
        if (drawn) this.#send({ type: "item-click", id, index: -1, button: 1, double: false, selection: [...selected()].sort((a, b) => a - b) });
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", end);
      window.addEventListener("pointercancel", end);
    });
    // Dragging a selected icon drags the whole selection.
    this.#dragItems(content, id, (index) => {
      const data = this.#open.get(id)?.data ?? [];
      const which = selected().has(index) ? [...selected()].sort((a, b) => a - b) : [index];
      return which.map((i) => data[i] ?? "").filter(Boolean).join("\n");
    });
  }

  /** The backdrop as a place for icons. They sit where they were dropped. */
  #openPinboard(id: number): void {
    const layer = document.createElement("div");
    layer.id = "pinboard";
    layer.dataset.window = String(id);
    layer.dataset.kind = "pinboard";
    this.#windows.prepend(layer);
    this.#open.set(id, { el: layer, content: layer, terminal: null, data: [] });
    layer.addEventListener("pointerdown", (event) => { if (event.target === layer) this.#focus(null); });
    this.#itemEvents(layer, id);
  }

  /** A window its owner draws in. The canvas keeps the picture, whatever the owner is doing. */
  #openCanvas(id: number, title: string, width: number, height: number, how: { managed?: boolean; x?: number; y?: number; popup?: boolean; transient?: number } = {}): void {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    sizeCanvas(canvas, width, height, fineFor(this.#fine, width, height));
    canvas.tabIndex = 0;
    canvas.setAttribute("aria-label", title);
    const el = this.#frame(id, title, "canvas", () => {
      // A new size keeps what was drawn (cut off, or with blank space added) and tells the owner.
      let w = Math.max(16, content.clientWidth), h = Math.max(16, content.clientHeight);
      // (With a work area, the canvas is that, or more where the window shows more; the owner hears the size seen.)
      // (Drawn by commands, it is made finer for the screen; made finer or coarser, its owner hears its size again, and draws it again.)
      const area = this.#extents.get(id);
      if (area?.on && !area.surface) {
        const { resized, seen, refined } = area.fit(canvas, w, h, win.surfaced ? 1 : this.#fine);
        if (resized) { live.resized(); bars?.(); }
        if (seen || refined) this.#send({ type: "window-resized", id, width: w, height: h });
        return;
      }
      // (Scaled to fit: the canvas keeps its size and is shown at the window's, its shape kept, centred, with the bars the content's black.)
      if (win.fit) {
        const { w: sw, h: sh } = win.fit.shape ?? win.fit, at = fitPlace(w, h, sw, sh);
        canvas.style.width = `${at.width}px`;
        canvas.style.height = `${at.height}px`;
        canvas.style.margin = `${at.top}px 0 0 ${at.left}px`;
        return;
      }
      // (Drawn finer by its owner, its pixels are so many to each of the desktop's: it is shown at the window's size, and its owner hears its own.)
      const n = win.density ?? 1;
      if (n === 1) {
        if (sizeCanvas(canvas, w, h, win.surfaced ? 1 : fineFor(this.#fine, w, h))) { live.resized(); this.#send({ type: "window-resized", id, width: w, height: h }); }
        return;
      }
      if (fineOf(canvas) !== 1) unfine(canvas);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      w = Math.round(w * n);
      h = Math.round(h * n);
      if (w === canvas.width && h === canvas.height) return;
      const kept = document.createElement("canvas");
      kept.width = canvas.width;
      kept.height = canvas.height;
      kept.getContext("2d")!.drawImage(canvas, 0, 0);
      canvas.width = w;
      canvas.height = h;
      canvas.getContext("2d")!.drawImage(kept, 0, 0);
      live.resized();
      this.#send({ type: "window-resized", id, width: w, height: h });
    });
    const content = el.querySelector<HTMLElement>(".content")!;
    content.append(canvas);
    const win: Win = { el, content, terminal: null, data: [] };
    this.#open.set(id, win);
    // Made with create-canvas-with: a popup has no furniture and sits above ordinary windows;
    // a transient window is on its window's workspace and kept in front of it; it may be put where its owner says.
    if (how.popup) {
      el.classList.add("popup");
      el.style.zIndex = String(++this.#popupTop);
      this.#placeMarks(id);
    }
    const under = how.transient === undefined ? undefined : this.#open.get(how.transient);
    if (under && !how.popup) {
      el.dataset.transient = String(how.transient);
      this.#placeOn(el, Number(under.el.dataset.workspace ?? this.#workspace));
    }
    if (how.managed) this.#managed.set(id, "");
    if (how.x !== undefined && how.y !== undefined) this.#placeContents(id, how.x, how.y);
    // A surface, raw input and the pointer's look, when the owner asks for them; until then its handlers do nothing.
    const live = new LiveCanvas(id, canvas, {
      send: (event) => this.#send(event),
      scale: () => this.#unitOf(id),
      scaleDown: () => this.#unitOf(id, true),
      hidden: () => el.hidden === true || el.classList.contains("tab-hidden") || el.classList.contains("off-workspace") || document.body.dataset.view !== "desktop" || document.hidden,
      takesFocus: () => !how.popup,
      scrolls: () => this.#extents.get(id)?.on === true,
      pasted: (text) => this.#copiedOutside(text),
      layer: () => this.#windows,
    });
    this.#live.set(id, live);
    // (Nothing scrolls in a canvas, so its sliders fill their troughs: all of it is in view, unless its owner gives it a work area.)
    const bars = how.popup ? undefined : this.#bars(el, content);
    win.bars = bars;
    if (how.x === undefined && !how.popup) {
      // Where the desktop chose, kept in the windows' room (not under the icon bar), as a form is: moved up and left if it would run off.
      const roomW = this.#windows.clientWidth, roomH = this.#windows.clientHeight;
      if (el.offsetTop + el.offsetHeight > roomH) el.style.top = `${Math.max(0, roomH - el.offsetHeight)}px`;
      if (el.offsetLeft + el.offsetWidth > roomW) el.style.left = `${Math.max(0, roomW - el.offsetWidth)}px`;
    }
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
    // Two buttons: select (the left) is 1, menu (the right, or the middle) is 2. There is no adjust.
    const pointer = (phase: "down" | "up" | "move", event: PointerEvent, button: number) => {
      const box = canvas.getBoundingClientRect();
      this.#send({
        type: "pointer", id, phase, x: Math.round((event.clientX - box.left) / this.#unitOf(id)), y: Math.round((event.clientY - box.top) / this.#unitOf(id, true)), button,
        ...(event.shiftKey ? { shift: true } : {}), ...(event.ctrlKey ? { ctrl: true } : {}), ...(phase === "down" ? { clicks: clicks } : {}),
      });
    };
    let held = 0;
    // Presses close together in time and place count up: the second is a double-click.
    let clicks = 0;
    let last = { time: 0, x: 0, y: 0, button: 0 };
    canvas.addEventListener("pointerdown", (event) => {
      // (With raw input the program has the real button, and may show a menu in answer to the middle or right one.)
      if (live.raw) {
        if (event.button === 1 || event.button === 2) this.#menuAt = this.#at(event);
        return;
      }
      held = event.button === 0 ? 1 : 2;
      const again = event.timeStamp - last.time < 400 && Math.hypot(event.clientX - last.x, event.clientY - last.y) < 6 && last.button === held;
      clicks = again ? clicks + 1 : 1;
      last = { time: event.timeStamp, x: event.clientX, y: event.clientY, button: held };
      // A menu its owner shows in answer opens where the menu button was pressed.
      if (held === 2) this.#menuAt = this.#at(event);
      canvas.setPointerCapture(event.pointerId);
      canvas.focus();
      pointer("down", event, held);
    });
    canvas.addEventListener("pointermove", (event) => { if (held && !live.raw) pointer("move", event, held); });
    canvas.addEventListener("pointerup", (event) => { if (held && !live.raw) pointer("up", event, held); held = 0; });
    // (The browser took the gesture, to scroll a panel larger than a phone with: the button is let go away from what it was pressed on.)
    canvas.addEventListener("pointercancel", () => {
      if (held && !live.raw) for (const phase of ["move", "up"] as const) this.#send({ type: "pointer", id, phase, x: -1, y: -1, button: held });
      held = 0;
    });
    canvas.addEventListener("contextmenu", (event) => event.preventDefault());
    // The wheel, for an owner that asked (window.set-wheel), unless raw input has it or a work area scrolls with it: in whole
    // notches as an applet's (#addApplet).
    let turned = 0;
    canvas.addEventListener("wheel", (event) => {
      if (!this.#wheels.has(id) || live.raw || this.#extents.has(id)) return;
      event.preventDefault();
      const per = event.deltaMode === 1 ? 3 : event.deltaMode === 2 ? 1 : 100;
      turned += -event.deltaY / per;
      const notches = Math.trunc(turned);
      if (!notches) return;
      turned -= notches;
      const box = canvas.getBoundingClientRect();
      this.#send({ type: "applet-wheel", id, x: Math.round((event.clientX - box.left) / this.#scale), y: Math.round((event.clientY - box.top) / this.#scale), notches });
    }, { passive: false });
    canvas.addEventListener("keydown", (event) => {
      if (live.raw || this.#extents.get(id)?.key(event)) return;
      if (event.key === "F12" || event.metaKey || event.altKey || ["Control", "Shift"].includes(event.key)) return;
      event.preventDefault();
      // With Ctrl held, the key is named as a shortcut ("Ctrl+a"), as function keys are in a text window.
      this.#send({ type: "key", id, key: event.ctrlKey ? `Ctrl+${event.key.length === 1 ? event.key.toLowerCase() : event.key}` : event.key });
    });
    if (how.managed) requestAnimationFrame(() => this.#reportMove(id));
    if (how.popup) return;
    this.#focus(id);
    canvas.focus();
  }

  /** Where a window's contents (its canvas) are, in the desktop's pixels from the top left of the room windows have. */
  #contentsAt(win: Win): { x: number; y: number } {
    const of = (win.content.querySelector("canvas") ?? win.content).getBoundingClientRect(), room = this.#windows.getBoundingClientRect();
    return { x: Math.round((of.left - room.left) / this.#scale), y: Math.round((of.top - room.top) / this.#scale) };
  }

  /** Moves a window so that its contents are at x, y; an ordinary window's title bar is kept where it can be reached, as when dragged. */
  #placeContents(id: number, x: number, y: number): void {
    const win = this.#open.get(id);
    if (!win || win.el.hidden) return;
    const now = this.#contentsAt(win);
    let left = (parseFloat(win.el.style.left) || 0) + x - now.x, top = (parseFloat(win.el.style.top) || 0) + y - now.y;
    if (!win.el.classList.contains("popup")) {
      left = Math.min(Math.max(left, 60 - win.el.offsetWidth), this.#windows.clientWidth - 60);
      top = Math.min(Math.max(top, 0), this.#windows.clientHeight - 24);
    }
    win.el.style.left = `${left}px`;
    win.el.style.top = `${top}px`;
  }

  /** A form taller than the windows' room (a long one, or the desktop magnified) scrolls its contents, so its buttons can be reached. */
  #fitForm(el: HTMLElement): void {
    const content = el.querySelector<HTMLElement>(".content");
    if (!content) return;
    content.style.maxHeight = "";
    content.style.overflowY = "";
    const room = this.#windows.clientHeight;
    if (el.offsetHeight <= room) return;
    const style = getComputedStyle(content);
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    content.style.maxHeight = `${Math.max(48, room - (el.offsetHeight - content.offsetHeight) - padding)}px`;
    content.style.overflowY = "auto";
  }

  /** Keeps all of a window in the windows' room (from its top left when it is larger). */
  #keepInRoom(el: HTMLElement): void {
    const roomW = this.#windows.clientWidth, roomH = this.#windows.clientHeight;
    el.style.left = `${Math.max(0, Math.min(el.offsetLeft, roomW - el.offsetWidth))}px`;
    el.style.top = `${Math.max(0, Math.min(el.offsetTop, roomH - el.offsetHeight))}px`;
  }

  /**
   * Opens a form beside another window (form-options' `beside`, desktop 0.21.0), clear of the windows set out with it: that
   * window and every window opened beside it or beside which it opened, and so on. Tried in turn: on its right, below, on
   * its left and above it, then the same beside each of the others; the first place where all of
   * it fits in the room clear of them is taken. Failing that, the first side of the window it is beside where it fits.
   */
  #placeBeside(el: HTMLElement, other: number): void {
    const o = this.#open.get(other)?.el;
    if (!o || o.hidden || o.offsetWidth === 0) return;
    const roomW = this.#windows.clientWidth, roomH = this.#windows.clientHeight, gap = 8;
    const w = el.offsetWidth, h = el.offsetHeight;
    type Box = { left: number; top: number; w: number; h: number };
    const box = (e: HTMLElement): Box => ({ left: e.offsetLeft, top: e.offsetTop, w: e.offsetWidth, h: e.offsetHeight });
    // (Along the side, slid back into the room where it would run off.)
    const along = (n: number, size: number, room: number) => Math.max(0, Math.min(n, room - size));
    const sides = (near: Box): Box[] => [
      { left: near.left + near.w + gap, top: along(near.top, h, roomH), w, h },
      { left: along(near.left, w, roomW), top: near.top + near.h + gap, w, h },
      { left: near.left - w - gap, top: along(near.top, h, roomH), w, h },
      { left: along(near.left, w, roomW), top: near.top - h - gap, w, h },
    ];
    const fits = (b: Box) => b.left >= 0 && b.top >= 0 && b.left + b.w <= roomW && b.top + b.h <= roomH;
    const meets = (a: Box, b: Box) => a.left < b.left + b.w && b.left < a.left + a.w && a.top < b.top + b.h && b.top < a.top + a.h;
    // The windows set out together: joined by being opened beside one another.
    const family = [other];
    for (let grew = true; grew;) {
      grew = false;
      for (const [a, b] of this.#besides) {
        if (family.includes(a) !== family.includes(b)) { family.push(family.includes(a) ? b : a); grew = true; }
      }
    }
    const shown = family.map((id) => this.#open.get(id)?.el).filter((e): e is HTMLElement => !!e && e !== el && !e.hidden && e.offsetWidth > 0 && !e.classList.contains("off-workspace"));
    const boxes = shown.map(box);
    const chosen = boxes.flatMap(sides).find((b) => fits(b) && !boxes.some((s) => meets(b, s))) ?? sides(box(o)).find(fits) ?? sides(box(o))[0]!;
    this.#besides.set(Number(el.dataset.window), other);
    el.style.left = `${chosen.left}px`;
    el.style.top = `${chosen.top}px`;
  }

  /** Tells the owner of a window made with create-canvas-with where its contents are, when that has changed (not while it is out of sight). */
  #reportMove(id: number): void {
    const win = this.#open.get(id);
    if (!win || win.el.hidden || win.el.offsetWidth === 0) return;
    const at = this.#contentsAt(win), said = `${at.x},${at.y}`;
    if (this.#managed.get(id) === said) return;
    this.#managed.set(id, said);
    this.#send({ type: "window-moved", id, ...at });
  }

  /** Windows that belong to this one (transient-for) stay in front of it. */
  #raiseTransients(id: number): void {
    if (this.#panes.size) this.#panesFollow(id);
    for (const w of this.#open.values()) if (w.el.dataset.transient === String(id)) w.el.style.zIndex = String(++this.#top);
  }

  /** The window a pane is stacked with, if `id` is a pane (set-pane-of). */
  #paneParent(id: number): number | undefined {
    if (!this.#panes.size) return undefined;
    const p = this.#open.get(id)?.el.dataset.pane;
    return p === undefined ? undefined : Number(p);
  }

  /** A popup stacked with window `parent` (desktop 0.29.0), or (0) above every window again. */
  #setPane(id: number, parent: number): void {
    const win = this.#open.get(id);
    if (!win?.el.classList.contains("popup")) return;
    const was = this.#paneParent(id);
    if (was !== undefined) {
      const left = (this.#panes.get(was) ?? []).filter((p) => p !== id);
      if (left.length) this.#panes.set(was, left);
      else this.#panes.delete(was);
      delete win.el.dataset.pane;
    }
    if (!this.#open.has(parent)) {
      win.el.style.zIndex = String(++this.#popupTop);
      win.el.hidden = false;
      return;
    }
    win.el.dataset.pane = String(parent);
    this.#panes.set(parent, [...(this.#panes.get(parent) ?? []), id]);
    this.#panesFollow(parent);
  }

  /**
   * The panes of a window follow it: the same place in the stack, after it among the windows (so above it, and below
   * anything above it), on its workspace, hidden while it is iconised.
   */
  #panesFollow(id: number): void {
    const panes = this.#panes.get(id), win = this.#open.get(id);
    if (!panes || !win) return;
    for (const p of panes) {
      const pane = this.#open.get(p);
      if (!pane) continue;
      pane.el.style.zIndex = win.el.style.zIndex;
      if (win.el.compareDocumentPosition(pane.el) & Node.DOCUMENT_POSITION_PRECEDING) win.el.after(pane.el);
      pane.el.hidden = win.iconised === true;
      this.#placeOn(pane.el, Number(win.el.dataset.workspace ?? this.#workspace));
    }
  }

  /**
   * A button of a placed form dragged out (desktop 0.23.0): a copy follows the pointer, and let go over another window it
   * is told to that window's owner as item-drop, `index` -2, with where the copy's top left went in the window's contents
   * (in a form of placed controls, from where its controls' places count). The Wimp passes it on only between one owner's
   * windows. A button so dragged is not pressed; Escape abandons the drag.
   */
  #dragButton(id: number, b: HTMLButtonElement, name: string): void {
    b.addEventListener("pointerdown", (down) => {
      if (down.button !== 0 || b.disabled || b.closest(".window.editing")) return;
      const from = b.getBoundingClientRect();
      const [ox, oy] = [down.clientX - from.left, down.clientY - from.top];
      let ghost: HTMLElement | null = null;
      const stop = () => {
        ghost?.remove();
        this.#root.classList.remove("dragging-items");
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        window.removeEventListener("keydown", escape, true);
      };
      const move = (e: PointerEvent) => {
        if (!ghost && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 6) return;
        if (!ghost) {
          ghost = b.cloneNode(true) as HTMLElement;
          ghost.classList.add("dragged-button");
          ghost.style.width = `${from.width / this.#scale}px`;
          ghost.style.height = `${from.height / this.#scale}px`;
          this.#root.append(ghost);
          this.#root.classList.add("dragging-items");
        }
        ghost.style.left = `${(e.clientX - ox) / this.#scale}px`;
        ghost.style.top = `${(e.clientY - oy) / this.#scale}px`;
      };
      const end = (e: PointerEvent) => {
        const dragged = ghost !== null;
        stop();
        if (!dragged) return;
        // (Let go on the button itself, a drag is not a press: the click that follows at once is swallowed.)
        const swallow = (click: MouseEvent) => { click.stopImmediatePropagation(); click.preventDefault(); };
        b.addEventListener("click", swallow, true);
        setTimeout(() => b.removeEventListener("click", swallow, true), 0);
        if (e.type !== "pointerup") return;
        const other = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>(".window");
        const target = Number(other?.dataset.window);
        if (!other || !target || target === id) return;
        const box = (other.querySelector<HTMLElement>(".content .form-body.placed") ?? other.querySelector<HTMLElement>(".content") ?? other).getBoundingClientRect();
        this.#send({ type: "item-drop", id: target, index: -2, data: name, from: id, x: Math.round((e.clientX - ox - box.left) / this.#scale), y: Math.round((e.clientY - oy - box.top) / this.#scale) });
      };
      const escape = (e: KeyboardEvent) => { if (e.key === "Escape") stop(); };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", end);
      window.addEventListener("pointercancel", end);
      window.addEventListener("keydown", escape, true);
    });
  }

  /**
   * Dragging an icon out of `content`: a copy of it follows the pointer, and it is dropped on
   * whatever icons window (and icon) is under the pointer when the button comes up.
   */
  #dragItems(content: HTMLElement, id: number, dataOf: (index: number) => string): void {
    const indexAt = (target: EventTarget | null) => Number((target as HTMLElement | null)?.closest<HTMLElement>(".item")?.dataset.index ?? -1);
    content.addEventListener("pointerdown", (down) => {
      const item = (down.target as HTMLElement).closest<HTMLElement>(".item");
      if (!item || down.button !== 0) return;
      // (On a phone a finger scrolls a viewer: it drags once it has held, and is then heard as a mouse.)
      if (this.#touch?.waits(down)) return;
      const index = Number(item.dataset.index);
      let ghost: HTMLElement | null = null;
      const onMove = (e: PointerEvent) => {
        if (!ghost && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 6) return;
        if (!ghost) {
          ghost = item.cloneNode(true) as HTMLElement;
          ghost.classList.add("dragging");
          this.#root.append(ghost);
          // (A document window's frame would swallow the pointer while it is over it, and the drop with it.)
          this.#root.classList.add("dragging-items");
        }
        ghost.style.left = `${e.clientX / this.#scale - 32}px`;
        ghost.style.top = `${e.clientY / this.#scale - 24}px`;
      };
      const end = (e: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        window.removeEventListener("keydown", escape, true);
        this.#root.classList.remove("dragging-items");
        if (!ghost) return;
        ghost.remove();
        if (e.type !== "pointerup") return;
        land(e);
      };
      /** What is dropped where the pointer is (`e`: the pointer's coming up, or a native drag's drop). */
      const land = (e: MouseEvent, data = dataOf(index)) => {
        const under = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
        // On a directory viewer, or on the backdrop (the pinboard) where no window is in the way.
        const onto = under?.closest<HTMLElement>('.window[data-kind="icons"]') ?? (under?.closest(".window") ? null : under?.closest<HTMLElement>("#pinboard"));
        // On the icon bar (while it may be edited, anywhere on it; otherwise not on an icon, which loads what is dropped on it):
        // what was dropped is asked to be put on the bar there (with nobody editing the bar, the Filer adds and runs it).
        if (under?.closest("#iconbar") && !data.startsWith("save:") && (this.#barEditing || !under.closest("#iconbar .icon"))) {
          const paths = data.split("\n").filter((path) => path.startsWith("/"));
          return paths.length ? this.#dropOnBar(e.clientX, paths, true) : undefined;
        }
        // A save box's icon dropped on another program's window, or its icon on the icon bar, hands the file to that program.
        const other = under?.closest<HTMLElement>(".window") ?? under?.closest<HTMLElement>("#iconbar .icon");
        if (data.startsWith("save:") && other && !other.matches('.window[data-kind="icons"]')) {
          const target = Number(other.dataset.window ?? other.dataset.icon);
          if (target !== id) this.#send({ type: "save-drop", id: target, icon: other.classList.contains("icon"), name: data.slice(5), from: id });
          return;
        }
        // Anything else dropped on a program's icon-bar icon, or on a window that is not a viewer, goes to its
        // owner, which decides what to do with it (as RISC OS applications load files dropped on their icons).
        if (!onto && other && !other.matches('.window[data-kind="icons"]') && !data.startsWith("save:")) {
          const target = Number(other.dataset.window ?? other.dataset.icon);
          // (On a canvas, where: desktop 0.28.0.)
          const box = other.querySelector("canvas")?.getBoundingClientRect(), unit = this.#unitOf(Number(other.dataset.window)), down = this.#unitOf(Number(other.dataset.window), true);
          const at = box ? { x: Math.round((e.clientX - box.left) / unit), y: Math.round((e.clientY - box.top) / down) } : {};
          if (target !== id) this.#send({ type: "item-drop", id: target, index: -1, data, from: id, shift: e.shiftKey, icon: other.classList.contains("icon"), ...at });
          return;
        }
        if (!onto) return;
        const dest = Number(onto.dataset.window);
        const over = indexAt(under);
        const pinboard = onto.id === "pinboard";
        // Dropped back where it came from: nothing has been asked for. (On the pinboard, that moves it.)
        if (dest === id && !pinboard && (over < 0 || over === index)) return;
        const box = onto.getBoundingClientRect();
        this.#send({
          // (A finger has no Shift: on a phone, where files go no further than a directory of the same viewer, it moves them.)
          type: "item-drop", id: dest, index: pinboard ? -1 : over, data, from: id, shift: e.shiftKey || (dest === id && !pinboard && this.#touch?.small === true && (e as PointerEvent).pointerType === "touch"),
          x: Math.round((e.clientX - box.left) / this.#scale - 48), y: Math.round((e.clientY - box.top) / this.#scale - 24),
        });
      };
      // Where a file may be dragged out to the computer, the drag is the browser's own (dragout.ts).
      if (this.#dragOut && !this.#touch?.small && this.#dragNative(item, index, dataOf, land)) return;
      // Escape abandons the drag.
      const escape = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        ghost?.remove();
        ghost = null;
        this.#root.classList.remove("dragging-items");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        window.removeEventListener("keydown", escape, true);
      };
      window.addEventListener("keydown", escape, true);
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", end);
      window.addEventListener("pointercancel", end);
    });
  }

  /**
   * An icon dragged by the browser's own drag, so that it may also be dropped on the computer (Chromium on Windows and
   * macOS: dragout.ts). Within the page it lands as the pointer drag does (`land`); the picture that follows the pointer
   * is the browser's, of the icon. Not a save box's icon (false: the pointer drag goes on).
   */
  #dragNative(item: HTMLElement, index: number, dataOf: (index: number) => string, land: (e: MouseEvent, data: string) => void): boolean {
    const out = this.#dragOut!, data = dataOf(index);
    if (!data || data.startsWith("save:")) return false;
    // (One file goes out; several icons, or a directory, are dragged within the desktop only.)
    const one = data.includes("\n") ? null : data;
    if (one) out.press(one);
    item.draggable = true;
    let started = false, ghost: HTMLElement | null = null;
    // The copy of the icon that follows the pointer is the page's, as in a pointer drag (the browser's picture is blank).
    const follow = (e: DragEvent) => {
      if (!ghost) return;
      ghost.style.visibility = "";
      ghost.style.left = `${e.clientX / this.#scale - 32}px`;
      ghost.style.top = `${e.clientY / this.#scale - 24}px`;
    };
    const over = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = e.shiftKey ? "move" : "copy";
      follow(e);
    };
    // (Off the page, the drag goes on over the computer's own windows: the page's copy is put away meanwhile.)
    const left = (e: DragEvent) => { if (!e.relatedTarget && ghost) ghost.style.visibility = "hidden"; };
    const dropped = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (ghost) land(e, data);
      finish();
    };
    // Escape abandons the drag (the browser's own drag ends with it too).
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") { ghost?.remove(); ghost = null; } };
    const start = (e: DragEvent) => {
      started = true;
      const dt = e.dataTransfer;
      if (!dt) return;
      dt.effectAllowed = "copyMove";
      dt.setData(OWN_DRAG, data);
      const url = one ? out.url(one) : null;
      if (url) dt.setData("DownloadURL", url);
      dt.setDragImage(out.blank, 0, 0);
      ghost = item.cloneNode(true) as HTMLElement;
      ghost.classList.add("dragging");
      ghost.draggable = false;
      this.#root.append(ghost);
      follow(e);
      // (A document window's frame would swallow the drag while it is over it, and the drop with it.)
      this.#root.classList.add("dragging-items");
      window.addEventListener("dragover", over, true);
      window.addEventListener("dragleave", left, true);
      window.addEventListener("drop", dropped, true);
      window.addEventListener("keydown", escape, true);
    };
    const finish = () => {
      item.draggable = false;
      ghost?.remove();
      ghost = null;
      item.removeEventListener("dragstart", start);
      item.removeEventListener("dragend", finish);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("dragover", over, true);
      window.removeEventListener("dragleave", left, true);
      window.removeEventListener("drop", dropped, true);
      window.removeEventListener("keydown", escape, true);
      this.#root.classList.remove("dragging-items");
      out.release();
    };
    // (The button let go with no drag: a click.)
    const up = () => { if (!started) finish(); };
    item.addEventListener("dragstart", start);
    item.addEventListener("dragend", finish);
    window.addEventListener("pointerup", up);
    return true;
  }

  /** A window of text the user can edit. Its owner sets the text and is told when it changes. */
  #openText(id: number, title: string): void {
    const el = this.#frame(id, title, "text", () => {});
    const content = el.querySelector<HTMLElement>(".content")!;
    const area = document.createElement("textarea");
    area.spellcheck = false;
    area.setAttribute("aria-label", title);
    content.append(area);
    // (Text set by its owner is no event and no change to the page's tree: the bars are told of it.)
    this.#open.set(id, { el, content, terminal: null, data: [], layer: new TextLayer(area, content), bars: this.#bars(el, area) });
    area.addEventListener("input", () => this.#send({ type: "text-changed", id, text: area.value }));
    // The owner is kept told where the selection (or the caret) is.
    let last = "";
    const selection = () => {
      const now = `${area.selectionStart},${area.selectionEnd}`;
      if (now === last) return;
      last = now;
      this.#send({ type: "text-selection", id, start: area.selectionStart, end: area.selectionEnd });
    };
    for (const type of ["select", "keyup", "pointerup", "input", "contextmenu"]) area.addEventListener(type, selection);
    // Function keys are the owner's shortcuts (F3 to save, and so on).
    area.addEventListener("keydown", (event) => {
      if (!/^F([1-9]|1[01])$/.test(event.key)) return;
      event.preventDefault();
      this.#send({ type: "key", id, key: `${event.ctrlKey ? "Ctrl+" : ""}${event.shiftKey ? "Shift+" : ""}${event.key}` });
    });
    // The menu button must not move the caret or drop the selection: the menu acts on them.
    area.addEventListener("mousedown", (event) => { if (event.button !== 0) event.preventDefault(); });
    // The menu button asks the owner for its menu.
    const menu = (event: MouseEvent) => {
      event.preventDefault();
      this.#menuAt = this.#at(event);
      this.#send({ type: "item-click", id, index: -1, button: 2, double: false });
    };
    area.addEventListener("contextmenu", menu);
    area.addEventListener("auxclick", (event) => { if (event.button === 1) menu(event); });
    this.#focus(id);
    area.focus();
  }

  /**
   * A window that shows a document: HTML its owner gives it, cleaned and shown in a frame
   * where nothing can run (see document.ts), or a framed site. Its links, scrolling,
   * selection and keys are heard from here: the frame's document is ours to listen to.
   */
  #openDocument(id: number, title: string): void {
    const el = this.#frame(id, title, "document", () => {});
    const content = el.querySelector<HTMLElement>(".content")!;
    const reader = document.createElement("iframe");
    reader.className = "reader";
    reader.setAttribute("sandbox", DOCUMENT_SANDBOX);
    reader.setAttribute("referrerpolicy", "no-referrer");
    reader.setAttribute("aria-label", title);
    startDocument(reader);
    content.append(reader);
    const win: Win = { el, content, terminal: null, data: [] };
    let loaded: (d: Document) => void = () => {};
    const ready = new Promise<Document>((resolve) => { loaded = resolve; });
    const at = () => reader.contentDocument?.scrollingElement ?? null;
    const update = this.#bars(el, reader, {
      size: () => at()?.scrollHeight ?? 0, view: () => at()?.clientHeight ?? 0, at: () => at()?.scrollTop ?? 0, to: (v) => { at()?.scrollTo(0, v); },
    });
    win.doc = { reader, site: null, ready, update, size: 16, font: "sans-serif", invert: false };
    this.#open.set(id, win);
    reader.addEventListener("load", () => {
      const d = reader.contentDocument;
      if (!d) return;
      adoptSheet(d, DOCUMENT_STYLE);
      this.#listenToDocument(id, win, d);
      loaded(d);
    }, { once: true });
    this.#focus(id);
  }

  /** What the user does in a document window's frame: links, the menu button, keys, selection, scrolling. */
  #listenToDocument(id: number, win: Win, d: Document): void {
    const view = d.defaultView!;
    const linkOf = (target: EventTarget | null) => (target instanceof view.Element ? target.closest<HTMLElement>("[data-href]") : null);
    const status = () => win.el.querySelector<HTMLElement>(":scope > .status");
    /** Where an event in the frame is, in the desktop's pixels. */
    const where = (event: MouseEvent) => {
      const box = (win.doc?.reader ?? win.content).getBoundingClientRect();
      return { x: (box.left + event.clientX * this.#scale) / this.#scale, y: (box.top + event.clientY * this.#scale) / this.#scale };
    };
    // (Events in the frame do not reach the page's own listeners: each is passed on here.)
    // (Where the pointer is, for the busy dots, in the page's pixels.)
    const pointerAt = (event: PointerEvent, down: boolean) => {
      const box = (win.doc?.reader ?? win.content).getBoundingClientRect();
      this.#pointerAt(box.left + event.clientX * this.#scale, box.top + event.clientY * this.#scale, down);
    };
    d.addEventListener("pointermove", (event) => pointerAt(event, false), { capture: true, passive: true });
    d.addEventListener("pointerdown", (event) => {
      pointerAt(event, true);
      if (event.isTrusted) this.#gestureAt = performance.now();
      if (this.#menu) this.#closeMenu();
      this.#focus(id);
    }, true);
    d.addEventListener("click", (event) => {
      const link = linkOf(event.target);
      if (!link || event.button !== 0) return;
      event.preventDefault();
      const to = link.dataset.href!;
      if (to.startsWith("#")) return this.#goToAnchor(d, to.slice(1));
      this.#send({ type: "document-link", id, url: to, ...(event.shiftKey ? { shift: true } : {}) });
    });
    const menu = (event: MouseEvent) => {
      event.preventDefault();
      this.#menuAt = where(event);
      this.#send({ type: "terminal-selection", id, text: d.getSelection()?.toString() ?? "" });
      const link = linkOf(event.target)?.dataset.href;
      this.#send({ type: "item-click", id, index: -1, button: 2, double: false, ...(link && !link.startsWith("#") ? { link } : {}) });
    };
    d.addEventListener("contextmenu", menu);
    d.addEventListener("auxclick", (event) => { if (event.button === 1) menu(event); });
    d.addEventListener("mousedown", (event) => { if (event.button === 1) event.preventDefault(); });
    // The link under the pointer shows in the status line while the pointer is on it.
    d.addEventListener("pointerover", (event) => {
      const line = status();
      const link = linkOf(event.target)?.dataset.href;
      if (link && !line) this.#setStatus(id, "");
      const now = status();
      if (now) statusWords(now, link ?? now.dataset.text ?? "");
      if (now) win.el.classList.toggle("has-status", now.textContent !== "");
    });
    // Leaving the frame altogether puts the owner's status back.
    d.addEventListener("pointerout", (event) => {
      if (event.relatedTarget) return;
      const now = status();
      if (!now || now.textContent === (now.dataset.text ?? "")) return;
      statusWords(now, now.dataset.text ?? "");
      win.el.classList.toggle("has-status", now.textContent !== "");
    });
    // Return on a link follows it; function keys, and keys with Ctrl, are the owner's shortcuts.
    d.addEventListener("keydown", (event) => {
      if (event.isTrusted) this.#gestureAt = performance.now();
      if ((this.#switch || event.code === "Backquote") && this.#switchKeyDown(event)) return;
      if (event.code === "Space" && this.#askKeyDown(event)) return;
      if (this.#askHolds(event)) return;
      if (event.key === "Escape" && this.#menu) return this.#closeMenu();
      if (event.key === "Enter" && linkOf(event.target)) { event.preventDefault(); return (linkOf(event.target) as HTMLElement).click(); }
      // (In its editor, Ctrl with X, V, Z or Y edits, as in a text window.)
      const edits = event.target === win.doc?.editor?.area ? ["a", "c", "x", "v", "z", "y"] : ["a", "c"];
      const ctrl = event.ctrlKey && event.key.length === 1 && !edits.includes(event.key.toLowerCase());
      const escape = event.key === "Escape" && !event.isComposing && event.target !== win.doc?.editor?.area;
      if (!/^F([1-9]|1[01])$/.test(event.key) && !ctrl && !escape) return;
      event.preventDefault();
      this.#send({ type: "key", id, key: `${event.ctrlKey ? "Ctrl+" : ""}${event.shiftKey && !ctrl ? "Shift+" : ""}${ctrl ? event.key.toLowerCase() : event.key}` });
    });
    d.addEventListener("keyup", (event) => { this.#askKeyUp(event); if (this.#switch || this.#switchUp) this.#switchKeyUp(event); });
    // What is selected is the owner's to know; copying puts it on the clipboard every program shares.
    let picked = "";
    d.addEventListener("selectionchange", () => {
      const text = d.getSelection()?.toString() ?? "";
      if (text === picked) return;
      picked = text;
      this.#send({ type: "terminal-selection", id, text });
    });
    d.addEventListener("copy", () => {
      const text = d.getSelection()?.toString() ?? "";
      if (!text) return;
      this.#clip = text;
      this.#clipOurs = false;
      this.#send({ type: "clipboard", text });
    });
    let due = false;
    view.addEventListener("scroll", () => {
      win.doc?.update();
      if (due) return;
      due = true;
      setTimeout(() => { due = false; this.#send({ type: "document-scroll", id, y: d.scrollingElement?.scrollTop ?? 0 }); }, 150);
    });
  }

  #goToAnchor(d: Document, name: string): void {
    let decoded = name;
    try { decoded = decodeURIComponent(name); } catch { /* as it is */ }
    (d.getElementById(decoded) ?? d.getElementById(name))?.scrollIntoView({ block: "start" });
  }

  /** Shows cleaned HTML in a document window (and takes away a framed site, if one was shown). */
  async #setDocument(id: number, html: string, base: string, at: string): Promise<void> {
    const win = this.#open.get(id);
    const doc = win?.doc;
    if (!doc) return;
    const d = await doc.ready;
    if (!this.#open.has(id)) return;
    this.#unframe(win);
    // (Its editor is not the document's: it is taken out, and put back where the new document has its place.)
    const editor = doc.editor;
    const held = editor && d.activeElement === editor.area ? [editor.area.selectionStart, editor.area.selectionEnd, editor.area.scrollLeft] as const : null;
    const was = editor?.host.isConnected === true;
    editor?.host.remove();
    cleanInto(d, html, base);
    this.#placeEditor(d, doc);
    if (editor?.host.isConnected && held) {
      editor.area.focus({ preventScroll: true });
      editor.area.setSelectionRange(held[0], held[1]);
      editor.area.scrollLeft = held[2];
    } else if (editor?.host.isConnected && !was && this.#focused === id) {
      // (An editor whose place has only now come: it is where the user types next.)
      editor.area.focus({ preventScroll: true });
    }
    this.#styleDocument(d, doc);
    // The same as text, for screen readers and tests.
    win.el.querySelector(".window-text")!.textContent = d.body.innerText;
    const scroller = d.scrollingElement;
    if (at.startsWith("#")) this.#goToAnchor(d, at.slice(1));
    else scroller?.scrollTo(0, Number(at) || 0);
    this.#send({ type: "document-scroll", id, y: scroller?.scrollTop ?? 0 });
    requestAnimationFrame(doc.update);
  }

  /** The text area a text command is for: a text window's, or a document window's editor. */
  #areaOf(id: number): HTMLTextAreaElement | null {
    const win = this.#open.get(id);
    return win?.doc?.editor?.area ?? win?.content.querySelector("textarea") ?? null;
  }

  /** Puts a document's editor in place of the element it stands for, if the document has that element. */
  #placeEditor(d: Document, doc: DocumentState): void {
    const editor = doc.editor;
    if (!editor) return;
    const stood = d.getElementById(editor.at);
    if (!stood) { editor.host.remove(); return; }
    stood.hidden = true;
    stood.after(editor.host);
    editor.fit();
  }

  /**
   * A document window's editor (edit-in-document, desktop 0.41.0): a text area in the frame's document, in place of the
   * element whose id is `at`, as tall as its text; "" takes it away. It is made here by DOM calls, never from the
   * owner's HTML (the cleaner still drops every form control), its text is set and read as text, and what the user does
   * in it is told as a text window's is: text-changed, text-selection and keys. Nothing can run in the frame, so its
   * listeners are the page's own, as the frame's others are.
   */
  async #editDocument(id: number, at: string, text: string, language: string): Promise<void> {
    const win = this.#open.get(id);
    const doc = win?.doc;
    if (!win || !doc) return;
    const d = await doc.ready;
    if (!this.#open.has(id)) return;
    if (doc.editor) {
      const stood = d.getElementById(doc.editor.at);
      if (stood) stood.hidden = false;
      doc.editor.host.remove();
      delete doc.editor;
    }
    if (!at) {
      // (The keyboard stays with the window: its function keys are still its owner's.)
      if (this.#focused === id) doc.reader.contentWindow?.focus();
      return void requestAnimationFrame(doc.update);
    }
    const host = d.createElement("div");
    host.className = "editor";
    const area = d.createElement("textarea");
    area.spellcheck = false;
    area.wrap = "off";
    area.setAttribute("aria-label", "Cell");
    area.value = text;
    host.append(area);
    const layer = new TextLayer(area, host);
    layer.setLanguage(language);
    const fit = () => {
      const lines = area.value.split("\n").length;
      // (A line too long to show has a scroll bar across, which takes a line's room.)
      area.style.height = `calc(${lines} * 1.5em + 16px)`;
      if (area.scrollWidth > area.clientWidth) area.style.height = `calc(${lines + 1} * 1.5em + 16px)`;
      doc.update();
    };
    /** Typed as the browser's own editing command, so that it is a step of the text area's undo. */
    const type = (typed: string) => { if (!d.execCommand("insertText", false, typed)) { area.setRangeText(typed, area.selectionStart, area.selectionEnd, "end"); area.dispatchEvent(new Event("input")); } };
    area.addEventListener("input", () => {
      fit();
      // (What a resume makes the editor again with.)
      const kept = this.#records.get(id)?.get("document-editor") as { text?: string } | undefined;
      if (kept) kept.text = area.value;
      this.#send({ type: "text-changed", id, text: area.value });
    });
    let last = "";
    const selection = () => {
      const now = `${area.selectionStart},${area.selectionEnd}`;
      if (now === last) return;
      last = now;
      this.#send({ type: "text-selection", id, start: area.selectionStart, end: area.selectionEnd });
    };
    for (const kind of ["select", "keyup", "pointerup", "input", "contextmenu"]) area.addEventListener(kind, selection);
    area.addEventListener("keydown", (event) => {
      if (event.altKey || event.metaKey || this.#menu) return;
      const key = event.key === "Enter" && event.ctrlKey ? "Ctrl+Enter" : event.key === "Enter" && event.shiftKey ? "Shift+Enter"
        : event.key === "Escape" && !event.ctrlKey && !event.shiftKey ? "Escape" : event.key === "Tab" && !event.ctrlKey ? "Tab" : "";
      if (!key) return;
      event.preventDefault();
      if (key === "Tab") {
        if (event.shiftKey) return;
        // After a name, Tab is the owner's (to complete it); anywhere else it indents to the next fourth column.
        const before = area.value.slice(area.value.lastIndexOf("\n", area.selectionStart - 1) + 1, area.selectionStart);
        if (area.selectionStart !== area.selectionEnd || !/\S$/.test(before)) return type(" ".repeat(4 - (before.length % 4)));
      }
      selection();
      this.#send({ type: "key", id, key });
    });
    // Cut and copy fill the clipboard every program shares, and paste takes from it, as in a text window.
    const copied = () => {
      const cut = area.value.slice(area.selectionStart, area.selectionEnd);
      if (!cut) return;
      this.#clip = cut;
      this.#clipOurs = false;
      this.#send({ type: "clipboard", text: cut });
    };
    area.addEventListener("copy", copied);
    area.addEventListener("cut", copied);
    area.addEventListener("paste", (event) => { if (this.#clipOurs) { event.preventDefault(); type(this.#clip); } });
    // The menu button must not move the caret or drop the selection: the menu acts on them.
    area.addEventListener("mousedown", (event) => { if (event.button !== 0) event.preventDefault(); });
    doc.editor = { at, host, area, layer, fit };
    this.#placeEditor(d, doc);
    if (this.#focused === id && host.isConnected) area.focus();
  }

  #styleDocument(d: Document, doc: DocumentState): void {
    d.documentElement.style.fontSize = `${doc.size}px`;
    d.documentElement.style.setProperty("--font", doc.font === "monospace" ? "ui-monospace, Menlo, Consolas, monospace" : doc.font);
    d.documentElement.classList.toggle("inverted", doc.invert);
    requestAnimationFrame(doc.update);
  }

  /**
   * Frames a site, as the browser itself renders it. Its frame is sandboxed with an opaque
   * origin (so that even a redirect to the desktop's own origin cannot reach it) and is
   * credentialless where the browser can do that (without, a cross-origin isolated page can
   * frame only sites that send isolation headers of their own: Firefox). The owner hears
   * whether it showed: "loaded" when the frame says so, which a site that refused also does
   * in Chromium (a guess, then); "refused" when nothing arrives.
   */
  #frameSite(id: number, url: string): void {
    const win = this.#open.get(id);
    const doc = win?.doc;
    if (!win || !doc) return;
    let href: URL | null = null;
    try { href = new URL(url); } catch { /* not a web address */ }
    const tell = (state: "loaded" | "refused", certain: boolean) => this.#send({ type: "frame-state", id, state, certain });
    // (Never the desktop's own origin, nor anything but the web.)
    if (!href || !["http:", "https:"].includes(href.protocol) || href.origin === location.origin) return tell("refused", true);
    this.#unframe(win);
    const site = document.createElement("iframe");
    site.className = "site";
    site.setAttribute("sandbox", SITE_SANDBOX);
    site.setAttribute("referrerpolicy", "no-referrer");
    site.setAttribute("allow", "");
    if (CREDENTIALLESS) (site as HTMLIFrameElement & { credentialless: boolean }).credentialless = true;
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; tell("refused", !CREDENTIALLESS); } }, CREDENTIALLESS ? 20_000 : 8000);
    site.addEventListener("load", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tell("loaded", false);
    }, { once: true });
    site.src = href.href;
    doc.site = site;
    win.el.classList.add("framed");
    win.content.append(site);
    win.el.querySelector(".window-text")!.textContent = "";
  }

  #unframe(win: Win): void {
    if (!win.doc?.site) return;
    win.doc.site.remove();
    win.doc.site = null;
    win.el.classList.remove("framed");
  }

  /**
   * Files dropped on the page from the user's computer: brought in as a set of HostFS's, and
   * dropped where they fell as if dragged there from a viewer: on a viewer (on one of its items, or none), on
   * another window or an icon of the icon bar (its owner decides), or on the backdrop (the pinboard). Not on the
   * bar between icons, nor while the console is shown.
   */
  #dropFromHost(e: DragEvent): void {
    if (document.body.dataset.view !== "desktop" || !e.dataTransfer) return;
    const under = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
    const viewer = under?.closest<HTMLElement>('.window[data-kind="icons"]');
    const other = viewer ?? under?.closest<HTMLElement>(".window") ?? under?.closest<HTMLElement>("#iconbar .icon");
    const pinboard = other || under?.closest("#iconbar") ? null : this.#root.querySelector<HTMLElement>("#pinboard");
    const target = other ?? pinboard;
    if (!target) return;
    const id = Number(target.dataset.window ?? target.dataset.icon);
    const index = viewer ? Number(under?.closest<HTMLElement>(".item")?.dataset.index ?? -1) : -1;
    const box = target.getBoundingClientRect();
    const at = { x: Math.round((e.clientX - box.left) / this.#scale - 48), y: Math.round((e.clientY - box.top) / this.#scale - 24) };
    const icon = target.classList.contains("icon");
    void this.#host.grab(e.dataTransfer).then((entries) => {
      const paths = this.#host.bring(entries);
      if (paths.length) this.#send({ type: "item-drop", id, index, data: paths.join("\n"), from: 0, shift: false, icon, ...(pinboard ? at : {}) });
    });
  }

  /**
   * Opens a web address in a new tab of the browser. Straight away only when the user has just
   * pressed something (the Wimp says the program was acted on, and the browser agrees that it
   * was a real press, and recent); otherwise a box shows the address and the user decides,
   * and it is their press of Open that opens it.
   */
  #openUrl(url: string, gesture: boolean): void {
    let href: string;
    try {
      const u = new URL(url);
      if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) return;
      href = u.href;
    } catch { return; }
    const open = () => { window.open(href, "_blank", "noopener,noreferrer"); };
    const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
    if (gesture && (activation?.isActive ?? true) && performance.now() - this.#gestureAt < GESTURE_MS) {
      this.#gestureAt = -Infinity;
      return open();
    }
    // (Cancel is the default, the button Return presses: a program cannot time its request to
    // meet a Return the user meant for something else.)
    const id = this.#nextLocal--;
    this.#openBox(id, "Open in a browser tab", `A program asks to open this address in a new tab of your browser:\n\n${href}`, null, ["Open", "Cancel"], (index) => { if (index === 0) open(); });
    this.#open.get(id)?.el.classList.add("ask-open");
    this.#setOwner(id, ASKS);
  }

  /** A save box: a file's icon to drag to a directory viewer, over a name the user can change. */
  #openSave(id: number, title: string, name: string, sprite: string): void {
    const el = this.#frame(id, title, "save", () => {});
    const content = el.querySelector<HTMLElement>(".content")!;
    content.replaceChildren(
      element("div", "item", { "data-index": "0", title: "Drag to a directory to save" }, spriteOf(sprite)),
      element("div", "save-name", {}, element("input", "", { type: "text", "aria-label": "File name", spellcheck: "false" }), element("button", "", { type: "button" }, "OK")),
    );
    const input = content.querySelector("input")!;
    input.value = name;
    // OK saves to what is typed: a whole path, or a name for the owner to place.
    const ok = () => this.#send({ type: "save-typed", id, name: input.value.trim() || name });
    content.querySelector("button")!.addEventListener("click", ok);
    input.addEventListener("keydown", (event) => { if (event.key === "Enter") ok(); });
    this.#open.set(id, { el, content, terminal: null, data: [] });
    // A name is one path component; an empty one falls back to what was offered.
    // (Dragged, only the name matters: the directory comes from where it is dropped.)
    this.#dragItems(content, id, () => `save:${input.value.trim().split("/").pop() || name.split("/").pop()}`);
    this.#focus(id);
    // The caret goes to the name, as RISC OS puts it, with the name selected so that typing replaces it.
    input.focus({ preventScroll: true });
    input.select();
  }

  #setItems(id: number, items: { name: string; sprite: string; data: string; detail: string; x: number; y: number }[]): void {
    const win = this.#open.get(id);
    const pinboard = win?.el.dataset.kind === "pinboard";
    if (!win || (win.el.dataset.kind !== "icons" && !pinboard)) return;
    /** An item's look: its sprite and emblems, name, detail and place. */
    const dress = (el: HTMLElement, it: (typeof items)[number]) => {
      // (A sprite's name may be followed by a tab and an emblem to put on it: "link" marks a symbolic link.)
      const [sprite = "", ...emblems] = it.sprite.split("\t");
      if (el.dataset.sprite !== sprite || !el.firstElementChild) {
        el.dataset.sprite = sprite;
        // (What it is, for a theme that colours names by kind.)
        el.dataset.kind = kindOfSprite(sprite);
        el.replaceChildren(spriteOf(sprite), document.createElement("span"), document.createElement("small"));
      }
      el.classList.toggle("link", emblems.includes("link"));
      // ("mount:<kind>": a directory where the user's storage is mounted, for interactive help.)
      const mount = emblems.find((e) => e.startsWith("mount:"));
      if (mount) el.dataset.mount = mount.slice(6); else delete el.dataset.mount;
      // ("cut": cut to the clipboard and waiting to be pasted, shown dimmed.)
      el.classList.toggle("cut", emblems.includes("cut"));
      const name = el.querySelector("span")!, detail = el.querySelector("small")!;
      if (name.textContent !== it.name) name.textContent = it.name;
      if (detail.textContent !== it.detail) detail.textContent = it.detail;
      if (pinboard) { el.style.left = `${Math.max(0, it.x)}px`; el.style.top = `${Math.max(0, it.y)}px`; }
    };
    // The same items as before, in the same order (by what each stands for), are changed where they are: a directory
    // drawn open or shut, a thumbnail, keeps the selection and a click in progress (the Filer keeps its selection too).
    const shown = win.content.querySelectorAll<HTMLElement>(":scope > .item");
    if (items.length > 0 && shown.length === items.length && win.data.length === items.length && items.every((it, i) => it.data === win.data[i])) {
      items.forEach((it, i) => dress(shown[i]!, it));
      return;
    }
    win.data = items.map((i) => i.data);
    win.selected = new Set();
    win.content.replaceChildren(...items.map((it, index) => {
      const el = document.createElement("button");
      el.type = "button";
      el.className = "item";
      el.dataset.index = String(index);
      dress(el, it);
      return el;
    }));
    // The same as text, for screen readers and tests.
    const text = win.el.querySelector(".window-text");
    if (text) text.textContent = items.map((i) => i.name).join("\n");
    if (!pinboard) this.#ahead.shown(id, win.el, win.content);
    if (!pinboard && !win.sized) { win.sized = true; this.#firstSize(id, win, items.length); }
  }

  /** The folder a directory viewer in a window of its own shows (its help is the whole path); null for any other window, and for a tab. */
  #viewerPath(id: number): string | null {
    const win = this.#open.get(id), path = win?.el.dataset.help;
    return win?.el.dataset.kind === "icons" && !win.group && path?.startsWith("/") ? path : null;
  }

  /**
   * A new viewer of a folder whose viewer the user has sized opens at that size, in place of its first size: no larger
   * than the desktop (what is remembered stays as it is), and moved up or left if it would not be all on it. `goes`: a
   * viewer that is open goes to another folder (filer.resize); one whose folder has no size of its own stays as it is.
   */
  #keptSize(id: number, win: Win, goes = false): void {
    const path = this.#viewerPath(id), { el, content } = win;
    if (path === null || this.#touch?.small || (content.style.height !== "" && !goes) || el.hidden || this.#full.fills(id)) return;
    const size = viewerSize(path, true);
    if (!size) return;
    win.sized = true;
    this.#was.delete(id);
    const now = getComputedStyle(content), room = { w: this.#windows.clientWidth, h: this.#windows.clientHeight };
    const extra = { w: el.offsetWidth - parseFloat(now.width), h: el.offsetHeight - parseFloat(now.height) };
    content.style.width = `${Math.max(MIN_WIDTH, Math.min(size.w, room.w - extra.w))}px`;
    content.style.height = `${Math.max(MIN_HEIGHT, Math.min(size.h, room.h - extra.h))}px`;
    el.style.left = `${Math.max(0, Math.min(el.offsetLeft, room.w - el.offsetWidth))}px`;
    el.style.top = `${Math.max(0, Math.min(el.offsetTop, room.h - el.offsetHeight))}px`;
    requestAnimationFrame(() => { this.#resizers.get(id)?.(); this.#changed(id); });
  }

  /**
   * A viewer's first size: as tall as its items need, when the desktop has the room below where it opened (as RISC OS's
   * Filer opens a directory). Only when nothing has sized it (a tab's frame, a session's place), and it is not asked
   * of a directory too large to fit any screen, whose opening so costs nothing: such a viewer opens as it always did.
   */
  #firstSize(id: number, win: Win, count: number): void {
    const { el, content } = win;
    if (count === 0 || count > 256 || win.group || content.style.height !== "" || el.hidden) return;
    const more = content.scrollHeight - content.clientHeight;
    if (more <= 0 || el.offsetTop + el.offsetHeight + more > this.#windows.clientHeight) return;
    content.style.height = `${parseFloat(getComputedStyle(content).height) + more}px`;
    requestAnimationFrame(() => { this.#resizers.get(id)?.(); this.#changed(id); });
  }

  #setRows(id: number, rows: { label: string; value: string; bar: number; heading: boolean; extra: string }[]): void {
    const win = this.#open.get(id);
    if (!win || win.el.dataset.kind !== "table") return;
    // The narrow column before the values is there only if some row has something for it.
    const extras = rows.some((r) => r.extra);
    win.content.classList.toggle("extras", extras);
    win.content.replaceChildren(...rows.map((r, index) => {
      const el = document.createElement("div");
      // (A bar of -2: no bar, and the row greyed and struck through, as an unplugged module is.)
      el.className = r.heading ? "row heading" : r.bar === -2 ? "row struck" : "row";
      el.dataset.index = String(index);
      const label = document.createElement("span");
      label.textContent = r.label;
      const value = document.createElement("span");
      value.className = "value";
      value.textContent = r.value;
      const bar = document.createElement("span");
      bar.className = "bar";
      if (r.bar >= 0) {
        // (Its width by the CSSOM: the page's policy allows no style attribute from markup.)
        const fill = document.createElement("i");
        fill.style.width = `${Math.min(100, Math.max(1, r.bar))}%`;
        bar.append(fill);
      }
      el.append(label, value, bar);
      if (extras) {
        const extra = document.createElement("span");
        extra.className = "extra";
        extra.textContent = r.extra;
        label.after(extra);
      }
      return el;
    }));
    win.el.querySelector(".window-text")!.textContent = rows.map((r) => [r.label, r.extra, r.value].filter(Boolean).join("  ")).join("\n");
  }

  /**
   * A drag out of a canvas (desktop 0.28.0), started by its owner while a button is held: its picture follows the pointer, and
   * where it is let go is told as a save box's icon's drop is (a viewer: item-drop "save:"; another program: save-drop), or,
   * anywhere else, as a save-drop the Wimp module turns into an item-sent without a path. Something is always told.
   */
  #dragCanvas(id: number, width: number, height: number, rgba: Uint8Array, name: string): void {
    const ghost = document.createElement("canvas");
    ghost.width = width;
    ghost.height = height;
    ghost.className = "item dragging";
    ghost.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    const follow = (e: PointerEvent) => Object.assign(ghost.style, { left: `${e.clientX / this.#scale - width / 2}px`, top: `${e.clientY / this.#scale - height / 2}px` });
    const end = (e: PointerEvent | null) => {
      window.removeEventListener("pointermove", follow, true);
      window.removeEventListener("pointerup", end, true);
      window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("keydown", escape, true);
      ghost.remove();
      this.#root.classList.remove("dragging-items");
      const under = e ? document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null : null;
      const viewer = under?.closest<HTMLElement>('.window[data-kind="icons"]');
      if (viewer) return this.#send({ type: "item-drop", id: Number(viewer.dataset.window), index: Number(under?.closest<HTMLElement>(".item")?.dataset.index ?? -1), data: `save:${name}`, from: id });
      const other = under?.closest<HTMLElement>(".window") ?? under?.closest<HTMLElement>("#iconbar .icon");
      const box = (other?.querySelector("canvas") ?? other)?.getBoundingClientRect(), unit = this.#unitOf(Number(other?.dataset.window)), down = this.#unitOf(Number(other?.dataset.window), true);
      const at = e && box ? { x: Math.round((e.clientX - box.left) / unit), y: Math.round((e.clientY - box.top) / down) } : {};
      this.#send({ type: "save-drop", id: Number(other?.dataset.window ?? other?.dataset.icon ?? 0), icon: other?.classList.contains("icon") === true, name, from: id, ...at });
    };
    const cancel = () => end(null);
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") end(null); };
    if (!this.#live.get(id)?.held) return end(null);
    this.#root.append(ghost);
    this.#root.classList.add("dragging-items");
    window.addEventListener("pointermove", follow, true);
    window.addEventListener("pointerup", end, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("keydown", escape, true);
  }

  /** The icon of a save box in a menu is dragged: dropped on a directory viewer, the menu's owner is told where. */
  #dragMenuSave(item: HTMLElement, index: number, nameOf: () => string): void {
    item.addEventListener("pointerdown", (down) => {
      if (down.button !== 0) return;
      down.preventDefault();
      let ghost: HTMLElement | null = null;
      const onMove = (e: PointerEvent) => {
        if (!ghost && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 6) return;
        if (!ghost) {
          ghost = item.cloneNode(true) as HTMLElement;
          ghost.classList.add("dragging");
          this.#root.append(ghost);
          this.#root.classList.add("dragging-items");
        }
        ghost.style.left = `${e.clientX / this.#scale - 32}px`;
        ghost.style.top = `${e.clientY / this.#scale - 24}px`;
      };
      const end = (e: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        this.#root.classList.remove("dragging-items");
        if (!ghost) return;
        ghost.remove();
        if (e.type !== "pointerup") return;
        const under = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
        const onto = under?.closest<HTMLElement>('.window[data-kind="icons"]');
        // (On a viewer: saved there. On another program's window, or its icon on the icon bar: handed to it.)
        const other = onto ?? under?.closest<HTMLElement>(".window") ?? under?.closest<HTMLElement>("#iconbar .icon");
        if (!other) return;
        const over = onto ? Number(under?.closest<HTMLElement>(".item")?.dataset.index ?? -1) : -1;
        const name = nameOf();
        this.#closeMenu();
        this.#send({ type: "menu-drop", index, id: Number(other.dataset.window ?? other.dataset.icon), over, name, ...(other.classList.contains("icon") ? { icon: true } : {}) });
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", end);
      window.addEventListener("pointercancel", end);
    });
  }

  #showMenu(title: string, entries: { text: string; info: string[]; parent: number; disabled: boolean; field: string | null; ticked: boolean; keys: string; separator: boolean }[]): void {
    // (Not over a system window asking a secret that has the keyboard, unless the user has just pressed somewhere else
    // for it: a program cannot lay a menu over that window's mark of its own accord. ADR 0135.)
    const from = this.#menuFrom;
    this.#menuFrom = null;
    if (this.#focused !== null && this.#askingSecret(this.#focused) && from !== this.#ownerWho.get(this.#focused) && (performance.now() - this.#pressAt > 1500 || this.#pressIn === this.#open.get(this.#focused)?.el)) return;
    this.#closeMenu();
    // While the bar may be edited, the menu of an icon the layout lists gains Remove, which is the screen's own entry.
    const remove = this.#barMenu && performance.now() - this.#barMenu.at < 3000 ? this.#barMenu.entry : null;
    this.#barMenu = null;
    if (remove !== null) {
      const last = entries.findLast((entry) => entry.parent < 0);
      if (last) last.separator = true;
      entries = [...entries, { text: "Remove from icon bar", info: [], parent: -1, disabled: false, field: null, ticked: false, keys: "", separator: false }];
    }
    // (`keep`: with Ctrl held the menu stays up, as RISC OS's adjust button left it.)
    const choose = (index: number, text?: string, keep = false) => {
      if (!keep || (remove !== null && index === entries.length - 1)) this.#closeMenu();
      if (remove !== null && index === entries.length - 1) return this.#editBar((layout) => { for (const side of [layout.left, layout.right]) if (side.includes(remove)) side.splice(side.indexOf(remove), 1); });
      this.#send({ type: "menu-choice", index, ...(text === undefined ? {} : { text }), ...(keep ? { keep } : {}) });
    };
    /** One menu: a title band, then the entries that sit under `parent`. Submenus open beside their entry. */
    const panel = (heading: string, parent: number): HTMLElement => {
      const menu = document.createElement("div");
      menu.className = "menu-panel";
      menu.setAttribute("role", "menu");
      const head = document.createElement("div");
      head.className = "menu-title";
      head.textContent = heading;
      menu.append(head);
      entries.forEach((entry, index) => {
        if (entry.parent !== parent) return;
        if (entry.field !== null && entry.info.length > 0) {
          // A save box in the menu, as RISC OS's "Copy as": the object's icon over its name. Return or OK
          // chooses it with the name; the icon dragged to a directory viewer chooses it with the path there.
          const [boxTitle = heading, sprite = "file", ...emblems] = entry.info[0]!.split("\t");
          head.textContent = boxTitle;
          const box = document.createElement("div");
          box.className = "menu-save";
          box.append(
            element("div", "item", { title: "Drag to a directory" }, spriteOf(sprite)),
            element("div", "save-name", {}, element("input", "", { type: "text", spellcheck: "false" }), element("button", "", { type: "button" }, "OK")),
          );
          // (What is being made is a link: its icon is marked as a link's is in a viewer.)
          if (emblems.includes("link")) box.querySelector(".item")!.classList.add("link");
          const input = box.querySelector("input")!;
          input.value = entry.field;
          input.setAttribute("aria-label", boxTitle);
          const named = () => input.value.trim() || entry.field!;
          input.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); choose(index, named()); } });
          box.querySelector("button")!.addEventListener("click", (event) => { event.stopPropagation(); choose(index, named()); });
          box.addEventListener("click", (event) => event.stopPropagation());
          this.#dragMenuSave(box.querySelector<HTMLElement>(".item")!, index, () => named().split("/").pop()!);
          menu.append(box);
          return;
        }
        if (entry.field !== null) {
          // A place to type: Return chooses it.
          const input = document.createElement("input");
          input.type = "text";
          input.spellcheck = false;
          input.value = entry.field;
          input.setAttribute("aria-label", heading);
          // (The key is used up: whatever has the keyboard next is not sent a Return.)
          input.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); choose(index, input.value); } });
          menu.append(input);
          return;
        }
        // (Not a button: an entry may hold a submenu, and buttons cannot hold other controls.)
        const el = document.createElement("div");
        el.className = "entry";
        el.dataset.text = entry.text;
        el.tabIndex = entry.disabled ? -1 : 0;
        el.setAttribute("role", "menuitem");
        el.textContent = entry.text;
        if (entry.disabled) { el.classList.add("disabled"); el.setAttribute("aria-disabled", "true"); }
        if (entry.ticked) { el.classList.add("ticked"); el.setAttribute("aria-checked", "true"); }
        if (entry.separator) el.classList.add("separator");
        if (entry.keys) {
          const keys = document.createElement("kbd");
          keys.textContent = entry.keys;
          el.append(keys);
        }
        // Moving onto an entry puts away whatever another entry of this menu had opened (a
        // submenu kept open by a click, or by the caret being in its field).
        el.addEventListener("pointerenter", () => {
          // (Not while the way to an open submenu crosses this entry: #aim, which asks again when it lets go.)
          if (menu.classList.contains("holding")) return;
          for (const other of menu.querySelectorAll<HTMLElement>(":scope > .entry.leads")) {
            if (other === el) continue;
            other.classList.remove("open");
            if (other.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
          }
        });
        const leads = entries.some((e) => e.parent === index);
        if (leads || entry.info.length > 0) {
          // An entry that leads somewhere: an arrow, and what it leads to while the pointer is on it.
          el.classList.add("leads");
          if (leads) el.append(panel(entry.text.replace(/ '.*'$/, ""), index));
          else {
            const box = document.createElement("div");
            box.className = "menu-info";
            box.setAttribute("role", "dialog");
            // An info box as RISC OS laid them out: a title bar, perhaps a sprite, then labels
            // down the left with each value in a display field beside it.
            const [heading = "", sprite] = (entry.info[0] ?? "").split("\t");
            const top = document.createElement("p");
            top.className = "menu-title";
            top.textContent = heading;
            const rows = document.createElement("div");
            rows.className = "info-rows";
            if (sprite) rows.append(spriteOf(sprite));
            for (const line of entry.info.slice(1)) {
              const row = document.createElement("p");
              const m = /^([^:]{1,24}): (.*)$/.exec(line);
              // (A row with nothing to say is left out.)
              if (/^[^:]{1,24}:\s*$/.test(line)) continue;
              const value = document.createElement("span");
              value.className = "display";
              // (A value may be a picture: its words, a tab, a sprite's name. The words stay for readers.)
              const [words = "", picture, how] = (m ? m[2]! : line).split("\t");
              value.textContent = words;
              // ("beside": a small picture before the words, as a file's icon before its type.)
              // ("link": the words a link, opened in a new tab, to one of the page's own files (a path from the root, such
              // as What's new's /changelog.html#1.3): never an address elsewhere, which a program asks for by open-url.)
              if (picture && how === "link") {
                const href = /^\/(?!\/)[\w./-]*(#[\w.-]*)?$/.test(picture) ? new URL(picture, location.origin) : null;
                if (href && href.origin === location.origin) {
                  const a = document.createElement("a");
                  a.href = href.href;
                  a.target = "_blank";
                  a.rel = "noopener noreferrer";
                  a.textContent = words;
                  value.replaceChildren(a);
                }
              } else if (picture && how === "beside") {
                value.classList.add("with-icon");
                value.replaceChildren(spriteOf(picture), element("span", "", {}, words));
              } else if (picture) {
                value.classList.add("pictured");
                value.replaceChildren(element("span", "", {}, words), spriteOf(picture));
              }
              if (m) { const label = document.createElement("b"); label.textContent = `${m[1]}:`; row.append(label, " "); }
              row.append(value);
              rows.append(row);
            }
            box.append(top, rows);
            el.append(box);
          }
          // What it leads to is kept on the screen: moved up if it would run off the bottom, and
          // opened on the other side if it would run off the left or the right.
          const place = () => {
            const led = el.querySelector<HTMLElement>(":scope > .menu-panel, :scope > .menu-info");
            // (On a phone, and in a menu a tablet has no room for, a submenu opens within its menu, page.css, which is moved up to hold it.)
            if (this.#menu?.hasAttribute("data-within")) { menuFits(menu); return; }
            if (!led || led.offsetParent === null) return;
            Object.assign(led.style, { top: "", left: "", right: "" });
            const edge = this.#root.getBoundingClientRect();
            let box = led.getBoundingClientRect();
            if (box.right > edge.right) Object.assign(led.style, { left: "auto", right: "100%" });
            else if (box.left < edge.left) Object.assign(led.style, { left: "100%", right: "auto" });
            box = led.getBoundingClientRect();
            const over = Math.min(box.bottom - edge.bottom, box.top - edge.top);
            if (over > 0) led.style.top = `${-1 - over / this.#scale}px`;
          };
          el.addEventListener("pointerenter", () => requestAnimationFrame(place));
          el.addEventListener("click", () => requestAnimationFrame(place));
          // Opening a submenu puts the caret in its field, if it has one.
          el.addEventListener("pointerenter", () => { const field = el.querySelector<HTMLInputElement>(":scope > .menu-panel > input"); field?.focus(); field?.select(); });
          // (With "click to open submenu" chosen, a click opens it and it stays open.)
          el.addEventListener("click", (event) => { event.stopPropagation(); if (event.target === el) el.classList.toggle("open"); });
        } else if (!entry.disabled) {
          el.addEventListener("click", (event) => {
            event.stopPropagation();
            choose(index, undefined, event.ctrlKey);
          });
        }
        menu.append(el);
      });
      return menu;
    };
    const menu = panel(title, -1);
    menu.classList.add("menu");
    this.#aim(menu);
    // (A press on a menu leaves the keyboard where it was, with the window the menu is for, unless it is in a field: so
    // a choice is not the window losing the keyboard, and typing goes on there after it.)
    menu.addEventListener("mousedown", (event) => { if (!(event.target as HTMLElement).closest("input")) event.preventDefault(); });
    this.#root.append(menu);
    // (A phone's menu is no taller than the screen and holds its submenus: page.css. So is a tablet's that would not fit.)
    const row = menu.querySelector<HTMLElement>(".entry")?.offsetHeight ?? 0, high = this.#root.clientHeight;
    menu.toggleAttribute("data-within", !!this.#touch?.coarse && (this.#touch.small || menu.offsetHeight > high || [...menu.querySelectorAll(".menu-panel")].some((p) => p.childElementCount * row > high)));
    // Where the button was pressed, moved in if it would run off the screen.
    // A menu from the icon bar sits above the bar, as on RISC OS.
    const floor = this.#menuAt.y > this.#windows.clientHeight ? this.#windows.clientHeight - 4 : this.#root.clientHeight;
    menu.style.left = `${Math.max(0, Math.min(this.#menuAt.x, this.#root.clientWidth - menu.offsetWidth))}px`;
    menu.style.top = `${Math.max(0, Math.min(this.#menuAt.y, floor - menu.offsetHeight))}px`;
    if (!menu.hasAttribute("data-within")) this.#sides(menu);
    this.#menu = menu;
  }

  /** On which side each submenu (or box of information) opens: the right, or the left where it would run off the screen and there is more of it on the left. */
  #sides(menu: HTMLElement): void {
    const edge = this.#root.getBoundingClientRect();
    menu.classList.add("measured");
    // (From the outermost in, so that each is measured where those around it put it.)
    for (const child of menu.querySelectorAll<HTMLElement>(".entry.leads > :is(.menu-panel, .menu-info)")) {
      const by = child.parentElement!, over = child.getBoundingClientRect().right - edge.right;
      if (over <= 0) continue;
      by.classList.add("leftward");
      if (edge.left - child.getBoundingClientRect().left > over) by.classList.remove("leftward");
    }
    menu.classList.remove("measured");
  }

  /**
   * A choice field's pop-up menu, the desktop's own: below the field, the value ticked. Choosing sets the value
   * and reports it as the browser's list did; arrows move, Return chooses, Escape puts it away.
   */
  #choiceMenu(select: HTMLSelectElement, changed: (name: string, value: string) => void): void {
    const again = this.#menu?.dataset.for === select.dataset.name && this.#menu?.isConnected;
    this.#closeMenu();
    if (again) return;
    const menu = document.createElement("div");
    menu.className = "menu-panel menu";
    menu.toggleAttribute("data-within", this.#touch?.small === true);
    menu.setAttribute("role", "menu");
    menu.dataset.for = select.dataset.name ?? "";
    const heading = document.createElement("div");
    heading.className = "menu-title";
    heading.textContent = select.closest("label")?.querySelector("span")?.textContent || select.dataset.name || "";
    const list = document.createElement("div");
    list.className = "menu-scroll";
    const pick = (value: string) => {
      this.#closeMenu();
      if (value !== select.value) { select.value = value; changed(select.dataset.name ?? "", value); }
      select.focus({ preventScroll: true });
    };
    for (const o of select.options) {
      const el = document.createElement("div");
      el.className = "entry";
      el.dataset.text = o.value;
      el.tabIndex = 0;
      el.setAttribute("role", "menuitem");
      el.textContent = o.value;
      if (o.value === select.value) { el.classList.add("ticked"); el.setAttribute("aria-checked", "true"); }
      el.addEventListener("click", (e) => { e.stopPropagation(); pick(o.value); });
      list.append(el);
    }
    menu.append(heading, list);
    menu.addEventListener("keydown", (e) => {
      const items = [...list.children] as HTMLElement[];
      const at = items.indexOf(document.activeElement as HTMLElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus(); }
      else if (e.key === "Home" || e.key === "End") { e.preventDefault(); items[e.key === "Home" ? 0 : items.length - 1]?.focus(); }
      else if ((e.key === "Enter" || e.key === " ") && at >= 0) { e.preventDefault(); pick(items[at]!.dataset.text!); }
    });
    this.#root.append(menu);
    const box = select.getBoundingClientRect(), edge = this.#root.getBoundingClientRect();
    const room = edge.height / this.#scale - 8;
    menu.style.maxHeight = `${room}px`;
    list.style.maxHeight = `${room - heading.offsetHeight - 4}px`;
    menu.style.minWidth = `${box.width / this.#scale}px`;
    menu.style.left = `${Math.max(0, Math.min(box.left / this.#scale, this.#root.clientWidth - menu.offsetWidth))}px`;
    const below = box.bottom / this.#scale, h = menu.offsetHeight;
    menu.style.top = `${Math.max(0, below + h > this.#root.clientHeight ? Math.max(box.top / this.#scale - h, this.#root.clientHeight - h) : below)}px`;
    this.#menu = menu;
    (list.querySelector<HTMLElement>(".ticked") ?? list.firstElementChild as HTMLElement | null)?.focus();
  }

  /**
   * A submenu stays open on the way to it. Leaving an entry whose submenu (or information box) is open, with the pointer
   * heading into it (inside the triangle from where it was to the submenu's near corners), keeps it open (`held`) and its
   * siblings' from opening (`holding` on their panel) while the pointer goes on that way, for AIM_HOLD_MS after each such
   * move; arriving in it, turning away or stopping lets go, and the entry then under the pointer opens its own as it would
   * have. The same with "Click to open submenu" (a clicked submenu is not put away by the entries crossed). Keys and touch
   * are as they were: only a mouse or pen moving is followed, and only while a menu is up.
   */
  #aim(menu: HTMLElement): void {
    let x = -1, y = -1, held: HTMLElement | null = null, timer = 0;
    // (The entry the pointer is on and where its submenu is, read while it is shown: once the pointer has left, the
    // browser may already have put it away.)
    let on: HTMLElement | null = null, onBox: DOMRect | null = null;
    const ledBy = (entry: Element) => entry.querySelector<HTMLElement>(":scope > .menu-panel, :scope > .menu-info");
    // (Whether (px, py) is in the triangle from (ax, ay) to the near side of `box`, given 4 pixels' grace that way.)
    const towards = (box: DOMRect, ax: number, ay: number, px: number, py: number) => {
      const near = ax <= box.left ? box.left - 4 : ax >= box.right ? box.right + 4 : NaN;
      if (Number.isNaN(near)) return false;
      const cross = (x1: number, y1: number, x2: number, y2: number) => (x2 - x1) * (py - y1) - (y2 - y1) * (px - x1);
      const a = cross(ax, ay, near, box.top - 4), b = cross(near, box.top - 4, near, box.bottom + 4), c = cross(near, box.bottom + 4, ax, ay);
      return (a >= 0 && b >= 0 && c >= 0) || (a <= 0 && b <= 0 && c <= 0);
    };
    const release = () => {
      if (!held) return;
      clearTimeout(timer);
      const panel = held.parentElement;
      held.classList.remove("held");
      panel?.classList.remove("holding");
      held = null;
      // (The entry now under the pointer does what it held back from: opens its own, puts others away.)
      panel?.querySelector<HTMLElement>(":scope > .entry:hover")?.dispatchEvent(new PointerEvent("pointerenter"));
    };
    menu.addEventListener("pointermove", (e) => {
      const px = x, py = y;
      x = e.clientX;
      y = e.clientY;
      if (!held) {
        const entry = (e.target as HTMLElement).closest?.(".entry");
        on = entry?.classList.contains("leads") ? entry as HTMLElement : null;
        const led = on && ledBy(on);
        onBox = led && led.offsetParent !== null ? led.getBoundingClientRect() : null;
        return;
      }
      const box = ledBy(held)?.getBoundingClientRect();
      if (!box || (x >= box.left && x < box.right && y >= box.top && y < box.bottom) || !towards(box, px, py, x, y)) return release();
      clearTimeout(timer);
      timer = window.setTimeout(release, AIM_HOLD_MS);
    }, { passive: true });
    menu.addEventListener("pointerout", (e) => {
      if (held || e.pointerType === "touch" || !on || !onBox || !(e.target instanceof Node && on.contains(e.target)) || (e.relatedTarget instanceof Node && on.contains(e.relatedTarget))) return;
      if (!towards(onBox, x, y, e.clientX, e.clientY)) return;
      held = on;
      held.classList.add("held");
      held.parentElement!.classList.add("holding");
      timer = window.setTimeout(release, AIM_HOLD_MS);
    });
  }

  #closeMenu(): void {
    if (!this.#menu) return;
    this.#menu.remove();
    this.#menu = null;
    // The menu had the keyboard: a terminal that was being typed in has it back.
    this.refocus();
  }

  /** Follows a drag that starts on `handle`, reporting how far the pointer has moved. */
  #drag(handle: HTMLElement, move: (dx: number, dy: number, from: { left: number; top: number; width: number; height: number }) => void, win: HTMLElement, sized: HTMLElement = win, done?: () => void): void {
    handle.addEventListener("pointerdown", (down) => {
      if (down.button !== 0 || (down.target as HTMLElement).closest("button")) return;
      down.preventDefault();
      // (A phone's windows fill the room: nothing to move or size.)
      if (this.#touch?.small) return;
      const from = { left: win.offsetLeft, top: win.offsetTop, width: sized.clientWidth, height: sized.clientHeight };
      handle.setPointerCapture(down.pointerId);
      let moved = false;
      const onMove = (e: PointerEvent) => { moved = true; move((e.clientX - down.clientX) / this.#scale, (e.clientY - down.clientY) / this.#scale, from); };
      const end = () => {
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", end);
        handle.removeEventListener("pointercancel", end);
        if (moved) done?.();
        this.refocus();
      };
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", end);
      handle.addEventListener("pointercancel", end);
    });
  }

  /**
   * Closes a window as its close icon does: an owner that wants to be asked is asked (and given
   * a few seconds to answer); otherwise the window goes at once, and its owner is told, not asked.
   */
  #closeOne(id: number): void {
    if (this.#open.get(id)?.ask) return this.#send({ type: "window-close-request", id });
    this.#remove(id);
    this.#send({ type: "window-closed", id });
  }

  // ---- Tabs: windows that share a frame -------------------------------------

  /**
   * Window shadows on or off: page.css gives a window the theme's --window-shadow while on, and only the theme's
   * --window-edge while off (Classic's drop edge; none in Modern and Frost), so never two.
   */
  #shadowsChanged(): void { this.#root.dataset.windowShadows = shadowsOn(this.#modern ? "Modern" : "Classic", this.#shadowsOption) ? "on" : "off"; }

  /** Whether windows can share frames: as windows.tabs says, in either style; unset, as the style has it (the Wimp decides the same way). */
  get #tabs(): boolean { return tabsOn(this.#modern ? "Modern" : "Classic", this.#tabsOption); }

  /** Tabs were turned on or off. Off: every tab becomes a window of its own again, each a step down and right of the last. */
  #tabsChanged(): void {
    if (this.#tabs) return;
    for (const group of [...this.#groups]) {
      const frame = this.#frameOf(group);
      const at = { x: parseFloat(frame.left) || 0, y: parseFloat(frame.top) || 0 };
      let step = 0;
      for (const member of group.members.filter((m) => m !== group.active)) {
        step += 28;
        this.#leave(member, false, { x: at.x + step, y: at.y + step });
      }
    }
  }

  /** Where a group's frame is, its size and its stacking: those of the tab in front. */
  #frameOf(group: Group): { left: string; top: string; z: string; w: number; h: number; iconised: boolean } {
    const el = this.#open.get(group.active)!.el;
    // (An iconised frame is measured as it would be shown: nothing is drawn in between.)
    const iconised = el.hidden === true;
    el.hidden = false;
    const frame = { left: el.style.left, top: el.style.top, z: el.style.zIndex, w: el.offsetWidth, h: el.offsetHeight, iconised };
    el.hidden = iconised;
    return frame;
  }

  /** Changes a window's furniture (a toolbar, a status line); a tab in front of a frame keeps the frame's size, its contents making room. */
  #keepFrame(win: Win, change: () => void): void {
    const group = win.group;
    const shown = group && group.members.includes(Number(win.el.dataset.window)) && group.active === Number(win.el.dataset.window) && !win.el.hidden;
    const size = shown ? { w: win.el.offsetWidth, h: win.el.offsetHeight } : null;
    change();
    if (!size) return;
    this.#fit(win, size.w, size.h);
    requestAnimationFrame(() => this.#resizers.get(Number(win.el.dataset.window))?.());
  }

  /** Sizes a window's contents so that the whole window is `w` by `h` (its own toolbar, status line and bars as they are). */
  #fit(win: Win, w: number, h: number): void {
    const now = getComputedStyle(win.content);
    win.content.style.width = `${Math.max(MIN_WIDTH, parseFloat(now.width) + w - win.el.offsetWidth)}px`;
    this.#holdLeast(Number(win.el.dataset.window), false);
    // (The height after the width: a toolbar wraps by the width, and the work area gives up what it grew.)
    win.content.style.height = `${Math.max(MIN_HEIGHT, parseFloat(getComputedStyle(win.content).height) + h - win.el.offsetHeight)}px`;
  }

  /**
   * Whether a window can be a tab now: tabs are on, and it is a window with contents (not a box,
   * a save box, a form or the pinboard), on the screen (not iconised, nor a console nothing has
   * been written to), and not one that keeps a fixed size.
   */
  #groupable(id: number): boolean {
    const win = this.#open.get(id);
    if (!this.#tabs || !win || !GROUPABLE.has(win.el.dataset.kind ?? "") || win.el.classList.contains("fixed")) return false;
    return !(win.group ? this.#open.get(win.group.active)!.el.hidden : win.el.hidden);
  }

  /** Puts window `id` into the frame of window `withId`, at tab `at` (else after the tab in front), and brings it to the front. */
  #join(id: number, withId: number, at?: number): void {
    const win = this.#open.get(id), lead = this.#open.get(withId);
    if (!win || !lead || id === withId || !this.#groupable(id) || !this.#groupable(withId)) return;
    this.#full.pause();
    if (win.group && win.group === lead.group) return;
    if (win.group) this.#leave(id);
    let group = lead.group;
    if (!group) {
      // A frame is made: the window keeps its size, its contents giving up room for the strip.
      group = { id: this.#nextGroup++, members: [withId], active: withId, strip: document.createElement("div") };
      const size = this.#frameOf(group);
      this.#makeStrip(group);
      this.#groups.add(group);
      lead.group = group;
      lead.el.classList.add("tabbed");
      lead.el.querySelector(".titlebar")!.after(group.strip);
      this.#fit(lead, size.w, size.h);
      requestAnimationFrame(() => this.#resizers.get(withId)?.());
    }
    group.members.splice(Math.min(group.members.length, Math.max(0, at ?? group.members.indexOf(group.active) + 1)), 0, id);
    win.group = group;
    win.el.classList.add("tabbed", "tab-hidden");
    // (A tab is on its frame's workspace.)
    this.#placeOn(win.el, Number(lead.el.dataset.workspace ?? 0));
    // (Bringing it to the front puts it in the frame's place and size.)
    this.#focus(id);
  }

  /**
   * Shows tab `id` of a group: it takes the frame's place, size and stacking (and, if the frame
   * is iconised, its pinboard icon and its toggled size), the tab strip moves under its title
   * bar, and the others are hidden. A terminal then fits its new size; a canvas hears of it.
   */
  #show(group: Group, id: number): void {
    const now = this.#open.get(id);
    if (!now || !group.members.includes(id)) return;
    this.#full.pause();
    const before = group.active;
    const frame = before !== id && this.#open.has(before) ? this.#frameOf(group) : null;
    group.active = id;
    for (const member of group.members) this.#open.get(member)?.el.classList.toggle("tab-hidden", member !== id);
    now.el.querySelector(".titlebar")!.after(group.strip);
    if (frame) {
      Object.assign(now.el.style, { left: frame.left, top: frame.top, zIndex: frame.z });
      this.#fit(now, frame.w, frame.h);
      if (frame.iconised) {
        this.#open.get(before)!.el.hidden = false;
        now.el.hidden = true;
        this.#open.get(before)!.iconised = false;
        now.iconised = true;
        const icon = this.#windows.querySelector<HTMLElement>(`.iconised[data-iconised="${before}"]`);
        if (icon) {
          icon.dataset.iconised = String(id);
          icon.querySelector("span")!.textContent = now.el.querySelector(".titlebar .title")?.textContent ?? "";
        }
      }
      const toggled = this.#was.get(before);
      this.#was.delete(before);
      this.#was.delete(id);
      // (Put back to the frame's size before: this tab's contents differ from the last one's.)
      if (toggled) this.#was.set(id, { ...toggled, width: "", height: "" });
    }
    this.#drawStrip(group);
    requestAnimationFrame(() => this.#resizers.get(id)?.());
    this.#changed(...group.members);
  }

  /**
   * Takes a window out of its group: because it is closing, or to be a window of its own (at
   * `at`, else a step down and right of the frame, and the frame's size). The frame goes on
   * with the other tabs; with one left, that is a window like any other.
   */
  #leave(id: number, closing = false, at?: { x: number; y: number }): void {
    const win = this.#open.get(id);
    const group = win?.group;
    if (!win || !group) return;
    this.#full.pause();
    const focused = this.#focused === id;
    const i = group.members.indexOf(id);
    if (group.active === id) this.#show(group, group.members[i + 1] ?? group.members[i - 1]!);
    const frame = this.#frameOf(group);
    group.members.splice(group.members.indexOf(id), 1);
    delete win.group;
    win.el.classList.remove("tabbed", "tab-hidden");
    this.#changed(id, ...group.members);
    if (!closing) {
      win.el.hidden = false;
      win.iconised = false;
      Object.assign(win.el.style, at ? { left: `${at.x}px`, top: `${at.y}px` } : { left: `${(parseFloat(frame.left) || 0) + 28}px`, top: `${(parseFloat(frame.top) || 0) + 28}px` });
      this.#fit(win, frame.w, frame.h);
      requestAnimationFrame(() => this.#resizers.get(id)?.());
    }
    if (group.members.length === 1) {
      // (The window keeps its size: its contents take back the strip's room.)
      const lastId = group.members[0]!;
      const last = this.#open.get(lastId)!;
      const size = this.#frameOf(group);
      delete last.group;
      last.el.classList.remove("tabbed", "tab-hidden");
      group.strip.remove();
      this.#groups.delete(group);
      const hid = last.el.hidden === true;
      last.el.hidden = false;
      this.#fit(last, size.w, size.h);
      last.el.hidden = hid;
      requestAnimationFrame(() => this.#resizers.get(lastId)?.());
    } else this.#drawStrip(group);
    // A window that leaves takes the keyboard; one that closes leaves it to the tab now in front.
    if (!closing) this.#focus(id);
    else if (focused) this.#focus(group.active);
  }

  /** A group's tab strip: a press brings a tab to the front (and may drag it), its × closes it. */
  #makeStrip(group: Group): void {
    const strip = group.strip;
    strip.className = "tabstrip";
    strip.setAttribute("role", "tablist");
    const tabOf = (target: EventTarget | null) => (target as HTMLElement | null)?.closest<HTMLElement>(".tab") ?? null;
    strip.addEventListener("pointerdown", (down) => {
      const tab = tabOf(down.target);
      if (!tab || down.button !== 0 || (down.target as HTMLElement).closest(".tab-close")) return;
      down.preventDefault();
      const id = Number(tab.dataset.tab);
      const box = tab.getBoundingClientRect();
      this.#focus(id);
      this.#dragTab(id, down, box);
    });
    strip.addEventListener("click", (event) => {
      const tab = tabOf(event.target);
      if (tab && (event.target as HTMLElement).closest(".tab-close")) this.#closeOne(Number(tab.dataset.tab));
    });
    // (The browser's own menu does not show over the tabs.)
    strip.addEventListener("contextmenu", (event) => event.preventDefault());
  }

  /** A tab for each member: its window's title (cut short if need be) and a close icon. The one in front is marked. */
  #drawStrip(group: Group): void {
    group.strip.replaceChildren(...group.members.map((member) => {
      const title = this.#open.get(member)?.el.querySelector(".titlebar .title")?.textContent ?? "";
      const tab = document.createElement("div");
      tab.className = member === group.active ? "tab active" : "tab";
      tab.dataset.tab = String(member);
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(member === group.active));
      tab.title = title;
      const label = document.createElement("span");
      label.className = "tab-title";
      label.textContent = title;
      const close = document.createElement("button");
      close.type = "button";
      close.className = "tab-close";
      close.setAttribute("aria-label", "Close tab");
      close.title = "Close tab";
      tab.append(label, close);
      return tab;
    }));
  }

  /** Where among a group's tabs (leaving out `skip`) a tab let go at `x` goes. */
  #tabIndexAt(group: Group, x: number, skip?: number): number {
    let index = 0;
    for (const member of group.members) {
      if (member === skip) continue;
      const box = group.strip.querySelector(`.tab[data-tab="${member}"]`)?.getBoundingClientRect();
      if (box && x > box.left + box.width / 2) index++;
    }
    return index;
  }

  /**
   * Dragging a tab (pressed at `down`, on a tab where `box` is): a copy follows the pointer. Along
   * its own strip the tab moves as it goes; let go on another window's title bar or tabs, it
   * joins that window (if that window can have tabs); anywhere else, it is a window of its own
   * there. Escape abandons the drag.
   */
  #dragTab(id: number, down: PointerEvent, box: DOMRect): void {
    let ghost: HTMLElement | null = null;
    const grip = { x: (down.clientX - box.left) / this.#scale, y: (down.clientY - box.top) / this.#scale };
    const finish = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("keydown", escape, true);
      ghost?.remove();
      this.#root.classList.remove("dragging-items");
    };
    const move = (e: PointerEvent) => {
      if (!ghost && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 6) return;
      if (!ghost) {
        ghost = document.createElement("div");
        ghost.className = "tab active tab-ghost";
        ghost.textContent = this.#open.get(id)?.el.querySelector(".titlebar .title")?.textContent ?? "";
        ghost.style.width = `${box.width / this.#scale}px`;
        this.#root.append(ghost);
        this.#root.classList.add("dragging-items");
      }
      ghost.style.left = `${e.clientX / this.#scale - grip.x}px`;
      ghost.style.top = `${e.clientY / this.#scale - grip.y}px`;
      const group = this.#open.get(id)?.group;
      const under = document.elementFromPoint(e.clientX, e.clientY);
      if (!group || !under || !group.strip.contains(under)) return;
      const to = this.#tabIndexAt(group, e.clientX, id), from = group.members.indexOf(id);
      if (to === from) return;
      group.members.splice(from, 1);
      group.members.splice(to, 0, id);
      this.#drawStrip(group);
    };
    const end = (e: PointerEvent) => {
      const dragged = ghost !== null;
      finish();
      if (!dragged || e.type !== "pointerup" || !this.#open.has(id)) return;
      const group = this.#open.get(id)?.group;
      const under = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
      if (group && under && group.strip.contains(under)) return;
      const target = under?.closest<HTMLElement>(".tabstrip, .titlebar")?.closest<HTMLElement>(".window");
      if (target) {
        const other = Number(target.dataset.window);
        const into = this.#open.get(other)?.group;
        if (other !== id) this.#join(id, other, into ? this.#tabIndexAt(into, e.clientX) : undefined);
        return;
      }
      if (group) this.#leave(id, false, { x: Math.max(0, e.clientX / this.#scale - grip.x), y: Math.max(0, e.clientY / this.#scale - grip.y) });
    };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); finish(); } };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("keydown", escape, true);
  }

  /** Brings a window to the front (unless `raise` is false) and gives it the keyboard; null takes it from all of them. */
  #focus(id: number | null, raise = true): void {
    // (A popup never takes the keyboard: it stays with the window that had it.)
    if (id !== null && this.#open.get(id)?.el.classList.contains("popup")) return;
    // A tab behind another comes to the front of its frame first.
    const tab = id === null ? undefined : this.#open.get(id);
    if (tab?.group && tab.group.active !== id) {
      this.#show(tab.group, id!);
      // (Typing goes on where it was: in a text window, its text.)
      setTimeout(() => { if (this.#focused === id) tab.content.querySelector("textarea")?.focus(); });
    }
    if (this.#focused !== id) {
      // (A system window asking a secret leaves the band above every program's window once the keyboard goes elsewhere.)
      if (this.#focused !== null && this.#askingSecret(this.#focused)) { const was = this.#open.get(this.#focused); if (was) was.el.style.zIndex = String(++this.#top); }
      for (const [other, w] of this.#open) w.el.classList.toggle("focused", other === id);
      if (this.#focused !== null) this.#open.get(this.#focused)?.terminal?.blur();
      if (this.#focused !== null) this.#changed(this.#focused);
      this.#focused = id;
      this.#full.settle();
      if (id !== null) this.#send({ type: "window-focus", id });
      this.#touch?.focusMoved();
      // (Most recently given the keyboard first: the window switcher's order.)
      if (id !== null && this.#open.has(id)) {
        const i = this.#recent.indexOf(id);
        if (i > 0) this.#recent.splice(i, 1);
        if (i !== 0) this.#recent.unshift(id);
      }
    }
    const win = id === null ? null : this.#open.get(id);
    if (!win) return;
    this.#full.settle();
    if (raise) {
      win.el.style.zIndex = String(++this.#top);
      this.#raiseTransients(id!);
      // (A phone's window fills the room: a box it hid would have no way back.)
      if (this.#touch?.small) for (const w of this.#open.values()) if (w !== win && (w.el.dataset.kind === "box" || w.el.dataset.kind === "save")) w.el.style.zIndex = String(++this.#top);
    }
    this.#holdSecret();
    this.#changed(id!);
    // At once, and again after the click that brought us here has finished (which would
    // otherwise take the focus back).
    (win.terminal ?? this.#live.get(id!)?.focusTarget ?? win.content.querySelector("canvas"))?.focus();
    setTimeout(() => { if (this.#focused === id) (win.terminal ?? this.#live.get(id!)?.focusTarget ?? win.content.querySelector("canvas"))?.focus(); });
    if (!win.terminal && !win.el.contains(document.activeElement)) (document.activeElement as HTMLElement | null)?.blur?.();
  }

  #remove(id: number): void {
    const win = this.#open.get(id);
    if (!win) return;
    // A tab leaves its frame first: the frame goes on with the others.
    if (win.group) this.#leave(id, true);
    this.#open.delete(id);
    this.#owners.delete(id);
    this.#ownerWho.delete(id);
    this.#ownerSoon.delete(id);
    if (this.#panes.size) {
      // (A pane leaves its window's list; a window's panes stay where they were, for their owner to close.)
      const parent = Number(win.el.dataset.pane ?? 0), left = (this.#panes.get(parent) ?? []).filter((p) => p !== id);
      if (left.length) this.#panes.set(parent, left);
      else this.#panes.delete(parent);
      this.#panes.delete(id);
    }
    this.#live.get(id)?.dispose();
    this.#wheels.delete(id);
    this.#live.delete(id);
    this.#extents.delete(id);
    this.#managed.delete(id);
    this.#besides.delete(id);
    this.#resizers.delete(id);
    this.#was.delete(id);
    win.terminal?.dispose();
    win.el.remove();
    this.#windows.querySelector(`.iconised[data-iconised="${id}"]`)?.remove();
    const had = this.#focused === id;
    if (had) { this.#focused = null; this.#touch?.focusMoved(); }
    this.#full.closed(id);
    const recent = this.#recent.indexOf(id);
    if (recent >= 0) this.#recent.splice(recent, 1);
    // (A save or question box, or the system's file chooser, gives the keyboard back to the window that had it before,
    // where that is: the keys go on there.)
    if (had && (["save", "box"].includes(win.el.dataset.kind ?? "") || win.el.querySelector('.toolbar [data-name="cancel"]'))) {
      const before = this.#recent[0], to = before === undefined ? undefined : this.#open.get(before);
      if (to && !to.iconised && to.el.getClientRects().length) this.#focus(before!, false);
    }
    if (this.#switch?.ids.includes(id)) this.#endSwitch(false);
    this.#dirty.delete(id);
    this.#reported.delete(id);
    this.#sizes.delete(id);
  }

  // ---- Workspaces, the window list and applets ------------------------------

  /** Puts an element (a window, or an iconised window's pinboard icon) on a workspace: shown only while that one is (-1: on every one). */
  #placeOn(el: HTMLElement, workspace: number): void {
    el.dataset.workspace = String(workspace);
    el.classList.toggle("off-workspace", workspace !== -1 && workspace !== this.#workspace);
  }

  /** How many workspaces there are: desktop.workspaces, else 4 in Modern and 1 in Classic. Windows on one that went go to the last. */
  #countWorkspaces(): void {
    const n = Number(this.#workspacesOption);
    const count = Number.isInteger(n) && n >= 1 && n <= MAX_WORKSPACES ? n : this.#modern ? 4 : 1;
    if (count === this.#workspaces) return;
    this.#workspaces = count;
    for (const el of this.#windows.querySelectorAll<HTMLElement>(":scope > .window, :scope > .iconised")) {
      if (Number(el.dataset.workspace) < count) continue;
      this.#placeOn(el, count - 1);
      this.#changed(Number(el.dataset.window ?? el.dataset.iconised));
    }
    if (this.#workspace >= count) this.#showWorkspace(count - 1);
  }

  /** Shows workspace `n`: its windows as they were left, stacked as they were, the one that had the keyboard having it again. */
  #showWorkspace(n: number): void {
    if (n === this.#workspace || n < 0 || n >= this.#workspaces) return;
    this.#keyboardOn.set(this.#workspace, this.#focused);
    this.#workspace = n;
    for (const el of this.#windows.querySelectorAll<HTMLElement>(":scope > .window, :scope > .iconised")) this.#placeOn(el, Number(el.dataset.workspace ?? 0));
    const back = this.#keyboardOn.get(n) ?? null;
    const win = back === null ? undefined : this.#open.get(back);
    this.#focus(win && !win.el.hidden && !win.el.classList.contains("off-workspace") ? back : null, false);
    // Terminals fit the room they have again, as a tab coming to the front does; canvases are told.
    requestAnimationFrame(() => { for (const [id, w] of this.#open) if (!w.el.classList.contains("off-workspace")) this.#resizers.get(id)?.(); });
    this.#send({ type: "workspace", current: n });
  }

  /** Moves a window's frame, with all its tabs, to a workspace (-1: every one). */
  #moveToWorkspace(id: number, workspace: number): void {
    const win = this.#open.get(id);
    if (!win || workspace < -1 || workspace >= this.#workspaces) return;
    const members = win.group ? [...win.group.members] : [id];
    for (const m of members) {
      const el = this.#open.get(m)?.el;
      if (el) this.#placeOn(el, workspace);
      if (this.#panes.size) this.#panesFollow(m);
      const icon = this.#windows.querySelector<HTMLElement>(`.iconised[data-iconised="${m}"]`);
      if (icon) this.#placeOn(icon, workspace);
    }
    if (this.#focused !== null && members.includes(this.#focused) && workspace !== -1 && workspace !== this.#workspace) this.#focus(null);
    if (workspace === -1 || workspace === this.#workspace) requestAnimationFrame(() => { for (const m of members) this.#resizers.get(m)?.(); });
    this.#changed(...members);
  }

  /** What the window list asks for, done as the user would do it: closing asks an owner that asks. */
  #act(id: number, act: "raise" | "iconise" | "restore" | "close" | "keyboard"): void {
    const win = this.#open.get(id);
    if (!win) return;
    // (Iconising and restoring are done to a frame, by its tab in front.)
    const lead = win.group?.active ?? id;
    if (act === "close") return this.#closeOne(id);
    if (act === "iconise") return this.#iconise(lead);
    if (act === "restore") return this.#restore(lead);
    // Brought to the user: its workspace shown, back from being iconised, in front with the keyboard.
    const workspace = Number(win.el.dataset.workspace ?? 0);
    if (workspace !== -1) this.#showWorkspace(workspace);
    if (this.#open.get(lead)?.iconised) this.#restore(lead);
    // ("keyboard": the focus of a window a press does not raise, which does not raise it either.)
    this.#focus(id, act !== "keyboard");
  }

  /**
   * Puts a window's frame at a place, in a size (windows.wit, `place`): shown, above the others, but the keyboard stays where
   * it is and the window that has it stays above it.
   */
  #place(asked: number, to: { x: number; y: number; width: number; height: number }): void {
    const group = this.#open.get(asked)?.group;
    // (Not where the tab in front has the keyboard: it would be hidden with it.)
    if (group && group.active !== asked && group.active !== this.#focused) this.#show(group, asked);
    const id = group?.active ?? asked, win = this.#open.get(id);
    if (!win || this.#touch?.small || this.#full.fills(id)) return;
    const { el } = win, room = { w: this.#windows.clientWidth, h: this.#windows.clientHeight };
    if (win.iconised) {
      this.#windows.querySelector(`.iconised[data-iconised="${id}"]`)?.remove();
      win.iconised = false;
      el.hidden = false;
      if (this.#panes.size) this.#panesFollow(id);
    }
    if (![-1, this.#workspace].includes(Number(el.dataset.workspace ?? 0))) this.#moveToWorkspace(id, this.#workspace);
    let { x, y } = to;
    // (One that keeps its size: in the middle.)
    if (el.classList.contains("fixed")) { x += Math.max(0, (to.width - el.offsetWidth) / 2); y += Math.max(0, (to.height - el.offsetHeight) / 2); }
    else this.#fit(win, Math.min(to.width, room.w), Math.min(to.height, room.h));
    // (All of it in the room where it can be, its title bar always.)
    el.style.left = `${Math.round(Math.max(0, Math.min(x, room.w - el.offsetWidth)))}px`;
    el.style.top = `${Math.round(Math.max(0, Math.min(y, room.h - el.offsetHeight)))}px`;
    this.#was.delete(id);
    el.style.zIndex = String(++this.#top);
    this.#raiseTransients(id);
    const front = this.#focused === null || this.#focused === id ? undefined : this.#open.get(this.#focused);
    if (front && !front.el.classList.contains("popup")) { front.el.style.zIndex = String(++this.#top); this.#raiseTransients(this.#focused!); }
    this.#holdSecret();
    requestAnimationFrame(() => { this.#resizers.get(id)?.(); this.#changed(id); });
    this.#changed(id);
  }

  /** Something the window list shows changed for these windows (a frame's tabs all count): the Wimp module hears at once. */
  #changed(...ids: number[]): void {
    for (const id of ids) for (const m of this.#open.get(id)?.group?.members ?? [id]) this.#dirty.add(m);
    if (this.#reportSoon) return;
    clearTimeout(this.#reportTimer);
    this.#reportSoon = true;
    this.#reportTimer = setTimeout(() => this.#report(), 0);
  }

  /** A window is being dragged or resized: the Wimp module hears at most a few times a second. */
  #moved(id: number): void {
    for (const m of this.#open.get(id)?.group?.members ?? [id]) this.#dirty.add(m);
    this.#reportTimer ??= setTimeout(() => this.#report(), MOVES_MS);
  }

  /** Tells the Wimp module how each changed window is now (only what differs from what it last heard). */
  #report(): void {
    this.#reportTimer = undefined;
    this.#reportSoon = false;
    for (const id of this.#dirty) {
      const win = this.#open.get(id);
      if (this.#managed.has(id) && !this.#full.fills(id)) this.#reportMove(id);
      if (!win || win.el.dataset.kind === "pinboard") continue;
      // A frame of tabs is where its tab in front is (a window off the screen measures nothing: its last size is kept).
      const leadId = win.group?.active ?? id;
      const el = this.#open.get(leadId)?.el ?? win.el;
      if (el.offsetWidth > 0 && !this.#full.fills(leadId)) this.#sizes.set(leadId, { w: el.offsetWidth, h: el.offsetHeight });
      const size = this.#sizes.get(leadId) ?? { w: 0, h: 0 };
      const state: DisplayEvent = {
        type: "window-state", id, shown: !win.el.hidden || win.iconised === true || !!win.group, workspace: Number(el.dataset.workspace ?? 0),
        iconised: this.#open.get(leadId)?.iconised === true, focused: this.#focused === id, group: win.group?.id ?? 0, front: !win.group || win.group.active === id,
        x: Math.round(parseFloat(el.style.left) || 0), y: Math.round(parseFloat(el.style.top) || 0), width: size.w, height: size.h, z: Number(el.style.zIndex) || 0,
      };
      const said = JSON.stringify(state);
      if (this.#reported.get(id) === said) continue;
      this.#reported.set(id, said);
      this.#send(state);
    }
    this.#dirty.clear();
  }

  /** The theme's values may have changed (a theme, an option, the window's size): applets hear them, once things settle. */
  #themeChanged(): void {
    // (The screen's density may have changed with it: canvases drawn by commands, and applets, follow.)
    const fine = +(devicePixelRatio * this.#scale).toFixed(3);
    if (fine !== this.#fine) this.#refine(fine);
    if (this.#themeDue || !this.#listening) return;
    this.#themeDue = true;
    setTimeout(() => {
      this.#themeDue = false;
      const values = this.#themeValues();
      const said = JSON.stringify(values);
      if (said === this.#themeSaid) return;
      this.#themeSaid = said;
      this.#send({ type: "theme-values", values });
    }, 50);
  }

  /**
   * The screen's density changed (another monitor, the browser's zoom, the Zoom option): each canvas window is sized
   * again (one drawn by commands is made finer or coarser, and its owner, hearing its size, draws it again; until then
   * its picture is stretched), and each applet is drawn again from what its owner last sent.
   */
  #refine(fine: number): void {
    this.#fine = fine;
    // (One out of sight, measuring nothing, is sized when it is seen again.)
    for (const [id, win] of this.#open) if (win.el.dataset.kind === "canvas" && win.content.clientWidth > 0) this.#resizers.get(id)?.();
    for (const [id, applet] of this.#applets) this.#sizeApplet(id, applet);
  }

  /** The colours and sizes an applet needs to look right in the theme in use, as CSS gives them ("rgb(...)", pixels). */
  #themeValues(): [string, string][] {
    const probe = document.createElement("span");
    probe.hidden = true;
    this.#root.append(probe);
    const colour = (value: string) => { probe.style.color = value; return getComputedStyle(probe).color; };
    const style = getComputedStyle(this.#root);
    const px = (name: string) => Math.round(parseFloat(style.getPropertyValue(name)) || 0);
    probe.style.fontFamily = "var(--font, var(--desktop-font)), sans-serif";
    const values: [string, string][] = [
      ["bar-height", String(px("--bar-height"))], ["bar-icon-size", String(this.#barIcon || (this.#root.classList.contains("no-bar-names") ? px("--bar-height") - 14 : px("--bar-icon-size")))],
      ["bar-bg", colour("var(--bar-bg)")], ["bar-text", colour("var(--bar-text, var(--text-colour))")], ["bar-light", colour("var(--bar-light)")], ["edge", colour("var(--edge-colour)")],
      ["highlight-bg", colour("var(--menu-highlight-bg)")], ["highlight-text", colour("var(--menu-highlight-colour)")],
      ["button-bg", colour("var(--button-bg)")], ["button-pressed-bg", colour("var(--button-pressed-bg)")], ["disabled", colour("var(--disabled-colour)")],
      ["focus", colour("var(--focus, var(--title-focus-bg))")], ["font", getComputedStyle(probe).fontFamily], ["font-size", String(px("--small-font-size"))],
      ["desktop-width", String(Math.round(innerWidth / this.#scale))], ["desktop-height", String(Math.round(innerHeight / this.#scale - px("--bar-height")))],
      // (And the backdrop shown when the user has chosen none: the theme's.)
      ["backdrop", this.#theme.backdrop],
      // (Not the theme's: the browser's reduced-motion preference, which the Wimp keeps apart.)
      ["reduced-motion", matchMedia(REDUCE_MOTION).matches ? "on" : "off"],
      // (Nor this: the screen's pixels to each of the desktop's, which the Wimp gives as display.density.)
      ["density", String(+(devicePixelRatio * this.#scale).toFixed(3))],
      // (Nor this: whether leaving the page is asked about while desktop.ask-leaving is unset, which Configure shows as "theme.ask-leaving".)
      ["ask-leaving", this.touched ? "on" : "off"],
    ];
    probe.remove();
    return values;
  }

  /** What is on the icon bar, and in what order: the stored layout, or the style's while none is stored. */
  #barLayout() {
    return parseBarLayout(this.#options.get(BAR_LAYOUT) || BAR_LAYOUTS[this.#modern ? "Modern" : "Classic"]);
  }

  /** Notes what an icon or applet new to the bar stands for, and sets the bar out. */
  #placeOnBar(el: HTMLElement, side: string, place: BarPlace): void {
    if (side === "far-right") return;
    el.dataset.side = side;
    // (When it came: on the right, the newest is set out leftmost, so what was there does not move.)
    el.dataset.born = String(++this.#barBorn);
    if (place.entry) el.dataset.entry = place.entry;
    else if (place.task) el.dataset.task = place.task;
    this.#arrangeBar();
  }

  /**
   * Sets the bar out as its layout says. An icon that stands for an entry is seen only where the
   * layout lists that entry; a running program's own icon or applet takes the place of its
   * application's entry (a launcher for it is out of sight meanwhile); whatever the layout does
   * not speak of follows on the side it asked for. The system's part, at the far right, is not touched.
   */
  #arrangeBar(): void {
    const layout = this.#barLayout();
    const all = [...this.#icons.children, ...this.#appIcons.children] as HTMLElement[];
    const want = new Map<HTMLElement, HTMLElement[]>([[this.#icons, []], [this.#appIcons, []]]);
    const placed = new Set<HTMLElement>();
    for (const [side, entries] of [[this.#icons, layout.left], [this.#appIcons, layout.right]] as const) {
      for (const entry of entries) {
        const task = barTask(entry);
        const own = task ? all.filter((el) => el.dataset.entry === undefined && el.dataset.task === task) : [];
        const stand = all.filter((el) => el.dataset.entry === barKey(entry));
        for (const el of stand) el.hidden = own.length > 0;
        for (const el of [...own, ...stand]) {
          placed.add(el);
          el.dataset.placed = entry;
          el.classList.add("placed");
          want.get(side)!.push(el);
        }
      }
    }
    // What the layout does not speak of: on the left after the layout's entries, in the order it came; on the right
    // before them, the newest leftmost (as RISC OS adds a task's icon), so the icons already there keep their places.
    const newcomers: HTMLElement[] = [];
    for (const el of all) {
      if (placed.has(el)) continue;
      delete el.dataset.placed;
      el.classList.remove("placed");
      // (Where applications are not kept resident, apps.resident "off", their icons are left off the bar. A personality's stay.)
      el.hidden = el.dataset.entry !== undefined || (el.dataset.side === "right" && !el.dataset.kept && this.#options.get("apps.resident") === "off");
      if (el.dataset.side === "left") want.get(this.#icons)!.push(el);
      else newcomers.push(el);
    }
    newcomers.sort((a, b) => Number(b.dataset.born ?? 0) - Number(a.dataset.born ?? 0));
    want.get(this.#appIcons)!.unshift(...newcomers);
    for (const [side, els] of want) if (els.some((el, i) => side.children[i] !== el)) side.append(...els);
  }

  /** The menu button was pressed on an icon or applet: while the bar may be edited, its menu will offer Remove. */
  #barMenuOn(el: HTMLElement): void {
    this.#barMenu = this.#barEditing && el.dataset.placed ? { entry: el.dataset.placed, at: performance.now() } : null;
  }

  /** Asks whoever is editing the bar for the layout that `change` makes of the present one. Nothing moves until the option is set. */
  #editBar(change: (layout: { left: string[]; right: string[] }) => void, dropped?: string[]): void {
    const layout = this.#barLayout();
    const before = formatBarLayout(layout);
    change(layout);
    const after = formatBarLayout(layout);
    // (What came from a viewer is sent even when the layout is as it was: with nobody editing the bar, the Filer runs it.)
    if (dropped?.length) this.#send({ type: "bar-edit", layout: after, drop: { at: after.split("\n").indexOf(dropped[0]!), count: dropped.length } });
    else if (after !== before) this.#send({ type: "bar-edit", layout: after });
  }

  /** Entries dropped on the bar at `clientX` (dragged along it, or from a viewer if `fromViewer`): they go before whatever their middle is left of, on the side they were dropped. */
  #dropOnBar(clientX: number, entries: string[], fromViewer = false): void {
    const others = [...this.#icons.children, ...this.#appIcons.children].filter((el): el is HTMLElement => el instanceof HTMLElement && !el.hidden && el.dataset.placed !== undefined && !entries.includes(el.dataset.placed));
    const right = clientX >= this.#appIcons.getBoundingClientRect().left;
    const next = others.find((el) => this.#appIcons.contains(el) === right && clientX < el.getBoundingClientRect().left + el.getBoundingClientRect().width / 2)?.dataset.placed;
    this.#editBar((layout) => {
      for (const side of [layout.left, layout.right]) for (const entry of entries) if (side.includes(entry)) side.splice(side.indexOf(entry), 1);
      const side = right ? layout.right : layout.left;
      side.splice(next === undefined ? side.length : side.indexOf(next), 0, ...entries);
    }, fromViewer ? entries : undefined);
  }

  /** The bar's own events: the menu button on no icon; and, while the bar may be edited, dragging what the layout lists along it. */
  #barEvents(bar: HTMLElement): void {
    const menu = (event: MouseEvent) => {
      if ((event.target as HTMLElement).closest(".icon, .applet")) return;
      event.preventDefault();
      this.#menuAt = this.#at(event);
      this.#send({ type: "bar-menu" });
    };
    bar.addEventListener("contextmenu", menu);
    bar.addEventListener("auxclick", (event) => { if (event.button === 1) menu(event); });
    bar.addEventListener("pointerdown", (down) => {
      const el = (down.target as HTMLElement).closest<HTMLElement>("[data-placed]");
      if (!this.#barEditing || down.button !== 0 || !el) return;
      // (An applet does not hear the press: while the bar is being edited it is something to drag.)
      if (el.classList.contains("applet")) down.stopPropagation();
      let moved = false;
      const onMove = (e: PointerEvent) => {
        if (!moved && Math.abs(e.clientX - down.clientX) < 6) return;
        moved = true;
        el.classList.add("bar-dragged");
      };
      const end = (e: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        el.classList.remove("bar-dragged");
        if (!moved) return;
        // (The click that ends a drag is not a click on the icon.)
        const swallow = (click: MouseEvent) => { click.stopPropagation(); click.preventDefault(); };
        window.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener("click", swallow, true), 0);
        if (e.type === "pointerup") this.#dropOnBar(e.clientX, [el.dataset.placed!]);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", end);
      window.addEventListener("pointercancel", end);
    }, true);
  }

  /** An applet: a drawing area on the icon bar, as high as the bar, its owner drawing in it and hearing the pointer as a canvas window's owner does. */
  #addApplet(id: number, name: string, width: number, side: "left" | "right" | "far-right"): void {
    const el = document.createElement("div");
    el.className = "applet";
    el.dataset.icon = String(id);
    el.dataset.appletName = name;
    el.setAttribute("role", "group");
    el.setAttribute("aria-label", name);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 0;
    // (Its words, where they are drawn, for screen readers and tests: the picture has none.)
    const text = document.createElement("div");
    text.className = "applet-text";
    el.append(canvas, text);
    const applet: Applet = { el, canvas, picture: "", text };
    this.#applets.set(id, applet);
    this.#appletWidth(applet, width);
    // On the left after what is always there; on the right before the running tasks; at the far right before the system's icon (page.css orders them).
    (side === "left" ? this.#icons : side === "right" ? this.#appIcons : this.#systemIcons).append(el);
    // The picture follows its size, and the owner is told the size (to draw again to suit).
    new ResizeObserver(() => this.#sizeApplet(id, applet)).observe(el);
    let held = 0;
    let clicks = 0;
    let last = { time: 0, x: 0, y: 0, button: 0 };
    const pointer = (phase: "down" | "up" | "move", event: PointerEvent) => {
      const box = canvas.getBoundingClientRect();
      this.#send({
        type: "pointer", id, icon: true, phase, x: Math.round((event.clientX - box.left) / this.#scale), y: Math.round((event.clientY - box.top) / this.#scale), button: held,
        ...(event.shiftKey ? { shift: true } : {}), ...(event.ctrlKey ? { ctrl: true } : {}), ...(phase === "down" ? { clicks } : {}),
      });
    };
    canvas.addEventListener("pointerdown", (event) => {
      held = event.button === 0 ? 1 : 2;
      const again = event.timeStamp - last.time < 400 && Math.hypot(event.clientX - last.x, event.clientY - last.y) < 6 && last.button === held;
      clicks = again ? clicks + 1 : 1;
      last = { time: event.timeStamp, x: event.clientX, y: event.clientY, button: held };
      // (A menu shown in answer sits above the bar, whichever button it answers.)
      this.#menuAt = this.#at(event);
      if (held === 2) this.#barMenuOn(el);
      canvas.setPointerCapture(event.pointerId);
      pointer("down", event);
    });
    canvas.addEventListener("pointermove", (event) => { if (held) pointer("move", event); });
    canvas.addEventListener("pointerup", (event) => { if (held) pointer("up", event); held = 0; });
    canvas.addEventListener("pointercancel", () => { held = 0; });
    el.addEventListener("contextmenu", (event) => event.preventDefault());
    // The wheel, for an owner that asked (icon.set-wheel): in whole notches, positive away from the user, as raw input
    // counts them (live-canvas.ts: the DOM's pixels about 100 a notch, lines 3, pages 1), a touchpad's fractions added up.
    let turned = 0;
    canvas.addEventListener("wheel", (event) => {
      if (!applet.wheel) return;
      event.preventDefault();
      const per = event.deltaMode === 1 ? 3 : event.deltaMode === 2 ? 1 : 100;
      turned += -event.deltaY / per;
      const notches = Math.trunc(turned);
      if (!notches) return;
      turned -= notches;
      const box = canvas.getBoundingClientRect();
      this.#send({ type: "applet-wheel", id, x: Math.round((event.clientX - box.left) / this.#scale), y: Math.round((event.clientY - box.top) / this.#scale), notches });
    }, { passive: false });
  }

  #appletWidth(applet: Applet, width: number): void {
    applet.el.classList.toggle("stretch", width === 0);
    applet.el.style.width = width ? `${width}px` : "";
  }

  /** An applet's canvas sized to the applet (made finer for the screen as a canvas window is), drawn again, and its owner told a new size. */
  #sizeApplet(id: number, applet: Applet): void {
    const { el, canvas } = applet, w = el.clientWidth, h = el.clientHeight;
    if (!w || !h) return;
    const k = fineFor(this.#fine, w, h), bw = k === 1 ? w : Math.round(w * k), bh = k === 1 ? h : Math.round(h * k);
    if (bw === canvas.width && bh === canvas.height) return;
    if (k !== 1 || canvas.style.width) { canvas.style.width = k === 1 ? "" : `${w}px`; canvas.style.height = k === 1 ? "" : `${h}px`; }
    canvas.width = bw;
    canvas.height = bh;
    applet.fine = k === 1 ? undefined : k;
    this.#paintApplet(applet);
    if (w === applet.w && h === applet.h) return;
    applet.w = w;
    applet.h = h;
    this.#send({ type: "applet-size", id, width: w, height: h });
  }

  /** Draws what an applet's owner asked for, over the bar's own background. */
  #paintApplet(applet: Applet): void {
    // (Setting the size clears it and puts the drawing state back as it starts.)
    const { width } = applet.canvas;
    applet.canvas.width = width;
    const ctx = applet.canvas.getContext("2d");
    if (ctx && applet.fine) ctx.setTransform(applet.fine, 0, 0, applet.fine, 0, 0);
    if (ctx && applet.picture) paint(ctx, applet.picture);
    let size = 14;
    applet.text.replaceChildren(...applet.picture.split("\n").flatMap((line) => {
      const [op, x, y] = line.trim().split(/\s+/);
      if (op === "font") size = Number(x) || 14;
      if (op !== "text") return [];
      const span = document.createElement("span");
      span.textContent = /^\s*text\s+\S+\s+\S+ ?(.*)$/.exec(line)?.[1] ?? "";
      Object.assign(span.style, { left: `${Number(x) || 0}px`, top: `${(Number(y) || 0) - size}px`, fontSize: `${size}px` });
      return [span];
    }));
  }
}
