// What a canvas window can have beyond drawing commands:
// a pixel surface its owner presents to, raw input, a pointer shape of its own, and pointer lock.
//
// Surfaces: every animation frame, for each canvas showing one, the page looks at the surface's
// header; if the program has presented since, it takes the damage list, copies those rectangles out
// of the shared buffer into an ImageData of its own (ImageData cannot be made over shared memory)
// and puts them on the canvas, then says so in the header (present-complete). A window out of sight
// (iconised, a tab behind another, on another workspace, or the console showing) is not drawn: its
// presents are taken at once and it is drawn whole when it is seen again. Nothing here ever waits.
//
// Raw input: key-down and key-up with the DOM's code, key and location; text apart from keys (with
// dead keys and input methods, through a hidden text area) when asked for; every pointer movement (at
// most one an animation frame), real button numbers, enter and leave, the wheel, pointer lock, and
// key-ups for every key held when the window loses the keyboard. A window that has not asked for it
// behaves exactly as before: desktop.ts's own handlers run and these do nothing.
//
// A pointer grab: while the owner holds one, a transparent layer over the room windows
// have (under the desktop's menus, never over the icon bar) takes every pointer movement, button and wheel
// and sends them as this window's, at positions relative to its canvas. It ends when the owner lets go,
// the window goes, or Escape was pressed and the grab is still held a second later (grab-ended).
import { SURFACE, SURFACE_STATE, INPUT_MOD, clipRect, frameSurfaceOf, surfaceOf, surfaceTaken, takeDamage, type SurfaceRect } from "@ossys/abi";
import type { DisplayEvent, RawInputKind } from "@ossys/kernel";
import type { Video, VideoLayers } from "./video-layer.ts";

interface Shown { header: Int32Array; pixels: Uint8Array; width: number; height: number; image: ImageData; taken: number }

// Frame surfaces: a program drawing with WebGL in its own worker sends each finished
// frame, an ImageBitmap, over a port of its own, which reaches the page once, with the first surface-attach of it. The
// ports are kept here by the surface's KEY until the canvas showing it goes.
interface Frames { header: Int32Array; key: number; port: MessagePort; queue: { seq: number; bitmap: ImageBitmap }[] }
/** The most frames waiting to be shown (the writer keeps no more than this on their way: more are let go, oldest first). */
const FRAMES_QUEUED = 3;
const framePorts = new Map<number, MessagePort>();
/** A frame surface's port, handed over with its first surface-attach: kept for the canvas that shows it. */
export function keepFramePort(buffer: unknown, port: MessagePort): void {
  const f = frameSurfaceOf(buffer);
  if (f) framePorts.set(f.key, port);
  else port.close();
}

// Video layers (video-layer.ts, ADR 0159): the control block and port of each process that decodes video through its
// helper, by process, from its first surface until it ends. The layers' code is loaded when a surface first asks for one.
const videos = new Map<number, Video>();
export function keepVideo(owner: number, video: Video): void { videos.get(owner)?.port.close(); videos.set(owner, video); }
export function dropVideo(owner: number): void { videos.get(owner)?.port.close(); videos.delete(owner); }
let layers: typeof VideoLayers | Promise<void> | undefined;

/** CSS cursors a program may name (set-pointer); "" is the desktop's own pointer, "none" hides it. */
const SHAPES = new Set(["", "none", "default", "pointer", "text", "vertical-text", "crosshair", "move", "wait", "progress", "help", "not-allowed", "no-drop", "grab", "grabbing", "all-scroll", "cell", "copy", "alias", "context-menu", "zoom-in", "zoom-out",
  "col-resize", "row-resize", "n-resize", "e-resize", "s-resize", "w-resize", "ne-resize", "nw-resize", "se-resize", "sw-resize", "ew-resize", "ns-resize", "nesw-resize", "nwse-resize"]);
