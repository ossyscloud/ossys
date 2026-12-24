// Programs compiled with the code the browser kept for them (ADR 0110): the kernel's host's `compile`.
//
// Chromium keeps a WebAssembly module's compiled code beside the response it was compiled from, when that response came by
// a URL through its HTTP cache (`compileStreaming`), and gives it back the next time the same response is compiled so, in
// any later visit. Nothing else does: not bytes (`WebAssembly.compile`), not a Response made here, not Cache Storage, not a
// service worker's answer; and Firefox keeps nothing by any of them (measured: ADR 0110). So an image's program is
// downloaded as WebAssembly (`programUrl`, by HTTPFS's reader, so that the browser's cache holds it from the first visit),
// and when its blob is next read from the cache, the browser's kept response is compiled here while the kernel reads and
// hashes the program (reading it from the HTTP cache takes some 80 to 100 ms for 20 MB, which would otherwise be added to
// the start). Never from the network: a cache that let the response go costs a compile from the bytes, as before.
import { programHooks } from "@ossys/abi";

/** Only Chromium keeps compiled code (navigator.userAgentData is Chromium's alone): elsewhere the route would only cost. */
const keeps = typeof navigator !== "undefined" && "userAgentData" in navigator;

/**
 * A compile begun for a program not yet asked for, kept unclaimed EARLY_FOR_MS at most (a large program read by `cp`).
 * `bytes`: what the engine was given, to compare with what the kernel hashed; none where the engine and HTTPFS's reader
 * read one response's body (`fetched`), which the reader checks against the hash.
 */
interface Early { module: Promise<WebAssembly.Module | null>; bytes?: Promise<ArrayBuffer | null>; timer: ReturnType<typeof setTimeout> }
const early = new Map<string, Early>();
const EARLY_FOR_MS = 30_000;
const wasm = (r: Response) => r.ok && r.headers.get("Content-Type")?.startsWith("application/wasm") === true;

function keep(hash: string, e: Omit<Early, "timer">): void {
  early.set(hash, { ...e, timer: setTimeout(() => early.delete(hash), EARLY_FOR_MS) });
}

/** A first visit: compiled as it downloads, from the network's response (the classic case of a kept compile). */
function fetched(hash: string, res: Response): void {
  if (!wasm(res)) return;
  // (In place of what `reading` began: the browser's cache had not the response then, or it would not be downloaded.)
  clearTimeout(early.get(hash)?.timer);
  keep(hash, { module: WebAssembly.compileStreaming(res).catch(() => null) });
}

/** A later visit: the browser's kept response, from its cache alone, while the kernel reads and hashes the program. */
function reading(hash: string, url: string): void {
  if (early.has(hash)) return;
  const res = fetch(url, { cache: "only-if-cached", mode: "same-origin" }).then((r) => (wasm(r) ? r : null), () => null);
  // (Both halves of one response: the engine's, and a copy to compare with the bytes the kernel hashed.)
  const halves = res.then((r) => (r ? [r, r.clone()] as const : null));
  keep(hash, {
    module: halves.then((h) => (h ? WebAssembly.compileStreaming(h[0]) : null)).catch(() => null),
    bytes: halves.then((h) => (h ? h[1].arrayBuffer() : null)).catch(() => null),
  });
}
if (keeps) Object.assign(programHooks, { reading, fetched });

/** Whether two byte arrays are the same, eight bytes at a time where they line up. */
function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let i = 0;
  if (a.byteOffset % 8 === 0 && b.byteOffset % 8 === 0) {
    const x = new BigUint64Array(a.buffer, a.byteOffset, a.length >> 3), y = new BigUint64Array(b.buffer, b.byteOffset, b.length >> 3);
    for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) return false;
    i = x.length << 3;
  }
  for (; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * `image`: the program's bytes, which the kernel read and hashed (`hash`). The module comes from the browser's kept response
 * only if that response holds exactly these bytes, else from the bytes.
 */
export async function compileProgram(image: Uint8Array, hash: string): Promise<WebAssembly.Module> {
  const begun = early.get(hash);
  if (begun) { early.delete(hash); clearTimeout(begun.timer); }
  const [module, bytes] = begun ? await Promise.all([begun.module, begun.bytes ?? null]) : [null, null];
  return module && (!begun!.bytes || (bytes && same(new Uint8Array(bytes), image))) ? module : WebAssembly.compile(image as Uint8Array<ArrayBuffer>);
}
