// End to end: our ssh clients against real SSH servers on loopback, through the real network relay
// (tools/ossys-netd, tools/ossys-netd/PROTOCOL.md): Dropbear's dbclient (toolchains/ports/dropbear)
// against a Dropbear server, then OpenSSH's ssh, scp, sftp and ssh-agent (toolchains/ports/openssh)
// against an OpenSSH server (below). Each is skipped if the helper or its port is not there.
//
// bootWithNetwork() starts the helper on a free port with a known token and boots the stack
// with the Net module pointed at it ("Relay only") and /etc/resolv.conf from the image. The
// server side: a host-native Dropbear server is built from the same tarball (once, into
// .cache/ports/native-dropbear) and run on a high port with a temporary host key and one
// authorized ed25519 key made by our own dropbearkey. That server is built with X11 forwarding,
// its xauth writing to XAUTH below, for the ssh -X case (a stand-in X server, programs/posix/xfake.c,
// inside OSSys; a Python client on the server side). It is skipped if this machine has no xauth.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { ETC, helper, nativeDropbear, nodeNet, startHelper, XAUTH } from "./net-helpers.ts";
import { bootStack, type Stack } from "./stack.ts";

const ports = new URL("../../../.cache/ports/out/", import.meta.url);
const ready = existsSync(helper) && existsSync(new URL("bin/dropbearmulti", ports));
const opensshReady = existsSync(helper) && existsSync(new URL("bin/sftp", ports)) && existsSync(new URL("../openssh-10.6p2.tar.gz", ports)) && existsSync(new URL("../openssl-3.5.9.tar.gz", ports));
const reason = "through the real ossys-netd helper";

const cache = new URL("../../../.cache/ports/", import.meta.url).pathname;
const PORT = 2299;
const programs = new URL("../../../.cache/programs/posix/", import.meta.url);
const x11Ready = existsSync("/usr/bin/xauth") && existsSync(new URL("xfake.wasm", programs));
// (OpenSSH's -X runs xauth inside OSSys: the X clients' program, as the image has it.)
const xclients = new URL("../x11/root/usr/bin/xclients", ports);

/**
 * The remote X client of the X forwarding tests: finds the cookie the server's xauth was given for its
 * DISPLAY and sends a connection setup (little-endian, then "REST") to the forwarded display, once per
 * argument: "good" with that cookie, "bad" with zeros. It prints what came back, or "closed".
 */
const X_CLIENT = [
  "import os, socket, struct, subprocess, sys",
  "n = int(os.environ['DISPLAY'].rsplit(':', 1)[1].split('.')[0])",
  `auth = subprocess.run(['xauth', '-f', '${XAUTH}', 'list'], capture_output=True, text=True).stdout.split()`,
  "cookie = bytes.fromhex(auth[auth.index(next(a for a in auth if a.endswith(':%d' % n))) + 2])",
  "for mode in sys.argv[1:]:",
  "    c = cookie if mode == 'good' else bytes(16)",
  "    s = socket.create_connection(('127.0.0.1', 6000 + n))",
  "    s.sendall(b'l\\0' + struct.pack('<HHHHH', 11, 0, 18, 16, 0) + b'MIT-MAGIC-COOKIE-1\\0\\0' + c + b'REST')",
  "    got = b''",
  "    while (d := s.recv(100)): got += d",
  "    print(mode, got.hex() or 'closed')",
].join("\n") + "\n";
/** ~/.Xauthority's entry (FamilyLocal, host "ossys") for a display. */
const xauthEntry = (num: string, cookie: string) => [[1, 0], "ossys", num, "MIT-MAGIC-COOKIE-1", cookie].flatMap((f) => typeof f === "string" ? [f.length >> 8, f.length & 255, ...new TextEncoder().encode(f)] : f);
const hex = (t: string) => Buffer.from(t).toString("hex");


let netd: { port: number; child: ChildProcess } | null = null;

