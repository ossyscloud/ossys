/// <reference lib="webworker" />
// The kernel worker: the kernel core plus what it needs from the browser. A dedicated
// worker owned by the page, so it has SharedArrayBuffer and can spawn process workers.
import { ALL_USERS, AUDIO_STATUS, formatGroups, parseGroups, sharedRegionsBuffer, SurfaceTable } from "@ossys/abi";
import { compileProgram } from "./compiled.ts";
import { Kernel, KERNEL_VERSION, probeCaps, type AudioPort, type ConsolePort, type DisplayPort, type ForkImage, type KernelHost, type WebSocketLike } from "@ossys/kernel";
import { keySource, loadCoreModule } from "@ossys/modules";
import moduleWorkerUrl from "./module-worker.ts?worker&url";
import processWorkerUrl from "./process-worker.ts?worker&url";
import type { AudioCommand, BootMarks, FromKernel, ToKernel } from "./protocol.ts";
import { sandboxLost, startNodeProcess } from "./sandbox-kernel.ts";
import { ownScript } from "./trusted/worker.ts";

declare const self: DedicatedWorkerGlobalScope;

const send = (message: FromKernel) => self.postMessage(message);

const consolePort: ConsolePort = {
  write: (bytes) => send({ type: "console-output", bytes }),
  onInput: null,
  rows: 24,
  cols: 80,
  onResize: null,
};

/** Called when the page says it has shown its first screen: what waits for "boot is over" (the Services module) waits for this. */
let shown!: () => void;
// Pixel surfaces processes have posted out, until the Wimp asks for one to be shown: the
// buffer goes to the page in that command, found by who asked.
const surfaces = new SurfaceTable();
const displayPort: DisplayPort = {
  send: (command) => {
    if (command.type !== "surface-attach") return send({ type: "display", command });
    // (A thawed process's surface: its worker posts it as it starts.)
    if (command.later) { const rest = { ...command }; delete rest.later; surfaces.when(command.owner, command.token, () => displayPort.send(rest)); return; }
    const buffer = command.token ? surfaces.find(command.owner, command.token) : null;
    // (A frame surface's port goes with it the first time it is shown: a control message, once.)
    const port = buffer ? surfaces.takePort(command.owner, command.token) as MessagePort | null : null;
    // (And with a process's first surface, its video's control block and its helper's port, where it has them: ADR 0159.)
    const video = buffer ? surfaces.takeVideo(command.owner) as { buffer: SharedArrayBuffer; port: MessagePort } | null : null;
    if (port || video) self.postMessage({ type: "display", command: { ...command, buffer }, ...(port ? { port } : {}), ...(video ? { video } : {}) } satisfies FromKernel, [...(port ? [port] : []), ...(video ? [video.port] : [])]);
    else send({ type: "display", command: { ...command, buffer } });
  },
  onEvent: null,
  shown: new Promise((done) => { shown = done; }),
};

// For the Audio module: the page's audio half plays what is put in each stream's shared ring.
// It keeps the words in `status` up to date (the browser's state, the device's rate, whether the
// user has clicked); the module reads them where it stands, and sends the page only what it must.
const audioPort: AudioPort = {
  status: new Int32Array(new SharedArrayBuffer(AUDIO_STATUS.WORDS * 4)),
  open: (id, ring) => send({ type: "audio", command: { op: "open", id, ring } }),
  close: (id) => send({ type: "audio", command: { op: "close", id } }),
  tone: (frequencyHz, durationMs, volume) => send({ type: "audio", command: { op: "tone", frequencyHz, durationMs, volume } }),
  master: (gain) => send({ type: "audio", command: { op: "master", gain } }),
};
send({ type: "audio-hello", status: audioPort.status.buffer as SharedArrayBuffer });

// Workers for the boot modules that have one of their own, started while the modules before them load, so
// that boot does not wait for a worker to be made and to fetch its code when the module's turn comes.
const spare = new Map<string, Worker>();
const moduleWorker = (name: string) => new Worker(ownScript(moduleWorkerUrl), { type: "module", name: `ossys-module-${name}` });
/**
 * Those of the boot's modules that are expected to have one are given theirs as soon as this worker runs, and told
 * which module is coming: making a worker and fetching the module's code into it are the slow parts, and by the
 * module's turn both are done. (A name here whose module turns out to have no worker of its own costs a worker.)
 */
