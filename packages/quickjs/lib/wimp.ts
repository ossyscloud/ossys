// ossys/wimp: windows, icons and menus for desktop programs on QuickJS, as ossys.wimp is for
// Python (packages/python/ossys/wimp.py, which says what each kind of window does).
//
//     import * as wimp from "ossys/wimp";
//
//     const win = wimp.createText("Notes");
//     win.setText("hello");
//     for (;;) {
//       const event = wimp.poll();              // waits for something to happen
//       if (event.kind === "window-closed") break;
//     }
//
// The desktop never waits for a program: it moves, resizes and closes windows itself, and a
// program hears what happened when it next calls poll(). Windows and icons are handles, with
// the methods of the interface ossys:desktop/wimp in camelCase (setTitle, setRows, ...); drop()
// closes one.
// What is here is only what saves writing: wimp() is the whole interface.
import * as native from "ossys:native";
import * as ossys from "ossys";
import type { DesktopControl, DesktopEvent, DesktopFileAsk, DesktopFileChoice, DesktopIcon, DesktopInputEvent, DesktopMenuEntry, DesktopRow, DesktopWimp, DesktopWindow } from "ossys/abi";

let service: DesktopWimp | undefined;
/** The Wimp's interface itself, looked up when first wanted. */
export const wimp = (): DesktopWimp => (service ??= ossys.lookup("ossys:desktop/wimp@0.10"));

const NOTHING: DesktopEvent = { kind: "none", target: 0, button: 0, index: -1, text: "", shift: false, x: 0, y: 0 };

/** The next event, waiting up to timeoutMs for one (-1: as long as it takes). Its kind is "none" if the time ran out or a signal arrived first. */
export function poll(timeoutMs = -1): DesktopEvent {
  try {
    const w = wimp();
    // (Made again after a freeze for what is left of its time: the timeout is its last word.)
    native.timed(4);
    return w.poll(timeoutMs);
  } catch (e) {
    if (e instanceof ossys.OssysError && e.code === "interrupted") return { ...NOTHING };
    throw e;
  }
}

/** The icons the system has handed this program (a service with an icon): call it first, then poll; the event that started the program is waiting. */
export const takeIcons = (): DesktopIcon[] => wimp().takeIcons();
/** Puts an icon on the icon bar: on the "right", where running tasks go, or on the "left". */
export const createIcon = (name: string, sprite = "application", side: "left" | "right" = "right"): DesktopIcon => wimp().createIcon(name, sprite, side);
/** A window of text the user can edit. */
export const createText = (title: string): DesktopWindow => wimp().createText(title);
/** A window of rows: give it rows with setRows() (see row()). */
export const createTable = (title: string): DesktopWindow => wimp().createTable(title);
/** A window to draw in: window.draw(commands), one text command to a line. */
export const createCanvas = (title: string, width = 400, height = 300): DesktopWindow => wimp().createCanvas(title, width, height);
/** A window holding a terminal; terminal() on it gives the terminal as a file. */
export const createTerminal = (title: string, cols = 80, rows = 24): DesktopWindow => wimp().createTerminal(title, cols, rows);
/** A box with a message, an optional field to type in, and buttons: box-choice carries the button's index and the field's text. */
export const createBox = (title: string, message: string, field?: string, buttons: string[] = ["OK"]): DesktopWindow => wimp().createBox(title, message, field, buttons);

/**
 * Asks the user for a file of OSSys's own in the system's chooser (title: what for; start: the directory it opens at,
 * "" for home; types: the extensions shown, none for every file). The answer is one file-chosen event whose target is
 * the handle's id(): its text the paths, one to a line, its index how many (0: cancelled). Drop the handle once the
 * answer has come; dropping it sooner withdraws the request.
 */
export const chooseFile = (title = "", start = "", types: string[] = [], several = false, directory = false): DesktopFileChoice =>
  wimp().chooseFile({ title, start, types, several, directory });
/**
 * As chooseFile, with all a program's own file dialog has (ADR 0164): a place to save (kind "save"), types to pull down, questions
 * and buttons beside the file. After the file-chosen event, answer() on the handle gives what the user left them at.
 */
export const askFile = (ask: Partial<DesktopFileAsk>): DesktopFileChoice =>
  wimp().askFile({ title: "", start: "", kind: "open", name: "", filters: [], filter: 0, questions: [], buttons: [], more: "", replace: true, hidden: false, ...ask });

const control = (c: Partial<DesktopControl> & { kind: DesktopControl["kind"] }): DesktopControl =>
  ({ kind: c.kind, name: c.name ?? "", label: c.label ?? "", value: String(c.value ?? ""), options: (c.options ?? []).map(String) });
