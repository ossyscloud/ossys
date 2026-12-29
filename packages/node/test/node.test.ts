// The Node personality on the whole stack in Node: /usr/bin/node is the stub the image has, the kernel
// starts it on the Node personality, and the program runs in an ordinary process worker. Programs run from the
// Supervisor's prompt (a terminal) or from bash (pipes).
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "../../abi/src/index.ts";
import { bootStack, type Stack } from "../../personalities/test/stack.ts";
import { nodeTestParts } from "../../image/src/node-test.ts";
import { NODE_STUB } from "../src/stub.ts";
import { hasModuleSyntax } from "../src/loader/lexer.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const ready = existsSync(new URL("bin/bash", out)) && existsSync(new URL("bin/coreutils", out));
const ts = new URL("../../../.cache/node/typescript/package/", import.meta.url);
const haveTs = existsSync(new URL("lib/_tsc.js", ts));
const dir = mkdtempSync(join(tmpdir(), "ossys-node-"));
writeFileSync(join(dir, "node.wasm"), NODE_STUB);

let s: Stack;
async function put(path: string, text: string, mode = 0o644): Promise<void> {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) await s.root.createDirAtAsync(parts.slice(0, i).join("/"), 0o755);
  const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, mode);
  if (!f.ok) throw new Error(`open ${path}: ${f.error}`);
  await f.value.writeAsync(new TextEncoder().encode(text));
  await f.value.dropAsync();
}
/** Runs a script with bash and returns what it printed. */
async function bash(script: string, timeout = 30_000): Promise<string> {
  await put("tmp/script.sh", `cd /home\n${script}\n`);
  return s.run("/bin/bash /tmp/script.sh", timeout);
}