for (const name of ["procfs", "env", "audio", "net", "services"]) warmModule(name);
function warmModule(name: string): void {
  if (spare.has(name)) return;
  const worker = moduleWorker(name);
  worker.onerror = () => { spare.delete(name); };
  worker.postMessage({ warm: name });
  spare.set(name, worker);
}

// A spare process worker. Most of starting a process is the browser making
// a worker and loading the personality into it, before the program is even handed over. So one is kept made ahead,
// idle, its code loaded and nothing yet given to it; a start, a fork or an exec takes it, and another is
// made behind. A process's worker does everything from its start message on (its clock and its processor time begin
// there), so one that was waiting is no different from one made for the purpose. None is made until boot is over.
const processWorker = () => new Worker(ownScript(processWorkerUrl), { type: "module", name: "ossys-process" });
let spareProcess: Worker | null = null;
let bootOver = false;
/** (Marks for the boot timeline, each made once: when the first spare was made, and when one was first taken.) */
let spareMarked = false, spareTaken = false;
function spareWorker(): void {
  if (spareProcess || !bootOver) return;
  const worker = spareProcess = processWorker();
  // One that fails while it waits (its code would not load) is thrown away, never handed out. Another is not made
  // at once, or a fault that lasts would be tried without end: the next start makes its own, and a spare after it.
  worker.onerror = () => { if (spareProcess === worker) spareProcess = null; worker.terminate(); };
  // While it waits it loads the parts of the personality only some programs use, so that a Python
  // or an SDL program taking it finds them loaded, as when they were part of every process's code.
  worker.postMessage({ warm: true });
  if (!spareMarked) { spareMarked = true; performance.mark("ossys:spare process worker"); }
}

// How many workers a site may have at once. Firefox gives it 512 (its setting dom.workers.maxPerDomain), and one made past
// them neither starts nor fails until another ends: a thread its program would wait for for ever, and no program could be
// started, `kill` among them. So new threads are refused first (pthread_create's EAGAIN), which leaves some for programs,
// and a program started past those ends at once, the kernel's log saying why. (Not counted: this worker, the modules',
// the spare and the video helpers, for which the rest are left.) Chromium has no such number: memory is what ends there.
const WORKERS = navigator.userAgent.includes("Firefox/") ? { threads: 512 - 80, processes: 512 - 32 } : { threads: Infinity, processes: Infinity };
let working = 0;

