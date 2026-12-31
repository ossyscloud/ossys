// Node programs run in the sandbox: a hidden frame on an origin of its own (in development the
// sandbox's dev server, port 5175, by the host's other name: another site, as in production), whose calls a relay
// carries to the kernel worker by message. Started from bash on the system console.
//
// Rough cost per call (only when asked): OSSYS_SANDBOX_MEASURE=1 pnpm exec playwright test sandbox --workers 1
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { boot as bootDesktop, openTerminal, sh as termSh } from "@ossys/test-kit/e2e";
import { makeCert } from "../../packages/node/test/tls-certs.ts";

const consoleText = (page: Page) => page.locator("#console-text");
const PROMPT = "user@ossys:~$ ";

async function boot(page: Page): Promise<void> {
  await page.goto("/?shell");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(consoleText(page)).toHaveText(/\$ $/, { timeout: 20_000 });
  await page.locator("#console").click();
}

/** Types a command at bash's prompt and returns what it printed before the next prompt. */
async function sh(page: Page, line: string, timeout = 30_000): Promise<string> {
  const before = (await consoleText(page).textContent()) ?? "";
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
  await expect(async () => {
    const now = (await consoleText(page).textContent()) ?? "";
    expect(now.length).toBeGreaterThan(before.length + line.length);
    expect(now.endsWith(PROMPT)).toBe(true);
  }).toPass({ timeout });
  const now = (await consoleText(page).textContent()) ?? "";
  return now.slice(before.length + line.length + 1, -PROMPT.length);
}

test("a Node program runs in the sandbox, on another site, prints and exits with its status; Ctrl-C ends one; two run at once", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  // No frame until a Node program is started.
  await expect(page.locator("iframe[title='OSSys sandbox']")).toHaveCount(0);
  // Its global scope is the sandbox frame's worker's: another origin than the page's, cross-origin isolated.
  const out = await sh(page, `node -e 'console.log("hello from", globalThis.location?.origin)'; echo status $?`);
  const page_ = new URL(page.url());
  const origin = /hello from (\S+)/.exec(out)?.[1] ?? "";
  expect(out).toMatch(/status 0\n$/);
  const frame = page.locator("iframe[title='OSSys sandbox']");
  await expect(frame).toHaveCount(1);
  const src = new URL((await frame.getAttribute("src"))!);
  expect(src.hostname).not.toBe(page_.hostname);
  expect(src.port).toBe("5175");
  if (origin.startsWith("http")) expect(origin).toBe(src.origin);
  expect(await sh(page, "node -e 'process.exit(7)'; echo status $?")).toBe("status 7\n");
  // Nothing of the origin's stores or its service worker is left to a program, on the global or its prototypes: the
  // cache that worker answers from would otherwise let a package replace every later process's runtime.
  expect(await sh(page, `node -e 'const n = ["caches", "indexedDB", "navigator", "importScripts", "postMessage"], left = []; for (let o = Object.getPrototypeOf(globalThis); o; o = Object.getPrototypeOf(o)) left.push(...n.filter((k) => Object.getOwnPropertyDescriptor(o, k))); console.log("left:", left.join() || "none", typeof caches, typeof indexedDB, typeof navigator.storage, typeof navigator.serviceWorker)'`)).toBe("left: none undefined undefined undefined undefined\n");

  // A program that waits for ever, ended by Ctrl-C (SIGINT, its default action).
  // (bash gives up the rest of a line whose program a SIGINT ended: the prompt comes straight back.)
  await page.keyboard.type("node -e 'console.log(\"waiting\"); setInterval(() => {}, 1000)'");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/waiting\n$/, { timeout: 30_000 });
  await page.keyboard.press("Control+c");
  await expect(consoleText(page)).toHaveText(/waiting\n\^C\n*\S*\$ $/, { timeout: 10_000 });
  expect(await sh(page, "echo status $?")).toBe("status 130\n");

  // One that handles SIGINT itself: the signal crosses to the sandbox's call buffer.
  await page.keyboard.type("node -e 'process.on(\"SIGINT\", () => { console.log(\"caught\"); process.exit(3) }); console.log(\"ready\"); setInterval(() => {}, 1000)'");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/ready\n$/, { timeout: 30_000 });
  await page.keyboard.press("Control+c");
  await expect(consoleText(page)).toHaveText(/caught\n\S*\$ $/, { timeout: 10_000 });
  expect(await sh(page, "echo status $?")).toBe("status 3\n");

  // Two at once, each its own worker and relay.
  expect(await sh(page, "(node -e 'setTimeout(() => console.log(\"slow\"), 400)' &); node -e 'console.log(\"quick\")'; sleep 1")).toBe("quick\nslow\n");
});

