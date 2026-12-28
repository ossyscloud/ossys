// The page's half of video layers (ADR 0159; packages/abi/src/video-layer.ts has the words): a canvas put under a canvas
// window's own for each layer its program has behind the surface shown there, handed to the program's helper worker, which
// draws the decoded pictures in it. The page only puts it where the program says, each time it looks at the surface, and
// tells the helper when the window comes back into sight. The window's own canvas stays above, so what the program draws
// over the video (controls, subtitles) is over it, and the video is seen where the program left its frame clear.
//
// Loaded only when a program first asks for a layer. Every number is the program's, and is taken as one from outside.
import { LAYER, LAYER_STATE, LAYERS, type LayerMessage } from "@ossys/abi";

/** A process's control block, and the port to its helper. */
export interface Video { buffer: SharedArrayBuffer; port: MessagePort }
interface Shown { el: HTMLCanvasElement; used: number; at: string }

export class VideoLayers {
  readonly #canvas: HTMLCanvasElement;
  readonly #video: Video;
  readonly #w: Int32Array;
  readonly #layers = new Map<number, Shown>();
  /**
   * What the layers are in: a box as large as the window's canvas and where it is, which cuts off what stands outside
   * it, so that a layer wherever placed and however large gives the window nothing to scroll to.
   */
  readonly #box = document.createElement("div");
  #boxAt = "";
  /** A layer is shown: the canvas's frames are to keep their clear pixels. */
  shown = false;

  constructor(canvas: HTMLCanvasElement, video: Video) {
    this.#canvas = canvas;
    this.#video = video;
    this.#w = new Int32Array(video.buffer);
    this.#box.className = "video-layers";
    // After the window's own canvas, which is the first for whoever looks for it; its place under it is the style sheet's.
    canvas.parentElement!.classList.add("layered");
    canvas.parentElement!.append(this.#box);
    // (What is behind the canvas is to show where it is clear: no colour of the canvas's own.)
    canvas.style.background = "transparent";
  }
  /** Whether these are of this control block (a process that starts another program has a new one). */
  of(video: Video): boolean { return this.#video === video; }

  /** The layers behind surface `token` put where they now stand. */
  frame(token: number, hidden: boolean): void {
    const w = this.#w, canvas = this.#canvas;
    // (Where the window's work area scrolls, the canvas stays in sight by moving in it: desktop 0.25.0.)
    const box = `${canvas.offsetLeft}px ${canvas.offsetTop}px`;
    if (box !== this.#boxAt) { this.#boxAt = box; Object.assign(this.#box.style, { left: `${canvas.offsetLeft}px`, top: `${canvas.offsetTop}px` }); }
    let any = false;
    for (let i = 0; i < LAYERS.MOST; i++) {
      const base = LAYERS.AT + i * LAYERS.WORDS, used = Atomics.load(w, base + LAYER.USED);
      let l = this.#layers.get(i);
      if (l && l.used !== used) { this.#gone(i, l); l = undefined; }
      if (used <= 0) continue;
      if (Atomics.load(w, base + LAYER.SURFACE) !== token) {
        if (l && l.at) { l.at = ""; l.el.style.display = "none"; }
        continue;
      }
      l ??= this.#make(i, used);
      const seen = hidden ? 0 : 1;
      if (Atomics.exchange(w, base + LAYER.SEEN, seen) !== seen && seen) this.#post({ layer: i + 1, used });
      const word = (n: number) => Atomics.load(w, base + n), shown = word(LAYER.SHOWN) === 1 && word(LAYER.STATE) === LAYER_STATE.READY;
      // (The canvas's pixels to CSS's: a surface may be drawn finer than the desktop, or a fitted one scaled.)
      const kx = canvas.clientWidth / canvas.width, ky = canvas.clientHeight / canvas.height;
      const at = shown ? [word(LAYER.X) * kx, word(LAYER.Y) * ky, Math.max(0, word(LAYER.W)) * kx, Math.max(0, word(LAYER.H)) * ky].map((n) => `${n.toFixed(3)}px`) : [];
      if (at.join() !== l.at) {
        l.at = at.join();
        if (shown) Object.assign(l.el.style, { display: "block", left: at[0], top: at[1], width: at[2], height: at[3] });
        else l.el.style.display = "none";
      }
      any ||= shown;
    }
    this.shown = any;
  }

  #make(i: number, used: number): Shown {
    const el = document.createElement("canvas");
    el.className = "video-layer";
    this.#box.append(el);
    const l = { el, used, at: "" };
    this.#layers.set(i, l);
    // (Whatever keeps the canvas from the helper: the program copies its pictures, as without a layer.)
    try {
      const canvas = el.transferControlToOffscreen();
      this.#post({ layer: i + 1, used, canvas }, [canvas]);
    } catch { Atomics.store(this.#w, LAYERS.AT + i * LAYERS.WORDS + LAYER.STATE, LAYER_STATE.FAILED); }
    return l;
  }

  #gone(i: number, l: Shown): void {
    l.el.remove();
    this.#layers.delete(i);
    this.#post({ layer: i + 1, used: l.used, gone: true });
  }
  #post(message: LayerMessage, transfer: Transferable[] = []): void { this.#video.port.postMessage(message, transfer); }

  dispose(): void { for (const [i, l] of [...this.#layers]) this.#gone(i, l); this.#box.remove(); }
}
