// OpenSSH's client tools (toolchains/ports/openssh) on the whole stack in Node, where no network is
// needed: keys of every kind made, read, fingerprinted and given a passphrase; known_hosts hashed,
// searched and edited; ssh-agent started by eval $(ssh-agent) with keys added through ssh-askpass; a
// key whose mode is too open refused; and ssh, scp and sftp failing at once without the relay helper,
// saying it is needed. Logins against a real server are in dropbear-e2e.test.ts.
import { existsSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { nodeNet } from "./net-helpers.ts";
import { bootStack, type Stack } from "./stack.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
if (!existsSync(new URL("bin/sftp", out))) throw new Error("The ports are not built. Run: pnpm ports");

let s: Stack;

beforeAll(async () => {
  const files: Record<string, URL> = {};
  for (const name of ["bash", "sh", "grep", "sed"]) files[`bin/${name}`] = new URL(`bin/${name}`, out);
  for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", out);
  for (const name of ["ssh", "scp", "sftp", "ssh-add", "ssh-agent", "ssh-keygen", "ssh-keyscan", "ssh-copy-id"]) files[`bin/${name}`] = new URL(`bin/${name}`, out);
  files["etc/passwd"] = new URL("../../image/root/etc/passwd", import.meta.url);
  files["etc/group"] = new URL("../../image/root/etc/group", import.meta.url);
  // The browser alone: a connection to port 22 is refused at once, for want of the helper.
  s = await bootStack(files, { net: nodeNet(), options: [["network.mode", "Browser only"]] });
}, 60_000);

/** Runs a script with bash from the Supervisor and returns what it printed. */
async function bash(script: string): Promise<string> {
  const f = await s.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`${script}\n`));
  await f.value.dropAsync();
  // (OpenSSH's messages end in \r\n.)
  return (await s.run("/bin/bash /tmp/script.sh", 120_000)).replaceAll("\r", "");
}

describe("OpenSSH's client tools", () => {
  it("says its version, on OpenSSL", async () => {
    expect(await bash("ssh -V 2>&1; echo status=$?")).toMatch(/^OpenSSH_10\.6p2, OpenSSL 3\.5\.9 .*\nstatus=0\n$/);
  }, 60_000);

  it("makes keys of every kind, and reads and fingerprints them", async () => {
    const shown = await bash(`cd /tmp; for t in ed25519 ecdsa rsa; do ssh-keygen -q -t $t -N '' -C me@ossys -f k_$t || echo failed $t
      [ "$(ssh-keygen -y -f k_$t | cut -d' ' -f1,2)" = "$(cut -d' ' -f1,2 k_$t.pub)" ] && echo same $t
      ssh-keygen -l -f k_$t.pub | sed 's/SHA256:[^ ]*/SHA256:x/'; stat -c %a k_$t; done`);
    expect(shown).toBe([
      "same ed25519", "256 SHA256:x me@ossys (ED25519)", "600",
      "same ecdsa", "256 SHA256:x me@ossys (ECDSA)", "600",
      "same rsa", "3072 SHA256:x me@ossys (RSA)", "600",
    ].join("\n") + "\n");
  }, 180_000);

  it("gives a key a passphrase, and refuses one whose mode is too open", async () => {
    const shown = await bash(`cd /tmp; ssh-keygen -q -p -P '' -N 'a secret' -f k_ed25519 >/dev/null && echo changed
      ssh-keygen -y -P wrong -f k_ed25519 >/dev/null 2>&1 || echo refused
      [ "$(ssh-keygen -y -P 'a secret' -f k_ed25519 | cut -d' ' -f1,2)" = "$(cut -d' ' -f1,2 k_ed25519.pub)" ] && echo opened
      chmod 644 k_ecdsa; ssh-keygen -y -f k_ecdsa 2>&1 | grep -o 'UNPROTECTED PRIVATE KEY FILE'; chmod 600 k_ecdsa`);
    expect(shown).toBe("changed\nrefused\nopened\nUNPROTECTED PRIVATE KEY FILE\n");
  }, 120_000);

  it("hashes, finds and removes hosts in known_hosts", async () => {
    const shown = await bash(`cd /tmp; key=$(cut -d' ' -f1,2 k_ecdsa.pub)
      printf '%s\\n' "example.org $key" "[git.example.org]:2222 $key" > kh
      ssh-keygen -H -f kh >/dev/null 2>&1; grep -c '^|1|' kh; ls kh.old
      ssh-keygen -F '[git.example.org]:2222' -f kh | grep -c '^|1|'
      ssh-keygen -R example.org -f kh >/dev/null 2>&1; wc -l < kh; ssh-keygen -F example.org -f kh || echo gone`);
    expect(shown).toBe("2\nkh.old\n1\n1\ngone\n");
  }, 120_000);

  it("runs ssh-agent from eval, and ssh-add adds keys through ssh-askpass", async () => {
    // ssh-agent goes to the background by fork; ssh-add asks the passphrase of ssh-askpass, started by posix_spawn.
    const shown = await bash(`cd /tmp; printf '#!/bin/sh\\necho "a secret"\\n' > askpass; chmod 700 askpass
      eval "$(ssh-agent -s)" >/dev/null; echo "$SSH_AUTH_SOCK" | grep -c '^/tmp/ssh-[^/]*/agent\\.'
      [ -S "$SSH_AUTH_SOCK" ] && echo socket
      SSH_ASKPASS=/tmp/askpass SSH_ASKPASS_REQUIRE=force ssh-add k_ed25519 2>&1 | sed 's/(.*)/(me@ossys)/'
      ssh-add k_rsa 2>/dev/null; ssh-add -l | sed 's/SHA256:[^ ]*/SHA256:x/'
      ssh-add -D 2>&1; ssh-add -l; eval "$(ssh-agent -k)" >/dev/null; sleep 0.2; [ -e "$SSH_AUTH_SOCK" ] || echo ended`);
    expect(shown).toBe([
      "1", "socket", "Identity added: k_ed25519 (me@ossys)",
      "256 SHA256:x me@ossys (ED25519)", "3072 SHA256:x me@ossys (RSA)",
      "All identities removed.", "The agent has no identities.", "ended",
    ].join("\n") + "\n");
  }, 180_000);

  it("ssh, scp and sftp say at once that the helper is needed", async () => {
    const shown = await bash(`cd /tmp; ssh -o BatchMode=yes 192.0.2.1 true; echo status=$?
      echo x > f; scp -o BatchMode=yes f 192.0.2.1:f 2>&1 | grep -c ossys-netd
      sftp -o BatchMode=yes 192.0.2.1 2>&1 | grep -c ossys-netd`);
    expect(shown).toBe([
      "ssh: connect to host 192.0.2.1 port 22: Network unreachable",
      "OSSys: this connection needs the ossys-netd helper running on your computer (see Configure > Network, or run netstatus).",
      "status=255", "1", "1",
    ].join("\n") + "\n");
  }, 120_000);
});
