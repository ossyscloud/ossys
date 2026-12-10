// node:dns and dns/promises, on the Net module's lookups (ossys:net/network's `resolve`): lookup,
// resolve, resolve4 and resolve6, and their promise forms. The Net module looks up addresses only, so the other
// record types (MX, TXT, SRV...) and reverse lookups answer ENOTIMP, saying so.
import { argType, nodeError } from "../errors.ts";
import { loop } from "../loop.ts";
import { ipText, isIP, NoNet, viaNetAsync } from "./netcore.ts";
import type { NetError } from "../../../abi/src/process.ts";

const CODES: Partial<Record<NetError, string>> = {
  "no-name": "ENOTFOUND", "name-unavailable": "EAI_AGAIN", "network-down": "EAI_AGAIN", "network-unreachable": "EAI_AGAIN",
  "timed-out": "ETIMEOUT", "not-supported": "ENOTIMP", invalid: "EINVAL", "family-not-supported": "EAI_FAMILY", intr: "ECANCELLED",
};
const ERRNO: Record<string, number> = { ENOTFOUND: -3008, EAI_AGAIN: -3001, EAI_FAMILY: -3000, EINVAL: -22 };

interface DnsError extends Error { code: string; errno?: number; syscall: string; hostname: string }
function dnsError(code: string, syscall: string, hostname: string, why?: string): DnsError {
  const e = new Error(`${syscall} ${code} ${hostname}${why ? ` (${why})` : ""}`) as DnsError;
  if (ERRNO[code] !== undefined) e.errno = ERRNO[code];
  e.code = code;
  e.syscall = syscall;
  e.hostname = hostname;
  return e;
}

/** The addresses of `name` (family 4, 6 or 0), as text, from the Net module; throws a DNS error. */
export async function addresses(name: string, family: number, syscall: string): Promise<string[]> {
  if (isIP(name)) return family === 0 || family === isIP(name) ? [name] : Promise.reject(dnsError("ENOTFOUND", syscall, name));
  let r;
  try { r = await viaNetAsync((n) => n.resolveAsync(name, family)); } catch (e) {
    if (e instanceof NoNet) throw dnsError("EAI_AGAIN", syscall, name, "OSSys has no networking");
    throw dnsError("EAI_AGAIN", syscall, name, "the Net module has gone");
  }
  if (!r.ok) throw dnsError(CODES[r.error] ?? "EAI_AGAIN", syscall, name, r.error === "network-down" ? "the network is down" : undefined);
  return r.value.map(ipText);
}

export interface LookupOptions { family?: number | "IPv4" | "IPv6"; all?: boolean; hints?: number; verbatim?: boolean; order?: "verbatim" | "ipv4first" | "ipv6first" }
export interface LookupAddress { address: string; family: number }
type LookupCb = (err: Error | null, address?: string | LookupAddress[], family?: number) => void;

function familyOf(f: unknown): number {
  if (f === "IPv4") return 4;
  if (f === "IPv6") return 6;
  if (f === undefined || f === null || f === 0) return 0;
  if (f === 4 || f === 6) return f;
  throw nodeError("ERR_INVALID_ARG_VALUE", `The property 'options.family' must be one of: 0, 4, 6. Received ${String(f)}`, TypeError);
}
let defaultOrder: "verbatim" | "ipv4first" | "ipv6first" = "verbatim";

async function lookupAll(hostname: string, o: LookupOptions): Promise<LookupAddress[]> {
  const family = familyOf(o.family);
  if (!hostname) return [{ address: family === 6 ? "::1" : "127.0.0.1", family: family === 6 ? 6 : 4 }];
  const list = (await addresses(hostname, family, "getaddrinfo")).map((address) => ({ address, family: isIP(address) as number }));
  const order = o.order ?? (o.verbatim === false ? "ipv4first" : o.verbatim === true ? "verbatim" : defaultOrder);
  if (order === "ipv4first") list.sort((a, b) => a.family - b.family);
  else if (order === "ipv6first") list.sort((a, b) => b.family - a.family);
  return list;
}

export function lookup(hostname: string, options: LookupOptions | number | LookupCb, cb?: LookupCb): void {
  if (typeof options === "function") { cb = options; options = {}; }
  if (typeof options === "number") options = { family: options };
  if (typeof cb !== "function") throw argType("callback", "of type function", cb);
  if (hostname !== undefined && hostname !== null && typeof hostname !== "string") throw argType("hostname", "of type string", hostname);
  const o = options ?? {};
  const done = cb;
  loop.refs++;
  lookupAll(hostname ?? "", o).then(
    (list) => { loop.refs--; loop.defer(() => (o.all ? done(null, list) : list.length ? done(null, list[0]!.address, list[0]!.family) : done(dnsError("ENOTFOUND", "getaddrinfo", hostname)))); },
    (e: Error) => { loop.refs--; loop.defer(() => done(e)); },
  );
}

const NOT_ADDRESSES = ["resolveAny", "resolveCaa", "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTxt", "reverse"];
const SYSCALL: Record<string, string> = { A: "queryA", AAAA: "queryAaaa" };