test("worker_threads in the sandbox: a Worker of its own posts back, and wakes the main thread's Atomics.wait", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  // (Written by bash: a heredoc keeps the program's quotes as they are.)
  const program = [
    "const { Worker } = require(\"worker_threads\");",
    "const shared = new Int32Array(new SharedArrayBuffer(4));",
    "const w = new Worker(\"const t = require(`worker_threads`); t.parentPort.postMessage(`hello from thread ` + (t.threadId > 0)); setTimeout(() => { Atomics.store(new Int32Array(t.workerData), 0, 1); Atomics.notify(new Int32Array(t.workerData), 0); }, 300);\", { eval: true, workerData: shared.buffer });",
    "w.on(\"message\", (m) => { console.log(m); console.log(\"woken:\", Atomics.wait(shared, 0, 0, 20000), Atomics.load(shared, 0)); });",
    "w.on(\"exit\", (code) => console.log(\"worker exited\", code));",
  ];
  await page.keyboard.type(`cat > /tmp/threads.js <<'END'\n${program.join("\n")}\nEND\n`);
  await expect(consoleText(page)).toHaveText(/END\n\S*\$ $/, { timeout: 20_000 });
  expect(await sh(page, "node /tmp/threads.js; echo status $?", 60_000)).toBe("hello from thread true\nwoken: ok 1\nworker exited 0\nstatus 0\n");
});

test("wave 2 in the sandbox: crypto, zlib, a child process and fetch", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const program = [
    "const crypto = require(\"crypto\"), zlib = require(\"zlib\"), cp = require(\"child_process\");",
    "console.log(crypto.createHash(\"sha256\").update(\"abc\").digest(\"hex\").slice(0, 16));",
    "console.log(zlib.gunzipSync(zlib.gzipSync(Buffer.from(\"round trip\"))).toString());",
    "console.log(cp.execSync(\"echo from a child\").toString().trim());",
    "fetch(\"data:text/plain,fetched\").then((r) => r.text()).then(console.log);",
  ];
  await page.keyboard.type(`cat > /tmp/wave2.js <<'END'\n${program.join("\n")}\nEND\n`);
  await expect(consoleText(page)).toHaveText(/END\n\S*\$ $/, { timeout: 20_000 });
  expect(await sh(page, "node /tmp/wave2.js; echo status $?", 60_000)).toBe("ba7816bf8f01cfea\nround trip\nfrom a child\nfetched\nstatus 0\n");
});

