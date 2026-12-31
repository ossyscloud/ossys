// OSSys booted in this Node process for the `ossys` command: the kernel, the image at `/` (read through HTTPFS from a
// directory or a URL), memory at /home and /tmp, DevFS, ProcFS, Env, Sync, Net (with a relay here in the process:
// real TCP, UDP and names, so curl, git, ssh and pip need no helper) and the Supervisor, with the computer's
// directories asked for mounted by NodeFS, and the Services module if asked for. No desktop. The machinery is the tests' own
// (@ossys/personalities/node): each process in a worker thread, as each module that has a worker of its own.
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { formatGroups, groupsWithoutGate, KernelStartOptions, type Client, type FsDescriptor, type FsFileswitch, type IoConsole, type KernelChild, type KernelProcess, type SystemEnv, type SystemPersonalities } from "@ossys/abi";
import type { Kernel } from "@ossys/kernel";
import { createTestHost, type TestHost } from "@ossys/kernel/testing";
import { NodeRelay } from "@ossys/modules/node";
import { nodeKernel } from "@ossys/personalities/node";
import { nodeFs, type NodeMount } from "./nodefs.ts";

/** The image `pnpm image` builds, in the repository's cache. */
export const DEFAULT_IMAGE = new URL("../../../.cache/img/", import.meta.url);

export interface Mount extends NodeMount { at: string }

export interface SystemOptions {
  /** A directory holding manifest.json and blobs/, or an http(s) URL of one. */
  image?: string;
  mounts?: Mount[];
  /**
   * The Services module too: /sys/services is read and services start on demand (the Log service on /dev/log, Fetch,
   * X, which then fails, as Xossys needs the Wimp). Its argument `headless`: services with icons (the desktop's: the
   * Filer, the Terminal, Storage...) stay declared, neither shown nor started, and /sys/warm is not run.
   */
  services?: boolean;
  /** Stored options besides the CLI's own (`personalities.confined`, say). */
  options?: [string, string][];
  /** Where what the kernel and modules log goes (stderr with --verbose); kept otherwise, and shown if boot fails. */
  log?: (line: string) => void;
}

export interface System {
  kernel: Kernel;
  host: TestHost;
  /** The calls a module may make: lookups of the interfaces the CLI uses. */
  client: Client;
  workers(): number;
}

/** The image's URL: an http(s) URL as given, a directory as a file: URL (read by `fetch` below). */
export function imageUrl(image?: string): URL {
  if (!image) return DEFAULT_IMAGE;
  if (/^https?:\/\//.test(image)) return new URL(image.endsWith("/") ? image : `${image}/`);
  const dir = pathToFileURL(resolve(image));
  return new URL(dir.href.endsWith("/") ? dir.href : `${dir.href}/`);
}

/**
 * Node's fetch has no file: URLs. HTTPFS (in this thread) reads the image with `fetch`, so an image in a directory is
 * read from the disk here; anything else goes to Node's own fetch.
 */
function fetchFiles(): void {
  const net = globalThis.fetch;
  if ((net as { files?: boolean }).files) return;
  const files = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== "file:") return net(input, init);
    try { return new Response(await readFile(url)); } catch { return new Response(null, { status: 404, statusText: "Not Found" }); }
  }) as typeof fetch & { files: boolean };
  files.files = true;
  globalThis.fetch = files;
}

/** Boots OSSys. Throws, saying why, if the image or a module essential to it will not load. */
export async function boot(options: SystemOptions = {}): Promise<System> {
  fetchFiles();
  const host = createTestHost();
  const logs = host.logs;
  if (options.log) host.log = (line) => { logs.push(line); options.log!(line); };
  // The Net module's way out: a relay in this process (no helper to run), and Node's fetch for the browser's tier.
  const token = crypto.randomUUID();
  const relay = new NodeRelay({ system: true, token });
  const mounts = options.mounts ?? [];
  // Who uses it: OSSys's own `user`, 1000, in `allusers`, as the page's is without a gate, and, for an image in a
  // directory, in every group the access map the image builder wrote beside it names (as under the dev server).
  const image = imageUrl(options.image);
  const map = image.protocol === "file:" ? await readFile(new URL("../img-access.json", image), "utf8").catch(() => "") : "";
  const groups = groupsWithoutGate(map);
  const who = `user=user:1000:1000 groups=${formatGroups(groups)}`;
  const { kernel, workers } = nodeKernel(host, {
    user: { uid: 1000, gid: 1000, groups: groups.map((g) => g.gid) },
    net: relay.port(),
    options: [["network.mode", "Relay only"], ["network.relay", "ws://127.0.0.1/ossys-cli"], ["network.token", token], ...(options.options ?? [])],
    modules: { nodefs: nodeFs(mounts) },
  });
  const failed = await kernel.boot([
    ["fileswitch", ["/=httpfs,ro /home=ramfs /tmp=tmpfs /var/tmp=tmpfs /run=run /dev=devfs /proc=procfs", ...mounts.map((m, i) => `${m.at}=node${i}${m.readOnly ? ",ro" : ""}`), who].join(" ")],
    ["httpfs", `${image.href} groups=${formatGroups(groups)}`],
    ["memfs", "ramfs=1g tmpfs=256m run=16m"],
    "console",
    "devfs",
    ["procfs", who],
    ...(mounts.length ? ["nodefs"] : []),
    ["env", who],
    "sync",
    ["personalities", who],
    "net",
    ...(options.services ? [["services", "headless"] as [string, string]] : []),
  ]);
  if (failed.length) {
    const why = failed.map((f) => `${f.name} (${f.error})`).join(", ");
    const httpfs = failed.some((f) => f.name === "httpfs");
    throw new Error(`could not load ${why}${httpfs ? `: is there an image at ${image.href}? (pnpm image builds one; --image names another)` : ""}\n${logs.join("\n")}`);
  }
  // The Supervisor's module, after boot: it then never hears the start-up event, so it gives the console no prompt of
  // its own, and is there for the `supervisor` program (`ossys supervisor`).
  const supervisor = await kernel.load("supervisor", "safe");
  if (!supervisor.ok) throw new Error(`could not load the supervisor (${supervisor.error})`);
  let client!: Client;
  await kernel.install({
    manifest: {
      title: "CLI", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [],
      imports: ["ossys:fs/fileswitch@0.3", "ossys:kernel/process@0.4", "ossys:io/console@0.1", "ossys:system/env@1.1", "ossys:system/personalities@0.3"],
    },
    init: (ctx) => { client = ctx.client; return {}; },
  });
  return { kernel, host, client, workers };
}

