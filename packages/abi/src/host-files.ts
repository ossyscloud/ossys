// What the page and the HostFS module say to each other, over a MessagePort of their own
// that the kernel's worker makes when HostFS's worker starts: the page hands over its references to the
// user's files (File objects, and on Chromium directory handles), never their bytes, and HostFS hands the
// page what is to be downloaded. Nothing here is on the call path: programs reach HostFS through FileSwitch.

/** One thing brought in: a path within its set ("a.txt", "photos/b.jpg"), and the file, or null for a directory. */
export interface HostEntry { path: string; file: Blob | null; mtimeMs?: number }

/** From the page to HostFS. */
export type ToHostFs =
  /** A set brought in (a drop, a paste, a chooser): it is /host/dropped/<n>. The page numbers them. */
  | { op: "add"; n: number; entries: HostEntry[] }
  /** A folder of the computer connected at /host/<name> (Chromium): `allowed` false while the browser wants the user to allow it again. */
  | { op: "connect"; name: string; handle: unknown; writable: boolean; allowed: boolean }
  | { op: "disconnect"; name: string }
  /**
   * A file being dragged out of a viewer (Chromium on Windows and macOS: its DownloadURL wants a URL at dragstart, so the
   * page asks for the bytes as the button goes down). Answered by `read-out` with the same token: the file as a Blob if it
   * is a regular file, readable by its owner, of `most` bytes or fewer; otherwise null.
   */
  | { op: "read-out"; token: number; path: string; most: number };

/** From HostFS to the page. */
export type FromHostFs =
  /** A file closed in /host/downloads: the page saves it once the Wimp says whether to ask first (its download command, by `token`). */
  | { op: "download"; token: number; name: string; blob: Blob }
  /** A file closed in /host/print (a PDF, from lpr): the page prints it with the browser's own print, by the same word from the Wimp as a download. */
  | { op: "print"; token: number; name: string; blob: Blob }
  /** A folder disconnected through ossys:fs/host: the page forgets it for later visits. */
  | { op: "disconnected"; name: string }
  /** A file asked for by `read-out`, or null when it cannot go out so. */
  | { op: "read-out"; token: number; blob: Blob | null };

/** HostFS's end of the port, as its worker gives it (`ctx.host` has it as `files`). */
export interface HostFilesPort {
  post(message: FromHostFs): void;
  onMessage: ((message: ToHostFs) => void) | null;
}

/** The most a download may hold: past it a write fails (no space). Firefox was measured to hold this much. */
export const HOST_DOWNLOAD_MOST = 4 * 1024 ** 3;

/** The largest file a drag out of a viewer carries (read as the button goes down). */
export const HOST_DRAG_OUT_MOST = 16 * 1024 ** 2;

/** A name from the user's computer made safe as one name in the file tree: no "/", no NUL, not "." or "..", at most 255 bytes. */
export function safeName(name: string): string {
  let out = [...name].map((c) => (c === "/" || c === "\0" ? "_" : c < " " ? "" : c)).join("");
  if (out === "." || out === ".." || out === "") out = `_${out}`;
  while (new TextEncoder().encode(out).length > 255) out = out.slice(0, -1);
  return out;
}