/** The DOM's buttons (event.buttons bits: 1 left, 2 right, 4 middle, 8 back, 16 forward) as numbered here: 1 left, 2 middle, 3 right, 4 back, 5 forward. */
const BUTTON_OF_BIT: [number, number][] = [[1, 1], [4, 2], [2, 3], [8, 4], [16, 5]];
/** The keys the desktop keeps even from a window with raw input (the window switcher's is Ctrl-` or Alt-`, with or without Shift). */
export const kept = (e: KeyboardEvent): boolean =>
  e.key === "F12" || (e.ctrlKey && !e.shiftKey && e.key === "F2") || (e.ctrlKey && e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight"))
  || (e.code === "Backquote" && (e.ctrlKey || e.altKey));
/**
 * The keys the desktop keeps from a window that takes its keys (set-capture-keys, desktop 0.38.0, ADR 0125): only the
 * window switcher's and Shift-Ctrl-F12, so that the keyboard can always be taken back. Changing what a whole emulated
 * machine may have is this line alone.
 */
export const keptFromCapture = (e: KeyboardEvent): boolean =>
  (e.code === "Backquote" && (e.ctrlKey || e.altKey)) || (e.ctrlKey && e.shiftKey && e.key === "F12");
/**
 * Whether the keyboard is with a window that takes the desktop's keys: the page's own handlers of F12, Ctrl-F2,
 * Ctrl-Alt-Left and -Right, Ctrl-PageUp and -PageDown, Alt-T and (in full screen) Ctrl-T and Ctrl-Tab then leave them to it. (Marked on the element with the
 * keyboard, so nothing is looked up for any other.)
 */
export const keysTaken = (): boolean => (document.activeElement as HTMLElement | null)?.dataset?.keys === "all";

/** Every live canvas with a surface: looked at once an animation frame. */
const live = new Set<LiveCanvas>();
let scheduled = false;
const tick = () => {
  scheduled = false;
  for (const c of live) c.frame();
  if (live.size > 0) schedule();
};
const schedule = () => { if (!scheduled) { scheduled = true; requestAnimationFrame(tick); } };
// (A browser tab out of sight runs no animation frames: its surfaces are told at once that they are not shown, and when
// it is seen again the frames that follow say so. LiveHost.hidden counts the tab.)
if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => { for (const c of live) c.frame(); });

export interface LiveHost {
  send(event: DisplayEvent): void;
  /** The desktop's magnification (display.scale): pointer positions are divided by it. */
  scale(): number;
  /** The same down the canvas, where it differs (a picture shown in a shape of its own, set-fit-shape): scale() otherwise. */
  scaleDown(): number;
  /** Whether the window can be seen just now (the browser's tab too). */
  hidden(): boolean;
  /** Whether a press in it gives it the keyboard (not for a popup). */
  takesFocus?(): boolean;
  /** Where a pointer grab's layer goes: the room windows have. */
  layer?(): HTMLElement;
  /** Whether the wheel scrolls the window's work area (desktop 0.28.0), rather than going to the owner. */
  scrolls?(): boolean;
  /** The text of the browser's own clipboard, as the user pastes (never at another time): the desktop's is to have it, before the key that pastes. */
  pasted?(text: string): void;
}

/** How long a key that pastes waits for the browser's paste, which comes at once where it comes at all. */
const PASTE_MS = 60;
/** Ctrl-V, Cmd-V, either with Shift, and Shift-Insert. */
const pastes = (e: KeyboardEvent): boolean => !e.altKey && !e.getModifierState("AltGraph") && (e.code === "Insert" || e.key === "Insert"
  ? e.shiftKey && !e.ctrlKey && !e.metaKey && e.key === "Insert"
  : e.ctrlKey !== e.metaKey && (e.key.toLowerCase() === "v" || (e.code === "KeyV" && !/^[a-z]$/i.test(e.key))));

/** How long after Escape a pointer grab still held is ended by the desktop. */
const GRAB_ESCAPE_MS = 1000;

export class LiveCanvas {
  readonly id: number;
  readonly canvas: HTMLCanvasElement;
  readonly #host: LiveHost;
  #ctx: CanvasRenderingContext2D;
  #shown: Shown | null = null;
  #frames: Frames | null = null;
  #whole = false;
  raw = false;
  #wantsText = false;
  #area: HTMLTextAreaElement | null = null;
  /** A text area that has the keyboard only while a key that pastes waits for the browser's paste (#awaitPaste). */
  #paster: HTMLTextAreaElement | null = null;
  /** The desktop's keys are the owner's while it has the keyboard (set-capture-keys). */
  #captures = false;
  /** When the middle button was last pressed: a paste the browser makes for it (the primary selection, on Linux) is no typing. */
  #middleAt = -Infinity;
  /** Keys held down (by code), for key-ups when the keyboard goes elsewhere. */
  readonly #held = new Set<string>();
  /** Buttons held (the DOM's bits), and the click count of the last press. */
  #buttons = 0;
  #clicks = 0;
  #last = { time: 0, x: 0, y: 0, button: 0 };
  /** Where the pointer was last, and a movement not yet sent (sent at the next animation frame, or before anything else). */
  #at = { x: 0, y: 0 };
  #move: { x: number; y: number; dx: number; dy: number; mods: number; time: number } | null = null;
  #moveDue = false;
  #focused = false;
  /** Pointer lock: asked for and not yet given (it is asked again at the next press in the window). */
  #lockWanted = false;
  #locked = false;
  /** The lock was held and the browser took it (its Escape) while the owner still wants it: the press that takes it back is not the owner's. */
  #lockLost = false;
  /** Buttons pressed only to take the lock back: neither their press nor their release is passed on. */
  #taking = 0;
  /** A pointer grab: its layer, and the timer Escape started. */
  #grab: HTMLElement | null = null;
  #escape: ReturnType<typeof setTimeout> | undefined;

