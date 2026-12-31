// A picture of one window that its program draws itself, for Angus to be shown (ossys:desktop/consent `point-with-picture`, ADR 0190).
// Loaded with pointing.ts, and so when the user is first asked to point.
//
// It is taken once, at the press, from the window's own canvas in the page, never from the screen: what lies over the window
// or beside it is not in that canvas. Whatever drew it, the canvas is an ordinary 2D one that keeps its pixels: drawing commands and
// pixel surfaces are drawn into it, and so is each frame of OpenGL ES, whose own buffer is in the program's worker (live-canvas.ts).
// Only decoded video is elsewhere, in canvases under it that a worker draws (video-layer.ts): they are drawn here first, as they are seen.
// Of a window out of sight the canvas is out of date, so there is no picture of one.

/** Pixels on a side and in all, and bytes: as a picture made from a file (documents.py, ADR 0185). */
const SIDE = 1568, AREA = 1_150_000, MOST = 200_000;

export interface Taken { width: number; height: number; canvas: OffscreenCanvas }

/** The size a picture w by h is sent at. */
export function sizeOf(w: number, h: number): [number, number] {
  const k = Math.min(1, SIDE / Math.max(w, h), Math.sqrt(AREA / (w * h)));
  return [Math.max(1, Math.floor(w * k)), Math.max(1, Math.floor(h * k))];
}

/** What is seen of a window's canvas now, or why there is none. */
export function take(content: HTMLElement): Taken | { no: string } {
  const canvas = content.querySelector<HTMLCanvasElement>("canvas:not(.video-layer)"), c = canvas?.getBoundingClientRect(), r = content.getBoundingClientRect();
  if (!canvas || !c?.width || !c.height || !r.width || !r.height || !canvas.width || !canvas.height) return { no: "That window is out of sight, so what it shows now is not known. Bring it to the front, and point at it then." };
  const left = Math.max(c.left, r.left), top = Math.max(c.top, r.top), across = Math.min(c.right, r.right) - left, down = Math.min(c.bottom, r.bottom) - top;
  const kx = canvas.width / c.width, ky = canvas.height / c.height;
  if (across * kx < 1 || down * ky < 1) return { no: "Nothing of what that window draws is in sight." };
  const [width, height] = sizeOf(across * kx, down * ky), out = new OffscreenCanvas(width, height), ctx = out.getContext("2d", { alpha: false })!;
  const layers = [...content.querySelectorAll<HTMLCanvasElement>("canvas.video-layer")].filter((l) => l.style.display !== "none");
  ctx.imageSmoothingQuality = "high";
  // (Behind video it is black, as the page has it; anywhere else white, as an empty window is.)
  ctx.fillStyle = layers.length ? "#000" : "#fff";
  ctx.fillRect(0, 0, width, height);
  try {
    for (const l of layers) {
      const at = l.getBoundingClientRect(), x = width / across, y = height / down;
      ctx.drawImage(l, (at.left - left) * x, (at.top - top) * y, at.width * x, at.height * y);
    }
    ctx.drawImage(canvas, (left - c.left) * kx, (top - c.top) * ky, across * kx, down * ky, 0, 0, width, height);
    ctx.getImageData(0, 0, 1, 1);
  } catch { return { no: "The browser does not let OSSys take a picture of that window." }; }
  return { width, height, canvas: out };
}

/** A JPEG with nothing in it but what draws it (Chromium puts a colour profile in), or null if it is not one such. */
export function bare(b: Uint8Array): Uint8Array | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  const kept = [b.subarray(0, 2)];
  for (let at = 2; at + 4 <= b.length && b[at] === 0xff;) {
    const kind = b[at + 1]!, end = at + 2 + ((b[at + 2]! << 8) | b[at + 3]!);
    if (end > b.length || end < at + 4 || (kind >= 0xc1 && kind <= 0xcf && kind !== 0xc4)) return null;
    if ([0xc0, 0xc4, 0xda, 0xdb, 0xdd, 0xe0].includes(kind)) kept.push(b.subarray(at, end));
    at = end;
    if (kind !== 0xda) continue;
    kept.push(b.subarray(at));
    const out = new Uint8Array(kept.reduce((n, k) => n + k.length, 0));
    kept.reduce((n, k) => { out.set(k, n); return n + k.length; }, 0);
    return out;
  }
  return null;
}

/** The picture as it would be sent, made worse and then smaller until it is no longer than may be. */
export async function jpegOf(t: Taken): Promise<{ width: number; height: number; bytes: Uint8Array } | null> {
  let { width, height, canvas } = t;
  for (;;) {
    for (const quality of [0.9, 0.75, 0.6, 0.45, 0.3]) {
      const bytes = bare(new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality })).arrayBuffer()));
      if (!bytes) return null;
      if (bytes.length <= MOST) return { width, height, bytes };
    }
    if (Math.min(width, height) < 100) return null;
    const less = new OffscreenCanvas(width = Math.round(width * 0.7), height = Math.round(height * 0.7)), ctx = less.getContext("2d", { alpha: false })!;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(canvas, 0, 0, width, height);
    canvas = less;
  }
}
