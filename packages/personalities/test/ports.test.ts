// The ported software (bash, coreutils, grep, sed, awk) running on the whole stack in Node.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags, surfaceOf } from "@ossys/abi";
import type { DisplayEvent, RawInputKind } from "@ossys/kernel";
import { strip } from "../../quickjs/tools/strip.ts";
import { COMMAND, plan } from "../src/stops.ts";
import { Session } from "./stops-session.ts";
import { bootStack, type Stack } from "./stack.ts";
import { SharedStack, shutDown } from "../../test-kit/src/index.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
if (!existsSync(new URL("bin/bash", out))) throw new Error("The ports are not built. Run: pnpm image");

/** The stack most tests share: tidied after each (`shared.tidy`), booted again after one that failed. */
let s: Stack;
const files: Record<string, URL> = {};
const shared = new SharedStack(async () => {
  const s = await bootStack(files);
  for (const dir of ["sys", "etc"]) await s.root.createDirAtAsync(dir, 0o755);
  const motd = await s.root.openAtAsync("etc/motd", FsOpenFlags.write | FsOpenFlags.create, 0o644);
  if (motd.ok) { await motd.value.writeAsync(new TextEncoder().encode("Welcome to OSSys.\n")); await motd.value.dropAsync(); }
  return s;
});
/** The stacks a test boots for itself: shut down after it. */
const own: Stack[] = [];

beforeAll(async () => {
  for (const name of ["bash", "sh", "grep", "sed", "awk", "find", "xargs", "tar", "gzip", "gunzip", "zcat"]) files[`bin/${name}`] = new URL(`bin/${name}`, out);
  // coreutils is one binary under many names.
  for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", out);
  files["bin/hello"] = new URL("../../../.cache/programs/posix/hello.wasm", import.meta.url);
  files["bin/spawntest"] = new URL("../../../.cache/programs/posix/spawntest.wasm", import.meta.url);
  files["bin/abitest"] = new URL("../../../.cache/programs/posix/abitest.wasm", import.meta.url);
  files["bin/ctortest"] = new URL("../../../.cache/programs/posix/ctortest.wasm", import.meta.url);
  files["bin/templatetest"] = new URL("../../../.cache/programs/posix/templatetest.wasm", import.meta.url);
  files["bin/toolboxtest"] = new URL("../../../.cache/programs/posix/toolboxtest.wasm", import.meta.url);
  files["bin/qjs"] = new URL("bin/qjs", out);
  for (const name of ["trace", "debug", "debugserver"]) files[`bin/${name}`] = new URL(`../../../.cache/programs/system/${name}.wasm`, import.meta.url);
  files["bin/tlstest"] = new URL("../../../.cache/programs/posix/tlstest.wasm", import.meta.url);
  files["bin/cxxdltest"] = new URL("../../../.cache/programs/posix/cxxdltest.wasm", import.meta.url);
  files["usr/lib/libcxxdyn.so"] = new URL("../../../.cache/programs/cxx/libcxxdyn.so", import.meta.url);
  files["usr/lib/libc++.so"] = new URL("usr/lib/libc++.so", out);
  s = await shared.start();
}, 60_000);

afterEach(async ({ task }) => {
  for (const o of own.splice(0)) await shutDown(o);
  s = await shared.tidy(task.result?.state === "fail");
}, 60_000);

/** Runs a script with bash from the Supervisor and returns what it printed. */
async function bash(script: string): Promise<string> {
  const f = await s.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`${script}\n`));
  await f.value.dropAsync();
  return s.run("/bin/bash /tmp/script.sh", 30_000);
}

describe("bash with coreutils and grep", () => {
  it("runs builtins, arithmetic, loops and functions", async () => {
    expect(await bash("echo $((6 * 7)); for i in a b; do echo $i; done; f() { echo f:$1; }; f x")).toBe("42\na\nb\nf:x\n");
  }, 30_000);

  it("a WASI program started with 2>&1 that closes its output keeps its errors", async () => {
    // (close(1), then write(2, "here\n"): fd_close and fd_write of wasi_snapshot_preview1, and nothing else.)
    const wasm = "AGFzbQEAAAABEQNgAX8Bf2AEf39/fwF/YAAAAkUCFndhc2lfc25hcHNob3RfcHJldmlldzEIZmRfY2xvc2UAABZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCGZkX3dyaXRlAAEDAgECBQMBAAEHEwIGbWVtb3J5AgAGX3N0YXJ0AAIKFAESAEEBEAAaQQJBAEEBQRAQARoLCxMBAEEACw0IAAAABQAAAGhlcmUK";
    expect(await bash(`cd /tmp; echo ${wasm} | base64 -d > w; chmod +x w; ./w 2>&1; ./w > out 2>&1; echo $?; cat out; rm w out`)).toBe("here\n0\nhere\n");
  }, 30_000);

  it("ls / | grep sys", async () => {
    expect(await bash("ls / | grep sys")).toBe("sys\n");
    // To a terminal ls prints in columns; to a pipe, one name per line.
    expect(await bash("ls /")).toBe("bin  dev  etc  home  sys  tmp  usr\n");
    expect(await bash("ls / | cat")).toBe("bin\ndev\netc\nhome\nsys\ntmp\nusr\n");
    expect(await bash("ls / | grep nothing; echo status=$?")).toBe("status=1\n");
  }, 30_000);

  it("sed edits in place, with ranges, back-references, scripts and e", async () => {
    expect(await bash("cd /tmp && printf 'one two\\nthree four\\nfive\\n' > f && sed -i 's/o/0/g' f && cat f && cp f /home/g && sed -i.bak '2d' /home/g && ls /home | tr '\\n' ' ' && cat /home/g; rm -f /tmp/f /home/g /home/g.bak")).toBe("0ne tw0\nthree f0ur\nfive\ng g.bak 0ne tw0\nfive\n");
    expect(await bash("echo 'john smith' | sed -E 's/(\\w+) (\\w+)/\\2, \\1/'; seq 1 10 | sed -n '3,4p;$p' | tr '\\n' ' '; echo hello | sed 'y/el/ip/'; printf 'a\\nb\\nc\\nd\\n' | sed 'N;P;D' | tr '\\n' ' '; echo; printf 's/a/A/\\n' > /tmp/s.sed; echo abc | sed --posix -f /tmp/s.sed; echo 'echo hi' | sed e; rm -f /tmp/s.sed")).toBe("smith, john\n3 4 10 hippo\na b c d \nAbc\nhi\n");
  }, 30_000);

  it("find walks and filters, and xargs builds commands", async () => {
    const script = [
      "cd /tmp && mkdir -p ft/a/b && echo hi > ft/a/x.txt && : > ft/a/b/Y.TXT && ln -s a ft/lnk && cd ft",
      "find . -name '*.txt'; find . -iname '*.txt' | sort | tr '\\n' ' '; find . -type l; find . -empty -type f; find lnk/ -type f; find -L . -type f | sort | tr '\\n' ' '; echo",
      "find . -type f -print0 | xargs -0 -n1 echo | sort | tr '\\n' ' '; find . -type f -exec echo {} + | wc -w; find . -path ./a/b -prune -o -type f -print | sort | tr '\\n' ' '",
      "seq 1 7 | xargs -n3 echo; echo q | xargs -I{} echo '[{}]'; seq 1 4 | xargs -P 2 -n1 sh -c 'echo p$1' _ | sort | tr '\\n' ' '; find . -name Y.TXT -delete; find a -type f; cd /; rm -rf /tmp/ft",
    ].join("\n");
    expect(await bash(script)).toBe("./a/x.txt\n./a/b/Y.TXT ./a/x.txt ./lnk\n./a/b/Y.TXT\nlnk/b/Y.TXT\nlnk/x.txt\n./a/b/Y.TXT ./a/x.txt ./lnk/b/Y.TXT ./lnk/x.txt \n./a/b/Y.TXT ./a/x.txt 2\n./a/x.txt 1 2 3\n4 5 6\n7\n[q]\np1 p2 p3 p4 a/x.txt\n");
  }, 30_000);

  it("tar creates, lists and extracts, keeps modes, times and links, and refuses unsafe names", async () => {
    const script = [
      "cd /tmp && mkdir -p tt/src/d tt/out && cd tt && echo hello > src/a.txt && echo more > src/d/b.txt && chmod 750 src/d/b.txt && touch -d '2020-01-02 03:04:05' src/a.txt && ln src/a.txt src/hl && ln -s a.txt src/sl",
      "tar -cf a.tar -C src . && tar -tf a.tar | sort | tr '\\n' ' '; echo",
      "tar -xpf a.tar -C out 2>&1; echo tar=$?; stat -c '%A %y' out/d/b.txt out/a.txt | cut -c1-10 | head -1; stat -c %y out/a.txt | cut -c1-19; readlink out/sl; [ out/a.txt -ef out/hl ] && echo linked",
      "tar -cf - -C src d | tar -xf - -C out && ls out/d; mkdir s2 && tar -xf a.tar -C s2 --strip-components=1 ./d/b.txt && ls s2; echo changed > out/a.txt; tar -xf a.tar -C out ./a.txt; cat out/a.txt; tar -xkf a.tar -C out ./a.txt 2>&1",
      "tar -cf e.tar -C src --exclude='*.txt' . && tar -tf e.tar | wc -l; echo z > z.txt; tar -rf a.tar z.txt && tar -tf a.tar | tail -1",
      "printf 'x' > ../up; tar -cPf bad.tar /tmp/tt/z.txt ../up 2>/dev/null; mkdir u; tar -xf bad.tar -C u 2>&1 | grep -c leading; ls u/tmp/tt; tar -xf bad.tar -C u 2>&1 | grep -c \"contains '..'\"; cd /; rm -rf /tmp/tt /tmp/up",
    ].join("\n");
    expect(await bash(script)).toBe([
      "./ ./a.txt ./d/ ./d/b.txt ./hl ./sl ", "tar=0", "-rwxr-x---", "2020-01-02 03:04:05", "a.txt", "linked", "b.txt", "d", "hello", "tar: ./a.txt: Cannot open: File exists", "tar: Exiting with failure status due to previous errors", "4", "z.txt", "2", "z.txt", "1", "",
    ].join("\n"));
  }, 30_000);

  it("gzip compresses and decompresses, with gunzip and zcat, and tar -z", async () => {
    const script = [
      "cd /tmp && mkdir -p gt/src && cd gt && echo 'some text some text some text' > g.txt && echo hello > src/a.txt",
      "gzip -9 -k g.txt && ls g.txt*; gzip -l g.txt.gz | tail -1 | cut -c1-39 | tr -s ' '; gzip -t g.txt.gz && echo ok; zcat g.txt.gz; gzip -dc g.txt.gz | wc -c; rm g.txt && gunzip g.txt.gz && cat g.txt",
      "echo piped | gzip | gzip -d; echo p2 | gzip -c | zcat; echo junk | gzip -c > bad.gz; echo more >> bad.gz; gzip -t bad.gz 2>&1; echo rc=$?",
      "tar -czf z.tgz -C src . && tar -tzf z.tgz | sort | tr '\\n' ' '; mkdir o && tar -xzf z.tgz -C o && cat o/a.txt; tar -cf - -C src . | gzip | tar -xzf - -C o; tar -cjf x.tbz -C src . 2>&1 | head -1; cd /; rm -rf /tmp/gt",
    ].join("\n");
    expect(await bash(script)).toBe([
      "g.txt  g.txt.gz", " 40 30", "ok", "some text some text some text", "30", "some text some text some text", "piped", "p2", "", "gzip: bad.gz: decompression OK, trailing garbage ignored", "rc=2", "./ ./a.txt hello", "/bin/sh: 1: bzip2: not found", "",
    ].join("\n"));
  }, 30_000);

  it("awk splits fields, keeps arrays, formats numbers and runs commands", async () => {
    expect(await bash("printf 'alice:30:paris\\nbob:25:rome\\ncarol:35:paris\\n' > /tmp/p && awk -F: -v t=26 'BEGIN{print \"start\"} $2>t {print $1} {c[$3]+=$2} END{for(k in c) n++; print NR, n, c[\"paris\"]; printf \"%5.2f|%05d|%x\\n\", 3.14159, 42, 255}' /tmp/p; rm -f /tmp/p")).toBe("start\nalice\ncarol\n3 2 65\n 3.14|00042|ff\n");
    expect(await bash("awk 'BEGIN{\"echo hi\" | getline x; print x; print \"b\\na\" | \"sort\"; close(\"sort\"); r=system(\"exit 3\"); print r, length(\"h\\303\\251llo\"), 1/3}'")).toBe("hi\na\nb\n3 5 0.333333\n");
  }, 30_000);

  it("does command substitution and longer pipelines", async () => {
    expect(await bash("echo got: $(cat /etc/motd)")).toBe("got: Welcome to OSSys.\n");
    expect(await bash("x=$(ls /bin | wc -l); test $x -gt 100 && echo many")).toBe("many\n");
    expect(await bash("seq 1 200 | tr '\\n' ' ' | wc -w")).toMatch(/^\s*200\n$/);
    expect(await bash("seq 1 5000 | sort -rn | head -n 3 | tr '\\n' ,; echo")).toBe("5000,4999,4998,\n");
  }, 30_000);

  it("uses the file tools on real files", async () => {
    expect(await bash("cd /tmp && mkdir -p a/b && echo one > a/b/f && cp a/b/f a/g && mv a/g a/h && cat a/b/f a/h && ls -1 a")).toBe("one\none\nb\nh\n");
    expect(await bash("cd /tmp && echo two >> a/h && wc -l < a/h && rm -r a && ls -A | wc -l")).toMatch(/^\s*2\n\s*1\n$/);
    expect(await bash("ls -l /etc/motd")).toMatch(/^-rw-r--r-- 1 \S+ \S+ 18 .* \/etc\/motd\n$/);
    expect(await bash("stat -c '%s %F' /etc/motd; basename /a/b/c.txt .txt; dirname /a/b/c")).toBe("18 regular file\nc\n/a/b\n");
  }, 30_000);

  it("mv learns from renameat2's RENAME_NOREPLACE that the target is there: into a directory, -n, -b, -i", async () => {
    const script = [
      "cd /tmp && mkdir m && cd m && mkdir d1 d2 && echo k > d1/k && mv d1 d2; ls d2 d2/d1",
      "echo A > a; echo B > b; mv -n a b 2>/dev/null; cat a b",
      "echo C > c; echo D > d; mv -b c d; cat d d~",
      "echo E > e; echo F > f; echo n | mv -i e f 2>/dev/null; cat e f",
      "cd /tmp && rm -r m",
    ].join("\n");
    expect(await bash(script)).toBe("d2:\nd1\n\nd2/d1:\nk\nA\nB\nC\nD\nE\nF\n");
  }, 30_000);

  it("handles redirection, here-documents, exit statuses and missing commands", async () => {
    expect(await bash("cat <<EOF\nline $((1+1))\nEOF")).toBe("line 2\n");
    expect(await bash("false; echo $?; true && echo yes; nosuchcommand 2>/dev/null; echo $?")).toMatch(/^1\nyes\n127\n$/);
    expect(await bash("exit 3")).toBe("Return code 3\n");
    // (A command substitution in arithmetic saves bash's jmp_buf, sets it and copies it back; the exit after it must not jump into the parse that has gone.)
    expect(await bash("{ n=$(( $(echo 4) + 1 )); echo n=$n; exit 5; }; echo not reached")).toBe("n=5\nReturn code 5\n");
    expect(await bash("echo to-stderr >&2; ls /nonexistent 2>&1 | head -n 1")).toMatch(/^to-stderr\nls: cannot access '\/nonexistent': No such file or directory\n$/);
  }, 30_000);

  it("runs background jobs and waits for them", async () => {
    expect(await bash("(sleep 0.2; echo late) & echo early; wait; echo done")).toBe("early\nlate\ndone\n");
    expect(await bash("sleep 5 & pid=$!; kill $pid; wait $pid; echo status=$?")).toMatch(/status=143\n$/);
  }, 30_000);

  it("uptime and time report the system's uptime, the load and processor time", async () => {
    // coreutils' uptime has no utmp to read: it works the boot time out from CLOCK_BOOTTIME,
    // counts no users, and takes the load from sysinfo.
    // (Up for as long as this file's stack has been: under load, more than a minute.)
    expect(await bash("uptime")).toMatch(/^ \d\d:\d\d:\d\d {2}up {3}0:0\d, {2}0 users, {2}load average: \d\.\d\d, \d\.\d\d, \d\.\d\d\n$/);
    // (The loop comes first: once bash has had a child it blocks and unblocks SIGCHLD on every
    // turn, which is two calls to the kernel, and waiting for those is not processor time.)
    const out = await bash("TIMEFORMAT='%R %U %S'; i=0; time while [ $i -lt 10000 ]; do i=$((i+1)); done; time sleep 0.5");
    const [looped, slept] = out.trim().split("\n").map((l) => l.split(" ").map(Number)) as [number[], number[]];
    // In a loop, processor time keeps step with the clock. Asleep, time passes and next to none is used.
    expect(slept[0]).toBeGreaterThanOrEqual(0.5);
    expect(slept[1]! + slept[2]!).toBeLessThan(0.3);
    expect(looped[0]).toBeGreaterThan(0.01);
    expect(looped[1]).toBeGreaterThan(looped[0]! * 0.7);
    expect(looped[1]).toBeLessThanOrEqual(looped[0]! + 0.02);
  }, 30_000);

  it("runs other programs and shells", async () => {
    expect(await bash("hello a | cat; sh -c 'echo from dash'; env | grep ^HOME")).toBe("Hello from OSSys!\n  arg 1: a\nfrom dash\nHOME=/home\n");
    expect(s.kernel.processes()).toEqual([]);
  }, 30_000);
});

