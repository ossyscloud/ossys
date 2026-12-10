// What /bin/qjs's `ossys:native` gives the `ossys` modules (packages/quickjs/native.c), for a Node program: an
// interface call made on the process's call ring (sys.ts: in a browser that ring is the sandbox's, relayed to the
// kernel), a descriptor's handle, UTF-8. Pixel surfaces are the POSIX personality's (they need the
// kernel worker's table of surfaces), not the Node runtime's: each surface call fails with ENOSYS.
//
// A call can also be caught instead of made (`capture`), and answered with a reply that came another way (`replay`):
// that is how a Wimp poll waits in the event loop's `core.first` with the program's descriptors (../../loop.ts) and is
// still encoded and decoded by the one runtime (wait.ts).
import { STATUS } from "../../../../abi/src/process.ts";
import { sys } from "../../sys.ts";
import { descriptorOf } from "../fs.ts";

type Call = { method: number; handle: number; args: Uint8Array };
/** Set while a call is caught or replayed: what to do with the next call on a handle (not the kernel core's). */
let hook: ((call: Call) => [number, Uint8Array]) | null = null;
const CAUGHT = Symbol("caught");

/** Makes one interface call: the status (0: done) and the encoded reply (or, on failure, a message). */
export function call(method: number, handle: number, args: Uint8Array): [status: number, reply: Uint8Array] {
  // (Calls on the core, handle 0, are lookups and binds a caught call may need first: those are made.)
  if (hook && handle !== 0) return hook({ method, handle, args });
  const r = sys().client.conn.call(method, handle, args);
  return [STATUS.indexOf(r.status), r.payload];
}

/** The call `make` would make on a handle, encoded, without making it. */
export function capture(make: () => unknown): Call {
  let got: Call | undefined;
  hook = (c) => { got = { method: c.method, handle: c.handle, args: c.args.slice() }; throw CAUGHT; };
  try { make(); } catch (e) { if (e !== CAUGHT) throw e; } finally { hook = null; }
  if (!got) throw new Error("no interface call was made");
  return got;
}

/** What `make` gives when its call on a handle is answered `status` and `payload`, without making the call. */
export function replay<T>(status: number, payload: Uint8Array, make: () => T): T {
  hook = () => { hook = null; return [status, payload]; };
  try { return make(); } finally { hook = null; }
}

/** The OSSys handle number behind an open file descriptor, or -1. */
export function fdHandle(fd: number): number {
  const d = descriptorOf(fd) as unknown as { handle?: number } | undefined;
  return typeof d?.handle === "number" ? d.handle : -1;
}

/** Marks the next call's timeout for a freeze to shorten: nothing here, since a Node program is never frozen. */
export function timed(at: number): void { void at; }

const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const encode = (text: string): Uint8Array => encoder.encode(text);
export const decode = (bytes: Uint8Array): string => decoder.decode(bytes);

/** ENOSYS, negated, as a surface call gives a failure (each takes the arguments native.c's does, and ignores them). */
const NOSYS = -38;
const refused = (): number => NOSYS;
export const surfaceCreate: (width: number, height: number, format: number) => number = refused;
export const surfacePresent: (token: number, pixels: Uint8Array, stride: number, rects: Int32Array) => number = refused;
export const surfaceWait: (token: number, present: number, timeoutMs: number) => number = refused;
export const surfaceState: (token: number) => number = refused;
export const surfaceFrames: (token: number) => number = refused;
export const surfaceFree: (token: number) => number = refused;
