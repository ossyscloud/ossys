// A canvas window's work area (desktop 0.25.0): larger than what is seen of it, as a RISC OS
// window's extent. The canvas element is the work area (or larger, where the window shows more),
// its window's contents are what scrolls, and the desktop scrolls it itself: its own scroll bars
// (#bars in desktop.ts, over the contents), the wheel (the contents scroll as any element does),
// and Page Up, Page Down, Home and End. Drawing commands and pointer events are in the canvas's
// desktop pixels, so in work-area coordinates with no work by anyone; the owner hears where the part seen
// is (window-scrolled), at most once an animation frame. Nothing here exists for a canvas whose
// owner never set a work area.

export interface Scrolled { type: "window-scrolled"; id: number; x: number; y: number }

// Canvases drawn finer: a canvas whose owner sends drawing commands (rather than its own pixels)
// is given a backing store the screen's density times its size each way, its drawing context
// scaled to match, so that its lines and text are as sharp as the rest of the page while every
// position, size and event stays in the desktop's pixels. Its CSS size is then set to its size on
// the desktop. Nothing of this exists for a canvas at 1 (a screen of one pixel to the desktop's).

/** The most pixels a canvas is given in all when made finer (64 MiB), and on a side. */
const FINE_AREA = 1 << 24, FINE_SIDE = 16384;
const fines = new WeakMap<HTMLCanvasElement, { k: number; w: number; h: number }>();

/** How many of its pixels a canvas has to each of the desktop's (1 unless made finer). */
export const fineOf = (canvas: HTMLCanvasElement): number => fines.get(canvas)?.k ?? 1;

/** How fine a canvas w by h on the desktop is made at the screen's density `d`: never under 1, and no larger than the limits allow. */
export function fineFor(d: number, w: number, h: number): number {
  if (d <= 1) return 1;
  return Math.max(1, Math.min(d, FINE_SIDE / Math.max(w, h, 1), Math.sqrt(FINE_AREA / Math.max(1, w * h))));
}

/**
 * Sizes a canvas drawn by commands for w by h of the desktop's pixels with k of its own to each, keeping what was
 * drawn (shown at the same place and size, so it is stretched until drawn again at a new k). False if nothing changed.
 */
export function sizeCanvas(canvas: HTMLCanvasElement, w: number, h: number, k: number): boolean {
  const was = fines.get(canvas), from = was?.k ?? 1;
  const bw = k === 1 ? w : Math.round(w * k), bh = k === 1 ? h : Math.round(h * k);
  // (Shown at its size on the desktop; at 1, as big as it is, its CSS size unset, as a canvas has it.)
  if (k !== 1 || canvas.style.width) { canvas.style.width = k === 1 ? "" : `${w}px`; canvas.style.height = k === 1 ? "" : `${h}px`; }
  if (bw === canvas.width && bh === canvas.height && k === from) return false;
  const kept = document.createElement("canvas");
  kept.width = canvas.width;
  kept.height = canvas.height;
  kept.getContext("2d")!.drawImage(canvas, 0, 0);
  canvas.width = bw;
  canvas.height = bh;
  const ctx = canvas.getContext("2d")!;
  if (k === from) ctx.drawImage(kept, 0, 0);
  else ctx.drawImage(kept, 0, 0, kept.width * k / from, kept.height * k / from);
  // (Setting the size put the context back as it starts: the scale is set again.)
  if (k !== 1) { ctx.setTransform(k, 0, 0, k, 0, 0); fines.set(canvas, { k, w, h }); }
  else fines.delete(canvas);
  return true;
}

/** A canvas made finer put back to one of its pixels to each of the desktop's (a surface is to be shown in it), keeping what was drawn. */
export function unfine(canvas: HTMLCanvasElement): void {
  const was = fines.get(canvas);
  if (was) sizeCanvas(canvas, was.w, was.h, 1);
}

export class WorkArea {
  width = 0;
  height = 0;
  #said = "";
  #seen = "";
  #due = false;

  readonly id: number;
  readonly el: HTMLElement;
  readonly content: HTMLElement;
  readonly send: (event: Scrolled) => void;

