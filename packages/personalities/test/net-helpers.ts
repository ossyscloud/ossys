// What the network tests share: the image's /etc files for names, loopback servers, and the
// real relay helper (tools/ossys-netd) when it is in the tree.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Server } from "node:net";
import type { NetPort, WebSocketLike } from "@ossys/kernel";

const etc = new URL("../../image/root/etc/", import.meta.url);
export const ETC = Object.fromEntries(["resolv.conf", "hosts", "services"].map((n) => [`etc/${n}`, new URL(n, etc)]));

/** Loopback servers: TCP echo, UDP echo, and a port where nothing listens. */
export async function loopbackServers(): Promise<{ tcp: number; udp: number; closed: number; close(): Promise<void> }> {
  const tcp: Server = createServer((c) => { c.on("error", () => {}); c.pipe(c); });
  await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", r));
  const udp: UdpSocket = createSocket("udp4");
  udp.on("message", (m, from) => udp.send(m, from.port, from.address));
  await new Promise<void>((r) => udp.bind(0, "127.0.0.1", r));
  const gone: Server = createServer();
  await new Promise<void>((r) => gone.listen(0, "127.0.0.1", r));
  const closed = (gone.address() as { port: number }).port;
  await new Promise((r) => gone.close(r));
  return {
    tcp: (tcp.address() as { port: number }).port, udp: udp.address().port, closed,
    close: async () => { udp.close(); await new Promise((r) => tcp.close(r)); },
  };
}

/** The real helper, tools/ossys-netd, if it is in the tree and python3 is here to run it. */
export const helper = new URL("../../../tools/ossys-netd/ossys-netd.py", import.meta.url);
export async function startHelper(token: string): Promise<{ port: number; child: ChildProcess } | null> {
  if (!existsSync(helper)) return null;
  const free = createServer();
  await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
  const port = (free.address() as { port: number }).port;
  await new Promise((r) => free.close(r));
  const child = spawn("python3", [helper.pathname, "--port", String(port), "--origin", "http://localhost:5173", "--allow-no-origin"], {
    env: { ...process.env, OSSYS_NETD_TOKEN: token }, stdio: ["ignore", "pipe", "pipe"],
  });
  let said = "";
  child.stdout!.on("data", (d) => { said += String(d); });
  child.stderr!.on("data", (d) => { said += String(d); });
  // Wait until it listens.
  const deadline = Date.now() + 10_000;
  for (;;) {
    const up = await new Promise<boolean>((resolve) => {
      const c = createServer().listen(port, "127.0.0.1");
      c.on("listening", () => { c.close(); resolve(false); });
      c.on("error", () => resolve(true));
    });
    if (up) return { port, child };
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`ossys-netd did not start: ${said}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}


/** The way out Node has: its own WebSocket client and fetch (for the real helper). */
export const nodeNet = (): NetPort => ({ webSocket: (url, protocols) => new WebSocket(url, protocols) as unknown as WebSocketLike, fetch: (url, init) => fetch(url, init) });

/** Where the native Dropbear server's xauth keeps its cookies. */
export const XAUTH = "/tmp/.ossys-x11-test-xauth";

/**
 * Builds (once) and returns the host-native dropbear server, with X11 forwarding, and dropbearkey, in
 * .cache/ports/native-dropbear. Several test files ask at once on a clean cache, so each builds in a
 * directory of its own and the first to finish puts its build in place.
 */
export function nativeDropbear(): { server: string; key: string } {
  const cache = new URL("../../../.cache/ports/", import.meta.url).pathname;
  const dir = join(cache, "native-dropbear");
  const src = join(dir, "src");
  const built = () => existsSync(join(src, "x11")) && existsSync(join(src, "dropbear"));
  if (!built()) {
    const mine = join(dir, `src.${process.pid}`);
    rmSync(mine, { recursive: true, force: true });
    mkdirSync(mine, { recursive: true });
    const tar = join(cache, "dropbear-2026.94.tar.bz2");
    execFileSync("sh", ["-c", `python3 -I -c 'import bz2, sys; sys.stdout.buffer.write(bz2.open(sys.argv[1]).read())' "${tar}" | tar -x -C "${mine}" --strip-components=1`]);
    writeFileSync(join(mine, "localoptions.h"), `#define DROPBEAR_X11FWD 1\n#define XAUTH_COMMAND "/usr/bin/xauth -q -f ${XAUTH}"\n`);
    writeFileSync(join(mine, "x11"), "");
    execFileSync("./configure", ["--enable-bundled-libtom", "--disable-zlib", "--disable-pam"], { cwd: mine, stdio: "ignore" });
    execFileSync("make", ["-j4", "PROGRAMS=dropbear dropbearkey"], { cwd: mine, stdio: "ignore" });
    if (!built()) {
      rmSync(src, { recursive: true, force: true });
      try { renameSync(mine, src); } catch { /* Another file's build got there first. */ }
    }
    rmSync(mine, { recursive: true, force: true });
  }
  return { server: join(src, "dropbear"), key: join(src, "dropbearkey") };
}