  constructor(id: number, canvas: HTMLCanvasElement, host: LiveHost) {
    this.id = id;
    this.canvas = canvas;
    this.#host = host;
    this.#ctx = canvas.getContext("2d")!;
    this.#listen(canvas);
    document.addEventListener("pointerlockchange", this.#lockChanged);
    document.addEventListener("pointerlockerror", this.#lockFailed);
  }

  /** Whether a button is held in the window (a drag out of it may start, desktop 0.28.0). */
  get held(): boolean { return this.#buttons !== 0; }

  /** Where the keyboard goes in this window: the hidden text area while text is wanted (or an on-screen keyboard has been, `field`), else the canvas. */
  get focusTarget(): HTMLElement { return (this.raw && (this.#wantsText ? this.#area : this.#lent)) || this.canvas; }

  // What an on-screen keyboard writes in, and writes (touch.ts, which alone asks for these).
  /** A text area a program that wants no text is lent, for a keyboard to come for: from then on it has the window's keyboard. */
  #lent: HTMLTextAreaElement | null = null;
  field(): HTMLTextAreaElement {
    if (this.#wantsText && this.#area) return this.#area;
    if (!this.#lent) { this.#lent = this.#textArea(); this.#markKeys(); }
    return this.#lent;
  }
  get wantsText(): boolean { return this.#wantsText; }
  /** A key pressed or let go, as a keyboard's. */
  press(code: string, key: string, down: boolean, mods = 0, repeat = false): void {
    if (!this.raw) return;
    if (down) this.#held.add(code); else if (!this.#held.delete(code)) return;
    this.#input(down ? "key-down" : "key-up", { code, key, mods, repeat, location: /^(Shift|Control)Left$/.test(code) ? 1 : 0 });
  }
  write(text: string): void { if (this.#wantsText) this.#input("text", { text }); }

  /** How many times its owner has shown something new in its surface (null: it draws otherwise). */
  get presents(): number | null {
    const header = (this.#frames ?? this.#shown)?.header;
    return header ? Atomics.load(header, SURFACE.SEQ) : null;
  }

  // ---- The surface ------------------------------------------------------------------------------

  /** The process whose surface it shows, the surface's token, and the video layers behind it. */
  #owner = 0;
  #token = 0;
  #layers: VideoLayers | null = null;

  /** The video layers of a surface that has any, put where they stand (a surface that has none costs one word read a frame). */
  #video(header: Int32Array, hidden: boolean): void {
    if (Atomics.load(header, SURFACE.VIDEO) === 0) return;
    const video = videos.get(this.#owner);
    if (this.#layers && (!video || !this.#layers.of(video))) { this.#layers.dispose(); this.#layers = null; }
    if (!video) return;
    if (typeof layers !== "function") { layers ??= import("./video-layer.ts").then((m) => { layers = m.VideoLayers; }, () => { layers = undefined; }); return; }
    this.#layers ??= new layers(this.canvas, video);
    this.#layers.frame(this.#token, hidden);
  }

  /** Shows a surface (null: none; the canvas keeps what it last showed and takes drawing commands again), `owner`'s, which it knows as `token`. */
  attach(buffer: SharedArrayBuffer | null, owner = this.#owner, token = 0): void {
    if (owner !== this.#owner) { this.#layers?.dispose(); this.#layers = null; }
    this.#owner = owner;
    this.#token = token;
    this.#letFramesGo();
    const f = buffer ? frameSurfaceOf(buffer) : null;
    const port = f ? framePorts.get(f.key) : undefined;
    if (f && port) {
      if (this.#shown) this.attach(null, owner, token);
      this.#frames = { header: f.header, key: f.key, port, queue: [] };
      port.onmessage = (e: MessageEvent<{ seq?: number; bitmap?: ImageBitmap }>) => this.#frameCame(e.data);
      this.#sizeWords(f.header);
      Atomics.store(f.header, SURFACE.STATE, SURFACE_STATE.ATTACHED | (this.#host.hidden() ? 0 : SURFACE_STATE.SHOWN));
      Atomics.notify(f.header, SURFACE.STATE);
      live.add(this);
      schedule();
      return;
    }
    if (this.#shown) {
      // The surface shown before is let go: a writer waiting on it is woken, and finds it unattached.
      Atomics.store(this.#shown.header, SURFACE.STATE, 0);
      Atomics.notify(this.#shown.header, SURFACE.STATE);
      surfaceTaken(this.#shown.header, Atomics.load(this.#shown.header, SURFACE.SEQ));
    }
    this.#shown = null;
    const s = buffer && !f ? surfaceOf(buffer) : null;
    if (!s) { live.delete(this); return; }
    // (Until it is first presented to, the canvas keeps its old picture, over the window's grey rather than the paper's white.)
    // (With video layers behind it, nothing: they are to show where it is clear.)
    this.canvas.style.background = this.#layers ? "transparent" : "var(--window-bg)";
    this.#shown = { ...s, image: new ImageData(s.width, s.height), taken: 0 };
    this.#whole = Atomics.load(s.header, SURFACE.SEQ) !== 0;
    live.add(this);
    this.frame();
    schedule();
  }

  /**
   * The canvas changed size (the picture is clipped, or has room beside it): everything is drawn again. (A frame surface's
   * program finds the new size there by the time it is told window-resized, so that it can draw at once at that size.)
   */
  resized(): void {
    this.#whole = this.#shown !== null && this.#shown.taken !== 0;
    if (this.#frames) this.#sizeWords(this.#frames.header);
  }

  /** The canvas's size, for a frame surface's drawing buffer to follow. */
  #sizeWords(h: Int32Array): void {
    if (h[SURFACE.CANVAS_W] !== this.canvas.width || h[SURFACE.CANVAS_H] !== this.canvas.height) {
      Atomics.store(h, SURFACE.CANVAS_W, this.canvas.width);
      Atomics.store(h, SURFACE.CANVAS_H, this.canvas.height);
    }
  }

  /**
   * A frame came: it waits its turn, one shown each animation frame in order (as a swap chain shows them), so a writer
   * that waits while two are unshown is paced a frame a refresh, and one slower than that is shown as fast as it goes.
   * While the browser's tab is hidden (no animation frames run) it is shown at once.
   */
  #frameCame(data: { seq?: number; bitmap?: ImageBitmap }): void {
    const f = this.#frames;
    if (!f || typeof data?.seq !== "number" || !(data.bitmap instanceof ImageBitmap)) { data?.bitmap?.close?.(); return; }
    f.queue.push({ seq: data.seq, bitmap: data.bitmap });
    while (f.queue.length > FRAMES_QUEUED) f.queue.shift()!.bitmap.close();
    if (document.hidden) while (f.queue.length) this.#showFrame(f, f.queue.shift()!);
  }

  #showFrame(f: Frames, got: { seq: number; bitmap: ImageBitmap }): void {
    const { bitmap } = got;
    if (!this.#host.hidden()) {
      // Opaque, as a window is: what the bitmap holds is shown over black (a picture with alpha shows its colours as they are).
      const ctx = this.#ctx;
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      // (With video behind it, clear where the program left it clear.)
      const clear = this.#layers?.shown === true;
      ctx.globalCompositeOperation = clear ? "copy" : "source-over";
      if (!clear) {
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, bitmap.width, bitmap.height);
      }
      ctx.drawImage(bitmap, 0, 0);
      ctx.restore();
      bitmap.close();
    } else {
      if (this.#frameOwed !== bitmap) this.#frameOwed?.close();
      this.#frameOwed = bitmap;
    }
    surfaceTaken(f.header, got.seq);
  }
  /** The last frame that came while the window was out of sight, shown when it is seen again. */
  #frameOwed: ImageBitmap | null = null;

  #letFramesGo(): void {
    const f = this.#frames;
    if (!f) return;
    this.#frames = null;
    f.port.onmessage = null;
    for (const q of f.queue) q.bitmap.close();
    this.#frameOwed?.close();
    this.#frameOwed = null;
    Atomics.store(f.header, SURFACE.STATE, 0);
    Atomics.notify(f.header, SURFACE.STATE);
    surfaceTaken(f.header, Atomics.load(f.header, SURFACE.SEQ));
    live.delete(this);
  }

  /** Takes what the surface's owner has presented since the last frame, if any, and shows it. */
  frame(): void {
    const fr = this.#frames;
    if (fr) {
      const hidden = this.#host.hidden();
      const state = SURFACE_STATE.ATTACHED | (hidden ? 0 : SURFACE_STATE.SHOWN);
      if (Atomics.load(fr.header, SURFACE.STATE) !== state) { Atomics.store(fr.header, SURFACE.STATE, state); Atomics.notify(fr.header, SURFACE.STATE); }
      this.#sizeWords(fr.header);
      this.#video(fr.header, hidden);
      const next = fr.queue.shift();
      if (next) {
        this.#frameOwed?.close();
        this.#frameOwed = null;
        this.#showFrame(fr, next);
      } else if (this.#frameOwed && !hidden) {
        const owed = this.#frameOwed;
        this.#frameOwed = null;
        this.#showFrame(fr, { seq: Atomics.load(fr.header, SURFACE.TAKEN), bitmap: owed });
      }
      return;
    }
    const s = this.#shown;
    if (!s) return;
    const h = s.header;
    const hidden = this.#host.hidden();
    const state = SURFACE_STATE.ATTACHED | (hidden ? 0 : SURFACE_STATE.SHOWN);
    if (Atomics.load(h, SURFACE.STATE) !== state) { Atomics.store(h, SURFACE.STATE, state); Atomics.notify(h, SURFACE.STATE); }
    this.#video(h, hidden);
    const seq = Atomics.load(h, SURFACE.SEQ);
    if (seq === s.taken && !this.#whole) return;
    const damage = takeDamage(h);
    if (!damage) return; // (The writer holds the list for a moment: next frame.)
    if (hidden) {
      // Out of sight: nothing is drawn, the program is not held up, and the whole is drawn when it is seen.
      if (seq !== s.taken) this.#whole = true;
      s.taken = seq;
      surfaceTaken(h, seq);
      return;
    }
    const width = Math.min(s.width, this.canvas.width), height = Math.min(s.height, this.canvas.height);
    const rects = this.#whole || damage.all ? [[0, 0, s.width, s.height] as SurfaceRect] : damage.rects;
    const out = new Uint8Array(s.image.data.buffer);
    for (const r of rects) {
      const c = clipRect(r, width, height);
      if (!c) continue;
      const [x, y, w, hh] = c;
      for (let row = y; row < y + hh; row++) {
        const at = (row * s.width + x) * 4;
        out.set(s.pixels.subarray(at, at + w * 4), at);
      }
      this.#ctx.putImageData(s.image, 0, 0, x, y, w, hh);
    }
    this.#whole = false;
    s.taken = seq;
    surfaceTaken(h, seq);
  }

  // ---- Input --------------------------------------------------------------------------------------

  /** Raw input on or off, and whether text (apart from keys) is wanted. */
  setInput(raw: boolean, text: boolean): void {
    const had = document.activeElement === this.focusTarget;
    if (!raw) this.#lose();
    this.raw = raw;
    this.#wantsText = raw && text;
    if (this.#wantsText && !this.#area) this.#area = this.#textArea();
    this.#markKeys();
    if (had) this.focusTarget.focus();
    // (A window given the keyboard before it asked for raw input, as a new window is, hears now that it has it.)
    if (raw && !this.#focused && (document.activeElement === this.canvas || (this.#area && document.activeElement === this.#area))) {
      this.#focused = true;
      this.#input("focus-in");
    }
  }

  /** Whether the desktop's keys are the owner's while the window has the keyboard (set-capture-keys, ADR 0125). */
  captureKeys(on: boolean): void {
    this.#captures = on;
    this.#markKeys();
  }

  /** The mark the page's own key handlers look for (keysTaken), on whatever in the window may have the keyboard: only with raw input. */
  #markKeys(): void {
    for (const el of [this.canvas, this.#area, this.#lent, this.#paster]) {
      if (!el) continue;
      if (this.#captures && this.raw) el.dataset.keys = "all";
      else delete el.dataset.keys;
    }
  }

  /**
   * The window was brought to the front by its furniture while it already had the keyboard: no focus comes, so the
   * program is told as it is when the keyboard comes with a raise (a canvas that stays where it is pressed, whose
   * owner keeps its own stack: RISC OS's windows).
   */
  raisedWithKeyboard(): void {
    if (this.raw && this.#focused) this.#input("focus-in");
  }

  /** The pointer's shape over the canvas: a CSS cursor name (SHAPES), or a picture with its hot spot. */
  setPointer(shape: string): void {
    if (!SHAPES.has(shape)) return;
    this.canvas.style.cursor = shape;
    if (this.#grab) this.#grab.style.cursor = shape;
  }
  setPointerImage(width: number, height: number, rgba: Uint8Array, hotX: number, hotY: number): void {
    if (width < 1 || height < 1 || width > 128 || height > 128 || rgba.length < width * height * 4) return;
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(rgba.slice(0, width * height * 4)), width, height), 0, 0);
    const x = Math.min(width - 1, Math.max(0, hotX)), y = Math.min(height - 1, Math.max(0, hotY));
    this.canvas.style.cursor = `url(${c.toDataURL("image/png")}) ${x} ${y}, auto`;
    if (this.#grab) this.#grab.style.cursor = this.canvas.style.cursor;
  }

  /** A pointer grab, held or let go by the owner. */
  grab(on: boolean): void {
    if (!on) return this.#ungrab(false);
    const layer = this.#host.layer?.();
    if (this.#grab || !layer) return;
    const el = document.createElement("div");
    el.className = "pointer-grab";
    el.style.cursor = this.canvas.style.cursor;
    layer.append(el);
    this.#grab = el;
    this.#pointerListeners(el, true);
    window.addEventListener("keydown", this.#grabKey, true);
  }

  #ungrab(ended: boolean): void {
    if (!this.#grab) return;
    this.#grab.remove();
    this.#grab = null;
    clearTimeout(this.#escape);
    window.removeEventListener("keydown", this.#grabKey, true);
    if (ended) this.#input("grab-ended");
  }

  /** Escape (which still goes to the owner): if the grab is held a second later, the desktop ends it. */
  readonly #grabKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !this.#grab) return;
    clearTimeout(this.#escape);
    this.#escape = setTimeout(() => this.#ungrab(true), GRAB_ESCAPE_MS);
  };

  /** Pointer lock, asked for or given up by the owner. The browser wants a press or a key first: if it refuses, the next press in the window asks again. */
  lock(on: boolean): void {
    this.#lockWanted = on;
    this.#lockLost = false;
    if (!on) {
      if (document.pointerLockElement === this.canvas) document.exitPointerLock();
      return;
    }
    if (document.pointerLockElement === this.canvas) { this.#input("pointer-lock", { text: "on" }); return; }
    this.#askLock();
  }

  /** The window has gone. */
  dispose(): void {
    this.#pasted();
    const key = this.#frames?.key;
    this.attach(null);
    this.#layers?.dispose();
    this.#layers = null;
    // (The port goes with the window that showed it: a frame surface is shown in one window.)
    if (key !== undefined) { framePorts.get(key)?.close(); framePorts.delete(key); }
    this.#ungrab(false);
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
    document.removeEventListener("pointerlockchange", this.#lockChanged);
    document.removeEventListener("pointerlockerror", this.#lockFailed);
    live.delete(this);
  }

  #askLock(): void {
    try {
      const asked = this.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
      asked?.catch?.(() => this.#lockFailed());
    } catch { this.#lockFailed(); }
  }
  readonly #lockChanged = () => {
    const now = document.pointerLockElement === this.canvas;
    if (now === this.#locked) return;
    this.#locked = now;
    this.#lockLost = !now && this.#lockWanted;
    this.#input("pointer-lock", { text: now ? "on" : "off" });
  };
  readonly #lockFailed = () => {
    // (Refused: the presses are the owner's again.)
    this.#lockLost = false;
    if (!this.#lockWanted || document.pointerLockElement === this.canvas) return;
    this.#input("pointer-lock", { text: "waiting" });
  };

  /** A hidden text area over the canvas, which has the keyboard while text is wanted, for what dead keys and input methods compose. */
  #textArea(): HTMLTextAreaElement {
    const area = document.createElement("textarea");
    area.className = "raw-text";
    area.setAttribute("aria-label", this.canvas.getAttribute("aria-label") ?? "");
    area.autocomplete = "off";
    area.spellcheck = false;
    Object.assign(area.style, { position: "absolute", left: "0", top: "0", width: "1px", height: "1px", opacity: "0", padding: "0", border: "0", resize: "none", pointerEvents: "none" });
    this.canvas.parentElement?.append(area);
    const typed = () => {
      if (!area.value) return;
      this.#input("text", { text: area.value });
      area.value = "";
    };
    // (The middle button is the program's own, Menu for RISC OS's: what the browser pastes for it, the primary selection or
    // the desktop's clipboard in its place (the root's paste handler), is dropped.)
    const middle = () => performance.now() - this.#middleAt < 1000;
    area.addEventListener("paste", (e) => { if (middle()) { e.preventDefault(); e.stopPropagation(); area.value = ""; } });
    area.addEventListener("input", (e) => {
      if ((e as InputEvent).inputType === "insertFromPaste" && middle()) { area.value = ""; return; }
      if (!(e as InputEvent).isComposing) typed();
    });
    area.addEventListener("compositionend", typed);
    this.#listen(area);
    return area;
  }

  #mods(e: KeyboardEvent | MouseEvent): number {
    const state = (k: string) => (typeof e.getModifierState === "function" && e.getModifierState(k));
    return (e.shiftKey ? INPUT_MOD.SHIFT : 0) | (e.ctrlKey ? INPUT_MOD.CTRL : 0) | (e.altKey ? INPUT_MOD.ALT : 0) | (e.metaKey ? INPUT_MOD.META : 0)
      | (state("CapsLock") ? INPUT_MOD.CAPS_LOCK : 0) | (state("NumLock") ? INPUT_MOD.NUM_LOCK : 0) | (state("AltGraph") ? INPUT_MOD.ALT_GRAPH : 0);
  }

  #pos(e: MouseEvent): { x: number; y: number } {
    if (this.#locked) return this.#at;
    const box = this.canvas.getBoundingClientRect();
    return { x: Math.round((e.clientX - box.left) / this.#host.scale()), y: Math.round((e.clientY - box.top) / this.#host.scaleDown()) };
  }

  /** What waits behind a key that pastes, in order (null: nothing waits), and the end of the wait. */
  #behind: DisplayEvent[] | null = null;
  #pasted = () => {};

  #send(event: DisplayEvent): void {
    if (this.#behind) this.#behind.push(event);
    else this.#host.send(event);
  }

  /**
   * A key that pastes is about to be sent, and the browser left to do its own pasting: text copied outside OSSys is known
   * to the page only from that event. The key, and all that comes after it, goes once the event has come and the
   * desktop's clipboard has its text, or shortly without it (nothing to paste, or a browser that sends none here).
   * A text area has the keyboard meanwhile: Firefox sends no paste to a canvas for Shift-Insert or Ctrl-Shift-V.
   */
  #awaitPaste(): void {
    this.#pasted();
    this.#behind = [];
    if (document.activeElement === this.canvas) {
      this.#paster = this.#textArea();
      // (Not the class of one that wants text, for which a phone shows its keyboard.)
      this.#paster.className = "raw-paste";
      this.#markKeys();
      this.#paster.focus({ preventScroll: true });
    }
    const heard = (e: ClipboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (text) this.#host.pasted?.(text);
      this.#pasted();
    };
    const timer = setTimeout(() => this.#pasted(), PASTE_MS);
    window.addEventListener("paste", heard, true);
    this.#pasted = () => {
      this.#pasted = () => {};
      clearTimeout(timer);
      window.removeEventListener("paste", heard, true);
      const paster = this.#paster;
      if (paster && document.activeElement === paster) this.canvas.focus({ preventScroll: true });
      this.#paster = null;
      paster?.remove();
      const events = this.#behind ?? [];
      this.#behind = null;
      for (const event of events) this.#host.send(event);
    };
  }

  #input(kind: RawInputKind, more: Partial<Extract<DisplayEvent, { type: "input" }>> = {}): void {
    // (A movement not yet sent goes first: events keep their order.)
    if (kind !== "pointer-move") this.#flushMove();
    this.#send({ type: "input", id: this.id, kind, x: this.#at.x, y: this.#at.y, button: 0, buttons: this.#ourButtons(), clicks: 0, code: "", key: "", location: 0, mods: 0, repeat: false, dx: 0, dy: 0, time: Math.round(performance.now()) >>> 0, text: "", ...more });
  }

  #ourButtons(): number {
    let mask = 0;
    for (const [bit, n] of BUTTON_OF_BIT) if (this.#buttons & bit) mask |= 1 << (n - 1);
    return mask;
  }

  #flushMove(): void {
    const m = this.#move;
    if (!m) return;
    this.#move = null;
    this.#send({ type: "input", id: this.id, kind: "pointer-move", x: m.x, y: m.y, button: 0, buttons: this.#ourButtons(), clicks: 0, code: "", key: "", location: 0, mods: m.mods, repeat: false, dx: m.dx, dy: m.dy, time: m.time, text: "" });
  }

  /** Presses and releases: whichever of the DOM's button bits changed (a second button while one is held comes as a pointermove). */
  #buttonsNow(e: PointerEvent): void {
    this.#taking &= e.buttons;
    const before = this.#buttons, now = e.buttons & ~this.#taking;
    if (before === now) return;
    this.#buttons = now;
    const at = this.#pos(e);
    this.#at = at;
    const mods = this.#mods(e);
    // A button already held as the pointer came over from elsewhere (an item dragged here, a press begun in another
    // window) is no press in this window: its click count is 0 (desktop 0.29.0). A second button with one held is one.
    const arriving = before === 0 && e.type === "pointermove" && e.button === -1;
    for (const [bit, button] of BUTTON_OF_BIT) {
      if ((before & bit) === (now & bit)) continue;
      // (The buttons word says what is held after this change, as X and SDL expect from their own state.)
      const down = (now & bit) !== 0;
      if (down && arriving) {
        this.#input("pointer-down", { x: at.x, y: at.y, button, clicks: 0, mods, time: Math.round(e.timeStamp) >>> 0 });
        continue;
      }
      if (down) {
        const again = e.timeStamp - this.#last.time < 400 && Math.hypot(at.x - this.#last.x, at.y - this.#last.y) < 6 && this.#last.button === button;
        this.#clicks = again ? this.#clicks + 1 : 1;
        this.#last = { time: e.timeStamp, x: at.x, y: at.y, button };
      }
      this.#input(down ? "pointer-down" : "pointer-up", { x: at.x, y: at.y, button, clicks: down ? this.#clicks : 0, mods, time: Math.round(e.timeStamp) >>> 0 });
    }
  }

  #listen(el: HTMLElement): void {
    const raw = () => this.raw;
    if (el === this.canvas) this.#pointerListeners(el, false);
    el.addEventListener("keydown", (e) => {
      if (!raw() || (this.#captures ? keptFromCapture(e) : kept(e))) return;
      // Text is left to the text area to compose, where it is wanted; everything else is the program's alone.
      const typing = this.#wantsText && el === this.#area && !e.metaKey && (!e.ctrlKey || e.getModifierState("AltGraph"))
        && (e.key.length === 1 || e.key === "Dead" || e.key === "Process" || e.isComposing);
      const paste = !e.isComposing && this.#host.pasted !== undefined && pastes(e);
      if (!typing && !paste) e.preventDefault();
      e.stopPropagation();
      if (e.isComposing || e.key === "Process") return;
      if (paste) this.#awaitPaste();
      this.#held.add(e.code);
      this.#input("key-down", { code: e.code, key: e.key, location: e.location, repeat: e.repeat, mods: this.#mods(e), time: Math.round(e.timeStamp) >>> 0 });
    });
    el.addEventListener("keyup", (e) => {
      if (!raw() || (this.#captures ? keptFromCapture(e) : kept(e))) return;
      e.preventDefault();
      e.stopPropagation();
      if (!this.#held.delete(e.code) && e.isComposing) return;
      this.#input("key-up", { code: e.code, key: e.key, location: e.location, mods: this.#mods(e), time: Math.round(e.timeStamp) >>> 0 });
    });
    el.addEventListener("focus", () => {
      if (!raw() || this.#focused) return;
      this.#focused = true;
      this.#input("focus-in");
    });
    el.addEventListener("blur", () => {
      // (Moving between the canvas and its text area is not losing the keyboard.)
      setTimeout(() => { if (document.activeElement !== this.canvas && document.activeElement !== this.#area && !(this.#lent && document.activeElement === this.#lent) && !(this.#paster && document.activeElement === this.#paster)) this.#lose(); });
    });
  }

  /** The pointer's events on the canvas, or (`grabbing`) on a grab's layer over every window. */
  #pointerListeners(el: HTMLElement, grabbing: boolean): void {
    const raw = () => this.raw;
    el.addEventListener("pointerdown", (e) => {
      if (!raw()) return;
      e.preventDefault();
      if (e.button === 1) this.#middleAt = performance.now();
      // Held while a button is: a drag that leaves the window still belongs to it.
      try { el.setPointerCapture(e.pointerId); } catch { /* (gone) */ }
      if (!grabbing && this.#host.takesFocus?.() !== false) this.focusTarget.focus();
      // (Still wanted, and not held: given up by the browser's Escape, or refused for want of a press. This is one. After
      // the Escape it is only that: a game does not fire as the player comes back to it.)
      if (!grabbing && this.#lockWanted && !this.#locked) {
        if (this.#lockLost) this.#taking |= e.buttons & ~this.#buttons;
        this.#askLock();
      }
      this.#buttonsNow(e);
    });
    // (A middle press would otherwise start the browser's own scrolling.)
    el.addEventListener("mousedown", (e) => { if (raw()) e.preventDefault(); });
    // (Nor its pasting: Firefox on Linux pastes the primary selection for a middle click unless the click itself is refused,
    // into whatever has the keyboard by the time the selection has come, which may be another window.)
    el.addEventListener("auxclick", (e) => { if (raw() && e.button === 1) e.preventDefault(); });
    el.addEventListener("contextmenu", (e) => { if (grabbing) e.preventDefault(); });
    el.addEventListener("pointerup", (e) => { if (raw()) this.#buttonsNow(e); });
    el.addEventListener("pointercancel", (e) => { if (raw()) this.#buttonsNow(e); });
    el.addEventListener("pointermove", (e) => {
      if (!raw()) return;
      if (e.button !== -1 || (e.buttons & ~this.#taking) !== this.#buttons) { this.#buttonsNow(e); return; }
      const at = this.#pos(e);
      this.#at = at;
      const scale = this.#host.scale();
      // (Locked as the document says, not as #locked says: pointerlockchange, which sets that, comes a task later, and a
      // movement made at once, between the two, would be lost.)
      const locked = document.pointerLockElement === this.canvas;
      const dx = locked ? e.movementX / scale : 0, dy = locked ? e.movementY / this.#host.scaleDown() : 0;
      const m = this.#move;
      this.#move = { x: at.x, y: at.y, dx: (m?.dx ?? 0) + dx, dy: (m?.dy ?? 0) + dy, mods: this.#mods(e), time: Math.round(e.timeStamp) >>> 0 };
      if (!this.#moveDue) {
        this.#moveDue = true;
        requestAnimationFrame(() => { this.#moveDue = false; this.#flushMove(); });
      }
    });
    if (!grabbing) {
      el.addEventListener("pointerenter", (e) => { if (raw()) { this.#at = this.#pos(e); this.#input("enter", { mods: this.#mods(e) }); } });
      el.addEventListener("pointerleave", (e) => { if (raw()) { this.#at = this.#pos(e); this.#input("leave", { mods: this.#mods(e) }); } });
    }
    el.addEventListener("wheel", (e) => {
      if (!raw() || this.#host.scrolls?.()) return;
      e.preventDefault();
      // In notches: the DOM's pixels (about 100 a notch), lines (3 a notch) or pages; positive away from the user and to the right.
      const per = e.deltaMode === 1 ? 3 : e.deltaMode === 2 ? 1 : 100;
      this.#at = this.#pos(e);
      this.#input("wheel", { dx: e.deltaX / per, dy: -e.deltaY / per, mods: this.#mods(e), time: Math.round(e.timeStamp) >>> 0 });
    }, { passive: false });
  }

  /** The keyboard has gone elsewhere: every key held comes up, and the owner hears it lost the focus. */
  #lose(): void {
    if (!this.raw) return;
    for (const code of this.#held) this.#input("key-up", { code });
    this.#held.clear();
    if (this.#focused) { this.#focused = false; this.#input("focus-out"); }
  }
}

