// The `ossys` command, run as the user runs it: a Node process of its own, booting OSSys from the image `pnpm image`
// built (the tests are skipped without one).
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_IMAGE } from "../src/system.ts";

const MAIN = new URL("../src/main.ts", import.meta.url).pathname;
const here = mkdtempSync(join(tmpdir(), "ossys-cli-"));
// (Its cache on disk in a directory of the test's own.)
const cache = join(here, "cache");
const ossys = (args: string[], input?: string, cwd?: string) => new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
  const child = execFile("node", [MAIN, ...args], { timeout: 60_000, cwd, env: { ...process.env, XDG_CACHE_HOME: cache } }, (e, stdout, stderr) => done({ code: e ? (typeof e.code === "number" ? e.code : -1) : 0, stdout, stderr }));
  child.stdin!.end(input ?? "");
});

afterAll(() => rmSync(here, { recursive: true, force: true }));

describe.skipIf(!existsSync(new URL("manifest.json", DEFAULT_IMAGE)))("ossys run", () => {
  it("runs a program, carries standard input and output, and gives back its status", async () => {
    expect(await ossys(["run", "/bin/echo", "hi"])).toEqual({ code: 0, stdout: "hi\n", stderr: "" });
    expect(await ossys(["run", "tr", "a-z", "A-Z"], "piped in\n")).toMatchObject({ code: 0, stdout: "PIPED IN\n" });
    expect(await ossys(["run", "sh", "-c", "echo oops >&2; exit 3"])).toEqual({ code: 3, stdout: "", stderr: "oops\n" });
    expect((await ossys(["run", "/bin/nothing-here"])).code).toBe(127);
  }, 30_000); // (Four starts from an empty cache: past the default five seconds when the whole suite runs beside it.)

  it("ends quietly when its output's reader has gone: the program's write fails as for any pipe (yes | head -1)", async () => {
    const child = spawn("node", [MAIN, "run", "yes"], { env: { ...process.env, XDG_CACHE_HOME: cache }, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (b: Buffer) => { err += b; });
    await new Promise<void>((got) => child.stdout.once("data", () => { child.stdout.destroy(); got(); }));
    const code = await new Promise<number | null>((done) => child.on("exit", (c) => done(c)));
    expect({ code, err }).toEqual({ code: 141, err: "" });
  }, 30_000);

  it("ends for SIGTERM with status 143, killing a program that ignores it after a grace period", async () => {
    const child = spawn("node", [MAIN, "run", "sh", "-c", "trap '' TERM; echo up; sleep 1000"], { env: { ...process.env, XDG_CACHE_HOME: cache }, stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((up) => child.stdout.on("data", (b: Buffer) => { if (String(b).includes("up")) up(); }));
    const ended = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
    child.kill("SIGTERM");
    expect(await ended).toBe(143);
  }, 30_000);

  it("mounts a directory of the computer, read and write, or read-only", async () => {
    const dir = join(here, "mounted");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "a.txt"), "from the host\n");
    symlinkSync("a.txt", join(dir, "link"));
    const r = await ossys(["run", "--mount", `${dir}:/work`, "--env", "WHO=test", "sh", "-c", "pwd; cat link; echo \"$WHO wrote\" > sub/b.txt; mv sub/b.txt c.txt; ln c.txt d.txt; chmod 600 d.txt; stat -c %h d.txt"]);
    expect(r).toMatchObject({ code: 0, stdout: "/work\nfrom the host\n2\n" });
    expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("test wrote\n");
    const ro = await ossys(["run", "--mount", `${dir}:/work:ro`, "sh", "-c", "cat /work/a.txt; echo x > /work/z"]);
    expect(ro.code).not.toBe(0);
    expect(ro.stdout).toBe("from the host\n");
    expect(ro.stderr).toMatch(/Read-only file system/);
    expect(existsSync(join(dir, "z"))).toBe(false);
    // Under a mount point of several levels, realpath finds each part (the parts above are only directories made for it).
    expect(await ossys(["run", "--mount", `${dir}:/a/b/c`, "realpath", "/a/b/c/a.txt", "/a/b"])).toMatchObject({ code: 0, stdout: "/a/b/c/a.txt\n/a/b\n" });
    // Run from inside a mounted directory, the program starts in the same place in OSSys.
    expect(await ossys(["run", "--mount", `${here}:/w`, "--mount", `${dir}:/work`, "pwd"], "", join(dir, "sub"))).toMatchObject({ code: 0, stdout: "/work/sub\n" });
  }, 30_000);

  it("keeps the image's blobs on disk between runs, and fetches again one that is wrong", async () => {
    const blobs = join(cache, "ossys", "image");
    rmSync(blobs, { recursive: true, force: true });
    expect(await ossys(["run", "--no-cache", "/bin/echo", "a"])).toMatchObject({ code: 0, stdout: "a\n" });
    expect(existsSync(blobs)).toBe(false);
    expect(await ossys(["run", "/bin/echo", "b"])).toMatchObject({ code: 0, stdout: "b\n" });
    const kept = readdirSync(blobs);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.every((n) => /^[0-9a-f]{64}$/.test(n))).toBe(true);
    for (const n of kept) truncateSync(join(blobs, n), 1);
    expect(await ossys(["run", "/bin/echo", "c"])).toMatchObject({ code: 0, stdout: "c\n" });
  }, 30_000);

  it("with --services, starts services on demand: the Log service on /dev/log", async () => {
    const r = await ossys(["run", "--services", "sh", "-c", "logger -t tester hello; for i in 1 2 3 4 5 6 7 8 9 10; do logread | grep -q hello && break; sleep 0.3; done; logread -e tester; exit 4"]);
    expect(r).toMatchObject({ code: 4, stdout: expect.stringMatching(/ossys user\.notice tester: hello\n$/), stderr: "" });
    expect((await ossys(["run", "logread"])).code).not.toBe(0);
  }, 30_000);
});