describe.skipIf(!ready)("the Node personality", () => {
  beforeAll(async () => {
    const files: Record<string, URL> = { "usr/bin/node": pathToFileURL(join(dir, "node.wasm")), "bin/bash": new URL("bin/bash", out), "usr/bin/env": new URL("bin/coreutils", out),
      "usr/lib/personalities/node.json": new URL("../../image/root/usr/lib/personalities/node.json", import.meta.url) };
    for (const name of ["cat", "echo", "sleep", "touch"]) files[`bin/${name}`] = new URL("bin/coreutils", out);
    s = await bootStack(files);
    await s.run("*set NO_COLOR 1");
  }, 60_000);
  afterAll(() => { /* the stack's workers end with the test process */ });

  it("runs a script: arguments, console.log as Node formats, exit codes", async () => {
    await put("home/a.js", [
      'console.log("hi", process.argv.slice(2), { a: 1, b: "two", c: [1, 2, 3] }, new Map([["k", 1]]));',
      'console.log("%s is %d", "x", 42, process.platform, process.arch, process.version.startsWith("v24"));',
      "process.exitCode = 3;",
    ].join("\n"));
    expect(await s.run("/usr/bin/node /home/a.js one two")).toBe("hi [ 'one', 'two' ] { a: 1, b: 'two', c: [ 1, 2, 3 ] } Map(1) { 'k' => 1 }\nx is 42 linux wasm32 true\nReturn code 3\n");
    expect(await s.run("/usr/bin/node -e \"process.exit(7)\"")).toBe("Return code 7\n");
    expect(await s.run("/usr/bin/node -p \"[1+1, typeof require, __filename]\"")).toBe("[ 2, 'function', '[eval]' ]\n");
    expect(await s.run("/usr/bin/node --version")).toMatch(/^v24\.\d+\.\d+\n$/);
    // An error nothing catches: the line it was thrown at, the stack, Node's version, and 1.
    await put("home/throws.js", 'const x = 1;\nthrow new TypeError("boom");\n');
    const thrown = await s.run("/usr/bin/node /home/throws.js");
    expect(thrown).toMatch(/^\/home\/throws\.js:2\nthrow new TypeError\("boom"\);\n\^\n\nTypeError: boom\n {4}at .*\/home\/throws\.js:2:7\)\n\nNode/);
    expect(thrown).toMatch(/\nNode\.js v24\.\d+\.\d+\nReturn code 1\n$/);
    expect(await s.run("/usr/bin/node -e \"Promise.reject(new Error('later'))\"")).toMatch(/Error: later\n[\s\S]*Return code 1\n$/);
  }, 60_000);

  it("loads CommonJS and ES modules from node_modules, both ways round", async () => {
    await put("home/p/node_modules/cjs-lib/package.json", JSON.stringify({ name: "cjs-lib", main: "lib/index.js" }));
    await put("home/p/node_modules/cjs-lib/lib/index.js", "exports.add = (a, b) => a + b;\nexports.name = require('../package.json').name;\n");
    await put("home/p/node_modules/esm-lib/package.json", JSON.stringify({ name: "esm-lib", type: "module", exports: { ".": { import: "./main.js", require: "./main.js" }, "./extra": "./extra.js" }, imports: { "#util": "./util.js" } }));
    await put("home/p/node_modules/esm-lib/main.js", 'import { twice } from "#util";\nexport const greet = (n) => `hello ${n}`;\nexport default twice;\nexport { twice };\n');
    await put("home/p/node_modules/esm-lib/util.js", "export function twice(x) { return x * 2; }\n");
    await put("home/p/node_modules/esm-lib/extra.js", "export const extra = import.meta.url;\n");
    await put("home/p/data.json", '{ "n": 5 }');
    await put("home/p/main.cjs", [
      "const { add, name } = require('cjs-lib');",
      "const esm = require('esm-lib');",
      "const path = require('node:path');",
      "console.log(add(2, 3), name, esm.greet('cjs'), esm.default(4), path.basename(__filename), require.resolve('cjs-lib'));",
    ].join("\n"));
    await put("home/p/main.mjs", [
      'import { add } from "cjs-lib";',
      'import cjs from "cjs-lib";',
      'import twice, { greet } from "esm-lib";',
      'import { extra } from "esm-lib/extra";',
      'import { join } from "node:path";',
      'import data from "./data.json" with { type: "json" };',
      "const fs = await import('node:fs');",
      'const { greet: g2 } = await import("esm-lib");',
      "console.log(add(1, 2), cjs.name, twice(5), greet('esm'), g2 === greet, extra, join('a', 'b'), data.n, typeof fs.readFileSync, import.meta.dirname);",
    ].join("\n"));
    expect(await s.run("/usr/bin/node /home/p/main.cjs")).toBe("5 cjs-lib hello cjs 8 main.cjs /home/p/node_modules/cjs-lib/lib/index.js\n");
    expect(await s.run("/usr/bin/node /home/p/main.mjs")).toBe("3 cjs-lib 10 hello esm true file:///home/p/node_modules/esm-lib/extra.js a/b 5 function /home/p\n");
    // A cycle of imports, and a module of a package with no "type" told by what it is written as.
    await put("home/c/a.mjs", 'import { b } from "./b.mjs";\nexport function a() { return "a"; }\nconsole.log(b());\n');
    await put("home/c/b.mjs", 'import { a } from "./a.mjs";\nexport function b() { return `b sees ${a()}`; }\n');
    await put("home/c/plain.js", 'import { sep } from "node:path";\nconsole.log("detected", sep);\n');
    expect(await s.run("/usr/bin/node /home/c/a.mjs")).toBe("b sees a\n");
    expect(await s.run("/usr/bin/node /home/c/plain.js")).toBe("detected /\n");
    // import() from CommonJS, also inside `new Function` (as prettier's bin has it), goes against the calling file; node:module's
    // static members import by name; vm runs code here, a context's properties in scope.
    await put("home/d/lib/m.mjs", 'import { createRequire } from "node:module";\nexport const r = typeof createRequire(import.meta.url);\n');
    await put("home/d/main.cjs", [
      "const vm = require('vm');",
      "import('./lib/m.mjs').then((a) => new Function('m', 'return import(m)')('./lib/m.mjs').then((b) => {",
      "  console.log(a.r, a === b, vm.runInThisContext('1 + 2'), vm.runInNewContext('x * y', { x: 6, y: 7 }), new vm.Script('typeof require').runInThisContext());",
      "}));",
    ].join("\n"));
    expect(await s.run("/usr/bin/node /home/d/main.cjs")).toBe("function true 3 42 undefined\n");
    // What is not here says so.
    expect(await s.run("/usr/bin/node -e \"require('trace_events').createTracing\"")).toMatch(/ERR_OSSYS_NOT_SUPPORTED[\s\S]*'trace_events' is not available in OSSys's Node and is not planned/);
    // inspector: there, with no debugger to connect; a Session answers a few methods and refuses the profilers as V8 does.
    // A native addon is refused naming the file and what it is.
    await put("home/d/addon.node", "\x7fELF\x02\x01\x01\0\0\0\0\0\0\0\0\0\x03\0\x3e\0");
    await put("home/d/insp.mjs", [
      'import inspector, { Session } from "node:inspector";',
      'import { Session as P } from "node:inspector/promises";',
      "import { createRequire } from 'node:module';",
      "const s = new Session(); s.connect();",
      "s.post('Runtime.evaluate', { expression: '6 * 7' }, (e, r) => console.log(inspector.url(), e, r.result.value));",
      "s.post('Profiler.enable', (e) => console.log(e.code, e.message));",
      "try { inspector.open(); } catch (e) { console.log(e.code); }",
      "const p = new P(); p.connect(); console.log((await p.post('Schema.getDomains')).domains.length);",
      "await p.post('HeapProfiler.takeHeapSnapshot').catch((e) => console.log(e.code));",
      "for (const f of [() => createRequire(import.meta.url)('./addon.node'), () => process.dlopen({ exports: {} }, 'addon.node')]) try { f(); } catch (e) { console.log(e.code, e.message); }",
    ].join("\n"));
    expect(await bash("cd /home/d && /usr/bin/node insp.mjs")).toBe([
      "undefined null 42",
      "ERR_INSPECTOR_COMMAND Inspector error -32601: 'Profiler.enable' wasn't found (OSSys's Node has no profiler)",
      "ERR_INSPECTOR_NOT_AVAILABLE", "4", "ERR_INSPECTOR_COMMAND",
      ...Array(2).fill("ERR_DLOPEN_FAILED Cannot load /home/d/addon.node: a native addon: machine code for x86-64 Linux (an ELF shared object), and OSSys's Node runs in a browser, where native machine code cannot be loaded: use the package's WebAssembly or pure JavaScript build if it has one"),
      "",
    ].join("\n"));
  }, 60_000);

  it("loads a module that declares its own Symbol and globalThis, and has process.getBuiltinModule and node:sea", async () => {
    await put("home/y/own.mjs", 'import def, { sep } from "node:path";\nimport { n } from "./c.cjs";\nimport { back } from "./back.mjs";\nfunction Symbol() { return "mine"; }\nconst globalThis = null, JSON = null;\nexport const more = () => import("./c.cjs");\nexport { Symbol };\nexport const seen = () => [Symbol(), globalThis, JSON, sep, def.sep, n, back(), import.meta.filename];\n');
    await put("home/y/back.mjs", 'import { Symbol as S } from "./own.mjs";\nexport const back = () => `back ${S()}`;\n');
    await put("home/y/c.cjs", "exports.n = 7;\n");
    await put("home/y/main.mjs", [
      'import { seen, more, Symbol as S } from "./own.mjs";',
      'import sea, { isSea } from "node:sea";',
      "console.log(JSON.stringify(seen()), (await more()).n, S(), typeof Symbol.iterator);",
      "const code = (f) => { try { return f(); } catch (e) { return `${e.code} ${e.message}`; } }, g = process.getBuiltinModule;",
      "console.log(isSea(), code(() => sea.getAsset('a')), code(() => sea.getAssetKeys()));",
      "console.log(g('fs') === (await import('node:fs')).default, g('node:sea') === sea, g('sea'), g('node:nope'), g('nope'), g('sqlite'), code(() => g(1)));",
    ].join("\n"));
    const none = "ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION Operation cannot be invoked when not in a single-executable application";
    expect(await s.run("/usr/bin/node /home/y/main.mjs")).toBe([
      '["mine",null,null,"/","/",7,"back mine","/home/y/own.mjs"] 7 mine symbol', `false ${none} ${none}`,
      'true true undefined undefined undefined undefined ERR_INVALID_ARG_TYPE The "id" argument must be of type string. Received type number (1)', "",
    ].join("\n"));
  }, 60_000);

  // (Node 24.11.1 prints the same.)
  it("stream.finished and pipeline take web streams; performance.markResourceTiming keeps its entry", async () => {
    await put("home/web.mjs", `
import { finished, pipeline, Writable } from "node:stream"; import * as sp from "node:stream/promises"; import { setTimeout as after } from "node:timers/promises";
let c; const mk = (type) => new ReadableStream({ start(x) { c = x; }, type }), feed = (n, type) => new ReadableStream({ pull(c) { if (n-- > 0) c.enqueue(new Uint8Array([n])); else { c.close(); c.byobRequest?.respond(0); } }, type });
const all = async (s) => { for await (const x of s); };
const out = []; const w = async (name, s, does, o = {}) => { finished(s, o, (e) => out.push(name + (e ? ":" + e.message : ""))); await does(s); await after(3); console.log(out.splice(0).sort().join(" ") || name + " waits"); };
await w("closed", mk(), () => c.close());
await w("error", mk("bytes"), () => c.error(new Error("bad")));
await w("queued", mk(), async (s) => { c.enqueue(1); c.close(); await after(3); out.push(out.length ? "early" : "not-yet"); await all(s); });
await w("reader", feed(3, "bytes"), async (s) => { let r = s.getReader(); await r.read(); r.releaseLock(); await after(3); if (out.length) out.push("early"); r = s.getReader(); while (!(await r.read()).done); });
await w("cancel", feed(3), (s) => s.cancel());
await w("break", feed(9), async (s) => { for await (const x of s) break; });
await w("tee", feed(3, "bytes"), async (s) => { const [a, b] = s.tee(); await all(a); await all(b); });
const t = new TransformStream(); finished(t.writable, () => out.push("writable")); await w("piped", feed(3), (s) => all(s.pipeThrough(t)));
const held = new WritableStream(), wr = held.getWriter(); await w("writer", held, async () => { await wr.write(1); wr.close(); wr.releaseLock(); });
await w("abort", new WritableStream(), (s) => s.abort(new Error("ab")));
const ac = new AbortController(); await w("signal", mk(), () => ac.abort(), { signal: ac.signal });
await w("open", mk(), () => {});
const s = feed(2), p = sp.finished(s); await all(s); console.log("promise", await p);
const sink = (l) => new WritableStream({ write(x) { l.push(...x); }, close() { l.push("closed"); }, abort(e) { l.push("aborted", e.message); } });
let l = []; await sp.pipeline(feed(3), sink(l)); console.log(...l);
l = []; const last = sink(l); console.log(await new Promise((ok) => { const got = pipeline(feed(3), new TransformStream({ transform(x, c) { c.enqueue(x.map((v) => v * 2)); } }), last, (e) => ok([got === last, !e])); }), ...l);
l = []; const from = mk(), done = sp.pipeline(from, sink(l)); c.error(new Error("source")); console.log(await done.catch((e) => e.message), ...l);
try { finished({}, () => {}); } catch (e) { console.log(e.code); }
performance.markResourceTiming({ startTime: 1, endTime: 5, encodedBodySize: 7 }, "http://a/b", "fetch", globalThis, "", { encodedBodySize: 7, decodedBodySize: 9 }, 200);
const [e] = performance.getEntriesByName("http://a/b"); console.log(e.entryType, e.duration, e.transferSize, e.responseStatus, performance.getEntriesByType("resource").length);
performance.clearResourceTimings(); console.log(performance.getEntriesByType("resource").length);
`);
    expect(await s.run("/usr/bin/node /home/web.mjs")).toBe([
      "closed", "error:bad", "not-yet queued", "reader", "cancel", "break", "tee", "piped writable", "writer", "abort:ab", "signal:The operation was aborted", "open waits",
      "promise undefined", "2 1 0 closed", "[ true, true ] 4 2 0 closed", "source aborted source", "ERR_INVALID_ARG_TYPE", "resource 4 307 200 1", "0", "",
    ].join("\n"));
  }, 60_000);

  it("says what to use for packages that cannot run here: esbuild's native programs, sharp", async () => {
    await put("home/x/node_modules/esbuild/package.json", JSON.stringify({ name: "esbuild", version: "0.28.2" }));
    await put("home/x/node_modules/esbuild/install.js", "throw new Error(`Unsupported platform: ${process.platform} ${process.arch} LE`);\n");
    await put("home/x/node_modules/sharp/package.json", JSON.stringify({ name: "sharp", main: "lib/index.js", exports: { ".": { import: "./lib/index.mjs", default: "./lib/index.js" } } }));
    await put("home/x/node_modules/sharp/lib/index.js", "module.exports = () => { for (;;); };\n");
    await put("home/x/node_modules/sharp/lib/index.mjs", "export default () => { for (;;); };\n");
    await put("home/x/img.mjs", "import { createRequire } from 'node:module';\nlet s; try { s = createRequire(import.meta.url)('sharp'); } catch (e) { console.log(e.code, e.message.includes('jimp')); }\nawait import('sharp').catch((e) => console.log(e.code));\n");
    expect(await s.run("/usr/bin/node /home/x/img.mjs")).toBe("ERR_OSSYS_NOT_SUPPORTED true\nERR_OSSYS_NOT_SUPPORTED\n");
    expect(await s.run("/usr/bin/node /home/x/node_modules/esbuild/install.js")).toContain('install.js:1:76)\n\nesbuild\'s native programs do not run in OSSys; its WebAssembly build, esbuild-wasm, does the same work. Add\n  "overrides": { "esbuild": "npm:esbuild-wasm@0.28.2" }\n');
  }, 30_000);

  it("runs module.registerHooks' resolve and load hooks for import, require and the main file (as tsx uses them)", async () => {
    await put("home/h/hooks.mjs", [
      'import { registerHooks } from "node:module";',
      "const h = registerHooks({",
      '  resolve(spec, ctx, next) { return spec === "virtual:answer" ? { url: "file:///home/h/answer.js?v=1", format: "commonjs", shortCircuit: true } : next(spec, ctx); },',
      '  load(url, ctx, next) { const r = next(url, ctx); return r.source ? { ...r, source: String(r.source).replaceAll("__WHO__", JSON.stringify("hooked")) } : r; },',
      "});",
      "globalThis.deregister = h.deregister;",
    ].join("\n"));
    await put("home/h/answer.js", "module.exports = { who: __WHO__ };\n");
    await put("home/h/main.mts", [
      'import a from "virtual:answer";',
      'import { createRequire } from "node:module";',
      "const require = createRequire(import.meta.url);",
      'const b = require("virtual:answer");',
      "console.log(a.who, b.who, a === b, __WHO__ as string, (globalThis as { deregister?: unknown }).deregister !== undefined);",
      "(globalThis as unknown as { deregister(): void }).deregister();",
      'try { require("virtual:other"); } catch (e) { console.log((e as { code: string }).code); }',
    ].join("\n"));
    expect(await bash("cd /home/h && /usr/bin/node --import ./hooks.mjs main.mts")).toBe("hooked hooked true hooked true\nMODULE_NOT_FOUND\n");
    expect(await s.run("/usr/bin/node -e \"require('module').registerHooks({ resolve: () => Promise.resolve({}) }); require('x')\"")).toMatch(/ERR_INVALID_RETURN_VALUE/);
  }, 30_000);

  it("runs a #!/usr/bin/env node script, and reads and writes pipes", async () => {
    await put("home/upper", '#!/usr/bin/env node\nlet t = "";\nprocess.stdin.setEncoding("utf8");\nprocess.stdin.on("data", (d) => { t += d; });\nprocess.stdin.on("end", () => { process.stdout.write(t.toUpperCase()); console.error("isTTY", !!process.stdout.isTTY); });\n', 0o755);
    expect(await bash("echo hello there | /home/upper 2>&1 | cat")).toBe("HELLO THERE\nisTTY false\n");
    await put("home/lines.js", 'const rl = require("readline").createInterface({ input: process.stdin });\nlet n = 0;\nrl.on("line", (l) => { n += Number(l); });\nrl.on("close", () => console.log("sum", n));\n');
    expect(await bash("printf '1\\n2\\n3\\n' | /usr/bin/node /home/lines.js")).toBe("sum 6\n");
    // fs.read of a pipe with nothing yet waits in the loop (a timer runs meanwhile); the main module found as Node finds it
    // (no extension given); process.binding("constants"), which Emscripten's file system reads.
    await put("home/bin/rd.js", 'const fs = require("fs"); let ticks = 0; const t = setInterval(() => ticks++, 10);\nfs.read(0, Buffer.alloc(8), 0, 8, null, (e, n, b) => { clearInterval(t); console.log(e, b.toString("utf8", 0, n).trim(), ticks > 0, typeof process.binding("constants").fs.O_APPEND); });\n');
    expect(await bash("(sleep 0.3; echo late) | /usr/bin/node bin/rd")).toBe("null late true number\n");
    // On the Supervisor's terminal, stdout is one, with its size.
    expect(await s.run("/usr/bin/node -e \"console.log(process.stdout.isTTY, process.stdout.columns > 0)\"")).toBe("true true\n");
  }, 60_000);

  it("is refused while turned off in Configure ▸ System, from the prompt and from bash, and what runs carries on", async () => {
    const off = "/usr/bin/node: Node.js programs are turned off (Configure ▸ System ▸ Personalities)\n";
    // One started before: it says it is up, and carries on until told.
    await put("tmp/both.sh", [
      "/usr/bin/node -e \"const fs = require('fs'); fs.writeFileSync('/tmp/up', ''); const t = setInterval(() => { if (fs.existsSync('/tmp/done')) { console.log('carried on'); clearInterval(t); } }, 20)\" &",
      "while [ ! -e /tmp/off ]; do sleep 0.05; done",
      "/usr/bin/node -e 1; echo \"status $?\"",
      "touch /tmp/done; wait",
    ].join("\n"));
    const done = s.run("/bin/bash /tmp/both.sh", 30_000);
    for (let i = 0; i < 600 && !(await s.root.statAtAsync("tmp/up")).ok; i++) await new Promise((r) => setTimeout(r, 50));
    s.host.display.options = [["personalities.off", "node"]];
    try {
      await put("tmp/off", "");
      expect(await done).toBe(`${off}status 126\ncarried on\n`);
      expect(await s.run("/usr/bin/node -e 1")).toBe(`${off}Return code 126\n`);
    } finally { s.host.display.options = []; }
    expect(await s.run("/usr/bin/node -e \"console.log(1)\"")).toBe("1\n");
  }, 60_000);

  it("waits for its timers in the kernel (idle, not busy), and ends at Ctrl-C", async () => {
    // Idle: a timer of a second and a half costs next to no processor time.
    const idle = await s.run("/usr/bin/node -e \"const a = process.cpuUsage(); setTimeout(() => { const d = process.cpuUsage(a); console.log(d.user < 400000 ? 'idle' : 'busy ' + d.user); }, 1500)\"");
    expect(idle).toBe("idle\n");
    // Ctrl-C with nobody listening ends it, as SIGINT does Node; with a listener, the listener hears it.
    const prompt = s.host.output().length;
    s.host.type("/usr/bin/node -e \"setInterval(() => {}, 1000); console.log('wait' + 'ing')\"\r");
    await s.host.waitFor("waiting", 20_000);
    s.host.type("\x03");
    await s.host.waitFor("Terminated by signal 2", 10_000);
    expect(s.host.output().slice(prompt)).toContain("waiting");
    s.host.type("/usr/bin/node -e \"process.on('SIGINT', (n) => { console.log('heard', n); process.exit(0); }); setInterval(() => {}, 1000); console.log('listen' + 'ing')\"\r");
    await s.host.waitFor("listening", 20_000);
    s.host.type("\x03");
    await s.host.waitFor("heard SIGINT", 10_000);
    for (const end = Date.now() + 5000; !s.host.output().endsWith("\n*") && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
  }, 90_000);

  // TypeScript's own compiler, unchanged, gives what the host's Node gives (fetched by packages/node/test/fetch-typescript.sh).
  it.skipIf(!haveTs)("runs tsc unchanged: the same diagnostics and emitted files as the host's Node (needs .cache/node/typescript)", async () => {
    const { execFileSync } = await import("node:child_process");
    const { readdirSync, readFileSync, mkdirSync } = await import("node:fs");
    for (const name of readdirSync(new URL("lib/", ts))) {
      if (name === "_tsc.js" || name === "tsc.js" || (name.startsWith("lib.") && name.endsWith(".d.ts"))) await put(`usr/lib/node_modules/typescript/lib/${name}`, readFileSync(new URL(`lib/${name}`, ts), "utf8"));
    }
    await put("usr/lib/node_modules/typescript/package.json", readFileSync(new URL("package.json", ts), "utf8"));
    const project: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", strict: true, outDir: "out", lib: ["ES2022"] }, include: ["src"] }),
      "src/a.ts": 'import { b } from "./b";\nexport const a: number = b + 1;\nexport function hello(name: string): string { return `hi ${name}`; }\n',
      "src/b.ts": "export const b = 41;\nexport const bad: string = b;\n",
    };
    const host = join(dir, "home/proj");
    mkdirSync(join(host, "src"), { recursive: true });
    for (const [name, text] of Object.entries(project)) { writeFileSync(join(host, name), text); await put(`home/proj/${name}`, text); }
    let want: string;
    try { want = execFileSync("node", [new URL("lib/tsc.js", ts).pathname, "-p", "home/proj", "--pretty", "false"], { cwd: dir, encoding: "utf8" }); } catch (e) { want = (e as { stdout: string }).stdout; }
    expect(want).toContain("TS2322");
    const got = await s.run("/usr/bin/node /usr/lib/node_modules/typescript/lib/tsc.js -p home/proj --pretty false", 120_000);
    expect(got.replace(/Return code \d+\n$/, "")).toBe(want);
    for (const f of ["out/a.js", "out/b.js"]) {
      const r = await s.root.openAtAsync(`home/proj/${f}`, FsOpenFlags.read, 0);
      if (!r.ok) throw new Error(`${f} was not written: ${r.error}`);
      const bytes = await r.value.readAsync(1 << 20);
      expect(new TextDecoder().decode(bytes.ok ? bytes.value : new Uint8Array())).toBe(readFileSync(join(host, f), "utf8"));
    }
  }, 180_000);

  it("runs TypeScript by stripping types, as Node 24 does", async () => {
    await put("home/ts/main.ts", 'import { add, type Pair } from "./lib.mts";\nimport c from "./c.cts";\nconst p: Pair = [1, 2];\nconsole.log(add(...p), (c as { n: number }).n, typeof require, (process.argv[2] as string | undefined)!);\n');
    await put("home/ts/lib.mts", "export type Pair = [number, number];\nexport const add = (a: number, b: number): number => a + b;\n");
    await put("home/ts/c.cts", "const n: number = 5;\nmodule.exports = { n } as { n: number };\n");
    await put("home/ts/esm.ts", 'import { add } from "./lib.mts";\nenum Bad { A }\nconsole.log(add(1, 2));\n');
    await put("home/ts/ok.ts", "interface I { a: number }\nclass K implements I { a: number = 2; private b?: string; m<T>(x: T): T { return x; } }\nconsole.log(new K().m<number>(3) satisfies number);\n");
    expect(await s.run("/usr/bin/node /home/ts/main.ts arg")).toBe("3 5 undefined arg\n");
    expect(await s.run("/usr/bin/node /home/ts/ok.ts")).toBe("3\n");
    expect(await s.run("/usr/bin/node /home/ts/esm.ts")).toMatch(/TypeScript enum is not supported in strip-only mode[\s\S]*ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/);
    await put("home/ts/node_modules/dep/index.ts", "export const x: number = 1;\n");
    await put("home/ts/dep.js", 'require("dep/index.ts");\n');
    expect(await bash("cd /home/ts; /usr/bin/node dep.js 2>&1")).toMatch(/ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/);
  }, 60_000);

  it("runs tests: node:test's tree, hooks, mocks and patterns, node --test's files and statuses, and says what it has not", async () => {
    for (const p of nodeTestParts()) await put(p.path, new TextDecoder().decode(p.data));
    const plain = "| /usr/bin/node -e 'process.stdin.on(`data`, (d) => { t = (globalThis.t ?? ``) + d; }).on(`end`, () => console.log(t.replace(/ \\\\([\\\\d.]+ms\\\\)|\\\\n.*duration_ms.*/g, ``).split(/\\\\n\\\\n/)[0]))'".replaceAll("\\\\", "\\");
    await put("home/t/a.test.js", `const { test, describe, it, beforeEach, mock } = require("node:test"), assert = require("node:assert");
test("adds", async (t) => { t.plan(2); t.assert.equal(1 + 1, 2); await t.test("inner", () => {}); });
describe("suite", () => {
  let n = 0;
  beforeEach(() => { n++; });
  it("one", async () => { await null; assert.equal(n, 1); });
  it("skipped", { skip: "why" }, () => { throw new Error("ran"); });
  it("clock", (t) => { t.mock.timers.enable({ apis: ["setTimeout"] }); const f = t.mock.fn(); setTimeout(f, 5000); t.mock.timers.tick(5000); assert.equal(f.mock.callCount(), 1); });
});
test("late", { timeout: 20 }, () => new Promise((r) => setTimeout(r, 5000).unref()));
`);
    await put("home/t/b.test.mjs", 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nconst v = await Promise.resolve(3);\ntest("module", () => { assert.equal(v, 3); });\n');
    await put("home/t/not-one.js", 'throw new Error("not a test");\n');
    expect(await bash(`cd t; /usr/bin/node --test ${plain}`)).toBe([
      "✔ adds".replace("✔", "▶"), "  ✔ inner", "✔ adds", "▶ suite", "  ✔ one", "  ﹣ skipped # why", "  ✔ clock", "✔ suite", "✖ late", "✔ module",
      "ℹ tests 7", "ℹ suites 1", "ℹ pass 5", "ℹ fail 0", "ℹ cancelled 1", "ℹ skipped 1", "ℹ todo 0", "",
    ].join("\n"));
    // The statuses: 1 for a test that failed (here one that took too long), 0 with it left out by a pattern; a program's own tests too.
    expect(await bash("cd t; /usr/bin/node --test --test-reporter=dot >/dev/null; echo $?; /usr/bin/node --test --test-name-pattern='/modu|inner/' --test-reporter=dot; echo $?; /usr/bin/node b.test.mjs >/dev/null; echo $?; /usr/bin/node a.test.js > /dev/null; echo $?"))
      .toBe("1\n..\n0\n0\n1\n");
    // What is not here is refused in a line, never passed over.
    for (const o of ["--experimental-test-coverage", "--watch", "--test-update-snapshots"]) expect(await bash(`cd t; /usr/bin/node --test ${o} 2>&1; echo $?`)).toMatch(/^node: .* not available in OSSys's Node\n9\n$/);
    expect(await bash("/usr/bin/node --test --test-reporter=tap nothere.js 2>&1; echo $?")).toMatch(/Could not find 'nothere\.js'\n1\n$/);
  }, 60_000);

  it("gives Node's prompt: values, multi-line input, _, await, require, errors, history, .exit", async () => {
    await put("home/r/lib.js", "module.exports = { five: 5 };\n");
    const mark = s.host.output().length;
    s.host.type("/usr/bin/node\r");
    await s.host.waitFor('Type ".help" for more information.', 20_000);
    const say = async (line: string, expect: string) => { s.host.type(`${line}\r`); await s.host.waitFor(expect, 15_000); };
    await say("1 + 2", "3");
    await say("const o = { a: [1, 2], b: 'x' }", "undefined");
    await say("o", "{ a: [ 1, 2 ], b: 'x' }");
    await say("function f(x) {", "... ");
    await say("  return x * 2;", "... ");
    await say("}", "undefined");
    await say("f(21)", "42");
    await say("_ + 1", "43");
    // The line editor: Tab completes, a second Tab lists; history by what was typed first; Ctrl-A, Ctrl-W, Ctrl-U.
    await say("Math.PI.toFix\t(3)", "'3.142'");
    s.host.type("process.versio\t\t");
    await s.host.waitFor("process.versions", 15_000);
    s.host.type("\x15");
    await say("Math.max(400, 911)", "911");
    await say("Math.ma\x1b[A\x01-", "-911");
    await say("8000 + 80 oops\x17", "8080");
    // .editor, ended by Ctrl-D; Ctrl-R finds a line again.
    await say(".editor", "Entering editor mode");
    s.host.type("const e1 = 2\re1 * 2121\x04");
    await s.host.waitFor("4242", 15_000);
    await say("\x12max(40\x05-1", "-912");
    // Ctrl-C gives up a line, then says how to leave; and gives up an await that never ends.
    s.host.type("abc\x03\x03");
    await s.host.waitFor("(To exit, press Ctrl+C again", 15_000);
    s.host.type("await new Promise(() => {})\r");
    await new Promise((r) => setTimeout(r, 300));
    s.host.type("\x03");
    await s.host.waitFor("Script execution was interrupted", 15_000);
    await say("await Promise.resolve('w')", "'w'");
    await say("require('/home/r/lib').five + path.sep.length", "6");
    await say("nothere", "Uncaught ReferenceError: nothere is not defined");
    await say("_error.name", "'ReferenceError'");
    await say(".help", "Print this help message");
    s.host.type(".exit\r");
    for (const end = Date.now() + 10_000; !s.host.output().endsWith("\n*") && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
    const shown = s.host.output().slice(mark);
    expect(shown).toContain("Welcome to Node.js v24.");
    expect(shown).not.toContain("not available");
    expect(await bash("cat /home/.node_repl_history")).toMatch(/_error\.name\n\.help\n\.exit\n$/);
  }, 120_000);
});

// What makes `node -e` code and an extensionless file a module: an await in a function's body, a concise arrow's too, is not one.
describe("the loader's detection of module syntax", () => {
  it("finds a top-level await, and not one inside a function", () => {
    expect([
      "await x()", "f(async (n) => await g(n))", "f(async (n) => { await g(n) })", "const a = [async () => await b, 1]; await c",
      "x.map(async (n) => w(await r(n)))", "async function f() { await g() }",
    ].map(hasModuleSyntax)).toEqual([true, false, false, true, false, false]);
  });
});
