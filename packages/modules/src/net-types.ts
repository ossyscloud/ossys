// What the Net module's transports have in common: the relay (net-relay.ts), the browser
// alone (net-browser.ts) and a WireGuard tunnel (net-tunnel.ts) each carry streams, datagrams, name lookups and echoes this way, so
// that a socket (net.ts) does not know which it is using.
import type { NetEchoReply, NetError, Result } from "@ossys/abi";

/** An IP address (4 or 16 bytes) and a port. */
export interface Endpoint { ip: Uint8Array; port: number }

/** How much a TCP stream may have in flight each way before more credit is given (the relay protocol's figure). */
export const WINDOW = 262144;

/** What a transport tells a stream's socket. */
export interface StreamEvents {
  /** Bytes from the other end. Never more than the window the socket has granted. */
  data(bytes: Uint8Array): void;
  /** The other end will send no more. */
  eof(): void;
  /** More may be sent now. */
  room(): void;
  /** The stream has gone: `error` null if it closed in the ordinary way. */
  closed(error: NetError | null): void;
}

/** A transport's end of a connected stream. */
export interface StreamConn {
  /** Bytes that may be sent now. */
  room(): number;
  /** Sends bytes; never more than room(). */
  send(bytes: Uint8Array): void;
  /** The socket has passed on this many bytes, so the transport may deliver that many more. */
  grant(bytes: number): void;
  /** No more will be sent (half close). */
  shutdown(): void;
  /** Finished with: closes the connection. */
  close(): void;
}

export interface DatagramEvents {
  datagram(data: Uint8Array, from: Endpoint): void;
  closed(error: NetError | null): void;
}

export interface DatagramConn {
  send(data: Uint8Array, to: Endpoint): void;
  close(): void;
}

export interface Transport {
  readonly kind: "relay" | "browser" | "tunnel";
  /** Opens a stream. `host` is the name it was looked up by, where known. */
  openStream(remote: Endpoint, events: StreamEvents): Promise<Result<{ conn: StreamConn; local: Endpoint }, NetError>>;
  openDatagram(ipv6: boolean, localPort: number, events: DatagramEvents): Promise<Result<{ conn: DatagramConn; local: Endpoint }, NetError>>;
  resolve(name: string, family: 0 | 4 | 6): Promise<Result<Uint8Array[], NetError>>;
  echo(host: string, ip: Uint8Array | null, sequence: number, size: number, timeoutMs: number): Promise<Result<NetEchoReply, NetError>>;
  /** Whether it can send ICMP echoes from an ICMP socket. */
  readonly icmp: boolean;
}

// ---- Addresses ---------------------------------------------------------------------------

/** Parses an IPv4 or IPv6 address in text, or returns null. */
export function parseIp(text: string): Uint8Array | null {
  const t = text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(t);
  if (v4) {
    const parts = v4.slice(1).map(Number);
    return parts.every((p) => p <= 255) ? Uint8Array.from(parts) : null;
  }
  if (!t.includes(":") || !/^[0-9a-fA-F:.]+$/.test(t)) return null;
  let body = t;
  // An IPv4 address at the end ("::ffff:1.2.3.4") is two groups written another way.
  const dot = /(\d+\.\d+\.\d+\.\d+)$/.exec(t);
  if (dot) {
    const four = parseIp(dot[1]!);
    if (!four || !t.slice(0, dot.index).endsWith(":")) return null;
    body = `${t.slice(0, dot.index)}${((four[0]! << 8) | four[1]!).toString(16)}:${((four[2]! << 8) | four[3]!).toString(16)}`;
  }
  const halves = body.split("::");
  if (halves.length > 2) return null;
  const group = (s: string) => (s === "" ? [] : s.split(":").map((g) => (/^[0-9a-fA-F]{1,4}$/.test(g) ? Number.parseInt(g, 16) : NaN)));
  const head = group(halves[0]!);
  const rest = halves.length === 2 ? group(halves[1]!) : [];
  const total = head.length + rest.length;
  if ([...head, ...rest].some(Number.isNaN) || total > 8 || (halves.length === 1 && total !== 8) || (halves.length === 2 && total > 7)) return null;
  const words = [...head, ...new Array<number>(8 - total).fill(0), ...rest];
  const out = new Uint8Array(16);
  words.forEach((w, i) => { out[i * 2] = w >> 8; out[i * 2 + 1] = w & 0xff; });
  return out;
}

export function formatIp(ip: Uint8Array): string {
  if (ip.length === 4) return [...ip].join(".");
  if (ip.length !== 16) return "?";
  const words = Array.from({ length: 8 }, (_, i) => (ip[i * 2]! << 8) | ip[i * 2 + 1]!);
  // The longest run of zero words (two or more) becomes "::".
  let best = -1, bestLen = 0;
  for (let i = 0; i < 8;) {
    if (words[i] !== 0) { i++; continue; }
    let j = i;
    while (j < 8 && words[j] === 0) j++;
    if (j - i > bestLen && j - i > 1) { best = i; bestLen = j - i; }
    i = j;
  }
  const hex = (ws: number[]) => ws.map((w) => w.toString(16)).join(":");
  return best < 0 ? hex(words) : `${hex(words.slice(0, best))}::${hex(words.slice(best + bestLen))}`;
}

export const sameIp = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
export const isAny = (ip: Uint8Array) => ip.every((b) => b === 0);

/** The address the Net module answers DNS questions at (named in /etc/resolv.conf). */
export const DNS_ADDRESS = Uint8Array.of(127, 0, 0, 53);

/** Loopback, or a name everyone means it by. */
export function localName(name: string): Uint8Array[] | null {
  const n = name.toLowerCase().replace(/\.$/, "");
  if (n === "localhost" || n.endsWith(".localhost")) return [Uint8Array.of(127, 0, 0, 1), parseIp("::1")!];
  return null;
}

/** A signal that is aborted when either is (`a` alone with no other, or in a browser that cannot join two). */
export const either = (a: AbortSignal, b: AbortSignal | null): AbortSignal => (b && AbortSignal.any ? AbortSignal.any([a, b]) : a);

/** An error, as the words a person would want. */
export const ERROR_TEXT: Record<NetError, string> = {
  access: "permission denied", again: "try again", "address-in-use": "address in use", "address-not-available": "address not available",
  already: "already connecting", "connection-refused": "connection refused", "connection-reset": "connection reset",
  "connection-aborted": "connection aborted", "host-unreachable": "host unreachable", "in-progress": "in progress", intr: "interrupted",
  invalid: "invalid argument", io: "input/output error", "is-connected": "already connected", "message-size": "message too long",
  "network-down": "network is down", "network-unreachable": "network unreachable", "no-name": "no such name",
  "name-unavailable": "name lookup failed for now", "not-connected": "not connected", "not-supported": "not supported", pipe: "broken pipe",
  "timed-out": "timed out", "too-many": "too many open sockets", "destination-required": "destination address required",
  "family-not-supported": "address family not supported",
};