/** A form of controls (kind, name, and any of label, value, options): a button press arrives as form-button with its name in text. */
export const createForm = (title: string, controls: (Partial<DesktopControl> & { kind: DesktopControl["kind"] })[]): DesktopWindow => wimp().createForm(title, controls.map(control));

/** One row of a table window: a heading, or a label with a value, a bar (0 to 100, -1 for none) and a short extra value before the value. */
export const row = (label: string, value = "", bar = -1, heading = false, extra = ""): DesktopRow => ({ label, value, bar, heading, extra });

/**
 * Shows a menu where the menu button was last pressed; the choice arrives as menu-choice. An
 * entry is its text, or any of text, info (lines for an info box), parent (the index of the
 * entry it sits under), disabled, field (text to start a typing field with), ticked, keys (a
 * shortcut to show) and separator (a line after it).
 */
export function showMenu(title: string, entries: (string | Partial<DesktopMenuEntry>)[]): void {
  wimp().showMenu(title, entries.map((entry) => {
    const e = typeof entry === "string" ? { text: entry } : entry;
    return { text: e.text ?? "", info: e.info ?? [], parent: e.parent ?? -1, disabled: e.disabled ?? false, field: e.field, ticked: e.ticked ?? false, keys: e.keys ?? "", separator: e.separator ?? false };
  }));
}

const FORMATS = { RGBX: 0, BGRX: 1 } as const;
/** A negative errno from a surface call, as an error. */
const checked = (r: number, what: string): number => {
  if (r < 0) throw new ossys.OssysError(`errno ${-r}`, what);
  return r;
};

/**
 * A pixel surface shown in a canvas window: the program draws its own pixels.
 *
 *     const win = wimp.createCanvas("Plasma", 320, 200);
 *     const s = new wimp.Surface(win, 320, 200);   // shown in win from now on
 *     s.pixels.set([255, 0, 0, 0], 0);              // pixel (0, 0) red
 *     s.present();                                  // or s.present([x, y, w, h], ...) for parts
 *     s.wait();                                     // until the screen has taken it (a frame)
 *
 * `pixels` is width * height * 4 bytes, rows from the top, in the surface's format: "RGBX"
 * (red, green, blue, unused; as words of a Uint32Array over the same buffer, 0x00BBGGRR) or
 * "BGRX" (0x00RRGGBB words). It is the program's own memory: present() copies the rectangles
 * given (all of it when none are) to the screen's side, making every pixel opaque, and never
 * waits; wait() waits until the screen has taken the last present, pacing the program to the
 * display. On "window-resized" (x, y the new size), resize(x, y) gives a surface of that size.
 * Only where there is a screen: otherwise the constructor throws (errno 19 or 38).
 *
 * On a dense screen (screenDensity() above 1) a surface one pixel to the desktop's is stretched,
 * and fuzzy. To be sharp, ask for more: `new wimp.Surface(win, 320, 200, "RGBX", wimp.screenDensity())`.
 * Width and height are still the window's size on the desktop, as createCanvas took them, but
 * the surface has Math.round(width * density) by Math.round(height * density) pixels (`width`,
 * `height`; `density` says how many to each of the desktop's), and from then on everything the
 * window says is in the surface's pixels: window-resized (resize takes its size as it comes),
 * pointer positions and raw input. The window keeps its size and place on the desktop. `density`
 * is 1 (as without it) where the window cannot be drawn finer: one with a work area, or a desktop
 * too old to know how. It is read once: a later change of screen leaves the window as it was made.
 */
export class Surface {
  token = 0;
  width = 0;
  height = 0;
  /** The number of the last present, for wait(). */
  last = 0;
  pixels = new Uint8Array(0);
  readonly window: DesktopWindow;
  readonly format: keyof typeof FORMATS;
  /** The surface's pixels to each of the desktop's, across and down: 1 unless it asked for more and the window could. */
  readonly density: number = 1;
  constructor(window: DesktopWindow, width: number, height: number, format: keyof typeof FORMATS = "RGBX", density = 1) {
    if (!(format in FORMATS)) throw new TypeError("format is RGBX or BGRX");
    this.window = window;
    this.format = format;
    if (density !== 1) {
      try { if (window.setDensity(density)) this.density = density; } catch { /* (A desktop without set-density: drawn one to one.) */ }
    }
    if (this.density !== 1) { width = Math.round(width * this.density); height = Math.round(height * this.density); }
    this.resize(width, height);
  }

