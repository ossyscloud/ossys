// Services started on demand, through the whole stack in Node: the Services
// module listens on a service's socket, and the first connection starts the test daemon
// (programs/posix/svdaemon.c), which finds the listening socket as descriptor 3 with LISTEN_FDS=1
// and LISTEN_PID its own pid, and the waking connection waiting in its queue.
import { existsSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { bootStack, type Stack } from "./stack.ts";

const programs = new URL("../../../.cache/programs/", import.meta.url);
if (!existsSync(new URL("posix/svdaemon.wasm", programs))) throw new Error("The test programs are not built. Run: pnpm image");

describe("a service started on demand from a socket", () => {
  let s: Stack;
  const write = async (path: string, text: string) => {
    const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(text));
    await f.value.dropAsync();
  };
  /** The service's line in *services: state and pid. */
  const status = async (name: string) => {
    const m = new RegExp(`^${name} +\\S+ +(\\S+) +(\\S+)`, "m").exec(await s.run(`services ${name}`));
    return m ? [m[1], m[2]] : null;
  };

  beforeAll(async () => {
    // (And as an application's program, its !RunImage, run by a !Run of the plain form. There is no sh here.)
    s = await bootStack({ "bin/svdaemon": new URL("posix/svdaemon.wasm", programs), "tmp/!Svd/!RunImage": new URL("posix/svdaemon.wasm", programs) });
    const loaded = await s.kernel.load("services");
    if (!loaded.ok) throw new Error(loaded.error);
    const manifest = (name: string, socket: string, restart = "never") => JSON.stringify({ name, version: "1.0.0", program: "/bin/svdaemon", provides: [`unix:${socket}`], start: "demand", restart });
    await write("tmp/svtest.json", manifest("svtest", "@svtest"));
    await write("tmp/svpath.json", manifest("svpath", "/tmp/svpath.sock", "on-failure"));
    await write("tmp/!Svd/!Run", '#!/bin/sh\n# A !Run of the plain form.\nexec "$APP/!RunImage" "$@"\n');
    await write("tmp/svrun.json", JSON.stringify({ name: "svrun", version: "1.0.0", program: "/tmp/!Svd/!Run", provides: ["unix:@svrun"], start: "demand" }));
  }, 30_000);

  it("costs no process until the first connection, which it answers; later ones go to the same process", async () => {
    expect(await s.run("svload /tmp/svtest.json")).toBe("");
    expect(await status("svtest")).toEqual(["declared", "-"]);
    expect(s.kernel.processes()).toEqual([]);
    const first = await s.run("/bin/svdaemon ask @svtest hello", 20_000);
    const pid = /^svdaemon (\d+) 1: hello\n$/.exec(first)?.[1];
    expect(pid, first).toBeDefined();
    expect(await status("svtest")).toEqual(["running", pid]);
    expect(await s.run("/bin/svdaemon ask @svtest again")).toBe(`svdaemon ${pid} 2: again\n`);
    // What it wrote is kept: it found its socket.
    expect(await s.run("services svtest")).toContain(`| svdaemon ${pid}: listening\n`);
    // It ends cleanly ("quit"): the socket is listened on again, and the next connection starts a new one.
    expect(await s.run("/bin/svdaemon ask @svtest quit")).toBe(`svdaemon ${pid} 3: quit\n`);
    await expect.poll(() => status("svtest")).toEqual(["declared", "-"]);
    const next = await s.run("/bin/svdaemon ask @svtest back", 20_000);
    expect(next).toMatch(/^svdaemon \d+ 1: back\n$/);
    expect(next).not.toContain(`svdaemon ${pid} `);
    // Stopped, it listens no more; started by hand, it is given its socket again.
    expect(await s.run("svstop svtest")).toBe("");
    expect(await status("svtest")).toEqual(["stopped", "-"]);
    expect(await s.run("/bin/svdaemon ask @svtest nobody")).toMatch(/cannot connect to @svtest: Connection refused/);
    expect(await s.run("svstart svtest")).toBe("");
    expect(await s.run("/bin/svdaemon ask @svtest there")).toMatch(/^svdaemon \d+ 1: there\n$/);
    expect(await s.run("svkill svtest")).toBe("");
    expect(await s.run("services svtest")).toBe("No service called 'svtest'\n");
  }, 90_000);

  it("starts an application's !RunImage itself when the program named is a !Run of the plain form", async () => {
    expect(await s.run("svload /tmp/svrun.json")).toBe("");
    const answer = await s.run("/bin/svdaemon ask @svrun hello", 20_000);
    expect(answer).toMatch(/^svdaemon \d+ 1: hello\n$/);
    // (There is no /bin/sh in this stack: only the program itself could have answered.)
    expect(s.kernel.processes().map((p) => p.name).join(" ")).toContain("!RunImage");
    expect(await s.run("svkill svrun")).toBe("");
  }, 90_000);

  it("listens on a name in the file tree, and is started again after a failure", async () => {
    expect(await s.run("svload /tmp/svpath.json")).toBe("");
    const first = /^svdaemon (\d+) 1: fail\n$/.exec(await s.run("/bin/svdaemon ask /tmp/svpath.sock fail", 20_000));
    expect(first).not.toBeNull();
    // It ended with code 3: restarted after a second, with its socket, and counted.
    await expect.poll(() => s.run("services svpath"), { timeout: 15_000 }).toMatch(/^svpath +1\.0\.0 +running +\d+ +1 +unix:\/tmp\/svpath\.sock$/m);
    expect(await s.run("services svpath")).toContain("Last ended: code 3");
    expect(await s.run("/bin/svdaemon ask /tmp/svpath.sock hello")).toMatch(/^svdaemon \d+ 1: hello\n$/);
    expect(await s.run("svkill svpath")).toBe("");
  }, 90_000);

  it("listens again when the Net module, which keeps its socket, has gone and been loaded again", async () => {
    expect(await s.run("svload /tmp/svtest.json")).toBe("");
    await s.run("rmkill Net");
    await s.run("rmload net");
    // No program was started for the socket that was lost; a second later it is listened on again, with the new module.
    await expect.poll(() => s.run("/bin/svdaemon ask @svtest hello", 20_000), { timeout: 20_000, interval: 500 }).toMatch(/^svdaemon \d+ 1: hello\n$/);
    expect(await s.run("services svtest")).toMatch(/^svtest +1\.0\.0 +running +\d+ +0 +unix:@svtest$/m);
    expect(s.host.logs.filter((l) => l.includes("its sockets were lost"))).toHaveLength(1);
    expect(await s.run("svkill svtest")).toBe("");
  }, 90_000);
});

