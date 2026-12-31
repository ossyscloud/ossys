// The sizes the user gave directory viewers, by folder, for the next viewer of each (docs/ref/desktop-programs.md, "A viewer's
// first size"). In this browser only: they suit its screen, so they are no option and are not in /home. Like everything else
// in localStorage they go when another account signs in (account.ts).

const KEY = "ossys-viewer-sizes";
/** How many folders are remembered: the longest unused goes first. */
const MOST = 300;

export interface Size { w: number; h: number }
type Kept = [path: string, w: number, h: number];

/** Those kept, the last used last. */
function read(): Kept[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(kept) ? kept.filter((k): k is Kept => Array.isArray(k) && typeof k[0] === "string" && k[1] > 0 && k[2] > 0) : [];
  } catch { return []; }
}

function write(kept: Kept[]): void {
  try { localStorage.setItem(KEY, JSON.stringify(kept.slice(-MOST))); } catch { /* not kept */ }
}

/** The size kept for a folder, if any. `use`: a viewer opens with it, so it is the last used. */
export function viewerSize(path: string, use = false): Size | undefined {
  const kept = read(), at = kept.findIndex(([p]) => p === path);
  if (at < 0) return undefined;
  const one = kept[at]!;
  if (use && at < kept.length - 1) write([...kept.toSpliced(at, 1), one]);
  return { w: one[1], h: one[2] };
}

/** Keeps a folder's size; undefined forgets it. */
export function keepViewerSize(path: string, size: Size | undefined): void {
  const others = read().filter(([p]) => p !== path);
  write(size ? [...others, [path, Math.round(size.w), Math.round(size.h)]] : others);
}
