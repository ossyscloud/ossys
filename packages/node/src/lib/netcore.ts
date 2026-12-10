// What node:net, dns, dgram, http, https, fetch and WebSocket share: the Net module's interfaces
// (ossys:net/network and ossys:net/local), Node's errors for what they answer, addresses in text and in bytes, and
// the two kinds of connection a net.Socket can stand on: a TCP socket of the Net module, or one end of a Unix
// socket pair (a descriptor). Nothing here waits outside the event loop but a call answered at once.
import { CallError, FsReadiness, type FsDescriptor, type NetError, type NetLocal, type NetNetwork, type NetSocket } from "../../../abi/src/process.ts";
import { loop } from "../loop.ts";
import { sys } from "../sys.ts";

// ---- the Net module ----

let network: NetNetwork | null = null;
let local: NetLocal | null = null;
/** Thrown when the Net module is not there (no networking at all). */
export class NoNet extends Error {}

function look<T>(name: string): T {
  try { return sys().client.lookup<T>(name); } catch { throw new NoNet(`${name} is not available`); }
}
/**
 * Calls one of the Net module's interfaces. A handle of an instance that has gone (the module died and was loaded
 * again) is looked up again, once, and the call made again on the new one, as the POSIX personality does.
 */
export function viaNet<T>(call: (n: NetNetwork) => T): T {
  network ??= look<NetNetwork>("ossys:net/network@0.5");
  try { return call(network); } catch (e) {
    if (!(e instanceof CallError) || (e.status !== "revoked" && e.status !== "bad-handle")) throw e;
  }
  network = look<NetNetwork>("ossys:net/network@0.5");
  return call(network);
}
export function viaLocal<T>(call: (n: NetLocal) => T): T {
  local ??= look<NetLocal>("ossys:net/local@0.5");
  try { return call(local); } catch (e) {
    if (!(e instanceof CallError) || (e.status !== "revoked" && e.status !== "bad-handle")) throw e;
  }
  local = look<NetLocal>("ossys:net/local@0.5");
  return call(local);
}
/** An asynchronous call on ossys:net/network, keeping the process alive (and the worker's loop turning) until it is answered. */
export async function viaNetAsync<T>(call: (n: NetNetwork) => Promise<T>): Promise<T> {
  network ??= look<NetNetwork>("ossys:net/network@0.5");
  try { return await loop.hold(call(network)); } catch (e) {
    if (!(e instanceof CallError) || (e.status !== "revoked" && e.status !== "bad-handle")) throw e;
  }
  network = look<NetNetwork>("ossys:net/network@0.5");
  return loop.hold(call(network));
}

// ---- errors ----

/** The Net module's errors as Linux's: code, number, and what libuv says. */
const NET: Record<NetError, [string, number, string]> = {
  access: ["EACCES", 13, "permission denied"], again: ["EAGAIN", 11, "resource temporarily unavailable"],
  "address-in-use": ["EADDRINUSE", 98, "address already in use"], "address-not-available": ["EADDRNOTAVAIL", 99, "address not available"],
  already: ["EALREADY", 114, "connection already in progress"], "connection-refused": ["ECONNREFUSED", 111, "connection refused"],
  "connection-reset": ["ECONNRESET", 104, "connection reset by peer"], "connection-aborted": ["ECONNABORTED", 103, "software caused connection abort"],
  "host-unreachable": ["EHOSTUNREACH", 113, "host is unreachable"], "in-progress": ["EINPROGRESS", 115, "operation in progress"],
  intr: ["EINTR", 4, "interrupted system call"], invalid: ["EINVAL", 22, "invalid argument"], io: ["EIO", 5, "i/o error"],
  "is-connected": ["EISCONN", 106, "socket is already connected"], "message-size": ["EMSGSIZE", 90, "message too long"],
  "network-down": ["ENETDOWN", 100, "network is down"], "network-unreachable": ["ENETUNREACH", 101, "network is unreachable"],
  "no-name": ["ENOTFOUND", 3008, "not found"], "name-unavailable": ["EAI_AGAIN", 3001, "temporary failure"],
  "not-connected": ["ENOTCONN", 107, "socket is not connected"], "not-supported": ["EOPNOTSUPP", 95, "operation not supported on socket"],
  pipe: ["EPIPE", 32, "broken pipe"], "timed-out": ["ETIMEDOUT", 110, "connection timed out"], "too-many": ["EMFILE", 24, "too many open files"],
  "destination-required": ["EDESTADDRREQ", 89, "destination address required"], "family-not-supported": ["EAFNOSUPPORT", 97, "address family not supported"],
};
/** FileSwitch's errors that a Unix socket's calls answer. */
const FS: Record<string, [string, number, string]> = {
  noent: ["ENOENT", 2, "no such file or directory"], access: ["EACCES", 13, "permission denied"], pipe: ["EPIPE", 32, "broken pipe"],
  exist: ["EADDRINUSE", 98, "address already in use"], notdir: ["ENOTDIR", 20, "not a directory"], io: ["EIO", 5, "i/o error"],
  rofs: ["EROFS", 30, "read-only file system"], badf: ["EBADF", 9, "bad file descriptor"], inval: ["EINVAL", 22, "invalid argument"],
};
/** What OSSys adds to an error when the transport it has cannot make the connection (as curl and ssh say). */
export const NEEDS_HELPER = "OSSys: this connection needs the ossys-netd helper running on your computer";