test("node --test in the sandbox: each file a process of its own, a test found by its stack after an await", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const program = [
    "const { test, describe, it } = require(\"node:test\"), assert = require(\"node:assert\");",
    "test(\"outer\", async () => {",
    "  await new Promise((r) => setTimeout(r, 5));",
    "  await test(\"inner\", () => {});",
    "});",
    "describe(\"group\", () => { it(\"wrong\", () => { assert.equal(1, 2); }); });",
  ];
  await page.keyboard.type(`mkdir /tmp/nt; cat > /tmp/nt/a.test.js <<'END'\n${program.join("\n")}\nEND\n`);
  await expect(consoleText(page)).toHaveText(/END\n\S*\$ $/, { timeout: 20_000 });
  const said = await sh(page, "echo 'require(\"node:test\")(\"second file\", () => {})' > /tmp/nt/b.test.js; NO_COLOR=1 node --test /tmp/nt; echo status $?", 60_000);
  expect(said.replace(/ \([\d.]+ms\)/g, "")).toMatch(/^▶ outer\n {2}✔ inner\n✔ outer\n▶ group\n {2}✖ wrong\n✖ group\n✔ second file\nℹ tests 4\n[^]*AssertionError[^\n]*: 1 == 2\n[^\n]*a\.test\.js:6:\d+[^]*status 1\n$/);
});

test("loopback TCP in the sandbox: an http server on localhost, fetched by the same program", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const program = "const s = require(\"http\").createServer((q, r) => r.end(\"served \" + q.url)).listen(0, \"localhost\", async () => { console.log(await (await fetch(\"http://localhost:\" + s.address().port + \"/x\")).text()); s.close(); });";
  await page.keyboard.type(`cat > /tmp/loop.js <<'END'\n${program}\nEND\n`);
  await expect(consoleText(page)).toHaveText(/END\n\S*\$ $/, { timeout: 20_000 });
  expect(await sh(page, "node /tmp/loop.js; echo status $?", 60_000)).toBe("served /x\nstatus 0\n");
});

test("https on loopback in the sandbox: https.createServer read back by https.get, with a module.registerHooks resolve hook", async ({ page }) => {
  test.setTimeout(120_000);
  const ca = makeCert({ cn: "Sandbox CA", ca: true, keyType: "ec", keyUsage: 0x0600 });
  const leaf = makeCert({ cn: "localhost", issuer: ca, dns: ["localhost"], keyType: "ec" });
  const program = [
    "const fs = require('fs'), https = require('https');",
    "fs.writeFileSync('/tmp/greet.js', 'module.exports = `hooked`;');",
    "require('module').registerHooks({ resolve: (s, c, next) => (s === 'greeting' ? { url: 'file:///tmp/greet.js', shortCircuit: true } : next(s, c)) });",
    "const word = require('greeting'), f = (n) => fs.readFileSync('/tmp/' + n);",
    "const srv = https.createServer({ cert: f('srv.pem'), key: f('srv.key') }, (q, r) => r.end(word + ' ' + q.url + ' ' + q.socket.getProtocol()));",
    "srv.listen(0, 'localhost', () => https.get({ host: 'localhost', port: srv.address().port, path: '/s', ca: f('ca.pem') }, (res) => { let b = ''; res.on('data', (d) => b += d); res.on('end', () => { console.log(b, res.socket.authorized); srv.close(); }); }));",
  ].join("\n");
  // (The files come by fetch from a stand-in site: typing them is slow in Firefox.)
  const files: Record<string, string> = { "ca.pem": ca.cert, "srv.pem": leaf.cert, "srv.key": leaf.keyPem, "tls.js": program };
  await page.context().route("https://files.test/**", (route) => route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, body: files[new URL(route.request().url()).pathname.slice(1)] ?? "" }));
  await boot(page);
  const fetchAll = `node -e 'Promise.all(${JSON.stringify(Object.keys(files))}.map(async (n) => require("fs").writeFileSync("/tmp/" + n, await (await fetch("https://files.test/" + n)).text())))'`;
  expect(await sh(page, `${fetchAll} && node /tmp/tls.js; echo status $?`, 90_000)).toBe("hooked /s TLSv1.3 true\nstatus 0\n");
});

