// The table of mounts and the size of each filing system, as df, stat -f and Python see them: whole stack, in Node.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { pythonBuilt, pythonFiles } from "./python-port.ts";
import { bootStack, type Stack } from "./stack.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
if (!pythonBuilt) throw new Error("The ports are not built. Run: pnpm image");

let s: Stack;

beforeAll(async () => {
  const files: Record<string, URL> = { "bin/bash": new URL("bin/bash", out), "bin/grep": new URL("bin/grep", out) };
  for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", out);
  pythonFiles(files);
  // What the desktop has: a root, two volumes of different size, and a read-only one.
  s = await bootStack(files, {}, { mounts: "/=memfs /home=ramfs /tmp=tmpfs /ro=rofs,ro /dev=devfs", volumes: "memfs ramfs=64m tmpfs=16m rofs=1m" });
  await s.root.createDirAtAsync("etc", 0o755);
  await s.root.createDirAtAsync("home/x", 0o755);
}, 120_000);

async function bash(script: string, timeout = 30_000): Promise<string> {
  const f = await s.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`${script}\n`));
  await f.value.dropAsync();
  return s.run("/bin/bash /tmp/script.sh", timeout);
}

async function python(script: string): Promise<string> {
  const f = await s.root.openAtAsync("tmp/script.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`${script}\n`));
  await f.value.dropAsync();
  return s.run("/bin/python /tmp/script.py", 60_000);
}

/** The rows of `df -P` (or -TP): one object per filing system, by mount point. */
function rows(text: string): Map<string, string[]> {
  const table = new Map<string, string[]>();
  for (const line of text.trim().split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    table.set(cols[cols.length - 1]!, cols);
  }
  return table;
}

describe("the mount table and filing system sizes", () => {
  it("gives /etc/mtab, listed and read-only, following run-time mounts", async () => {
    const mtab = "memfs / memfs rw,nosuid 0 0\nramfs /home memfs rw,nosuid 0 0\ntmpfs /tmp memfs rw,nosuid 0 0\nrofs /ro memfs ro,nosuid 0 0\ndevfs /dev devfs rw,nosuid 0 0\n";
    expect(await bash("cat /etc/mtab")).toBe(mtab);
    expect((await bash("ls /etc")).split(/\s+/).filter(Boolean)).toEqual(["fstab", "localtime", "mtab", "timezone"]);
    expect(await bash("ls -l /etc/mtab")).toMatch(new RegExp(`^-r--r--r-- 1 \\S+ \\S+ ${mtab.length} .* /etc/mtab\n$`));
    expect(await bash("echo x > /etc/mtab; echo status=$?")).toMatch(/Read-only file system\nstatus=1\n$/);
    // *unmount and *mount are the Supervisor's; the next open of the table sees the change.
    expect(await s.run("unmount /ro")).toBe("");
    expect(await bash("cat /etc/mtab")).toBe(mtab.replace("rofs /ro memfs ro,nosuid 0 0\n", ""));
    expect(await bash("df -P | wc -l")).toMatch(/^\s*4\n$/);
    expect(await s.run("mount /ro rofs ro")).toBe("");
    // A mount made later comes last.
    expect(await bash("cat /etc/mtab")).toBe(mtab.replace("rofs /ro memfs ro,nosuid 0 0\n", "").concat("rofs /ro memfs ro,nosuid 0 0\n"));
  }, 60_000);

  it("shows every mount once in df, with its type, size and use", async () => {
    const t = rows(await bash("df -TP"));
    // df leaves out pseudo filing systems such as devfs unless asked (-a).
    expect([...t.keys()].sort()).toEqual(["/", "/home", "/ro", "/tmp"]);
    expect(t.get("/home")!.slice(0, 2)).toEqual(["ramfs", "memfs"]);
    expect(t.get("/tmp")!.slice(0, 2)).toEqual(["tmpfs", "memfs"]);
    // Sizes are the volumes' limits (in 1K blocks), and used + available <= size.
    const nums = (m: string) => t.get(m)!.slice(2, 5).map(Number) as [number, number, number];
    expect(nums("/home")).toEqual([65536, 0, 65536]);
    expect(nums("/tmp")[0]).toBe(16384);
    expect(nums("/ro")).toEqual([1024, 0, 1024]);
    for (const m of t.keys()) {
      const [size, used, avail] = nums(m);
      expect(used + avail).toBeLessThanOrEqual(size);
    }
    expect(await bash("df -a | grep -c /dev")).toBe("1\n");
    expect(await bash("df -h /home /tmp | tail -n 2 | tr -s ' ' | cut -d' ' -f1,2")).toBe("ramfs 64M\ntmpfs 16M\n");
    expect(await bash("df /home/x | tail -n 1 | tr -s ' ' | cut -d' ' -f1,6")).toBe("ramfs /home\n");
    expect(await bash("df /nonexistent; echo status=$?")).toMatch(/No such file or directory\nstatus=1\n$/);
  }, 60_000);

  it("shows use growing as a file is written, and shrinking as it is removed", async () => {
    const used = async (m: string) => Number(rows(await bash("df -P"))!.get(m)![2]);
    const before = await used("/home");
    expect(await bash("dd if=/dev/zero of=/home/big bs=1024 count=2048 2>/dev/null; echo $?")).toBe("0\n");
    expect(await used("/home")).toBe(before + 2048);
    // Other volumes are not touched.
    expect(await used("/tmp")).toBeLessThan(64);
    expect(await bash("rm /home/big; echo $?")).toBe("0\n");
    expect(await used("/home")).toBe(before);
  }, 60_000);

  it("fills a volume up to its limit and no further (ENOSPC)", async () => {
    // /tmp holds 16 MiB.
    const r = await bash("dd if=/dev/zero of=/tmp/fill bs=1048576 count=20 2>&1 | grep -i 'space\\|copied'; df -P /tmp | tail -n 1 | tr -s ' ' | cut -d' ' -f2,4; rm /tmp/fill");
    expect(r).toMatch(/No space left on device/);
    expect(r).toMatch(/\n16384 0\n$/);
  }, 90_000);

  it("gives stat -f and device numbers", async () => {
    expect(await bash("stat -f -c '%T %S %b %a %l' /home")).toBe("tmpfs 4096 16384 16384 255\n");
    expect(await bash("stat -f -c '%T' /dev")).toBe("devfs\n");
    const devs = (await bash("stat -c %d / /home /tmp /ro /dev")).trim().split("\n").map(Number);
    expect(new Set(devs).size).toBe(5);
    expect(devs.every((d) => d > 0)).toBe(true);
    // A mount point is the mounted root, whatever it is reached through.
    expect(await bash("stat -c %d /home/. /tmp/.. /")).toBe(`${devs[1]}\n${devs[0]}\n${devs[0]}\n`);
  }, 60_000);

  it("answers Python's os.statvfs and shutil.disk_usage", async () => {
    expect(await python(`
import os, shutil
v = os.statvfs("/home")
print(v.f_bsize, v.f_frsize, v.f_blocks, v.f_bfree, v.f_bavail, v.f_namemax, v.f_flag)
u = shutil.disk_usage("/tmp")
print(u.total, u.used + u.free <= u.total, u.free <= u.total)
print(os.statvfs("/ro").f_flag & os.ST_RDONLY, os.stat("/ro").st_dev != os.stat("/").st_dev)
with open("/home/p.bin", "wb") as f:
    f.write(b"x" * 100000)
print(os.statvfs("/home").f_bfree == v.f_bfree - 25)
`)).toBe("4096 4096 16384 16384 16384 255 2\n16777216 True True\n1 True\nTrue\n");
  }, 60_000);
});
