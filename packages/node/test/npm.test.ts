// npm on the Node personality, on the whole stack in Node: the image's npm (toolchains/ports/npm, staged
// in .cache/ports/npm/root) against a registry of the test's own on this machine, reached over plain http through the
// Net module and the fake relay. Packages and their packuments are made here; nothing comes from the internet.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "../../abi/src/index.ts";
import { NodeRelay } from "../../modules/src/node/relay.ts";
import { bootStack, type Stack } from "../../personalities/test/stack.ts";
import { NODE_STUB } from "../src/stub.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const npmRoot = new URL("../../../.cache/ports/npm/root/", import.meta.url);
const ready = existsSync(new URL("bin/bash", out)) && existsSync(new URL("bin/coreutils", out)) && existsSync(new URL("usr/lib/node_modules/npm/package.json", npmRoot));
const dir = mkdtempSync(join(tmpdir(), "ossys-npm-"));
writeFileSync(join(dir, "node.wasm"), NODE_STUB);

let s: Stack;
let relay: NodeRelay;
let registry: Server;
let base = "";

async function put(path: string, data: string | Uint8Array, mode = 0o644): Promise<void> {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) await s.root.createDirAtAsync(parts.slice(0, i).join("/"), 0o755);
  const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, mode);
  if (!f.ok) throw new Error(`open ${path}: ${f.error}`);
  await f.value.writeAsync(typeof data === "string" ? new TextEncoder().encode(data) : data);
  await f.value.dropAsync();
}
/** Copies a tree of this machine's into OSSys's root, links as links, modes kept. */
async function copyIn(from: string, to: string): Promise<void> {
  await s.root.createDirAtAsync(to, 0o755);
  for (const name of readdirSync(from)) {
    const src = join(from, name), dst = `${to}/${name}`, st = lstatSync(src);
    if (st.isSymbolicLink()) await s.root.symlinkAtAsync(readlinkSync(src), dst);
    else if (st.isDirectory()) await copyIn(src, dst);
    else await put(dst, readFileSync(src), st.mode & 0o777);
  }
}
/** Runs a script with bash in /home/<cwd> and returns what it printed (both streams). */
async function bash(script: string, timeout = 120_000): Promise<string> {
  await put("tmp/script.sh", `exec 2>&1\n${script}\n`);
  return s.run("/bin/bash /tmp/script.sh", timeout);
}

// The registry: a package is { name, version, dependencies?, bin?, files }, published as a tarball under package/.
interface Pkg { name: string; version: string; dependencies?: Record<string, string>; bin?: Record<string, string>; scripts?: Record<string, string>; files: Record<string, string> }
const tarballs = new Map<string, Buffer>();
const packuments = new Map<string, { name: string; "dist-tags": Record<string, string>; versions: Record<string, unknown> }>();
function publish(p: Pkg): void {
  const work = mkdtempSync(join(dir, "pkg-"));
  const meta = { name: p.name, version: p.version, dependencies: p.dependencies, bin: p.bin, scripts: p.scripts };
  mkdirSync(join(work, "package"));
  writeFileSync(join(work, "package/package.json"), JSON.stringify(meta, null, 2));
  for (const [f, text] of Object.entries(p.files)) { mkdirSync(join(work, "package", f, ".."), { recursive: true }); writeFileSync(join(work, "package", f), text, { mode: text.startsWith("#!") ? 0o755 : 0o644 }); }
  const file = `${p.name.replace("/", "-")}-${p.version}.tgz`;
  execFileSync("tar", ["-czf", file, "package"], { cwd: work });
  const tgz = readFileSync(join(work, file));
  tarballs.set(`/${p.name}/-/${file}`, tgz);
  const doc = packuments.get(p.name) ?? { name: p.name, "dist-tags": {}, versions: {} };
  doc["dist-tags"].latest = p.version;
  doc.versions[p.version] = { ...meta, dist: { tarball: `${base}/${p.name}/-/${file}`, shasum: createHash("sha1").update(tgz).digest("hex"), integrity: `sha512-${createHash("sha512").update(tgz).digest("base64")}` } };
  packuments.set(p.name, doc);
}
const asked: string[] = [];
/** The headers of each request that came by the https path (the Net module's http-request: a page's fetch in a browser). */
const fetched: Record<string, string>[] = [];

