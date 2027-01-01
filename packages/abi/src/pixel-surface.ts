// A pixel surface: one SharedArrayBuffer holding a
// window's pixels, written by a process (its personality copies damaged rows in from the program's
// own memory) and read by the page, which shows them in a canvas window. Nothing is posted as a
// message per frame: the writer counts presents in the header, the page looks on each animation
// frame and counts what it has taken, and a writer that wants pacing waits on that count.
//
//   Int32 header (HEADER_BYTES), then width x height pixels, 4 bytes each, rows packed (stride width x 4),
//   in a canvas's own ImageData order: red, green, blue, alpha. The writer makes alpha 255 (but while VIDEO is 2).
//
//   MAGIC    SURFACE_MAGIC, written once
//   WIDTH, HEIGHT   fixed when the buffer is made (1 to MAX_SIDE)
//   SEQ      presents so far (wraps at 2^31); the writer advances it after the pixels and the damage
//   TAKEN    the SEQ the page last took (it copied the damage out, or the window was out of sight and it
//            skipped it); the page stores it and Atomics.notify's it: present-complete
//   FRAMES   how many frames the page has taken (a frame counter for programs that pace themselves)
//   LOCK     0 or 1: held by whichever side is reading or writing the damage list (never while pixels are copied)
//   COUNT    rectangles in the damage list
//   ALL      1: the whole surface is damaged (the list overflowed, or the first present)
//   ACK      the kernel worker's host stores 1 when it has the buffer (the writer waits for it before
//            the surface is used, so that attach-surface cannot overtake the buffer on its way)
//   STATE    the page's: ATTACHED while a window shows the surface, SHOWN while that window can be seen
//   VIDEO    the program's: 1 once it has a video layer behind this surface (video-layer.ts); else the page looks for none.
//            2 while one is shown behind pixels: their alpha is then the program's, and the layer is seen where it is less than 255
//   RECTS    MAX_RECTS rectangles, four words each (x, y, width, height)

import { VIDEO_ACK, VIDEO_BYTES } from "./video-layer.ts";

export const SURFACE_MAGIC = 0x4f535046;
export const SURFACE_HEADER_BYTES = 1024;
export const SURFACE = { MAGIC: 0, WIDTH: 1, HEIGHT: 2, SEQ: 3, TAKEN: 4, FRAMES: 5, LOCK: 6, COUNT: 7, ALL: 8, ACK: 9, STATE: 10, KIND: 11, CANVAS_W: 12, CANVAS_H: 13, KEY: 14, VIDEO: 15, RECTS: 16 } as const;
export const SURFACE_MAX_RECTS = 60;
export const SURFACE_STATE = { ATTACHED: 1, SHOWN: 2 } as const;
/** Pixel orders a program may hand over: red first (SDL's XBGR8888, a canvas's own), or blue first (X's depth-24 TrueColor on a little-endian machine). FRAMES: no pixels at all, but whole frames. */
export const SURFACE_FORMAT = { RGBX: 0, BGRX: 1, FRAMES: 2 } as const;
/** What a surface's KIND word says: pixels in the buffer, or frames sent as pictures. */
export const SURFACE_KIND = { PIXELS: 0, FRAMES: 1 } as const;
export const SURFACE_MAX_SIDE = 8192;
/** The most pixels a surface may have: a long side is paid for by a short one (a wide window at twice the desktop's density). */
export const SURFACE_MAX_PIXELS = 4096 * 4096;

export type SurfaceRect = [x: number, y: number, width: number, height: number];

/** A new surface's buffer, header filled in, pixels opaque black. */
export function surfaceBuffer(width: number, height: number): SharedArrayBuffer {
  const buffer = new SharedArrayBuffer(SURFACE_HEADER_BYTES + width * height * 4);
  const h = new Int32Array(buffer, 0, SURFACE_HEADER_BYTES / 4);
  h[SURFACE.MAGIC] = SURFACE_MAGIC;
  h[SURFACE.WIDTH] = width;
  h[SURFACE.HEIGHT] = height;
  new Uint32Array(buffer, SURFACE_HEADER_BYTES).fill(0xff000000);
  return buffer;
}

