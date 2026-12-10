// The desktop's look is the page's: which theme and backdrop the stored options
// ask for, and the reading of a theme's files. A theme is a directory of styles and pictures,
// never script: /usr/themes/<Name>/ in the image, or a directory of the user's
// that a program hands over (the wimp interface's `supply`), holding
//
//   theme.json   the facts that are not CSS (below);
//   theme.css    a style sheet over the desktop's named variables (index.html lists them),
//                with any rules the look needs beyond them. It is confined to the desktop and
//                cleaned before it is applied (theme.ts): no @import, no url() but
//                url(theme:pictures/<file>), nothing outside #desktop;
//   pictures/    (optional) pictures theme.css names as url(theme:pictures/<file>);
//   !Sprites/    (optional) the theme's own icon set: the window tools
//                (tool_close, tool_back, tool_iconise, tool_toggle, tool_resize) and any icons
//                the theme draws. Classic's is the system's set, pooled by the Wimp at boot
//                first of all, so a theme's set need hold only what differs. (A theme of the
//                user's may still call it sprites/.)
//
// An icon set is a directory of sprite files alone (usr/iconsets/<Name>/!Sprites in the image,
// or any !Sprites directory): the one the option desktop.iconset names is applied after the
// theme's own, sprite by sprite, so what it does not have stays as the theme has it. The sprite
// of a name applied last is the one shown: at the start the theme's set and the chosen one come
// before applications' !Boot files apply theirs; a theme or a set chosen later is applied over all.
//
// Nothing here touches the page: desktop.ts applies what this reads.

/** What theme.json says, made safe: anything missing or not understood is as Classic has it. */
export interface ThemeFacts {
  /** The name shown for it. */
  name: string;
  /** The parts of a title bar in order, from "back", "close", "title", "iconise" and "toggle". A tool left out is not shown. */
  titlebar: string[];
  /** Where the title sits in the space it has: "centre" (Classic) or "left". */
  titleAlign: "left" | "centre";
  /** The backdrop when the user has not chosen one: a texture in /sys/backdrops by name, or "None" (the colour alone). */
  backdrop: string;
  /** Whether item names in viewers are coloured by kind (the colours are the style sheet's variables). */
  kindColours: boolean;
  /**
   * The desktop style the theme belongs to (styles.ts): choosing the theme sets desktop.style to it,
   * and so that style's ways of working. One of the two, and nothing else of the options.
   */
  style: "Classic" | "Modern";
}
export interface Picture { type: string; bytes: Uint8Array }
/** A theme as read: its facts, its style sheet (not yet cleaned), its pictures by path within it, its sprites by name. */
export interface Theme extends ThemeFacts { css: string; pictures: (Picture & { path: string })[]; sprites: (Picture & { name: string })[] }

export const CLASSIC_THEME: ThemeFacts = { name: "Classic", titlebar: ["back", "close", "title", "iconise", "toggle"], titleAlign: "centre", backdrop: "Stone", kindColours: false, style: "Classic" };
const PARTS = new Set(CLASSIC_THEME.titlebar);

