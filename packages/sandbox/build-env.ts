// What the sandbox's build and the page's build agree on (packages/sandbox/vite.config.ts and
// packages/desktop/vite.config.ts both import it). Node's own modules only: the configs it serves are loaded by the
// desktop's Vite, and this directory has no node_modules.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const repo = new URL("../..", import.meta.url).pathname;

/** A setting from the environment, else from the repository's own .env (never committed: .env.example names them). */
export function setting(name: string): string {
  const given = process.env[name];
  if (given !== undefined) return given.trim();
  try {
    for (const line of readFileSync(join(repo, ".env"), "utf8").split("\n")) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (m?.[1] === name) return m[2]!.replace(/^(["'])(.*)\1$/, "$2");
    }
  } catch { /* no .env */ }
  return "";
}

/** An origin as a setting gives it (`https://host[:port]`), or "" if it is not one. */
function origin(text: string): string {
  try {
    const url = new URL(text);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === text.replace(/\/$/, "") ? url.origin : "";
  } catch { return ""; }
}

/**
 * The page's origins the sandbox answers and may be framed by. A release names its site (`OSSYS_SITE_ORIGIN`,
 * `https://ossys.example.org`); without it, the development ones: the dev server, the gate in front of it and
 * `vite preview`, by both names of this machine.
 */
export function siteOrigins(development = false): string[] {
  // (A development server keeps to development's origins whatever `.env` names for a release.)
  const named = development ? "" : setting("OSSYS_SITE_ORIGIN");
  if (named) {
    const o = origin(named);
    if (!o) throw new Error(`OSSYS_SITE_ORIGIN is not an origin (https://host): ${named}`);
    return [o];
  }
  return [5173, 5174, 4173].flatMap((port) => [`http://localhost:${port}`, `http://127.0.0.1:${port}`]);
}

/**
 * How a sandbox's host name stands to the site's: `subdomain` (a name under
 * the site's, `node.ossys.example.org`: the same site to a browser, allowed with the gate's and the headers' hardening),
 * `separate` (another name, which is another site unless the two share a registrable domain: the stronger choice), or
 * why it cannot be the sandbox's (the site's own name, or a name the site's is under: the sandbox could then set
 * cookies for the site's name).
 */
export function sandboxDomainKind(sandbox: string, site: string): "subdomain" | "separate" | { refused: string } {
  const a = sandbox.toLowerCase().replace(/\.$/, ""), b = site.toLowerCase().replace(/\.$/, "");
  if (a === b) return { refused: `the sandbox's domain (${a}) must not be the site's own` };
  if (b.endsWith(`.${a}`)) return { refused: `the sandbox's domain (${a}) must not be one the site's (${b}) is under` };
  return a.endsWith(`.${b}`) ? "subdomain" : "separate";
}

/**
 * Where the page finds the sandbox: `OSSYS_SANDBOX_ORIGIN` (`https://<a registrable domain of its own>`, the stronger
 * choice, or `https://<a name under the site's>`), or "" for development's, which the page works out
 * (another name of its own host, port 5175: another site, as a separate domain is in production).
 */
export function sandboxOrigin(development = false): string {
  const named = development ? "" : setting("OSSYS_SANDBOX_ORIGIN");
  if (!named) return "";
  const o = origin(named);
  if (!o) throw new Error(`OSSYS_SANDBOX_ORIGIN is not an origin (https://host): ${named}`);
  // (The sandbox answers only the site's page, so it must be named too; and it must not be the site's origin.)
  const site = setting("OSSYS_SITE_ORIGIN");
  if (!site) throw new Error("OSSYS_SANDBOX_ORIGIN needs OSSYS_SITE_ORIGIN, the page's origin, which the sandbox answers");
  const page = siteOrigins()[0]!;
  const kind = sandboxDomainKind(new URL(o).hostname, new URL(page).hostname);
  if (typeof kind === "object") throw new Error(kind.refused);
  // (A subdomain is the same site: the page's cookie is host-only and the gate refuses same-site requests, which hold
  // only over https, where the sandbox's own cookies cannot be made to look like the site's.)
  if (kind === "subdomain" && (new URL(o).protocol !== "https:" || new URL(page).protocol !== "https:")) throw new Error(`a sandbox under the site's domain needs https for both: ${o}, ${page}`);
  return o;
}

/** The files the sandbox's build is made from: its own, the Node runtime's, and the ABI's; and what its THIRD-PARTY-NOTICES.txt is made of. */
const SOURCES = ["packages/sandbox/index.html", "packages/sandbox/src", "packages/sandbox/vite.config.ts", "packages/node/src", "packages/abi/src", "packages/abi/generated", "packages/sandbox/notices.ts", "packages/node/NOTICE", "LICENSE"];

function walk(path: string, into: string[]): void {
  if (!existsSync(path)) return;
  if (statSync(path).isDirectory()) for (const name of readdirSync(path).sort()) walk(join(path, name), into);
  else into.push(path);
}

/**
 * The sandbox build's version: 16 hex digits of a hash of what it is made from (so the page, built after it, can be
 * told it before either is built). The sandbox is served under `/<version>/`, each release's beside the last's, so a
 * page always finds the sandbox it was built with, online or (through the sandbox's service worker) offline.
 */
export function sandboxVersion(): string {
  const files: string[] = [];
  for (const source of SOURCES) walk(join(repo, source), files);
  const hash = createHash("sha256");
  for (const file of files) hash.update(file.slice(repo.length)).update("\0").update(readFileSync(file)).update("\0");
  return hash.digest("hex").slice(0, 16);
}

/** Where the sandbox's build goes: one directory of the version's under this. */
export const SANDBOX_DIST = join(repo, "packages", "sandbox", "dist");