describe("the personality sweep, as bash and coreutils see it", () => {
  it("runs a script through #!/usr/bin/env, and test -x and -r read the mode bits", async () => {
    await s.root.createDirAtAsync("usr", 0o755);
    await s.root.createDirAtAsync("usr/bin", 0o755);
    const env = await s.root.openAtAsync("usr/bin/env", FsOpenFlags.write | FsOpenFlags.create, 0o755);
    if (!env.ok) throw new Error(env.error);
    await env.value.writeAsync(readFileSync(new URL("bin/coreutils", out)));
    await env.value.dropAsync();
    expect(await bash("cd /tmp && printf '#!/usr/bin/env bash\\necho via env $1\\n' > viaenv && chmod +x viaenv && ./viaenv ok")).toBe("via env ok\n");
    expect(await bash("cd /tmp && echo x > plain && [ -x plain ] || echo not-x; [ -x /bin/ls ] && echo ls-x; [ -x /tmp ] && echo dir-x; chmod 200 plain; [ -r plain ] || echo not-r; [ -w plain ] && echo w")).toBe("not-x\nls-x\ndir-x\nnot-r\nw\n");
    // Command search passes over a file that is not executable; with nothing else, bash says so (126), as on Linux.
    expect(await bash("mkdir -p /tmp/a && echo 'echo wrong' > /tmp/a/hello && PATH=/tmp/a:/bin hello")).toBe("Hello from OSSys!\n");
    expect(await bash("PATH=/tmp/a hello 2>&1; echo status=$?")).toMatch(/\/tmp\/a\/hello: Permission denied\nstatus=126\n$/);
  }, 30_000);

  it("keeps and enforces ulimit -n, and reports the limits", async () => {
    expect(await bash("ulimit -n; ulimit -Hn; ulimit -s; ulimit -n 50; ulimit -n")).toBe("1024\n4096\n1024\n50\n");
    expect(await bash("(ulimit -n 10; exec 9>/dev/null && echo nine; exec 10>/dev/null) 2>&1; echo status=$?")).toMatch(/^nine\n.*10: .*\nstatus=1\n$/s);
  }, 30_000);

  it("a directory's own bits are kept to: rm -r stops at a read-only one, tar -xp fills a 0555 one before setting it", async () => {
    expect(await bash("cd /tmp && mkdir -p rp/ro && echo x > rp/ro/f && chmod 555 rp/ro && rm -rf rp 2>&1; echo rm=$?; ls rp/ro; chmod 755 rp/ro && rm -rf rp && echo gone")).toBe("rm: cannot remove 'rp/ro/f': Permission denied\nrm=1\nf\ngone\n");
    expect(await bash("cd /tmp && mkdir -p tp/d && echo y > tp/d/f && chmod 555 tp/d && tar -cf tp.tar -C tp d && mkdir tx && tar -xpf tp.tar -C tx; echo tar=$?; stat -c %a tx/d; cat tx/d/f; touch tx/d/new 2>&1; chmod 755 tp/d tx/d; rm -rf tx tp tp.tar")).toBe("tar=0\n555\ny\ntouch: cannot touch 'tx/d/new': Permission denied\n");
  }, 30_000);

  it("climbs back by \"..\" from an open directory: find, du, grep -r and rm -r in a deep tree, and from one opened through a link", async () => {
    expect(await bash("cd /tmp && mkdir -p dt/1/2/3/4/5/6/7/8 dt/1/b/c && echo deep > dt/1/2/3/4/5/6/7/8/f && find dt | wc -l; du dt | wc -l; grep -r deep dt; rm -r dt; echo rm=$?; ls -d dt 2>&1 | wc -l"))
      .toBe("12\n11\ndt/1/2/3/4/5/6/7/8/f:deep\nrm=0\n1\n");
    expect(await bash("mkdir -p /tmp/ld/real/1/2/3/4/5/6/7/8 && ln -s real /tmp/ld/l && find -L /tmp/ld/l | wc -l; echo find=$?; rm -r /tmp/ld; echo rm=$?")).toBe("9\nfind=0\nrm=0\n");
  });

  it("tail -f follows a growing file by inotify", async () => {
    // With -s 1000 a tail that polled would look again only after 1000 seconds: the lines arrive because it is woken.
    expect(await bash("cd /tmp && echo a > tf.log && { tail -s 1000 -f tf.log > tf.out 2>&1 & } ; t=$!; for i in 1 2; do sleep 0.3; echo l$i >> tf.log; for n in $(seq 50); do grep -q l$i tf.out && break; sleep 0.1; done; done; kill $t; cat tf.out; rm tf.log tf.out")).toBe("a\nl1\nl2\n");
  }, 30_000);
});

describe("users, groups and permissions", () => {
  it("runs everything as the user of OSSys, who owns their own files and not the system's", async () => {
    const u = await bootStack(files, {}, { mounts: "/=memfs /dev=devfs /proc=procfs", user: { name: "ann", uid: 1001, gid: 1001 } });
    own.push(u);
    const f = await u.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode([
      "id; echo $USER; cat /etc/passwd /etc/group; grep -E '^(Uid|Gid)' /proc/self/status",
      "cd /tmp && touch mine && stat -c '%n %U:%G %u:%g' mine /dev /dev/null /proc/self",
      // Root's directory is the others' bits to the user: /dev (0755) is not theirs to write.
      "[ -w /dev ] || echo dev-not-w; [ -w mine ] && echo mine-w",
      // Only root gives files away; a user's own group is no change; -1 for both changes nothing.
      "chown 0 mine 2>&1; chgrp root mine 2>&1; chown ann:ann mine && chgrp ann mine && echo own-ok; chown 1001 /dev/null 2>&1; true",
    ].join("\n")));
    await f.value.dropAsync();
    expect(await u.run("/bin/bash /tmp/script.sh", 30_000)).toBe([
      "uid=1001(ann) gid=1001(ann) groups=1001(ann)", "ann",
      "root:x:0:0:root:/:/bin/bash", "ann:x:1001:1001:ann:/home:/bin/bash", "root:x:0:", "ann:x:1001:", "nogroup:x:65534:",
      "Uid:\t1001\t1001\t1001\t1001", "Gid:\t1001\t1001\t1001\t1001",
      "mine ann:ann 1001:1001", "/dev root:root 0:0", "/dev/null root:root 0:0", "/proc/self ann:ann 1001:1001",
      "dev-not-w", "mine-w",
      "chown: changing ownership of 'mine': Operation not permitted", "chgrp: changing group of 'mine': Operation not permitted", "own-ok",
      "chown: changing ownership of '/dev/null': Operation not permitted", "",
    ].join("\n"));
  }, 60_000);

  it("gives the user the groups the gate's admin put them in", async () => {
    const u = await bootStack(files, {}, { mounts: "/=memfs /dev=devfs", user: { name: "ann", uid: 1001, gid: 1001, groups: [{ name: "research", gid: 5001 }, { name: "art", gid: 5002 }] } });
    own.push(u);
    const f = await u.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode([
      "id; id -Gn; grep -v '^root' /etc/group",
      // A group the user is in is allowed (not kept: a file's group follows from where it is); another is not.
      "cd /tmp && touch mine && chgrp research mine && chown :art mine && echo chgrp-ok; chgrp 5003 mine 2>&1; true",
    ].join("\n")));
    await f.value.dropAsync();
    expect(await u.run("/bin/bash /tmp/script.sh", 30_000)).toBe([
      "uid=1001(ann) gid=1001(ann) groups=1001(ann),5001(research),5002(art)", "ann research art",
      "ann:x:1001:", "research:x:5001:ann", "art:x:5002:ann", "nogroup:x:65534:",
      "chgrp-ok", "chgrp: changing group of 'mine': Operation not permitted", "",
    ].join("\n"));
  }, 60_000);
});

describe("bash at the terminal", () => {
  it("hears every Ctrl-C, during a job and while it is still reading typed keys", async () => {
    // Each round was once a likely hang: a signal that came while bash's wait for a key was on its
    // way to the kernel, or that readline handled after another call, left bash waiting for a key.
    const { host, kernel } = s;
    const wait = async (test: () => boolean, what: string) => {
      const until = Date.now() + 5000;
      while (!test()) {
        if (Date.now() > until) throw new Error(`${what}; console shows:\n${host.output().slice(-400)}`);
        await new Promise((r) => setTimeout(r, 2));
      }
    };
    host.type("/bin/bash -i\r");
    await wait(() => host.output().endsWith("$ "), "no prompt");
    try {
      for (let i = 0; i < 8; i++) {
        let at = host.output().length;
        host.type("sleep 100\r");
        await wait(() => kernel.processes().some((p) => p.name === "sleep"), "sleep did not start");
        await new Promise((r) => setTimeout(r, 10 * i));
        host.type("\x03");
        await wait(() => /\^C\n[^]*\$ $/.test(host.output().slice(at)), `round ${i}: no prompt after the job`);
        at = host.output().length;
        for (const key of "half a line") { host.type(key); await new Promise((r) => setTimeout(r, i % 2)); }
        host.type("\x03");
        // (A key readline had already read when the Ctrl-C came may be echoed after the "^C": the
        // terminal empties its queue at a Ctrl-C, so that key was read before it, and the line is
        // abandoned all the same, as on Linux.)
        await wait(() => /\^C[^\n]*\n[^]*\$ $/.test(host.output().slice(at)), `round ${i}: no prompt after the typed line`);
      }
    } catch (e) {
      // (bash is ended even when a round fails, so that the tests after this one find the Supervisor's prompt.)
      host.type("\x15exit\r");
      await wait(() => host.output().endsWith("*"), "bash did not exit").catch(() => {});
      throw e;
    }
    host.type("exit\r");
    await wait(() => host.output().endsWith("*"), "bash did not exit");
  }, 60_000);
});

