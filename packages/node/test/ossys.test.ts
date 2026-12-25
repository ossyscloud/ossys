// OSSys's own modules for Node programs: `ossys`, `ossys/wimp`, `ossys/templates`
// and `ossys/toolbox`, QuickJS's runtime over the Node runtime's call ring. The descriptions it walks are made from
// packages/abi's and held equal to QuickJS's generated ones; on the whole stack in Node, a program looks up interfaces
// from CommonJS, and the example application (packages/node/example/!HelloNode, ES modules) loads its Res file, opens
// its window and waits for the desktop while a timer of its own goes on.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags, interfaces } from "../../abi/src/index.ts";
import { bootStack, type Stack } from "../../personalities/test/stack.ts";
import { INTERFACES as QUICKJS } from "../../quickjs/lib/abi.ts";
import { strip } from "../../quickjs/tools/strip.ts";
import { quickjsDescription } from "../src/lib/ossys/descriptions.ts";
import { NODE_STUB } from "../src/stub.ts";

it("every interface's description, made from packages/abi's, is QuickJS's", () => {
  expect(Object.keys(interfaces).sort()).toEqual(Object.keys(QUICKJS).sort());
  for (const id of Object.keys(interfaces)) expect(JSON.parse(quickjsDescription(interfaces[id]!)), id).toEqual(JSON.parse(QUICKJS[id]!));
});

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const ready = existsSync(new URL("bin/dash", out)) && existsSync(new URL("bin/coreutils", out));
const dir = mkdtempSync(join(tmpdir(), "ossys-node-ossys-"));
writeFileSync(join(dir, "node.wasm"), NODE_STUB);
const example = new URL("../example/!HelloNode/", import.meta.url);

let s: Stack;
async function put(path: string, text: string, mode = 0o644): Promise<void> {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) await s.root.createDirAtAsync(parts.slice(0, i).join("/"), 0o755);
  const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, mode);
  if (!f.ok) throw new Error(`open ${path}: ${f.error}`);
  await f.value.writeAsync(new TextEncoder().encode(text));
  await f.value.dropAsync();
}

describe.skipIf(!ready)("OSSys's modules for Node programs, on the whole stack", () => {
  beforeAll(async () => {
    s = await bootStack({ "usr/bin/node": pathToFileURL(join(dir, "node.wasm")), "bin/sh": new URL("bin/dash", out), "bin/true": new URL("bin/coreutils", out), "bin/cat": new URL("bin/coreutils", out) });
    await s.run("*set NO_COLOR 1");
    await s.kernel.load("wimp");
  }, 60_000);

  it("looks up interfaces from CommonJS: methods in camelCase, a result's error thrown with its code, start, not among Node's built-ins; the task is named by its script", async () => {
    await put("tmp/calls.js", `
const ossys = require("ossys");
console.log(ossys.lookup("ossys:system/env@1").get("HOME"));
try { ossys.lookup("ossys:fs/fileswitch@0.3").root().openAt("no/such/file", ossys.FsOpenFlags.read, 0); } catch (e) { console.log(e instanceof ossys.OssysError, e.code); }
try { ossys.lookup("ossys:no/such@1"); } catch (e) { console.log(e.name); }
console.log(ossys.start(["/bin/true"]).wait().status ?? "ended");
console.log(require("module").builtinModules.includes("ossys"), typeof require("ossys/wimp").poll, typeof require("ossys/templates").load);
try { new (require("ossys/wimp").Surface)(); } catch (e) { console.log(e.message); } // (a surface needs a size: sandbox.spec.ts draws in one)
console.log(ossys.lookup("ossys:kernel/process@0.2").list().find((p) => p.pid === process.pid).name);
`);
    expect(await s.run("/usr/bin/node /tmp/calls.js", 30_000)).toMatch(
      /^\/home\ntrue noent\nOssysError\n.+\nfalse function function\nsurface-create: errno 22\ncalls\.js\n$/);
  }, 60_000);

  it("waits for the desktop in the loop's one wait with a child's pipe, and an event that comes there is read whole", async () => {
    await put("tmp/both.js", `
const wimp = require("ossys/wimp"), cp = require("child_process");
const w = wimp.createText("Both");
const child = cp.spawn("/bin/cat");
child.stdout.on("data", (d) => console.log("child said", String(d).trim()));
child.stdin.write("hi\\n");
(async () => {
  for (;;) {
    const e = await wimp.poll();
    if (e.kind === "window-closed") { console.log("closed", e.target === w.id()); child.kill(); break; }
  }
})();
`);
    const from = s.host.displayed.length;
    const ran = s.run("/usr/bin/node /tmp/both.js", 30_000);
    let id = -1;
    await expect.poll(() => {
      const open = s.host.displayed.slice(from).find((c) => c.type === "window-open" && c.title === "Both");
      return (id = open?.type === "window-open" ? open.id : -1);
    }, { timeout: 20_000 }).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 300));
    s.host.user({ type: "window-closed", id });
    expect(await ran).toBe("child said hi\nclosed true\n");
  }, 60_000);

  it("the example application: its Res file's window, a timer that ticks while it waits for the desktop, a button, the close", async () => {
    for (const name of ["!Run", "Res"]) await put(`tmp/!HelloNode/${name}`, readFileSync(new URL(name, example), "utf8"), 0o755);
    await put("tmp/!HelloNode/!RunImage.js", strip(readFileSync(new URL("!RunImage.ts", example), "utf8")));
    const from = s.host.displayed.length;
    const since = () => s.host.displayed.slice(from);
    const ran = s.run("/tmp/!HelloNode/!Run", 30_000);
    let id = -1;
    await expect.poll(() => {
      const open = since().find((c) => c.type === "window-open" && c.kind === "form" && c.title === "Hello from Node");
      return (id = open?.type === "window-open" ? open.id : -1);
    }, { timeout: 20_000 }).toBeGreaterThan(0);
    // The timer's updates reach the window while the program waits in poll.
    await expect.poll(() => since().filter((c) => c.type === "form-update" && c.id === id && /^\d+ ticks$/.test(c.controls[0]?.value ?? "")).length, { timeout: 10_000 }).toBeGreaterThan(2);
    s.host.user({ type: "form-button", id, name: "hello" });
    await new Promise((r) => setTimeout(r, 100));
    s.host.user({ type: "window-closed", id });
    expect(await ran).toMatch(/^hello from \S+ after some ticks\nbye\n$/);
  }, 60_000);
});
