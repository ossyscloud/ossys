// Pixel surfaces for Node programs (`wimp.Surface`, as QuickJS's and Python's): what native.c's `surface*`
// functions do for QuickJS, done here. Under Node (tests, the `ossys` command) the runtime is in a process worker of the
// kernel's own origin, so a surface is made here and posted to the kernel worker's host as the POSIX personality's are
// (packages/personalities/src/surfaces.ts). In a browser the runtime is in the sandbox, on another origin, which a
// SharedArrayBuffer cannot cross: there the kernel worker makes the surface (packages/desktop/src/sandbox-kernel.ts)
// and each present carries the rows it changed, by message through the frame and the relay; the surface's counts
// (taken, frames, state) come back into a small shared copy of its header, which `wait` waits on.
import { clipRect, presentDamage, SURFACE, SURFACE_FORMAT, SURFACE_HEADER_BYTES, SURFACE_MAX_PIXELS, SURFACE_MAX_SIDE, surfaceBuffer, writeRects, type SurfaceRect } from "../../../../abi/src/pixel-surface.ts";

const EBADF = 9, EINVAL = 22, ENODEV = 19, ENOSYS = 38, ENOMEM = 12;
const ACK_MS = 2000;
const MOST = 256;

/** How surfaces reach the kernel worker's host: set by runNode (`local`: the runtime shares the kernel's origin). */
export const surfaceHost: { post: ((m: unknown, transfer?: Transferable[]) => void) | null; local: boolean } = { post: null, local: false };

interface S { header: Int32Array; pixels: Uint32Array | null; width: number; height: number; format: number; seq: number }
const all = new Map<number, S>();

const sleep = (on: Int32Array, index: number, value: number, ms: number) => { Atomics.wait(on, index, value, ms); };

export function create(width: number, height: number, format: number): number {
  const post = surfaceHost.post;
  if (!post) return -ENOSYS;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > SURFACE_MAX_SIDE || height > SURFACE_MAX_SIDE || width * height > SURFACE_MAX_PIXELS || (format !== SURFACE_FORMAT.RGBX && format !== SURFACE_FORMAT.BGRX)) return -EINVAL;
  if (all.size >= MOST) return -ENOMEM;
  let token = 0;
  while (token === 0 || all.has(token)) token = (Math.random() * 0x7fffffff) | 0;
  let header: Int32Array, pixels: Uint32Array | null = null;
  try {
    if (surfaceHost.local) {
      const buffer = surfaceBuffer(width, height);
      header = new Int32Array(buffer, 0, SURFACE_HEADER_BYTES / 4);
      pixels = new Uint32Array(buffer, SURFACE_HEADER_BYTES, width * height);
      post({ type: "surface", token, buffer });
    } else {
      // (The kernel worker makes the surface; ACK, TAKEN, FRAMES and STATE come back here.)
      const mirror = new SharedArrayBuffer(SURFACE_HEADER_BYTES);
      header = new Int32Array(mirror);
      post({ type: "surface", token, width, height, format, mirror });
    }
  } catch { return -ENOMEM; }
  if (Atomics.wait(header, SURFACE.ACK, 0, ACK_MS) === "timed-out" && Atomics.load(header, SURFACE.ACK) === 0) {
    post({ type: "surface-free", token });
    return -ENODEV;
  }
  all.set(token, { header, pixels, width, height, format, seq: 0 });
  return token;
}

export function present(token: number, src: Uint8Array, stride: number, rectList: Int32Array): number {
  const s = all.get(token);
  if (!s) return -EBADF;
  if (!(src instanceof Uint8Array) || !(rectList instanceof Int32Array) || rectList.length % 4 || rectList.length > 4096 * 4 || stride < 0) return -EINVAL;
  let rects: SurfaceRect[] = [];
  const whole = rectList.length === 0;
  if (whole) rects = [[0, 0, s.width, s.height]];
  else for (let i = 0; i < rectList.length; i += 4) { const r = clipRect([rectList[i]!, rectList[i + 1]!, rectList[i + 2]!, rectList[i + 3]!], s.width, s.height); if (r) rects.push(r); }
  if (!rects.length) return s.seq || 1;
  const bgr = s.format === SURFACE_FORMAT.BGRX;
  if (s.pixels) {
    if (!writeRects(s.pixels, s.width, src, stride, 0, rects, bgr)) return -EINVAL;
    s.seq = presentDamage(s.header, whole ? null : rects, sleep);
    return s.seq;
  }
  // (Only the rows the rectangles cover go, copied: the program goes on drawing in its own array.)
  const top = Math.min(...rects.map((r) => r[1])), bottom = Math.max(...rects.map((r) => r[1] + r[3]));
  for (const [x, y, w, h] of rects) if ((y + h - 1) * stride + (x + w) * 4 > src.length) return -EINVAL;
  const rows = src.slice(top * stride, Math.min(src.length, bottom * stride));
  surfaceHost.post!({ type: "surface-present", token, pixels: rows, stride, top, rects: whole ? null : rects }, [rows.buffer]);
  s.seq = (s.seq + 1) & 0x7fffffff;
  return s.seq;
}

export function wait(token: number, seq: number, ms: number): number {
  const s = all.get(token);
  if (!s) return -EBADF;
  const reached = () => { const behind = (seq - Atomics.load(s.header, SURFACE.TAKEN)) & 0x7fffffff; return behind === 0 || behind >= 0x40000000; };
  const until = performance.now() + (ms < 0 ? Infinity : ms);
  while (!reached()) {
    const left = until - performance.now();
    if (left <= 0) return 0;
    Atomics.wait(s.header, SURFACE.TAKEN, Atomics.load(s.header, SURFACE.TAKEN), Math.min(left, 1000));
  }
  return 1;
}
export function state(token: number): number { const s = all.get(token); return s ? Atomics.load(s.header, SURFACE.STATE) : -EBADF; }
export function frames(token: number): number { const s = all.get(token); return s ? Atomics.load(s.header, SURFACE.FRAMES) : -EBADF; }
export function free(token: number): number {
  if (!all.delete(token)) return -EBADF;
  surfaceHost.post?.({ type: "surface-free", token });
  return 0;
}
