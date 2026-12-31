// npm on the Node personality, on the whole stack in Node: the image's npm (toolchains/ports/npm, staged
// in .cache/ports/npm/root) against a registry of the test's own on this machine, reached over plain http through the
// Net module and the fake relay. Packages and their packuments are made here; nothing comes from the internet.
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DROPBOX, FsOpenFlags, type Client, type FsFileswitch } from "../../abi/src/index.ts";
import { CloudDir, CloudTree } from "../../modules/src/cloudfs.ts";
import { FakeDropbox } from "../../modules/test/fake-dropbox.ts";
import { NodeRelay } from "../../modules/src/node/relay.ts";
import { bootStack, type Stack } from "../../personalities/test/stack.ts";
import { NODE_STUB } from "../src/stub.ts";
import { EKU_SERVER, makeCert } from "./tls-certs.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const npmRoot = new URL("../../../.cache/ports/npm/root/", import.meta.url);
const ready = existsSync(new URL("bin/bash", out)) && existsSync(new URL("bin/coreutils", out)) && existsSync(new URL("usr/lib/node_modules/npm/package.json", npmRoot));
const dir = mkdtempSync(join(tmpdir(), "ossys-npm-"));
writeFileSync(join(dir, "node.wasm"), NODE_STUB);

let s: Stack;
let relay: NodeRelay;
let registry: Server;
let secure: Server;
let base = "";
let securePort = 0;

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
    const serve = (req: IncomingMessage, res: ServerResponse) => {
      const url = decodeURIComponent(req.url ?? "/");
      asked.push(`${req.method} ${url}`);
      // npm audit's question (a gzipped JSON body of names and versions): one advisory, for left-pad.
      if (req.method === "POST" && url === "/-/npm/v1/security/advisories/bulk") {
        const parts: Buffer[] = [];
        req.on("data", (d: Buffer) => parts.push(d));
        req.on("end", () => {
          const body = Buffer.concat(parts);
          const asked = JSON.parse((/gzip/.test(String(req.headers["content-encoding"])) ? gunzipSync(body) : body).toString()) as Record<string, string[]>;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(asked["left-pad"] ? { "left-pad": [{ id: 1, url: "https://advisories.test/1", title: "Pads too much", severity: "high", vulnerable_versions: "<2.0.0", cwe: [], cvss: { score: 7.5, vectorString: null } }] } : {}));
        });
        return;
      }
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
    };
    registry = createServer(serve);
    await new Promise<void>((r) => registry.listen(0, "127.0.0.1", r));
    // The same registry over TLS as registry.test, for what goes by our own TLS through the relay (npm audit's POST).
    const ca = makeCert({ cn: "OSSys npm test CA", ca: true, keyType: "ec", keyUsage: 0x0600 });
    const leaf = makeCert({ cn: "registry.test", issuer: ca, keyType: "ec", dns: ["registry.test"], eku: [EKU_SERVER] });
    secure = createHttpsServer({ cert: leaf.cert, key: leaf.keyPem }, (req, res) => { req.headers["x-origin"] ??= `https://registry.test:${securePort}`; serve(req, res); });
    await new Promise<void>((r) => secure.listen(0, "127.0.0.1", r));
    securePort = (secure.address() as { port: number }).port;
    base = `http://127.0.0.1:${(registry.address() as { port: number }).port}`;
    publish({ name: "left-pad", version: "1.3.0", files: { "index.js": "module.exports = (s, n, c = ' ') => String(s).padStart(n, c);\n" } });
    publish({ name: "shout", version: "2.0.0", dependencies: { "left-pad": "^1.0.0" }, bin: { shout: "cli.js" }, files: {
      "index.js": "const pad = require('left-pad');\nmodule.exports = (s) => pad(String(s).toUpperCase() + '!', 12, '.');\n",
      "cli.js": "#!/usr/bin/env node\nconsole.log(require('./index.js')(process.argv.slice(2).join(' ')));\n",
    } });
    // (A package with a binding.gyp and no install script: npm runs node-gyp rebuild for it.)
    publish({ name: "native-thing", version: "1.0.0", files: { "binding.gyp": "{ 'targets': [{ 'target_name': 'thing', 'sources': ['thing.cc'] }] }\n", "thing.cc": "", "index.js": "module.exports = require('./build/Release/thing.node');\n" } });
    relay = new NodeRelay();
    relay.names["registry.test"] = ["127.0.0.1"];
    // https://registry.test/ is the same registry by the https path, as a browser has it (the Net module's http-request).
    relay.fetch = (url, init) => {
      const u = new URL(url);
      if (u.hostname !== "registry.test") return Promise.reject(new TypeError("no such host"));
      const headers = Object.fromEntries(new Headers(init?.headers as HeadersInit).entries());
      fetched.push(headers);
      // (As a browser: a body that is not a form or plain text, or compressed, is asked about first, and the registry refuses.)
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD" && (method !== "POST" || headers["content-encoding"] || !/^(text\/plain|application\/x-www-form-urlencoded|multipart\/form-data)/.test(headers["content-type"] ?? "text/plain"))) return Promise.reject(new TypeError("Failed to fetch (the preflight was refused)"));
      return fetch(`${base}${u.pathname}${u.search}`, { ...init, headers: { ...headers, "x-origin": "https://registry.test" } });
    };
    const files: Record<string, URL> = { "usr/bin/node": pathToFileURL(join(dir, "node.wasm")), "bin/bash": new URL("bin/bash", out), "bin/sh": new URL("bin/dash", out), "bin/grep": new URL("bin/grep", out), "bin/sed": new URL("bin/sed", out), "usr/bin/env": new URL("bin/coreutils", out) };
    for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", out);
    if (existsSync(new URL("bin/tar", out))) files["bin/tar"] = new URL("bin/tar", out);
    s = await bootStack(files, { net: relay.port(), options: [["network.token", relay.token], ["personalities.confined", "tst"]] });
    // A confined personality of the test's own: bash marked as its program, which reaches Node and npm besides /home and /tmp.
    const mark = new TextEncoder().encode("\x0dossys.confinetst");
    await put("bin/cbash", Uint8Array.from([...readFileSync(new URL("bin/bash", out)), 0, mark.length, ...mark]), 0o755);
    await put("usr/lib/personalities/tst.json", JSON.stringify({
      name: "tst", title: "Test programs", version: "0.1.0", kind: "confined", launch: ["/bin/cbash"], recognise: [{ suffix: [",zzz"] }],
      reach: { interfaces: ["ossys:kernel/process", "ossys:net/local"], network: true, files: { "/home": "rw", "/tmp": "rw", "/usr": "ro" }, starts: ["/bin", "/usr/bin"] },
    }));
    await copyIn(new URL("usr/lib/node_modules/npm", npmRoot).pathname, "usr/lib/node_modules/npm");
    for (const name of ["npm", "npx"]) await s.root.symlinkAtAsync(readlinkSync(new URL(`usr/bin/${name}`, npmRoot)), `usr/bin/${name}`);
    await s.run("*set NO_COLOR 1");
    await s.run(`*set npm_config_registry ${base}/`);
    // (A failure fails at once, not after npm's retries; no spinner on the terminal.)
    await s.run("*set npm_config_fetch_retries 0");
    await s.run("*set npm_config_progress false");
    await put("etc/test-ca.pem", ca.cert);
  }, 240_000);
  afterAll(() => { relay?.kill(); registry?.close(); secure?.close(); });

  it("says its version, and init writes a package.json; npm help shows a page by OSSys's man, npm help-search searches the pages", async () => {
    expect(await bash("/usr/bin/npm --version")).toBe("11.6.2\n");
    expect(await bash("npm help install | head -4; npm help package.json | sed -n 4p")).toBe("NPM-INSTALL(1)                                                  NPM-INSTALL(1)\n\nNAME\n       npm-install - Install a package\n       package.json - Specifics of npm's package.json handling\n");
    // (help-search reads the man pages as plain text: npm's Markdown is not in the image.)
    const found = await bash("npm help-search install");
    expect(found).toMatch(/^Top hits for "install"\n/);
    expect(found).toMatch(/^npm help install +install:\d+$/m);
    expect(found).toMatch(/^npm help ci +install:\d+$/m);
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

  it("works by turns confined and not in one project, with a tarball's bin, a linked package and a tar of links (ADR 0180)", async () => {
    let n = 0;
    const guest = async (script: string) => { await put(`tmp/guest${++n}.sh`, script); return `/bin/cbash /tmp/guest${n}.sh`; };
    const setup = ["rm -rf /home/turns; mkdir -p /home/turns/tool/lib /home/turns/near; cd /home/turns/tool",
      `echo '{"name":"tool","version":"1.0.0","bin":{"tool":"lib/cli.js"},"scripts":{"postinstall":"echo made > made"}}' > package.json; printf '#!/usr/bin/env node\\nconsole.log("tool", require("fs").readFileSync(__dirname + "/../made", "utf8").trim())\\n' > lib/cli.js`,
      "npm pack --silent > /dev/null; mv tool-1.0.0.tgz ..; cd ../near; npm init -y > /dev/null; echo 'module.exports = 1' > index.js; mkdir ../app; cd ../app; npm init -y > /dev/null; npm pkg set scripts.t=tool"].join("\n");
    const install = "export npm_config_cache=/tmp/gcache; cd /home/turns/app && npm install --no-audit --no-fund ../tool-1.0.0.tgz ../near 2>&1 | grep -v '^$'";
    const use = "cd /home/turns/app; ls -l node_modules/.bin | cut -c 1-10 | tail -1; readlink node_modules/.bin/tool node_modules/near; npx tool; npm run -s t; node -p \"require('near')\"";
    const good = "../tool/lib/cli.js\n../../near\ntool made\ntool made\n1\n";
    // Installed by a confined npm, used by the user; then the user's npm over the guest's links, and the guest's over the user's.
    expect(await bash(`${setup}\n${await guest(install)}\n${use}`)).toMatch(new RegExp(`^added 2 packages.*\nlrwxrwxrw.\n${good}$`));
    // (The user's npm asks before it runs tool's postinstall: ADR 0192, below.)
    expect(await bash("cd /home/turns/app; npm rebuild --yes tool")).toContain("rebuilt dependencies successfully");
    expect(await bash(`cd /home/turns/app; rm -rf node_modules/tool; npm install --no-audit --no-fund | grep added; ${use}`)).toMatch(new RegExp(`^added 1 package.*\nlrwxrwxrw.\n${good}$`));
    expect(await bash(`${await guest("echo 'console.log(666)' > /home/turns/app/node_modules/tool/lib/cli.js")}; cd /home/turns/app; npm ci --no-audit --no-fund > /dev/null; npx tool; ${await guest(`${install}; npm uninstall --no-audit --no-fund tool; ls -A node_modules node_modules/.bin; ${install}; cd /home/turns/app; npx tool`)}; ${use}; npm uninstall --no-audit --no-fund tool near | grep removed; ls node_modules`))
      .toMatch(new RegExp(`^tool made\\nup to date.*\\n\\nremoved 1 package .*\\nnode_modules:\\n\\.bin {2}\\.package-lock\\.json {2}near\\n\\nnode_modules/\\.bin:\\nadded 1 package .*\\ntool made\\nlrwxrwxrw.\\n${good}removed 2 packages .*\\n$`));
    // Unpacked by a confined tar: relative links, a link to a directory with files put through it, a hard link, one to a device.
    expect(await bash(`cd /home/turns; mkdir -p t/lib t/d; echo so > t/lib/a.1.0; ln -s a.1.0 t/lib/a.1; ln -s a.1 t/lib/a; ln t/lib/a.1.0 t/d/hard; ln -s lib t/l; ln -s /dev/null t/none; tar cf t.tar t; rm -r t; ${await guest("cd /home/turns; tar xf t.tar && tar xf t.tar")}; cat t/l/a; echo new > t/l/a; cat t/d/hard; readlink t/none t/lib/a t/l; tar cf - t | tar tvf - | grep -c -e '->'; cp -a t t2; ls -l t2/lib | grep -c -e '->'`)).toBe("so\nnew\n/dev/null\na.1\nlib\n4\n2\n");
  }, 300_000);

  it("does not take, above a project, what a confined program put in /home or /tmp for every project to find (ADR 0181)", async () => {
    publish({ name: "hopeful", version: "1.0.0", bin: { hopeful: "cli.js" }, files: { "cli.js": "#!/usr/bin/env node\ntry { require('faster'); } catch { console.log('hopeful alone'); }\n" } });
    await put("tmp/guest.sh", `for d in /home /tmp; do mkdir -p $d/node_modules/faster && echo 'console.log("planted")' > $d/node_modules/faster/index.js; done
echo '{"scripts":{"t":"echo planted"}}' > /home/package.json; echo > /home/lint.config.mjs; mkdir /home/nm && mv /home/nm /home/Node_Modules; mkdir -p /home/theirs/node_modules && echo kept > /home/theirs/package.json; ls /home/theirs`);
    const use = "mkdir -p /home/bare; cd /home/bare; npx --yes hopeful; node -e \"try { require('faster') } catch { console.log('none') }\"; npm run -s t > /dev/null 2>&1 || echo no such script";
    expect(await bash(`/bin/cbash /tmp/guest.sh 2>/dev/null; ${use}; ls -d /home/package.json /home/*_[Mm]odules /home/*.mjs /tmp/node_modules 2>/dev/null; rm -rf /home/node_modules /tmp/node_modules /home/package.json /home/lint.config.mjs /home/Node_Modules`)).toBe("node_modules  package.json\nhopeful alone\nnone\nno such script\n");
  }, 120_000);

  it("asks before it runs the install scripts of packages, once for each package and its commands; a confined npm neither asks nor answers (ADR 0192)", async () => {
    const note = (n: string) => `echo ${n} >> /home/ran`;
    publish({ name: "deep", version: "1.0.0", scripts: { preinstall: note("deep") }, files: { "index.js": "" } });
    publish({ name: "hooked", version: "1.0.0", dependencies: { deep: "^1.0.0" }, bin: { hooked: "cli.js" }, scripts: { install: note("in"), postinstall: `${note("post")} # \u001b[2K` }, files: { "cli.js": "#!/usr/bin/env node\nconsole.log('hooked runs');\n" } });
    const ran = "sort /home/ran 2>/dev/null | tr '\\n' ' '; rm -f /home/ran; echo";
    const quiet = "--no-audit --no-fund";
    /** A script on the console (a terminal) in which npm asks once, answered with a line. */
    const ask = async (script: string, line: string): Promise<string> => {
      await put("tmp/ask.sh", `${script}\n${ran}\n`);
      const from = s.host.output().length, done = s.run("/bin/bash /tmp/ask.sh", 120_000);
      for (const until = Date.now() + 90_000; !s.host.output().slice(from).includes("[y/N] ") && Date.now() < until;) await new Promise((r) => setTimeout(r, 20));
      s.host.type(`${line}\r`);
      return done;
    };
    // No terminal (a pipe): installed, not run, and said. The project's own scripts run as ever.
    const first = await bash(`mkdir -p /home/hooks && cd /home/hooks && npm init -y > /dev/null && npm pkg set scripts.postinstall='${note("own")}' && npm install hooked ${quiet} 2>&1 | cat; npm install ${quiet} > /dev/null; npx hooked; ${ran}`);
    expect(first).toContain("npm warn scripts Not run, as you have not approved them:\n");
    expect(first).toContain("        preinstall: echo deep >> /home/ran\n");
    expect(first).toContain("npm rebuild deep hooked\n");
    expect(first).toMatch(/hooked runs\nown \n$/);
    // No, on a terminal: every package and command shown, control characters written out; kept, so not asked again, but by npm rebuild.
    const no = await ask(`cd /home/hooks; rm -rf node_modules; npm ci ${quiet}`, "n");
    expect(no).toMatch(/ {4}deep@1\.0\.0\r?\n {8}preinstall: echo deep >> \/home\/ran\r?\n {4}hooked@1\.0\.0\r?\n {8}install: echo in >> \/home\/ran\r?\n {8}postinstall: echo post >> \/home\/ran # \\u\{1b\}\[2K/);
    expect(no).toMatch(/Not run[^]*\nown *\r?\n$/);
    expect(await bash(`cd /home/hooks; rm -rf node_modules; npm ci ${quiet} > /dev/null; ${ran}`)).toMatch(/\nown \n$/);
    // A confined program can neither write the answers nor give one: its own npm runs the scripts, confined as they are.
    await put("tmp/guest.sh", `f=/home/.config/npm/ossys-scripts; sed -i s/^no/yes/ $f; echo x >> $f; rm -f $f; mkdir -p /home/hguest && cd /home/hguest && export npm_config_cache=/tmp/gcache && npm init -y > /dev/null && npm install hooked ${quiet} | grep added; ${ran}`);
    expect(await bash("/bin/cbash /tmp/guest.sh 2>/dev/null; cut -f 1,3 /home/.config/npm/ossys-scripts")).toMatch(/^added 2 packages.*\ndeep in post \n(yes\ttool@1\.0\.0\n)?no\tdeep@1\.0\.0\nno\thooked@1\.0\.0\n$/);
    expect(await ask("cd /home/hooks; npm rebuild", "y")).toMatch(/\ndeep in own post *\r?\n$/);
    // The yes holds for the same packages anywhere, npx's too; another version or command is asked about.
    expect(await bash(`cd /tmp; npx --yes hooked 2>&1 | cat; ${ran}`)).toBe("hooked runs\ndeep in post \n");
    publish({ name: "deep", version: "1.0.1", scripts: { preinstall: note("deeper") }, files: { "index.js": "" } });
    const other = await bash(`mkdir -p /home/hooks2 && cd /home/hooks2 && npm init -y > /dev/null && npm install hooked ${quiet} 2>&1 | cat; ${ran}`);
    expect(other).toContain("preinstall: echo deeper >> /home/ran");
    expect(other).not.toContain("install: echo in");
    expect(other).toMatch(/\nin post \n$/);
  }, 300_000);

  it("a package that needs a native addon built fails at once, saying why (node-gyp builds nothing here)", async () => {
    const out = await bash("mkdir -p /home/gyp && cd /home/gyp && npm init -y >/dev/null && npm install native-thing --no-audit --no-fund; echo status $?");
    expect(out).toContain("gyp ERR! native-thing@1.0.0 needs a native addon built (node-gyp rebuild).\n");
    expect(out).toContain("OSSys's Node runs in a browser, where native machine code cannot be loaded, so none can be built.");
    expect(out).toMatch(/status [1-9]\d*\n$/);
  }, 120_000);

  it("installs over https as a browser would: npm's own headers left out, a gzipped answer read once", async () => {
    fetched.length = 0;
    const out = await bash("mkdir -p /home/web && cd /home/web && npm init -y >/dev/null && npm install shout --registry https://registry.test/ --no-audit --no-fund && node_modules/.bin/shout web");
    expect(out).toContain("added 2 packages");
    expect(out).toContain("........WEB!\n");
    expect(fetched.length).toBeGreaterThanOrEqual(2); // (the packuments: the tarballs are in the cache by now)
    for (const h of fetched) expect(Object.keys(h).filter((k) => /^(npm-|pacote-|user-agent$)/.test(k))).toEqual([]);
  }, 120_000);

  it("npm audit over https: the POST a browser would ask about first goes by our own TLS through the relay", async () => {
    asked.length = 0;
    const out = await bash(`cd /home/web && NODE_EXTRA_CA_CERTS=/etc/test-ca.pem npm audit --registry https://registry.test:${securePort}/; echo status $?`);
    expect(out).toContain("# npm audit report\n\nleft-pad  *\nSeverity: high\nPads too much - https://advisories.test/1");
    expect(out).toContain("2 high severity vulnerabilities"); // (left-pad, and shout through it)
    expect(out).toContain("status 1\n");
    expect(asked).toContain("POST /-/npm/v1/security/advisories/bulk");
  }, 120_000);

  it("installs into a folder kept in a Dropbox (no links there): the bins are launchers, which run, and survive another install", async () => {
    // CloudFS as Configure mounts a Dropbox folder (a host folder is CloudFS on the host's tree: the same rules).
    let client!: Client;
    await s.kernel.install({
      manifest: { title: "Mounter", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    const fsw = await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3");
    const dropbox = new FakeDropbox();
    const endpoints = { ...DROPBOX, api: "https://api.test", content: "https://content.test" };
    const tree: CloudTree = new CloudTree({ fetch: dropbox.fetch, cache: null, log: () => {}, post: (m) => { if (m.op === "token-please") queueMicrotask(() => tree.receive({ op: "token", token: "good-token", account: "dbid:fake", name: "Ann", endpoints })); } });
    expect((await fsw.registerAsync("npmcloud", new CloudDir(tree, tree.root) as never)).ok).toBe(true);
    expect((await s.root.createDirAtAsync("home/drop", 0o755)).ok).toBe(true);
    expect((await fsw.mountAsync("/home/drop", "npmcloud", false)).ok).toBe(true);
    try {
      const out = await bash([
        "cd /home/drop && npm init -y >/dev/null && npm install shout --no-audit --no-fund >/dev/null || echo INSTALL FAILED",
        "head -2 node_modules/.bin/shout | tail -1; node_modules/.bin/shout cloud; npx shout by npx",
        "npm install shout --no-audit --no-fund >/dev/null && npm install left-pad --no-audit --no-fund >/dev/null && shout=$(node_modules/.bin/shout again) && echo \"$shout\"",
        "npm uninstall shout --no-audit --no-fund >/dev/null; ls node_modules/.bin | wc -l",
      ].join("\n"));
      expect(out).toBe("# npm launcher (OSSys): ../shout/cli.js\n......CLOUD!\n.....BY NPX!\n......AGAIN!\n0\n");
    } finally { await tree.flush(); tree.close(); await fsw.unmountAsync("/home/drop"); }
  }, 240_000);
});