/** Starts ossys-netd on a free port, and boots the stack with bash, coreutils, the dropbear and OpenSSH tools, its Net module using the helper. */
async function bootWithNetwork(): Promise<Stack> {
  const token = "dropbear-e2e-test-token";
  netd?.child.kill();
  netd = await startHelper(token);
  if (!netd) throw new Error("tools/ossys-netd is not there");
  const files: Record<string, URL> = { ...ETC };
  for (const name of ["bash", "sh", "grep", "sed"]) files[`bin/${name}`] = new URL(`bin/${name}`, ports);
  for (const name of readFileSync(new URL("coreutils.names", ports), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", ports);
  for (const name of ["dbclient", "dropbearkey", "dropbearconvert"]) files[`bin/${name}`] = new URL("bin/dropbearmulti", ports);
  for (const name of ["ssh", "scp", "sftp", "ssh-add", "ssh-agent", "ssh-keygen", "ssh-keyscan", "ssh-copy-id"]) if (existsSync(new URL(`bin/${name}`, ports))) files[`bin/${name}`] = new URL(`bin/${name}`, ports);
  if (x11Ready) files["bin/xfake"] = new URL("xfake.wasm", programs);
  const sshfs = new URL("../system/sshfs.wasm", programs);
  if (existsSync(sshfs)) files["bin/sshfs"] = sshfs;
  if (existsSync(xclients)) files["usr/bin/xauth"] = xclients;
  files["etc/passwd"] = new URL("../../image/root/etc/passwd", import.meta.url);
  files["etc/group"] = new URL("../../image/root/etc/group", import.meta.url);
  return bootStack(files, {
    net: nodeNet(),
    options: [["network.mode", "Relay only"], ["network.relay", `ws://127.0.0.1:${netd.port}/ossys-net/1`], ["network.token", token]],
  });
}

describe.skipIf(!ready)(`Dropbear's dbclient against a loopback server (${reason})`, () => {
  let s: Stack;
  let dir = "";
  let server: ChildProcess | undefined;
  const user = userInfo().username;

  beforeAll(async () => {
    const native = nativeDropbear();
    // (Not under /tmp: the server refuses authorized_keys below a directory others may write to.)
    dir = mkdtempSync(join(homedir(), ".ossys-ssh-"));
    // The client's key is made by our own dropbearkey inside OSSys; its public line goes to the server.
    s = await bootWithNetwork();
    // (A script, not bash -c: the Supervisor's command line keeps double quotes only.)
    const pub = await bash("mkdir -p /home/.ssh; dropbearkey -t ed25519 -f /home/.ssh/id_dropbear 2>/dev/null | grep ^ssh-ed25519");
    mkdirSync(join(dir, "auth"), { mode: 0o700 });
    writeFileSync(join(dir, "auth/authorized_keys"), pub.trim() + "\n", { mode: 0o600 });
    execFileSync(native.key, ["-t", "ed25519", "-f", join(dir, "host")], { stdio: "ignore" });
    server = spawn(native.server, ["-F", "-E", "-s", "-m", "-r", join(dir, "host"), "-D", join(dir, "auth"), "-p", `127.0.0.1:${PORT}`, "-P", join(dir, "pid")], { stdio: process.env.SSH_E2E_DEBUG ? "inherit" : "ignore" });
    await new Promise((r) => setTimeout(r, 500));
  }, 300_000);

  afterAll(() => { server?.kill(); netd?.child.kill(); if (dir) rmSync(dir, { recursive: true, force: true }); rmSync(XAUTH, { force: true }); });

  async function bash(script: string): Promise<string> {
    const f = await s.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`${script}\n`));
    await f.value.dropAsync();
    return s.run("/bin/bash /tmp/script.sh", 120_000);
  }

  it("logs in with a key and runs a command", async () => {
    // (Standard error has the note that the server's key was accepted, the first time.)
    expect(await bash(`dbclient -y -p ${PORT} ${user}@127.0.0.1 echo hello 2>/tmp/ssh-errors; echo status=$?`)).toBe("hello\nstatus=0\n");
    expect(readFileSync("/etc/hostname", "utf8").length).toBeGreaterThan(0); // the server really ran on this machine
  }, 120_000);

  it.skipIf(!x11Ready)("forwards X11 with -X, swapping the fake cookie for the real one", async () => {
    writeFileSync(join(dir, "xclient.py"), X_CLIENT);
    // ~/.Xauthority in OSSys: an entry for another display, then the real cookie for :7 (FamilyLocal, host "ossys").
    const xa = await s.root.openAtAsync("home/.Xauthority", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o600);
    if (!xa.ok) throw new Error(xa.error);
    await xa.value.writeAsync(new Uint8Array([...xauthEntry("8", "wrong-display-88"), ...xauthEntry("7", "the-real-cookie!")]));
    await xa.value.dropAsync();
    const ssh = `dbclient -y -X -p ${PORT} ${user}@127.0.0.1 python3 ${dir}/xclient.py`;
    const out = await bash(`export DISPLAY=:7; timeout 60 xfake 7 3 >/tmp/xfake.out & for i in $(seq 50); do [ -e /tmp/.X11-unix/X7 ] && break; sleep 0.1; done
      ${ssh} good bad 2>/tmp/ssh-x-errors; rm /home/.Xauthority; ${ssh} good 2>>/tmp/ssh-x-errors; wait; cat /tmp/xfake.out`);
    const failed = `00050b0000000200${hex("xfake")}000000`; // the stand-in's answer, unchanged
    expect(out).toBe([
      `good ${failed}`, "bad closed", `good ${failed}`,
      // What reached the X server: the real cookie, and the rest unchanged; nothing for the bad one; no authorisation without the file.
      `6c000b000000120010000000${hex("MIT-MAGIC-COOKIE-1")}0000${hex("the-real-cookie!")}${hex("REST")}`,
      "-",
      `6c000b000000000000000000${hex("REST")}`,
    ].join("\n") + "\n");
  }, 180_000);
});