test("a Node program in the sandbox opens a window on the desktop and waits for it with its event loop (ossys/wimp)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
  test.setTimeout(120_000);
  await boot(page);
  const program = [
    "const wimp = require(\"ossys/wimp\");",
    "const w = wimp.createText(\"Hello from the sandbox\");",
    "w.setText(\"made by a Node program\");",
    "let ticks = 0; const t = setInterval(() => ticks++, 50);",
    "(async () => { for (;;) { const e = await wimp.poll(3000); if (e.kind === \"none\") break; } clearInterval(t); console.log(\"ticked while waiting:\", ticks > 10); w.drop(); })();",
  ];
  await page.keyboard.type(`cat > /tmp/win.js <<'END'\n${program.join("\n")}\nEND\n`);
  await expect(consoleText(page)).toHaveText(/END\n\S*\$ $/, { timeout: 20_000 });
  await page.keyboard.type("node /tmp/win.js; echo status $?");
  await page.keyboard.press("Enter");
  const win = page.locator(".window").filter({ has: page.locator(".title", { hasText: "Hello from the sandbox" }) });
  await expect(win).toHaveCount(1, { timeout: 30_000 });
  await expect(consoleText(page)).toHaveText(/ticked while waiting: true\nstatus 0\n\S*\$ $/, { timeout: 30_000 });
  await expect(win).toHaveCount(0);
});

test("a Node program draws in a pixel surface (wimp.Surface), its rows carried out of the sandbox, and hears a press", async ({ page }) => {
  test.setTimeout(120_000);
  await bootDesktop(page);
  const term = await openTerminal(page);
  const program = [
    "const wimp = require('ossys/wimp');",
    "const w = wimp.createCanvas('Node pixels', 64, 48); w.setInput(true, false);",
    "const s = new wimp.Surface(w, 64, 48);",
    "s.fill([255, 0, 0]); s.fill([0, 255, 0], 32, 0, 32, 48); s.present(); console.log('taken', s.wait(5000), s.attached);",
    "(async () => {",
    "  for (;;) { const l = await wimp.pollInput(20000); const d = l.find((e) => e.kind === 'pointer-down'); if (!l.length || d) { console.log('pressed', d && d.button, d && d.x > 32); break; } }",
    "  s.fill([0, 0, 255], 0, 0, 32, 48); s.present([0, 0, 32, 48]); console.log('again', s.wait(5000));",
    "  for (;;) { const l = await wimp.pollInput(20000); if (!l.length || l.some((e) => e.kind === 'window-closed')) break; }",
    "  s.free(); w.drop();",
    "})();",
  ].join("\n");
  await termSh(page, term, `echo ${Buffer.from(program).toString("base64")} | base64 -d > /tmp/px.js; node /tmp/px.js > /tmp/px.log 2>&1 &`);
  const win = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(".title", { hasText: "Node pixels" }) });
  const canvas = win.locator("canvas");
  const pixel = (x: number, y: number) => canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });
  await expect(win).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => pixel(10, 10), { timeout: 20_000 }).toBe("255,0,0");
  expect(await pixel(50, 10)).toBe("0,255,0");
  const box = (await canvas.boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.75, box.y + box.height / 2);
  await expect.poll(() => pixel(10, 10), { timeout: 20_000 }).toBe("0,0,255");
  expect(await pixel(50, 10)).toBe("0,255,0");
  await win.locator(".close").click();
  await expect(win).toHaveCount(0, { timeout: 20_000 });
  await term.locator(".titlebar .title").click();
  // (bash may say first that the job is done.)
  expect(await termSh(page, term, "sleep 1; cat /tmp/px.log")).toMatch(/(^|\n)taken true true\npressed 1 true\nagain true\n?$/);
});

/**
 * A registry of the test's own at https://registry.test/, answered by Playwright in the browser: as the real one, CORS
 * allows any origin and a preflight is refused (404), so npm's install works only if no request needs one.
 */