/** A buffer's header and size, if it is a well-formed surface; null otherwise (the page checks what it is handed). */
export function surfaceOf(buffer: unknown): { header: Int32Array; pixels: Uint8Array; width: number; height: number } | null {
  if (!(buffer instanceof SharedArrayBuffer) || buffer.byteLength < SURFACE_HEADER_BYTES) return null;
  const header = new Int32Array(buffer, 0, SURFACE_HEADER_BYTES / 4);
  const width = header[SURFACE.WIDTH]!, height = header[SURFACE.HEIGHT]!;
  if (header[SURFACE.MAGIC] !== SURFACE_MAGIC || width < 1 || height < 1 || width > SURFACE_MAX_SIDE || height > SURFACE_MAX_SIDE || width * height > SURFACE_MAX_PIXELS) return null;
  if (buffer.byteLength < SURFACE_HEADER_BYTES + width * height * 4) return null;
  return { header, pixels: new Uint8Array(buffer, SURFACE_HEADER_BYTES, width * height * 4), width, height };
}

/**
 * A frame surface: the header alone. The program draws with WebGL in its own
 * worker and sends each finished frame, an ImageBitmap, straight to the page over a MessagePort of its own, with the
 * frame's number; SEQ, TAKEN, FRAMES and STATE count as for pixels. The page writes the canvas's size into CANVAS_W and
 * CANVAS_H (the drawing buffer follows it at the next swap, as a window surface follows its window), and KEY (random,
 * made by the writer) is how the page knows which port goes with the buffer.
 */
export function frameSurfaceBuffer(width: number, height: number): SharedArrayBuffer {
  const buffer = new SharedArrayBuffer(SURFACE_HEADER_BYTES);
  const h = new Int32Array(buffer);
  h[SURFACE.MAGIC] = SURFACE_MAGIC;
  h[SURFACE.WIDTH] = width;
  h[SURFACE.HEIGHT] = height;
  h[SURFACE.KIND] = SURFACE_KIND.FRAMES;
  h[SURFACE.KEY] = 1 + ((Math.random() * 0x7ffffffe) | 0);
  return buffer;
}

/** A frame surface's header, if `buffer` is one; null otherwise. */
export function frameSurfaceOf(buffer: unknown): { header: Int32Array; key: number } | null {
  if (!(buffer instanceof SharedArrayBuffer) || buffer.byteLength < SURFACE_HEADER_BYTES) return null;
  const header = new Int32Array(buffer, 0, SURFACE_HEADER_BYTES / 4);
  if (header[SURFACE.MAGIC] !== SURFACE_MAGIC || header[SURFACE.KIND] !== SURFACE_KIND.FRAMES) return null;
  return { header, key: header[SURFACE.KEY]! };
}

/** Clips a rectangle to a width and height: null if nothing is left. */
export function clipRect(r: SurfaceRect, width: number, height: number): SurfaceRect | null {
  const x = Math.max(0, r[0]), y = Math.max(0, r[1]);
  const right = Math.min(width, r[0] + r[2]), bottom = Math.min(height, r[1] + r[3]);
  return right > x && bottom > y ? [x, y, right - x, bottom - y] : null;
}

/**
 * The writer's side: adds rectangles to the damage list (all of the surface, when they do not fit),
 * then counts a present. Returns the new SEQ. `wait` is how this thread may block for a moment while
 * the page holds the lock (it holds it only to copy a few words).
 */
export function presentDamage(header: Int32Array, rects: SurfaceRect[] | null, wait: (on: Int32Array, index: number, value: number, ms: number) => void): number {
  while (Atomics.compareExchange(header, SURFACE.LOCK, 0, 1) !== 0) wait(header, SURFACE.LOCK, 1, 1);
  const count = header[SURFACE.COUNT]!;
  if (!rects || header[SURFACE.ALL] === 1 || count + rects.length > SURFACE_MAX_RECTS) {
    header[SURFACE.ALL] = 1;
    header[SURFACE.COUNT] = 0;
  } else {
    rects.forEach((r, i) => header.set(r, SURFACE.RECTS + (count + i) * 4));
    header[SURFACE.COUNT] = count + rects.length;
  }
  Atomics.store(header, SURFACE.LOCK, 0);
  Atomics.notify(header, SURFACE.LOCK);
  return (Atomics.add(header, SURFACE.SEQ, 1) + 1) & 0x7fffffff;
}

