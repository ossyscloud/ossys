// Pixel surfaces, the process's side. A surface is a
// SharedArrayBuffer made here, in the process's worker, and posted out once to the kernel worker's host,
// which hands it to the page when the program attaches it to a window (window.attach-surface, with the
// token this returns). From then on presenting is a copy from the program's own memory into the buffer
// and a count in its header: no call and no message. The program's memory need not be shared, so a
// program without threads has surfaces too.
//
// The imports (ossys.surface_*; packages/c/include/ossys/surface.h):
//   surface_create(width, height, format) -> token (> 0), or -errno
//   surface_present(token, pixels, stride, rects, n) -> the present's number (> 0), or -errno
//       copies each rectangle (x, y, width, height as four int32s at `rects`; n = 0 for the whole
//       surface) from the program's picture at `pixels` (`stride` bytes to a row, the surface's own
//       pixel coordinates) into the buffer, making each pixel opaque (but while a video layer is shown behind
//       them: SURFACE.VIDEO) and red first, and counts a present
//   surface_wait(token, number, timeout_ms) -> 1 once the page has taken that present (or let the surface go), 0 if the time ran out
//   surface_state(token) -> SURFACE_STATE bits (attached to a window, shown), or -errno
//   surface_frames(token) -> how many frames the page has taken from it
//   surface_free(token) -> 0: the token is no longer good here (a window showing it keeps its picture)
//
// A frame surface (format FRAMES) has no pixels here: it is what EGL draws a
// window surface into. Its header is posted out as any other, with a MessagePort the frames (ImageBitmaps) go to the
// page on, one message a frame and none through the kernel; surface_present refuses it.
import { clipRect, frameSurfaceBuffer, presentDamage, SURFACE, SURFACE_FORMAT, SURFACE_HEADER_BYTES, SURFACE_MAX_PIXELS, SURFACE_MAX_SIDE, surfaceBuffer, type SurfaceRect } from "@ossys/abi/process";

const EBADF = 9, EINVAL = 22, ENODEV = 19, ENOSYS = 38, ENOMEM = 12;
/** How long a new surface waits for the host to say it has the buffer (then: there is no screen). */
const ACK_MS = 2000;
/** The most surfaces one process (one thread of it) may have at once. */
const MOST = 256;

/** A surface as a freeze keeps it: token, width, height, format, the presents counted, the pixels. */
export type SavedSurface = [token: number, width: number, height: number, format: number, seq: number, pixels: Uint8Array];

interface Surface { buffer: SharedArrayBuffer; header: Int32Array; pixels: Uint32Array; width: number; height: number; format: number; port?: MessagePort }

export interface SurfaceHost {
  /** The program's memory, as it is now (it may have grown). */
  memory(): ArrayBuffer | SharedArrayBuffer;
  /** Posts the buffer out to the kernel worker's host; absent where there is none (a test). */
  send?(message: { type: "surface"; token: number; buffer: SharedArrayBuffer; port?: MessagePort } | { type: "surface-free"; token: number }): boolean | void;
  /** Waits on a word of an Int32Array over shared memory, counting the wait as waiting, not running. */
  wait(on: Int32Array, index: number, value: number, ms: number): "ok" | "not-equal" | "timed-out";
}