const host: KernelHost = {
  console: consolePort,
  display: displayPort,
  log: (message) => console.log(`[kernel] ${message}`),
  loadModule: loadCoreModule,
  compile: compileProgram,
  audio: audioPort,
  cpus: navigator.hardwareConcurrency,
  // The buffer processes share: the Sync module hands out regions of it, and every start message carries it.
  shared: sharedRegionsBuffer(),
  // For the Net module, were it in this worker: the relay is a WebSocket, and the browser-only tier is fetch. (It has a
  // worker of its own, which uses its own WebSocket and fetch: module-worker.ts.)
  net: {
    webSocket: (url, protocols) => new WebSocket(url, protocols) as unknown as WebSocketLike,
    fetch: (url, init) => fetch(url, init),
    secure: self.location.protocol === "https:",
  },
  startProcess(init, onCrash) {
    // A Node program runs in the sandbox, on an origin of its own, never in a worker of this one.
    // (Not one whose personality is turned off: that only says so, in a worker here, and the sandbox is never made for it.)
    if (init.personality === "node" && !init.refused) return startNodeProcess(init, onCrash, processUser, (image) => kernel.threadImage(init.pid, image), surfaces);
    const full = working >= (init.thread ? WORKERS.threads : WORKERS.processes) && `this browser gives a site no more workers (${working} are running programs and threads)`;
    if (full && init.thread) throw new Error(full);
    if (full) { setTimeout(() => onCrash(full), 0); return { terminate() {} }; }
    working++;
    let counted = true;
    // (Not for a thread: threads made together should start together, and in Firefox a worker that loads while
    // another runs or loads is some 100 ms late, so the first of two on the spare would be done before the second began.)
    const spared = init.thread ? null : spareProcess;
    if (spared) {
      spareProcess = null;
      if (!spareTaken) { spareTaken = true; performance.mark("ossys:spare process worker taken"); }
    }
    const worker = spared ?? processWorker();
    worker.onerror = (event) => onCrash(event.message || "the process worker failed to start");
    worker.onmessage = (event: MessageEvent<{ type?: string; message?: string; image?: ForkImage; token?: number; buffer?: SharedArrayBuffer; port?: MessagePort }>) => {
      if (event.data?.type === "crash") onCrash(event.data.message ?? "unknown error");
      // (A trap that ends the program, said on its standard error too: kept in the kernel's log, for dmesg.)
      else if (event.data?.type === "trap") kernel.note("Kernel", `pid ${init.pid}${init.thread ? ` thread ${init.thread.tid}` : ""} (${init.args[0] ?? "program"}) trapped: ${event.data.message ?? "?"}`, 3);
      else if (event.data?.type === "surface") surfaces.offer(init.pid, worker, event.data.token, event.data.buffer, event.data.port);
      else if (event.data?.type === "video") surfaces.offerVideo(init.pid, worker, event.data.buffer, event.data.port);
      else if (event.data?.type === "surface-free") surfaces.free(init.pid, event.data.token);
      else if (event.data?.type === "fork-image" && event.data.image) kernel.forkImage(init.pid, event.data.image);
      else if (event.data?.type === "thread" && event.data.image) kernel.threadImage(init.pid, event.data.image);
    };
    worker.postMessage({ ...init, shared: host.shared, ...(processUser ? { user: processUser } : {}) });
    // The next spare, once this start is on its way: an exec that follows a fork finds it made, if not yet loaded.
    if (!init.thread) setTimeout(spareWorker, 0);
    return { terminate: () => { if (counted) { counted = false; working--; } const video = surfaces.ended(worker); worker.terminate(); if (video !== null) send({ type: "video-gone", owner: video }); } };
  },
  // A module in a worker of its own. An error nobody there caught counts as its death.
  startModule(start, onCrash, onLog) {
    const worker = spare.get(start.name) ?? moduleWorker(start.name);
    spare.delete(start.name);
    worker.onerror = (event) => onCrash(event.message || "the module's worker failed");
    worker.onmessage = (event: MessageEvent<{ type?: string; message?: string; name?: string; at?: number; command?: AudioCommand }>) => {
      if (event.data?.type === "crash") onCrash(event.data.message ?? "unknown error");
      // (Through the kernel, which keeps it in its ring for dmesg and passes it on to this worker's console.)
      else if (event.data?.type === "log") { if (onLog) onLog(event.data.message ?? ""); else console.log(`[${start.name}] ${event.data.message ?? ""}`); }
      // (The Audio module's, from its worker: to the page as this worker's own would go. Its samples never come this way.)
      else if (event.data?.type === "audio" && event.data.command) send({ type: "audio", command: event.data.command });
      // (A boot mark made in the module's worker: kept here, where the page's timeline is read from.)
      else if (event.data?.type === "mark" && event.data.name) performance.mark(event.data.name, { startTime: Math.max(0, (event.data.at ?? 0) - performance.timeOrigin) });
    };
    // (With the page's audio status words, shared: the Audio module reads them where it stands, in whichever worker.)
    // HostFS and the page talk directly, over a port made for each start of it: the page's files go to it that
    // way, never through here. The page hands a new port what it had handed the last.
    if (start.name === "hostfs") {
      const channel = new MessageChannel();
      self.postMessage({ type: "host-port", port: channel.port1 } satisfies FromKernel, [channel.port1]);
      worker.postMessage({ ...start, audio: audioPort.status.buffer, files: channel.port2 }, [channel.port2]);
    } else if (start.name === "cloudfs") {
      // CloudFS likewise: the page holds the user's storage tokens and hands it one when asked.
      const channel = new MessageChannel();
      self.postMessage({ type: "cloud-port", port: channel.port1 } satisfies FromKernel, [channel.port1]);
      worker.postMessage({ ...start, audio: audioPort.status.buffer, cloud: channel.port2 }, [channel.port2]);
    } else worker.postMessage({ ...start, audio: audioPort.status.buffer });
    return { terminate: () => worker.terminate() };
  },
};

/**
 * Who is using OSSys, as the page said in its hello: `<name>:<uid>:<gid>` for FileSwitch
 * (/etc/passwd and /etc/group), the Env module (USER) and ProcFS, and handed to every process at its start.
 * The page said nothing (no gate), or something that is not a POSIX name and ids: OSSys's own `user`, 1000, in
 * `allusers`, as every signed-in user is behind a gate.
 */