export interface NetSystemError extends Error { code: string; errno: number; syscall: string; address?: string; port?: number; hostname?: string }

/** The error Node gives when a socket call fails: `connect ECONNREFUSED 127.0.0.1:80`. */
export function netError(error: NetError | string, syscall: string, address?: string, port?: number): NetSystemError {
  const [code, n, text] = NET[error as NetError] ?? FS[error] ?? ["EIO", 5, "i/o error"];
  void text;
  const where = address !== undefined ? ` ${address}${port !== undefined ? `:${port}` : ""}` : "";
  const helper = (error === "network-down" || error === "network-unreachable") && syscall === "connect" ? ` (${NEEDS_HELPER})` : "";
  const e = new Error(`${syscall} ${code}${where}${helper}`) as NetSystemError;
  e.errno = -n;
  e.code = code;
  e.syscall = syscall;
  if (address !== undefined) e.address = address;
  if (port !== undefined) e.port = port;
  return e;
}

// ---- addresses ----

const V4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
export function isIPv4(s: unknown): boolean { return typeof s === "string" && V4.test(s); }
export function isIPv6(s: unknown): boolean { return typeof s === "string" && parseIPv6(s) !== null; }
export function isIP(s: unknown): 0 | 4 | 6 { return isIPv4(s) ? 4 : isIPv6(s) ? 6 : 0; }

function parseIPv6(text: string): Uint8Array | null {
  let s = text;
  const zone = s.indexOf("%");
  if (zone >= 0) { if (zone === s.length - 1) return null; s = s.slice(0, zone); }
  if (!/^[0-9a-fA-F:.]+$/.test(s)) return null;
  if (s.includes(".")) {
    // An IPv4 address at the end stands for the last two words.
    const colon = s.lastIndexOf(":");
    const v4 = s.slice(colon + 1);
    if (colon < 0 || !isIPv4(v4)) return null;
    const parsed = parseWords(`${s.slice(0, colon + 1)}0:0`);
    if (!parsed) return null;
    const b = v4.split(".").map(Number);
    parsed[6] = (b[0]! << 8) | b[1]!;
    parsed[7] = (b[2]! << 8) | b[3]!;
    return toBytes(parsed);
  }
  const parsed = parseWords(s);
  return parsed ? toBytes(parsed) : null;
}
function parseWords(s: string): number[] | null {
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const part = (h: string) => (h === "" ? [] : h.split(":"));
  const head = part(halves[0]!), tail = halves.length === 2 ? part(halves[1]!) : [];
  if (halves.length === 1 && head.length !== 8) return null;
  if (halves.length === 2 && head.length + tail.length > 7) return null;
  const all = [...head, ...new Array<string>(8 - head.length - tail.length).fill("0"), ...tail];
  const out: number[] = [];
  for (const w of all) { if (!/^[0-9a-fA-F]{1,4}$/.test(w)) return null; out.push(Number.parseInt(w, 16)); }
  return out;
}
function toBytes(words: number[]): Uint8Array {
  const b = new Uint8Array(16);
  words.forEach((w, i) => { b[i * 2] = w >> 8; b[i * 2 + 1] = w & 0xff; });
  return b;
}