async function standInRegistry(page: Page): Promise<{ method: string; url: string; headers: Record<string, string> }[]> {
  const origin = "https://registry.test";
  const work = mkdtempSync(join(tmpdir(), "ossys-registry-"));
  const docs = new Map<string, string>(), tarballs = new Map<string, Buffer>();
  const publish = (name: string, version: string, extra: Record<string, unknown>, files: Record<string, string>) => {
    const dir = join(work, `${name}-${version}`);
    mkdirSync(join(dir, "package"), { recursive: true });
    const meta = { name, version, ...extra };
    writeFileSync(join(dir, "package/package.json"), JSON.stringify(meta));
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, "package", f), text, { mode: text.startsWith("#!") ? 0o755 : 0o644 });
    execFileSync("tar", ["-czf", "p.tgz", "package"], { cwd: dir });
    const tgz = readFileSync(join(dir, "p.tgz"));
    const path = `/${name}/-/${name}-${version}.tgz`;
    tarballs.set(path, tgz);
    docs.set(`/${name}`, JSON.stringify({ name, "dist-tags": { latest: version }, versions: { [version]: { ...meta, dist: { tarball: origin + path, integrity: `sha512-${createHash("sha512").update(tgz).digest("base64")}` } } } }));
  };
  publish("left-pad", "1.3.0", {}, { "index.js": "module.exports = (s, n, c = ' ') => String(s).padStart(n, c);\n" });
  publish("shout", "2.0.0", { dependencies: { "left-pad": "^1.0.0" }, bin: { shout: "cli.js" } }, {
    "index.js": "const pad = require('left-pad');\nmodule.exports = (s) => pad(String(s).toUpperCase() + '!', 12, '.');\n",
    "cli.js": "#!/usr/bin/env node\nconsole.log(require('./index.js')(process.argv.slice(2).join(' ')));\n",
  });
  publish("hooked", "1.0.0", { scripts: { postinstall: "echo ran >> /home/w/ran" } }, { "index.js": "" });
  const seen: { method: string; url: string; headers: Record<string, string> }[] = [];
  await page.context().route(`${origin}/**`, (route) => {
    const req = route.request();
    const path = decodeURIComponent(new URL(req.url()).pathname);
    seen.push({ method: req.method(), url: path, headers: req.headers() });
    const cors = { "access-control-allow-origin": "*" };
    if (req.method() !== "GET") return route.fulfill({ status: 404, headers: cors, body: "" });
    const tgz = tarballs.get(path);
    if (tgz) return route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/octet-stream" }, body: tgz });
    const doc = docs.get(path);
    return doc ? route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" }, body: doc }) : route.fulfill({ status: 404, headers: cors, body: "{}" });
  });
  return seen;
}

test("npm in the sandbox: install from a registry over https (no preflight), the bin run, npm run and npx", async ({ page }) => {
  test.setTimeout(240_000);
  const seen = await standInRegistry(page);
  await boot(page);
  const started = Date.now();
  const out = await sh(page, "(mkdir -p /home/w && cd /home/w && npm init -y >/dev/null && npm install shout --registry https://registry.test/ --no-audit --no-fund --no-progress && node_modules/.bin/shout browser && npm pkg set scripts.hi='shout scripted' && npm run -s hi && npx shout by npx); echo status $?", 200_000);
  console.log(`npm install of 2 packages in the sandbox: ${((Date.now() - started) / 1000).toFixed(1)} s with init, run and npx (uncertain)`);
  expect(out).toContain("added 2 packages");
  expect(out).toContain("....BROWSER!\n");
  expect(out).toContain("...SCRIPTED!\n");
  expect(out).toContain("..BY NPX!\n");
  expect(out).toMatch(/status 0\n$/);
  expect(seen.filter((r) => r.method !== "GET")).toEqual([]);
  expect(seen.map((r) => r.url)).toEqual(expect.arrayContaining(["/shout", "/left-pad", "/shout/-/shout-2.0.0.tgz", "/left-pad/-/left-pad-1.3.0.tgz"]));
  for (const r of seen) expect(Object.keys(r.headers).filter((k) => /^(npm-|pacote-)/.test(k))).toEqual([]);
  // A package's install scripts are asked about first, at the console, and not again for the same package (ADR 0192).
  const asked = consoleText(page);
  await page.keyboard.type("cd /home/w && npm install hooked --registry https://registry.test/ --no-audit --no-fund --no-progress");
  await page.keyboard.press("Enter");
  await expect(asked).toHaveText(/hooked@1\.0\.0\s+postinstall: echo ran >> \/home\/w\/ran\s[^]*Run them\? \[y\/N\] $/, { timeout: 60_000 });
  await page.keyboard.type("y");
  await page.keyboard.press("Enter");
  await expect(asked).toHaveText(/added 1 package[^]*\$ $/, { timeout: 60_000 });
  await page.keyboard.type("rm -rf node_modules && npm ci --registry https://registry.test/ --no-audit --no-fund --no-progress && cat ran && echo again");
  await page.keyboard.press("Enter");
  await expect(asked).toHaveText(/added 3 packages[^]*ran\s+ran\s+again\s[^]*\$ $/, { timeout: 60_000 });
});