// ---- OpenSSH ----
// The server: a host-native OpenSSH sshd (with sshd-session, sshd-auth and sftp-server) built from the same
// tarball as the client, against a host-native OpenSSL built from the openssl port's tarball (once, into
// .cache/ports/native-openssh), run as this user on a high port. The client side in OSSys: a key with a
// passphrase made by ssh-keygen, held by ssh-agent (which is told it through ssh-askpass), and a
// ~/.ssh/config with Host blocks, Include, Match exec and ProxyJump.
const OPENSSH_PORT = 2296;

/** Builds (once) the host-native OpenSSH server and returns its directory. */
function nativeOpenssh(): string {
  const dir = join(cache, "native-openssh");
  const src = join(dir, "src");
  if (!existsSync(join(src, "sshd-session"))) {
    mkdirSync(dir, { recursive: true });
    const ssl = join(dir, "ssl");
    if (!existsSync(join(ssl, "lib/libcrypto.a"))) {
      const osrc = join(dir, "osrc");
      rmSync(osrc, { recursive: true, force: true });
      mkdirSync(osrc);
      execFileSync("tar", ["-xzf", join(cache, "openssl-3.5.9.tar.gz"), "-C", osrc, "--strip-components=1"]);
      execFileSync("./Configure", ["no-shared", "no-tests", "no-docs", "no-module", "no-legacy", `--prefix=${ssl}`, "--libdir=lib"], { cwd: osrc, stdio: "ignore" });
      execFileSync("make", ["-j8", "build_libs"], { cwd: osrc, stdio: "ignore" });
      execFileSync("make", ["install_dev"], { cwd: osrc, stdio: "ignore" });
    }
    rmSync(src, { recursive: true, force: true });
    mkdirSync(src);
    execFileSync("tar", ["-xzf", join(cache, "openssh-10.6p2.tar.gz"), "-C", src, "--strip-components=1"]);
    execFileSync("./configure", [`--with-ssl-dir=${ssl}`, "--without-zlib", "--without-pam", "--without-shadow", "--with-privsep-user=nobody", `--with-privsep-path=${join(dir, "empty")}`], { cwd: src, stdio: "ignore" });
    execFileSync("make", ["-j8", "sshd", "sshd-session", "sshd-auth", "sftp-server"], { cwd: src, stdio: "ignore" });
  }
  return src;
}

