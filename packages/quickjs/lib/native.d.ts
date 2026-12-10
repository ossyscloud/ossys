// What /bin/qjs has built in for OSSys (packages/quickjs/native.c), and the parts of
// QuickJS's own modules that applications here use.
declare module "ossys:native" {
  /** Makes one interface call: the method's number, the handle, the encoded arguments. Gives the status (0: done) and the encoded reply (or, on failure, a message). */
  export function call(method: number, handle: number, args: Uint8Array): [status: number, reply: Uint8Array];
  /** Says that the next call on a handle (not the kernel core's) has its timeout, an s32 in milliseconds, `fromEnd` bytes before the end of its arguments: made again after a freeze, it waits only for what was left. */
  export function timed(fromEnd: number): void;
  /** The OSSys handle number behind an open file descriptor, or -1. */
  export function fdHandle(fd: number): number;
  /** A string as UTF-8, and back. */
  export function encode(text: string): Uint8Array;
  export function decode(bytes: Uint8Array): string;
  /** Pixel surfaces (packages/c/include/ossys/surface.h): each gives a negative errno on failure. */
  export function surfaceCreate(width: number, height: number, format: number): number;
  /** Copies the rectangles (x, y, w, h fours) of `pixels`, `stride` bytes to a row, into the surface; the present's number. Throws RangeError for a rectangle past the pixels' end. */
  export function surfacePresent(token: number, pixels: Uint8Array, stride: number, rects: Int32Array): number;
  export function surfaceWait(token: number, present: number, timeoutMs: number): number;
  export function surfaceState(token: number): number;
  export function surfaceFrames(token: number): number;
  export function surfaceFree(token: number): number;
}

declare module "qjs:std" {
  export function loadFile(path: string): string | null;
  export function exit(code: number): never;
  export function getenv(name: string): string | undefined;
  export const err: { puts(text: string): void; flush(): void };
  export const out: { puts(text: string): void; flush(): void };
}

declare module "qjs:os" {
  export const SIGCHLD: number;
  export const SIGTERM: number;
  export const SIGINT: number;
  /** `handler` null: the default action; undefined: the signal is ignored. */
  export function signal(signal: number, handler: (() => void) | null | undefined): void;
  export function now(): number;
  export function getcwd(): [string, number];
  /** A file's facts (`mtime` in milliseconds), and 0, or an errno. */
  export function stat(path: string): [{ size: number; mtime: number }, number];
}

// The globals QuickJS gives every program (a small part of what a browser has).
declare const console: { log(...args: unknown[]): void; error(...args: unknown[]): void };
declare const performance: { now(): number };
declare const scriptArgs: string[];
