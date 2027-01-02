import { beforeEach, describe, expect, it } from "vitest";
import type { Client, FsDescriptor, IoConsole, SystemEnv } from "@ossys/abi";
import { readFileSync } from "node:fs";
import { compareVersions, CORE_ID } from "@ossys/abi";
import { Kernel, KERNEL_VERSION, OSSYS_BASE_VERSION } from "@ossys/kernel";
import { createTestHost, type TestHost } from "@ossys/kernel/testing";
import consoleModule from "../src/console.ts";
import devfs from "../src/devfs.ts";
import envModule from "../src/env.ts";
import fileswitch from "../src/fileswitch.ts";
import memfs from "../src/memfs.ts";
import supervisor, { words } from "../src/supervisor.ts";
import { loadCoreModule, moduleNames } from "../src/index.ts";
import { here } from "./fixtures/here.ts";
import { moduleWorkers } from "../src/node/workers.ts";

/** (Env has a worker of its own: installed here, in the kernel's.) */
const env = here(envModule);

const dec = (r: unknown) => new TextDecoder().decode((r as { value: Uint8Array }).value);

describe("Console", () => {
  let host: TestHost;
  let kernel: Kernel;
  let tty: FsDescriptor;
  let con: IoConsole;

  beforeEach(async () => {
    host = createTestHost();
    kernel = new Kernel(host);
    await kernel.install(consoleModule);
    let client!: Client;
    await kernel.install({
      manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:io/console@0.1"] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    con = await client.lookupAsync<IoConsole>("ossys:io/console@0.1");
    tty = await con.openAsync();
  });

  it("writes to the screen and describes itself as a terminal", async () => {
    await tty.writeAsync(new TextEncoder().encode("hi\n"));
    expect(host.output()).toBe("hi\n");
    expect(await tty.statAsync()).toMatchObject({ value: { kind: "character-device" } });
    expect(await tty.seekAsync(0n, "set")).toEqual({ ok: false, error: "spipe" });
    expect(await tty.readDirAsync()).toEqual({ ok: false, error: "notdir" });
  });

  it("hands over whole lines, echoing as the user types", async () => {
    const reading = tty.readAsync(100);
    host.type("ab");
    host.type("c\r");
    expect(dec(await reading)).toBe("abc\n");
    expect(host.output()).toBe("abc\n");
  });

  it("queues lines typed before anyone reads, and splits long ones", async () => {
    host.type("one\rtwo\r");
    expect(dec(await tty.readAsync(100))).toBe("one\n");
    expect(dec(await tty.readAsync(2))).toBe("tw");
    expect(dec(await tty.readAsync(100))).toBe("o\n");
  });

  it("edits the line: backspace, including multi-byte characters, and Ctrl-U", async () => {
    host.type("caé\x7f\x7ft\r");
    expect(dec(await tty.readAsync(100))).toBe("ct\n");
    expect(host.output()).toBe("caé\b \b\b \bt\n");
    host.type("\x7fjunk\x15ok\r");
    expect(dec(await tty.readAsync(100))).toBe("ok\n");
  });

  it("treats Ctrl-D as end of file on an empty line, and as flush otherwise", async () => {
    host.type("\x04");
    expect(dec(await tty.readAsync(100))).toBe("");
    host.type("part\x04");
    expect(dec(await tty.readAsync(100))).toBe("part");
  });

  it("does not let a closed descriptor's pending read swallow input", async () => {
    const other = await con.openAsync();
    const abandoned = other.readAsync(100);
    await new Promise((r) => setTimeout(r, 10)); // let the read reach the console first
    await other.dropAsync();
    expect(dec(await abandoned)).toBe("");
    const reading = tty.readAsync(100);
    host.type("mine\r");
    expect(dec(await reading)).toBe("mine\n");
  });

  it("ends pending reads when killed", async () => {
    const reading = tty.readAsync(100).catch((e: Error) => e.message);
    await kernel.kill("Console");
    expect(await reading).toBe("revoked");
    host.type("ignored\r");
  });
});

describe("Supervisor", () => {
  it("still gives a prompt when a boot module will not load, and says which", async () => {
    const host = createTestHost({ fileswitch, memfs, console: consoleModule, env, supervisor, devfs });
    const kernel = new Kernel(host);
    const failed = await kernel.boot([
      ["fileswitch", "/=memfs"], "memfs", "console", "env", "wimp",
      ["supervisor", (soFar) => soFar.map((f) => `failed=${f.name}:${f.error}`).join(" ")],
    ]);
    expect(failed).toEqual([{ name: "wimp", error: "not-found" }]);
    await host.waitFor("Module 'wimp' could not be loaded (not-found).\nSome of OSSys is missing. This prompt and anything in /bin that loaded can still be used.\n\n*");
    host.type("*modules\r");
    await host.waitFor("Supervisor");
  });

  // A module's version follows what it exports: a bump of an interface that forgets the module fails here.
  it("has no module older than an interface it exports", async () => {
    const manifests = [new Kernel(createTestHost({})).enumerate()[0]!, ...(await Promise.all(moduleNames.map(async (n) => (await loadCoreModule(n))!.manifest)))];
    expect(manifests.length).toBeGreaterThan(14);
    const behind = manifests.flatMap((m) => m.exports.filter((id) => compareVersions(`x:x/x@${m.version}`, id) > 0).map((id) => `${m.title} ${m.version} exports ${id}`));
    expect(behind).toEqual([]);
  });

  // The version of OSSys is said three times, in the kernel, in the image and on the splash; the Kernel module's (`uname -r`,
  // KERNEL_RELEASE) is at least that of its interfaces, and of the same major and minor.
  it("has one version of OSSys, and one of the kernel", () => {
    expect(readFileSync(new URL("../../image/root/sys/version", import.meta.url), "utf8")).toBe(`OSSys ${OSSYS_BASE_VERSION}\n`);
    expect(readFileSync(new URL("../../desktop/index.html", import.meta.url), "utf8")).toContain(`<p class="small">Version ${OSSYS_BASE_VERSION}<br />`);
    expect(compareVersions(`ossys:kernel/core@${KERNEL_VERSION}`, CORE_ID)).toBeLessThanOrEqual(0);
    expect(KERNEL_VERSION.split(".").slice(0, 2)).toEqual(CORE_ID.split("@")[1]!.split(".").slice(0, 2));
  });

  it("splits command lines into words", () => {
    expect(words(`cat  a.txt "two words" x`)).toEqual(["cat", "a.txt", "two words", "x"]);
  });

  it("prompts, runs *commands and reports unknown programs", async () => {
    const host = createTestHost({ fileswitch, memfs, console: consoleModule, env, supervisor, devfs });
    const kernel = new Kernel(host);
    await kernel.boot([["fileswitch", "/=memfs"], "memfs", "console", "env", "supervisor"]);
    await host.waitFor("OSSys v1.7.0 supervisor\n\n*");

    host.type("*modules\r");
    await host.waitFor("Supervisor");
    expect(host.output()).toMatch(/1 Kernel .*\n\s+2 FileSwitch .*\n\s+3 MemFS .*ossys:fs\/filesystem@0\.11\.0\n\s+4 Console .*\n\s+5 Env .*ossys:system\/env@1\.1\.0\n\s+6 Supervisor/);

    host.type("nosuchprogram\r");
    await host.waitFor("File 'nosuchprogram' not found\n*");
    // Load a module at run time, use what it provides, and kill it again.
    host.type("mount /dev devfs\r");
    await host.waitFor("mount /dev devfs\n*");
    host.type("cat /dev\r");
    await host.waitFor("'/dev' not found\n*");
    host.type("rmload devfs\r");
    await host.waitFor("rmload devfs\n*");
    host.type("cat /dev\r");
    await host.waitFor("Dir. /dev\nconsole");
    expect(kernel.enumerate().map((m) => m.title)).toEqual(["Kernel", "FileSwitch", "MemFS", "Console", "Env", "Supervisor", "DevFS"]);
    host.type("rmkill DevFS\r");
    await host.waitFor("rmkill DevFS\n*");
    host.type("type /dev/null\r");
    await host.waitFor("'/dev/null' not found\n*");
    expect(kernel.enumerate().map((m) => m.title)).toEqual(["Kernel", "FileSwitch", "MemFS", "Console", "Env", "Supervisor"]);

    host.type("\r");
    await host.waitFor("not found\n*\n*");
    host.type("rmkill Kernel\r");
    await host.waitFor("The kernel cannot be killed\n*");
  });
});

describe("Env, in a worker of its own", () => {
  it("keeps the variables there, for callers and for its *commands alike", async () => {
    const host = createTestHost({ env: envModule });
    host.startModule = moduleWorkers(host.logs);
    const kernel = new Kernel(host);
    expect(await kernel.load("env")).toMatchObject({ ok: true, value: { isolation: "worker" } });
    let client!: Client;
    await kernel.install({
      manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:system/env@1"] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    try {
      const vars = await client.lookupAsync<SystemEnv>("ossys:system/env@1");
      expect(await vars.getAsync("HOME")).toBe("/home");
      let said = "";
      const out = { write: async (t: string) => { said += t; } };
      expect(await kernel.runCommand("*set Greeting hello there", out)).toEqual({ ok: true, value: 0 });
      expect(await vars.getAsync("Greeting")).toBe("hello there");
      await vars.setAsync("Other", "x");
      expect(await kernel.runCommand("*show Other", out)).toEqual({ ok: true, value: 0 });
      expect(said).toBe("Other : x\n");
      await vars.unsetAsync("Other");
      expect((await vars.allAsync()).map(([k]) => k)).toEqual(["DISPLAY", "ENV", "Greeting", "HOME", "PAGER", "PATH", "PS1", "TERM", "USER"]);
    } finally {
      await kernel.kill("Env");
    }
  });

  it("puts Linux's programs on PATH, after every native directory (OSSys's cc first), for the group linux's members alone", async () => {
    const path = async (args: string) => {
      const host = createTestHost({ env: envModule });
      host.startModule = moduleWorkers(host.logs);
      const kernel = new Kernel(host);
      expect(await kernel.load("env", args)).toMatchObject({ ok: true });
      let said = "";
      try { await kernel.runCommand("*show PATH", { write: async (t: string) => { said += t; } }); } finally { await kernel.kill("Env"); }
      return said;
    };
    expect(await path("user=ann:1000:1000 groups=users.100+linux.1001")).toBe("PATH : /bin:/usr/bin:/home/.npm-global/bin:/usr/systems/linux/usr/bin\n");
    expect(await path("user=ann:1000:1000 groups=users.100+riscos.1002")).toBe("PATH : /bin:/usr/bin:/home/.npm-global/bin\n");
  });
});