describe.skipIf(!opensshReady)(`OpenSSH's ssh, scp, sftp and ssh-agent against a loopback server (${reason})`, () => {
  let s: Stack;
  let dir = "";
  let server: ChildProcess | undefined;
  const user = userInfo().username;

  async function bash(script: string): Promise<string> {
    const f = await s.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    // (Every script has the agent: ssh-agent's own lines, written by the first.)
    await f.value.writeAsync(new TextEncoder().encode(`[ -f /tmp/agent.env ] && . /tmp/agent.env >/dev/null\n${script}\n`));
    await f.value.dropAsync();
    // (OpenSSH's messages, and a pseudo-terminal's lines, end in \r\n.)
    return (await s.run("/bin/bash /tmp/script.sh", 120_000)).replaceAll("\r", "");
  }

  beforeAll(async () => {
    const sshd = nativeOpenssh();
    dir = mkdtempSync(join(homedir(), ".ossys-openssh-"));
    s = await bootWithNetwork();
    // The key, with a passphrase; the agent, told the passphrase by ssh-askpass (no terminal here).
    const pub = await bash(`mkdir -p -m 700 /home/.ssh/config.d
      ssh-keygen -q -t ed25519 -N 'a secret' -C ossys-test -f /home/.ssh/id_ed25519
      printf '#!/bin/sh\\necho "a secret"\\n' > /tmp/askpass; chmod 700 /tmp/askpass
      ssh-agent -s > /tmp/agent.env; . /tmp/agent.env >/dev/null
      SSH_ASKPASS=/tmp/askpass SSH_ASKPASS_REQUIRE=force ssh-add /home/.ssh/id_ed25519 2>/dev/null
      cat /home/.ssh/id_ed25519.pub`);
    mkdirSync(join(dir, "auth"), { mode: 0o700 });
    writeFileSync(join(dir, "auth/authorized_keys"), pub.trim() + "\n", { mode: 0o600 });
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "host")]);
    writeFileSync(join(dir, "sshd_config"), [
      `Port ${OPENSSH_PORT}`, "ListenAddress 127.0.0.1", `HostKey ${dir}/host`, `AuthorizedKeysFile ${dir}/auth/authorized_keys`,
      "PidFile none", "StrictModes no", `SshdSessionPath ${sshd}/sshd-session`, `SshdAuthPath ${sshd}/sshd-auth`,
      `Subsystem sftp ${sshd}/sftp-server`, "X11Forwarding yes", `XAuthLocation ${dir}/xauth`,
    ].join("\n") + "\n");
    // (The server's xauth writes where the remote X client looks, not to this user's ~/.Xauthority.)
    writeFileSync(join(dir, "xauth"), `#!/bin/sh\nexec /usr/bin/xauth -f ${XAUTH} "$@"\n`, { mode: 0o755 });
    server = spawn(join(sshd, "sshd"), ["-D", "-e", "-f", join(dir, "sshd_config")], { stdio: process.env.SSH_E2E_DEBUG ? "inherit" : "ignore" });
    // ~/.ssh/config: what every connection here goes by.
    const config = [
      "Include ~/.ssh/config.d/*",
      "StrictHostKeyChecking accept-new", "HashKnownHosts yes", "BatchMode yes",
      "Host box", "  HostName 127.0.0.1", `  Port ${OPENSSH_PORT}`, `  User ${user}`, "  IdentityFile ~/.ssh/id_ed25519",
      "Host jumped", "  HostName 127.0.0.1", `  Port ${OPENSSH_PORT}`, `  User ${user}`, "  ProxyJump box",
    ].join("\n") + "\n";
    const matching = ["Match originalhost viaexec exec \"test -d ~/.ssh/config.d\"", "  HostName 127.0.0.1", `  Port ${OPENSSH_PORT}`, `  User ${user}`].join("\n") + "\n";
    await bash(`cat > /home/.ssh/config <<'END'\n${config}END\ncat > /home/.ssh/config.d/match <<'END'\n${matching}END`);
    await new Promise((r) => setTimeout(r, 300));
  }, 600_000);

  afterAll(async () => {
    if (s) await bash("ssh-agent -k >/dev/null 2>&1; true").catch(() => {});
    server?.kill(); netd?.child.kill(); if (dir) rmSync(dir, { recursive: true, force: true }); rmSync(XAUTH, { force: true });
  });

  it("logs in by a Host block with the agent's key, remembering the server hashed", async () => {
    expect(await bash("ssh box echo hello 2>/tmp/ssh-errors; echo status=$?; grep -c '^|1|' /home/.ssh/known_hosts")).toBe("hello\nstatus=0\n1\n");
  }, 120_000);

  it("-L from a TCP port listens on loopback, and a second ssh logs in through it; -L from a Unix socket listens", async () => {
    const out = await bash(`ssh -N -o ExitOnForwardFailure=yes -L 8022:127.0.0.1:${OPENSSH_PORT} box 2>/tmp/fwd.err & fwd=$!
      for i in $(seq 1 50); do ssh -o Port=8022 box echo through 2>/dev/null && break; sleep 0.2; done
      kill $fwd; wait $fwd 2>/dev/null
      ssh -f -N -o ExitOnForwardFailure=yes -L /tmp/fwd.sock:127.0.0.1:${OPENSSH_PORT} box; echo status=$?; [ -S /tmp/fwd.sock ] && echo socket`);
    expect(out).toBe("through\nstatus=0\nsocket\n");
  }, 120_000);

  it("ssh-copy-id finds the key already on the server", async () => {
    expect(await bash("ssh-copy-id -i /home/.ssh/id_ed25519.pub box 2>&1 | grep -c 'skipped because they already exist'")).toBe("1\n");
  }, 120_000);

  it("gives a session a pseudo-terminal, and passes its status back", async () => {
    expect(await bash("ssh -tt box 'tty | grep -c /dev/pts/; exit 3' 2>/dev/null; echo status=$?")).toBe("1\nstatus=3\n");
  }, 120_000);

  it("runs a session on the terminal: the size is the console's, Ctrl-C reaches the remote program", async () => {
    // The Supervisor runs the script on the console, a terminal: ssh -t gives the remote side a
    // pseudo-terminal of its size, and puts the console in raw mode, so ^C goes to the server.
    const f = await s.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`. /tmp/agent.env >/dev/null; stty size; ssh -t box 'stty size; trap "echo interrupted; exit 7" INT; echo ready; sleep 30' 2>/dev/null; echo status=$?\n`));
    await f.value.dropAsync();
    const before = s.host.output().length;
    s.host.type("/bin/bash /tmp/script.sh\r");
    const shown = () => s.host.output().slice(before).replaceAll("\r", "");
    for (let i = 0; i < 600 && !shown().includes("ready\n"); i++) await new Promise((r) => setTimeout(r, 50));
    s.host.type("\x03");
    for (let i = 0; i < 600 && !/status=\d+\n\*$/.test(shown()); i++) await new Promise((r) => setTimeout(r, 50));
    const lines = shown().split("\n");
    const size = lines[1];
    expect(size).toMatch(/^\d+ \d+$/);
    expect(lines.slice(2).join("\n")).toBe(`${size}\nready\n^Cinterrupted\nstatus=7\n*`);
  }, 120_000);

  it("runs sftp interactively on the terminal", async () => {
    const f = await s.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`. /tmp/agent.env >/dev/null; cd /tmp; echo hi > hi.txt; sftp -q box; echo status=$?\n`));
    await f.value.dropAsync();
    const before = s.host.output().length;
    const shown = () => s.host.output().slice(before).replaceAll("\r", "");
    const until = async (what: RegExp) => { for (let i = 0; i < 600 && !what.test(shown()); i++) await new Promise((r) => setTimeout(r, 50)); };
    s.host.type("/bin/bash /tmp/script.sh\r");
    await until(/sftp> $/);
    s.host.type(`cd ${dir}\r`);
    await until(/sftp> [^]*sftp> $/);
    s.host.type("put hi.txt\r");
    await until(/(sftp> [^]*){3}$/);
    s.host.type("bye\r");
    await until(/status=\d+\n\*$/);
    expect(shown()).toMatch(/sftp> bye\nstatus=0\n\*$/);
    expect(readFileSync(join(dir, "hi.txt"), "utf8")).toBe("hi\n");
  }, 120_000);

  it("copies a file each way with scp, and a directory with -r", async () => {
    const out = await bash(`cd /tmp; echo up > up.txt; mkdir -p tree/sub; echo deep > tree/sub/f
      scp -q up.txt box:${dir}/up.txt && scp -q box:${dir}/up.txt down.txt && cat down.txt
      scp -q -r tree box:${dir}/ && rm -r tree && scp -q -r box:${dir}/tree . && cat tree/sub/f`);
    expect(out).toBe("up\ndeep\n");
    expect(readFileSync(join(dir, "tree/sub/f"), "utf8")).toBe("deep\n");
  }, 180_000);

  it("runs sftp from a batch file", async () => {
    const out = await bash(`cd /tmp; echo put > put.txt
      printf '%s\\n' 'mkdir ${dir}/sf' 'put put.txt ${dir}/sf/p.txt' 'ls -1 ${dir}/sf' 'get ${dir}/sf/p.txt got.txt' > batch
      sftp -q -b batch box | grep -v '^sftp>'; cat got.txt`);
    expect(out).toBe(`${dir}/sf/p.txt\nput\n`);
  }, 180_000);

  it("follows Include and Match exec, and ProxyJump through ssh -W", async () => {
    expect(await bash("ssh viaexec echo matched; ssh jumped echo jumped")).toBe("matched\njumped\n");
  }, 180_000);

  it("forwards the agent, and reads the passphrase itself through ssh-askpass", async () => {
    // (On the server, its own ssh-add lists what the forwarded agent holds.)
    expect(await bash("ssh -A box ssh-add -l | grep -c ossys-test")).toBe("1\n");
    expect(await bash("SSH_AUTH_SOCK= SSH_ASKPASS=/tmp/askpass SSH_ASKPASS_REQUIRE=force ssh -o BatchMode=no box echo direct 2>/dev/null")).toBe("direct\n");
  }, 180_000);

  it.skipIf(!existsSync(new URL("../system/sshfs.wasm", programs)))("sshfs mounts a directory of the server through its sftp-server, read and written, and unmounts", async () => {
    expect((await s.kernel.load("servedfs")).ok).toBe(true);
    mkdirSync(join(dir, "fs/sub"), { recursive: true });
    writeFileSync(join(dir, "fs/a.txt"), "remote\n");
    writeFileSync(join(dir, "fs/old.txt"), "old\n");
    writeFileSync(join(dir, "fs/big"), Buffer.alloc(3 << 20, 7));
    const out = await bash(`sshfs box:${dir}/fs /tmp/sf; echo $?; ls /tmp/sf | tr '\\n' ' '; echo; cat /tmp/sf/a.txt; wc -c < /tmp/sf/big
      echo new > /tmp/sf/sub/new.txt && mv /tmp/sf/sub/new.txt /tmp/sf/old.txt && rm /tmp/sf/a.txt && mkdir /tmp/sf/made && cp /tmp/sf/big /tmp/sf/made/big2
      sshfs -u /tmp/sf; echo $?; ls /tmp/sf 2>/dev/null | wc -l`);
    expect(out).toBe("0\na.txt big old.txt sub \nremote\n3145728\n0\n0\n");
    expect(readFileSync(join(dir, "fs/old.txt"), "utf8")).toBe("new\n");
    expect(existsSync(join(dir, "fs/a.txt"))).toBe(false);
    expect(readFileSync(join(dir, "fs/made/big2")).equals(Buffer.alloc(3 << 20, 7))).toBe(true);
  }, 180_000);

  it("shares one connection through a ControlMaster that persists, and goes to the background with -f", async () => {
    const cm = "-o ControlPath=/tmp/cm-%C";
    const out = await bash(`ssh ${cm} -o ControlMaster=auto -o ControlPersist=60 box echo first
      ssh ${cm} -O check box 2>&1 | sed 's/(pid=[0-9]*)/(pid=n)/'; ssh ${cm} box echo second; ssh ${cm} -O exit box 2>&1
      ssh -f box "echo background > ${dir}/bg.txt"; echo status=$?`);
    expect(out).toBe("first\nMaster running (pid=n)\nsecond\nExit request sent.\nstatus=0\n");
    for (let i = 0; i < 100 && !existsSync(join(dir, "bg.txt")); i++) await new Promise((r) => setTimeout(r, 100));
    expect(readFileSync(join(dir, "bg.txt"), "utf8")).toBe("background\n");
  }, 180_000);

  it.skipIf(!x11Ready || !existsSync(xclients))("forwards X11 with -Y, the real cookie from xauth in place of the one the server was sent", async () => {
    writeFileSync(join(dir, "xclient.py"), X_CLIENT);
    const xa = await s.root.openAtAsync("home/.Xauthority", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o600);
    if (!xa.ok) throw new Error(xa.error);
    await xa.value.writeAsync(new Uint8Array([...xauthEntry("8", "wrong-display-88"), ...xauthEntry("6", "the-real-cookie!")]));
    await xa.value.dropAsync();
    const out = await bash(`export DISPLAY=:6; timeout 60 xfake 6 2 >/tmp/xfake.out & for i in $(seq 50); do [ -e /tmp/.X11-unix/X6 ] && break; sleep 0.1; done
      ssh -Y box python3 ${dir}/xclient.py good bad 2>/tmp/ssh-x-errors; wait; cat /tmp/xfake.out`);
    const failed = `00050b0000000200${hex("xfake")}000000`; // the stand-in's answer, unchanged
    expect(out).toBe([
      `good ${failed}`, "bad closed",
      `6c000b000000120010000000${hex("MIT-MAGIC-COOKIE-1")}0000${hex("the-real-cookie!")}${hex("REST")}`,
      "-",
    ].join("\n") + "\n");
  }, 180_000);
});