let user = "";
function checkedUser(u: { name?: unknown; uid?: unknown; gid?: unknown } | undefined): string {
  const id = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n > 0 && n < 2 ** 31;
  return u && typeof u.name === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(u.name) && u.name !== "root" && id(u.uid) && id(u.gid) ? `${u.name}:${u.uid as number}:${u.gid as number}` : "";
}
/** And their groups, `<name>.<gid>+...`, for FileSwitch (/etc/group, access) and HTTPFS (groups' directories). */
let groups = "";
/** The groups the page said, as checked and written for the boot arguments (malformed ones left out). */
function checkedGroups(list: unknown): string {
  return Array.isArray(list) ? formatGroups(parseGroups(list.map((g: { name?: unknown; gid?: unknown }) => `${String(g?.name)}.${String(g?.gid)}`).join("+"))) : "";
}
const userArg = () => (user ? ` user=${user}${groups ? ` groups=${groups}` : ""}` : "");
/** What a process is told of its user at its start: the same, as numbers (the personality's `user`). */
let processUser: { uid: number; gid: number; groups?: number[] } | undefined;

/** The SHA-256 of the image manifest this build was made with (vite.config.ts); "" on the dev server. */
const BUILT_IMAGE = (import.meta.env as Record<string, string | undefined>).OSSYS_IMAGE ?? "";

const kernel = new Kernel(host);
/**
 * The account's key for suspended sessions: asked of the page each time the Checkpoint module needs it
 * (the page keeps it for the session, else asks the sign-in gate), handed to it, and never kept here.
 */
const keysAsked = new Map<number, (answer: Uint8Array | string) => void>();
let keyRequest = 0;
keySource(host, (fresh) => new Promise((resolve) => {
  const request = ++keyRequest;
  keysAsked.set(request, resolve);
  send({ type: "snapshot-key-wanted", request, ...(fresh ? { fresh } : {}) });
  setTimeout(() => { if (keysAsked.delete(request)) resolve("the page did not answer for the account's key"); }, 30_000);
}));
async function boot(supervisor: string, sparing: boolean): Promise<void> {
  const modules: Parameters<Kernel["boot"]>[0] = [
    // The read-only image is the root. /home and /tmp are memory, as separate volumes: user
    // files are not kept in the browser (they belong in the cloud), so both are
    // empty again after a reload. /var/tmp is /tmp again (the same volume, which lives as long), and /run a
    // small volume of its own (programs' sockets and pid files). Mounts take effect as filing systems load.
    // (OPFSFS, for language models, which are large and public, is loaded when something first looks there: ADR 0165.)
    ["fileswitch", `/=httpfs,ro /home=ramfs /tmp=tmpfs /var/tmp=tmpfs /run=run /dev=devfs /proc=procfs /host=hostfs /var/cache/models=opfsfs,demand${userArg()}`],
    // Served by the dev server locally; by the site, beside the page, in production. (A production build names the manifest it was
    // built with: offline, only that one is used, never a newer one a later build's page fetched: ImageOptions.)
    ["httpfs", `${new URL("/img/", self.location.href).href}${user && groups ? ` groups=${groups}` : ""}${BUILT_IMAGE ? ` image=${BUILT_IMAGE}` : ""}`],
    ["memfs", "ramfs=1g tmpfs=256m run=16m"],
    "console",
    "devfs",
    ["procfs", userArg().trim()],
    // (HostFS and CloudFS come once the first screen is up: afterBoot.)
    ["env", userArg().trim()],
    // Named semaphores. Nothing at boot needs them; its code comes with the catalogue, so loading it fetches nothing.
    "sync",
    // The personalities: asked only for a start that is not a POSIX program's; it reads nothing until then.
    ["personalities", userArg().trim()],
    // Sound: before the desktop, so that it works without one.
    "audio",
    // Sockets and names. Before the desktop, so that it works without one.
    // (Who uses it, for its kept downloads; and this site's host, which no program's WebSocket reaches through the browser.)
    ["net", `site=${self.location.hostname}${userArg()}`],
    // The desktop: the window manager first.
    "wimp",
    // Services and lookup grants: after Net and the Wimp, which it uses if
    // they are there (sockets for services started on demand, icons for those with one: the task
    // manager's OSSys icon at the far right). Everything on the icon bar is a program it starts: the
    // Filer once the desktop has been shown, the Terminal and the task manager when their icons are
    // used. (`sparing`, on a phone: /sys/warm is not run.)
    ["services", sparing ? "sparing" : ""],
    // The Supervisor starts what /etc/boot names (the desktop), unless asked otherwise.
    // It is told which modules would not load, and says so at its prompt.
    ["supervisor", (failed) => [supervisor, ...failed.map((f) => `failed=${f.name}:${f.error}`)].join(" ")],
  ];
  // Every boot module's code is asked for now, together: each load then finds its own already here or on its way,
  // not fetched in its turn. (One that cannot be fetched fails again, and is reported, when its turn comes.)
  for (const entry of modules) {
    const name = typeof entry === "string" ? entry : entry[0];
    void loadCoreModule(name).then((def) => { if (def?.manifest.isolation === "worker") warmModule(name); }).catch(() => {});
  }
  // The splash's progress bar follows the kernel's own marks: one step a boot module loaded (or left out).
  let done = 0;
  const progress = new PerformanceObserver((list) => {
    const before = done;
    for (const m of list.getEntries()) if (m.name.startsWith("ossys:loaded ")) done++;
    if (done !== before) send({ type: "boot-progress", done, of: modules.length });
  });
  progress.observe({ type: "mark" });
  const failed = await kernel.boot(modules).finally(() => progress.disconnect());
  // Anything else may be missing and leave a console to work at; without these there is nothing to show.
  const fatal = failed.find((f) => f.name === "console" || f.name === "supervisor");
  if (fatal) throw new Error(`boot: could not load module '${fatal.name}': ${fatal.error}`);
}
/**
 * The modules nothing on the first screen needs, loaded together once the page has shown it, as boot services start.
 * Each has a worker of its own, and two more workers made during boot cost it 35 to 50 ms in Chromium and about 100
 * in Firefox. What uses them at its start looks again until
 * they are there (Storage, for CloudFS).
 */