export class Surfaces {
  readonly #host: SurfaceHost;
  readonly #all = new Map<number, Surface>();
  /** The surface last presented to: what a video layer of a program that draws no OpenGL ES goes behind. */
  #front: Surface | null = null;
  #frontToken = 0;
  constructor(host: SurfaceHost) { this.#host = host; }

  imports(): Record<string, (...args: number[]) => number> {
    return {
      surface_create: (w, h, f) => this.create(w, h, f),
      surface_present: (t, p, s, r, n) => this.present(t, p >>> 0, s, r >>> 0, n),
      surface_wait: (t, n, ms) => this.wait(t, n, ms),
      surface_state: (t) => { const s = this.#all.get(t); return s ? Atomics.load(s.header, SURFACE.STATE) : -EBADF; },
      surface_frames: (t) => { const s = this.#all.get(t); return s ? Atomics.load(s.header, SURFACE.FRAMES) : -EBADF; },
      surface_free: (t) => this.free(t),
    };
  }

  create(width: number, height: number, format: number): number {
    if (!this.#host.send) return -ENOSYS;
    if (width < 1 || height < 1 || width > SURFACE_MAX_SIDE || height > SURFACE_MAX_SIDE || width * height > SURFACE_MAX_PIXELS || (format !== SURFACE_FORMAT.RGBX && format !== SURFACE_FORMAT.BGRX && format !== SURFACE_FORMAT.FRAMES)) return -EINVAL;
    if (this.#all.size >= MOST) return -ENOMEM;
    const frames = format === SURFACE_FORMAT.FRAMES;
    if (frames && typeof MessageChannel !== "function") return -ENOSYS;
    let buffer: SharedArrayBuffer;
    try { buffer = frames ? frameSurfaceBuffer(width, height) : surfaceBuffer(width, height); } catch { return -ENOMEM; }
    // (A random token: the threads of a process each keep their own surfaces, and the host knows them by process.)
    let token = 0;
    while (token === 0 || this.#all.has(token)) token = (Math.random() * 0x7fffffff) | 0;
    const header = new Int32Array(buffer, 0, SURFACE_HEADER_BYTES / 4);
    const channel = frames ? new MessageChannel() : null;
    if (this.#host.send(channel ? { type: "surface", token, buffer, port: channel.port2 } : { type: "surface", token, buffer }) === false) return -ENOSYS;
    if (this.#host.wait(header, SURFACE.ACK, 0, ACK_MS) === "timed-out" && Atomics.load(header, SURFACE.ACK) === 0) { channel?.port1.close(); return -ENODEV; }
    this.#all.set(token, { buffer, header, pixels: new Uint32Array(buffer, SURFACE_HEADER_BYTES, frames ? 0 : width * height), width, height, format, ...(channel ? { port: channel.port1 } : {}) });
    return token;
  }

  present(token: number, ptr: number, stride: number, rectsPtr: number, n: number): number {
    const s = this.#all.get(token);
    if (!s) return -EBADF;
    if (n < 0 || n > 4096 || stride < 0 || s.port) return -EINVAL;
    const memory = this.#host.memory();
    const view = new DataView(memory);
    let rects: SurfaceRect[] = [];
    if (n === 0) rects = [[0, 0, s.width, s.height]];
    else {
      if (rectsPtr + n * 16 > memory.byteLength) return -EINVAL;
      for (let i = 0; i < n; i++) {
        const at = rectsPtr + i * 16;
        const r = clipRect([view.getInt32(at, true), view.getInt32(at + 4, true), view.getInt32(at + 8, true), view.getInt32(at + 12, true)], s.width, s.height);
        if (r) rects.push(r);
      }
    }
    // The last byte read must be in the program's memory.
    for (const [x, y, w, h] of rects) if (ptr + (y + h - 1) * stride + (x + w) * 4 > memory.byteLength) return -EINVAL;
    const bgr = s.format === SURFACE_FORMAT.BGRX;
    const aligned = (ptr & 3) === 0 && (stride & 3) === 0;
    const src32 = aligned ? new Uint32Array(memory, 0, memory.byteLength >>> 2) : null;
    const src8 = aligned ? null : new Uint8Array(memory);
    // (The surface a video layer stood behind made again, at another size: this one is as it was.)
    if (this.#front !== s) { if (this.#front && Atomics.load(s.header, SURFACE.VIDEO) === 0) Atomics.store(s.header, SURFACE.VIDEO, Atomics.load(this.#front.header, SURFACE.VIDEO)); this.#front = s; this.#frontToken = token; }
    const dst = s.pixels, solid = Atomics.load(s.header, SURFACE.VIDEO) === 2 ? 0 : 0xff000000;
    for (const [x, y, w, h] of rects) {
      for (let row = y; row < y + h; row++) {
        let d = row * s.width + x;
        const end = d + w;
        if (src32) {
          let i = (ptr + row * stride + x * 4) >>> 2;
          if (bgr) for (; d < end; d++, i++) { const p = src32[i]!; dst[d] = ((p & 0xff) << 16) | (p & 0xff00) | ((p >>> 16) & 0xff) | (p & 0xff000000) | solid; }
          else for (; d < end; d++, i++) dst[d] = src32[i]! | solid;
        } else {
          let i = ptr + row * stride + x * 4;
          for (; d < end; d++, i += 4) {
            const r = bgr ? src8![i + 2]! : src8![i]!, b = bgr ? src8![i]! : src8![i + 2]!;
            dst[d] = r | (src8![i + 1]! << 8) | (b << 16) | (src8![i + 3]! << 24) | solid;
          }
        }
      }
    }
    return presentDamage(s.header, n === 0 ? null : rects, (on, index, value, ms) => void this.#host.wait(on, index, value, ms));
  }

  wait(token: number, seq: number, ms: number): number {
    const s = this.#all.get(token);
    if (!s) return -EBADF;
    const reached = () => {
      const behind = (seq - Atomics.load(s.header, SURFACE.TAKEN)) & 0x7fffffff;
      return behind === 0 || behind >= 0x40000000;
    };
    const until = performance.now() + (ms < 0 ? Infinity : ms);
    while (!reached()) {
      const left = until - performance.now();
      if (left <= 0) return 0;
      // (A surface the page lets go of, shown no more, is marked taken whole: its waiters wake.)
      this.#host.wait(s.header, SURFACE.TAKEN, Atomics.load(s.header, SURFACE.TAKEN), Math.min(left, 1000));
    }
    return 1;
  }

  /** A surface's header, for a video layer to go behind it (vdec.ts); of token 0, the one whose pixels were last presented. */
  header(token: number): { token: number; header: Int32Array } | null {
    const s = this.#all.get(token || this.#frontToken);
    return s ? { token: token || this.#frontToken, header: s.header } : null;
  }

  /** A frame surface's header and port, for EGL; null if `token` is not one of this thread's. */
  frames(token: number): { header: Int32Array; port: MessagePort; width: number; height: number } | null {
    const s = this.#all.get(token);
    return s?.port ? { header: s.header, port: s.port, width: s.width, height: s.height } : null;
  }

  /**
   * What a freeze keeps of this thread's surfaces (suspended sessions): each one's token, size, format,
   * its counts and its pixels as the page last had them to take. (Not a frame surface, whose picture is the
   * GPU's: a program with one is not frozen, `framed`.)
   */
  save(): SavedSurface[] {
    const out: SavedSurface[] = [];
    for (const [token, s] of this.#all) {
      if (s.port) continue;
      out.push([token, s.width, s.height, s.format, Atomics.load(s.header, SURFACE.SEQ), new Uint8Array(s.buffer, SURFACE_HEADER_BYTES, s.width * s.height * 4).slice()]);
    }
    return out;
  }

  /** Whether this thread has a frame surface (OpenGL ES's). */
  framed(): boolean { for (const s of this.#all.values()) if (s.port) return true; return false; }

  /**
   * The surfaces of a thaw made again under their tokens, with their pixels and counts, and posted out as new ones are.
   * Each is marked taken and whole, so that the page draws all of it when the Wimp attaches it to its window again.
   */
  restore(saved: SavedSurface[]): void {
    for (const [token, width, height, format, seq, pixels] of saved) {
      const buffer = surfaceBuffer(width, height);
      const header = new Int32Array(buffer, 0, SURFACE_HEADER_BYTES / 4);
      new Uint8Array(buffer, SURFACE_HEADER_BYTES, width * height * 4).set(pixels);
      header[SURFACE.SEQ] = seq;
      header[SURFACE.TAKEN] = seq;
      header[SURFACE.ALL] = 1;
      this.#all.set(token, { buffer, header, pixels: new Uint32Array(buffer, SURFACE_HEADER_BYTES, width * height), width, height, format });
      this.#host.send?.({ type: "surface", token, buffer });
    }
  }

  free(token: number): number {
    const s = this.#all.get(token);
    if (!this.#all.delete(token)) return -EBADF;
    s?.port?.close();
    this.#host.send?.({ type: "surface-free", token });
    return 0;
  }
}
