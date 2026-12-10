// Dragging a file out of a directory viewer onto the computer.
//
// Chromium takes a file dragged out of a page as `DownloadURL` ("type:name:url") set at the native dragstart, and
// fetches the URL when the drop happens: on Windows and macOS only (on Linux and ChromeOS it ignores it, and Firefox
// and Safari have nothing of the kind). The URL must be given at dragstart, synchronously, and an OSSys file's bytes are
// in MemFS or the image, so the page asks HostFS for the file as the button goes down on its icon and makes a `blob:`
// URL of it if it has come by the time the drag starts (a few pixels of movement later). A file larger than
// HOST_DRAG_OUT_MOST, a directory, several icons, or a file not read in time is dragged within the desktop only.
// Where a drag out is not offered nothing here runs, and viewers' drags are the desktop's own pointer drags as before.
import { HOST_DRAG_OUT_MOST } from "@ossys/abi";
import type { HostFiles } from "./host.ts";

/** What the page's own native drags carry, so that a drop on the page is known as theirs. */
export const OWN_DRAG = "application/x-ossys-items";
/** How long a file read for a press is kept after the button comes up (a double-click presses twice). */
const KEEP_MS = 2000;
/** How long a blob: URL lasts from its dragstart (the drop's target fetches it when the drag ends, however long that is). */
const URL_MS = 5 * 60_000;

/** Whether a drag out is offered: Chromium on Windows or macOS, or (for tests, on any Chromium) localStorage "ossys-drag-out" = "on". */
export function dragOutOffered(): boolean {
  try { if (localStorage.getItem("ossys-drag-out") === "on") return true; } catch { /* no storage here */ }
  const ua = (navigator as Navigator & { userAgentData?: { brands: { brand: string }[]; platform: string } }).userAgentData;
  return !!ua && ua.brands.some((b) => b.brand === "Chromium") && (ua.platform === "Windows" || ua.platform === "macOS");
}

interface Held { path: string; blob: Blob | null | undefined; timer?: ReturnType<typeof setTimeout> }

export class DragOut {
  readonly #host: HostFiles;
  /** The file read for the last press: its path, and the Blob once HostFS has answered (null: it cannot go out). */
  #held: Held | null = null;

  /** The browser's picture of the drag: nothing (the page draws its own copy of the icon while the pointer is over it). */
  readonly blank = new Image(1, 1);

  constructor(host: HostFiles) {
    this.#host = host;
    this.blank.src = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  }

  /** The button went down on a file's icon: read it, unless it was read for a press just now. */
  press(path: string): void {
    const held = this.#held;
    if (held?.path === path) { clearTimeout(held.timer); return; }
    const now: Held = { path, blob: undefined };
    this.#held = now;
    void this.#host.readOut(path, HOST_DRAG_OUT_MOST).then((blob) => { now.blob = blob; });
  }

  /** No drag came of the press (or it ended): the file read for it is let go a little later. */
  release(): void {
    const held = this.#held;
    if (!held) return;
    clearTimeout(held.timer);
    held.timer = setTimeout(() => { if (this.#held === held) this.#held = null; }, KEEP_MS);
  }

  /** At dragstart: the DownloadURL for `path`, if its bytes are here, else null. */
  url(path: string): string | null {
    const blob = this.#held?.path === path ? this.#held.blob : null;
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    setTimeout(() => URL.revokeObjectURL(url), URL_MS);
    // (DownloadURL is split at its first two colons: the name may hold none.)
    const name = (path.split("/").pop() || "file").replace(/:/g, "_");
    return `${blob.type || "application/octet-stream"}:${name}:${url}`;
  }
}