const LATE_MODULES: [name: string, args: string][] = [
  // The user's own computer, at /host: what they bring in, what goes out as downloads, folders they connect.
  ["hostfs", ""],
  // The user's storage: mounted at /home when the Storage icon connects it, in place of the memory volume.
  ["cloudfs", ""],
  // Trees that programs serve, mounted in /tmp/served while they do (an archive a RISC OS program opens).
  ["servedfs", ""],
];
let late = false;
function afterBoot(): void {
  if (late) return;
  late = true;
  for (const [name, args] of LATE_MODULES) {
    performance.mark(`ossys:load ${name}`);
    void kernel.load(name, args).then((r) => {
      performance.mark(`ossys:loaded ${name}`);
      // (The kernel's log says why.)
      if (!r.ok) console.warn(`[kernel] module '${name}' could not be loaded: ${r.error}`);
    });
  }
}
let booted: Promise<void> | null = null;
/** The "ossys:" marks the kernel and its modules have made so far, for the page's timeline. */
const bootMarks = (): BootMarks => ({ origin: performance.timeOrigin, marks: performance.getEntriesByType("mark").filter((m) => m.name.startsWith("ossys:")).map((m) => [m.name, m.startTime]) });

self.onmessage = async (event: MessageEvent<ToKernel>) => {
  const message = event.data;
  if (message?.type === "hello") {
    try {
      if (!booted) { displayPort.options = message.options ?? []; if (message.tz) displayPort.tz = message.tz; user = checkedUser(message.user); if (user) groups = checkedGroups(message.user?.groups); else { user = "user:1000:1000"; groups = formatGroups([ALL_USERS]); } processUser = { uid: Number(user.split(":")[1]), gid: Number(user.split(":")[2]), ...(groups ? { groups: parseGroups(groups).map((g) => g.gid) } : {}) }; }
      await (booted ??= boot(message.safe === true ? "safe" : message.boot ? `boot=${message.boot}` : "", message.sparing === true));
      send({ type: "kernel-up", version: KERNEL_VERSION, caps: probeCaps(), modules: kernel.enumerate().map((m) => m.title), marks: bootMarks() });
    } catch (e) {
      send({ type: "boot-failed", message: e instanceof Error ? e.message : String(e) });
    }
  } else if (message?.type === "shown") {
    shown();
    bootOver = true;
    afterBoot();
    spareWorker();
  } else if (message?.type === "sandbox-lost") {
    sandboxLost(message.message);
  } else if (message?.type === "snapshot-key") {
    const answer = keysAsked.get(message.request);
    keysAsked.delete(message.request);
    answer?.(message.key instanceof Uint8Array && message.key.length === 32 ? message.key : message.why || "no key was given");
  } else if (message?.type === "marks") {
    send({ type: "marks", ...bootMarks() });
  } else if (message?.type === "display-event") {
    displayPort.onEvent?.(message.event);
  } else if (message?.type === "console-input") {
    consolePort.onInput?.(message.bytes);
  } else if (message?.type === "console-size") {
    consolePort.rows = message.rows;
    consolePort.cols = message.cols;
    consolePort.onResize?.();
  }
};
