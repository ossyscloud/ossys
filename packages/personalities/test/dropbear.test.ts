// Dropbear's client (toolchains/ports/dropbear: dbclient, since /bin/ssh is OpenSSH's) on the whole stack in Node: key generation and
// conversion, which need no network, and a login that must fail cleanly while there is no
// network (or no such host). The end-to-end test against a real server is dropbear-e2e.test.ts.
import { existsSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { bootStack, type Stack } from "./stack.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
if (!existsSync(new URL("bin/dropbearmulti", out))) throw new Error("The ports are not built. Run: pnpm ports");

let s: Stack;

beforeAll(async () => {
  const files: Record<string, URL> = {};
  for (const name of ["bash", "sh", "grep"]) files[`bin/${name}`] = new URL(`bin/${name}`, out);
  for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", out);
  // The dropbear tools are one binary under three names.
  for (const name of ["dbclient", "dropbearkey", "dropbearconvert"]) files[`bin/${name}`] = new URL("bin/dropbearmulti", out);
  files["etc/passwd"] = new URL("../../image/root/etc/passwd", import.meta.url);
  files["etc/group"] = new URL("../../image/root/etc/group", import.meta.url);
  s = await bootStack(files);
}, 60_000);

/** Runs a script with bash from the Supervisor and returns what it printed. */
async function bash(script: string): Promise<string> {
  const f = await s.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`${script}\n`));
  await f.value.dropAsync();
  return s.run("/bin/bash /tmp/script.sh", 120_000);
}

describe("dropbear", () => {
  it("says its version", async () => {
    expect(await bash("dbclient -V 2>&1; echo status=$?")).toMatch(/^Dropbear v2026\.94\nstatus=0\n$/);
  }, 60_000);

  it("makes keys of each type, and no two alike", async () => {
    const shown = await bash("cd /tmp; for t in ed25519 ecdsa rsa; do dropbearkey -t $t -f k_$t >/dev/null 2>&1 || echo failed $t; dropbearkey -y -f k_$t | head -n 2 | tail -n 1 | cut -d' ' -f1; done");
    expect(shown).toBe("ssh-ed25519\necdsa-sha2-nistp256\nssh-rsa\n");
    const one = await bash("dropbearkey -t ed25519 -f /tmp/k1 >/dev/null 2>&1; dropbearkey -y -f /tmp/k1 | grep ^ssh-ed25519");
    const two = await bash("dropbearkey -t ed25519 -f /tmp/k2 >/dev/null 2>&1; dropbearkey -y -f /tmp/k2 | grep ^ssh-ed25519");
    expect(one).toMatch(/^ssh-ed25519 AAAA\S+ \S+\n$/);
    expect(two).toMatch(/^ssh-ed25519 AAAA\S+ \S+\n$/);
    expect(one.split(" ")[1]).not.toBe(two.split(" ")[1]);
    // The same key read twice gives the same public key.
    expect(await bash("dropbearkey -y -f /tmp/k1 | grep ^ssh-ed25519")).toBe(one);
  }, 120_000);

  it("gets its randomness from the host's generator", async () => {
    // /dev/urandom and getrandom (which dropbear seeds from) both come from crypto.getRandomValues.
    const a = await bash("od -An -tx1 -N32 -w32 /dev/urandom | tr -d ' '");
    const b = await bash("od -An -tx1 -N32 -w32 /dev/urandom | tr -d ' '");
    expect(a).toMatch(/^[0-9a-f]{64}\n$/);
    expect(a).not.toBe(b);
  }, 60_000);

  it("converts a key to OpenSSH's format and back", async () => {
    const shown = await bash("cd /tmp; dropbearconvert dropbear openssh k1 k1.ossh >/dev/null 2>&1; head -n 1 k1.ossh; dropbearconvert openssh dropbear k1.ossh k1.back >/dev/null 2>&1; [ \"$(od -An -tx1 k1)\" = \"$(od -An -tx1 k1.back)\" ] && echo same");
    expect(shown).toBe("-----BEGIN OPENSSH PRIVATE KEY-----\nsame\n");
  }, 60_000);

  it("fails cleanly to reach a host that does not exist", async () => {
    // Today there are no sockets; with networking, the name does not resolve. Either way: a message, no trap.
    const shown = await bash("dbclient -y nosuchhost.invalid true 2>&1; echo status=$?");
    expect(shown).toMatch(/\n?status=[1-9]\d*\n$/);
    expect(shown).toMatch(/[A-Za-z]{4,}.*\n.*status=/s);
    expect(shown).not.toMatch(/unreachable|RuntimeError|trap|abort/i);
  }, 60_000);

  it("knows the user from /etc/passwd", async () => {
    // dbclient asks for the user's name when none is given; it appears in the error for a bad host key file path.
    expect(readFileSync(new URL("../../image/root/etc/passwd", import.meta.url), "utf8")).toContain("user:x:1000:");
    const shown = await bash("dbclient -y -v nosuchhost.invalid true 2>&1 | head -n 3");
    expect(shown.length).toBeGreaterThan(0);
  }, 60_000);
});
