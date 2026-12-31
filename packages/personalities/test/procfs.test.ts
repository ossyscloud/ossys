// /proc as the shell, coreutils, Python and a C program see it: whole stack, in Node.
import { existsSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags, type Client, type DesktopWimp, type FsDescriptor, type FsFileswitch, type KernelProcess, type SystemPersonalities } from "@ossys/abi";
import { pythonBuilt, pythonFiles } from "./python-port.ts";
import { bootStack, type Stack } from "./stack.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const programs = new URL("../../../.cache/programs/", import.meta.url);
if (!pythonBuilt) throw new Error("The ports are not built. Run: pnpm image");
if (!existsSync(new URL("posix/procfstest.wasm", programs))) throw new Error("The test programs are not built. Run: pnpm image");

let s: Stack;

beforeAll(async () => {
  const files: Record<string, URL> = {
    "bin/bash": new URL("bin/bash", out), "bin/grep": new URL("bin/grep", out),
    "bin/posix/procfstest": new URL("posix/procfstest.wasm", programs),
    "bin/ps": new URL("bin/ps", out), "bin/top": new URL("usr/bin/top", out),
    "bin/posix/threadtest": new URL("posix/threadtest.wasm", programs),
  };
  for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", out);
  pythonFiles(files);
  s = await bootStack(files, {}, { mounts: "/=memfs /home=ramfs /tmp=tmpfs /dev=devfs /proc=procfs", volumes: "memfs=4g ramfs=64m tmpfs=16m" });
  await s.root.createDirAtAsync("etc", 0o755);
  // A confined personality of the test's own: bash marked as its program, as a confined personality's recipe marks its program.
  const put = async (path: string, bytes: Uint8Array, mode = 0o644) => {
    const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, mode);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(bytes);
    await f.value.dropAsync();
  };
  const enc = new TextEncoder(), section = enc.encode("\x0dossys.confinetst");
  await put("bin/cbash", Uint8Array.from([...readFileSync(new URL("bin/bash", out)), 0, section.length, ...section]), 0o755);
  for (const d of ["usr/lib/personalities", "home/ro"]) await s.root.createDirAtAsync(d, 0o755);
  await put("usr/lib/personalities/tst.json", enc.encode(JSON.stringify({
    name: "tst", title: "Test programs", version: "0.1.0", kind: "confined", launch: ["/bin/cbash"], recognise: [{ suffix: [",zzz"] }],
    reach: { interfaces: ["ossys:kernel/process"], files: { "/home": "rw", "/home/ro": "ro" }, settings: { "personalities.tst.folder": "ro" }, starts: ["/bin/cbash", "/bin/cat", "/bin/sleep"] },
  })));
  // A second, for the rules every confined program is held to (ADR 0108): /home and /proc and /dev/pts in its reach, every program in /bin.
  await put("bin/cbash2", Uint8Array.from([...readFileSync(new URL("bin/bash", out)), 0, section.length, ...enc.encode("\x0dossys.confinetsp")]), 0o755);
  await put("usr/lib/personalities/tsp.json", enc.encode(JSON.stringify({
    name: "tsp", title: "Test programs 2", version: "0.1.0", kind: "confined", launch: ["/bin/cbash2"], recognise: [{ suffix: [",zzy"] }],
    reach: { interfaces: ["ossys:kernel/process"], files: { "/home": "rw", "/proc": "ro", "/dev/ptmx": "rw", "/dev/pts": "rw" }, starts: ["/bin"] },
  })));
  // A third, Python marked so, for what a confined program may ask of the Personalities module (ADR 0136).
  await put("bin/cpython", Buffer.concat([readFileSync(files["bin/python"]!), Uint8Array.of(0, section.length), enc.encode("\x0dossys.confinetsq")]), 0o755);
  await put("usr/lib/personalities/tsq.json", enc.encode(JSON.stringify({
    name: "tsq", title: "Test programs 3", version: "0.1.0", kind: "confined", launch: ["/bin/cpython"], recognise: [{ suffix: [",zzx"] }],
    reach: { interfaces: ["ossys:kernel/process", "ossys:system/personalities", "ossys:desktop/wimp"], files: { "/usr": "ro", "/home": "rw", "/tmp": "rw" }, starts: [] },
  })));
  // (Confined where the user chose it (ADR 0138): these tests are of what confinement does, so the user has.)
  s.host.display.options = [...(s.host.display.options ?? []), ["personalities.confined", "tst,tsp,tsq"]];
  await put("etc/secret", enc.encode("secret\n"));
  await put("home/mine", enc.encode("mine\n"));
  expect((await s.root.symlinkAtAsync("/etc/secret", "home/link")).ok).toBe(true);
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

describe("/proc seen from a C program", () => {
  it("passes procfstest: the process itself, its links and descriptors, the system's files, another process", async () => {
    const out = await s.run("/bin/posix/procfstest", 30_000);
    expect(out.split("\n").filter((l) => !l.startsWith("ok "))).toEqual(["procfstest: all passed", ""]);
  }, 60_000);
});

describe("/proc seen from bash and coreutils", () => {
  it("cats the system files", async () => {
    const [uptime, load, version] = (await bash("cat /proc/uptime /proc/loadavg /proc/version")).trim().split("\n");
    expect(uptime).toMatch(/^\d+\.\d\d \d+\.\d\d$/);
    expect(load).toMatch(/^\d+\.\d\d \d+\.\d\d \d+\.\d\d \d+\/\d+ \d+$/);
    expect(version).toMatch(/^OSSys version 0\.7\.23 \(ossys@browser\) \(wasm32\) #1 /);
    // A file of size 0 with content: wc counts what is read, and cat and head cope.
    expect(Number(await bash("wc -c < /proc/uptime"))).toBeGreaterThan(8);
    expect(Number(await bash("wc -c /proc/loadavg | cut -d' ' -f1"))).toBeGreaterThan(14);
    expect(await bash("head -c 3 /proc/version; echo")).toBe("OSS\n");
    expect(await bash("stat -c '%A %s' /proc/uptime")).toBe("-r--r--r-- 0\n");
  }, 60_000);

  it("shows the process itself under self: cat is cat, and the shell's own pid is in /proc", async () => {
    const out = await bash("cat /proc/self/stat; echo $$");
    const [stat, shell] = out.trim().split("\n") as [string, string];
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    expect(stat).toMatch(/^\d+ \(cat\) /);
    // cat's parent is the shell, whose pid is $$.
    expect(f[1]).toBe(shell);
    expect(Number(stat.split(" ")[0])).toBeGreaterThan(Number(shell));
    const [listed, same] = (await bash("ls /proc | grep -x $$; echo $$")).trim().split("\n");
    expect(listed).toBe(same);
    expect(await bash("ls /proc | grep -c -x -e self -e thread-self -e uptime -e meminfo")).toBe("4\n");
    expect(await bash("ls -l /proc | grep ' self'")).toMatch(/self -> \d+\n$/);
    expect(await bash("p=$(readlink /proc/self); [ \"$p\" -gt $$ ] && echo yes")).toBe("yes\n");
    expect(await bash("cat /proc/$$/cmdline | tr '\\0' ' '; echo")).toBe("/bin/bash /tmp/script.sh \n");
    // A script is known by its own name, as in the task list.
    expect(await bash("cat /proc/$$/comm")).toBe("script.sh\n");
    expect(await bash("grep -E '^(Name|Threads):' /proc/$$/status | tr '\\t' ' '")).toBe("Name: script.sh\nThreads: 1\n");
  }, 60_000);

  it("lists a process while it runs and not after it is killed", async () => {
    expect(await bash("sleep 100 & p=$!; [ -e /proc/$p/stat ] && echo up; tr '\\0' ' ' < /proc/$p/cmdline; echo; kill $p; wait $p 2>/dev/null; [ -e /proc/$p ] || echo gone"))
      .toBe("up\nsleep 100 \ngone\n");
  }, 60_000);

  it("gives the descriptors of the process itself, and its exe, as links", async () => {
    expect(await bash("readlink /proc/self/exe")).toBe("/bin/readlink\n");
    expect(await bash("cd /tmp && readlink /proc/self/cwd")).toBe("/tmp\n");
    expect(await bash("ls -l /proc/self/fd | tail -n +2 | tr -s ' ' | cut -d' ' -f1,9- | cut -c1,12- | sort -n | head -n 3")).toMatch(/^l0 -> \S+\nl1 -> \S+\nl2 -> \S+\n$/);
    expect(await bash("tty")).toBe("/dev/console\n");
    expect(await bash("echo hi > /tmp/f; readlink /proc/self/fd/0 < /tmp/f; readlink /proc/self/fd/1 | cat")).toMatch(/^\/tmp\/f\npipe:\[\d+\]\n$/);
  }, 60_000);

  it("is read-only", async () => {
    expect(await bash("echo x > /proc/uptime; echo status=$?")).toMatch(/Permission denied\nstatus=1\n$/);
    expect(await bash("mkdir /proc/x; echo status=$?")).toMatch(/\nstatus=1\n$/);
    // (-f: the file has no write bit, so without it rm asks first, as on Linux, and the console has no answer.)
    expect(await bash("rm -f /proc/uptime; echo status=$?")).toMatch(/\nstatus=1\n$/);
  }, 60_000);

  it("runs uptime and nproc", async () => {
    expect(await bash("uptime")).toMatch(/up .*load average: \d+\.\d\d, \d+\.\d\d, \d+\.\d\d\n$/);
    expect(await bash("nproc")).toMatch(/^[1-9]\d*\n$/);
  }, 60_000);

  it("gives df the mount table through /proc/self/mountinfo, with the output it had", async () => {
    const rows = (await bash("df -TP")).trim().split("\n").slice(1).map((l) => l.trim().split(/\s+/));
    // (df leaves out pseudo filing systems such as devfs and proc unless asked.)
    expect(rows.map((r) => r.at(-1)).sort()).toEqual(["/", "/home", "/tmp"]);
    expect(rows.find((r) => r.at(-1) === "/home")!.slice(0, 2)).toEqual(["ramfs", "memfs"]);
    expect(await bash("df -a | grep -c ' /proc$'")).toBe("1\n");
    // The device numbers df is given are the ones stat gives.
    const info = (await bash("cat /proc/self/mountinfo")).trim().split("\n").map((l) => l.split(" "));
    expect(info.map((l) => l[4])).toEqual(["/", "/home", "/tmp", "/dev", "/proc"]);
    const devs = (await bash("stat -c %d / /home /tmp /dev /proc")).trim().split("\n").map(Number);
    // musl's dev_t for major 0 is the minor number itself.
    expect(info.map((l) => Number(l[2]!.split(":")[1]))).toEqual(devs);
    expect(info.map((l) => l[2]!.split(":")[0])).toEqual(["0", "0", "0", "0", "0"]);
    expect(await bash("cat /proc/mounts")).toBe(await bash("cat /etc/mtab"));
    // Proof that df reads mountinfo: put another /proc under it and df follows what that says.
    expect(await s.run("unmount /proc")).toBe("");
    expect(await s.run("mount /proc tmpfs")).toBe("");
    expect(await bash("mkdir -p /proc/self && echo \"1 1 0:$(stat -c %d /) / / rw - memfs faked rw\" > /proc/self/mountinfo && df -P / | tail -n 1 | cut -d' ' -f1; rm /proc/self/mountinfo; rmdir /proc/self")).toBe("faked\n");
    expect(await s.run("unmount /proc")).toBe("");
    expect(await s.run("mount /proc procfs")).toBe("");
    expect(await bash("df -P / | tail -n 1 | cut -d' ' -f1")).toBe("memfs\n");
  }, 90_000);

  it("gives ps (procps') a view of the tasks, with the terminal each is on", async () => {
    // bash runs on the console, which the Supervisor gave its group: the console is its terminal, and ps's.
    const shown = await bash("ps -o pid,tty,comm; tty; stat -c '%t:%T' /dev/null /dev/tty /dev/console $(tty); ps -e -o comm | grep -c '^ps$'; sleep 5 </dev/null >/dev/null 2>&1 & ps -p $! -o tty=; kill $!");
    const lines = shown.trim().split("\n");
    expect(lines[0]).toMatch(/^\s*PID TT\s+COMMAND$/);
    expect(lines.slice(1, 3).map((l) => l.trim().split(/\s+/).slice(1).join(" "))).toEqual(["console script.sh", "console ps"]);
    expect(lines.slice(3)).toEqual(["/dev/console", "1:3", "5:0", "5:1", "5:1", "1", "console"]);
    }, 60_000);

  it("has a directory per thread in task/, with each thread's name, as threadtest, ps -L, ps -T and top -H see it", async () => {
    const out = await s.run("/bin/posix/threadtest tasks", 30_000);
    expect(out.split("\n").filter((l) => !l.startsWith("ok "))).toEqual(["threadtest tasks: all passed", ""]);
    const shown = await bash("/bin/posix/threadtest named 8000 & p=$!; sleep 2; ps -L -o pid=,lwp=,comm= -p $p; ps -T -o spid=,comm= -p $p; top -H -b -n 1 -p $p | grep -c posix/t; kill $p");
    const [l1, l2, l3, t1, t2, t3, top] = shown.trim().split("\n").map((l) => l.trim().split(/\s+/));
    expect([l1, l2, l3].map((l) => l![2])).toEqual(["threadtest", "sleeper-a", "sleeper-b"]);
    expect(new Set([l1, l2, l3].map((l) => l![0])).size).toBe(1);
    expect(l1![1]).toBe(l1![0]);
    expect([t1, t2, t3].map((l) => l!.join(" "))).toEqual([l1, l2, l3].map((l) => `${l![1]} ${l![2]}`));
    expect(top).toEqual(["3"]);
  }, 60_000);
});

describe("/proc seen from Python", () => {
  it("reads the files, descriptors and links", async () => {
    expect(await python(`
import os
print(os.cpu_count() >= 1)
status = open('/proc/self/status').read()
print(status.split('\\n')[0], 'Pid:\\t%d' % os.getpid() in status)
print(sorted(int(n) for n in os.listdir('/proc/self/fd'))[:3])
print(os.readlink('/proc/self/exe'), os.readlink('/proc/self/cwd') == os.getcwd(), os.readlink('/proc/self') == str(os.getpid()))
print(os.stat('/proc/self/exe').st_size > 1000, os.path.islink('/proc/self/exe'), os.path.exists('/proc/self/exe'))
print(str(os.getpid()) in os.listdir('/proc'), os.stat('/proc/uptime').st_size, len(open('/proc/uptime').read()) > 8)
fields = open('/proc/self/stat').read()
print(fields.split(' ')[0] == str(os.getpid()), fields[fields.rindex(')') + 2] in 'RS', len(fields[fields.rindex(')') + 2:].split(' ')) + 2)
mem = dict(l.split(':') for l in open('/proc/meminfo').read().splitlines())
print(mem['MemTotal'].strip(), os.sysconf('SC_PAGE_SIZE'))
print(os.statvfs('/proc').f_blocks, os.statvfs('/proc').f_flag)
`)).toBe("True\nName:\tscript.py True\n[0, 1, 2]\n/bin/python True True\nTrue True True\nTrue 0 True\nTrue True 52\n1048576 kB 65536\n0 2\n");
  }, 60_000);
});

describe("a confined program", () => {
  it("reaches only its manifest's files and programs, and sees and signals only its own; an unconfined one as before", async () => {
    // (A space in each command keeps bash from treating the words as its own.)
    // (Not there for it is what a path outside its reach is; a program it can see but its reach does not name is refused.)
    const held = await bash([
      "sleep 60 & outside=$!",
      "cp /bin/cat /home/cat2",
      `/bin/cbash -c 'cat /home/mine; cat /etc/secret; cat /home/../etc/secret; cat /home/link; cat /proc/'$outside'/status; cat /proc/self/status;
        test -w /home/ro || echo ro not writable; test -w /home/mine && echo mine writable; echo x > /home/ro/new; echo y > /home/new && cat /home/new; /bin/grep x /home/mine; /home/cat2 /home/mine;
        kill -0 '$outside' || echo no signal; kill -0 $$ && echo own signal; cd /; echo /*' 2>&1`,
      "kill $outside; wait $outside 2>/dev/null; true",
    ].join("\n"));
    const gone = (path: string) => `cat: ${path}: No such file or directory`;
    expect(held.split("\n")).toEqual([
      "mine", gone("/etc/secret"), gone("/home/../etc/secret"), gone("/home/link"), expect.stringMatching(/^cat: \/proc\/\d+\/status: No such file/), gone("/proc/self/status"),
      "ro not writable", "mine writable", "/bin/cbash: line 2: /home/ro/new: Read-only file system", "y", "/bin/cbash: line 2: /bin/grep: No such file or directory",
      "/bin/cbash: line 2: /home/cat2: Permission denied", expect.stringMatching(/kill: \(\d+\) - No such process$/), "no signal", "own signal", "/bin /dev /home", "",
    ]);
    // The same, unconfined.
    expect(await bash("cat /etc/secret /home/link; test -w /home/ro && echo ro writable; echo x > /home/ro/new && cat /home/ro/new")).toBe("secret\nsecret\nro writable\nx\n");
  }, 60_000);

  it("runs as any other program of the user's while its personality is not chosen to be confined (ADR 0138), and is held again once it is", async () => {
    const chosen = s.host.display.options;
    s.host.display.options = chosen?.filter(([n]) => n !== "personalities.confined");
    try {
      expect(await bash("/bin/cbash -c 'cat /etc/secret /home/link; echo x > /home/ro/new2 && echo writes'")).toBe("secret\nsecret\nwrites\n");
      // (What ADR 0169 holds back from a confined one: a dot-name of /home, an application's !Boot, the kernel's log, the keyboard, UDP of others.)
      expect(await bash([
        `/bin/python -c 'import socket; s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind(("127.0.0.1", 45459)); open("/tmp/bound", "w").close(); print(s.recvfrom(9)[0].decode())' & until [ -e /tmp/bound ]; do sleep 0.1; done`,
        `/bin/cbash -c 'cd /home; mkdir -p "!U" && echo x > .untickedrc && mv .untickedrc .untickedrc2 && echo x > "!U/!Boot" && head -c 1 /proc/kmsg > /tmp/k && [ -s /tmp/k ] && echo all; echo -n hello > /dev/udp/127.0.0.1/45459'`, "wait",
        `/bin/python -c 'import os, pty, signal
p, f = pty.fork()
if p == 0:
    signal.signal(signal.SIGTTOU, signal.SIG_IGN); c = os.fork()
    if c == 0: os.setpgid(0, 0); os.execv("/bin/cbash", ["cbash", "-c", "/bin/python -c \\"import os, signal; signal.signal(signal.SIGTTOU, signal.SIG_IGN); os.tcsetpgrp(0, os.getppid()); os.tcsetpgrp(0, os.getsid(0)); print(\\\\\\"took\\\\\\")\\"; true"])
    os.waitpid(c, 0); os._exit(0)
out = b""
while True:
    try: b = os.read(f, 99)
    except OSError: break
    if not b: break
    out += b
print(out.decode().strip())'`, "rm -f /home/.untickedrc2",
      ].join("\n"))).toBe("all\nhello\ntook\n");
    } finally { s.host.display.options = chosen; }
    expect(await bash("/bin/cbash -c 'cat /etc/secret' 2>&1; true")).toBe("cat: /etc/secret: No such file or directory\n");
    // Output and errors handed over as one: closing one of them, as bash does after a command's own 2>&1, leaves the other.
    expect(await bash("/bin/cbash -c 'cat /none 2>&1; echo on' 2>&1 | cat")).toBe("cat: /none: No such file or directory\non\n");
  }, 60_000);

  it("may not change /home/!Boot by any spelling, link or rename, nor see its sessions and Recovery; sees and signals only its own tree; opens no other terminal", async () => {
    for (const d of ["home/!Boot", "home/!Boot/snapshots", "home/!Boot/Recovery"]) await s.root.createDirAtAsync(d, 0o755);
    for (const [path, text] of [["home/!Boot/!Run", "echo run\n"], ["home/!Boot/Recovery/doc", "kept\n"]]) {
      const f = await s.root.openAtAsync(path!, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
      if (!f.ok) throw new Error(f.error);
      await f.value.writeAsync(new TextEncoder().encode(text));
      await f.value.dropAsync();
    }
    expect((await s.root.symlinkAtAsync("/home/!Boot", "home/bootlink")).ok).toBe(true);
    const held = await bash([
      // (Another entry into the same personality, and a pseudo-terminal of an unconfined program's, not its session's.)
      "/bin/cbash2 -c 'sleep 20' & other=$!",
      "/bin/python -c 'import os,time; m,s=os.openpty(); print(os.ttyname(s), flush=True); time.sleep(20)' > /tmp/pty.txt 2>&1 & py=$!",
      "for i in $(seq 1 50); do [ -s /tmp/pty.txt ] && break; sleep 0.2; done; pty=$(cat /tmp/pty.txt)",
      `/bin/cbash2 -c 'test -w "/home/!Boot/!Run" || echo not writable; test -w "/home/!Boot" || echo nor its directory; echo x > "/home/!Boot/!Run"; echo x > "/home/!BOOT/new"; echo x > /home/bootlink/new2; mv "/home/!Boot" /home/b2; ls -A "/home/!Boot"; cat "/home/!Boot/Recovery/doc";
        sleep 20 & mine=$!; kill -0 $mine && echo own child; test -d /proc/$mine && echo its own in /proc; kill -0 '$other' || echo not the other; test -d /proc/'$other' || echo nor in /proc;
        timeout 2 cat '"$pty"'; ls /dev/pts; ls /proc | grep kmsg || cat /proc/kmsg; kill $mine' 2>&1`,
      "ls $pty; kill $other $py",
    ].join("\n"));
    expect(held.split("\n")).toEqual([
      "not writable", "nor its directory", expect.stringMatching(/!Boot\/!Run: Read-only file system$/), expect.stringMatching(/!BOOT\/new: Read-only file system$/), expect.stringMatching(/bootlink\/new2: Read-only file system$/),
      expect.stringMatching(/^mv: cannot move .*Read-only file system$/), "'!Run'", expect.stringMatching(/^cat: .*Recovery\/doc.*: No such file or directory$/),
      "own child", "its own in /proc", expect.stringMatching(/kill: \(\d+\) - No such process$/), "not the other", "nor in /proc",
      expect.stringMatching(/^cat: \/dev\/pts\/\d+: No such file or directory$/),
      // (Its /dev/pts is empty, and the kernel's log is not there: ADR 0169.)
      "cat: /proc/kmsg: No such file or directory", expect.stringMatching(/^\/dev\/pts\/\d+$/), "",
    ]);
  }, 90_000);

  it("reaches what the user lent it as it started (ADR 0136), with its children, and nothing beside; read-only when lent so; not when started again without; and lends itself nothing", async () => {
    const enc = new TextEncoder();
    const put = async (path: string, text: string) => {
      const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
      if (!f.ok) throw new Error(f.error);
      await f.value.writeAsync(enc.encode(text));
      await f.value.dropAsync();
    };
    for (const d of ["etc/lent", "var", "var/ro"]) await s.root.createDirAtAsync(d, 0o755);
    await put("etc/lent/f", "lent\n");
    await put("var/ro/g", "ro\n");
    await s.root.symlinkAtAsync("/etc/secret", "etc/lent/out");
    // As the Filer lends: a module (unconfined) asks for the loans and starts the program with them as preopens named "lent".
    let c!: Client;
    await s.kernel.install({
      manifest: { title: `Lender ${Date.now()}`, version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:system/personalities@0.3", "ossys:kernel/process@0.2", "ossys:fs/fileswitch@0.3"] },
      init: (ctx) => { c = ctx.client; return {}; },
    });
    const personalities = await c.lookupAsync<SystemPersonalities>("ossys:system/personalities@0.3"), procs = await c.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
    const loan = async (path: string, writable: boolean) => { const r = await personalities.lendAsync(path, writable); if (!r.ok) throw new Error(r.error); return { name: "lent", dir: r.value }; };
    await put("tmp/lent.out", "");
    const stdio: FsDescriptor[] = [];
    const root = await (await c.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
    if (!root.ok) throw new Error(root.error);
    for (let i = 0; i < 3; i++) { const d = await root.value.openAtAsync("tmp/lent.out", FsOpenFlags.write | FsOpenFlags.append, 0); if (!d.ok) throw new Error(d.error); stdio.push(d.value); }
    // (The shell itself reads and writes; cat, its child, reads; a link and ".." lead nowhere; /etc lists only the loan.)
    const script = "read l < /etc/lent/f; echo $l; echo w > /etc/lent/new; cat /etc/lent/new /var/ro/g; cat /etc/secret; cat /etc/lent/../secret; cat /etc/lent/out; echo z > /var/ro/x; echo /etc/*; sleep 2";
    const child = await procs.startAsync("/bin/cbash", ["/bin/cbash", "-c", script], undefined, "/", stdio, [await loan("/etc/lent", true), await loan("/var/ro", false)], 0);
    if (!child.ok) throw new Error(child.error);
    const pid = await child.value.pidAsync();
    await expect.poll(async () => (await personalities.loansAsync(pid)).length, { timeout: 10_000 }).toBe(2);
    expect(await personalities.loansAsync(pid)).toEqual([{ path: "/etc/lent", writable: true }, { path: "/var/ro", writable: false }]);
    await child.value.waitAsync();
    const gone = (path: string) => `cat: ${path}: No such file or directory`;
    expect((await s.run("/bin/cat /tmp/lent.out")).split("\n")).toEqual([
      "lent", "w", "ro", gone("/etc/secret"), gone("/etc/lent/../secret"), gone("/etc/lent/out"), "/bin/cbash: line 1: /var/ro/x: Read-only file system", "/etc/lent", "",
    ]);
    // Started again with no loan, it reaches neither.
    expect(await bash("/bin/cbash -c 'cat /etc/lent/f /var/ro/g' 2>&1; true")).toBe(`${gone("/etc/lent/f")}\n${gone("/var/ro/g")}\n`);
    // A confined program cannot lend itself anything: the methods are not in its reach, and FileSwitch is not there for it.
    await put("tmp/lend.py", [
      "import ossys",
      "p = ossys.lookup('ossys:system/personalities@0.3')",
      "for name, call in (('lend', lambda: p.lend('/etc', True)), ('loans', lambda: p.loans(1)), ('fileswitch', lambda: ossys.lookup('ossys:fs/fileswitch@0.3'))):",
      "    try: call(); print(name, 'allowed')",
      "    except Exception as e: print(name, 'refused')",
      "print('done')",
    ].join("\n"));
    // (Nor is it told of the end of a process that is not its own: pidfd_open.)
    expect(await bash("sleep 60 & /bin/cpython -u -c 'import os; me = os.getpid(); print(os.pidfd_open(me) > 0); os.pidfd_open('$!')' 2>&1 | grep -v '^ '; /bin/python -c 'import os; print(os.pidfd_open('$!') > 0)'; kill $!", 60_000)).toBe("True\nTraceback (most recent call last):\nProcessLookupError: [Errno 3] No such process\nTrue\n");
    expect(await bash("/bin/cpython /tmp/lend.py 2>&1", 60_000)).toBe("lend refused\nloans refused\nfileswitch refused\ndone\n");
    // (Unconfined, the same calls are answered.)
    expect(await bash("/bin/python /tmp/lend.py 2>&1", 60_000)).toBe("lend allowed\nloans allowed\nfileswitch allowed\ndone\n");
  }, 120_000);

  it("reaches, started from a shell, the folder of the file it was started for, what OSSYS_LEND named, and the folder its setting names (ADR 0193)", async () => {
    const set = (path: string) => { s.host.display.options = [...(s.host.display.options ?? []).filter(([n]) => n !== "personalities.tst.folder"), ["personalities.tst.folder", path]]; };
    // (a,zzz, a file the personality recognises, run by its path: its folder is lent, and nothing beside it. At the top of a mount, the file alone.)
    const seen = "read l < /etc/games/data; echo ${l:-no data}; echo x > /etc/games/save && echo saved; [ -e /etc/secret ] && echo secret; [ -e /var/roms/r ] && echo roms; echo x > /var/roms/w && echo written; [ -e /tmp/alone.sh ] && echo tmp; echo end";
    expect(await bash(`mkdir -p /etc/games /var/roms; echo data > /etc/games/data; echo r > /var/roms/r; echo > /tmp/alone.sh; echo '${seen}' > /etc/games/a,zzz; chmod +x /etc/games/a,zzz; cp /etc/games/a,zzz /tmp/a,zzz; echo made`)).toBe("made\n");
    expect(await bash("cd /etc/games && ./a,zzz 2>/dev/null")).toBe("data\nsaved\nend\n");
    expect(await bash("/tmp/a,zzz 2>/dev/null")).toBe("no data\nend\n");
    // (posix_spawn's way, and the setting's folder, read-only, as it is at each start.)
    set("/var/roms/");
    expect(await python("import os; os.waitpid(os.posix_spawn('/etc/games/a,zzz', ['a,zzz'], {}, file_actions=[(os.POSIX_SPAWN_OPEN, 2, '/dev/null', os.O_WRONLY, 0)]), 0)")).toBe("data\nsaved\nroms\nend\n");
    set("/var/../etc");
    // (The variable is for the one start: neither the shell it was given to nor the program sees it. A confined program lends nothing by it.)
    const lent = (path: string) => bash(`OSSYS_LEND=${path} /bin/cbash -c 'echo [$OSSYS_LEND]; ${seen}' 2>/dev/null`);
    expect(await lent("/etc/games:/var/roms/r")).toBe("[]\ndata\nsaved\nroms\nwritten\nend\n");
    expect(await bash("/bin/cbash -c 'OSSYS_LEND=/etc/games /bin/cat /etc/games/data' 2>&1; true")).toBe("cat: /etc/games/data: No such file or directory\n");
    set("");
  }, 90_000);

  it("neither reads nor plants the system's scratch: /run, /tmp/.ossys and npm's cache are not there for it (ADR 0178)", async () => {
    const f = await s.root.openAtAsync("tmp/scratch.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`
import os
def tried(what, *args):
    try: return what(*args) or "done"
    except OSError as e: return type(e).__name__
os.chdir("/tmp")
os.makedirs("mine", exist_ok=True)
print([n for n in sorted(os.listdir(".")) if n.startswith((".npm", ".ossys"))])
for d in ("/run", "/tmp/.ossys", "/tmp/.npm"):
    print(d, tried(os.listdir, d), tried(lambda: open(d + "/x").read()), tried(lambda: open("/home/to" + d.replace("/", "-") + "/x").read()),
          tried(lambda: open(d + "/new", "x").close()), tried(os.mkdir, d), tried(os.rename, "mine", d), tried(os.symlink, "/home", d))
`));
    await f.value.dropAsync();
    // (Before the system has made them, when a guest might make them first; and after.)
    const none = (d: string) => `${d}${" FileNotFoundError".repeat(4)}`;
    const refused = (text: string) => {
      const [listed, ...rest] = text.trimEnd().split("\n");
      expect(listed).toBe("[]");
      expect(rest.map((l) => l.split(" ")[0])).toEqual(["/run", "/tmp/.ossys", "/tmp/.npm"]);
      for (const l of rest) { expect(l.startsWith(none(l.split(" ")[0]!))).toBe(true); expect(l).not.toContain("done"); }
    };
    refused(await bash("/bin/cpython /tmp/scratch.py 2>&1", 60_000));
    refused(await bash("mkdir -p /run /tmp/.ossys /tmp/.npm; for d in /run /tmp/.ossys /tmp/.npm; do echo x > $d/x; ln -s $d /home/to${d//\\//-}; done; /bin/cpython /tmp/scratch.py 2>&1", 60_000));
    expect(await bash("cat /run/x /tmp/.ossys/x /tmp/.npm/x; ls /run /tmp/.ossys /tmp/.npm | grep -c new; rm -r /run /tmp/.ossys /tmp/.npm")).toBe("x\nx\nx\n0\n");
  }, 120_000);

  it("is lent the file the user picks in the system's chooser (ADR 0139), and nothing beside it", async () => {
    // (The Wimp, and a module in the Filer's place: the pinboard's owner, which answers as the user picked.)
    if (!(await s.kernel.load("wimp")).ok) throw new Error("no wimp");
    let c!: Client;
    await s.kernel.install({
      manifest: { title: `Chooser ${Date.now()}`, version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:desktop/wimp@0.42"] },
      init: (ctx) => { c = ctx.client; return {}; },
    });
    const wimp = await c.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.42");
    if (!(await wimp.createPinboardAsync()).ok) throw new Error("no pinboard");
    const enc = new TextEncoder();
    await s.root.createDirAtAsync("etc/discs", 0o755);
    for (const [name, text] of [["a.ssd", "picked\n"], ["b.ssd", "beside\n"]]) {
      const f = await s.root.openAtAsync(`etc/discs/${name}`, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
      if (!f.ok) throw new Error(f.error);
      await f.value.writeAsync(enc.encode(text));
      await f.value.dropAsync();
    }
    const f = await s.root.openAtAsync("tmp/choose.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(enc.encode([
      "from ossys import wimp",
      "for p in ('/etc/discs/a.ssd',):",
      "    try: open(p); print('before: read')",
      "    except OSError: print('before: not found')",
      "c = wimp.choose_file('Insert a disc', '/etc/discs', ['ssd'])",
      "e = wimp.poll()",
      "while e['kind'] != 'file-chosen': e = wimp.poll()",
      "print(e['index'], e['text'])",
      "for p in ('/etc/discs/a.ssd', '/etc/discs/b.ssd'):",
      "    try: print(open(p).read().strip())",
      "    except OSError: print('not found')",
      "c.close()",
    ].join("\n")));
    await f.value.dropAsync();
    const ran = bash("/bin/cpython /tmp/choose.py 2>&1", 60_000);
    let asked = { kind: "none", target: 0, text: "" };
    for (let i = 0; i < 600 && asked.kind !== "file-choice-asked"; i++) asked = ((await wimp.pollAsync(100)) as { value: typeof asked }).value;
    expect(asked.text).toBe("cpython (tsq)\nInsert a disc\n/etc/discs\nssd\n");
    expect(await wimp.answerFileChoiceAsync(asked.target, ["/etc/discs/a.ssd"])).toEqual({ ok: true, value: undefined });
    expect(await ran).toBe("before: not found\n1 /etc/discs/a.ssd\npicked\nnot found\n");
    // Saving (ask-file, ADR 0164): the place chosen is lent before anything is there; what is beside it is not.
    const g = await s.root.openAtAsync("tmp/save.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!g.ok) throw new Error(g.error);
    await g.value.writeAsync(enc.encode([
      "from ossys import wimp",
      "c = wimp.ask_file('save', 'Save the disc', '/etc/discs', 'new.ssd', [('Discs', ['*.ssd'])], questions=[('Protect', [], 'off')])",
      "e = wimp.poll()",
      "while e['kind'] != 'file-chosen': e = wimp.poll()",
      "print(e['index'], e['text'], c.answer()['values'])",
      "for p in ('/etc/discs/new.ssd', '/etc/discs/other.ssd'):",
      "    try:",
      "        with open(p, 'w') as f: f.write('made')",
      "        print(open(p).read())",
      "    except OSError: print('refused')",
      "c.close()",
    ].join("\n")));
    await g.value.dropAsync();
    const saving = bash("/bin/cpython /tmp/save.py 2>&1", 60_000);
    asked = { kind: "none", target: 0, text: "" };
    for (let i = 0; i < 600 && asked.kind !== "file-choice-asked"; i++) asked = ((await wimp.pollAsync(100)) as { value: typeof asked }).value;
    expect(asked.text).toBe("cpython (tsq)\nSave the disc\n/etc/discs\n\nasked");
    expect(await wimp.fileAskedAsync(asked.target)).toMatchObject({ ok: true, value: { kind: "save", name: "new.ssd", replace: true, filters: [{ name: "Discs", patterns: ["*.ssd"] }] } });
    expect((await wimp.answerFileAskAsync(asked.target, ["/etc/discs/new.ssd"], { button: 0, filter: 0, values: ["on"], hidden: false })).ok).toBe(true);
    expect(await saving).toBe("1 /etc/discs/new.ssd ['on']\nmade\nrefused\n");
  }, 120_000);
});