describe.skipIf(!ready)("npm on the Node personality", () => {
  beforeAll(async () => {
    registry = createServer((req, res) => {
      const url = decodeURIComponent(req.url ?? "/");
      asked.push(`${req.method} ${url}`);
      const tgz = tarballs.get(url);
      if (tgz) { res.setHeader("content-type", "application/octet-stream"); res.end(tgz); return; }
      const doc = packuments.get(url.slice(1));
      if (doc && req.method === "GET") {
        // Tarballs named on the origin asked (the https stand-in's, or this server's); gzipped when allowed, as the registry does.
        const origin = String(req.headers["x-origin"] ?? base);
        const text = JSON.stringify(doc).replaceAll(base, origin);
        res.setHeader("content-type", "application/json");
        if (/gzip/.test(String(req.headers["accept-encoding"] ?? ""))) { res.setHeader("content-encoding", "gzip"); res.end(gzipSync(text)); } else res.end(text);
        return;
      }
      res.statusCode = 404; res.setHeader("content-type", "application/json"); res.end('{"error":"Not found"}');
    });
    await new Promise<void>((r) => registry.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(registry.address() as { port: number }).port}`;
    publish({ name: "left-pad", version: "1.3.0", files: { "index.js": "module.exports = (s, n, c = ' ') => String(s).padStart(n, c);\n" } });
    publish({ name: "shout", version: "2.0.0", dependencies: { "left-pad": "^1.0.0" }, bin: { shout: "cli.js" }, files: {
      "index.js": "const pad = require('left-pad');\nmodule.exports = (s) => pad(String(s).toUpperCase() + '!', 12, '.');\n",
      "cli.js": "#!/usr/bin/env node\nconsole.log(require('./index.js')(process.argv.slice(2).join(' ')));\n",
    } });
    relay = new NodeRelay();
    // https://registry.test/ is the same registry by the https path, as a browser has it (the Net module's http-request).
    relay.fetch = (url, init) => {
      const u = new URL(url);
      if (u.hostname !== "registry.test") return Promise.reject(new TypeError("no such host"));
      const headers = Object.fromEntries(new Headers(init?.headers as HeadersInit).entries());
      fetched.push(headers);
      return fetch(`${base}${u.pathname}${u.search}`, { ...init, headers: { ...headers, "x-origin": "https://registry.test" } });
    };
    const files: Record<string, URL> = { "usr/bin/node": pathToFileURL(join(dir, "node.wasm")), "bin/bash": new URL("bin/bash", out), "bin/sh": new URL("bin/dash", out), "bin/grep": new URL("bin/grep", out), "bin/sed": new URL("bin/sed", out), "usr/bin/env": new URL("bin/coreutils", out) };
    for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", out);
    s = await bootStack(files, { net: relay.port(), options: [["network.token", relay.token]] });
    await copyIn(new URL("usr/lib/node_modules/npm", npmRoot).pathname, "usr/lib/node_modules/npm");
    for (const name of ["npm", "npx"]) await s.root.symlinkAtAsync(readlinkSync(new URL(`usr/bin/${name}`, npmRoot)), `usr/bin/${name}`);
    await s.run("*set NO_COLOR 1");
    await s.run(`*set npm_config_registry ${base}/`);
    // (A failure fails at once, not after npm's retries; no spinner on the terminal.)
    await s.run("*set npm_config_fetch_retries 0");
    await s.run("*set npm_config_progress false");
  }, 240_000);
  afterAll(() => { relay?.kill(); registry?.close(); });

  it("says its version, and init writes a package.json", async () => {
    expect(await bash("/usr/bin/npm --version")).toBe("11.6.2\n");
    const made = await bash("mkdir -p /home/app && cd /home/app && npm init -y >/dev/null && node -p \"const p = require('./package.json'); [p.name, p.version, p.license].join(' ')\"");
    expect(made).toBe("app 1.0.0 ISC\n");
  }, 120_000);

  it("installs with a dependency, writes the lockfile, links the bin; npm run, npx and npm ci", async () => {
    const out = await bash([
      "cd /home/app",
      "npm pkg set scripts.hi='echo in $npm_package_name && shout scripted'",
      "npm install shout --no-audit --no-fund || echo INSTALL FAILED",
      "node -p \"const l = require('./package-lock.json'); Object.keys(l.packages).join(',') + ' ' + require('./package.json').dependencies.shout\"",
      "readlink node_modules/.bin/shout",
      "./node_modules/.bin/shout direct",
      "npm run hi",
      "npx shout by npx",
      "rm -rf node_modules && npm ci --no-audit --no-fund >/dev/null && ls -1 node_modules",
      "mkdir -p /home/elsewhere && cd /home/elsewhere && npx --yes shout fetched",
    ].join("\n"));
    expect(out).not.toContain("FAILED");
    expect(out).toContain(",node_modules/left-pad,node_modules/shout ^2.0.0\n../shout/cli.js\n.....DIRECT!\n");
    expect(out).toContain("in app\n...SCRIPTED!\n");
    expect(out).toContain("..BY NPX!\n");
    expect(out).toContain("left-pad\nshout\n");
    expect(out).toContain("....FETCHED!\n");
    expect(asked.some((a) => a.startsWith("GET /shout/-/shout-2.0.0.tgz"))).toBe(true);
  }, 300_000);

  it("installs globally into ~/.npm-global, whose bin is on PATH", async () => {
    const out = await bash("cd /home && npm install -g shout --no-audit --no-fund >/dev/null && readlink /home/.npm-global/bin/shout && shout global && npm ls -g --depth=0");
    expect(out).toBe("../lib/node_modules/shout/cli.js\n.....GLOBAL!\n/home/.npm-global/lib\n`-- shout@2.0.0\n\n");
  }, 120_000);

  it("installs over https as a browser would: npm's own headers left out, a gzipped answer read once", async () => {
    fetched.length = 0;
    const out = await bash("mkdir -p /home/web && cd /home/web && npm init -y >/dev/null && npm install shout --registry https://registry.test/ --no-audit --no-fund && node_modules/.bin/shout web");
    expect(out).toContain("added 2 packages");
    expect(out).toContain("........WEB!\n");
    expect(fetched.length).toBeGreaterThanOrEqual(2); // (the packuments: the tarballs are in the cache by now)
    for (const h of fetched) expect(Object.keys(h).filter((k) => /^(npm-|pacote-|user-agent$)/.test(k))).toEqual([]);
  }, 120_000);
});