/** An IP address in text as the Net module takes it (4 or 16 bytes), or null if it is not one. */
export function ipBytes(text: string): Uint8Array | null {
  if (isIPv4(text)) return Uint8Array.from(text.split(".").map(Number));
  return parseIPv6(text);
}
/** An address of 4 or 16 bytes in text, as Node writes it (IPv6 with its longest run of zero words shortened). */
export function ipText(b: Uint8Array): string {
  if (b.length === 4) return [...b].join(".");
  const w = Array.from({ length: 8 }, (_, i) => (b[i * 2]! << 8) | b[i * 2 + 1]!);
  let best = -1, bestLen = 1;
  for (let i = 0; i < 8;) {
    if (w[i] !== 0) { i++; continue; }
    let j = i;
    while (j < 8 && w[j] === 0) j++;
    if (j - i > bestLen) { best = i; bestLen = j - i; }
    i = j;
  }
  const hex = (a: number[]) => a.map((x) => x.toString(16)).join(":");
  if (best < 0) return hex(w);
  return `${hex(w.slice(0, best))}::${hex(w.slice(best + bestLen))}`;
}

// ---- loopback TCP ----
//
// A TCP server here listens through ossys:net/local, under a key of its address and port, as the POSIX personality's
// listen does (packages/personalities/src/posix.ts makes the same keys): "tcp:<address>:<port>", the address 127.x.y.z
// or ::1, "*4" for 0.0.0.0 and "*6" for :: (which takes IPv4's connections too); any other address listens as its
// family's wildcard. Its names are sockaddr_in or sockaddr_in6 bytes; a connection tells the listener the connecting
// end's, then the one it connected to. Nothing outside OSSys reaches any of them.

/** An IPv4-mapped IPv6 address as IPv4; any other as it is. */
function unmap(ip: Uint8Array): Uint8Array {
  return ip.length === 16 && ip.subarray(0, 10).every((b) => b === 0) && ip[10] === 0xff && ip[11] === 0xff ? ip.slice(12) : ip;
}
/** Whether a connection to `address`:`port` looks for a listener here first: a loopback address or the any-address, not DNS at 127.0.0.53:53. */
export function staysHere(address: string, port: number): boolean {
  const ip = ipBytes(address);
  if (!ip) return false;
  const a = unmap(ip);
  if (a.length === 4) return (a[0] === 127 && !(port === 53 && address === "127.0.0.53")) || a.every((b) => b === 0);
  return a.subarray(0, 15).every((b) => b === 0) && a[15]! <= 1;
}
/** The key a server bound to `ip`:`port` listens under. */
export function tcpListenKey(ip: Uint8Array, port: number): string {
  const a = unmap(ip);
  const where = a.length === 4 ? (a[0] === 127 ? a.join(".") : "*4") : a.subarray(0, 15).every((b) => b === 0) && a[15] === 1 ? "::1" : "*6";
  return `tcp:${where}:${port}`;
}
/** The keys a connection to `ip`:`port` looks for a listener under, in turn. */
export function tcpConnectKeys(ip: Uint8Array, port: number): string[] {
  const a = unmap(ip);
  if (a.length === 16) return [`tcp:::1:${port}`, `tcp:*6:${port}`];
  return [`tcp:${a.every((b) => b === 0) ? "127.0.0.1" : a.join(".")}:${port}`, `tcp:*4:${port}`, `tcp:*6:${port}`];
}
/** Whether a listener under a key that clashes with `key` (port `port`) is there: a connect of no kind (0) to one is `invalid`. */
export function tcpTaken(key: string, port: number): boolean {
  const k = (w: string) => `tcp:${w}:${port}`;
  const keys = key === k("*4") ? [key, k("*6"), k("127.0.0.1")] : key === k("*6") ? [key, k("*4"), k("::1"), k("127.0.0.1")] : key === k("::1") ? [key, k("*6")] : [key, k("*4"), k("*6")];
  return keys.some(listensAt);
}
/** Whether a program here listens under `key`. */
export function listensAt(key: string): boolean {
  const r = viaLocal((l) => l.connect(key, new Uint8Array(0), 0, false));
  return !r.ok && r.error === "invalid";
}
export function ephemeralPort(): number { return 32768 + Math.floor(Math.random() * 28232); }
/** sockaddr_in (16 bytes) or sockaddr_in6 (28) of an address: IPv6 for one of 16 bytes. */
export function inetBytes(a: { ip: Uint8Array; port: number }): Uint8Array {
  const v6 = a.ip.length === 16;
  const out = new Uint8Array(v6 ? 28 : 16);
  const v = new DataView(out.buffer);
  v.setUint16(0, v6 ? 10 : 2, true);
  v.setUint16(2, a.port, false);
  out.set(a.ip, v6 ? 8 : 4);
  return out;
}
/** The address in sockaddr bytes at `at`, and where it ends. */
export function inetParse(b: Uint8Array, at = 0): { ip: Uint8Array; port: number; end: number } {
  const v = new DataView(b.buffer, b.byteOffset);
  const v6 = v.getUint16(at, true) === 10;
  return { ip: b.slice(at + (v6 ? 8 : 4), at + (v6 ? 24 : 8)), port: v.getUint16(at + 2, false), end: at + (v6 ? 28 : 16) };
}