/** Which of the program's standard descriptors are the computer's terminal (the console), the rest pipes. */
export interface Stdio { stdin: NodeJS.ReadStream; stdout: NodeJS.WriteStream; stderr: NodeJS.WriteStream; tty: [boolean, boolean, boolean] }

export interface RunOptions {
  argv: string[];
  cwd?: string;
  /** Variables added to (or replacing) the system's. */
  env?: [string, string][];
  stdio: Stdio;
}

/** How long a program has to end for a signal sent to this command before it is killed (milliseconds). */
const GRACE = 3000;

/**
 * Writes to a Node stream, waiting while it is full; false if the stream is closed (a reader that has gone, as for
 * `ossys run ... | head -1`), when nothing more can be written.
 */
function put(stream: NodeJS.WriteStream, bytes: Uint8Array): Promise<boolean> {
  return new Promise((done) => {
    if (stream.destroyed || stream.writableEnded) return done(false);
    const finish = (ok: boolean) => { stream.off("drain", drained); stream.off("error", failed); stream.off("close", failed); done(ok); };
    const drained = () => finish(true);
    const failed = () => finish(false);
    stream.on("error", failed);
    stream.on("close", failed);
    if (stream.write(bytes, (e) => { if (e) finish(false); })) finish(true); else stream.on("drain", drained);
  });
}

/** Keeps a write error on a standard stream (EPIPE) from being an unhandled event: `put` and the next write see it. */
const ignoreErrors = () => {};

/**
 * What the program is lent, as a shell inside lends it (posix.ts, `#lent`; ADR 0193): a file started for the personality
 * that recognises it has its folder with it, or goes alone at the top of a mount. Asked only where one was chosen to be confined.
 */