describe("posix_spawn, system and popen", () => {
  it("passes the spawn test", async () => {
    await s.root.createDirAtAsync("tmp/spawn", 0o755);
    const out = await s.run("/bin/spawntest /tmp/spawn", 60_000);
    expect(out.split("\n").filter((l) => !l.startsWith("ok ") && !l.startsWith("info "))).toEqual(["spawntest: all passed", ""]);
    expect(out.split("\n").filter((l) => l.startsWith("ok ")).length).toBeGreaterThan(20);
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);
});

describe("an application's own programs are given its directory as APP", () => {
  it("by exec from bash and by a start by path, by the real path, in place of an inherited APP", async () => {
    const setUp = [
      "mkdir -p '/tmp/ex/!App' /tmp/ex/NotApp",
      "printf '#!/bin/sh\\necho \"APP=$APP $*\"\\n' > '/tmp/ex/!App/!Run'",
      "cp '/tmp/ex/!App/!Run' '/tmp/ex/!App/!Boot'; cp '/tmp/ex/!App/!Run' '/tmp/ex/NotApp/!Run'; chmod 755 '/tmp/ex/!App/!Run' '/tmp/ex/!App/!Boot' '/tmp/ex/NotApp/!Run'",
      "cp /bin/printenv '/tmp/ex/!App/!RunImage'",
      "ln -s '/tmp/ex/!App/!Run' /tmp/ex/go; ln -s '/tmp/ex/!App' '/tmp/ex/!Alias'",
    ];
    const runs = [
      "export APP=/inherited",
      "'/tmp/ex/!App/!Run' a b", // by its whole path
      "(cd '/tmp/ex/!App' && ./!Run c)", // relative
      "/tmp/ex/go d", // through a link to it
      "'/tmp/ex/!Alias/!Run' e", // through a link to its directory: the real one
      "'/tmp/ex/!App/!Boot'",
      "(exec -a printenv '/tmp/ex/!App/!RunImage' APP)", // compiled
      "'/tmp/ex/NotApp/!Run' f", // not in an application: nothing
      "sh '/tmp/ex/!App/!Run' g", // the script as sh's argument: not covered
    ];
    expect(await bash([...setUp, ...runs].join("\n"))).toBe([
      "APP=/tmp/ex/!App a b", "APP=/tmp/ex/!App c", "APP=/tmp/ex/!App d", "APP=/tmp/ex/!App e", "APP=/tmp/ex/!App ",
      "/tmp/ex/!App", "APP=/inherited f", "APP=/inherited g", "",
    ].join("\n"));
    // process.start (the Supervisor's prompt), with the system variables as the environment.
    expect(await s.run("set APP /inherited")).toBe("");
    expect(await s.run("/tmp/ex/!App/!Run h", 30_000)).toBe("APP=/tmp/ex/!App h\n");
    expect(await s.run("/tmp/ex/NotApp/!Run i", 30_000)).toBe("APP=/inherited i\n");
    expect(await s.run("unset APP")).toBe("");
  }, 60_000);
});

describe("archivefs: an archive served as a directory (programs/system/archivefs.c, through ServedFS)", () => {
  it("lists, reads, writes, renames and deletes in a zip and a tar.gz, writes the archive again, and shows no name out of the tree", async () => {
    const a = await bootStack({
      ...files, "bin/archivefs": new URL("../../../.cache/programs/system/archivefs.wasm", import.meta.url),
      "usr/bin/zip": new URL("usr/bin/zip", out), "usr/bin/unzip": new URL("usr/bin/unzip", out),
    });
    own.push(a);
    expect((await a.kernel.load("servedfs")).ok).toBe(true);
    const f = await a.root.openAtAsync("tmp/ar.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode([
      "cd /tmp && mkdir -p ar/src/d && cd ar && echo hello > src/a.txt && echo deep > src/d/b.txt && head -c 300000 /dev/zero > src/zeros && echo secret > src/s.txt",
      "(cd src && /usr/bin/zip -qr ../t.zip a.txt d zeros && /usr/bin/zip -q -P pw ../t.zip s.txt) && rm src/s.txt && tar -czf t.tgz -C src .",
      // (Served until -u, its mount said: what a script does; the Filer shows one with no -n.)
      "serve() { archivefs -n $1 > m & while [ ! -s m ]; do sleep 0.1; done; m=$(cat m); rm m; }",
      "for f in t.zip t.tgz; do serve $f; echo $m; ls $m | tr '\\n' ' '; cat $m/a.txt $m/d/b.txt; wc -c < $m/zeros; cat $m/s.txt 2>&1 | sed 's/.*: //'",
      "  echo new > $m/new.txt && rm $m/a.txt && mkdir $m/e && mv $m/d/b.txt $m/e/c.txt && ls $m | tr '\\n' ' '; ls $m/d | wc -l; archivefs -u $f; wait; done",
      "/usr/bin/unzip -Z1 t.zip | sort | tr '\\n' ' '; /usr/bin/unzip -p t.zip new.txt e/c.txt; /usr/bin/unzip -v t.zip zeros | grep -c Defl",
      "tar -tzf t.tgz | sort | tr '\\n' ' '; tar -xzOf t.tgz ./e/c.txt",
      // (Served again under the same name, and as written.)
      "serve t.zip; echo $m; cat $m/new.txt; archivefs -u t.zip; wait",
      // (-x: beside it, named as it without its extension, the next name when that is taken; changes not yet written, written first.)
      "archivefs -x t.zip; archivefs -x t.zip > /dev/null; archivefs -x t.tgz; echo t*/; cat 't (2)/e/c.txt' 't (3)/new.txt'",
      "serve t.zip; echo late > $m/late.txt; archivefs -x t.zip y; cat y/late.txt; archivefs -u t.zip; wait",
      "archivefs -x -N t.tgz q > /dev/null; archivefs -x -N t.tgz q; cat 'q (2)/new.txt'",
      "printf x > up && tar -cPf bad.tar /tmp/ar/up ../ar/up 2>/dev/null; serve bad.tar; find $m | sort | tr '\\n' ' '; echo; archivefs -u bad.tar; wait",
      "archivefs -x bad.tar; echo $?; find bad | sort | tr '\\n' ' '; echo; cd /; rm -rf /tmp/ar",
    ].join("\n")));
    await f.value.dropAsync();
    expect(await a.run("/bin/bash /tmp/ar.sh", 60_000)).toBe([
      "/tmp/served/t.zip", "a.txt d s.txt zeros hello", "deep", "300000", "Permission denied",
      "d e new.txt s.txt zeros 0",
      "/tmp/served/t.tgz", "a.txt d zeros hello", "deep", "300000", "No such file or directory",
      "d e new.txt zeros 0",
      "d/ e/ e/c.txt new.txt s.txt zeros deep", "new", "1",
      "./ ./d/ ./e/ ./e/c.txt ./new.txt ./zeros deep",
      "/tmp/served/t.zip", "new",
      "archivefs: t.zip: s.txt: encrypted: skipped", "/tmp/ar/t", "archivefs: t.zip: s.txt: encrypted: skipped", "/tmp/ar/t (3)",
      "t (2)/ t (3)/ t/", "deep", "new",
      "archivefs: t.zip: s.txt: encrypted: skipped", "/tmp/ar/y", "late", "/tmp/ar/q (2)", "new",
      "/tmp/served/bad.tar /tmp/served/bad.tar/tmp /tmp/served/bad.tar/tmp/ar /tmp/served/bad.tar/tmp/ar/up ",
      "archivefs: bad.tar: a name that climbs out of it: skipped", "/tmp/ar/bad", "1", "bad bad/tmp bad/tmp/ar bad/tmp/ar/up ", "",
    ].join("\n"));
  }, 90_000);
});