/**
 * The page's side: takes the damage list (emptying it), or null if the writer holds the lock just now
 * (the page never waits: it looks again next frame). `all` is true when the whole surface is to be shown.
 */
export function takeDamage(header: Int32Array): { all: boolean; rects: SurfaceRect[] } | null {
  if (Atomics.compareExchange(header, SURFACE.LOCK, 0, 1) !== 0) return null;
  const all = header[SURFACE.ALL] === 1;
  const count = Math.min(SURFACE_MAX_RECTS, Math.max(0, header[SURFACE.COUNT]!));
  const rects: SurfaceRect[] = [];
  for (let i = 0; i < count && !all; i++) {
    const at = SURFACE.RECTS + i * 4;
    rects.push([header[at]!, header[at + 1]!, header[at + 2]!, header[at + 3]!]);
  }
  header[SURFACE.ALL] = 0;
  header[SURFACE.COUNT] = 0;
  Atomics.store(header, SURFACE.LOCK, 0);
  Atomics.notify(header, SURFACE.LOCK);
  return { all, rects };
}

/** The page's side: says the presents up to `seq` have been taken, and wakes a writer waiting for that. */
export function surfaceTaken(header: Int32Array, seq: number): void {
  Atomics.store(header, SURFACE.TAKEN, seq);
  Atomics.add(header, SURFACE.FRAMES, 1);
  Atomics.notify(header, SURFACE.TAKEN);
}

/**
 * Copies rectangles (clipped already) of a picture in `src` (`stride` bytes a row, row `firstRow` at its start) into a
 * surface's pixels, each made opaque, red first. (A Node program's surface: its pixels come as a typed array, in the
 * sandbox's case by message to the kernel worker. C's, Python's and QuickJS's are copied by the POSIX personality.)
 */
export function writeRects(dst: Uint32Array, width: number, src: Uint8Array, stride: number, firstRow: number, rects: SurfaceRect[], bgr: boolean): boolean {
  for (const [x, y, w, h] of rects) if ((y + h - 1 - firstRow) * stride + (x + w) * 4 > src.length || y < firstRow) return false;
  for (const [x, y, w, h] of rects) {
    for (let row = y; row < y + h; row++) {
      let d = row * width + x;
      const end = d + w;
      for (let i = (row - firstRow) * stride + x * 4; d < end; d++, i += 4) {
        const r = bgr ? src[i + 2]! : src[i]!, b = bgr ? src[i]! : src[i + 2]!;
        dst[d] = (r | (src[i + 1]! << 8) | (b << 16) | 0xff000000) >>> 0;
      }
    }
  }
  return true;
}

/**
 * The host's side (the kernel worker, or a test's stand-in): the buffers processes have posted out, by
 * process and token, until the process's worker ends or the program frees them. A `surface-attach`
 * command from the Wimp names the owner and the token; the host puts the buffer in it on its way to the
 * screen. A process can name only its own (the Wimp gives the caller's identity, not the program).
 */