describe("ossys publish", () => {
  it("checks !Info and zips the application, keeping modes and links", async () => {
    const app = join(here, "!Demo");
    mkdirSync(join(app, "lib"), { recursive: true });
    writeFileSync(join(app, "!Run"), "#!/bin/sh\necho demo\n");
    chmodSync(join(app, "!Run"), 0o755);
    writeFileSync(join(app, "lib", "data.txt"), "x".repeat(4000));
    symlinkSync("../!Run", join(app, "lib", "run"));
    expect(await ossys(["publish", app])).toMatchObject({ code: 1, stderr: expect.stringMatching(/there is no !Info/) });

    writeFileSync(join(app, "!Info"), "# The demo\nname = \"Demo\"\nversion = \"1.0\"\n");
    expect(await ossys(["publish", app])).toMatchObject({ code: 1, stderr: expect.stringMatching(/not a semantic version/) });
    writeFileSync(join(app, "!Info"), "name = \"Demo\"\nversion = \"1.0.0\"\npermissions = [\"net:example.com\"]\n[filetypes]\n\"&ABC\" = \"Demo level\"\n");
    const out = join(here, "demo.zip");
    const r = await ossys(["publish", app, "-o", out]);
    expect(r).toMatchObject({ code: 0, stdout: expect.stringMatching(/Demo 1\.0\.0, 6 entries/) });
    if (!existsSync(new URL("manifest.json", DEFAULT_IMAGE))) return;
    // Unpacked by OSSys's own unzip, in OSSys.
    const unpacked = await ossys(["run", "--mount", `${here}:/w:ro`, "sh", "-c", "cd /tmp && unzip -q /w/demo.zip && ls -l '!Demo/!Run' && readlink '!Demo/lib/run' && cat '!Demo/!Info' | head -1 && wc -c < '!Demo/lib/data.txt'"]);
    expect(unpacked.stdout).toMatch(/^-rwxr-xr-x .* !Demo\/!Run\n\.\.\/!Run\nname = "Demo"\n4000\n$/);
  }, 30_000);
});
