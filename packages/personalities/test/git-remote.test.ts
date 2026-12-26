// git clone, fetch, pull and push over ssh, through the real network relay (tools/ossys-netd),
// to a bare repository on this machine served by a host-native Dropbear server (the
// same one dropbear-e2e.test.ts builds, once, into .cache/ports/native-dropbear), which runs
// this machine's own git-upload-pack and git-receive-pack.
// Skipped if the helper, the git port or a native git is not there.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { ETC, helper, nativeDropbear, nodeNet, startHelper } from "./net-helpers.ts";
import { bootStack, type Stack } from "./stack.ts";
import { gitFiles } from "./git-helpers.ts";

const ports = new URL("../../../.cache/ports/out/", import.meta.url);
const hasNativeGit = (() => { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const ready = existsSync(helper) && existsSync(new URL("bin/git", ports)) && existsSync(new URL("bin/ssh-keygen", ports)) && hasNativeGit;

const PORT = 2298;


/** A bare repository with a few thousand objects and a few MB: 40 commits of 60 files of 3 KB of random text, packed. */
function makeUpstream(bare: string): void {
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  const lines: string[] = [];
  const rnd = (n: number) => Array.from({ length: n }, () => Math.random().toString(36).slice(2)).join("");
  for (let c = 1; c <= 40; c++) {
    lines.push("commit refs/heads/main", `mark :${c}`, `committer T <t@example.com> ${1700000000 + c * 60} +0000`);
    const msg = `commit ${c}`;
    lines.push(`data ${msg.length}`, msg);
    if (c > 1) lines.push(`from :${c - 1}`);
    for (let f = 0; f < 60; f++) {
      const body = rnd(220).slice(0, 3000) + "\n";
      lines.push(`M 100644 inline dir${c % 8}/file${(c * 7 + f) % 90}.txt`, `data ${body.length}`, body.trimEnd(), "");
    }
    lines.push("");
  }
  execFileSync("git", ["-C", bare, "fast-import", "--quiet"], { input: lines.join("\n") + "\n" });
  execFileSync("git", ["-C", bare, "gc", "-q", "--aggressive"]);
}

let netd: { port: number; child: ChildProcess } | null = null;

describe.skipIf(!ready)("git over ssh through the relay", () => {
  let s: Stack;
  let dir = "";
  let bare = "";
  let server: ChildProcess | undefined;
  const user = userInfo().username;
  const url = () => `ssh://${user}@127.0.0.1:${PORT}${bare}`;

  beforeAll(async () => {
    const native = nativeDropbear();
    // (Not under /tmp: the server refuses authorized_keys below a directory others may write to.)
    dir = mkdtempSync(join(homedir(), ".ossys-git-"));
    bare = join(dir, "upstream.git");
    makeUpstream(bare);
    const token = "git-e2e-test-token";
    netd = await startHelper(token);
    if (!netd) throw new Error("tools/ossys-netd is not there");
    const files: Record<string, URL> = { ...gitFiles(), ...ETC };
    s = await bootStack(files, {
      net: nodeNet(),
      options: [["network.mode", "Relay only"], ["network.relay", `ws://127.0.0.1:${netd.port}/ossys-net/1`], ["network.token", token]],
    });
    const pub = await bash("mkdir -p /home/.ssh; ssh-keygen -q -t ed25519 -N '' -f /home/.ssh/id_ed25519; cut -d' ' -f1,2 /home/.ssh/id_ed25519.pub");
    mkdirSync(join(dir, "auth"), { mode: 0o700 });
    writeFileSync(join(dir, "auth/authorized_keys"), pub.trim() + "\n", { mode: 0o600 });
    execFileSync(native.key, ["-t", "ed25519", "-f", join(dir, "host")], { stdio: "ignore" });
    server = spawn(native.server, ["-F", "-E", "-s", "-m", "-r", join(dir, "host"), "-D", join(dir, "auth"), "-p", `127.0.0.1:${PORT}`, "-P", join(dir, "pid")], { stdio: process.env.SSH_E2E_DEBUG ? "inherit" : "ignore" });
    await new Promise((r) => setTimeout(r, 500));
  }, 300_000);

  afterAll(() => { server?.kill(); netd?.child.kill(); if (dir) rmSync(dir, { recursive: true, force: true }); });

  async function bash(script: string, timeout = 280_000): Promise<string> {
    const f = await s.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`cd /home\ngit() { command git -c color.ui=never -c core.pager=cat "$@"; }\n${script}\n`));
    await f.value.dropAsync();
    return s.run("/bin/bash /tmp/script.sh", timeout);
  }
  const native = (...args: string[]) => execFileSync("git", ["-C", bare, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });

  it("clones a repository of a few thousand objects with a plain git clone ssh://", async () => {
    const t = Date.now();
    // Nothing but the URL: /etc/gitconfig says how to run ssh (variant, -y for the first key).
    const out = await bash(`git clone ${url()} work > /tmp/clone.txt 2>&1; tail -n 3 /tmp/clone.txt; grep git-ssh: /tmp/clone.txt; cd work; git log --oneline | wc -l; git ls-files | wc -l; du -sk .git | cut -f1; git fsck 2>&1 | tail -n 2`);
    const ms = Date.now() - t;
    console.log(`clone: ${ms} ms; objects ${native("count-objects", "-v").replace(/\n/g, " ")}; pack ${execFileSync("du", ["-sk", join(bare, "objects/pack")], { encoding: "utf8" }).trim()}`);
    expect(out).toMatch(/\n40\n\d+\n\d+\n$/);
    expect(out).not.toMatch(/fatal|error|Ignoring/);
    // The server's key, new to this Home (in memory), was accepted, and said so with its fingerprint: never silently.
    expect(out).toMatch(new RegExp(`git-ssh: accepted the host key of 127\\.0\\.0\\.1 port ${PORT}, seen for the first time: ED25519 key SHA256:[A-Za-z0-9+/]{43}\\. Compare it with the fingerprint the host publishes\\. Home is not kept`));
  }, 290_000);

  it("fetches and pulls what changed upstream, and pushes a commit back", async () => {
    // Upstream gets a commit (made on this machine, in a scratch clone).
    const scratch = join(dir, "scratch");
    execFileSync("git", ["clone", "-q", bare, scratch]);
    writeFileSync(join(scratch, "from-upstream.txt"), "hello from upstream\n");
    execFileSync("git", ["-C", scratch, "add", "."]);
    execFileSync("git", ["-C", scratch, "-c", "user.name=U", "-c", "user.email=u@e", "commit", "-qm", "upstream commit"]);
    execFileSync("git", ["-C", scratch, "push", "-q", "origin", "main"]);
    const out = await bash("cd work; git fetch 2>&1 | tail -n 2; git log --oneline origin/main | head -n 1 | cut -d' ' -f2-; git pull 2>&1 | tail -n 1; cat from-upstream.txt");
    expect(out).toContain("upstream commit\n");
    expect(out).toMatch(/hello from upstream\n$/);
    const pushed = await bash("cd work; git config user.name Me; git config user.email me@e; echo mine > mine.txt; git add mine.txt; git commit -qm 'from ossys'; git push 2>&1 | tail -n 3");
    expect(pushed).toMatch(/main -> main/);
    expect(native("log", "-1", "--format=%s")).toBe("from ossys\n");
    expect(native("fsck", "--no-progress")).not.toMatch(/error|missing/);
    // A new branch and a tag go over too, and a deletion.
    await bash("cd work; git push origin HEAD:refs/heads/side v1 2>&1 | tail -n 1; git tag v1; git push origin v1 HEAD:refs/heads/side 2>&1 | tail -n 1; git push origin :side 2>&1 | tail -n 1");
    expect(native("tag")).toBe("v1\n");
    expect(native("branch", "--list")).toBe("* main\n");
  }, 290_000);

  it("pushes a large new pack", async () => {
    const t = Date.now();
    const out = await bash(`cd work; seq 1 400000 > big.txt; for i in 1 2 3; do head -c 200000 /dev/urandom | od -An -tx1 > rnd$i.txt; done; git add .; git commit -qm big; git push 2>&1 | tail -n 1`);
    console.log("push of about 5 MB:", Date.now() - t, "ms");
    expect(out).toMatch(/main -> main/);
    expect(native("cat-file", "-s", "HEAD:big.txt").trim()).toBe(String(Array.from({ length: 400000 }, (_, i) => i + 1).join("\n").length + 1));
  }, 290_000);

  it("says what is wrong when the server cannot be reached", async () => {
    const out = await bash("git clone ssh://nobody@127.0.0.1:1/x y 2>&1 | tail -n 4");
    expect(out).toMatch(/fatal: Could not read from remote repository/);
  }, 120_000);
});