describe("sshfs: a directory of an SSH server mounted (programs/system/sshfs.c, through ServedFS)", () => {
  it("mounts in the background, lists, reads, writes, renames over, deletes and dates through SFTP, refuses what it should, unmounts, and ends when Storage's end closes", async () => {
    const a = await bootStack({
      ...files, "bin/sshfs": new URL("../../../.cache/programs/system/sshfs.wasm", import.meta.url),
      "bin/fusermount": new URL("../../../.cache/programs/system/sshfs.wasm", import.meta.url),
      "bin/sftpfake": new URL("../../../.cache/programs/posix/sftpfake.wasm", import.meta.url),
    });
    own.push(a);
    expect((await a.kernel.load("servedfs")).ok).toBe(true);
    const f = await a.root.openAtAsync("tmp/ss.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    // (The stand-in in place of ssh serves this system's own files over SFTP; r is the server's directory, m the mount.)
    await f.value.writeAsync(new TextEncoder().encode([
      "export SSHFS_SSH=/bin/sftpfake; r=/tmp/remote m=/tmp/mnt",
      "mkdir -p $r/d && echo hello > $r/a.txt && echo deep > $r/d/b.txt && head -c 2000000 /dev/urandom > $r/big && ln -s a.txt $r/link && echo old > $r/x",
      "sshfs box:$r $m; echo mounted $?; ls $m | tr '\\n' ' '; echo; cat $m/a.txt $m/d/b.txt $m/link; [ \"$(md5sum < $r/big)\" = \"$(md5sum < $m/big)\" ] && echo same",
      "echo new > $m/new.txt && mkdir $m/e && mv $m/d/b.txt $m/e/c.txt && rm $m/a.txt && mv $m/new.txt $m/x && cp $m/big $m/big2 && touch -d @1700000000 $m/e/c.txt",
      "ls $r $r/e | tr '\\n' ' '; echo; cat $r/x $r/e/c.txt; [ \"$(md5sum < $r/big)\" = \"$(md5sum < $r/big2)\" ] && echo copied; stat -c %Y $r/e/c.txt; rmdir $m/e 2>&1 | sed 's/.*: //'",
      "sshfs box:$r $m; echo again $?",
      "sshfs -u $m; echo unmounted $?; ls $m 2>&1 | sed 's/.*: //'; sshfs -u $m; echo $?",
      "mkdir -p /tmp/full && touch /tmp/full/f; sshfs box:$r /tmp/full; echo $?; sshfs box:$r /bin/x; echo $?",
      "sshfs -o ro box:$r/d $m; touch $m/y 2>&1 | sed 's/.*: //'; ls $m | wc -l; fusermount -u $m",
      // (Run by Storage, its standard input the pipe Storage holds: the end closing ends it, and the mount goes.)
      "sleep 4 | SSHFS_STORAGE=connect sshfs -f box:$r $m > /tmp/said & until [ -s /tmp/said ]; do sleep 0.2; done; cat /tmp/said; ls $m | wc -l; wait; for i in $(seq 20); do [ -e $m ] || break; sleep 0.2; done; ls $m 2>&1 | sed 's/.*: //'",
      "SFTPFAKE_FAIL=1 sshfs box: $m; echo $?; sshfs box:$r/x $m; echo $?; sshfs nohost $m; echo $?",
    ].join("\n")));
    await f.value.dropAsync();
    expect(await a.run("/bin/bash /tmp/ss.sh 2>&1", 60_000)).toBe([
      "mounted 0", "a.txt big d link x ", "hello", "deep", "hello", "same",
      "/tmp/remote: big big2 d e link x  /tmp/remote/e: c.txt ", "new", "deep", "copied", "1700000000", "Directory not empty",
      "sshfs: /tmp/mnt is mounted already", "again 1",
      "unmounted 0", "No such file or directory", "sshfs: /tmp/mnt is not mounted by sshfs", "1",
      "sshfs: cannot mount at /tmp/full: /tmp/full is not empty", "1", "sshfs: cannot mount at /bin/x: /bin is the system's", "1",
      "Read-only file system", "0",
      "/tmp/mnt", "6", "No such file or directory",
      "ssh: connect to host stand-in port 22: Connection refused", "sshfs: box: the connection ended (or the server has no SFTP)", "1",
      "sshfs: box:/tmp/remote/x: Not a directory", "1", "sshfs: nohost: give the server as [user@]host:[dir]", "2", "",
    ].join("\n"));
  }, 90_000);
});

describe("C++: the programs of toolchains/ports/libcxx/test", () => {
  const tests = new URL("../../../toolchains/ports/libcxx/test/", import.meta.url);
  it.each(["hello", "stl", "except", "threads", "threads-eh", "sjlj", "sjlj-threads", "dyn"])("%s prints what it should", async (name) => {
    const f = await s.root.openAtAsync(`bin/cxx-${name}`, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(readFileSync(new URL(`../../../.cache/programs/cxx/${name}.wasm`, import.meta.url)));
    await f.value.dropAsync();
    expect(await s.run(`/bin/cxx-${name}`, 60_000)).toBe(readFileSync(new URL(`${name}.out`, tests), "utf8"));
    // The limit: fork where a handler is open ends the program, which says so.
    if (name === "except") expect(await s.run("/bin/cxx-except limit", 60_000)).toMatch(/fork in a handler:\n\/bin\/cxx-except: fork was called where a C\+\+ exception handler is open .*not supported\nReturn code 134\n$/);
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);
});

describe("the libraries DOSBox Staging is built with (toolchains/ports/iir1, speexdsp, opus and opusfile)", () => {
  // (Each recipe builds its test into .cache/programs/<recipe>: a filter, a resampler, and an Ogg Opus stream encoded and read back.)
  it.each([
    ["iir1", "iir", /^iir1: pass 1\.00 cut 0\.000\d refused\n$/],
    ["speexdsp", "resample", /^speexdsp: in 49716 out 4\d{4} tone 100\d Hz\n$/],
    ["opusfile", "opus", /^opusfile: \d+ bytes, 1 channel, 4\d{4} samples, tone 44\d Hz\n$/],
  ])("%s's test links and runs", async (recipe, name, line) => {
    const f = await s.root.openAtAsync(`bin/lib-${name}`, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(readFileSync(new URL(`../../../.cache/programs/${recipe}/${name}.wasm`, import.meta.url)));
    await f.value.dropAsync();
    expect(await s.run(`/bin/lib-${name}`, 60_000)).toMatch(line);
  }, 60_000);
});

describe("C++ libraries (ossys-c++ -dynamic -shared) in a C program", () => {
  it("loads libc++.so once for a C++ library a C program with threads loads, as Python does", async () => {
    // (What the library prints is dyn.cpp's first lines: dyn.out.)
    const library = readFileSync(new URL("../../../toolchains/ports/libcxx/test/dyn.out", import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("library: "));
    expect(await s.run("/bin/cxxdltest", 60_000)).toBe([
      "program (C): loading the library", ...library.slice(0, -1), "program (C): libc++.so loaded once: yes", "program (C): exiting", library.at(-1), "",
    ].join("\n"));
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);
});

describe("threads with a large thread-local block (overlay-threads' clone.c)", () => {
  it("gives each thread its block apart from its stack, in its mapping, the stack the size asked for", async () => {
    expect(await s.run("/bin/tlstest", 60_000)).toBe("tlstest: all passed\n");
  }, 60_000);
});

describe("how a program starts and ends (toolchains/musl/overlay/crt/wasm32/crt1.c)", () => {
  it("runs static constructors once, after the C library is ready, and gives a three-argument main the environment", async () => {
    expect(await s.run("/bin/ctortest", 30_000)).toBe(
      "constructor ran 1 time(s), HOME=/home\nthird argument: the environment\nin a signal handler: 1\nin a thread: 1\nin a forked child: 1\nat the end: 1\n",
    );
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);

  it("ends a C++ program with threads where exit is called, and one that lets an exception go, as std::terminate would", async () => {
    const f = await s.root.openAtAsync("bin/cxx-ends", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(readFileSync(new URL("../../../.cache/programs/cxx/ends.wasm", import.meta.url)));
    await f.value.dropAsync();
    // exit runs what atexit holds, and no destructor of a frame, and no catch (...) sees it. An
    // exception nobody catches ends the program by SIGABRT, as abort would (the frames it passed
    // through have run their destructors: WebAssembly's exceptions unwind as they go).
    expect(await s.run("/bin/cxx-ends exit", 30_000)).toBe("exiting\natexit ran\nReturn code 3\n");
    expect(await s.run("/bin/cxx-ends throw", 30_000)).toMatch(/^throwing\n(destructor of the thrower's frame ran\n)?\/bin\/cxx-ends: terminating: a C\+\+ exception was thrown and not caught\nTerminated by signal 6\n$/);
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);
});

describe("a program with more than 2 GiB of memory", () => {
  it("makes system calls with addresses in the upper half, which WebAssembly gives as negative numbers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "high-"));
    try {
      writeFileSync(join(dir, "p.c"), `#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <time.h>
#include <unistd.h>
struct high { int fd[2]; char name[16], in[4]; struct iovec v[2]; struct stat st; struct timespec t; struct pollfd p; };
int main(void) {
  int all = PROT_READ | PROT_WRITE, how = MAP_PRIVATE | MAP_ANONYMOUS;
  char *low = mmap(0, 0x7fff0000, all, how, -1, 0);
  struct high *h = mmap(0, 65536, all, how, -1, 0);
  if (low == MAP_FAILED || h == MAP_FAILED) return puts("no memory"), 1;
  printf("%d", (uintptr_t) h > 0x7fffffff);
  strcpy(h->name, "/bin");
  printf(" %d %d", pipe(h->fd), stat(h->name, &h->st) == 0 && S_ISDIR(h->st.st_mode));
  h->v[0] = (struct iovec) {h->name, 2}, h->v[1] = (struct iovec) {h->name + 2, 2};
  printf(" %d", (int) writev(h->fd[1], h->v, 2));
  h->p = (struct pollfd) {h->fd[0], POLLIN, 0};
  printf(" %d %d", poll(&h->p, 1, 1000), h->p.revents == POLLIN);
  printf(" %d %.4s", (int) read(h->fd[0], h->in, 4), h->in);
  printf(" %d %d", clock_gettime(CLOCK_REALTIME, &h->t) == 0 && h->t.tv_sec > 1700000000, munmap(low, 0x7fff0000));
  puts("");
}
`);
      const built = spawnSync(new URL("../../../toolchains/musl/ossys-cc", import.meta.url).pathname, ["-o", join(dir, "p.wasm"), join(dir, "p.c")], { encoding: "utf8" });
      expect(built.stderr).toBe("");
      const f = await s.root.openAtAsync("bin/high", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
      if (!f.ok) throw new Error(f.error);
      await f.value.writeAsync(readFileSync(join(dir, "p.wasm")));
      await f.value.dropAsync();
      expect(await s.run("/bin/high", 60_000)).toBe("1 0 1 4 1 1 4 /bin 1 0\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});

describe("setjmp and longjmp on WebAssembly's exceptions (ossys-cc -ossys-sjlj: toolchains/musl/dl/sjlj.c)", () => {
  const expected = (threads: boolean) => [
    "setjmp returns again with longjmp's value", "longjmp with 0 gives 1", "longjmp across twenty frames, a volatile local kept",
    "nested setjmps, the outer one jumped to", "through a function with a setjmp of its own", "a chain of handlers, each passing the error on",
    "a thousand jumps leave the stack where it was", "longjmp out of a signal handler",
  ].map((l) => `ok   ${l}\n`).join("") + "     after it, SIGUSR1 is blocked\n" + [
    "and again", "two hundred times, the stack where it was", "out of a handler that interrupted pause", "out of an SA_SIGINFO handler",
    "posix_spawn starts a child", ...(threads ? ["in three threads at once"] : []),
  ].map((l) => `ok   ${l}\n`).join("").replace("ok   posix_spawn", "child ran\nok   posix_spawn") + "0 failures\n";

  it.each([["sjljtest", false], ["sjljtest-threads", true]] as const)("%s: nested, across functions, out of signal handlers, and posix_spawn", async (name, threads) => {
    const f = await s.root.openAtAsync(`bin/${name}`, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(readFileSync(new URL(`../../../.cache/programs/posix/${name}.wasm`, import.meta.url)));
    await f.value.dropAsync();
    expect(await s.run(`/bin/${name}`, 60_000)).toBe(expected(threads));
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);

  it("refuses to link a program that forks, or that keeps the C library's setjmp", () => {
    const cc = new URL("../../../toolchains/musl/ossys-cc", import.meta.url).pathname;
    const dir = mkdtempSync(join(tmpdir(), "sjlj-"));
    const build = (body: string) => {
      writeFileSync(join(dir, "p.c"), `#include <setjmp.h>\n#include <unistd.h>\n${body}\n`);
      return spawnSync(cc, ["-ossys-sjlj", "-o", join(dir, "p.wasm"), join(dir, "p.c")], { encoding: "utf8" });
    };
    try {
      let r = build("int main(void) { jmp_buf b; if (setjmp(b)) return 1; return fork() > 0; }");
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/calls fork .* cannot do: it has no Asyncify/);
      expect(existsSync(join(dir, "p.wasm"))).toBe(false);
      r = build("int main(void) { sigjmp_buf b; if (sigsetjmp(b, 1)) return 1; siglongjmp(b, 1); }");
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/still has the C library's setjmp or longjmp/);
      r = build("int main(void) { jmp_buf b; if (setjmp(b)) return 0; longjmp(b, 1); }");
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("WebAssembly a program generates and loads into itself (ossys/code.h, ossys-cc -ossys-jit)", () => {
  it("calls the program's functions and reads its memory, in a forked child too; a longjmp passes through it; slots are used again; what it may not import is refused", async () => {
    const f = await s.root.openAtAsync("bin/codetest", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(readFileSync(new URL("../../../.cache/programs/posix/codetest.wasm", import.meta.url)));
    await f.value.dropAsync();
    expect(await s.run("/bin/codetest", 30_000)).toBe("f=41 g=7\nchild f=2 g=7\nchild ended 0\nunload=0 again=-1 EINVAL=1 reused=1\nh=99\nlongjmp through loaded code: 5\nbad import=-1 said why\ngarbage=-1 said why\nloaded as fn=-1\n");
  }, 30_000);
});

describe("stop points: a program debugged, by ptrace, through checks put into its code as it is loaded (ADR 0150; src/stops.ts, src/ptrace.ts)", () => {
  it("a breakpoint, the call stack, variables of each kind in inner and outer frames, step, next, finish and continue; a call 200 deep, a frame not of a fixed size, a signal handler, a fork, a loop interrupted, and the debugger gone; a program not traced is not touched", async () => {
    const cc = new URL("../../../toolchains/musl/ossys-cc", import.meta.url).pathname;
    const fixture = (name: string) => new URL(`fixtures/${name}`, import.meta.url).pathname;
    const dir = mkdtempSync(join(tmpdir(), "stops-"));
    // -ossys-debug: -g, and none of the passes that move code after linking without keeping its line table. Twice: as
    // it is (it forks, so it has Asyncify, with DWARF kept), and without Asyncify, which is what clang in OSSys links.
    // The debugger is a ptrace tracer, a program of OSSys like any other.
    const build = (name: string, args: string[], env: Record<string, string> = {}): Uint8Array => {
      const built = spawnSync(cc, [...args, "-o", join(dir, name)], { encoding: "utf8", env: { ...process.env, ...env } });
      expect(built.stderr).toBe("");
      return readFileSync(join(dir, name));
    };
    let plain: Uint8Array, forking: Uint8Array, debuggerProgram: Uint8Array;
    try {
      plain = build("stops.wasm", ["-ossys-debug", fixture("stops.c")], { OSSYS_CC_NOASYNCIFY: "1" });
      forking = build("stops-fork.wasm", ["-ossys-debug", fixture("stops.c")]);
      debuggerProgram = build("dbg.wasm", ["-O2", `-I${new URL("../../c/include", import.meta.url).pathname}`, fixture("stops-debugger.c")]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const d = await bootStack({ "bin/env": new URL("bin/coreutils", out) });
    own.push(d);
    for (const [name, wasm] of [["bin/stops", plain], ["bin/stops-fork", forking], ["bin/dbg", debuggerProgram]] as const) {
      const f = await d.root.openAtAsync(name, FsOpenFlags.write | FsOpenFlags.create, 0o755);
      if (!f.ok) throw new Error(f.error);
      await f.value.writeAsync(wasm);
      await f.value.dropAsync();
    }
    const output = "got 115, again 109, x 21, total 61\n", status = "Return code 96\n";
    // Not traced: as ever. The parts are loaded only by a start that asks: process-worker.ts names them nowhere else,
    // and loads ptrace.ts for a program that imports ossys.ptrace, is started traced, or is started while some program
    // holds the grant to attach (the kernel says: ProcessInit.attach); stops.ts for one started traced whose tracer
    // asked for stop points.
    expect(await d.run("/bin/stops")).toBe(output + status);
    expect(await d.run("/bin/stops-fork more")).toBe(`${output}deep 200 200, rows 157, signals 10, forked 689\n${status}`);
    const worker = readFileSync(new URL("../src/process-worker.ts", import.meta.url), "utf8");
    expect(worker.match(/^.*["']\.\/(stops|dwarf|ptrace)\.ts["'].*$/gm)).toEqual([
      'import type { Traced } from "./stops.ts";',
      'import type { Ptrace } from "./ptrace.ts";',
      'const loadTrace = () => import("./ptrace.ts").then((m) => m.Ptrace);',
      'const loadStops = () => import("./stops.ts").then((m) => m.Traced);',
    ]);
    expect(worker).toMatch(/want\.trace \|\| traced \|\| init\.attach \? loadTrace\(\) : undefined, traced === 2 \? loadStops\(\) : undefined/);
    expect(readFileSync(new URL("../src/posix.ts", import.meta.url), "utf8").match(/^import .*["']\.\/(stops|dwarf|ptrace)\.ts["'].*$/gm)).toEqual([
      'import type { Ptrace, SavedTrace, StopPoints, TraceHost, Waited } from "./ptrace.ts";',
    ]);

    /** Puts a line to the debugger: what it answers, up to its next prompt or its end. */
    const ask = async (line: string): Promise<string> => {
      const before = d.host.output().length, deadline = Date.now() + 60_000;
      d.host.type(`${line}\r`);
      for (;;) {
        const shown = d.host.output().slice(before);
        if (shown.length > line.length && shown.endsWith("(dbg) ")) return shown.slice(line.length + 1, -6);
        if (shown.length > line.length && shown.endsWith("\n*")) return shown.slice(line.length + 1, -1);
        if (Date.now() > deadline) throw new Error(`the debugger did not answer ${JSON.stringify(line)}; the console shows:\n${d.host.output()}`);
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    const told = async (file: string) => { const f = await d.root.openAtAsync(file, FsOpenFlags.read, 0); if (!f.ok) throw new Error(f.error); const r = await f.value.readAsync(65536); await f.value.dropAsync(); return r.ok ? new TextDecoder().decode(r.value) : r.error; };

    // It stops before it begins (exec's stop); a breakpoint inside the recursive function.
    let dbg = new Session(plan(plain), ask);
    expect(dbg.took(await ask("/bin/dbg /bin/stops"))).toBe(-1);
    const line20 = await dbg.mark(20, true);
    expect(await dbg.resume(COMMAND.go)).toBe(line20);
    expect(dbg.where()).toBe("descend:20 < main:99");
    // (Beyond main, the C library's frames, which have no DWARF.)
    expect(dbg.frames().length).toBeGreaterThan(2);
    // An int, a double, a structure through a pointer, a string, an array, a global; and main's own, from its frame.
    expect(await dbg.read("depth")).toBe(1);
    expect(await dbg.read("scale")).toBe(1.5);
    expect(await dbg.read("at", 0, true)).toEqual({ x: 11, y: 2.5 });
    expect(await dbg.read("label")).toBe("hello, stops");
    expect(await dbg.read("squares")).toEqual([1, 4, 9, 16]);
    expect(await dbg.read("total")).toBe(7);
    expect(await dbg.read("p", 1)).toEqual({ x: 11, y: 2.5 });
    expect(await dbg.read("label", 1)).toBe("hello, stops");
    expect(await dbg.read("argc", 1)).toBe(1);

    // On: the same breakpoint, one call deeper. Each frame's own variables.
    expect(await dbg.resume(COMMAND.go)).toBe(line20);
    expect(dbg.where()).toBe("descend:20 < descend:22 < main:99");
    expect([await dbg.read("depth"), await dbg.read("depth", 1), await dbg.read("scale"), await dbg.read("scale", 1)]).toEqual([2, 1, 3, 1.5]);
    expect(await dbg.read("squares", 1)).toEqual([1, 4, 9, 16]);
    expect([await dbg.read("total"), await dbg.read("p", 2)]).toEqual([11, { x: 13, y: 2.5 }]);

    // The breakpoint cleared. A statement at a time, the third into the call.
    await dbg.mark(20, false);
    expect(await dbg.line(COMMAND.step)).toBe("descend:21 < descend:22 < main:99");
    expect(await dbg.line(COMMAND.step)).toBe("descend:22 < descend:22 < main:99");
    expect(await dbg.line(COMMAND.step)).toBe("descend:18 < descend:22 < descend:22 < main:99");
    expect([await dbg.read("depth"), await dbg.read("depth", 1), await dbg.read("depth", 2), await dbg.read("argc", 3)]).toEqual([3, 2, 1, 1]);
    // Out of the function: its caller's next statement, with what it returned in the caller's variable.
    await dbg.resume(COMMAND.finish);
    expect(dbg.where()).toBe("descend:23 < descend:22 < main:99");
    expect([await dbg.read("below"), await dbg.read("depth")]).toEqual([112, 2]);
    // A line on: the function's closing brace, then (a return) its caller; then over a call, which passes every check of two calls of descend.
    expect(await dbg.line(COMMAND.next)).toBe("descend:26 < descend:22 < main:99");
    expect(await dbg.line(COMMAND.next)).toBe("descend:23 < main:99");
    expect(await dbg.read("below")).toBe(114);
    expect(await dbg.line(COMMAND.next)).toBe("descend:26 < main:99");
    expect(await dbg.line(COMMAND.next)).toBe("main:100");
    expect([await dbg.read("got"), await dbg.read("total")]).toEqual([115, 36]);
    expect(await dbg.line(COMMAND.next)).toBe("main:101");
    expect([await dbg.read("again"), await dbg.read("total"), await dbg.read("p")]).toEqual([109, 61, { x: 21, y: 2.5 }]);
    // And to its end: its status is the debugger's to say.
    expect(await dbg.resume(COMMAND.go)).toBeNull();
    expect(dbg.end![0]).toBe(96);
    expect(await told("stops.out")).toBe(output);
    expect(d.kernel.processes()).toEqual([]);

    // ---- The program that forks (so: with Asyncify, its code flattened), asked for more.
    dbg = new Session(plan(forking), ask);
    expect(dbg.took(await ask("/bin/dbg /bin/stops-fork more"))).toBe(-1);
    const tracee = await dbg.pid();
    expect(d.kernel.processes().find((p) => p.pid === tracee)?.name).toMatch(/stops-fork/);
    const tracer = d.kernel.processes().find((p) => /dbg/.test(p.name))!.pid;
    // Over a call 200 deep: every check of 201 calls passed by, told by the stack in memory and not by counting frames.
    await dbg.to(84);
    expect(dbg.where()).toBe("more:84 < main:102");
    expect(await dbg.line(COMMAND.next)).toBe("more:85 < main:102");
    expect(await dbg.read("d")).toBe(200);
    // Into the next, and to its bottom: 201 frames of it, each with its own variable, and the frames beyond.
    expect(await dbg.line(COMMAND.step)).toBe("deep:39 < more:85 < main:102");
    await dbg.to(41);
    const deep = dbg.frames().filter((f) => f.fn);
    expect(deep.map((f) => f.name).join(" ")).toBe(`${"deep ".repeat(201)}more main`);
    expect(dbg.cut).toBe(false);
    expect([await dbg.read("here"), await dbg.read("n", 1), await dbg.read("n", 120), await dbg.read("n", 200), await dbg.read("d", 201), await dbg.read("argc", 202)]).toEqual([0, 1, 120, 200, 200, 2]);
    // Out of the innermost: the one that called it, 200 deep. Then a line at a time out of that one.
    await dbg.resume(COMMAND.finish);
    expect([dbg.frames().filter((f) => f.fn).length, dbg.where().slice(0, 20), await dbg.read("n")]).toEqual([202, "deep:42 < deep:40 < ", 1]);
    expect((await dbg.line(COMMAND.next)).slice(0, 20)).toBe("deep:42 < deep:40 < ");
    expect([dbg.frames().filter((f) => f.fn).length, await dbg.read("n")]).toEqual([201, 2]);

    // A frame that is not of a fixed size (a variable-length array, alloca) as an outer frame: its variables, and those of the frames beyond it.
    await dbg.to(57);
    expect(await dbg.line(COMMAND.step)).toBe("sum:45 < rows:57 < more:86 < main:102");
    expect([await dbg.read("n"), await dbg.read("before", 1), await dbg.read("copy", 1), await dbg.read("n", 1), await dbg.read("e", 2), await dbg.read("argc", 3)]).toEqual([5, 10, "abc", 5, 200, 2]);
    await dbg.resume(COMMAND.finish);
    expect(dbg.where()).toBe("rows:58 < more:86 < main:102");
    expect(await dbg.read("after")).toBe(60);

    // A signal sent while it is stopped waits; its handler has a breakpoint, and is reached from the program's next
    // call of the system, with the frames beyond the handler read through the C library's. (The signal's own stop
    // the debugger answers by passing it on.)
    expect(d.kernel.signal(tracee, 10).ok).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(await dbg.read("signals")).toBe(0);
    await dbg.to(64, true);
    expect(dbg.where()).toBe("caught:64 < more:87 < main:102");
    expect([await dbg.read("signal"), await dbg.read("signals"), await dbg.read("r", 1), await dbg.read("label", 2)]).toEqual([10, 0, 157, "hello, stops"]);
    await dbg.resume(COMMAND.go);
    expect(dbg.where()).toBe("caught:64 < more:87 < main:102");
    expect(await dbg.read("signals")).toBe(10);
    await dbg.mark(64, false);

    // A fork: a line over it (the stack is unwound and put back through the checks), the child not traced (its
    // breakpoint is not reached), the parent's after it.
    await dbg.to(71);
    expect(await dbg.line(COMMAND.next)).toBe("forked:72 < more:88 < main:102");
    expect(await dbg.read("child")).toBeGreaterThan(tracee);
    await dbg.mark(74, true);
    await dbg.to(78, true);
    expect(dbg.where()).toBe("forked:78 < more:88 < main:102");
    expect([await dbg.read("local"), await dbg.read("seed"), await dbg.read("d", 1)]).toEqual([600, 200, 200]);

    // The debugger gone, with no time to say so, and a breakpoint still set: the program looks whether its tracer
    // still is, and runs on with its breakpoints cleared.
    await dbg.mark(79, true);
    expect(d.kernel.signal(tracer, 9).ok).toBe(true);
    await expect.poll(() => told("stops.out"), { timeout: 20_000 }).toBe(`${output}deep 200 200, rows 157, signals 20, forked 689\n`);
    await expect.poll(() => d.kernel.processes(), { timeout: 20_000 }).toEqual([]);

    // A loop that calls nothing, under the debugger: the checks put into its loops as it is loaded are what let a
    // signal reach it (Ctrl-C, here: the terminal's, to the debugger and the program both; the debugger passes it on).
    await d.run("");
    dbg = new Session(plan(plain), ask);
    expect(dbg.took(await ask("/bin/dbg /bin/stops 2000000000"))).toBe(-1);
    d.host.type("g\r");
    await new Promise((r) => setTimeout(r, 500));
    expect(d.kernel.processes().map((p) => p.name).join(" "), JSON.stringify(d.host.output().slice(-120))).toMatch(/dbg.*stops/);
    d.host.type("\x03");
    await expect.poll(() => d.kernel.processes(), { timeout: 20_000 }).toEqual([]);
  }, 180_000);
});

/** A small program for the stepping tests: a call in a loop, one in a condition, one that calls itself, and a signal. */
const STEPS = `#include <signal.h>
static int small(int x) {
  int y = x * 2;
  return y;
}
static int fact(int n) {
  if (n < 2) return 1;
  int below = fact(n - 1);
  return n * below;
}
int main(void) {
  int sum = 0;
  for (int i = 0; i < 2; i++)
    sum += small(i);
  if (small(sum) > 100)
    sum = 1;
  else
    sum = fact(4);
  raise(SIGUSR2);
  return sum;
}
`;

/** A program that never ends, to be attached to. */
const FOREVER = "#include <unistd.h>\nint ticks;\nstatic void count(int by) {\n  for (;;) { ticks += by; usleep(1000); }\n}\nint main(void) {\n  count(2);\n}\n";

describe("debugserver: a debugger's remote protocol for a program of OSSys's own (programs/system/debugserver.c, on ptrace; ADR 0150)", () => {
  /** Programs built with ossys-cc, by name. */
  const built = (what: Record<string, string[]>, sources: Record<string, string> = {}): Record<string, Uint8Array> => {
    const dir = mkdtempSync(join(tmpdir(), "stub-"));
    try {
      for (const [name, text] of Object.entries(sources)) writeFileSync(join(dir, name), text);
      return Object.fromEntries(Object.entries(what).map(([name, args]) => {
        const made = spawnSync(new URL("../../../toolchains/musl/ossys-cc", import.meta.url).pathname, [...args, "-o", join(dir, name)], { cwd: dir, encoding: "utf8", env: { ...process.env, ...(name === "debugserver" ? {} : { OSSYS_CC_NOASYNCIFY: "1" }) } });
        expect(made.stderr).toBe("");
        return [name, readFileSync(join(dir, name))];
      }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const SERVER = ["-O2", `-I${new URL("../../c/include", import.meta.url).pathname}`, new URL("../../../programs/system/debugserver.c", import.meta.url).pathname];

  /** The stub started on a program, and a client of it. */
  const client = async (name: string, program: Uint8Array, server: Uint8Array) => {
    const d = await bootStack({ "bin/env": new URL("bin/coreutils", out) });
    own.push(d);
    for (const [file, wasm] of [[`bin/${name}`, program], ["bin/debugserver", server]] as const) {
      const f = await d.root.openAtAsync(file, FsOpenFlags.write | FsOpenFlags.create, 0o755);
      if (!f.ok) throw new Error(f.error);
      await f.value.writeAsync(wasm);
      await f.value.dropAsync();
    }
    // The client: packets typed at the stub's terminal and read from it; what the program printed comes as `O` packets.
    let seen = d.host.output().length, printed = "";
    const bytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
    const packet = async (): Promise<string> => {
      for (const deadline = Date.now() + 60_000; ;) {
        const m = /\$([^#]*)#[0-9a-f]{2}/.exec(d.host.output().slice(seen));
        if (m) { seen += m.index + m[0].length; if (/^O[0-9a-f]/.test(m[1]!)) { printed += new TextDecoder().decode(bytes(m[1]!.slice(1))); continue; } return m[1]!; }
        if (Date.now() > deadline) throw new Error(`the stub did not answer; the console shows:\n${d.host.output()}`);
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    const framed = (p: string) => `$${p}#${([...p].reduce((a, c) => a + c.charCodeAt(0), 0) & 0xff).toString(16).padStart(2, "0")}`;
    const rsp = (p: string) => { d.host.type(framed(p)); return packet(); };
    // (The first packet again until it is answered: the stub's terminal takes whole lines until the stub has it otherwise.)
    d.host.type(`/bin/debugserver - /bin/${name}\r`);
    await expect.poll(() => { d.host.type(framed("QStartNoAckMode")); return d.host.output().slice(seen); }, { timeout: 30_000, interval: 300 }).toContain("$OK#9a");
    await new Promise((r) => setTimeout(r, 500));
    seen = d.host.output().length;
    // A code address is the instruction's offset in the file: the code section's, plus what DWARF counts.
    let code = 8;
    for (;;) { let n = 0, shift = 0, i = code + 1; for (;; shift += 7) { const b = program[i++]!; n += (b & 0x7f) * 2 ** shift; if (!(b & 0x80)) break; } if (program[code] === 10) { code = i; break; } code = i + n; }
    const p = plan(program), OBJECT = 1n << 62n;
    const address = (place: number) => (OBJECT + BigInt(code + place)).toString(16);
    const little = (hex: string) => BigInt(`0x${(hex.match(/../g) ?? ["0"]).reverse().join("")}`);
    // The debugger's half that reads DWARF is the stop-point session's, its memory read through the stub.
    const dbg = new Session(p, async (line) => { const [, at, n] = line.split(" ").map(Number); return rsp(`m${at!.toString(16)},${n!.toString(16)}`); });
    /** The stop: the call stack by qWasmCallStack, each frame's base by qWasmLocal of the local DWARF names for it. */
    const stopped = async (reply: string, reason: string): Promise<bigint> => {
      expect(reply).toMatch(new RegExp(`^T05thread:[0-9a-f]+;.*reason:${reason};$`));
      const pcs = ((await rsp(`qWasmCallStack:1`)).match(/.{16}/g) ?? []).map(little);
      expect(little(/;00:([0-9a-f]{16});/.exec(reply)![1]!)).toBe(pcs[0]);
      const frames: number[] = [];
      for (const [i, pc] of pcs.entries()) {
        // (An outer frame's address is looked up one before, as a debugger does with a return address.)
        const place = Number(pc - OBJECT) - code - (i ? 1 : 0), fn = p.info.funcs.find((f) => place >= f.low && place < f.high);
        const local = fn ? p.locals[p.stops.findIndex((s) => s >= fn.low && s < fn.high)] ?? -1 : -1;
        const base = local >= 0 ? await rsp(`qWasmLocal:${i};${local}`) : "E03";
        frames.push(place, base.startsWith("E") ? 0 : Number(little(base)));
      }
      dbg.took(`stop,0,0,${frames.join(",")}`);
      return pcs[0]!;
    };
    return { d, rsp, stopped, dbg, p, address, little, framed, printed: () => printed };
  };

  it("a session as lldb's WebAssembly support would hold it: the module, a breakpoint by a code address, the call stack, a variable by its frame's base, a step, the output and the end", async () => {
    const { stops: program, debugserver: server } = built({ stops: ["-ossys-debug", new URL("fixtures/stops.c", import.meta.url).pathname], debugserver: SERVER });
    const { d, rsp, stopped, dbg, p, address, little, framed, printed } = await client("stops", program!, server!);
    expect(await rsp("qSupported:xmlRegisters=i386")).toContain("qXfer:libraries:read+");
    expect(await rsp("qHostInfo")).toContain(`triple:${Buffer.from("wasm32-unknown-wasi").toString("hex")};`);
    const first = await rsp("?");
    expect(first).toMatch(/^T05thread:[0-9a-f]+;name:stops;.*reason:trace;$/);
    const tid = /thread:([0-9a-f]+)/.exec(first)![1]!;
    expect([await rsp("qfThreadInfo"), await rsp("qsThreadInfo"), await rsp("qC"), await rsp("qRegisterInfo0")]).toEqual([`m${tid}`, "l", `QC${tid}`, expect.stringContaining("name:pc;")]);
    // The one module, at lldb's address for module 0 in the space code is in; its file read from there.
    expect(await rsp("qXfer:libraries:read::0,fff")).toBe('l<library-list><library name="/bin/stops"><section address="0x4000000000000000"/></library></library-list>');
    expect(await rsp("m4000000000000000,8")).toBe("0061736d01000000");
    expect(await rsp(`vFile:size:${Buffer.from("/bin/stops").toString("hex")}`)).toBe(`F${program!.length.toString(16)}`);
    // A breakpoint at a function's first address is one at its first statement (past its prologue), reported where it was asked for.
    const descend = p.info.funcs.find((f) => f.name === "descend")!;
    expect(p.stops).not.toContain(descend.low);
    expect(await rsp(`Z0,${address(descend.low)},1`)).toBe("OK");
    expect((await stopped(await rsp("c"), "breakpoint")).toString(16)).toBe(address(descend.low));
    expect(dbg.where()).toBe("descend:16 < main:99");
    expect(await rsp(`z0,${address(descend.low)},1`)).toBe("OK");
    // `b stops.c:20`: the line's row in the line table.
    const line20 = p.stops[dbg.at("stops.c", 20)[0]!]!;
    expect(await rsp(`Z0,${address(line20)},1`)).toBe("OK");
    expect((await stopped(await rsp("vCont;c"), "breakpoint")).toString(16)).toBe(address(line20));
    expect(dbg.where()).toBe("descend:20 < main:99");
    expect([await dbg.read("depth"), await dbg.read("scale"), await dbg.read("label"), await dbg.read("squares"), await dbg.read("total"), await dbg.read("argc", 1)])
      .toEqual([1, 1.5, "hello, stops", [1, 4, 9, 16], 7, 1]);
    // No other local is to be had, nor the operand stack; the one global is the stack pointer, at or below the frame's base.
    expect([await rsp("qWasmLocal:0;999"), await rsp("qWasmStackValue:0;0"), await rsp("qWasmGlobal:0;7")]).toEqual(["E03", "E03", "E03"]);
    expect(Number(little(await rsp(`qWasmGlobal:0;${p.sp}`)))).toBeLessThanOrEqual(dbg.frames()[0]!.base);
    expect(await rsp(`z0,${address(line20)},1`)).toBe("OK");
    // A step is a statement on; then to the end, with what the program printed.
    expect((await stopped(await rsp(`vCont;s:${tid}`), "trace")).toString(16)).not.toBe(address(line20));
    expect(dbg.where()).toMatch(/^(descend:2[01]|main:\d+)/);
    expect(await rsp("c")).toBe("W60");
    expect(printed()).toBe("got 115, again 109, x 21, total 61\n");
    d.host.type(framed("k"));
    await expect.poll(() => d.kernel.processes().length, { timeout: 20_000 }).toBe(0);
  }, 120_000);

  it("next and finish as lldb makes them, of a step into a call and a breakpoint at its return address: every line in its turn, over calls, in a loop and over a call that calls itself; a signal by the protocol's number, both ways", async () => {
    const { steps, debugserver } = built({ steps: ["-ossys-debug", "steps.c"], debugserver: SERVER }, { "steps.c": STEPS });
    const { d, rsp, stopped, dbg, p, address, framed } = await client("steps", steps!, debugserver!);
    const fn = (name: string) => p.info.funcs.find((f) => f.name === name)!;
    const line = () => dbg.where().split(" < ")[0]!;
    const depth = () => dbg.frames().length;
    /** Out of the innermost call, by a breakpoint at its return address: it is said to be there, however far it really ran. */
    const finish = async () => {
      const back = address(dbg.frames()[1]!.pc + 1);
      expect(await rsp(`Z0,${back},1`)).toBe("OK");
      expect((await stopped(await rsp("c"), "breakpoint")).toString(16)).toBe(back);
      expect(await rsp(`z0,${back},1`)).toBe("OK");
    };
    const next = async (): Promise<string> => {
      const from = line(), deep = depth();
      do { await stopped(await rsp("s"), "trace"); if (depth() > deep) await finish(); } while (line() === from && depth() === deep);
      return line();
    };
    const run = async (place: number) => {
      expect(await rsp(`Z0,${address(place)},1`)).toBe("OK");
      expect((await stopped(await rsp("c"), "breakpoint")).toString(16)).toBe(address(place));
      expect(await rsp(`z0,${address(place)},1`)).toBe("OK");
    };
    // (A function without a line table has nowhere to stop: refused, not moved to the next that has one.)
    expect(await rsp(`Z0,${address(p.starts.find((at) => !p.info.funcs.some((f) => f.low === at))!)},1`)).toBe("E01");
    await run(fn("main").low);
    const lines = [];
    for (let i = 0; i < 9; i++) lines.push(await next());
    expect(lines).toEqual(["main:12", "main:13", "main:14", "main:13", "main:14", "main:13", "main:15", "main:18", "main:19"]);
    expect(await rsp("s")).toMatch(/^T1fthread:.*reason:signal;$/);
    expect(await rsp("C1f")).toBe("X1f");
    d.host.type(framed("k"));
    await expect.poll(() => d.kernel.processes().length, { timeout: 20_000 }).toBe(0);
  }, 120_000);

  it("into a call from a breakpoint inside its statement, out of a call among calls of the same function, and an answer to `k`", async () => {
    const { steps, debugserver } = built({ steps: ["-ossys-debug", "steps.c"], debugserver: SERVER }, { "steps.c": STEPS });
    const { d, rsp, stopped, dbg, p, address } = await client("steps", steps!, debugserver!);
    const at = (line: number) => p.stops[dbg.at("steps.c", line)[0]!]!;
    const set = async (place: number, on = true) => expect(await rsp(`${on ? "Z" : "z"}0,${address(place)},1`)).toBe("OK");
    await set(at(18));
    await stopped(await rsp("c"), "breakpoint");
    // lldb runs to the next branch by a breakpoint on it (the call, within the statement), and steps from there.
    const inside = at(18) + 1;
    await set(inside);
    expect((await stopped(await rsp("s"), "breakpoint")).toString(16)).toBe(address(inside));
    await stopped(await rsp("s"), "trace");
    expect(dbg.where()).toBe("fact:7 < main:18");
    // fact(4) at its call of itself: over it, past the statements the deeper calls run, to its own next line.
    await set(at(8));
    await stopped(await rsp("c"), "breakpoint");
    await set(at(8), false);
    await stopped(await rsp("s"), "trace");
    expect(dbg.where()).toBe("fact:7 < fact:8 < main:18");
    const back = dbg.frames()[1]!.pc + 1;
    await set(back);
    expect((await stopped(await rsp("c"), "breakpoint")).toString(16)).toBe(address(back));
    expect(dbg.where()).toBe("fact:8 < main:18");
    expect(await dbg.read("n")).toBe(4);
    await stopped(await rsp("s"), "trace");
    expect([dbg.where(), await dbg.read("below")]).toEqual(["fact:9 < main:18", 6]);
    expect(await rsp("k")).toBe("X09");
    await expect.poll(() => d.kernel.processes().length, { timeout: 20_000 }).toBe(0);
  }, 120_000);
});

describe("trace: a program's system calls shown (programs/system/trace.c, on ptrace)", () => {
  it("each call with its arguments and its result, a signal and the end it brings, a program started; the program's own output and status kept", async () => {
    const calls = (text: string) => text.replace(/0x[0-9a-f]+/g, "PTR").replace(/(kill\(|from )\d+/g, "$1N");
    expect(calls(await bash("trace -o /tmp/t.out sh -c 'echo hi; kill -USR1 $$; echo not'; echo status $?; grep -E '^(execve|write|kill|---|\\+\\+\\+)' /tmp/t.out"))).toBe([
      "hi", "status 138",
      'execve("/bin/sh", ["sh", "-c", "echo hi; kill -USR1 $$; echo not"], PTR) = 0',
      'write(1, "hi\\n", 3) = 3', "kill(N, 10) = 0", "--- SIGUSR1 (10) from N ---", "+++ killed by SIGUSR1 +++", "",
    ].join("\n"));
    expect(await bash("trace -o /tmp/t.out cat /etc/motd /nowhere; echo status $?; grep -E '^(openat|read)|exited' /tmp/t.out")).toBe([
      "Welcome to OSSys.", "cat: /nowhere: No such file or directory", "status 1",
      'openat(AT_FDCWD, "/etc/motd", 0x8000, 0) = 3', 'read(3, "Welcome to OSSys.\\n", 262144) = 18', 'read(3, "", 262144) = 0',
      'openat(AT_FDCWD, "/nowhere", 0x8000, 0) = -1 No such file or directory', "+++ exited with 1 +++", "",
    ].join("\n"));
    // A program the traced one starts is shown starting, and runs untraced; without -o the lines are on standard error.
    expect(await bash("trace sh -c '/bin/echo child; exit 3' 2>/tmp/t.out; echo status $?; grep -cE '^(fork\\(\\)|ossys_spawn\\(\"/bin/echo\".*) = [0-9]+$' /tmp/t.out; grep -c 'write(1, \"child' /tmp/t.out; tail -n 1 /tmp/t.out"))
      .toBe("child\nstatus 3\n1\n0\n+++ exited with 3 +++\n");
    // With -f what it starts is traced too, a fork's child and a spawned program, each line with its process.
    const pids: string[] = [];
    const named = (text: string) => text.replace(/\[pid (\d+)\]/g, (_, pid: string) => { if (!pids.includes(pid)) pids.push(pid); return `[${"ABCD"[pids.indexOf(pid)]}]`; }).replace(/= \d+$/gm, "= N").replace(/0x[0-9a-f]+/g, "PTR");
    expect(named(await bash("trace -f -o /tmp/t.out sh -c '(echo sub; exit 4); cat /etc/motd; exit 3'; echo status $?; grep -E 'write\\(1|exited|\\] (fork|execve)' /tmp/t.out"))).toBe([
      "sub", "Welcome to OSSys.", "status 3",
      '[A] execve("/bin/sh", ["sh", "-c", "(echo sub; exit 4); cat /etc/motd; exit 3"], 0xffee4) = N', "[A] fork() = N",
      '[B] write(1, "sub\\n", 4) = N', "[B] +++ exited with 4 +++", "[A] fork() = N",
      '[C] execve("/bin/cat", ["cat", "/etc/motd"], PTR) = N', '[C] write(1, "Welcome to OSSys.\\n", 18) = N', "[C] +++ exited with 0 +++", "[A] +++ exited with 3 +++", "",
    ].join("\n").replace("0xffee4", "PTR"));
    // -p attaches to a program that runs: refused without the grant (the program none the worse), and with it too of a
    // program started before it was given, whose worker has no part of ptrace; of one started since, its calls from
    // then on, and it is left running.
    const loop = "sh -c 'while :; do echo tick; sleep 0.1; done' >/dev/null & p=$!; sleep 0.5";
    const refused = "trace: N: Operation not permitted (attaching takes the grant ossys:kernel/attach, a program started after it was granted, and one that has not said no)\nruns\n";
    expect(await bash(`${loop}; echo $p > /tmp/early; /bin/trace -p $p 2>&1 | sed 's/[0-9]\\+/N/'; kill -0 $p && echo runs`)).toBe(refused);
    s.kernel.grant("/bin/trace", "ossys:kernel/attach");
    expect(await bash(`p=$(cat /tmp/early); /bin/trace -p $p 2>&1 | sed 's/[0-9]\\+/N/'; kill -0 $p && echo runs; kill $p`)).toBe(refused);
    expect(await bash(`${loop}; /bin/trace -o /tmp/t.out -p $p & t=$!; sleep 2; kill -TERM $t; wait $t; echo status $?; sleep 0.3; kill -0 $p && echo runs; kill $p; grep -c 'write(1, "tick' /tmp/t.out | sed 's/[1-9][0-9]*/some/'`)).toBe("status 0\nruns\nsome\n");
  }, 60_000);
});

describe("debug: a line debugger, a client of the stub (programs/system/debug.c; ADR 0150)", () => {
  it("a session: breakpoints by function and by line, next, step and finish by the line table, the call stack, a local, a field and a global, and on to the program's end", async () => {
    // (The debugger and the stub are the image's, as built: only a program of the image can hold the grant to attach.)
    // (As many statements as the loader makes stop points: those of functions the linker left out would fall on others'.)
    let statements = 0;
    const dir = mkdtempSync(join(tmpdir(), "debug-"));
    try {
      // (And a program that never ends, to attach to.)
      writeFileSync(join(dir, "forever.c"), FOREVER);
      for (const [name, source] of [["stops", new URL("fixtures/stops.c", import.meta.url).pathname], ["forever", join(dir, "forever.c")]] as const) {
        expect(spawnSync(new URL("../../../toolchains/musl/ossys-cc", import.meta.url).pathname, ["-ossys-debug", source, "-o", join(dir, name)], { encoding: "utf8", env: { ...process.env, OSSYS_CC_NOASYNCIFY: "1" } }).stderr).toBe("");
        const f = await s.root.openAtAsync(`bin/${name}`, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
        if (!f.ok) throw new Error(f.error);
        if (name === "stops") statements = plan(readFileSync(join(dir, name))).stops.length;
        await f.value.writeAsync(readFileSync(join(dir, name)));
        await f.value.dropAsync();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // (The source file is not in OSSys: a place is said by function and line. Pointers are as they come.)
    const commands = ["break descend", "break stops.c:22", "run", "delete 1", "next", "next", "next", "print squares", "print at->x", "print total", "continue", "step", "backtrace", "finish",
      "delete", "finish", "print below", "up", "print p.y", "print p", "print nosuch", "print total + 1", "x/1x &total", "continue", "quit"];
    const text = (await bash(`printf '%s\\n' ${commands.map((c) => `'${c}'`).join(" ")} | /bin/debug /bin/stops; echo status $?`)).replace(/0x[0-9a-f]+/g, "PTR");
    const d = (depth: number, scale: string, line: number) => `descend (depth=${depth}, scale=${scale}, at=PTR, label=PTR "hello, stops") at stops.c:${line}`;
    expect(text.split("(debug) ").map((t) => t.trim())).toEqual([`Reading symbols from /bin/stops: 23 functions, ${statements} statements.`,
      "Breakpoint 1: descend at stops.c:18.", "Breakpoint 2: descend at stops.c:22.", `Breakpoint 1, ${d(1, "1.5", 18)}`, "",
      d(1, "1.5", 19), d(1, "1.5", 20), d(1, "1.5", 21), "$1 = {1, 4, 9, 16}", "$2 = 11", "$3 = 11", `Breakpoint 2, ${d(1, "1.5", 22)}`,
      // step goes into the call (the function calling itself); finish comes to the breakpoint in it, then out to the caller.
      d(2, "3", 18), `#0  ${d(2, "3", 18)}\n#1  ${d(1, "1.5", 22)}\n#2  main (argc=1, argv=PTR) at stops.c:99`,
      `Run till exit from #0  ${d(2, "3", 18)}\n\nBreakpoint 2, ${d(2, "3", 22)}`, "", `Run till exit from #0  ${d(2, "3", 22)}\n${d(1, "1.5", 23)}`, "$4 = 114",
      "#1  main (argc=1, argv=PTR) at stops.c:99", "$5 = 2.5", "$6 = {x = 16, y = 2.5}", 'No variable "nosuch" is known here.',
      '"total + 1": this debugger prints a variable, its fields (a.b, p->b), an element (a[3]) and what a pointer points to (*p): no other expression.',
      "PTR:\tPTR", "got 115, again 109, x 21, total 61\n[Program exited with status 96]", "status 0"]);
    expect(s.kernel.processes()).toEqual([]);
    // -p attaches (the stub's --attach, by the grant): the stack by places, a global, no frame's variables and no steps; the program is left running.
    s.kernel.grant("/bin/debugserver", "ossys:kernel/attach");
    const attached = await bash("/bin/forever & p=$!; sleep 0.5; printf '%s\\n' backtrace 'print by' 'print ticks' next kill | /bin/debug -p $p /bin/forever 2>&1; kill -0 $p && echo runs; kill $p");
    expect(attached).toMatch(/\n#\d {2}count \(by=\?\) at forever\.c:4\n#\d {2}main \(\) at forever\.c:7\n\(debug\) by is in a frame whose base is not known here\.\n\(debug\) \$1 = \d+\n\(debug\) This program has no steps and no breakpoints[^\n]*\n\(debug\) \[Detached: the program runs on\]\n\(debug\) \nruns\n$/);
    // Started with OSSYS_DEBUGGABLE=1 it has them, and its frames' variables: a loop's first statement is met at every turn. Let go, it runs on, and is attached to again.
    const later = (...what: string[]) => `(printf '%s\\n' ${what.map((c) => `'${c}'`).join(" ")} | /bin/debug -p $p /bin/forever 2>&1)`;
    const free = await bash(`OSSYS_DEBUGGABLE=1 /bin/forever & p=$!; sleep 0.5; ${later("break forever.c:4", "continue", "print by", "continue", "next", "quit")}; sleep 0.3; ${later("print by", "quit")}; kill -0 $p && echo runs; kill $p`);
    expect([...free.matchAll(/^.*(?:Attached to|count \(by|= 2$|runs$).*$/gm)].map((m) => m[0].replace(/process \d+/, "process N"))).toEqual(["Attached to process N.", "count (by=2) at forever.c:4", "Breakpoint 1, count (by=2) at forever.c:4", "(debug) $1 = 2",
      "Breakpoint 1, count (by=2) at forever.c:4", expect.stringContaining("count (by=2) at forever.c:4"), "Attached to process N.", "count (by=2) at forever.c:4", "(debug) $1 = 2", "(debug) runs"]);
  }, 120_000);

  it("a program with threads: listed, one chosen, its stack and variables, a step of one while the others run, a breakpoint that is any thread's, a thread's abort; trace shows each thread's calls; and all of it of one attached to as it runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "debug-"));
    try {
      expect(spawnSync(new URL("../../../toolchains/musl/ossys-cc", import.meta.url).pathname, ["-ossys-debug", "-pthread", new URL("fixtures/threads.c", import.meta.url).pathname, "-o", join(dir, "threads")], { encoding: "utf8" }).stderr).toBe("");
      const f = await s.root.openAtAsync("bin/threads", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
      if (!f.ok) throw new Error(f.error);
      await f.value.writeAsync(readFileSync(join(dir, "threads")));
      await f.value.dropAsync();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const sums = "sums 10 100, turns 8, spun 1";
    // (Every hit of the breakpoint is one stop, whichever thread's: eight turns. Which thread comes first is not known.)
    const debug = async (args: string, ...commands: string[]) => (await bash(`printf '%s\n' ${commands.map((c) => `'${c}'`).join(" ")} | /bin/debug /bin/threads ${args} 2>&1`));
    const hits = await debug("", "break turn", "run", "info threads", ...Array<string>(8).fill("continue"), "quit");
    expect(hits.match(/^Breakpoint 1, turn \(job=0x[0-9a-f]+, round=[1-4]\) at threads\.c:14$/gm)?.length).toBe(8);
    expect(hits).toMatch(/\n\(debug\) \* \d+ +threads +turn \(/);
    expect(hits).toMatch(/\n {2}\d+ +threads +in a call from main \(argc=1, argv=0x[0-9a-f]+\) at threads\.c:5\d\n/);
    expect(hits).toContain(`${sums}\n[Program exited normally]\n`);
    expect(await debug("", "break turn", "run", "delete", "next", "print round", "quit")).toMatch(/\nturn \(.*, round=1\) at threads\.c:15\n\(debug\) \$1 = 1\n|\(debug\) turn \(.*, round=1\) at threads\.c:15\n\(debug\) \$1 = 1\n/);
    // A thread's abort: the stop is in it, with its variables; and the first thread, chosen by its number (the program's: one of the next few), is where it waits, with its own.
    const abort = await bash(`{ echo run; echo 'info locals'; for i in 1 2 3 4; do echo "thread $((BASHPID + i))"; done; echo 'info locals'; } | /bin/debug /bin/threads more 2>&1`);
    expect(abort).toMatch(/Program received signal SIGABRT\.\n.*\ncrash \(arg=0x[0-9a-f]+\) at threads\.c:41\n/);
    expect(abort).toMatch(/\(debug\) by = 0\n/);
    expect(abort).toMatch(/\[Thread \d+ \(threads\)\]\n#\d+ {2}main \(argc=2, .*\) at threads\.c:60\n/);
    expect(abort).toContain("{id = 1, rounds = 4, sum = 10}");
    // Attached to: by trace, which lets it go; then, the same program, by the debugger, whose breakpoint is any thread's to
    // the program's end. One not started to be debugged later is stopped and listed all the same, but for the thread that
    // looks nowhere (this build has no checks in its loops). Both go on to the same end as undisturbed.
    s.kernel.grant("/bin/debugserver", "ossys:kernel/attach"); s.kernel.grant("/bin/trace", "ossys:kernel/attach");
    // (It takes its turns once it has read a byte, given when the breakpoint is there.)
    const later = await bash(`mkfifo /tmp/go; exec 7<>/tmp/go; for d in 1 0; do OSSYS_DEBUGGABLE=$d /bin/threads wait <&7 & p=$!; sleep 0.7; rm -f /tmp/said
      /bin/trace -o /tmp/t$d -p $p & t=$!; sleep 0.5; kill -TERM $t; wait $t; echo trace $?
      { printf '%s\n' 'info threads' 'print held' 'break turn'; [ $d = 0 ] || { until grep -qs 'Breakpoint 1:' /tmp/said; do sleep 0.1; done; echo >&7; for i in 1 2 3 4 5 6 7 8 9; do echo continue; done; }; echo quit; } | /bin/debug -p $p /bin/threads > /tmp/said 2>&1
      [ $d = 1 ] || echo >&7; wait $p; echo status $?; cat /tmp/said; echo; done; exec 7>&-; rm -f /tmp/go`);
    const [, free = "", plain = ""] = later.split(/^trace /m);
    for (const text of [free, plain]) {
      expect(text).toMatch(/^0\n[^]*status 0\n/);
      expect(text).toMatch(/\d+ +threads +in a call from main \(argc=\S+, argv=\S+\) at threads\.c:50\n/);
      expect(text).toMatch(/\d+ +threads +in a call from sleeper \(arg=\S+\) at threads\.c:34\n/);
      expect(text.match(/\d+ +threads +in a call from work \(/g)?.length).toBe(2);
      expect(text).toContain("$1 = 1\n");
      expect(text).toContain(`${sums}\n`);
    }
    expect(free).toMatch(/\d+ +threads +spin \(arg=0x[0-9a-f]+\) at threads\.c:2\d\n/);
    expect(free.match(/^Breakpoint 1, turn \(job=0x[0-9a-f]+, round=[1-4]\) at threads\.c:14$/gm)?.length).toBe(8);
    expect(plain).toMatch(/\d+ +threads \(still running\)/);
    expect(await bash("grep -cE '^\\[pid [0-9]+\\] .*clock_nanosleep' /tmp/t1 | sed 's/[1-9][0-9]*/some/'")).toBe("some\n");
    expect(await bash("trace -o /tmp/t.out /bin/threads; grep -c 'not implemented' /tmp/t.out; grep -o '\\[pid [0-9]*\\] exit(0) = ?' /tmp/t.out | sort -u | wc -l")).toMatch(new RegExp(`^${sums}\n0\n *4\n$`));
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);

  it("next over calls, in a loop and over a recursive one, and a signal by its name; a program built with -g alone says that it cannot be stopped, and how to build it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "debug-"));
    try {
      writeFileSync(join(dir, "steps.c"), STEPS);
      // (steps-in: as clang -g inside OSSys links it, no loop checks and nothing rewritten after the linker.)
      for (const [name, how] of [["steps", "-ossys-debug"], ["steps-in", "-g"], ["steps-g", "-g"]] as const) {
        expect(spawnSync(new URL("../../../toolchains/musl/ossys-cc", import.meta.url).pathname, [how, "steps.c", "-o", name], { cwd: dir, encoding: "utf8", env: { ...process.env, OSSYS_CC_NOASYNCIFY: "1", ...(name === "steps-in" ? { OSSYS_CC_NOPOLL: "1" } : {}) } }).stderr).toBe("");
        const f = await s.root.openAtAsync(`bin/${name}`, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
        if (!f.ok) throw new Error(f.error);
        await f.value.writeAsync(readFileSync(join(dir, name)));
        await f.value.dropAsync();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const debug = async (program: string, ...commands: string[]) => (await bash(`printf '%s\\n' ${commands.map((c) => `'${c}'`).join(" ")} | /bin/debug /bin/${program} 2>&1`));
    for (const program of ["steps", "steps-in"]) {
      const text = await debug(program, "break main", "run", ..."nnnnnnnn", "print sum", "next", "continue");
      expect([...text.matchAll(/steps\.c:(\d+)$/gm)].map((m) => Number(m[1]))).toEqual([12, 13, 14, 13, 14, 13, 15, 18, 19, 19]);
      expect(text).toContain("$1 = 24\n");
      expect(text).toContain("Program received signal SIGUSR2.");
      expect(text).toContain("Program terminated with signal SIGUSR2.");
    }
    const plain = await debug("steps-g", "run");
    expect(plain).toContain("no stop points: its line table does not fit its code, as when it is built with -g alone (build it with -ossys-debug, or by clang -g in OSSys)\n");
    expect(plain).toContain("/bin/steps-g can be stopped at none of its lines: it runs, and shows its signals and memory.\n");
  }, 120_000);
});

describe("lldb, LLVM's debugger, on the stub (toolchains/ports/lldb; ADR 0160)", () => {
  const root = new URL("../../../.cache/ports/lldb/root/", import.meta.url);
  it.skipIf(!existsSync(new URL("usr/bin/lldb", root)))("a session: a breakpoint, the stack, next, step into a call and finish out of it, a frame's variables, an expression, and on to an abort; a trap is a stop at its line, in a signal's handler too, with the stack and the variables; a program with threads: every hit of a breakpoint, the threads, another's variables; one attached to, with threads and without them, with stop points and without", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lldb-"));
    const put = async (path: string, from: string | URL, mode: number) => {
      const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, mode);
      if (!f.ok) throw new Error(f.error);
      await f.value.writeAsync(readFileSync(from));
      await f.value.dropAsync();
    };
    try {
      writeFileSync(join(dir, "sum.c"), ["#include <stdlib.h>", "struct pair { int a; double b; };", "static int twice(int n) {", "  int r = n * 2;", "  return r;", "}",
        "int main(void) {", "  struct pair p = {3, 1.5};", "  p.a = twice(p.a);", "  p.a += 1;", "  if (p.a == 7) abort();", "  return 0;", "}", ""].join("\n"));
      expect(spawnSync(new URL("../../../toolchains/musl/ossys-cc", import.meta.url).pathname, ["-ossys-debug", "sum.c", "-o", "sum"], { cwd: dir, encoding: "utf8", env: { ...process.env, OSSYS_CC_NOASYNCIFY: "1" } }).stderr).toBe("");
      await put("bin/sum", join(dir, "sum"), 0o755);
      writeFileSync(join(dir, "traps.c"), ["#include <signal.h>", "#include <string.h>", "static int divide(int a, int b) {", "  int before = a + 1;", "  return a / b + before;", "}",
        "static void handler(int sig) { divide(sig, 0); }", "int main(int argc, char **argv) {", "  int (*volatile none)(int) = 0;", "  switch (argv[1][0]) {", "  case 'd': return divide(42, argc - 2);",
        "  case 'u': __builtin_trap();", "  case 'n': return none(1);", "  case 's': return (int)strlen((const char *)0xfffffff0u);", "  case 'h': signal(SIGUSR2, handler); raise(SIGUSR2);", "  }", "  return 0;", "}", ""].join("\n"));
      expect(spawnSync(new URL("../../../toolchains/musl/ossys-cc", import.meta.url).pathname, ["-ossys-debug", "traps.c", "-o", "traps"], { cwd: dir, encoding: "utf8", env: { ...process.env, OSSYS_CC_NOASYNCIFY: "1" } }).stderr).toBe("");
      await put("bin/traps", join(dir, "traps"), 0o755);
      writeFileSync(join(dir, "forever.c"), FOREVER);
      for (const [name, ...how] of [["forever", "forever.c"], ["threads", "-pthread", new URL("fixtures/threads.c", import.meta.url).pathname]] as const) {
        expect(spawnSync(new URL("../../../toolchains/musl/ossys-cc", import.meta.url).pathname, ["-ossys-debug", ...how, "-o", name], { cwd: dir, encoding: "utf8" }).stderr).toBe("");
        await put(`bin/${name}`, join(dir, name), 0o755);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    await put("bin/lldb", new URL("usr/bin/lldb", root), 0o755);
    await s.root.createDirAtAsync("etc/lldb", 0o755);
    await put("etc/lldb/lldbinit", new URL("etc/lldb/lldbinit", root), 0o644);
    const commands = ["b sum.c:9", "run", "bt", "step", "next", "frame variable", "finish", "next", "print p.a * 2 + p.b", "continue"];
    // (After a crash lldb stays at its prompt, even with -b, once it has done what -k says.)
    const text = await bash(`/bin/lldb -b ${commands.map((c) => `-o '${c}'`).join(" ")} -k 'print 6 * 7' -k kill -k quit /bin/sum 2>&1 | cat`);
    expect(text).not.toContain("error:");
    // (The system's start-up file is read without a word.)
    expect(text).toMatch(/^\(lldb\) target create/);
    expect([...text.matchAll(/frame #0: \S+ sum`(\w+)(?:\([^)]*\))? at sum\.c:(\d+)/g)].map((m) => `${m[1]} ${m[2]}`)).toEqual(["main 9", "main 9", "twice 4", "twice 5", "main 9", "main 10"]);
    expect([...text.matchAll(/stop reason = (.*)/g)].map((m) => m[1])).toEqual(["breakpoint 1.1", "breakpoint 1.1", "step in", "step over", "step out", "step over", "signal SIGABRT"]);
    expect(text).toMatch(/\(int\) n = 3\n\(int\) r = 6\n/);
    expect(text).toContain("(double) 13.5\n");
    expect(text).toContain("(int) 42\n");
    // Traps: the signal Linux would have sent, the innermost frame of the program's with a line, and 134 from going on.
    const trap = (what: string, ...more: string[]) => bash(`/bin/lldb -b -o 'process handle -s false SIGUSR2' -o run ${["bt", ...more, "continue", "quit"].map((c) => `-k '${c}'`).join(" ")} /bin/traps -- ${what} 2>&1 | cat`);
    for (const [what, signal, where] of [["d", "SIGFPE", "divide(a=42, b=0) at traps.c:5"], ["u", "SIGILL", "main(argc=2, argv="], ["n", "SIGSEGV", "main(argc=2, argv="], ["s", "SIGSEGV", "strlen"], ["h", "SIGFPE", "divide(a=12, b=0) at traps.c:5"]] as const) {
      const said = await trap(what, ...(what === "d" ? ["frame variable"] : []));
      expect(said, what).toContain(`stop reason = signal ${signal}\n`);
      expect(/\* frame #0: \S+ traps`(.*)/.exec(said)?.[1], what).toContain(where);
      expect(said, what).toMatch(/frame #\d+: \S+ traps`main\(argc=2, argv=0x[0-9a-f]+\) at traps\.c:1\d/);
      expect(said, what).toContain("exited with status = 134");
      if (what === "d") expect(said).toContain("(int) before = 43\n");
    }
    // (And undebugged, a trap is what it was.)
    expect(await bash("/bin/traps d; echo status $?")).toMatch(/divide by zero[^\n]*\n(.*\n)?status 134\n$/);
    // (Every one of the eight turns, by whichever thread; and another thread's frame, whose variables are its own.)
    const hits = await bash("/bin/lldb -b -o 'b turn' -o 'br modify -G true 1' -o 'b main' -o run -o 'br list 1' -o c -o 'br list 1' -o quit /bin/threads 2>&1 | cat");
    expect([...hits.matchAll(/resolved = 1(?:, hit count = (\d+))? Options/g)].map((m) => m[1] ?? "0")).toEqual(["0", "8"]);
    expect(hits).toContain("sums 10 100, turns 8, spun 1");
    const threads = await bash("/bin/lldb -b -o 'b turn' -o run -o next -o 'thread list' -o 'frame variable round' -o 'thread select 1' -o 'up 5' -o 'frame variable argc zero' -o 'br delete -f' -o c -o quit /bin/threads 2>&1 | cat");
    expect([...threads.matchAll(/stop reason = (.*)/g)].slice(0, 2).map((m) => m[1])).toEqual(["breakpoint 1.1", "step over"]);
    expect(threads).toMatch(/\* thread #\d+: tid = 0x[0-9a-f]+, 0x[0-9a-f]+ threads`turn\(job=0x[0-9a-f]+, round=1\) at threads\.c:15:\d+/);
    expect(threads).toMatch(/\(int\) round = 1\n/);
    expect(threads).toMatch(/\(int\) argc = 1\n\(int\) zero = 0\n/);
    expect(threads).toContain("exited with status = 0");
    s.kernel.grant("/bin/debugserver", "ossys:kernel/attach");
    // Attached to, a program with threads: they are listed, any comes to a breakpoint, and it is left running to its end.
    const joined = await bash("mkfifo /tmp/go; exec 7<>/tmp/go; OSSYS_DEBUGGABLE=1 /bin/threads wait <&7 & p=$!; sleep 0.5; /bin/lldb -b -o \"attach -p $p\" -o 'thread list' -o 'b turn' -o 'expr held = 0' -o c -o 'frame variable round' -o detach -o quit /bin/threads 2>&1 | cat; echo >&7; wait $p; echo status $?; exec 7>&-; rm -f /tmp/go");
    expect(joined.match(/^[* ] thread #\d+: tid = /gm)?.length).toBe(5);
    expect(joined).toMatch(/stop reason = breakpoint 1\.1\n[^]*\(int\) round = 1\n/);
    expect(joined).toContain("sums 10 100, turns 8, spun 1\n");
    expect(joined).toMatch(/\nstatus 0\n$/);
    // `attach -p`: with stop points if it was started so; without, a breakpoint is said not to be possible and a step stops at once, saying why; and both run on.
    const attach = await bash("OSSYS_DEBUGGABLE=1 /bin/forever & p=$!; /bin/forever & q=$!; sleep 0.5; for n in $p $q; do /bin/lldb -b -o \"attach -p $n\" -o 'b forever.c:4' -o next -o 'br list' -o quit /bin/forever 2>&1 | cat; done; kill -0 $p && kill -0 $q && echo run; kill $p $q");
    expect([...attach.matchAll(/stop reason = (.*)/g)].map((m) => m[1])).toEqual([expect.stringMatching(/^(breakpoint 1\.1|step over)$/), "no stop points, so no steps"]);
    expect(attach.match(/^warning: failed to set breakpoint site .*: the program has no stop points, so it can stop at no line: .*OSSYS_DEBUGGABLE=1/gm)?.length).toBe(1);
    expect(attach).toMatch(/\nrun\n$/);
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);
});

describe("nxproxy, the X2Go proxy (components/ossys-gnu/ports/nx-libs: C++; /usr/bin/nxproxy in the image)", () => {
  const nxproxy = new URL("../../../.cache/ports/dev/bin/nxproxy", import.meta.url);
  it.skipIf(!existsSync(nxproxy))("starts, parses a session's options and fails cleanly with nothing to connect to", async () => {
    const f = await s.root.openAtAsync("bin/nxproxy", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(readFileSync(nxproxy));
    await f.value.dropAsync();
    expect(await s.run("/bin/nxproxy -v", 30_000)).toBe("NXPROXY - Version 3.5.99.27\n");
    await s.root.createDirAtAsync("tmp/.X11-unix", 0o777);
    expect(await s.run("/bin/nxproxy -S nx/nx,connect=unix:/tmp/nx.sock,retry=1,display=:0:50", 30_000))
      .toMatch(/Info: Proxy running in server mode[^]*Error: Connection to Unix file socket '\/tmp\/nx.sock' failed. Error is 2 [^]*Session terminated/);
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);
});

describe("the bindings for C and for TypeScript on QuickJS", () => {
  it("a C program and a script on /bin/qjs make interface calls, and start programs by their path", async () => {
    expect(await s.run("/bin/abitest", 30_000)).toBe("HOME=/home\nunset=0\nme=abitest args=1 group=1\nopen=1 noent\nlookup=-1\ntogether=0 0:/home 0:0 1:noent\nchild ended 0, own session 1\nmissing=-1 not-found\nshared=300 size=64 token=32 past=-1\ngone=-1\ndropped=-1 Bad file descriptor socket-dir=-1 Not a directory\n");
    // TypeScript as an application's is written, turned into what is shipped (the types taken out), and run by its "#!" line.
    // (The example application: no bundled one is in TypeScript, and `pnpm typecheck` checks this one as it would theirs.)
    const source = readFileSync(new URL("../../quickjs/example/app.ts", import.meta.url), "utf8");
    const f = await s.root.openAtAsync("tmp/app.js", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(strip(source)));
    await f.value.dropAsync();
    expect(await s.run("/tmp/app.js", 30_000)).toBe('/home undefined\n/bin/qjs /tmp/app.js\nnoent\n{"code":0,"signal":0}\nnot-found\n');
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);

  it("a script on /bin/qjs shows its own pixels (wimp.Surface) and reads raw input (wimp.pollInput)", async () => {
    if (!(await s.kernel.load("wimp")).ok) throw new Error("could not load the Wimp");
    const f = await s.root.openAtAsync("tmp/app.js", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(strip(readFileSync(new URL("../../quickjs/example/app.ts", import.meta.url), "utf8"))));
    await f.value.dropAsync();
    const ran = s.run("/tmp/app.js surface", 60_000);
    // (Awaited below; if the test fails before then, its rejection is not left unhandled, which would fail the whole run.)
    ran.catch(() => {});
    await s.host.waitFor("ready", 30_000);
    // ("ready" may already be in the output of an earlier test on this stack: wait for the window and its pixels.)
    let id = -1;
    for (const until = Date.now() + 30_000; Date.now() < until; await new Promise((r) => setTimeout(r, 20))) {
      const open = s.host.displayed.findLast((c) => c.type === "window-open" && c.kind === "canvas" && c.title === "Surface");
      id = open?.type === "window-open" ? open.id : -1;
      if (id >= 0 && s.host.displayed.some((c) => c.type === "surface-attach" && c.id === id)) break;
    }
    const pixel = (x: number, y: number) => {
      const attached = s.host.displayed.filter((c) => c.type === "surface-attach" && c.id === id).pop();
      const surface = attached?.type === "surface-attach" ? surfaceOf(attached.buffer) : null;
      const p = surface!.pixels, at = (y * surface!.width + x) * 4;
      return `${surface!.width}x${surface!.height} ${p[at]},${p[at + 1]},${p[at + 2]},${p[at + 3]}`;
    };
    // (Attached before its first present: under load the pixels may still be blank for a moment.)
    await expect.poll(() => [pixel(0, 0), pixel(12, 12), pixel(39, 29)], { timeout: 10_000 }).toEqual(["40x30 255,128,0,255", "40x30 0,0,128,255", "40x30 255,128,0,255"]);
    const act = async (kind: RawInputKind, more: Partial<Extract<DisplayEvent, { type: "input" }>> = {}) => {
      s.host.user({ type: "input", id, kind, x: 0, y: 0, button: 0, buttons: 0, clicks: 0, code: "", key: "", location: 0, mods: 0, repeat: false, dx: 0, dy: 0, time: 0, text: "", ...more });
      await new Promise((r) => setTimeout(r, 50));
    };
    await act("key-down", { code: "KeyA", key: "a", mods: 1 });
    await act("text", { text: "a" });
    await act("pointer-down", { x: 3, y: 4, button: 3, buttons: 4, clicks: 1 });
    await act("wheel", { x: 6, y: 8, dy: 1 });
    s.host.user({ type: "window-resized", id, width: 20, height: 10 });
    expect(await ran).toBe(
      "1 2 false\n3\nrefused: a rectangle reaches past the end of the pixels\nready\n"
      + "key-down KeyA 0 0 0 0 1 0\ntext-input a 0 0 0 0 0 0\npointer-down  3 4 3 4 0 0\nwheel  6 8 0 0 0 1\nwindow-resized  20 10 0 0 0 0\n20 10 800\n",
    );
    expect(pixel(19, 9)).toBe("20x10 1,2,3,255");
  }, 90_000);

  it("window templates: C and QuickJS make a Templates file's window by name and hear its gadgets by name", async () => {
    // (Loaded already if the test before ran.)
    await s.kernel.load("wimp");
    const put = async (path: string, text: string) => {
      const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
      if (!f.ok) throw new Error(f.error);
      await f.value.writeAsync(new TextEncoder().encode(text));
      await f.value.dropAsync();
    };
    await put("tmp/Templates", JSON.stringify({ format: "ossys-templates", version: 1, windows: { main: { title: "Main", layout: "absolute", width: 200, height: 60, flags: { closable: false },
      gadgets: [{ type: "field", name: "host", text: "Host", x: 4, y: 4, width: 190, height: 24, help: "Where to" }, { type: "button", name: "ok", text: "OK", x: 120, y: 32, width: 70, height: 24, value: "default" }] } } }));
    await put("tmp/tpl.js", strip(`#!/bin/qjs
import * as templates from "ossys/templates";
import * as wimp from "ossys/wimp";
const t = templates.load(scriptArgs[1]);
console.log("windows: " + t.names().join(","));
try { t.create("nosuch"); } catch (e) { console.log((e as Error).message); }
const w = t.create("main", { title: "From QuickJS" });
w.set({ host: "set by QuickJS" });
console.log("ready " + w.get("host"));
for (;;) {
  const e = templates.event(wimp.poll());
  if (e?.kind === "changed") console.log("changed " + e.name + " " + e.value);
  if (e?.kind === "clicked") { console.log("clicked " + e.name + " host=" + w.get("host")); break; }
}
`));
    for (const [command, who] of [["/bin/templatetest /tmp/Templates", "C"], ["/tmp/tpl.js /tmp/Templates", "QuickJS"]]) {
      // (Only what this run shows: a window of the same title from an attempt before is not this one.)
      const from = s.host.displayed.length, at = s.host.output().length;
      const ran = s.run(command!, 30_000);
      ran.catch(() => {});
      let id = -1;
      await expect.poll(() => {
        const open = s.host.displayed.slice(from).findLast((c) => c.type === "window-open" && c.kind === "form" && c.title === `From ${who}`);
        id = open?.type === "window-open" ? open.id : -1;
        // (Set by name: that gadget alone, update-controls, desktop 0.23.0.)
        return s.host.displayed.some((c) => c.type === "form-update" && c.id === id && c.controls.length === 1 && c.controls[0]!.value === `set by ${who}`);
      }, { timeout: 20_000 }).toBe(true);
      const open = s.host.displayed.slice(from).find((c) => c.type === "window-open" && c.id === id);
      expect(open?.type === "window-open" && open.kind === "form" && [open.layout, open.controls[0]!.place]).toEqual([
        { absolute: true, width: 200, height: 60, closable: false }, { x: 4, y: 4, width: 190, height: 24, nextTo: false, group: "", help: "Where to" }]);
      // (The desktop is told of the value as it is set, before the program reads it back and says so: what is typed is
      // given only once it has, or it reads back what was typed.)
      await expect.poll(() => s.host.output().slice(at).includes(`ready set by ${who}\n`), { timeout: 20_000 }).toBe(true);
      s.host.user({ type: "form-changed", id, name: "host", value: "typed" });
      await new Promise((r) => setTimeout(r, 50));
      s.host.user({ type: "form-button", id, name: "ok" });
      expect(await ran).toBe(`windows: main\nno window 'nosuch' in the templates\nready set by ${who}\nchanged host typed\nclicked ok host=typed\n`);
    }
  }, 90_000);

  it("the Toolbox: C and QuickJS load a Res file, show its menu with a ProgInfo, name what is chosen (a held entry by its path) and pressed, star a modified window's title, ask a DCS with the program's message and reason, and refuse a value outside its validation", async () => {
    await s.kernel.load("wimp");
    const put = async (path: string, text: string) => {
      const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
      if (!f.ok) throw new Error(f.error);
      await f.value.writeAsync(new TextEncoder().encode(text));
      await f.value.dropAsync();
    };
    await put("tmp/Res", JSON.stringify({ format: "ossys-res", version: 1, objects: {
      main: { class: "Window", auto: true, title: "Main", layout: "absolute", width: 200, height: 60, flags: { closable: false }, menu: "menu", gadgets: [
        { type: "field", name: "host", text: "Host", value: "bad!", validation: { allow: "a-z", length: 8, required: true }, x: 4, y: 4, width: 190, height: 24 },
        { type: "button", name: "ok", text: "OK", value: "default", validate: true, event: "ok-pressed", x: 120, y: 32, width: 70, height: 24 }] },
      menu: { class: "Menu", title: "Test", entries: [{ name: "info", text: "Info", submenu: "info" }, { name: "go", text: "Go" },
        { name: "more", text: "More", entries: [{ name: "deep", text: "Deep" }] }] },
      info: { class: "ProgInfo", name: "Test", version: "1.2.3" }, dcs: { class: "DCS" } } }));
    await put("tmp/tb.js", strip(`#!/bin/qjs
import * as toolbox from "ossys/toolbox";
const tb = toolbox.load(scriptArgs[1]);
console.log(\`loaded \${tb.app} \${tb.objects.info!.class}\`);
tb.entry("menu", "go", { ticked: true });
tb.showMenu("menu");
tb.setModified(tb.window("main")!);
tb.ask("dcs", { window: tb.window("main")!.id, message: "Lose it?", why: "new" });
for (;;) {
  const e = tb.poll();
  if (!e.name) continue;
  console.log(\`\${e.name} \${e.component} \${e.value}\`);
  if (e.name === "ok-pressed") { console.log("host=" + e.window!.get("host")); break; }
}
`));
    const settle = () => new Promise((r) => setTimeout(r, 50));
    for (const command of ["/bin/toolboxtest /tmp/Res", "/tmp/tb.js /tmp/Res"]) {
      const from = s.host.displayed.length;
      const ran = s.run(command, 30_000);
      ran.catch(() => {});
      const since = () => s.host.displayed.slice(from);
      // The menu, with the ProgInfo's box leading from Info and Go ticked by the program.
      await expect.poll(() => since().some((c) => c.type === "menu-show"), { timeout: 20_000 }).toBe(true);
      const menu = since().find((c) => c.type === "menu-show");
      expect(menu?.type === "menu-show" && menu.entries.map((e) => [e.text, e.info, e.ticked, e.parent])).toEqual([["Info", ["About this program\t!test", "Name: Test", "Version: 1.2.3"], false, -1],
        ["Go", [], true, -1], ["More", [], false, -1], ["Deep", [], false, 2]]);
      // The "auto" window, the desktop told what may be typed into its field.
      const open = since().find((c) => c.type === "window-open" && c.kind === "form" && c.title === "Main");
      const id = open?.type === "window-open" ? open.id : -1;
      expect(open?.type === "window-open" && open.kind === "form" && open.controls[0]!.place).toMatchObject({ allow: "a-z", most: 8 });
      // Marked modified, its title has a star in front.
      await expect.poll(() => since().some((c) => c.type === "window-title" && c.id === id && c.title === "* Main"), { timeout: 10_000 }).toBe(true);
      // The DCS the program asked, titled as every such box is, with its message; the answer carries its reason.
      await expect.poll(() => since().some((c) => c.type === "window-open" && c.kind === "box" && c.message === "Lose it?"), { timeout: 10_000 }).toBe(true);
      const asked = since().find((c) => c.type === "window-open" && c.kind === "box" && c.message === "Lose it?");
      expect(asked?.type === "window-open" && asked.title).toBe("Message from Test");
      s.host.user({ type: "box-choice", id: asked?.type === "window-open" ? asked.id : -1, index: 2, text: "" });
      await settle();
      // (An entry held by another is named by its path.)
      s.host.user({ type: "menu-choice", index: 3 });
      await settle();
      // OK checks first: "bad!" is refused with a message, and nothing is reported.
      s.host.user({ type: "form-button", id, name: "ok" });
      await expect.poll(() => since().some((c) => c.type === "window-open" && c.kind === "box" && c.message === "Host must be made of the characters a-z."), { timeout: 10_000 }).toBe(true);
      s.host.user({ type: "form-changed", id, name: "host", value: "good" });
      await settle();
      s.host.user({ type: "form-button", id, name: "ok" });
      expect(await ran).toBe("loaded Test ProgInfo\ndcs.save  new\nmenu.more/deep.chosen more/deep \nmain.host.changed host good\nok-pressed ok \nhost=good\n");
    }
  }, 90_000);
});

describe("signal handlers run by the program, set-ID bits and robust mutexes", () => {
  const install = async (name: string) => {
    const f = await s.root.openAtAsync(`bin/${name}`, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(readFileSync(new URL(`../../../.cache/programs/posix/${name}.wasm`, import.meta.url)));
    await f.value.dropAsync();
  };
  const failed = (out: string) => out.split("\n").filter((l) => !l.startsWith("ok "));

  it("a handler forks: the child returns from it into the call it interrupted (raise, pause, SA_RESTART, siginfo, sigaltstack, sa_mask, sigsuspend)", async () => {
    await install("sigforktest");
    expect(failed(await s.run("/bin/sigforktest", 60_000))).toEqual(["sigforktest: all passed", ""]);
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);

  it("a robust mutex whose owner thread ended holding it says EOWNERDEAD, however the thread ended", async () => {
    await install("robusttest");
    expect(failed(await s.run("/bin/robusttest", 60_000))).toEqual(["robusttest: all passed", ""]);
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);

  it("exec takes up no set-ID bit, and every mount says nosuid", async () => {
    // (A program could only be given ids it already has: the user owns every file it may write.)
    expect(await bash("mkdir -p /tmp/s && cp /bin/id /tmp/s/id && chmod 6755 /tmp/s/id && stat -c %A /tmp/s/id && [ \"$(/tmp/s/id -u -r) $(/tmp/s/id -u) $(/tmp/s/id -g)\" = \"$(id -u) $(id -u) $(id -g)\" ] && echo same ids; grep -vc nosuid /etc/mtab; true")).toBe("-rwsr-sr-x\nsame ids\n0\n");
  }, 30_000);
});