// ---- keeping the process alive ----

/** A reference that keeps the process alive while it is held and referenced (a socket's handle, as libuv's). */
export class Ref {
  #held = false;
  #refed = true;
  hold(): void { if (!this.#held) { this.#held = true; if (this.#refed) loop.refs++; } }
  release(): void { if (this.#held) { this.#held = false; if (this.#refed) loop.refs--; } }
  ref(): void { if (!this.#refed) { this.#refed = true; if (this.#held) loop.refs++; } }
  unref(): void { if (this.#refed) { this.#refed = false; if (this.#held) loop.refs--; } }
  get refed(): boolean { return this.#refed; }
}

// ---- connections ----

/** What one read of a connection gave: bytes, the end, nothing yet, or an error. */
export type ReadResult = Uint8Array | "end" | "again" | Error;

/** A connected stream a net.Socket stands on: what the event loop waits on, and calls that never wait. */
export interface Channel {
  /** What the loop polls (a socket or descriptor stub: both have `poll(want, timeout-ms)`). */
  readonly pollable: FsDescriptor;
  read(max: number): ReadResult;
  /** How much was taken, "again" if nothing could be now, or an error. */
  write(bytes: Uint8Array): number | "again" | Error;
  shutdownWrite(): void;
  /** The error a failed poll stands for. */
  failure(): Error;
  close(): void;
}

/** A TCP socket of the Net module. */
export class TcpChannel implements Channel {
  readonly sock: NetSocket;
  constructor(sock: NetSocket) { this.sock = sock; }
  get pollable(): FsDescriptor { return this.sock as unknown as FsDescriptor; }
  read(max: number): ReadResult {
    const r = this.sock.receive(max, 2 /* dont-wait */);
    if (r.ok) return r.value.length === 0 ? "end" : r.value;
    if (r.error === "again" || r.error === "intr") { if (r.error === "intr") sys().takeSignals(); return "again"; }
    return netError(r.error, "read");
  }
  write(bytes: Uint8Array): number | "again" | Error {
    const r = this.sock.send(bytes, true);
    if (r.ok) return r.value;
    if (r.error === "again" || r.error === "intr") { if (r.error === "intr") sys().takeSignals(); return "again"; }
    return netError(r.error, "write");
  }
  shutdownWrite(): void { try { this.sock.shutdown(false, true); } catch { /* gone */ } }
  failure(): Error {
    let e: NetError | undefined;
    try { e = this.sock.takeError(); } catch { /* gone */ }
    return netError(e ?? "connection-reset", "read");
  }
  close(): void { try { this.sock.drop(); } catch { /* gone */ } }
}

/** One end of a Unix socket pair (a connection made through ossys:net/local, or accepted from a listener). */
export class UnixChannel implements Channel {
  readonly desc: FsDescriptor;
  #roomCall = true;
  constructor(desc: FsDescriptor) { this.desc = desc; }
  get pollable(): FsDescriptor { return this.desc; }
  read(max: number): ReadResult {
    const ready = this.desc.waitReadable(0);
    if (!ready.ok) return ready.error === "intr" ? "again" : netError(ready.error, "read");
    if (!ready.value) return "again";
    const r = sys().again(() => this.desc.read(max));
    if (!r.ok) return netError(r.error, "read");
    return r.value.length === 0 ? "end" : r.value;
  }
  write(bytes: Uint8Array): number | "again" | Error {
    let room = bytes.length;
    if (this.#roomCall) {
      try {
        const r = this.desc.waitWritable(0);
        if (!r.ok) return r.error === "intr" ? "again" : netError(r.error, "write");
        if (r.value === 0) return "again";
        room = Math.min(room, r.value);
      } catch (e) {
        // (An object whose writes never wait has no wait-writable.)
        if (!(e instanceof CallError)) throw e;
        this.#roomCall = false;
      }
    }
    const r = sys().again(() => this.desc.write(bytes.subarray(0, room)));
    return r.ok ? r.value : netError(r.error, "write");
  }
  shutdownWrite(): void { try { this.desc.shutDown(false, true); } catch { /* gone */ } }
  failure(): Error { return netError("connection-reset", "read"); }
  close(): void { try { this.desc.drop(); } catch { /* gone */ } }
}

export const READABLE = FsReadiness.readable;
export const WRITABLE = FsReadiness.writable;
export const HANG_UP = FsReadiness.hangUp;
export const FAILED = FsReadiness.failed;
