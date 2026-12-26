// Boots the whole system in Node for tests: the kernel on this thread, FileSwitch over MemFS,
// the console and the Supervisor, with each process in a worker thread making blocking calls
// over its shared-memory ring (src/node/host.ts, which the `ossys` command shares).
import { readFileSync } from "node:fs";
import { FsOpenFlags, type Client, type FsDescriptor, type FsFileswitch } from "@ossys/abi";
import type { AudioPort, Kernel, NetPort } from "@ossys/kernel";
import { createTestHost, type TestHost } from "@ossys/kernel/testing";
import { nodeKernel } from "../src/node/host.ts";

export interface Stack {
  host: TestHost;
  kernel: Kernel;
  root: FsDescriptor;
  /** Types a line at the Supervisor and returns what the console showed up to the next prompt. */
  run(line: string, timeoutMs?: number): Promise<string>;
  /** How many process workers (threads' included) are running now. */
  workers(): number;
}

/** What the network is, for the Net module: a way out (`net`), and the stored options (network.mode, .relay, .token). */
export interface StackNetwork { net?: NetPort; options?: [string, string][] }

/** FileSwitch's boot mounts and MemFS's volumes, where a test wants more than one volume. */
export interface StackLayout {
  mounts?: string; volumes?: string; /** The page's audio, as a stand-in: loads the Audio module when given. */ audio?: AudioPort;
  /** Who is using OSSys, as the page's host passes it on; none: `user`, 1000. */
  user?: { name: string; uid: number; gid: number; groups?: { name: string; gid: number }[] };
}

/** `files` maps paths in the tree (e.g. "bin/hello") to the files to install there, executable. */
export async function bootStack(files: Record<string, URL>, network: StackNetwork = {}, layout: StackLayout = {}): Promise<Stack> {
  const host = createTestHost();
  const { kernel, workers } = nodeKernel(host, {
    net: network.net, options: network.options, audio: layout.audio,
    ...(layout.user ? { user: { uid: layout.user.uid, gid: layout.user.gid, groups: (layout.user.groups ?? []).map((g) => g.gid) } } : {}),
  });
  const userArg = layout.user ? `user=${layout.user.name}:${layout.user.uid}:${layout.user.gid}${layout.user.groups?.length ? ` groups=${layout.user.groups.map((g) => `${g.name}.${g.gid}`).join("+")}` : ""}` : "";
  for (const [name, args] of [["fileswitch", `${layout.mounts ?? "/=memfs /dev=devfs"} ${userArg}`], ["memfs", layout.volumes ?? ""], ["console", ""], ["devfs", ""], ["env", userArg], ["sync", ""], ["personalities", ""], ["net", ""]] as const) {
    const r = await kernel.load(name, args);
    if (!r.ok) throw new Error(`could not load ${name}: ${r.error}`);
  }
  // Audio only where the layout gives it a host: it adds a module to every listing.
  if (layout.audio) {
    const loaded = await kernel.load("audio");
    if (!loaded.ok) throw new Error(`could not load audio: ${loaded.error}`);
  }
  // ProcFS only where the layout mounts it: it adds a module to every listing.
  if ((layout.mounts ?? "").includes("=procfs")) {
    const loaded = await kernel.load("procfs", userArg);
    if (!loaded.ok) throw new Error(`could not load procfs: ${loaded.error}`);
  }
  let client!: Client;
  await kernel.install({
    manifest: { title: "Installer", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
    init: (ctx) => { client = ctx.client; return {}; },
  });
  const r = await (await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
  if (!r.ok) throw new Error("no root");
  const root = r.value;
  for (const dir of ["home", "tmp"]) await root.createDirAtAsync(dir, 0o755);
  for (const [path, url] of Object.entries(files)) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) await root.createDirAtAsync(parts.slice(0, i).join("/"), 0o755);
    const f = await root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create, 0o755);
    if (!f.ok) throw new Error(`could not install ${path}: ${f.error}`);
    await f.value.writeAsync(readFileSync(url));
    await f.value.dropAsync();
  }
  if (!(await kernel.load("supervisor")).ok) throw new Error("could not load the supervisor");
  await kernel.publish("ossys:system/startup", new Uint8Array());
  await host.waitFor("*");

  async function run(line: string, timeoutMs = 10_000): Promise<string> {
    const before = host.output().length;
    const lastPid = kernel.stats().lastPid;
    host.type(`${line}\r`);
    const deadline = Date.now() + timeoutMs;
    // A program whose output does not end its line leaves the prompt after it, not on a line of its own: FFmpeg's
    // coloured messages end "\n\x1b[0m", so a program that quits with one last shows "\x1b[0m*". The prompt is then
    // the Supervisor's once nothing the line started still runs and the console has been still for 100 ms (a
    // program's own "*", as it ends, is followed by the prompt within that).
    let seen = "", still = 0;
    for (;;) {
      const shown = host.output().slice(before);
      if (shown.endsWith("\n*") && shown.length >= line.length + 2) return shown.slice(line.length + 1, -1);
      still = shown === seen ? still + 5 : 0;
      seen = shown;
      if (still >= 100 && shown.endsWith("*") && shown.length >= line.length + 2
        && !kernel.processes().some((p) => p.running && p.pid > lastPid)) return shown.slice(line.length + 1, -1);
      if (Date.now() > deadline) {
        const running = kernel.processes().filter((p) => p.running).map((p) => `${p.pid} ${p.name}`).join(", ") || "nothing";
        throw new Error(`no prompt after ${JSON.stringify(line)}; console shows:\n${host.output()}\nlogs:\n${host.logs.join("\n")}\nrunning: ${running}`);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  return { host, kernel, root, run, workers };
}