export class SurfaceTable {
  readonly #kept = new Map<string, { buffer: SharedArrayBuffer; worker: unknown; port?: unknown }>();
  /** The most one process's workers may leave here at once. */
  static readonly MOST = 512;
  /** A buffer a process's worker posted (`{ type: "surface", token, buffer }`): kept, and the process told it is (ACK). */
  offer(pid: number, worker: unknown, token: unknown, buffer: unknown, port?: unknown): void {
    if (typeof token !== "number" || !(buffer instanceof SharedArrayBuffer) || buffer.byteLength < SURFACE_HEADER_BYTES) return;
    const key = `${pid}:${token}`;
    if (this.#kept.has(key) || [...this.#kept.keys()].filter((k) => k.startsWith(`${pid}:`)).length >= SurfaceTable.MOST) return;
    // (A frame surface comes with the port its frames will arrive on.)
    this.#kept.set(key, port && frameSurfaceOf(buffer) ? { buffer, worker, port } : { buffer, worker });
    const header = new Int32Array(buffer, 0, SURFACE_HEADER_BYTES / 4);
    Atomics.store(header, SURFACE.ACK, 1);
    Atomics.notify(header, SURFACE.ACK);
    const waiting = this.#later.get(key);
    if (waiting) { this.#later.delete(key); waiting(buffer); }
  }
  /** The control blocks of processes whose helpers decode video (video-layer.ts), each with the helper's port until the page has it. */
  readonly #videos = new Map<number, { buffer: SharedArrayBuffer; worker: unknown; port?: unknown }>();
  offerVideo(pid: number, worker: unknown, buffer: unknown, port: unknown): void {
    if (!(buffer instanceof SharedArrayBuffer) || buffer.byteLength < VIDEO_BYTES || !port) return;
    this.#videos.set(pid, { buffer, worker, port });
    const words = new Int32Array(buffer);
    Atomics.store(words, VIDEO_ACK, 1);
    Atomics.notify(words, VIDEO_ACK);
  }
  /** A process's control block and port, the first time it shows a surface (they are handed on once). */
  takeVideo(owner: number): { buffer: SharedArrayBuffer; port: unknown } | null {
    const v = this.#videos.get(owner);
    if (!v?.port) return null;
    const { buffer, port } = v;
    delete v.port;
    return { buffer, port };
  }
  readonly #later = new Map<string, (buffer: SharedArrayBuffer) => void>();
  /** The buffer `owner` posted as `token` when it comes, if it has not yet (a thawed process's worker posts its surfaces as it starts). */
  when(owner: number, token: number, then: (buffer: SharedArrayBuffer) => void): void {
    const now = this.find(owner, token);
    if (now) then(now);
    else this.#later.set(`${owner}:${token}`, then);
  }
  free(pid: number, token: unknown): void { this.#kept.delete(`${pid}:${String(token)}`); }
  /** A process's worker has ended: what it posted goes (a window showing one keeps it). The process whose video the page still holds, if this was its first worker. */
  ended(worker: unknown): number | null {
    for (const [k, v] of this.#kept) if (v.worker === worker) this.#kept.delete(k);
    for (const [pid, v] of this.#videos) if (v.worker === worker) { this.#videos.delete(pid); return v.port ? null : pid; }
    return null;
  }
  /** The buffer `owner` posted as `token`, or null. */
  find(owner: number, token: number): SharedArrayBuffer | null { return this.#kept.get(`${owner}:${token}`)?.buffer ?? null; }
  /** A frame surface's port, the first time it is shown (a port can be handed on only once; the page keeps it, by the buffer's KEY). */
  takePort(owner: number, token: number): unknown {
    const kept = this.#kept.get(`${owner}:${token}`);
    const port = kept?.port;
    if (kept) delete kept.port;
    return port ?? null;
  }
}

/** Modifier bits on raw input, as `input-event.modifiers` carries them. */
export const INPUT_MOD = { SHIFT: 1, CTRL: 2, ALT: 4, META: 8, CAPS_LOCK: 16, NUM_LOCK: 32, ALT_GRAPH: 64 } as const;

/**
 * Where a fitted canvas's picture stands in a window's contents of `w` by `h`: scaled to fit as `sw` to `sh` (its shape,
 * which need not be its pixels'), centred, the rest bars. In the desktop's pixels, whole numbers.
 */
export function fitPlace(w: number, h: number, sw: number, sh: number): { left: number; top: number; width: number; height: number } {
  const k = Math.min(w / sw, h / sh), width = Math.max(1, Math.round(sw * k)), height = Math.max(1, Math.round(sh * k));
  return { left: Math.floor((w - width) / 2), top: Math.floor((h - height) / 2), width, height };
}

/**
 * The pixel of a canvas of `pw` by `ph` under a point of the screen (`x`, `y` from the window's contents' corner, in
 * the screen's pixels, `zoom` of them to each of the desktop's), the canvas standing at `place`: across and down each by
 * its own scale. Null in a bar.
 */
export function fitPixel(place: { left: number; top: number; width: number; height: number }, pw: number, ph: number, x: number, y: number, zoom = 1): { x: number; y: number } | null {
  const px = (x / zoom - place.left) * pw / place.width, py = (y / zoom - place.top) * ph / place.height;
  return px < 0 || py < 0 || px >= pw || py >= ph ? null : { x: Math.round(px), y: Math.round(py) };
}
