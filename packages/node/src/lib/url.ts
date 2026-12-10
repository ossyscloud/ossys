// node:url: the WHATWG URL (the worker's own), file URLs and paths, and the legacy url.parse, format and resolve.
import { nodeError, argType } from "../errors.ts";
import { parse as qsParse, stringify as qsStringify } from "./querystring.ts";

export function fileURLToPath(u: string | URL): string {
  const url = typeof u === "string" ? new URL(u) : u;
  if (!(url instanceof URL)) throw argType("path", "of type string or an instance of URL", u);
  if (url.protocol !== "file:") throw nodeError("ERR_INVALID_URL_SCHEME", "The URL must be of scheme file", TypeError);
  if (url.hostname !== "" && url.hostname !== "localhost") throw nodeError("ERR_INVALID_FILE_URL_HOST", 'File URL host must be "localhost" or empty on linux', TypeError);
  if (/%2f/i.test(url.pathname)) throw nodeError("ERR_INVALID_FILE_URL_PATH", "File URL path must not include encoded / characters", TypeError);
  return decodeURIComponent(url.pathname);
}
export function pathToFileURL(path: string, cwd = () => "/"): URL {
  let abs = path.startsWith("/") ? path : `${cwd()}/${path}`;
  abs = abs.split("/").reduce<string[]>((out, p) => { if (p === "..") out.pop(); else if (p !== "." && p !== "") out.push(p); return out; }, []).join("/");
  const trailing = path.endsWith("/") && path.length > 1 ? "/" : "";
  const encoded = `/${abs}${trailing}`.replace(/%/g, "%25").replace(/\\/g, "%5C").replace(/\n/g, "%0A").replace(/\r/g, "%0D").replace(/\t/g, "%09").replace(/#/g, "%23").replace(/\?/g, "%3F");
  return new URL(`file://${encoded}`);
}
export function urlToHttpOptions(url: URL): Record<string, unknown> {
  return {
    protocol: url.protocol, hostname: url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname, hash: url.hash, search: url.search,
    pathname: url.pathname, path: `${url.pathname}${url.search}`, href: url.href, ...(url.port ? { port: Number(url.port) } : {}),
    ...(url.username || url.password ? { auth: `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}` } : {}),
  };
}

/** A legacy URL object (url.parse). */
export class Url {
  protocol: string | null = null; slashes: boolean | null = null; auth: string | null = null; host: string | null = null; port: string | null = null;
  hostname: string | null = null; hash: string | null = null; search: string | null = null; query: string | Record<string, unknown> | null = null;
  pathname: string | null = null; path: string | null = null; href = "";
}
const SLASHED = new Set(["http:", "https:", "ftp:", "gopher:", "file:", "ws:", "wss:"]);
export function parse(input: string, parseQuery = false, slashesDenoteHost = false): Url {
  if (typeof input !== "string") throw argType("url", "of type string", input);
  const u = new Url();
  let rest = input.trim();
  const hash = rest.indexOf("#");
  if (hash >= 0) { u.hash = rest.slice(hash); rest = rest.slice(0, hash); }
  const q = rest.indexOf("?");
  if (q >= 0) { u.search = rest.slice(q); u.query = rest.slice(q + 1); rest = rest.slice(0, q); }
  else if (parseQuery) { u.search = ""; u.query = {}; }
  if (parseQuery && typeof u.query === "string") u.query = qsParse(u.query);
  const proto = /^([a-zA-Z][a-zA-Z0-9+\-.]*:)/.exec(rest);
  if (proto) { u.protocol = proto[1]!.toLowerCase(); rest = rest.slice(proto[1]!.length); }
  if ((proto && SLASHED.has(u.protocol!)) || slashesDenoteHost || rest.startsWith("//")) {
    if (rest.startsWith("//")) {
      u.slashes = true;
      rest = rest.slice(2);
      const end = rest.search(/[/\\]/);
      let host = end >= 0 ? rest.slice(0, end) : rest;
      rest = end >= 0 ? rest.slice(end) : "";
      const at = host.lastIndexOf("@");
      if (at >= 0) { u.auth = decodeURIComponent(host.slice(0, at)); host = host.slice(at + 1); }
      const port = /:(\d*)$/.exec(host);
      if (port) { u.port = port[1] || null; host = host.slice(0, host.length - port[0].length); }
      u.hostname = host.toLowerCase();
      u.host = u.port ? `${u.hostname}:${u.port}` : u.hostname;
    }
  }
  u.pathname = rest || (u.slashes && u.host !== null ? "/" : null);
  if (u.pathname !== null || u.search !== null) u.path = `${u.pathname ?? ""}${u.search ?? ""}`;
  u.href = format(u);
  return u;
}
export function format(u: string | URL | Partial<Url>, options?: { auth?: boolean; fragment?: boolean; search?: boolean; unicode?: boolean }): string {
  if (typeof u === "string") u = parse(u);
  if (u instanceof URL) {
    const c = new URL(u.href);
    if (options?.auth === false) { c.username = ""; c.password = ""; }
    if (options?.fragment === false) c.hash = "";
    if (options?.search === false) c.search = "";
    return c.href;
  }
  const o = u as Partial<Url>;
  const auth = o.auth ? `${encodeURIComponent(o.auth).replace(/%3A/i, ":")}@` : "";
  const protocol = o.protocol ? (o.protocol.endsWith(":") ? o.protocol : `${o.protocol}:`) : "";
  let host = "";
  if (o.host) host = auth + o.host;
  else if (o.hostname) host = auth + (o.hostname.includes(":") ? `[${o.hostname}]` : o.hostname) + (o.port ? `:${o.port}` : "");
  let pathname = o.pathname ?? "";
  let search = o.search ?? "";
  if (!search && o.query && typeof o.query === "object" && Object.keys(o.query).length) search = `?${qsStringify(o.query)}`;
  if (search && !search.startsWith("?")) search = `?${search}`;
  let hash = o.hash ?? "";
  if (hash && !hash.startsWith("#")) hash = `#${hash}`;
  if (o.slashes || ((!protocol || SLASHED.has(protocol)) && host)) { host = `//${host}`; if (pathname && !pathname.startsWith("/")) pathname = `/${pathname}`; }
  pathname = pathname.replace(/[?#]/g, encodeURIComponent);
  search = search.replace("#", "%23");
  return `${protocol}${host}${pathname}${search}${hash}`;
}
export function resolve(from: string, to: string): string {
  try { return new URL(to, new URL(from, "resolve://")).href.replace(/^resolve:\/\/\/?/, from.startsWith("/") ? "/" : ""); } catch { return to; }
}
export function makeUrl(cwd: () => string): Record<string, unknown> {
  return {
    URL, URLSearchParams, Url, parse, format, resolve, resolveObject: (a: string, b: string) => parse(resolve(a, b)),
    fileURLToPath, pathToFileURL: (p: string) => pathToFileURL(p, cwd), urlToHttpOptions,
    domainToASCII: (d: string) => { try { return new URL(`http://${d}`).hostname; } catch { return ""; } },
    domainToUnicode: (d: string) => d,
  };
}