// The cron service (programs/system/crond.c) and crontab, with the image's manifest run through a
// script that starts the service with its test clock (-x 60: a minute passes in a second), the Log service taking
// the jobs' output, dash for the jobs.
const ports = new URL("../../../.cache/ports/out/", import.meta.url);
const cronReady = ["crond", "crontab", "logd", "logread"].every((n) => existsSync(new URL(`system/${n}.wasm`, programs))) && existsSync(new URL("bin/sh", ports));
describe.skipIf(!cronReady)("the cron service and crontab", () => {
  let s: Stack;
  const write = async (path: string, text: string) => {
    const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(text));
    await f.value.dropAsync();
  };
  const read = async (path: string) => {
    const o = await s.root.openAtAsync(path, FsOpenFlags.read, 0);
    if (!o.ok) return "";
    const r = await o.value.readAsync(65536);
    await o.value.dropAsync();
    return r.ok ? new TextDecoder().decode(r.value) : "";
  };
  /** A job's key: FNV-1a of its text, as cron.h has it. */
  const key = (text: string) => {
    let h = 2166136261;
    for (const b of new TextEncoder().encode(text)) h = Math.imul(h ^ b, 16777619) >>> 0;
    return h.toString(16).padStart(8, "0");
  };
  const sh = (script: string, timeout = 20_000) => write("tmp/run.sh", script).then(() => s.run("/bin/sh /tmp/run.sh", timeout));

  beforeAll(async () => {
    const files: Record<string, URL> = { "bin/sh": new URL("bin/sh", ports) };
    for (const name of readFileSync(new URL("coreutils.names", ports), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", ports);
    for (const n of ["crond", "crontab", "logd", "logread"]) files[`bin/${n}`] = new URL(`system/${n}.wasm`, programs);
    s = await bootStack(files, {}, { mounts: "/=memfs /dev=devfs" });
    await s.root.createDirAtAsync("run", 0o755);
    if (!(await s.kernel.load("services")).ok) throw new Error("no Services");
    await write("tmp/log.json", readFileSync(new URL("../../image/root/sys/services/log.json", import.meta.url), "utf8"));
    expect(await s.run("svload /tmp/log.json")).toBe("");
    const manifest = JSON.parse(readFileSync(new URL("../../image/root/sys/services/cron.json", import.meta.url), "utf8"));
    expect(manifest).toMatchObject({ name: "cron", program: "/bin/crond", start: "boot", restart: "on-failure" });
    await write("tmp/crond-fast", "#!/bin/sh\nexec /bin/crond -x 60\n");
    await write("tmp/cron.json", JSON.stringify({ ...manifest, program: "/tmp/crond-fast" }));
  }, 60_000);

  it("checks a crontab before installing it, runs its jobs on time and @reboot once, and logs what they write", async () => {
    await write("tmp/bad", "61 * * * * echo no\n* * * * *\n");
    expect(await sh("crontab /tmp/bad; echo status $?")).toBe(
      "crontab: /tmp/bad, line 1: a value is out of range:\n  61 * * * * echo no\ncrontab: /tmp/bad, line 2: there is no command:\n  * * * * *\ncrontab: errors in crontab file, can't install.\nstatus 1\n");
    expect(await sh("crontab -l; echo status $?")).toBe("no crontab for user\nstatus 1\n");
    const tab = "# A comment, kept.\nGREETING=hello there\n* * * * * echo tick >> /tmp/ticks\n*/1 * * * * echo \"$GREETING from $(pwd)\"\n@reboot echo up >> /tmp/reboots\n#0 0 * * * echo off\n";
    await write("tmp/tab", tab);
    expect(await sh("crontab /tmp/tab && crontab -l")).toBe(tab);
    // Started (it is a boot service: at once, the boot being over), it reads the crontab and runs @reboot at once.
    expect(await s.run("svload /tmp/cron.json")).toBe("");
    await expect.poll(() => read("tmp/reboots"), { timeout: 20_000 }).toBe("up\n");
    await expect.poll(async () => (await read("tmp/ticks")).split("\n").length - 1, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    await expect.poll(() => s.run("/bin/logread -e cron"), { timeout: 15_000 }).toMatch(/cron\.info cron\[\d+\]: echo "\$GREETING: hello there from \/home$/m);
    expect(await read("run/cron-runs")).toContain(`${key("* * * * * echo tick >> /tmp/ticks")}\t`);
    // Restarted, it does not run @reboot again in this session.
    expect(await s.run("svstop cron")).toBe("");
    expect(await s.run("svstart cron")).toBe("");
    await expect.poll(() => s.run("services cron"), { timeout: 15_000 }).toMatch(/^cron +0\.2\.2 +running +\d+/m);
    // A crontab changed is read at once (crontab tells the service); removed, nothing more runs.
    await write("tmp/tab2", "* * * * * echo second >> /tmp/second\n");
    expect(await sh("crontab /tmp/tab2")).toBe("");
    await expect.poll(() => read("tmp/second"), { timeout: 15_000 }).toContain("second\n");
    expect(await sh("crontab -r; crontab -l; echo $?")).toBe("no crontab for user\n1\n");
    const ticks = await read("tmp/second");
    await new Promise((r) => setTimeout(r, 2500));
    expect(await read("tmp/second")).toBe(ticks);
    expect(await read("tmp/reboots")).toBe("up\n");
  }, 120_000);

  it("runs a job marked run-if-missed once at the start if its time passed, and no other missed job", async () => {
    // Once a year at most (29 February), last run in 1970: its last due time is after that.
    const caught = "0 3 29 2 * echo caught >> /tmp/caught", missed = "0 3 29 2 * echo missed >> /tmp/missed";
    await write("tmp/tab3", `# run-if-missed\n${caught}\n${missed}\n`);
    expect(await sh("crontab /tmp/tab3")).toBe("");
    await write("home/.config/cron/state", `${key(caught)} 60 60\n${key(missed)} 60 60\n`);
    expect(await s.run("svstop cron")).toBe("");
    expect(await s.run("svstart cron")).toBe("");
    await expect.poll(() => read("tmp/caught"), { timeout: 20_000 }).toBe("caught\n");
    // Its run is kept in the state, so a later start does not run it again.
    await expect.poll(() => read("home/.config/cron/state"), { timeout: 10_000 }).toMatch(new RegExp(`^${key(caught)} (?!60 )\\d+ 60$`, "m"));
    expect(await s.run("svstop cron")).toBe("");
    expect(await s.run("svstart cron")).toBe("");
    await new Promise((r) => setTimeout(r, 2000));
    expect(await read("tmp/caught")).toBe("caught\n");
    expect(await read("tmp/missed")).toBe("");
    expect(await s.run("svkill cron")).toBe("");
  }, 120_000);

  it("tells the desktop of a job that fails once until it next succeeds, by its program alone, never its command line", async () => {
    if (!(await s.kernel.load("wimp")).ok) throw new Error("no Wimp");
    await write("tmp/tab4", "* * * * * false secret-token\n");
    expect(await sh("crontab /tmp/tab4")).toBe("");
    expect(await s.run("svload /tmp/cron.json")).toBe("");
    const told = () => (s.host.displayed as unknown as { type: string; body: string }[]).filter((d) => d.type === "notify");
    await expect.poll(async () => (await read("run/cron-runs")).match(/\texit 1$/gm)?.length ?? 0, { timeout: 20_000 }).toBeGreaterThanOrEqual(1);
    // (A minute a second: it has failed again by now, and is not told again.)
    await new Promise((r) => setTimeout(r, 3000));
    expect(told()).toHaveLength(1);
    expect(told()[0]!.body).toBe("A task running 'false' ended with status 1. Its output is in the system log (*services cron).");
    expect(await s.run("svkill cron")).toBe("");
  }, 120_000);
});