async function lent({ client, host }: System, path: string): Promise<{ name: string; dir: FsDescriptor }[]> {
  if (!path.startsWith("/") || !host.display.options?.some(([n, v]) => n === "personalities.confined" && v)) return [];
  const root = await (await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
  if (!root.ok) return [];
  const stat = async (p: string) => { const st = await root.value.statAtAsync(p.slice(1) || "."); return st.ok ? st.value : null; };
  const above = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/", dir = above(path);
  const alone = dir === "/" || (await stat(dir))?.dev !== (await stat(above(dir)))?.dev;
  await root.value.dropAsync();
  const token = await (await client.lookupAsync<SystemPersonalities>("ossys:system/personalities@0.3")).lendAsync(alone ? path : dir, true);
  return token.ok ? [{ name: "lent", dir: token.value }] : [];
}

/**
 * Runs a program on the system and returns its exit status as a shell gives it (128 + a signal that ended it). Its
 * standard descriptors that are the computer's terminal are the console (raw mode here, the window's size, Ctrl-C to
 * its group by the console's own line discipline); the others are pipes, carried byte for byte.
 */
export async function run(system: System, options: RunOptions): Promise<number> {
  const { client, host } = system;
  const procs = await client.lookupAsync<KernelProcess>("ossys:kernel/process@0.4");
  const con = await client.lookupAsync<IoConsole>("ossys:io/console@0.1");
  const env = await client.lookupAsync<SystemEnv>("ossys:system/env@1.1");
  const { stdio } = options;
  const anyTty = stdio.tty.some(Boolean);
  const term = stdio.tty[1] ? stdio.stdout : stdio.tty[2] ? stdio.stderr : null;

  // The console: what is written to it goes to the terminal; what is typed comes from it.
  if (anyTty) {
    // (The Console module read the size when it loaded: told again now.)
    if (term) { host.console.rows = term.rows || 24; host.console.cols = term.columns || 80; host.console.onResize?.(); }
    host.console.write = (bytes) => { (term ?? stdio.stderr).write(bytes); };
    term?.on("resize", () => { host.console.rows = term.rows; host.console.cols = term.columns; host.console.onResize?.(); });
  }

  // (A closed output is the program's to learn of by its write failing, as a pipe whose reader has gone: see the pumps.)
  for (const out of [stdio.stdout, stdio.stderr]) out.on("error", ignoreErrors);
  const pumps: Promise<void>[] = [];
  let feed: FsDescriptor | null = null;
  const descriptors: FsDescriptor[] = [];
  for (const fd of [0, 1, 2] as const) {
    if (stdio.tty[fd]) { descriptors.push(await con.openAsync()); continue; }
    const [read, write] = await procs.pipeAsync();
    if (fd === 0) { descriptors.push(read); feed = write; continue; }
    descriptors.push(write);
    const out = fd === 1 ? stdio.stdout : stdio.stderr;
    pumps.push((async () => {
      for (;;) {
        const r = await read.readAsync(65536);
        if (!r.ok || r.value.length === 0) break;
        // (Nobody to read it: the pipe's read end is dropped below, so the program's next write is EPIPE and SIGPIPE.)
        if (!await put(out, r.value)) break;
      }
      await read.dropAsync();
    })());
  }

  const variables = await env.allAsync();
  for (const [name, value] of options.env ?? []) {
    const at = variables.findIndex(([n]) => n === name);
    if (at >= 0) variables[at] = [name, value]; else variables.push([name, value]);
  }
  const cwd = options.cwd ?? "/home";
  const started = await procs.startAsync(options.argv[0]!, options.argv, variables, cwd, descriptors, await lent(system, options.argv[0]!), KernelStartOptions.newSession);
  if (!started.ok) {
    stdio.stderr.write(`ossys: ${options.argv[0]}: ${started.error === "not-found" ? "not found" : started.error === "invalid" || started.error === "unsupported" ? "not a program OSSys can run" : started.error}\n`);
    return 127;
  }
  const child: KernelChild = started.value;
  const pid = await child.pidAsync();

  // The program's group has the keyboard: Ctrl-C and Ctrl-Z go to it.
  if (anyTty) {
    const terminal = await con.openAsync();
    const state = await terminal.getTerminalAsync();
    if (state.ok) await terminal.setTerminalAsync({ ...state.value, foreground: pid });
    if (stdio.tty[0]) {
      stdio.stdin.setRawMode(true);
      // Node's raw mode leaves the terminal turning each newline into CR LF, which the console has already done (and a
      // program that has turned that off, as curses does, means a plain line feed).
      if (stdio.tty[1]) spawnSync("stty", ["-onlcr"], { stdio: ["inherit", "ignore", "ignore"] });
      stdio.stdin.on("data", (b: Buffer) => host.console.onInput?.(new Uint8Array(b)));
      stdio.stdin.resume();
    }
  }
  // Standard input from a pipe or a file: carried in, then its end.
  if (feed) {
    const into = feed;
    stdio.stdin.on("data", (b: Buffer) => {
      stdio.stdin.pause();
      void (async () => {
        let at = 0;
        while (at < b.length) {
          const w = await into.writeAsync(new Uint8Array(b.subarray(at)));
          if (!w.ok) return;
          at += w.value;
        }
      })().finally(() => stdio.stdin.resume());
    });
    stdio.stdin.on("end", () => { void into.dropAsync(); });
    stdio.stdin.resume();
  }
  // Signals sent to this command go to the program's group (with a terminal, Ctrl-C is the console's to send). A program
  // that does not end for it (it catches the signal, or is stuck where none is looked for) is killed after a grace
  // period, or at once by a second signal; the status is then the first signal's, as if it had ended the program.
  let first = 0;
  let killed = false;
  let grace: NodeJS.Timeout | undefined;
  let forced!: () => void;
  const gone = new Promise<null>((done) => { forced = () => done(null); });
  const kill = () => {
    killed = true;
    void procs.killAsync(-pid, 9);
    // (Nothing more can be done for one that will not die: the command ends anyway.)
    setTimeout(forced, 2000).unref();
  };
  const forward = (signal: number) => () => {
    void procs.killAsync(-pid, signal);
    if (!first) { first = signal; grace = setTimeout(kill, GRACE).unref(); } else if (!killed) { clearTimeout(grace); kill(); } else forced();
  };
  const handlers = [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]] as const;
  const installed = handlers.map(([name, n]) => { const f = forward(n); process.on(name, f); return [name, f] as const; });

  const status = await Promise.race([child.waitAsync(), gone]);
  clearTimeout(grace);
  for (const [name, f] of installed) process.off(name, f);
  if (stdio.tty[0]) { stdio.stdin.setRawMode(false); }
  stdio.stdin.pause();
  await Promise.all(pumps);
  if (!status) return 128 + first;
  return killed && first && status.signal === 9 ? 128 + first : status.signal !== 0 ? 128 + status.signal : status.code;
}