  constructor(id: number, el: HTMLElement, content: HTMLElement, send: (event: Scrolled) => void) {
    this.id = id;
    this.el = el;
    this.content = content;
    this.send = send;
    content.addEventListener("scroll", () => this.report(), { passive: true });
  }

  get on(): boolean { return this.width > 0 && this.height > 0; }

  /**
   * A canvas with a pixel surface (desktop 0.28.0): the canvas stays what is seen, held at the top left (sticky) while the
   * contents scroll under it over a spacer the work area's size, and its owner draws what comes into view.
   */
  surface = false;
  #spacer: HTMLElement | null = null;

  /** A new work area (0 by 0: none). The window keeps the size it has: what is seen stays as it was. */
  set(width: number, height: number, surface = false): void {
    if (!this.content.style.width) {
      this.content.style.width = `${this.content.clientWidth}px`;
      this.content.style.height = `${this.content.clientHeight}px`;
    }
    this.width = width;
    this.height = height;
    this.surface = surface && this.on;
    this.el.classList.toggle("extent", this.on);
    this.el.classList.toggle("surface", this.surface);
    // (The canvas inside the spacer, so that it can stay in view over all of it.)
    if (this.surface && !this.#spacer) this.content.append(this.#spacer = Object.assign(document.createElement("div"), { className: "extent-spacer" }));
    const canvas = this.content.querySelector(":scope > canvas");
    if (this.#spacer && canvas) this.#spacer.append(canvas);
    if (this.#spacer) Object.assign(this.#spacer.style, { width: `${width}px`, height: `${height}px` });
    // (No larger than the work area, as a RISC OS window.)
    Object.assign(this.content.style, this.surface ? { maxWidth: `${width}px`, maxHeight: `${height}px` } : { maxWidth: "", maxHeight: "" });
    this.#said = this.#seen = "";
    this.report();
  }

  /**
   * Sizes the canvas for `w` by `h` seen: the work area, or more where the window shows more, keeping
   * what was drawn, made finer for the screen's density `d` as far as its size allows. Says whether the
   * canvas changed size, whether what is seen did, and whether it was made finer or coarser (drawn again so).
   */
  fit(canvas: HTMLCanvasElement, w: number, h: number, d = 1): { resized: boolean; seen: boolean; refined: boolean } {
    const cw = Math.max(this.width, w), ch = Math.max(this.height, h), was = fineOf(canvas), k = fineFor(d, cw, ch);
    const resized = sizeCanvas(canvas, cw, ch, k);
    const seen = `${w},${h}` !== this.#seen;
    this.#seen = `${w},${h}`;
    this.report();
    return { resized, seen, refined: k !== was };
  }

  /** Scrolls so that the point x, y of the work area is at the top left of what is seen (the browser keeps it within). */
  scrollTo(x: number, y: number): void { if (this.on) this.content.scrollTo(x, y); }

  /** The largest the window need be (toggle size): the whole work area. */
  most(): { w: number; h: number } | null { return this.on ? { w: this.width, h: this.height } : null; }

  /** Page Up, Page Down, Home and End scroll it, and are not the owner's. True if the key was one. */
  key(event: KeyboardEvent): boolean {
    if (!this.on || event.ctrlKey || event.altKey || event.metaKey) return false;
    const c = this.content;
    if (event.key === "PageUp") c.scrollTop -= c.clientHeight;
    else if (event.key === "PageDown") c.scrollTop += c.clientHeight;
    else if (event.key === "Home") c.scrollTop = c.scrollLeft = 0;
    else if (event.key === "End") c.scrollTop = c.scrollHeight;
    else return false;
    event.preventDefault();
    return true;
  }

  /** Tells the owner where what is seen starts, once a frame at most, when that has changed. */
  report(): void {
    if (this.#due || !this.on) return;
    this.#due = true;
    requestAnimationFrame(() => {
      this.#due = false;
      if (!this.on) return;
      const x = Math.round(this.content.scrollLeft), y = Math.round(this.content.scrollTop), said = `${x},${y}`;
      if (said === this.#said) return;
      this.#said = said;
      this.send({ type: "window-scrolled", id: this.id, x, y });
    });
  }
}