  /** Shows a new surface of this size in the window in place of the old one (its pixels start black). */
  resize(width: number, height: number): void {
    const token = checked(native.surfaceCreate(width, height, FORMATS[this.format]), "surface-create");
    try {
      this.window.attachSurface(token);
    } catch (e) {
      native.surfaceFree(token);
      throw e;
    }
    if (this.token) native.surfaceFree(this.token);
    Object.assign(this, { token, width, height, last: 0, pixels: new Uint8Array(width * height * 4) });
  }

  /** Shows the rectangles [x, y, width, height] of `pixels` given (clipped to the surface), or all of it; the present's number, for wait(). */
  present(...rects: [number, number, number, number][]): number {
    const clipped: number[] = [];
    const all: [number, number, number, number][] = rects.length ? rects : [[0, 0, this.width, this.height]];
    for (const [x, y, w, h] of all) {
      const x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(this.width, x + w), y1 = Math.min(this.height, y + h);
      if (x1 > x0 && y1 > y0) clipped.push(x0, y0, x1 - x0, y1 - y0);
    }
    if (clipped.length) this.last = checked(native.surfacePresent(this.token, this.pixels, this.width * 4, Int32Array.from(clipped)), "surface-present");
    return this.last;
  }

  /** Waits until the screen has taken present `n` (the last by default): true, or false when timeoutMs (-1: no limit) ran out first, as before the window shows. */
  wait(timeoutMs = 100, n = this.last): boolean { return checked(native.surfaceWait(this.token, n, timeoutMs), "surface-wait") === 1; }

  /** Fills a rectangle (the whole surface by default) with [red, green, blue]. */
  fill([r, g, b]: [number, number, number], x = 0, y = 0, w = this.width, h = this.height): void {
    const x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(this.width, x + w), y1 = Math.min(this.height, y + h);
    if (x1 <= x0 || y1 <= y0) return;
    const word = this.format === "BGRX" ? (r << 16) | (g << 8) | b : (b << 16) | (g << 8) | r;
    const words = new Uint32Array(this.pixels.buffer);
    for (let row = y0; row < y1; row++) words.fill(word, row * this.width + x0, row * this.width + x1);
  }

  /** Whether it is shown in a window; whether that window is in sight now. */
  get attached(): boolean { return (checked(native.surfaceState(this.token), "surface-state") & 1) !== 0; }
  get shown(): boolean { return (checked(native.surfaceState(this.token), "surface-state") & 2) !== 0; }
  /** How many frames the screen has taken from it. */
  get frames(): number { return checked(native.surfaceFrames(this.token), "surface-frames"); }
  /** Lets the surface go here (the window keeps its last picture). */
  free(): void {
    if (this.token) native.surfaceFree(this.token);
    this.token = 0;
  }
}

/**
 * How many of the screen's pixels there are to each of the desktop's, across and down (1, 1.5, 2...): the browser's
 * device pixel ratio times the desktop's Zoom, never under 1 (1 where the desktop does not say). A program drawing its own
 * pixels may draw that many finer to be sharp (Surface's `density`).
 */
export function screenDensity(): number {
  try {
    const d = Number(wimp().getOption("display.density") || 1);
    return Number.isFinite(d) ? Math.max(1, d) : 1;
  } catch { return 1; }
}

/** An event as poll() gives it, with the raw input details of poll-input. */
export type InputEvent = DesktopEvent & Omit<DesktopInputEvent, "event">;

/**
 * Up to `most` events at once, with their raw input details, waiting up to timeoutMs for the
 * first; [] if the time ran out or a signal came. For a canvas with raw input
 * (window.setInput(true, text)), in place of poll(). The details are code and key (the DOM's
 * KeyboardEvent.code and .key), location, modifiers (Shift 1, Ctrl 2, Alt 4, Meta 8, Caps Lock
 * 16, Num Lock 32, AltGr 64), buttons (bit n-1 for button n), repeat, time, dx and dy; see
 * ossys.wimp.poll_input in Python for the kinds.
 */
export function pollInput(timeoutMs = -1, most = 64): InputEvent[] {
  try {
    const w = wimp();
    // (Made again after a freeze for what is left of its time: the timeout is 8 bytes from the end.)
    native.timed(8);
    return w.pollInput(timeoutMs, most).map(({ event, ...more }) => ({ ...event, ...more }));
  } catch (e) {
    if (e instanceof ossys.OssysError && e.code === "interrupted") return [];
    throw e;
  }
}

/** One of the desktop's stored options, or `fallback` if it has never been set. */
export const getOption = (name: string, fallback = ""): string => wimp().getOption(name) || fallback;
/** Sets a stored option; it is kept between sessions. */
export const setOption = (name: string, value: unknown): void => wimp().setOption(name, String(value));
/** Shows the desktop, or (false) the system console. */
export const show = (desktop = true): void => wimp().show(desktop);