/** Where the themes and the backdrop textures the system comes with are, from the image's root. */
export const THEMES_DIR = "usr/themes";
/** The theme whose icon set is the system's, which the Wimp pools at boot first of all (so the page reads none of it for that theme). */
export const BASE_THEME_DIR = `${THEMES_DIR}/Classic`;
/** Where the icon sets the system comes with are, from the image's root: each a directory with its sprites in !Sprites. */
export const ICONSETS_DIR = "usr/iconsets";
export const BACKDROPS_DIR = "sys/backdrops";
/** The most of a theme that is read: its style sheet, its pictures and sprites (how many, and each one's size). */
export const MAX_CSS = 64 * 1024;
export const MAX_PICTURES = 64;
export const MAX_SPRITES = 256;
export const MAX_PICTURE_BYTES = 512 * 1024;
/** The most a program may hand over as one theme or picture, and the most of a theme that is kept for the next visit. */
export const MAX_SUPPLY = 16 * 1024 * 1024;
export const MAX_KEPT = 4 * 1024 * 1024;
/** The kinds of picture there are, by extension. */
export const PICTURE_TYPES: Record<string, string> = { svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
export const pictureType = (path: string): string | undefined => PICTURE_TYPES[/\.(\w+)$/.exec(path)?.[1]?.toLowerCase() ?? ""];

/**
 * Where a theme named by desktop.theme lives, from the root: a name is a directory in
 * /usr/themes; a whole path is that directory (in the image, or the user's own). Null for anything else.
 */
export function themeDir(name: string): string | null {
  if (name.startsWith("/")) {
    const parts = name.split("/").filter(Boolean);
    return parts.length > 0 && !parts.some((p) => p === ".." || p === ".") ? parts.join("/") : null;
  }
  return /^[\w][\w .-]*$/.test(name) && !name.includes("..") ? `${THEMES_DIR}/${name}` : null;
}

/** Reads theme.json (its text, or null if there is none), keeping only what is understood and safe. */
export function parseTheme(text: string | null, fallbackName: string): ThemeFacts {
  let raw: Record<string, unknown> = {};
  try {
    const parsed: unknown = text === null ? {} : JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
  } catch { /* not JSON: all as Classic */ }
  const facts: ThemeFacts = { ...CLASSIC_THEME, name: fallbackName };
  if (typeof raw.name === "string" && raw.name.trim()) facts.name = raw.name.trim().slice(0, 40);
  const bar = raw["title-bar"];
  if (Array.isArray(bar) && bar.every((p) => typeof p === "string" && PARTS.has(p)) && new Set(bar).size === bar.length && bar.includes("title")) facts.titlebar = bar as string[];
  if (raw["title-align"] === "left" || raw["title-align"] === "centre") facts.titleAlign = raw["title-align"];
  if (typeof raw.backdrop === "string" && /^[\w .-]{1,40}$/.test(raw.backdrop)) facts.backdrop = raw.backdrop;
  if (typeof raw["kind-colours"] === "boolean") facts.kindColours = raw["kind-colours"];
  if (raw.style === "Modern") facts.style = "Modern";
  return facts;
}

/** Somewhere a theme's files are: a directory of the image, or what a program handed over. Paths are within the theme. */
export interface Files { read(path: string): Promise<Uint8Array | null>; list(dir: string): Promise<string[]> }
/** Files held in memory, by path. */
export const filesIn = (files: ReadonlyMap<string, Uint8Array>): Files => ({
  read: async (path) => files.get(path) ?? null,
  list: async (dir) => (dir ? [...files.keys()].filter((p) => p.startsWith(`${dir}/`) && !p.includes("/", dir.length + 1)).map((p) => p.slice(dir.length + 1)) : [...files.keys()].filter((p) => !p.includes("/"))).sort(),
});

/**
 * A theme from its files, read together (each is a fetch on a first visit), wherever they are:
 * the same limits and the same reading for the image's and for the user's. Null if it has no
 * theme.json. Only pictures and sprites that are SVG or PNG, plainly named and not too large, are taken.
 */
export async function readTheme(files: Files, fallbackName: string, withSprites = true): Promise<Theme | null> {
  const none = Promise.resolve([] as (Picture & { path: string; name: string })[]);
  const [json, sheet, pics, own, older] = await Promise.all([files.read("theme.json"), files.read("theme.css"), readPictures(files, "pictures", MAX_PICTURES),
    withSprites ? readPictures(files, "!Sprites", MAX_SPRITES) : none, withSprites ? readPictures(files, "sprites", MAX_SPRITES) : none]);
  if (!json) return null;
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  // (A style sheet too large to be one, or that is not text, is left out.)
  const css = sheet && sheet.length <= MAX_CSS && !sheet.includes(0) ? text(sheet) : "";
  // (!Sprites wins over the older name where a theme has both.)
  const sprites = [...older.filter((o) => !own.some((s) => s.name === o.name)), ...own].slice(0, MAX_SPRITES);
  return { ...parseTheme(text(json), fallbackName), css, pictures: pics, sprites };
}

/** The SVG and PNG pictures in a directory ("" for the top of `files`), plainly named and not too large, read together. */
function readPictures(files: Files, dir: string, most: number): Promise<(Picture & { path: string; name: string })[]> {
  return files.list(dir).then((names) => Promise.all(names.slice(0, most).map(async (name) => {
    const m = /^([\w!.-]+)\.(svg|png)$/i.exec(name);
    const path = dir ? `${dir}/${name}` : name;
    const bytes = m ? await files.read(path) : null;
    return m && bytes && bytes.length <= MAX_PICTURE_BYTES ? { path, name: m[1]!.toLowerCase(), type: PICTURE_TYPES[m[2]!.toLowerCase()]!, bytes } : null;
  }))).then((all) => all.filter((p) => p !== null));
}

/** An icon set's sprites: the pictures at the top of its files (the same limits as a theme's), read together. */
export function readIconset(files: Files): Promise<(Picture & { name: string })[]> {
  return readPictures(files, "", MAX_SPRITES);
}

/**
 * Where an icon set named by desktop.iconset is, from the root: its whole path, without the
 * slashes at its ends. Null for "" (the theme's own) and for anything that is not a plain path.
 */
export function iconsetDir(path: string): string | null {
  if (!path.startsWith("/")) return null;
  const parts = path.split("/").filter(Boolean);
  return parts.length > 0 && !parts.some((p) => p === ".." || p === ".") ? parts.join("/") : null;
}

/** The textures there are to choose from: the pictures in /sys/backdrops (their file names), by the name each is chosen by ("brushed-metal.svg" is "Brushed metal"). */
export function backdropNames(files: string[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const file of files) {
    const m = /^(.+)\.(\w+)$/.exec(file);
    if (m && PICTURE_TYPES[m[2]!.toLowerCase()]) names.set(m[1]![0]!.toUpperCase() + m[1]!.slice(1).replaceAll("-", " "), file);
  }
  return names;
}

/** Files as one run of bytes (a line of JSON saying each one's path and length, then their contents), for keeping; and back. */
export function pack(files: ReadonlyMap<string, Uint8Array>): Uint8Array {
  const head = new TextEncoder().encode(`${JSON.stringify([...files].map(([path, bytes]) => [path, bytes.length]))}\n`);
  const out = new Uint8Array(head.length + [...files.values()].reduce((n, b) => n + b.length, 0));
  out.set(head);
  let at = head.length;
  for (const bytes of files.values()) { out.set(bytes, at); at += bytes.length; }
  return out;
}
export function unpack(packed: Uint8Array): Map<string, Uint8Array> | null {
  try {
    const end = packed.indexOf(10);
    const files = new Map<string, Uint8Array>();
    let at = end + 1;
    for (const [path, length] of JSON.parse(new TextDecoder().decode(packed.subarray(0, end))) as [string, number][]) {
      if (typeof path !== "string" || !Number.isInteger(length) || length < 0 || at + length > packed.length) return null;
      files.set(path, packed.slice(at, at += length));
    }
    return files;
  } catch { return null; }
}