async function resolveP(hostname: string, rrtype = "A", opts?: { ttl?: boolean }): Promise<unknown[]> {
  if (typeof hostname !== "string") throw argType("hostname", "of type string", hostname);
  if (rrtype !== "A" && rrtype !== "AAAA") {
    throw dnsError("ENOTIMP", `query${rrtype[0]}${rrtype.slice(1).toLowerCase()}`, hostname, "OSSys's Net module looks up addresses only");
  }
  const list = await addresses(hostname, rrtype === "A" ? 4 : 6, SYSCALL[rrtype]!);
  return opts?.ttl ? list.map((address) => ({ address, ttl: 0 })) : list;
}
function callbackForm(p: (...a: never[]) => Promise<unknown>) {
  return (...args: unknown[]) => {
    const cb = args.pop();
    if (typeof cb !== "function") throw argType("callback", "of type function", cb);
    loop.refs++;
    (p as (...a: unknown[]) => Promise<unknown>)(...args).then(
      (v) => { loop.refs--; loop.defer(() => (cb as (e: null, v: unknown) => void)(null, v)); },
      (e: Error) => { loop.refs--; loop.defer(() => (cb as (e: Error) => void)(e)); },
    );
  };
}

class ResolverP {
  #servers = ["127.0.0.53"];
  constructor(_opts?: unknown) { void _opts; }
  cancel(): void {}
  getServers(): string[] { return [...this.#servers]; }
  setServers(s: string[]): void { this.#servers = [...s]; }
  setLocalAddress(): void {}
  resolve(h: string, t?: string): Promise<unknown[]> { return resolveP(h, t); }
  resolve4(h: string, o?: { ttl?: boolean }): Promise<unknown[]> { return resolveP(h, "A", o); }
  resolve6(h: string, o?: { ttl?: boolean }): Promise<unknown[]> { return resolveP(h, "AAAA", o); }
}
for (const name of NOT_ADDRESSES) {
  (ResolverP.prototype as unknown as Record<string, unknown>)[name] = (h: string) => resolveP(h, name === "reverse" ? "PTR" : name.slice(7).toUpperCase());
}

const CONSTANTS = {
  NODATA: "ENODATA", FORMERR: "EFORMERR", SERVFAIL: "ESERVFAIL", NOTFOUND: "ENOTFOUND", NOTIMP: "ENOTIMP", REFUSED: "EREFUSED", BADQUERY: "EBADQUERY",
  BADNAME: "EBADNAME", BADFAMILY: "EBADFAMILY", BADRESP: "EBADRESP", CONNREFUSED: "ECONNREFUSED", TIMEOUT: "ETIMEOUT", EOF: "EOF", FILE: "EFILE",
  NOMEM: "ENOMEM", DESTRUCTION: "EDESTRUCTION", BADSTR: "EBADSTR", BADFLAGS: "EBADFLAGS", NONAME: "ENONAME", BADHINTS: "EBADHINTS",
  NOTINITIALIZED: "ENOTINITIALIZED", LOADIPHLPAPI: "ELOADIPHLPAPI", ADDRGETNETWORKPARAMS: "EADDRGETNETWORKPARAMS", CANCELLED: "ECANCELLED",
  ADDRCONFIG: 1024, V4MAPPED: 2048, ALL: 256,
};

function promisesApi(): Record<string, unknown> {
  const r = new ResolverP();
  const api: Record<string, unknown> = {
    ...CONSTANTS,
    Resolver: ResolverP,
    lookup: async (h: string, o?: LookupOptions | number) => {
      const opts = typeof o === "number" ? { family: o } : o ?? {};
      const list = await loop.hold(lookupAll(h, opts));
      if (opts.all) return list;
      if (!list.length) throw dnsError("ENOTFOUND", "getaddrinfo", h);
      return list[0];
    },
    lookupService: async (address: string, port: number) => { void port; throw dnsError("ENOTIMP", "getnameinfo", address, "OSSys's Net module looks up addresses only"); },
    getServers: () => r.getServers(), setServers: (s: string[]) => r.setServers(s),
    setDefaultResultOrder: (o: typeof defaultOrder) => { defaultOrder = o; }, getDefaultResultOrder: () => defaultOrder,
  };
  for (const name of ["resolve", "resolve4", "resolve6", ...NOT_ADDRESSES]) api[name] = (...a: unknown[]) => (r as unknown as Record<string, (...x: unknown[]) => unknown>)[name]!(...a);
  return api;
}

let made: Record<string, unknown> | null = null;
export function makeDns(): Record<string, unknown> {
  if (made) return made;
  const promises = promisesApi();
  class Resolver extends ResolverP {}
  const api: Record<string, unknown> = {
    ...CONSTANTS, lookup, promises, Resolver,
    lookupService: callbackForm(promises.lookupService as never),
    getServers: promises.getServers, setServers: promises.setServers,
    setDefaultResultOrder: promises.setDefaultResultOrder, getDefaultResultOrder: promises.getDefaultResultOrder,
  };
  for (const name of ["resolve", "resolve4", "resolve6", ...NOT_ADDRESSES]) {
    api[name] = callbackForm(promises[name] as never);
    (Resolver.prototype as unknown as Record<string, unknown>)[name] = function (this: ResolverP, ...a: unknown[]) {
      return callbackForm((...x: unknown[]) => (ResolverP.prototype as unknown as Record<string, (...y: unknown[]) => Promise<unknown>>)[name]!.apply(this, x))(...a);
    };
  }
  made = api;
  return api;
}
export const makeDnsPromises = (): unknown => makeDns().promises;