test("[internet] npm in the sandbox installs a real package from the npm registry and runs it", async ({ page }) => {
  test.setTimeout(300_000);
  await boot(page);
  const started = Date.now();
  const out = await sh(page, "(mkdir -p /home/r && cd /home/r && npm init -y >/dev/null && npm install prettier --no-audit --no-fund --no-progress && printf 'const  a = {b:1}\\n' > x.js && npx prettier x.js); echo status $?", 280_000);
  console.log(`npm install prettier (1 package) and a run in the sandbox: ${((Date.now() - started) / 1000).toFixed(1)} s (uncertain)`);
  expect(out).toContain("added 1 package");
  expect(out).toContain("const a = { b: 1 };\n");
  expect(out).toMatch(/status 0\n$/);
});

test("rough cost of a call from the sandbox (OSSYS_SANDBOX_MEASURE=1)", async ({ page }, info) => {
  test.skip(!process.env.OSSYS_SANDBOX_MEASURE, "measures only when asked");
  test.setTimeout(300_000);
  await boot(page);
  const n = Number(process.env.N ?? 2000);
  const script = `const fs=require("fs");fs.writeFileSync("/tmp/b",Buffer.alloc(65536));const t=(f,k)=>{const a=[];for(let r=0;r<5;r++){const s=performance.now();for(let i=0;i<k;i++)f();a.push((performance.now()-s)*1000/k)}a.sort((x,y)=>x-y);return a[2].toFixed(1)};const fd=fs.openSync("/tmp/b","r");const b=Buffer.alloc(65536);console.log("stat",t(()=>fs.statSync("/tmp/b"),${n}),"read64",t(()=>fs.readSync(fd,b,0,64,0),${n}),"read64k",t(()=>fs.readSync(fd,b,0,65536,0),${n / 5}))`;
  const out = await sh(page, `node -e '${script}'`, 240_000);
  console.log(`[${info.project.name}] node, in the sandbox, us/call: ${out.trim()}`);
  expect(out).toMatch(/^stat [\d.]+ read64 [\d.]+ read64k [\d.]+\n$/);
  // The same from an ordinary process, on the page's origin (Python: os.stat and os.pread are one call each).
  const py = `import os,time;fd=os.open("/tmp/b",os.O_RDONLY);t=lambda f,k:"%.1f"%sorted([(lambda s:([f() for i in range(k)],(time.perf_counter()-s)*1e6/k)[1])(time.perf_counter()) for r in range(5)])[2];print("stat",t(lambda:os.stat("/tmp/b"),${n}),"read64",t(lambda:os.pread(fd,64,0),${n}),"read64k",t(lambda:os.pread(fd,65536,0),${n / 5}))`;
  const base = await sh(page, `python3 -c '${py}'`, 240_000);
  console.log(`[${info.project.name}] python, an ordinary process, us/call: ${base.trim()}`);
});
