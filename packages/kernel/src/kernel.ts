// The kernel core: call dispatch, the interface registry, the module manager, the event bus
// and the process table. Everything else is a module.
import {
  applicationDirectory, Client, CodecError, CORE_ID, KERNEL_RELEASE, CPU_WORD, ENDED, Endpoint, HEADER_WORDS, ORPHAN_PARENT, PARENT_SIGNAL_WORD, PARENT_WORD, RUN_WORD, Reader, Stub, Writer, compareVersions, createCallBuffer, decode, encode,
  describeInterface, err, interfaces as builtinInterfaces, FsOpenFlags, STATUS, KernelStartOptions, KernelWaitOptions, ok, parseId, runStamp, satisfies,
  type Conn, type FsDescriptor, type FsFileswitch, type FuncDesc, type HandleSink, type HandleSource, type InterfaceDesc,
  type Caller, type KernelAnswer, type KernelCall, type KernelChildImpl, type KernelCoreImpl, type KernelError, type KernelEventsImpl, type KernelExitStatus,
  type KernelModuleInfo, type KernelModulesImpl, type KernelPreopen, type KernelProcessImpl, type KernelWaitStatus, type Reply, type Result, type Status, type SystemEnv, type SystemPersonalities,
} from "@ossys/abi";
import type {
  CheckpointHooks, CommandOutput, ForkImage, KernelHost, ModuleContext, ModuleDefinition, ModuleInstance, ModuleManifest, Personality, ProcessInit, ProcessState,
} from "./module.ts";
import { createFifo, createPipe, createSocketPair, createWatch, type Carrier } from "./pipe.ts";
import { KObject, Moved, Principal, type Confinement } from "./objects.ts";
import { Answered, Remote } from "./remote.ts";
import { KernelLog, LEVEL } from "./klog.ts";

/** The Kernel module's own version: that of the interfaces it exports (`*modules`, `*rmensure`). */
export const KERNEL_VERSION = KERNEL_RELEASE;
/** Set by the page's build (`define` in packages/desktop/vite.config.ts): the number of commits the build was made from. */
declare const __OSSYS_BUILD__: string | undefined;
/** The version of OSSys as a whole without the build: what packages/image/root/sys/version holds. */
export const OSSYS_BASE_VERSION = "1.6.1";
/** The version of OSSys as a whole, which is what the user is shown (the Supervisor's title; /sys/version in the image says the
 * same): the base version and `_<n>`, n the number of commits it was built from (`git rev-list --count HEAD`); the base alone
 * where nothing says the build (Node tests). */
export const OSSYS_VERSION = typeof __OSSYS_BUILD__ === "string" && __OSSYS_BUILD__ ? `${OSSYS_BASE_VERSION}_${__OSSYS_BUILD__}` : OSSYS_BASE_VERSION;

/** Where a session's own pids begin (*sessionpids): boot's programs take those below. */
const SESSION_PIDS = 1000;
const PROCESS_ID = "ossys:kernel/process@0.7.0";
const MODULES_ID = "ossys:kernel/modules@0.7.0";
/** The Services module's administration interface: a grant for it lets a process run trusted *commands. */
const SERVICE_ADMIN = "ossys:system/service-admin";
const EVENTS_ID = "ossys:kernel/events@0.7.0";

/** Lets whatever else is waiting for the kernel's thread run (a task, not a microtask; no timer's delay). */
const turn = () => new Promise<void>((done) => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => { port1.close(); done(); };
  port2.postMessage(0);
});

/** How many compiled programs to keep. */
const COMPILED_CACHE = 32;
/** What a program must be granted to attach to another as its tracer (ptrace, `#attach`): a grant's name, and no interface. */
const ATTACH = "ossys:kernel/attach";
/** (`hash`: the SHA-256 of the program, as a string of 32 characters, one a byte; `confine`: the confined personality it is marked as.) */
interface Compiled { module: WebAssembly.Module; personality: Personality; memory?: ProcessInit["memory"]; hash?: string; confine?: string }
/** The personalities that answer a program's imports in its worker, by the import module that marks a program as theirs: only a release adds one. */
const IN_WORKER: [string, Personality][] = [["ossys", "posix"], ["ossys_node", "node"], ["wasi_snapshot_preview1", "wasi"]];

/** Which word of a process's call buffer holds its pending signals. */
export const SIGNAL_WORD = 4;
/** Bit 31 of the signal word: a real-time signal waits in the kernel's queue (take-high-signal). */
const RT_WAITING = 1 << 31;
/** How many real-time signals may wait for one process (Linux's RLIMIT_SIGPENDING is larger; sigqueue past it is EAGAIN). */
const RT_QUEUE_MOST = 1024;
/** A real-time signal's bit in the high sets. */
const highBit = (sig: number) => 1 << (sig - 33);
interface QueuedSignal { signal: number; pid: number; value: number; queued: boolean }
/** What a freeze takes of a process's entry as it is, and a thaw puts back (the rest is in `#stateOf`). */
const KEPT = [
  "ppid", "pgid", "sid", "name", "detached", "caught", "ignored", "blocked", "caughtHigh", "ignoredHigh", "blockedHigh", "noChildWait",
  "stopped", "stopSignal", "stopReported", "continuedUnreported", "started", "cpu", "childUser", "childSystem",
] as const;
/** Word 5 of the same header: the size of the process's memory in 64 KiB pages, kept up to date by its personality. */
export const MEMORY_WORD = 5;
// Words 6 and 7 are the process's own account of its processor time (packages/abi/src/ring.ts).

/** In place of a starting time: the call is part of another that is being timed; it is not being timed at present. */
const NESTED = -1;
const UNTIMED = -2;
/** A method's answer that it gave up waiting because its caller was interrupted ("intr", or the Wimp's and the kernel's "interrupted"). */
const cutShort = (r: unknown) => (r as { ok?: unknown } | null)?.ok === false && ((r as { error?: unknown }).error === "intr" || (r as { error?: unknown }).error === "interrupted");

/** How often the load average is brought up to date, as on Linux. */
const LOAD_INTERVAL_MS = 5000;
/** The periods the three load averages are taken over, in seconds. */
const LOAD_PERIODS = [60, 300, 900] as const;
const SIG = { INT: 2, QUIT: 3, KILL: 9, CHLD: 17, CONT: 18, STOP: 19, TSTP: 20, TTIN: 21, TTOU: 22, URG: 23, WINCH: 28 } as const;

/** Returned by an implementation that will never reply (the caller has ceased to exist). */
const NO_REPLY = Symbol("no reply");

const utf8 = new TextEncoder();

interface Method {
  /** The type an object must have for this method to apply: an interface id or a resource key. */
  owner: string;
  func: FuncDesc;
}

interface Loaded {
  manifest: ModuleManifest;
  /** The name it was loaded by, for RMReInit. Null for the kernel itself. */
  source: string | null;
  def: ModuleDefinition | null;
  /** And its arguments. */
  args?: string;
  instance: ModuleInstance;
  principal: Principal;
  services: Map<string, KObject>;
  /** A module in a worker of its own: ends the worker. */
  stop?: () => void;
  /** And the processor time that worker has spent answering calls, in microseconds. */
  cpu?: () => number;
}

interface Proc {
  pid: number;
  ppid: number;
  name: string;
  principal: Principal;
  status: KernelExitStatus | null;
  worker: { terminate(): void };
  endpoint: Endpoint;
  /** What it is running, kept for fork. `memory`: a program with threads, whose memory its first worker makes (shared). */
  program: { module: WebAssembly.Module; personality: Personality; args: string[]; env: [string, string][]; stdio: number[]; preopens: { name: string; handle: number }[]; memory?: ProcessInit["memory"]; hash?: string; refused?: string; attach?: boolean };
  /** Waiting on its child handle (a module that spawned it). */
  waiters: ((status: KernelExitStatus) => void)[];
  /** Its own `wait` calls, woken whenever one of its children ends. */
  childWaiters: (() => void)[];
  /** Nobody will wait for it, so it is removed from the table when it exits. */
  detached: boolean;
  /** Process group and session, for job control. */
  pgid: number;
  sid: number;
  /** Signal sets the process has reported (bit n-1 for signal n). */
  caught: number;
  ignored: number;
  blocked: number;
  /** SA_NOCLDWAIT: its children are forgotten when they end. */
  noChildWait: boolean;
  /** Who last sent it each signal (by number), for siginfo: a pid (0: the system) and sigqueue's value. */
  origins: Map<number, { pid: number; value: number; queued: boolean }>;
  /** The same sets for the real-time signals, 33 to 64 (bit n-33 for signal n). */
  caughtHigh: number;
  ignoredHigh: number;
  blockedHigh: number;
  /** Real-time signals waiting, in the order sent, each with its sender (made when first needed). */
  queue?: QueuedSignal[];
  /** Signals waiting to be handled, shared with the process's worker (word 4 of the call buffer). */
  signals: Int32Array;
  /** Stopped by a signal: its calls are held until SIGCONT. */
  stopped: boolean;
  stopSignal: number;
  /** Whether its parent has been told about the current stop. */
  stopReported: boolean;
  /** Continued after a stop, and its parent not yet told (waitid's WCONTINUED). */
  continuedUnreported: boolean;
  resume: (() => void)[];
  /** Memory images sent by its worker ahead of a fork call. */
  images: ForkImage[];
  /** Fork calls waiting for an image (with threads, each of a freeze's threads makes one). */
  imageWaiters: (() => void)[];
  /** When it began, in milliseconds since 1970. */
  started: number;
  /** Processor time in microseconds, as read from word 6 of its call buffer, with the wraps counted. */
  cpu: number;
  /** What word 6 held when it was last read. */
  cpuWord: number;
  /** The processor time last reported, which includes the stretch it is in the middle of. It never goes back. */
  cpuShown: number;
  /** Processor time of its children that have ended and been waited for, in microseconds. */
  childUser: number;
  childSystem: number;
  /** Its other threads, once it has started one; null for a process with one. */
  threads: Threads | null;
  /** The names its threads were given (`name-thread`), by thread id; exec forgets them. */
  names?: Map<number, string>;
  /** Being frozen: `done` takes its image (null: it ended first), `go` answers its fork call once released. */
  freezing?: { done: (image: ForkImage | null) => void; go: ((r: Result<number, KernelError>) => void)[]; refuse?: (why: string) => void } | null;
  /** A thawed process's threads' ids, for its personality's start-thread calls, in order (kernel 0.7.6). */
  thawTids?: number[];
  /** A process asks to trace this one (ptrace's attach, `#attach`), until its personality takes the request: who, and the handle it was given for it. */
  attach?: { pid: number; handle: number };
}

/**
 * The threads of a process beyond its first. The kernel knows a thread only as a worker with a
 * call buffer that calls as the process; masks, thread-directed signals and futexes are the
 * personality's.
 */
interface Threads {
  live: Map<number, Thread>;
  /** The program's shared memory, as the first thread's worker made it: a freeze copies it once every thread is at rest. */
  memory?: WebAssembly.Memory;
  /** What the process's workers have handed over for threads not yet started (by message, ahead of `start-thread`). */
  starts: unknown[];
  /** start-thread calls waiting for what they start (several threads may each be starting one). */
  waiters: (() => void)[];
  /** The first thread (whose worker is `Proc.worker`) has ended, by pthread_exit: the process goes on. */
  firstEnded: boolean;
  /** Processor time of threads that have ended, in microseconds, and the first thread's if it has. */
  endedCpu: number;
  firstCpu: number;
}
interface Thread { tid: number; worker: { terminate(): void }; endpoint: Endpoint; signals: Int32Array; started: number; cpu: number; cpuWord: number }

// (python-sci is the scientific Python; node the Node personality.)
const INTERPRETERS = new Set(["python", "python3", "python-sci", "qjs", "node", "bash", "sh", "dash"]);

/**
 * What a task is called in a task list, from its arguments: the program's name without its
 * directory; for a script, the script's name rather than its interpreter's; and for an
 * application's !Run (!Run.py, !Run.js, !Run) or the !RunImage its !Run runs, the application's name
 * ("/bin/python /apps/!Paint/!Run.py" and "/apps/!Edit/!RunImage" are "Paint" and "Edit").
 */
export function taskName(args: readonly string[]): string {
  const leaf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
  let path = args[0] ?? "";
  const script = args[1];
  if (INTERPRETERS.has(leaf(path)) && script && !script.startsWith("-")) path = script;
  const dir = leaf(path.slice(0, Math.max(0, path.lastIndexOf("/"))));
  if (/^!Run(Image)?(\.py|\.js)?$/.test(leaf(path)) && dir.startsWith("!") && dir.length > 1) return dir.slice(1);
  return leaf(path) || "?";
}

/**
 * The program a process's arguments name: the script for an interpreter, else the program itself. "" unless it is a
 * whole, plain path (no "." or ".."). For grants only a first guess, which `#identify` checks against the file loaded.
 */
export function programPath(args: readonly string[]): string {
  let path = args[0] ?? "";
  if (INTERPRETERS.has(path.slice(path.lastIndexOf("/") + 1)) && args[1] && !args[1].startsWith("-")) path = args[1];
  return plainPath(path);
}
/** Interpreters whose script a grant never covers: their variables (BASH_ENV, ENV) run other code before it. */
const SHELLS = new Set(["bash", "sh", "dash"]);
/**
 * Variables a program a grant covers is not given (ADR 0115), as Linux's secure mode drops LD_* for a setuid program:
 * those that make the dynamic loader, Python, Node or a shell run code other than the program's own.
 */
const UNSAFE_VARIABLE = /^(LD_|PYTHON|NODE_OPTIONS$|NODE_PATH$|BASH_ENV$|ENV$)/;
const plainPath = (path: string): string => {
  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path;
  return trimmed.startsWith("/") && !trimmed.split("/").slice(1).some((p) => p === "" || p === "." || p === "..") ? trimmed : "";
};

/** The longest command line, in bytes, that a process list carries (for /proc/<pid>/cmdline). */
const ARGS_CAP = 4096;

/** A command line cut to ARGS_CAP bytes: whole arguments while they fit, then the start of the one that does not. */
export function capArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  let used = 0;
  for (const arg of args) {
    const bytes = utf8.encode(arg).length + 1;
    if (used + bytes <= ARGS_CAP) { out.push(arg); used += bytes; continue; }
    // Cut at a character boundary, leaving room for the NUL that ends it.
    let cut = utf8.encode(arg).subarray(0, Math.max(0, ARGS_CAP - used - 1));
    while (cut.length > 0 && (cut[cut.length - 1]! & 0xc0) === 0x80) cut = cut.subarray(0, -1);
    const text = new TextDecoder("utf-8", { fatal: false }).decode(cut).replace(/\uFFFD$/, "");
    if (text) out.push(text);
    break;
  }
  return out;
}

/** A boot module that would not load, and why. */
export interface BootFailure { name: string; error: string }
export interface ProcessInfo { pid: number; ppid: number; name: string; running: boolean }

/** Whether an object of type `have` can stand in where `want` is expected (a newer compatible version can). */
function typeMatches(have: string, want: string): boolean {
  if (have === want) return true;
  const [hi, hr] = have.split("#");
  const [wi, wr] = want.split("#");
  return hr === wr && satisfies(hi!, wi!);
}

const fail = (status: Status, detail = ""): Reply => ({ status, payload: utf8.encode(detail) });

export class Kernel {
  readonly host: KernelHost;
  readonly #interfaces = new Map<string, InterfaceDesc>();
  readonly #methods: (Method | undefined)[] = [undefined];
  readonly #methodIds = new Map<string, number>();
  readonly #modules: Loaded[] = [];
  /** Modules killed, or boot modules that would not load: unplugged, as RISC OS said, until RMReInit loads them again. */
  readonly #unplugged = new Map<string, { info: KernelModuleInfo; source: string | null; def: ModuleDefinition | null; args: string }>();
  readonly #procs = new Map<number, Proc>();
  readonly #compiled = new Map<string, Promise<Result<Compiled, KernelError>>>();
  /** Programs on read-only filing systems that have been compiled: the file (device, inode, size, date) to its key in #compiled. */
  readonly #files = new Map<string, string>();
  readonly #self: Principal;
  readonly #core: KObject;
  #nextModuleId = 1;
  /** Lookup grants: privileged interfaces (modules' grantOnly exports, by base name), and the programs granted each. */
  readonly #privileged = new Set<string>();
  readonly #grantTable = new Map<string, Set<string>>();
  /** FileSwitch, as the kernel asks it where a granted program really is (looked up once, again if it is reloaded). */
  #fileswitch: { service: KObject; client: FsFileswitch } | undefined;
  #vars: { service: KObject; client: SystemEnv } | undefined;
  #pers: { service: KObject; client: SystemPersonalities } | undefined;
  /** Pid 1 is left unused: in kill's terms, -1 means every process, not process group 1. */
  #nextPid = 2;
  /** The bytes of programs read from a filing system that can be written (a memory volume's): a snapshot carries them. */
  readonly #bytes = new WeakMap<WebAssembly.Module, Uint8Array>();
  /** When the kernel started: on the clock every worker shares (milliseconds), and on its own. */
  #bootWall = performance.timeOrigin + performance.now();
  #bootAt = performance.now();
  /** What the kernel and its modules have said, for dmesg. */
  readonly messages = new KernelLog();
  /** Milliseconds spent carrying out calls, and how many calls are being carried out right now. */
  #busy = 0;
  #depth = 0;
  /** Microseconds of processor time every process there has been has used. */
  #userTotal = 0;
  /** Load averages over 1, 5 and 15 minutes, and what they were last worked out from. */
  readonly #loads = [0, 0, 0];
  #loadAt = performance.now();
  #loadUsed = 0;
  /**
   * For modules in workers of their own, in milliseconds: how long one has to start; how often it is
   * asked to say that it is there (three questions in a row unanswered and it has hung); and how long it must have run for
   * the kernel to load it again when it dies (one that dies sooner is left out, as a boot module that will not load is).
   */
  readonly moduleLimits = { startMs: 20_000, hungMs: 5000, settledMs: 10_000 };

  constructor(host: KernelHost) {
    this.host = host;
    const timer = setInterval(() => this.sampleLoad(), LOAD_INTERVAL_MS) as unknown as { unref?: () => void };
    // (Where there is such a thing: the timer alone does not keep a test runner alive.)
    timer.unref?.();
    // The core interface goes first so its methods get the fixed ids 1, 2, 3, ...
    this.#describe(builtinInterfaces[CORE_ID]!);
    for (const desc of Object.values(builtinInterfaces)) this.#describe(desc);

    this.#self = this.#principal(0, "kernel", "Kernel", "all");
    const manifest: ModuleManifest = {
      title: "Kernel", version: KERNEL_VERSION, kind: "js", entry: "", isolation: "kernel",
      exports: [CORE_ID, PROCESS_ID, MODULES_ID, EVENTS_ID], imports: [],
      commands: [
        { name: "modules", syntax: "*modules", help: "Lists the loaded modules and what each exports." },
        { name: "rmload", syntax: "*rmload <name>", help: "Loads a module.", trusted: true },
        { name: "rmkill", syntax: "*rmkill <title>", help: "Kills a module and revokes its handles.", trusted: true },
        { name: "rmreinit", syntax: "*rmreinit <title>", help: "Kills and reloads a module.", trusted: true },
        { name: "rmensure", syntax: "*rmensure <title> <version>", help: "Checks a module is loaded at a version or newer." },
        { name: "sessionpids", syntax: "*sessionpids [<pid>]", help: "From now on pids are given from 1000 up (or from <pid>, if higher): boot's programs keep those below, so a suspended session's processes find their pids free.", trusted: true },
        { name: "help", syntax: "*help [commands | <command>]", help: "Explains a command; \"help commands\" lists every command by module." },
      ],
    };
    const instance: ModuleInstance = {
      exports: { [CORE_ID]: this.#coreImpl(), [PROCESS_ID]: this.#processImpl(), [MODULES_ID]: this.#modulesImpl(), [EVENTS_ID]: this.#eventsImpl() },
      command: (name, tail, out) => this.#command(name, tail, out),
    };
    const kernel: Loaded = { manifest, source: null, def: null, instance, principal: this.#self, services: new Map() };
    for (const id of manifest.exports) {
      kernel.services.set(id, new KObject(this.#self, id, (instance.exports as Record<string, object>)[id]!, true));
    }
    this.#modules.push(kernel);
    this.#core = kernel.services.get(CORE_ID)!;
    this.#self.handles.set(0, this.#core);
    this.note("Kernel", `OSSys ${OSSYS_VERSION}, kernel ${KERNEL_VERSION}, ${host.cpus ?? 1} processors`, LEVEL.notice, true);
  }

  /**
   * Logs a line: into the kernel's ring (dmesg) and on to the host, as `source: text` (the kernel's
   * own lines without a source). `quiet`: the ring only (boot's milestones).
   */
  note(source: string, text: string, level: number = LEVEL.info, quiet = false): void {
    this.messages.add(source, level, text);
    if (!quiet) this.host.log(source === "Kernel" ? text : `${source}: ${text}`);
  }

  /**
   * Loads the boot modules in order, then announces startup. A module that will not load is
   * left out and the rest carry on (those that need it will fail in their turn): a broken
   * desktop must still leave a console to mend it from. Returns the ones that failed. A
   * module's arguments may be worked out from the failures so far, so that the last one
   * loaded (the Supervisor) can tell the user.
   */
  async boot(modules: readonly (string | readonly [name: string, args: string | ((failed: readonly BootFailure[]) => string)])[]): Promise<BootFailure[]> {
    const failed: BootFailure[] = [];
    for (const entry of modules) {
      const [name, args] = typeof entry === "string" ? [entry, ""] : entry;
      performance.mark(`ossys:load ${name}`);
      const r = await this.load(name, typeof args === "string" ? args : args(failed));
      performance.mark(`ossys:loaded ${name}`);
      if (r.ok) continue;
      this.note("Kernel", `boot: could not load module '${name}': ${r.error}`, LEVEL.warning);
      this.#unplugged.set(name.toLowerCase(), { info: { title: name, version: "", kind: "js", isolation: "", exports: [], commands: [] }, source: name, def: null, args: typeof args === "string" ? args : "" });
      failed.push({ name, error: r.error });
    }
    this.note("Kernel", `boot modules loaded${failed.length ? `, ${failed.length} left out` : ""}`, LEVEL.notice, true);
    await this.publish("ossys:system/startup", new Uint8Array());
    // Boot is over when the page has shown its first screen (at once where no page will say so): what must not be in its way starts then.
    void (this.host.display?.shown ?? Promise.resolve()).then(() => { this.note("Kernel", "boot over: the first screen is shown", LEVEL.notice, true); return this.publish("ossys:system/shown", new Uint8Array()); });
    performance.mark("ossys:boot done");
    return failed;
  }

  #principal(id: number, kind: Principal["kind"], name: string, grants: Principal["grants"]): Principal {
    const p = new Principal(id, kind, name, grants, (what, e) => this.note(name, `${what} failed: ${String(e)}`, LEVEL.err));
    if (kind !== "process") {
      p.client = new Client(this.#localConn(p), builtinInterfaces);
      p.client.exporter = (res, value) => p.add(new KObject(p, res, value));
    }
    if (id !== 0 || kind !== "kernel") p.handles.set(0, this.#core);
    return p;
  }

  /** How the kernel and in-kernel modules make calls: straight into dispatch, async only. */
  #localConn(p: Principal): Conn {
    return {
      call: () => { throw new Error("blocking calls are not possible inside the kernel worker; use the Async form"); },
      callAsync: async (methodId, handle, args) => (await this.dispatch(p, methodId, handle, args)) ?? new Promise<Reply>(() => {}),
    };
  }

  // ---- Interface registry -----------------------------------------------------------------

  #describe(desc: InterfaceDesc): void {
    if (this.#interfaces.has(desc.id)) return;
    this.#interfaces.set(desc.id, desc);
    const add = (owner: string, key: string, func: FuncDesc) => {
      this.#methodIds.set(`${desc.id}|${key}`, this.#methods.length);
      this.#methods.push({ owner, func });
    };
    for (const f of desc.funcs) add(desc.id, f.name, f);
    for (const [name, res] of Object.entries(desc.resources)) {
      for (const f of res.methods) add(res.key, `${name}.${f.name}`, f);
    }
  }

  /**
   * A method bound for a version of an interface the kernel does not describe: it is the method
   * of the oldest described version that satisfies it, as a lookup is (a program built for
   * 0.14.0 binds 0.15.0's; one built for a newer minor than is here is not found). Only at
   * bind, which every client does once per method: calls go by the id. (Not remembered under
   * the name asked for: any number of older patch levels would each be a new entry.)
   */
  #bindCompatible(iface: string, method: string): number | undefined {
    const found = [...this.#interfaces.keys()].filter((id) => satisfies(id, iface) && this.#methodIds.has(`${id}|${method}`))
      .sort(compareVersions).at(-1);
    return found === undefined ? undefined : this.#methodIds.get(`${found}|${method}`);
  }

  /** The newest loaded implementation satisfying `name`; among equals, the most recently loaded. */
  #resolve(name: string): KObject | null {
    let best: { id: string; obj: KObject } | null = null;
    for (const m of this.#modules) {
      for (const [id, obj] of m.services) {
        if (satisfies(id, name) && (!best || compareVersions(id, best.id) <= 0)) best = { id, obj };
      }
    }
    return best?.obj ?? null;
  }

  #granted(p: Principal, name: string): boolean {
    const base = parseId(name)?.base;
    if (!base) return false;
    // A privileged interface: only for a process whose program has been granted it.
    if (p.kind === "process" && this.#privileged.has(base)) return !p.confined && this.#holds(p, base);
    return p.grants === "all" || base === parseId(CORE_ID)!.base || p.grants.some((g) => parseId(g)?.base === base);
  }

  /**
   * Whether a process's program has been granted the interface `base`: by the program the kernel found it running when
   * it started (Principal.program, `#identify`), never by its arguments, which it chose.
   */
  #holds(p: Principal, base: string): boolean {
    return !!p.program && this.#covered(p.program, base);
  }

  /** Whether a grant (of `base`, or of anything) covers a whole, plain path. */
  #covered(path: string, base?: string): boolean {
    for (const [granted, bases] of this.#grantTable) {
      if ((base === undefined || bases.has(base)) && (path === granted || path.startsWith(granted === "/" ? "/" : `${granted}/`))) return true;
    }
    return false;
  }

  /**
   * The program a process about to start runs, for grants (ADR 0115): the path its arguments name (programPath) if a
   * grant covers it and, links followed, still does, and the file the kernel loaded (`file`, its device and inode) is
   * that path's own; for a script given to an interpreter, if the interpreter is named by its path in /bin or its bare
   * name and the file loaded is /bin's (then `args[0]` is made that path). Null
   * otherwise, asking nothing more of a path no grant covers. A shell's script is never one. `python`: the script's
   * interpreter is Python. (Once a start, when a grant could apply; lookups then compare only.)
   */
  async #identify(args: string[], file: string): Promise<{ program: string; python: boolean } | null> {
    const program = programPath(args);
    if (!program || !file || !this.#covered(program)) return null;
    const leaf = (args[0] ?? "").slice((args[0] ?? "").lastIndexOf("/") + 1);
    const script = program !== plainPath(args[0] ?? "");
    // (An interpreter named as /bin has it, or by its bare name, as a shell found it along PATH, which is then made /bin's:
    // Python finds its library from its own name, or along the caller's PATH for a bare one.)
    if (script && (SHELLS.has(leaf) || (args[0] !== leaf && args[0] !== `/bin/${leaf}`))) return null;
    const root = await this.#root();
    if (!root) return null;
    try {
      const real = await root.realPathAtAsync(program.slice(1));
      if (!real.ok || !this.#covered(real.value)) return null;
      const st = await root.statAtAsync(script ? `bin/${leaf}` : real.value.slice(1) || ".");
      if (!st.ok || `${st.value.dev}:${st.value.ino}` !== file) return null;
      if (script) args[0] = `/bin/${leaf}`;
      return { program: real.value, python: script && leaf.startsWith("python") };
    } catch {
      return null;
    } finally {
      void root.dropAsync().catch(() => {});
    }
  }

  /**
   * What a program a grant covers starts with: its environment without UNSAFE_VARIABLE, with Python's user
   * site-packages off and APP its own application's directory, by its real path.
   */
  #secureEnv(env: [string, string][], who: { program: string; python: boolean }): [string, string][] {
    // (A script's !RunImage.py or !Run.js is its application's as much.)
    const app = applicationDirectory(who.program.replace(/\.(py|js)$/, ""));
    return [...env.filter(([k]) => !UNSAFE_VARIABLE.test(k) && k !== "APP"), ...(who.python ? [["PYTHONNOUSERSITE", "1"] as [string, string]] : []), ...(app === null ? [] : [["APP", app] as [string, string]])];
  }

  /**
   * For exec and start-child: what a program a grant covers is started with (`who`; null: none is), a safe environment
   * and the real root as its "/" (`give` puts the root in its table, `drop` lets it go); null if there is no root.
   */
  async #secure(who: { program: string; python: boolean } | null, env: [string, string][], preopens: [string, number][]) {
    const none = { env, preopens, give: (() => {}) as (p: Proc) => void, drop: () => {} };
    if (!who) return none;
    const root = await this.#root();
    if (!root) return null;
    const h = (root as unknown as Stub).handle;
    return {
      env: this.#secureEnv(env, who), preopens: preopens.filter(([name]) => name !== "/"),
      give: (p: Proc) => {
        p.program.preopens.unshift({ name: "/", handle: p.principal.add(this.#self.handles.get(h)!) });
        this.#self.remove(h);
        p.principal.program = who.program;
      },
      drop: () => { this.#self.remove(h); },
    };
  }

  /** Who may run a trusted *command or change modules: the kernel, a module (the Supervisor's prompt is one), or a process granted the services administration interface. */
  async #trusted(caller?: Caller): Promise<boolean> {
    return !caller || caller.kind !== "process" || this.#holds(caller as Principal, SERVICE_ADMIN);
  }

  /** The root of the file tree, from FileSwitch (the caller drops it); null if there is none. */
  async #root(): Promise<FsDescriptor | null> {
    const service = this.#resolve("ossys:fs/fileswitch@0.3.0");
    if (!service) return null;
    if (this.#fileswitch?.service !== service) this.#fileswitch = { service, client: await this.#self.client!.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3.0") };
    const root = await this.#fileswitch.client.rootAsync();
    return root.ok ? root.value : null;
  }

  /**
   * A confined process's stand-in for a service: an object with only the methods its reach names, so a
   * method id used without binding finds nothing there; made once a confinement and service. Calls cost what they did.
   */
  #facade(c: Confinement, obj: KObject): KObject {
    if (c.facades.has(obj)) return c.facades.get(obj)!;
    const allow = c.methods.get(parseId(obj.type)?.base ?? "") ?? [];
    const rep = obj.rep as Record<string, (...a: unknown[]) => unknown>, methods: Record<string, unknown> = {};
    for (const f of this.#interfaces.get(obj.type)?.funcs ?? []) {
      const rule = allow.find((m) => m.replace(/[=@].*$/, "") === f.name), fn = rep[f.js];
      if (!rule || typeof fn !== "function") continue;
      const prefixes = rule.includes("=") ? rule.slice(rule.indexOf("=") + 1).split("|") : null;
      // "name@": the first argument is a name within the personality's own namespace; "name=a|b": only beginning so.
      methods[f.js] = rule.endsWith("@") ? (key: string, ...a: unknown[]) => fn.call(rep, `${c.name}\0${key}`, ...a)
        : (...a: unknown[]) => { if (prefixes && !prefixes.some((p) => String(a[0]).startsWith(p))) throw new Error(`${f.name}: not within ${c.name}'s reach`); return fn.call(rep, ...a); };
    }
    const made = new KObject(obj.owner, obj.type, methods, true);
    c.facades.set(obj, made);
    return made;
  }

  /**
   * A confined personality's reach, from the Personalities module; null, said why, if there is none to be had: then nothing of it starts.
   * Undefined where the user has not chosen to confine it (ADR 0138): its program then starts as any other does.
   */
  async #confinement(name: string): Promise<Confinement | null | undefined> {
    const r = await (await this.#personalities())?.confinementAsync(name).catch(() => undefined);
    if (r && !r.ok && r.error === "unconfined") return undefined;
    if (!r?.ok) { this.note("Kernel", `a program confined as '${name}' was refused: no such personality is described`, LEVEL.warning); return null; }
    const { interfaces, files, starts, commands } = r.value;
    return { name, files, grants: interfaces.map(([id]) => id), methods: new Map(interfaces.map(([id, m]) => [parseId(id)?.base ?? id, m])), starts: new Set(starts.map(([d, i]) => `${d}:${i}`)), commands: new Set(commands), facades: new WeakMap() };
  }

  // ---- Call dispatch ------------------------------------------------------------------------

  /**
   * System time. The kernel is one thread serving everyone, so it times itself: each call is
   * timed from its arrival to the point where its method returns or first waits for something,
   * and again from the method's answer to the reply. The time goes to the caller (its system
   * time) and to the kernel's total. A call made in the course of another is part of the
   * outer one. What a module does after waiting in the middle of a method, on its own timers,
   * or for the screen is not counted, so the total is a lower bound.
   */
  #enter(): number { return this.#depth++ === 0 ? performance.now() : NESTED; }
  #leave(caller: Principal, since: number): void {
    this.#depth--;
    if (since === NESTED) return;
    const ms = performance.now() - since;
    this.#busy += ms;
    caller.busy += ms;
  }

  /**
   * Performs one call on behalf of `caller`. Null means there is nobody left to reply to. `as`
   * is what the method is told the caller is: `caller` itself, except for the calls `first`
   * makes, which it must be able to abandon one by one.
   */
  async dispatch(caller: Principal, methodId: number, handle: number, args: Uint8Array, as?: Caller): Promise<Reply | null> {
    let since = this.#enter();
    try {
      const method = this.#methods[methodId];
      if (!method) return fail("no-such-method", `method id ${methodId}`);
      const obj = caller.handles.get(handle);
      if (!obj) return fail("bad-handle", `handle ${handle}`);
      if (obj.revoked) return fail("revoked");
      if (!typeMatches(obj.type, method.owner)) return fail("wrong-type", `handle ${handle} is ${obj.type}, not ${method.owner}`);
      const fn = (obj.rep as Record<string, unknown>)[method.func.js];
      if (typeof fn !== "function") return fail("no-such-method", `${obj.type} does not implement ${method.func.name}`);

      // Handles in the arguments are placed in the callee's table and handed over as stubs.
      const callee = obj.owner;
      const placed: { n: number; obj: KObject; lent: boolean }[] = [];
      const place = (lent: boolean) => (res: string, n: number): Stub => {
        const o = caller.handles.get(n);
        if (!o || n === 0) throw new CodecError(`argument handle ${n} is not open`);
        if (!typeMatches(o.type, res)) throw new CodecError(`argument handle ${n} is ${o.type}, not ${res}`);
        const at = callee.add(o);
        placed.push({ n: at, obj: o, lent });
        if (!lent) caller.remove(n);
        return callee.client.wrap(res, at);
      };
      const source: HandleSource = { own: place(false), borrow: place(true) };
      const unplace = (all: boolean) => {
        for (const p of placed) if ((all || p.lent) && callee.handles.get(p.n) === p.obj) callee.remove(p.n);
      };

      let values: unknown[];
      try {
        const r = new Reader(args);
        values = method.func.params.map((t) => decode(t, r, source));
        if (!r.done) throw new CodecError("trailing bytes after the arguments");
      } catch (e) {
        unplace(true);
        return fail("bad-message", e instanceof Error ? e.message : String(e));
      }

      let result: unknown;
      /** A wait cut short for a freeze: how long it had waited, else -1. */
      let cut = -1;
      try {
        result = (fn as (...a: unknown[]) => unknown).call(obj.rep, ...values, as ?? caller);
        // A method that answers at once is timed in one piece; one that has to wait is not
        // timed while it does.
        if (typeof (result as { then?: unknown } | null | undefined)?.then === "function") {
          const from = since;
          this.#leave(caller, since);
          since = UNTIMED;
          result = await result;
          since = this.#enter();
          // A wait cut short for a freeze: "signalled", with how long it had waited, then the method's own
          // answer; the program takes the freeze at a system call and makes the call again, for what was left of its time
          // (the personality's own calls read the answer as it is, packages/abi/src/client.ts).
          if (caller.freezing && cutShort(result)) cut = from >= 0 ? Math.round(performance.now() - from) : 0;
        }
      } catch (e) {
        // (A module in a worker of its own answered so itself, and has logged why.)
        if (e instanceof Answered) return e.reply;
        this.note(callee.name, `${method.func.name} threw: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`, LEVEL.err);
        return fail("fault", e instanceof Error ? e.message : String(e));
      } finally {
        unplace(false);
      }
      if (result === NO_REPLY || caller.dead) return null;
      if (obj.revoked) return fail("revoked");
      if (!method.func.result) return { status: "ok", payload: new Uint8Array() };

      // Handles in the result move into the caller's table.
      const sink: HandleSink = {
        own: (res, v) => {
          if (v instanceof KObject) return caller.add(v);
          if (v instanceof Moved) { const n = caller.add(v.obj); v.obj.refs--; return n; }
          if (v instanceof Stub) {
            const o = v.client === callee.client && !v.gone ? callee.handles.get(v.handle) : undefined;
            if (!o) throw new CodecError("returned a handle the module does not hold");
            const n = caller.add(o);
            v.gone = true;
            callee.remove(v.handle);
            return n;
          }
          if (v === null || typeof v !== "object") throw new CodecError(`expected a ${res} object`);
          return caller.add(new KObject(callee, res, v));
        },
        borrow: () => { throw new CodecError("a result cannot contain a borrowed handle"); },
      };
      try {
        const w = new Writer();
        if (cut >= 0) w.u32(cut);
        encode(method.func.result, result, w, sink);
        return { status: cut < 0 ? "ok" : "signalled", payload: w.finish() };
      } catch (e) {
        this.note(callee.name, `${method.func.name} returned a bad value: ${String(e)}`, LEVEL.err);
        return fail("fault", `bad return value: ${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      if (since !== UNTIMED) this.#leave(caller, since);
    }
  }

  /**
   * Handles sent through a socket pair (SCM_RIGHTS). A handle lent to `send-with` is in the
   * kernel's table for the length of the call: the pair takes a reference on its object, which
   * the reader's new handle takes over (Moved), or which is let go if it is never read.
   */
  readonly #carrier: Carrier = {
    hold: (handles) => handles.map((h) => {
      const o = this.#self.handles.get((h as unknown as Stub).handle);
      if (!o) throw new CodecError("a handle to send is not open");
      o.refs++;
      return o;
    }),
    release: (held) => { for (const o of held) this.#self.release(o as KObject); },
    give: (held) => held.map((o) => new Moved(o as KObject) as unknown as FsDescriptor),
  };

  #coreImpl(): KernelCoreImpl {
    return {
      lookup: (name, caller) => {
        if (!this.#granted(caller as Principal, name)) return err("denied" as const);
        const obj = this.#resolve(name);
        // The kernel may return the object itself; dispatch adds it to the caller's table. (A confined process, its stand-in.)
        return obj ? ok(((caller as Principal).confined ? this.#facade((caller as Principal).confined!, obj) : obj) as never) : err("not-found" as const);
      },
      bind: (iface, method, caller) => {
        // A confined process binds only the functions its reach names; a resource's methods, of what it holds, are its own.
        const allow = (caller as Principal).confined?.methods.get(parseId(iface)?.base ?? "");
        if ((caller as Principal).confined && !method.includes(".") && !allow?.some((m) => m.replace(/[=@].*$/, "") === method)) return err("denied");
        const id = this.#methodIds.get(`${iface}|${method}`) ?? this.#bindCompatible(iface, method);
        return id === undefined ? err("not-found") : ok(id);
      },
      close: (handle, caller) => (caller as Principal).close(handle),
      exit: (code, caller) => {
        const proc = caller.kind === "process" ? this.#procs.get(caller.id) : undefined;
        if (!proc) throw new Error("only a process can exit");
        this.#exit(proc, { code, signal: 0 });
        return NO_REPLY as never;
      },
      first: (calls, timeoutMs, caller) => this.#first(caller as Principal, calls, timeoutMs),
      all: async (calls, caller) => {
        const replies = await Promise.all(calls.map((c) => this.dispatch(caller as Principal, c.method, c.handle, c.args)));
        return replies.map((r, index) => ({ index, status: STATUS.indexOf(r?.status ?? "fault"), payload: r?.payload ?? new Uint8Array() }));
      },
    };
  }

  /**
   * core.first: the wait on several things. Each call is dispatched as the caller,
   * but the method is handed a caller of its own, whose interrupt abandons that call alone;
   * the first answer ends the rest that way, as do the timeout, a signal and the caller's end.
   */
  #first(p: Principal, calls: KernelCall[], timeoutMs: number): Promise<Result<KernelAnswer | undefined, KernelError>> {
    const proc = p.kind === "process" ? this.#procs.get(p.id) : undefined;
    // A signal that is already waiting to be handled ends the wait before it begins.
    if (proc && Atomics.load(proc.signals, SIGNAL_WORD) & proc.caught & ~proc.blocked) return Promise.resolve(err("interrupted"));
    return new Promise((resolve) => {
      const stops = new Set<() => void>();
      const each: Caller = { id: p.id, kind: p.kind, name: p.name, confined: p.confined, personality: p.personality, program: p.program, onInterrupt: (stop) => { stops.add(stop); return () => { stops.delete(stop); }; } };
      let timer: ReturnType<typeof setTimeout> | undefined;
      let done = false;
      const finish = (r: Result<KernelAnswer | undefined, KernelError>) => {
        if (done) return;
        done = true;
        forget();
        if (timer !== undefined) clearTimeout(timer);
        for (const stop of [...stops]) stop();
        stops.clear();
        resolve(r);
      };
      const forget = p.onInterrupt(() => finish(err("interrupted")));
      if (timeoutMs >= 0) timer = setTimeout(() => finish(ok(undefined)), timeoutMs);
      calls.forEach((c, index) => {
        void this.dispatch(p, c.method, c.handle, c.args, each).then((reply) => {
          if (reply) finish(ok({ index, status: STATUS.indexOf(reply.status), payload: reply.payload }));
        });
      });
    });
  }

  // ---- Module manager -----------------------------------------------------------------------

  #find(title: string): Loaded | undefined {
    return this.#modules.find((m) => m.manifest.title.toLowerCase() === title.toLowerCase());
  }

  #info(m: Loaded): KernelModuleInfo {
    const { title, version, kind, isolation, exports } = m.manifest;
    return { title, version, kind, isolation, exports: [...exports], commands: (m.manifest.commands ?? []).map((c) => c.name) };
  }

  /** RMLoad. */
  async load(name: string, args = ""): Promise<Result<KernelModuleInfo, KernelError>> {
    let def: ModuleDefinition | null;
    try {
      def = await this.host.loadModule(name);
    } catch (e) {
      this.note("Kernel", `RMLoad ${name}: ${String(e)}`, LEVEL.err);
      return err("failed");
    }
    return def ? this.install(def, name, args) : err("not-found");
  }

  /** Initialises a module from its definition and registers what it exports. */
  async install(def: ModuleDefinition, source: string | null = null, args = ""): Promise<Result<KernelModuleInfo, KernelError>> {
    const m = def.manifest;
    const bad = (why: string, error: KernelError) => {
      this.note("Kernel", `module ${m?.title ?? "?"}: ${why}`, LEVEL.err);
      return err(error);
    };
    if (!m || typeof m.title !== "string" || !/^\d+\.\d+\.\d+$/.test(m.version ?? "")) return bad("manifest needs a title and an x.y.z version", "invalid");
    if (m.kind !== "js") return bad(`kind '${m.kind}' is not supported yet`, "unsupported");
    if (m.isolation !== "kernel" && (m.isolation !== "worker" || !this.host.startModule || source === null)) return bad(`isolation '${m.isolation}' is not possible here`, "unsupported");
    if (this.#find(m.title)) return bad("a module with this title is already loaded", "exists");
    for (const id of m.exports) if (!this.#interfaces.has(id)) return bad(`exports unknown interface ${id}`, "invalid");
    for (const id of m.imports) if (!this.#resolve(id)) return bad(`needs ${id}, which no loaded module provides`, "not-found");
    if ((m.grantOnly ?? []).some((id) => !m.exports.includes(id))) return bad("grantOnly names an interface it does not export", "invalid");

    // (A checkpoint module puts back whatever a process held: it may look up any interface.)
    const principal = this.#principal(this.#nextModuleId++, "module", m.title, m.checkpoint && m.isolation === "kernel" ? "all" : [...m.imports, ...(m.optional ?? [])]);
    const ctx: ModuleContext = {
      lookup: (name) => principal.client.lookupAsync(name),
      client: principal.client,
      grant: (program, iface) => this.grant(program, iface),
      grants: () => [...this.#grantTable].flatMap(([program, bases]) => [...bases].map((b): [string, string] => [program, b])),
      ungrant: (program, iface) => this.ungrant(program, iface),
      fifo: createFifo,
      host: this.host,
      log: (message, level) => this.note(m.title, message, level),
      ...(m.checkpoint && m.isolation === "kernel" ? { checkpoint: this.#checkpoint(principal) } : {}),
    };
    let instance: ModuleInstance;
    // In a worker of its own, the module is initialised there and its calls come in as a process's do, made as itself.
    const remote = m.isolation === "worker" ? new Remote(this.host, source!, args, principal, (...call) => this.dispatch(principal, ...call), this.moduleLimits, ctx) : null;
    const since = performance.now();
    try {
      instance = await (remote ? remote.ready : def.init(ctx, args));
    } catch (e) {
      if (remote) principal.revokeAll();
      principal.closeAll();
      return bad(`init failed: ${e instanceof Error ? e.message : String(e)}`, "failed");
    }
    const loaded: Loaded = { manifest: m, source, def, args, instance, principal, services: new Map(), stop: remote ? () => remote.stop() : undefined, cpu: remote ? () => remote.cpu() : undefined };
    for (const id of m.exports) {
      const impl = (instance.exports as Record<string, object> | undefined)?.[id];
      if (!impl) {
        principal.revokeAll();
        principal.closeAll();
        remote?.stop();
        return bad(`init did not return an implementation of ${id}`, "invalid");
      }
      loaded.services.set(id, new KObject(principal, id, impl, true));
    }
    this.#modules.push(loaded);
    this.#unplugged.delete(m.title.toLowerCase());
    if (source !== null) this.#unplugged.delete(source.toLowerCase());
    // Its worker died or hung: what it implemented is revoked at once (callers are answered `revoked`, none waits),
    // it is killed as RMKill would, and loaded afresh unless it had only just been loaded.
    if (remote) remote.onDeath = (why) => {
      this.note("Kernel", `module ${m.title}: ${why}; its worker is ended`, LEVEL.err);
      principal.revokeAll();
      const again = source !== null && performance.now() - since >= this.moduleLimits.settledMs;
      void this.kill(m.title).then((killed) => (killed.ok && again ? this.load(source, args) : undefined));
    };
    for (const id of m.grantOnly ?? []) this.#privileged.add(parseId(id)!.base);
    this.note("Kernel", `loaded ${m.title} ${m.version}${remote ? " (in a worker of its own)" : ""}`, LEVEL.info, true);
    return ok(this.#info(loaded));
  }

  /** Lets processes running `program` (a whole path; a directory covers what is in it) look up the privileged interface `iface`. */
  grant(program: string, iface: string): boolean {
    const path = plainPath(program);
    const base = parseId(iface)?.base;
    if (!path || !base) return false;
    const bases = this.#grantTable.get(path) ?? new Set<string>();
    this.#grantTable.set(path, bases.add(base));
    return true;
  }

  /** Takes a grant away. Handles already looked up stay, as an open file stays when its mode changes. */
  ungrant(program: string, iface: string): boolean {
    const path = plainPath(program);
    const bases = this.#grantTable.get(path);
    if (!bases?.delete(parseId(iface)?.base ?? "")) return false;
    if (bases.size === 0) this.#grantTable.delete(path);
    return true;
  }

  /** RMKill. */
  async kill(title: string): Promise<Result<void, KernelError>> {
    const m = this.#find(title);
    if (!m) return err("not-found");
    if (m.principal === this.#self) return err("denied");
    this.#modules.splice(this.#modules.indexOf(m), 1);
    this.note("Kernel", `killing ${m.manifest.title}`, LEVEL.info, true);
    this.#unplugged.set(m.manifest.title.toLowerCase(), { info: this.#info(m), source: m.source, def: m.def, args: m.args ?? "" });
    try {
      await m.instance.final?.();
    } catch (e) {
      this.note(m.manifest.title, `final failed: ${String(e)}`, LEVEL.err);
    }
    m.principal.revokeAll();
    m.principal.dead = true;
    m.principal.closeAll();
    // (What its worker used stays in the kernel level's total, which must not go back.)
    this.#busy += (m.cpu?.() ?? 0) / 1000;
    m.stop?.();
    return ok(undefined);
  }

  /** RMReInit. */
  async reinit(title: string): Promise<Result<KernelModuleInfo, KernelError>> {
    const m = this.#find(title) ?? this.#unplugged.get(title.toLowerCase());
    if (!m) return err("not-found");
    if (!("principal" in m)) return m.source !== null ? this.load(m.source, m.args) : m.def ? this.install(m.def, null, m.args) : err("denied");
    if (!m.def) return err("denied");
    const killed = await this.kill(title);
    if (!killed.ok) return killed;
    return m.source !== null ? this.load(m.source) : this.install(m.def);
  }

  /** RMEnsure. */
  ensure(title: string, version: string): Result<void, KernelError> {
    const m = this.#find(title);
    if (!m) return err("not-found");
    const want = parseId(`x:x/x@${version}`)?.version;
    const have = parseId(`x:x/x@${m.manifest.version}`)!.version!;
    if (!want) return err("invalid");
    const cmp = have[0] - want[0] || have[1] - want[1] || have[2] - want[2];
    return cmp >= 0 ? ok(undefined) : err("failed");
  }

  enumerate(): KernelModuleInfo[] { return this.#modules.map((m) => this.#info(m)); }
  unplugged(): KernelModuleInfo[] { return [...this.#unplugged.values()].map((u) => u.info); }

  /** An interface the kernel knows, described for people. */
  describe(id: string): Result<string[], KernelError> {
    const desc = this.#interfaces.get(id);
    return desc ? ok(describeInterface(desc)) : err("not-found");
  }

  /** Runs a *command. `not-found` if no loaded module has it in its command table. */
  async runCommand(line: string, out: CommandOutput, caller?: Caller): Promise<Result<number, KernelError>> {
    const text = line.trim().replace(/^\*+\s*/, "");
    const name = text.split(/\s+/, 1)[0] ?? "";
    if (!name) return ok(0);
    for (const m of this.#modules) {
      const cmd = m.manifest.commands?.find((c) => c.name.toLowerCase() === name.toLowerCase());
      if (!cmd || !m.instance.command) continue;
      if ((cmd.trusted && !(await this.#trusted(caller))) || ((caller as Principal | undefined)?.confined && !(caller as Principal).confined!.commands.has(cmd.name))) return err("denied");
      try {
        return ok(await m.instance.command(cmd.name, text.slice(name.length).trim(), out, (caller as Principal | undefined)?.confined?.name));
      } catch (e) {
        await out.write(`${cmd.name}: ${e instanceof Error ? e.message : String(e)}\n`);
        return ok(1);
      }
    }
    return err("not-found");
  }

  #modulesImpl(): KernelModulesImpl {
    return {
      load: async (name, caller) => ((await this.#trusted(caller)) ? this.load(name) : err("denied")),
      kill: async (title, caller) => ((await this.#trusted(caller)) ? this.kill(title) : err("denied")),
      reinit: async (title, caller) => ((await this.#trusted(caller)) ? this.reinit(title) : err("denied")),
      ensure: (title, version) => this.ensure(title, version),
      enumerate: () => this.enumerate(),
      areas: () => this.areas(),
      unplugged: () => this.unplugged(),
      describe: (id) => this.describe(id),
      messages: (after) => this.messages.since(after),
      runCommand: (line, out, caller) => this.runCommand(line, { write: async (text) => { await out.writeAsync(utf8.encode(text)); } }, caller),
    };
  }

  async #command(name: string, tail: string, out: CommandOutput): Promise<number> {
    const report = async (what: string, r: Result<unknown, KernelError>, messages: Partial<Record<KernelError, string>>) => {
      if (r.ok) return 0;
      await out.write(`${messages[r.error] ?? `${what} failed (${r.error})`}\n`);
      return 1;
    };
    const arg = tail.split(/\s+/)[0] ?? "";
    switch (name) {
      case "modules": {
        const rows = this.enumerate();
        const width = Math.max(5, ...[...rows, ...this.unplugged()].map((r) => r.title.length));
        // ("Runs in": the kernel's worker, or a worker of its own.)
        await out.write(`No. ${"Title".padEnd(width)}  Version  Runs in  Exports\n`);
        for (const [i, r] of rows.entries()) {
          await out.write(`${String(i + 1).padStart(3)} ${r.title.padEnd(width)}  ${r.version.padEnd(7)}  ${r.isolation.padEnd(7)}  ${r.exports.join(", ") || "-"}\n`);
        }
        // Those killed (or that would not load at boot) are listed too, as RISC OS listed unplugged modules: *rmreinit brings one back.
        for (const r of this.unplugged()) await out.write(`    ${r.title.padEnd(width)}  ${(r.version || "-").padEnd(7)}  Unplugged (*rmreinit ${r.title})\n`);
        return 0;
      }
      case "rmload":
        if (!arg) { await out.write("Syntax: *rmload <name>\n"); return 1; }
        return report("rmload", await this.load(arg, tail.slice(arg.length).trim()), {
          "not-found": `Module '${arg}' not found`, exists: `Module '${arg}' is already loaded`,
        });
      case "rmkill":
        if (!arg) { await out.write("Syntax: *rmkill <title>\n"); return 1; }
        return report("rmkill", await this.kill(arg), { "not-found": `Module '${arg}' is not loaded`, denied: "The kernel cannot be killed" });
      case "rmreinit":
        if (!arg) { await out.write("Syntax: *rmreinit <title>\n"); return 1; }
        return report("rmreinit", await this.reinit(arg), { "not-found": `Module '${arg}' is not loaded`, denied: "The kernel cannot be reinitialised" });
      case "rmensure": {
        const [title = "", version = "0.0.0"] = tail.split(/\s+/);
        if (!title) { await out.write("Syntax: *rmensure <title> <version>\n"); return 1; }
        return report("rmensure", this.ensure(title, version), {
          "not-found": `Module '${title}' is not loaded`, failed: `Module '${title}' is older than ${version}`, invalid: `'${version}' is not a version`,
        });
      }
      case "sessionpids": {
        const from = Math.max(SESSION_PIDS, Number(arg) || 0);
        if (!(from < 2 ** 30)) { await out.write("Syntax: *sessionpids [<pid>]\n"); return 1; }
        if (this.#nextPid < from) this.#nextPid = from;
        return 0;
      }
      case "help": {
        const all = this.#modules.flatMap((m) => (m.manifest.commands ?? []).map((c) => ({ ...c, module: m.manifest.title })));
        if (!arg) {
          await out.write("help commands   lists every command, module by module\nhelp <command>  explains one command\nAnything else is run as a program from /bin.\n");
          return 0;
        }
        if (arg.toLowerCase() === "commands") {
          for (const m of this.#modules) {
            const names = (m.manifest.commands ?? []).map((c) => c.name);
            if (names.length > 0) await out.write(`${m.manifest.title}: ${names.join(", ")}\n`);
          }
          return 0;
        }
        const c = all.find((x) => x.name.toLowerCase() === arg.replace(/^\*/, "").toLowerCase());
        if (!c) { await out.write(`No help on '${arg}'\n`); return 1; }
        await out.write(`${c.help}\nSyntax: ${c.syntax}\nModule: ${c.module}\n`);
        return 0;
      }
    }
    return 1;
  }

  // ---- Event bus ----------------------------------------------------------------------------

  /** Delivers an event to subscribers in load order. True if one of them claimed it. */
  async publish(topic: string, payload: Uint8Array): Promise<boolean> {
    for (const m of [...this.#modules]) {
      if (!m.manifest.events?.includes(topic) || !m.instance.event) continue;
      try {
        if ((await m.instance.event(topic, payload)) === true) return true;
      } catch (e) {
        this.note(m.manifest.title, `event ${topic} failed: ${String(e)}`, LEVEL.err);
      }
    }
    return false;
  }

  #eventsImpl(): KernelEventsImpl {
    return { publish: (topic, payload) => this.publish(topic, payload) };
  }

  // ---- Processes ----------------------------------------------------------------------------

  /** The memory areas modules report (and the kernel's own cache of compiled programs' sources). */
  async areas(): Promise<{ module: string; name: string; bytes: bigint }[]> {
    const out: { module: string; name: string; bytes: bigint }[] = [];
    for (const m of this.#modules) {
      if (!m.instance.areas) continue;
      try {
        for (const a of await m.instance.areas()) out.push({ module: m.manifest.title, name: a.name, bytes: BigInt(Math.max(0, Math.round(a.bytes))) });
      } catch (e) {
        this.note(m.manifest.title, `areas failed: ${String(e)}`, LEVEL.err);
      }
    }
    return out;
  }

  /**
   * The processor time a process has used, in microseconds. It is the process's own count
   * (word 6 of its call buffer) plus, if it is running now, the time since it began to (word
   * 7): a program that computes for a long while without a call is still seen to be busy.
   */
  #user(p: Proc): number {
    if (p.status || !p.signals) return p.cpuShown;
    let now = p.threads?.firstEnded ? p.threads.firstCpu : this.#tally(p);
    // A process with threads: theirs too, those still running and those that have ended.
    if (p.threads) {
      now += p.threads.endedCpu;
      for (const t of p.threads.live.values()) now += this.#tally(t);
    }
    if (now > p.cpuShown) {
      this.#userTotal += now - p.cpuShown;
      p.cpuShown = now;
    }
    return p.cpuShown;
  }

  /** One worker's account (words 6 and 7 of its call buffer), with its wraps counted and, if it is running now, the time since it began to. */
  #tally(w: { signals: Int32Array; cpu: number; cpuWord: number; started: number }): number {
    const word = Atomics.load(w.signals, CPU_WORD);
    const running = Atomics.load(w.signals, RUN_WORD) >>> 0;
    // (Read at least every 35 minutes, by the load average's timer, so a wrap is not missed.)
    const more = (word - w.cpuWord) | 0;
    if (more > 0) { w.cpu += more; w.cpuWord = word; }
    let now = w.cpu;
    if (running !== 0) {
      // Workers' clocks agree only to a millisecond or so, hence the limits.
      const stretch = (runStamp() - running) | 0;
      if (stretch > 0) now += Math.min(stretch, Math.max(0, Date.now() - w.started) * 1000);
    }
    return now;
  }

  /**
   * Brings the load averages up to date; a timer does this every five seconds. The load is
   * the average number of busy threads: the processor time all processes used in the interval,
   * plus the kernel's own, over the length of the interval. Each average is damped
   * exponentially over its period, as on Linux. (Linux counts runnable tasks at an instant;
   * here the time used is known exactly, so that is what is averaged.)
   */
  sampleLoad(): void {
    const at = performance.now();
    const seconds = (at - this.#loadAt) / 1000;
    if (seconds <= 0) return;
    for (const p of this.#procs.values()) this.#user(p);
    const used = this.#userTotal / 1e6 + this.#kernelMs() / 1000;
    const busy = Math.max(0, used - this.#loadUsed) / seconds;
    this.#loadAt = at;
    this.#loadUsed = used;
    LOAD_PERIODS.forEach((period, i) => {
      const keep = Math.exp(-seconds / period);
      this.#loads[i] = this.#loads[i]! * keep + busy * (1 - keep);
    });
  }

  /** Milliseconds the kernel level has spent carrying out calls: the kernel's worker, and the workers of modules that have their own. */
  #kernelMs(): number {
    return this.#modules.reduce((ms, m) => ms + (m.cpu?.() ?? 0) / 1000, this.#busy);
  }

  /** The system's own figures: see `system-stats` in kernel.wit. */
  stats(): { bootTime: bigint; uptime: bigint; kernelTime: bigint; userTime: bigint; load: [number, number, number]; processes: number; memory: bigint; lastPid: number } {
    let processes = 0, pages = 0;
    for (const p of this.#procs.values()) {
      if (p.status) continue;
      processes++;
      this.#user(p);
      if (p.signals) pages += Atomics.load(p.signals, MEMORY_WORD);
    }
    const micros = (n: number) => BigInt(Math.max(0, Math.round(n)));
    return {
      bootTime: BigInt(Math.round(Date.now() - (performance.now() - this.#bootAt))),
      uptime: micros((performance.now() - this.#bootAt) * 1000),
      kernelTime: micros(this.#kernelMs() * 1000), userTime: micros(this.#userTotal),
      load: this.#loads.map((l) => Math.min(0xffffffff, Math.round(l * 65536))) as [number, number, number],
      processes, memory: BigInt(pages) * 65536n, lastPid: this.#nextPid - 1,
    };
  }

  processes(): ProcessInfo[] {
    return [...this.#procs.values()].map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name, running: p.status === null }));
  }

  #processImpl(): KernelProcessImpl {
    const self = (caller: unknown): Proc | undefined => {
      const p = caller as Principal;
      return p.kind === "process" ? this.#procs.get(p.id) : undefined;
    };
    // A confined process sees only the processes of its own confinement: of its own entry into the personality, which they all share.
    const sees = (caller: unknown, p: Proc | undefined) => (!(caller as Principal).confined || p?.principal.confined === (caller as Principal).confined ? p : undefined);
    return {
      list: (caller) => [...this.#procs.values()].filter((p) => p.status === null && sees(caller, p)).map((p) => ({
        pid: p.pid, ppid: p.ppid, name: taskName(p.program.args.length > 0 ? p.program.args : [p.name]), stopped: p.stopped === true,
        memory: p.signals ? BigInt(Atomics.load(p.signals, MEMORY_WORD)) * 65536n : 0n,
        userTime: BigInt(Math.round(this.#user(p))), systemTime: BigInt(Math.round(p.principal.busy * 1000)), started: BigInt(p.started),
        group: p.pgid, session: p.sid, running: this.#running(p), args: capArgs(p.program.args),
        threads: p.threads ? p.threads.live.size + (p.threads.firstEnded ? 0 : 1) : 1,
      })),
      times: (caller) => {
        const p = self(caller);
        const micros = (n: number) => BigInt(Math.round(n));
        if (!p) return { user: 0n, system: micros((caller as Principal).busy * 1000), childrenUser: 0n, childrenSystem: 0n };
        return { user: micros(this.#user(p)), system: micros(p.principal.busy * 1000), childrenUser: micros(p.childUser), childrenSystem: micros(p.childSystem) };
      },
      stats: () => this.stats(),
      spawn: (image, args, env, stdio, preopens, caller) => this.#spawn(image, args, env, stdio, preopens, caller as Principal),
      start: (path, args, env, cwd, stdio, preopens, options, caller) => this.#startPath(path, args, env, cwd, stdio, preopens, options, caller as Principal),
      fork: (caller) => { const p = self(caller); return p ? this.#fork(p) : err("denied"); },
      startThread: (caller) => { const p = self(caller); return p ? this.#startThread(p) : err("denied"); },
      endThread: (tid, caller) => { const p = self(caller); if (p) this.#endThread(p, tid); },
      wake: (caller) => { if (self(caller)) (caller as Principal).interrupt(); },
      exec: (exe, args, env, stdio, preopens, state, caller) => { const p = self(caller); return p ? this.#exec(p, exe, args, env, stdio, preopens, state) : err("denied"); },
      startChild: (exe, args, env, stdio, preopens, handles, state, options, caller) => { const p = self(caller); return p ? this.#startChild(p, exe, args, env, stdio, preopens, handles, state, options) : err("denied"); },
      wait: (pid, nohang, stopped, caller) => {
        const p = self(caller);
        return p ? this.#wait(p, pid, (nohang ? KernelWaitOptions.nohang : 0) | KernelWaitOptions.exited | (stopped ? KernelWaitOptions.stopped : 0)) : err("denied");
      },
      waitFor: (pid, options, caller) => {
        const p = self(caller);
        if (!p) return err("denied");
        return options & (KernelWaitOptions.exited | KernelWaitOptions.stopped | KernelWaitOptions.continued) ? this.#wait(p, pid, options) : err("invalid");
      },
      kill: (pid, signal, caller) => this.signal(pid, signal, self(caller)),
      queueSignal: (pid, signal, value, caller) => (signal === 32 ? this.#attach(self(caller), pid, value) : pid > 0 ? this.signal(pid, signal, self(caller), value) : err("invalid")),
      signalOrigin: (signal, caller) => self(caller)?.origins.get(signal),
      setNoChildWait: (on, caller) => { const p = self(caller); if (p) p.noChildWait = on; },
      terminalAccess: (pid, foreground, signal) => this.#terminalAccess(pid, foreground, signal),
      setSignals: (caught, ignored, blocked, caller) => {
        const p = self(caller);
        if (!p) return;
        // (Bit 31, signal 32's, is the kernel's: real-time signals are waiting. It is always "caught".)
        caught |= RT_WAITING; ignored &= ~RT_WAITING; blocked &= ~RT_WAITING;
        const unblocked = p.blocked & ~blocked;
        p.caught = caught; p.ignored = ignored; p.blocked = blocked;
        // A signal that was held back because it was blocked may now be due its default action.
        const pending = Atomics.load(p.signals, SIGNAL_WORD) & unblocked & ~caught;
        for (let sig = 1; sig <= 31; sig++) {
          if (!(pending & (1 << (sig - 1)))) continue;
          Atomics.and(p.signals, SIGNAL_WORD, ~(1 << (sig - 1)));
          this.#signal(p, sig);
        }
      },
      getGroup: (pid, caller) => { const p = pid ? sees(caller, this.#procs.get(pid)) : self(caller); return p ? ok(p.pgid) : err("not-found"); },
      getSession: (pid, caller) => { const p = pid ? sees(caller, this.#procs.get(pid)) : self(caller); return p ? ok(p.sid) : err("not-found"); },
      setGroup: (pid, group, caller) => {
        const me = self(caller);
        const p = pid ? this.#procs.get(pid) : me;
        if (!p || p.status) return err("not-found");
        if (me && p !== me && p.ppid !== me.pid) return err("denied");
        p.pgid = group || p.pid;
        return ok(undefined);
      },
      newSession: (caller) => {
        const p = self(caller);
        if (!p) return err("denied");
        p.sid = p.pgid = p.pid;
        return ok(p.pid);
      },
      setHighSignals: (caught, ignored, blocked, caller) => {
        const p = self(caller);
        if (!p) return;
        p.caughtHigh = caught; p.ignoredHigh = ignored; p.blockedHigh = blocked;
        // What was held back may now be due, or due its default action.
        for (const q of p.queue?.splice(0) ?? []) this.#realTime(p, q.signal, q);
      },
      takeHighSignal: (set, caller) => {
        // A freeze is due: signal 0, until the process is frozen or the freeze is given up.
        const me = self(caller);
        if (me?.freezing) { Atomics.or(me.signals, SIGNAL_WORD, RT_WAITING); return { signal: 0, pid: 0, value: 0, queued: false }; }
        // A tracer asks to attach: signal 32, which no process sends, with the handle it is given as the value.
        if (me?.attach) {
          const { pid, handle } = me.attach;
          me.attach = undefined;
          if (me.queue) this.#realTimeDue(me, false);
          return { signal: 32, pid, value: handle, queued: true };
        }
        const queue = me?.queue;
        if (!queue?.length) return undefined;
        let at = -1;
        for (let i = 0; i < queue.length; i++) if (set & highBit(queue[i]!.signal) && (at < 0 || queue[i]!.signal < queue[at]!.signal)) at = i;
        if (at < 0) return undefined;
        const [taken] = queue.splice(at, 1);
        this.#realTimeDue(self(caller)!, false);
        return taken;
      },
      highPending: (caller) => (self(caller)?.queue ?? []).reduce((set, q) => set | highBit(q.signal), 0) >>> 0,
      watch: (pid, caller) => {
        const p = sees(caller, this.#procs.get(pid));
        return p ? ok(createWatch(() => p.status !== null, p.waiters as unknown as (() => void)[])) : err("not-found");
      },
      pipe: () => createPipe(),
      socketPair: (datagram) => createSocketPair(datagram, this.#carrier),
      listThreads: (pid) => {
        const p = this.#procs.get(pid);
        if (!p || p.status || !p.signals) return [];
        const one = (tid: number, w: Proc | Thread) => ({ tid, name: p.names?.get(tid) ?? "", userTime: BigInt(Math.round(this.#tally(w))), running: Atomics.load(w.signals, RUN_WORD) !== 0, started: BigInt(w.started) });
        return [...(p.threads?.firstEnded ? [] : [one(p.pid, p)]), ...[...p.threads?.live.values() ?? []].map((t) => one(t.tid, t))];
      },
      nameThread: (tid, name, caller) => {
        const p = self(caller);
        if (!p || (tid !== p.pid && !p.threads?.live.has(tid))) return err("not-found");
        (p.names ??= new Map()).set(tid, name.slice(0, 15));
        return ok(undefined);
      },
    };
  }

  /**
   * Compiles a program, or finds it already compiled: binaries are remembered by the hash of
   * their contents, so one that is run again and again (a shell's commands) is compiled once.
   * What is kept is the compiling itself: a second start that arrives while it is under way
   * waits for the same one (a program started after boot to warm it, /sys/warm, and the user's
   * click that wants it meanwhile; two applets in one language).
   */
  async #load(image: Uint8Array, file?: string, keep = false): Promise<Result<Compiled, KernelError>> {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", image as Uint8Array<ArrayBuffer>));
    const key = String.fromCharCode(...digest);
    if (file) this.#files.set(file, key);
    const r = await this.#cached(key, async () => { const r = await this.#compile(image, digest); return r.ok ? ok({ ...r.value, hash: key }) : r; });
    if (keep && r.ok) this.#bytes.set(r.value.module, image);
    return r;
  }

  async #cached(key: string, compile: () => Promise<Result<Compiled, KernelError>>): Promise<Result<Compiled, KernelError>> {
    const hit = this.#compiled.get(key);
    // Moved to the end when used: the cache drops whatever was used longest ago.
    this.#compiled.delete(key);
    const loading = hit ?? compile();
    this.#compiled.set(key, loading);
    if (this.#compiled.size > COMPILED_CACHE) this.#compiled.delete(this.#compiled.keys().next().value!);
    const loaded = await loading;
    if (!loaded.ok && this.#compiled.get(key) === loading) this.#compiled.delete(key);
    return loaded;
  }

  /**
   * A program from an open file (exec, and a start by path). On a read-only filing system the
   * file stands for its contents, so one compiled before is found without reading it (the
   * image's programs: nothing is read, copied or hashed for a second start). Otherwise it is
   * read here, half a mebibyte at a time (a filing system in a worker of its own answers through a ring of
   * DEFAULT_RING_CAPACITY, a mebibyte, which a whole mebibyte and its header do not fit), giving way to other callers every few: a large program
   * (Python is 16 MB) must not stop the kernel while it comes in. A script is returned as the
   * words of its "#!" line when `scripts` allows.
   */
  async #loadFile(file: FsDescriptor, scripts = false, name = "", only?: Set<string>, seen?: { file: string }): Promise<Result<Compiled | string[], KernelError>> {
    const st = await file.statAsync();
    // (What file it is, for grants: `#identify`.)
    if (seen) seen.file = st.ok ? `${st.value.dev}:${st.value.ino}` : "";
    const fs = st.ok ? await file.statFsAsync() : st;
    // A confined process starts only the programs its reach names, by what the file is ("0:0": and any it could have made itself, held as it is).
    if (only && !(st.ok && (only.has(`${st.value.dev}:${st.value.ino}`) || (only.has("0:0") && fs.ok && !fs.value.readOnly)))) return err("denied");
    const id = st.ok && fs.ok && fs.value.readOnly ? `${st.value.dev}:${st.value.ino}:${st.value.size}:${st.value.mtimeNs}` : undefined;
    const known = id && this.#files.get(id);
    if (known && this.#compiled.has(known)) return this.#cached(known, () => Promise.resolve(err("failed")));
    const chunks: Uint8Array[] = [];
    for (let n = 1; ; n++) {
      const r = await file.readAsync(1 << 19);
      if (!r.ok) return err("failed");
      if (r.value.length === 0) break;
      chunks.push(r.value);
      if (scripts && n === 1 && r.value[0] === 0x23 && r.value[1] === 0x21) {
        const end = r.value.indexOf(10);
        return ok(new TextDecoder().decode(r.value.subarray(2, end < 0 ? Math.min(r.value.length, 256) : end)).trim().split(/\s+/).filter(Boolean));
      }
      // Neither a script nor WebAssembly: a personality's, started as a script, if one recognises it.
      if (n === 1 && (r.value[0] !== 0 || r.value[1] !== 0x61 || r.value[2] !== 0x73 || r.value[3] !== 0x6d)) {
        const words = scripts && name ? await (await this.#personalities())?.recogniseAsync(name, r.value.subarray(0, 256)) : undefined;
        return words?.ok ? ok(words.value) : err("invalid");
      }
      if (n % 8 === 0) await turn();
    }
    const image = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) { image.set(c, at); at += c.length; }
    if (this.#files.size > 4 * COMPILED_CACHE) this.#files.clear();
    return this.#load(image, id, id === undefined);
  }

  async #compile(image: Uint8Array, digest?: Uint8Array): Promise<Result<Compiled, KernelError>> {
    let module: WebAssembly.Module;
    try {
      // (The host's way, where it has one, keeps compiled code across visits; its failing is no answer.)
      const hex = digest && this.host.compile ? [...digest].map((b) => b.toString(16).padStart(2, "0")).join("") : "";
      module = await (hex ? this.host.compile!(image, hex).catch(() => WebAssembly.compile(image as Uint8Array<ArrayBuffer>)) : WebAssembly.compile(image as Uint8Array<ArrayBuffer>));
    } catch {
      return err("invalid");
    }
    const personality = pickPersonality(module);
    if (!personality) return err("unsupported");
    // A program with threads says how large its shared memory is to be.
    const limits = WebAssembly.Module.customSections(module, "ossys.memory")[0];
    const memory = limits && limits.byteLength >= 8 ? { initial: new DataView(limits).getUint32(0, true), maximum: new DataView(limits).getUint32(4, true) } : undefined;
    // A confined personality's program names it: wherever it is and however started, it runs held to that personality's reach.
    const confine = WebAssembly.Module.customSections(module, "ossys.confine").map((b) => new TextDecoder().decode(b))[0];
    return ok({ module, personality, ...(memory ? { memory } : {}), ...(confine ? { confine } : {}) });
  }

  /** The Personalities module, looked up as the Env module is; none if it is not loaded. */
  async #personalities(): Promise<SystemPersonalities | undefined> {
    const service = this.#resolve("ossys:system/personalities@0.2");
    if (service && this.#pers?.service !== service) this.#pers = { service, client: await this.#self.client!.lookupAsync<SystemPersonalities>("ossys:system/personalities@0.2") };
    return service ? this.#pers!.client : undefined;
  }

  /** Why a program may not start: its personality is turned off. Never asked for POSIX's. Its process only says so (ProcessInit.refused). */
  async #refused(personality: Personality): Promise<string | undefined> {
    return personality === "posix" ? undefined : (await (await this.#personalities())?.refusedAsync(personality)) ?? undefined;
  }

  #start(proc: Proc, extra: Pick<ProcessInit, "state" | "fork"> = {}): void {
    const sab = createCallBuffer();
    const signals = new Int32Array(sab, 0, HEADER_WORDS);
    // After an exec, signals that were waiting for the old program are waiting for the new one,
    // and the processor time it used still counts.
    if (proc.signals) {
      Atomics.store(signals, SIGNAL_WORD, Atomics.load(proc.signals, SIGNAL_WORD));
      Atomics.store(signals, PARENT_SIGNAL_WORD, Atomics.load(proc.signals, PARENT_SIGNAL_WORD));
      this.#user(proc);
    }
    proc.signals = signals;
    proc.cpuWord = proc.cpu | 0;
    // (Word 7 stays 0, not running, until its worker has started and says otherwise.)
    Atomics.store(signals, CPU_WORD, proc.cpuWord);
    proc.endpoint = new Endpoint(sab, async (methodId, handle, a) => {
      // A stopped process makes no progress: its calls wait here until it is continued (or it is being frozen).
      while (proc.stopped && !proc.status && !proc.freezing) await new Promise<void>((resolve) => proc.resume.push(resolve));
      return this.dispatch(proc.principal, methodId, handle, a);
    });
    if (!extra.fork) proc.program.attach = [...this.#grantTable.values()].some((bases) => bases.has(ATTACH));
    proc.worker = this.host.startProcess({ pid: proc.pid, ppid: proc.ppid, sab, ...proc.program, ...extra, boot: this.#bootWall, cpu: proc.cpu }, (message) => {
      this.note("Kernel", `pid ${proc.pid} (${proc.name}) crashed: ${message}`, LEVEL.err);
      this.#exit(proc, { code: 128 + 6, signal: 6 });
    });
  }

  #newProc(ppid: number, program: Proc["program"], pid = this.#nextPid++, enter?: Confinement, persona?: string): Proc {
    if (pid >= this.#nextPid) this.#nextPid = pid + 1;
    // For now a process may look up any interface. The design limits lookup to what an app's
    // !Info grants; that arrives with app packaging, and this becomes the default for
    // programs run from a shell. A confined one, entering or as its parent is, only its reach's.
    const parent = this.#procs.get(ppid), confined = enter ?? parent?.principal.confined;
    const principal = this.#principal(pid, "process", program.args[0] ?? `pid ${pid}`, confined?.grants ?? "all");
    if (confined) principal.confined = confined;
    // (Whose it is, for showing only: the personality whose manifest answered for its program's mark, or its parent's. ADR 0138.)
    principal.personality = persona ?? parent?.principal.personality;
    const proc: Proc = {
      pid, ppid, name: principal.name, principal, status: null, program,
      worker: { terminate() {} }, endpoint: undefined as unknown as Endpoint,
      waiters: [], childWaiters: [], detached: false, images: [], imageWaiters: [],
      pgid: pid, sid: pid, caught: RT_WAITING, ignored: 0, blocked: 0, caughtHigh: 0, ignoredHigh: 0, blockedHigh: 0, noChildWait: false, origins: new Map(), signals: undefined as unknown as Int32Array,
      stopped: false, stopSignal: 0, stopReported: false, continuedUnreported: false, resume: [],
      started: Date.now(), cpu: 0, cpuWord: 0, cpuShown: 0, childUser: 0, childSystem: 0, threads: null,
    };
    if (parent) { proc.pgid = parent.pgid; proc.sid = parent.sid; }
    // A waiting call made while a signal it handles is pending is interrupted at once (Principal.due).
    // (Not with threads: one that blocks the signal would be interrupted each time it waited, until another took it;
    // but a freeze, which every thread takes, is due to each: one coming to a wait just after the freeze began.)
    principal.due = () => proc.signals !== undefined && (proc.threads ? !!proc.freezing : (Atomics.load(proc.signals, SIGNAL_WORD) & proc.caught & ~proc.blocked) !== 0);
    this.#procs.set(pid, proc);
    return proc;
  }

  /**
   * Starts the program at a path (`process.start`): opened and read by the kernel
   * through FileSwitch, a "#!" line followed (as far as execve follows them), the system
   * variables for its environment if it is given none, and the root of the tree as its "/".
   */
  async #startPath(
    path: string, args: string[], env: [string, string][] | undefined, cwd: string, stdio: FsDescriptor[], preopens: KernelPreopen[], options: number, caller: Principal,
  ): Promise<Result<KernelChildImpl, KernelError>> {
    const discard = (error: KernelError) => {
      for (const s of [...stdio, ...preopens.map((p) => p.dir)] as unknown as Stub[]) this.#self.remove(s.handle);
      return err(error);
    };
    const root = await this.#root();
    if (!root) return discard("not-found");
    let loaded: Result<Compiled | string[], KernelError> = err("not-found");
    let app: string | null = null;
    const seen = { file: "" };
    for (let hops = 0; hops <= 4; hops++) {
      const rel = path.replace(/^\/+/, "") || ".";
      const file = await root.openAtAsync(rel, FsOpenFlags.read, 0);
      loaded = file.ok ? await this.#loadFile(file.value, true, rel.slice(rel.lastIndexOf("/") + 1), caller.confined?.starts, seen) : err("not-found");
      if (file.ok) await file.value.dropAsync().catch(() => {});
      // An application's own program is given its directory as APP, by its real path: asked only of a script or of one so named.
      if (hops === 0 && loaded.ok && (Array.isArray(loaded.value) || applicationDirectory(`/${rel}`))) {
        const real = await root.realPathAtAsync(rel).catch(() => null);
        app = real?.ok ? applicationDirectory(real.value) : null;
      }
      if (!loaded.ok || !Array.isArray(loaded.value)) break;
      // A script: its interpreter runs, with the script's path as its next argument.
      args = [...loaded.value, path, ...args.slice(1)];
      path = loaded.value[0] ?? "";
      loaded = err("unsupported");
    }
    if (!loaded.ok) { await root.dropAsync().catch(() => {}); return discard(loaded.error); }
    if (!env) {
      const service = this.#resolve("ossys:system/env@1");
      if (service && this.#vars?.service !== service) this.#vars = { service, client: await this.#self.client!.lookupAsync<SystemEnv>("ossys:system/env@1") };
      env = service ? await this.#vars!.client.allAsync() : [];
    }
    env = [...env.filter(([k]) => k !== "PWD" && (app === null || k !== "APP")), ["PWD", cwd || "/"], ...(app === null ? [] : [["APP", app] as [string, string]])];
    // A program a grant covers starts with a safe environment and the real root as its "/", whatever it was given.
    const who = (loaded.value as Compiled).confine || caller.confined ? null : await this.#identify(args, seen.file);
    if (who) {
      env = this.#secureEnv(env, who);
      for (const p of preopens) if (p.name === "/") this.#self.remove((p.dir as unknown as Stub).handle);
      preopens = preopens.filter((p) => p.name !== "/");
    }
    if (!preopens.some((p) => p.name === "/")) preopens = [{ name: "/", dir: root }, ...preopens];
    else await root.dropAsync().catch(() => {});
    return this.#spawn(loaded as Result<Compiled, KernelError>, args, env, stdio, preopens, caller, (options & KernelStartOptions.newSession) !== 0, who?.program);
  }

  async #spawn(
    image: Uint8Array | Result<Compiled, KernelError>, args: string[], env: [string, string][], stdio: FsDescriptor[], preopens: KernelPreopen[], caller: Principal, newSession = false, program?: string,
  ): Promise<Result<KernelChildImpl, KernelError>> {
    // The handles arrived in the kernel's own table. Whatever happens, they must leave it.
    const given = [...stdio, ...preopens.map((p) => p.dir)] as unknown as Stub[];
    const discard = (error: KernelError) => {
      for (const s of given) this.#self.remove(s.handle);
      return err(error);
    };
    const loaded = image instanceof Uint8Array ? await this.#load(image) : image;
    if (!loaded.ok) return discard(loaded.error);
    const { module, personality, memory, hash, confine } = loaded.value;
    if (stdio.length !== 3) return discard("invalid");
    const refused = await this.#refused(personality);
    const enter = confine && !caller.confined ? await this.#confinement(confine) : undefined;
    if (enter === null) return discard("denied");

    const proc = this.#newProc(caller.kind === "process" ? caller.id : 0, { module, personality, args, env, stdio: [], preopens: [], ...(memory ? { memory } : {}), hash, ...(refused ? { refused } : {}) }, undefined, enter, confine && !caller.confined ? confine : undefined);
    if (newSession) proc.pgid = proc.sid = proc.pid;
    if (program) proc.principal.program = program;
    const move = (s: Stub): number => {
      const n = proc.principal.add(this.#self.handles.get(s.handle)!);
      this.#self.remove(s.handle);
      return n;
    };
    proc.program.stdio = (stdio as unknown as Stub[]).map(move);
    proc.program.preopens = preopens.map((p) => ({ name: p.name, handle: move(p.dir as unknown as Stub) }));
    try {
      this.#start(proc);
    } catch (e) {
      this.note("Kernel", `spawn: could not start a worker: ${String(e)}`, LEVEL.err);
      this.#exit(proc, { code: 127, signal: 0 });
      this.#procs.delete(proc.pid);
      return err("failed");
    }

    const child: KernelChildImpl = {
      pid: () => proc.pid,
      wait: () => (proc.status ? proc.status : new Promise((resolve) => proc.waiters.push(resolve))),
      kill: (signal) => {
        if (proc.status) return err("not-found");
        this.#signal(proc, signal);
        return ok(undefined);
      },
      drop: () => {
        proc.detached = true;
        if (proc.status) this.#procs.delete(proc.pid);
      },
    };
    return ok(child);
  }

  /** Called by the host when a process's worker sends its memory image, just before it calls fork. */
  forkImage(pid: number, image: ForkImage): void {
    const proc = this.#procs.get(pid);
    if (!proc || proc.status) return;
    // (Not an image: why the process's personality will not take a freeze where it is: it is given up.)
    if (image.refused !== undefined) { proc.freezing?.refuse?.(image.refused); return; }
    proc.images.push(image);
    for (const wake of proc.imageWaiters.splice(0)) wake();
  }

  /** Called by the host when a process's worker hands over what a new thread needs (a { type: "thread" } message), just before it calls `start-thread`. */
  threadImage(pid: number, image: unknown): void {
    const proc = this.#procs.get(pid);
    if (!proc || proc.status) return;
    proc.threads ??= { live: new Map(), starts: [], waiters: [], firstEnded: false, endedCpu: 0, firstCpu: 0 };
    proc.threads.starts.push(image);
    proc.threads.memory ??= (image as { memory?: WebAssembly.Memory } | null)?.memory;
    for (const wake of proc.threads.waiters.splice(0)) wake();
  }

  /**
   * The hooks a Checkpoint module is given, for its principal `me`. A process is frozen by a
   * pseudo-signal: the signal word's bit 31 says a real-time signal waits, so every wait is interrupted and the
   * personality asks `take-high-signal`, which answers signal 0 while a freeze is due. The personality unwinds the
   * program there (a program that runs its own handlers, built with Asyncify) and sends its image as for a fork;
   * its fork call is the rendezvous, answered by `release`.
   */
  #checkpoint(me: Principal): CheckpointHooks {
    const hex = (key = "") => [...key].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
    const uptime = () => performance.timeOrigin + performance.now() - this.#bootWall;
    const freezable = (p: Proc | undefined) => {
      const can = p && new Set(WebAssembly.Module.exports(p.program.module).map((e) => e.name));
      return !p || p.status ? "it has ended" : p.threads?.firstEnded ? "its first thread has ended" : p.freezing ? "it is being frozen already" : p.principal.confined ? "it is confined"
        : p.program.personality !== "posix" || !can?.has("__ossys_signalled") || !can.has("asyncify_start_unwind") ? "its program cannot be frozen (it is built with neither Asyncify nor a wait-path list, with the C library of 4 Dec 2026 or later)"
        : WebAssembly.Module.imports(p.program.module).some((i) => i.module === "ossys_gl") ? "it draws with OpenGL ES, whose textures, buffers and shaders are the GPU's" : "";
    };
    // A process's handles, each object lent once to the asking module.
    const lend = (p: Proc) => {
      const lent = new Map<KObject, number>();
      return [...p.principal.handles].filter(([n]) => n !== 0).map(([n, obj]) => {
        if (!lent.has(obj)) lent.set(obj, me.add(obj));
        return { n, handle: lent.get(obj)!, type: obj.type, owner: obj.owner.name, service: obj.service, rep: obj.rep };
      });
    };
    return {
      freezable: (pid) => freezable(this.#procs.get(pid)),
      freeze: (pid, ms) => {
        const p = this.#procs.get(pid);
        const no = freezable(p);
        if (!p || no) return Promise.resolve(err(no));
        return new Promise((resolve) => {
          // (With threads, every thread comes to a wait of its own and hands over its image; any not in time and all carry on.)
          const images: ForkImage[] = [];
          const give = (why: string) => { clearTimeout(timer); const f = p.freezing; p.freezing = null; p.principal.freezing = false; for (const go of f?.go ?? []) go(ok(0)); resolve(err(why)); };
          const timer = setTimeout(() => give("it did not come to a wait in time"), ms);
          let done = false;
          p.freezing = {
            go: [],
            refuse: give,
            done: (image) => {
              if (done) return;
              if (image) images.push(image);
              if (image && p.threads && images.length < p.threads.live.size + 1) return;
              done = true;
              clearTimeout(timer);
              p.principal.freezing = false;
              if (!image) { resolve(err("it ended")); return; }
              // (The memory, copied once: every thread is at rest, its stack saved in it.)
              if (p.threads?.memory) images[0]!.memory = new Uint8Array(p.threads.memory.buffer).slice().buffer;
              const handles = lend(p);
              const bytes = this.#bytes.get(p.program.module);
              resolve(ok({ state: this.#stateOf(p, hex(p.program.hash)), image: images[0]!, handles, ...(bytes ? { program: bytes } : {}), ...(images.length > 1 ? { threads: images.slice(1) } : {}) }));
            },
          };
          // (A program whose C runtime takes a freeze where an interface call answers "signalled": its waits in calls are cut short so.)
          p.principal.freezing = WebAssembly.Module.exports(p.program.module).some((e) => e.name === "__ossys_call_signalled");
          Atomics.or(p.signals, SIGNAL_WORD, RT_WAITING);
          Atomics.notify(p.signals, SIGNAL_WORD);
          // (A stopped process's calls are let through to be interrupted; once released it is held again.)
          for (const go of p.resume.splice(0)) go();
          p.principal.interrupt();
        });
      },
      release: (pid, carryOn) => {
        const p = this.#procs.get(pid);
        if (!p?.freezing) return;
        const go = p.freezing.go;
        p.freezing = null;
        p.principal.freezing = false;
        if (carryOn) for (const g of go) g(ok(0));
        else this.#exit(p, { code: 128 + SIG.KILL, signal: SIG.KILL });
      },
      thaw: async ({ state, image, program, handles, carried, tids }) => {
        if ([state.pid, ...tids ?? []].some((n) => this.#procs.has(n))) return err(`pid ${state.pid} is in use`);
        const loaded = await this.#load(program, undefined, carried === true);
        if (!loaded.ok) return err(`its program could not be loaded (${loaded.error})`);
        if (hex(loaded.value.hash) !== state.hash) return err("its program has changed");
        if (this.#procs.has(state.pid)) return err(`pid ${state.pid} is in use`);
        const { module, personality, memory, hash } = loaded.value;
        const { args, env, stdio, preopens } = state;
        const proc = this.#newProc(state.ppid, { module, personality, args, env, stdio, preopens, ...(memory ? { memory } : {}), hash }, state.pid);
        // What the kernel found it running when it started, from the sealed snapshot, never from its arguments.
        if (typeof state.program === "string" && state.program) proc.principal.program = state.program;
        for (const key of KEPT) (proc as unknown as Record<string, unknown>)[key] = state[key];
        proc.cpuShown = state.cpu;
        if (tids?.length) { proc.thawTids = [...tids]; this.#nextPid = Math.max(this.#nextPid, ...tids.map((t) => t + 1)); }
        proc.origins = new Map(state.origins);
        if (state.queue.length) proc.queue = state.queue.map((q) => ({ ...q }));
        for (const [n, handle] of handles) {
          const obj = me.handles.get(handle);
          if (obj) proc.principal.adopt(n, obj);
        }
        this.#start(proc, { fork: image });
        Atomics.store(proc.signals, SIGNAL_WORD, state.pending);
        if (proc.queue) this.#realTimeDue(proc, false);
        return ok(undefined);
      },
      uptime,
      rebase: (ms) => {
        const by = ms - uptime();
        if (by > 0) { this.#bootWall -= by; this.#bootAt -= by; }
      },
      ended: (pid) => {
        const p = this.#procs.get(pid);
        return !p || p.status ? Promise.resolve(p?.status ?? { code: 0, signal: 0 }) : new Promise((resolve) => p.waiters.push(resolve));
      },
      part: async (title) => {
        const m = this.#find(title);
        return m?.instance.checkpoint ? await m.instance.checkpoint() : null;
      },
      holds: (pid) => { const p = this.#procs.get(pid); return p && !p.status ? lend(p) : []; },
      adopt: (rep, type, title) => {
        const m = this.#find(title);
        if (!m) throw new Error(`no module ${title}`);
        return me.add(new KObject(m.principal, type, rep));
      },
    };
  }

  /** What the kernel keeps of a process, as plain data. */
  #stateOf(p: Proc, hash: string): ProcessState {
    const kept = Object.fromEntries(KEPT.map((key) => [key, p[key]])) as Pick<ProcessState, (typeof KEPT)[number]>;
    const { args, env, stdio, preopens } = p.program;
    return {
      ...kept, pid: p.pid, args, env, stdio, preopens, hash, cpu: this.#user(p), ...(p.principal.program ? { program: p.principal.program } : {}),
      pending: Atomics.load(p.signals, SIGNAL_WORD) & ~RT_WAITING, origins: [...p.origins], queue: (p.queue ?? []).map((q) => ({ ...q })),
    };
  }

  /** Starts a thread of `proc`: a worker of its own on the same program, with a call buffer that calls as the process. */
  async #startThread(proc: Proc): Promise<Result<number, KernelError>> {
    const threads: Threads = proc.threads ??= { live: new Map(), starts: [], waiters: [], firstEnded: false, endedCpu: 0, firstCpu: 0 };
    // The memory comes by message and the call by ring, so either may arrive first.
    while (threads.starts.length === 0) {
      await new Promise<void>((resolve) => threads.waiters.push(resolve));
      if (proc.status) return err("failed");
    }
    const image = threads.starts.shift();
    const sab = createCallBuffer();
    const t: Thread = { tid: proc.thawTids?.shift() ?? this.#nextPid++, worker: { terminate() {} }, endpoint: undefined as unknown as Endpoint, signals: new Int32Array(sab, 0, 8), started: Date.now(), cpu: 0, cpuWord: 0 };
    t.endpoint = new Endpoint(sab, async (methodId, handle, a) => {
      while (proc.stopped && !proc.status) await new Promise<void>((resolve) => proc.resume.push(resolve));
      return this.dispatch(proc.principal, methodId, handle, a);
    });
    try {
      t.worker = this.host.startProcess({
        pid: proc.pid, ppid: proc.ppid, sab, ...proc.program, boot: this.#bootWall, cpu: 0,
        thread: { tid: t.tid, process: proc.signals.buffer as SharedArrayBuffer, image },
      }, (message) => {
        this.note("Kernel", `pid ${proc.pid} (${proc.name}) thread ${t.tid} crashed: ${message}`, LEVEL.err);
        this.#exit(proc, { code: 128 + 6, signal: 6 });
      });
    } catch (e) {
      t.endpoint.stop();
      this.note("Kernel", `start-thread: could not start a worker: ${String(e)}`, LEVEL.err);
      return err("failed");
    }
    threads.live.set(t.tid, t);
    return ok(t.tid);
  }

  /** pthread_exit: one thread's worker goes; the process ends with its last thread. */
  #endThread(proc: Proc, tid: number): void {
    const threads = proc.threads;
    if (proc.status || !threads) return;
    this.#user(proc);
    // (A thread's last stretch of computing is counted up to now: its worker may not have written it down.)
    if (tid === proc.pid && !threads.firstEnded) {
      threads.firstCpu = this.#tally(proc);
      threads.firstEnded = true;
      proc.worker.terminate();
      proc.endpoint.stop();
    } else {
      const t = threads.live.get(tid);
      if (!t) return;
      threads.live.delete(tid);
      threads.endedCpu += this.#tally(t);
      t.worker.terminate();
      t.endpoint.stop();
    }
    if (threads.firstEnded && threads.live.size === 0) this.#exit(proc, { code: 0, signal: 0 });
  }

  /** Marks a call buffer ENDED: terminate() is not immediate (Chromium lets a busy worker run on for two seconds), and a worker that sees the mark does no more (ring.ts). */
  #ended(signals: Int32Array | undefined): void { if (signals) { Atomics.or(signals, SIGNAL_WORD, ENDED); Atomics.notify(signals, SIGNAL_WORD); } }

  /** Stops every thread's worker but the first (exit, exec, a fatal signal). */
  #endThreads(proc: Proc): void {
    const threads = proc.threads!;
    for (const t of threads.live.values()) {
      t.worker.terminate();
      this.#ended(t.signals);
      t.endpoint.stop();
    }
    threads.live.clear();
    for (const wake of threads.waiters.splice(0)) wake();
  }

  /** Whether any of the process's threads is running its program now. */
  #running(p: Proc): boolean {
    if (!p.signals) return false;
    if (!p.threads) return Atomics.load(p.signals, RUN_WORD) !== 0;
    if (!p.threads.firstEnded && Atomics.load(p.signals, RUN_WORD) !== 0) return true;
    for (const t of p.threads.live.values()) if (Atomics.load(t.signals, RUN_WORD) !== 0) return true;
    return false;
  }

  async #fork(parent: Proc): Promise<Result<number, KernelError>> {
    // The image comes by message and the call by ring, so either may arrive first.
    while (parent.images.length === 0) {
      await new Promise<void>((resolve) => parent.imageWaiters.push(resolve));
      if (parent.status) return err("failed");
    }
    const image = parent.images.shift()!;
    // A freeze's image: the call is answered when the process is released (at once if the freeze was given up).
    if (image.freeze) {
      const f = parent.freezing;
      if (!f) return ok(0);
      return new Promise((resolve) => { f.go.push(resolve); f.done(image); });
    }
    const child = this.#newProc(parent.pid, { ...parent.program });
    // (The same program, memory and all: what the kernel found it to be goes with it.)
    child.principal.program = parent.principal.program;
    child.caught = parent.caught; child.ignored = parent.ignored; child.blocked = parent.blocked; child.noChildWait = parent.noChildWait;
    child.caughtHigh = parent.caughtHigh; child.ignoredHigh = parent.ignoredHigh; child.blockedHigh = parent.blockedHigh;
    // Same handle numbers, same objects: an open file is shared, position and all.
    for (const [n, obj] of parent.principal.handles) if (n !== 0) child.principal.adopt(n, obj);
    try {
      this.#start(child, { fork: image });
    } catch (e) {
      this.note("Kernel", `fork: could not start a worker: ${String(e)}`, LEVEL.err);
      child.detached = true;
      this.#exit(child, { code: 127, signal: 0 });
      return err("failed");
    }
    return ok(child.pid);
  }

  /**
   * posix_spawn (`process.start-child`): a child made from the program in `exe`, with
   * nothing of the parent's memory. It holds the parent's handles that are named, under the same
   * numbers (as a forked child holds them all), and its personality is given `state`, as after exec.
   */
  async #startChild(
    parent: Proc, exe: FsDescriptor, args: string[], env: [string, string][], stdio: number[], preopens: [string, number][], handles: number[], state: Uint8Array, options: number,
  ): Promise<Result<number, KernelError>> {
    const seen = { file: "" };
    const loaded = (await this.#loadFile(exe, false, "", parent.principal.confined?.starts, seen)) as Result<Compiled, KernelError>;
    if (!loaded.ok) return loaded;
    const { module, personality, memory, hash, confine } = loaded.value;
    // Entering a confinement, the child is given its standard streams and preopens only, and starts afresh.
    const enter = confine && !parent.principal.confined ? await this.#confinement(confine) : undefined;
    if (enter === null) return err("denied");
    const secure = await this.#secure(enter || parent.principal.confined ? null : await this.#identify(args, seen.file), env, preopens);
    if (secure === null) return err("failed");
    ({ env, preopens } = secure);
    const named = new Set([...stdio, ...preopens.map((p) => p[1]), ...(enter ? [] : handles)]);
    if (stdio.length !== 3 || [...named].some((n) => n === 0 || !parent.principal.handles.has(n))) { secure.drop(); return err("invalid"); }
    const refused = await this.#refused(personality);
    if (parent.status) { secure.drop(); return err("failed"); }
    const child = this.#newProc(parent.pid, { module, personality, args, env, stdio, preopens: preopens.map(([name, handle]) => ({ name, handle })), ...(memory ? { memory } : {}), hash, ...(refused ? { refused } : {}) }, undefined, enter, confine && !parent.principal.confined ? confine : undefined);
    if (options & KernelStartOptions.newSession) child.pgid = child.sid = child.pid;
    // What is ignored and blocked stays so until the child's personality says for itself.
    child.ignored = parent.ignored; child.blocked = parent.blocked; child.ignoredHigh = parent.ignoredHigh; child.blockedHigh = parent.blockedHigh;
    for (const n of named) child.principal.adopt(n, parent.principal.handles.get(n)!);
    secure.give(child);
    try {
      this.#start(child, enter ? {} : { state });
    } catch (e) {
      this.note("Kernel", `start-child: could not start a worker: ${String(e)}`, LEVEL.err);
      child.detached = true;
      this.#exit(child, { code: 127, signal: 0 });
      return err("failed");
    }
    return ok(child.pid);
  }

  async #exec(
    proc: Proc, exe: FsDescriptor, args: string[], env: [string, string][], stdio: number[], preopens: [string, number][], state: Uint8Array,
  ): Promise<Result<void, KernelError>> {
    const seen = { file: "" };
    const loaded = (await this.#loadFile(exe, false, "", proc.principal.confined?.starts, seen)) as Result<Compiled, KernelError>;
    if (!loaded.ok) return loaded;
    const { module, personality, memory, hash, confine } = loaded.value;
    if (stdio.length !== 3 || [...stdio, ...preopens.map((p) => p[1])].some((n) => !proc.principal.handles.has(n))) return err("invalid");
    const refused = await this.#refused(personality);
    const enter = confine && !proc.principal.confined ? await this.#confinement(confine) : undefined;
    if (enter === null) return err("denied");
    const secure = await this.#secure(enter || proc.principal.confined ? null : await this.#identify(args, seen.file), env, preopens);
    if (secure === null) return err("failed");
    ({ env, preopens } = secure);
    if (proc.status) { secure.drop(); return err("failed"); }
    if (confine && !proc.principal.confined) proc.principal.personality = confine;
    // Entering a confinement: every handle but its standard streams and preopens goes, and it starts afresh.
    if (enter) {
      const keep = new Set([0, ...stdio, ...preopens.map((p) => p[1])]);
      for (const n of [...proc.principal.handles.keys()]) if (!keep.has(n)) proc.principal.remove(n);
      proc.principal.grants = enter.grants;
      proc.principal.confined = enter;
    }

    // The point of no return: the old program's worker goes (all its threads' workers too), and
    // nothing is left to reply to. The processor time of every thread goes on with the process.
    if (proc.threads) {
      proc.cpu = this.#user(proc);
      proc.cpuWord = Atomics.load(proc.signals, CPU_WORD);
      this.#endThreads(proc);
      proc.threads = null;
    }
    proc.worker.terminate();
    proc.endpoint.stop();
    proc.images.length = 0;
    proc.noChildWait = false;
    // A new program has no handlers (what it ignores, its personality says again).
    proc.caught = RT_WAITING;
    proc.caughtHigh = 0;
    proc.name = args[0] ?? proc.name;
    proc.names = undefined;
    proc.program = { module, personality, args, env, stdio, preopens: preopens.map(([name, handle]) => ({ name, handle })), ...(memory ? { memory } : {}), hash, ...(refused ? { refused } : {}) };
    proc.principal.program = undefined;
    secure.give(proc);
    try {
      this.#start(proc, enter ? {} : { state });
    } catch (e) {
      this.note("Kernel", `exec: could not start a worker: ${String(e)}`, LEVEL.err);
      this.#exit(proc, { code: 127, signal: 0 });
    }
    return NO_REPLY as never;
  }

  /** Waits for a child's change of state, as waitid does (`options` are KernelWaitOptions). */
  async #wait(parent: Proc, pid: number, options: number): Promise<Result<KernelWaitStatus, KernelError>> {
    const wanted = (p: Proc) => p.ppid === parent.pid
      && (pid > 0 ? p.pid === pid : pid === -1 ? true : p.pgid === (pid === 0 ? parent.pgid : -pid));
    const has = (o: number) => (options & o) !== 0;
    for (;;) {
      const children = [...this.#procs.values()].filter(wanted);
      if (children.length === 0) return err("not-found");
      const ended = has(KernelWaitOptions.exited) ? children.find((p) => p.status) : undefined;
      if (ended) {
        const { code, signal } = ended.status!;
        if (!has(KernelWaitOptions.nowait)) this.#reap(parent, ended);
        return ok({ pid: ended.pid, state: signal ? "killed" : "exited", code, signal });
      }
      const halted = has(KernelWaitOptions.stopped) ? children.find((p) => p.stopped && !p.stopReported) : undefined;
      if (halted) {
        if (!has(KernelWaitOptions.nowait)) halted.stopReported = true;
        return ok({ pid: halted.pid, state: "stopped", code: 0, signal: halted.stopSignal });
      }
      const resumed = has(KernelWaitOptions.continued) ? children.find((p) => p.continuedUnreported) : undefined;
      if (resumed) {
        if (!has(KernelWaitOptions.nowait)) resumed.continuedUnreported = false;
        return ok({ pid: resumed.pid, state: "continued", code: 0, signal: SIG.CONT });
      }
      if (has(KernelWaitOptions.nohang)) return ok({ pid: 0, state: "exited", code: 0, signal: 0 });
      const interrupted = await new Promise<boolean>((resolve) => {
        const woken = () => { forget(); resolve(false); };
        const forget = parent.principal.onInterrupt(() => {
          const i = parent.childWaiters.indexOf(woken);
          if (i >= 0) parent.childWaiters.splice(i, 1);
          resolve(true);
        });
        parent.childWaiters.push(woken);
      });
      if (interrupted) return err("interrupted");
      if (parent.status) return err("failed");
    }
  }

  /** Forgets a child that has ended, adding its processor time to its parent's. */
  #reap(parent: Proc, child: Proc): void {
    this.#procs.delete(child.pid);
    parent.childUser += child.cpuShown + child.childUser;
    parent.childSystem += child.principal.busy * 1000 + child.childSystem;
  }

  /**
   * Sends a signal, with kill's meaning of `pid`: a process, 0 for the sender's own group, or
   * minus a process group. Modules (the console, for Ctrl-C) may signal anything.
   */
  signal(pid: number, signal: number, sender?: Proc, value?: number): Result<void, KernelError> {
    if (signal < 0 || signal > 64 || signal === 32) return err("invalid");
    const group = pid === 0 ? sender?.pgid : pid < -1 ? -pid : undefined;
    const targets = pid > 0 ? [this.#procs.get(pid)].filter((p): p is Proc => !!p)
      : group !== undefined ? [...this.#procs.values()].filter((p) => p.pgid === group) : [];
    // (A confined sender reaches only its own confinement's processes: those of its own entry into the personality.)
    const live = targets.filter((p) => !p.status && (!sender?.principal.confined || p.principal.confined === sender.principal.confined));
    if (live.length === 0) return err("not-found");
    if (signal !== 0) {
      for (const p of live) {
        const origin = { pid: sender?.pid ?? 0, value: value ?? 0, queued: value !== undefined };
        if (signal > 32) { if (!this.#realTime(p, signal, origin) && pid > 0) return err("busy"); continue; }
        p.origins.set(signal, origin);
        this.#signal(p, signal);
      }
    }
    return ok(undefined);
  }

  /**
   * ptrace's attach (ADR 0150), asked by `queue-signal` with signal 32, which is no signal: `sender` asks to trace `pid`
   * and gives it its handle `handle` (the region they are to meet in). Who may: a POSIX program whose own program has
   * been granted ATTACH, of a program of the POSIX personality that runs now, was started (or its forking parent was)
   * when some program held that grant, so that its worker has ptrace's part (`ProcessInit.attach`), is no personality's
   * and holds no grant itself (a service), neither of them confined; the asker has no threads. The process is given the handle
   * and told through bit 31 of its signal word (`take-high-signal` answers signal 32); its personality says the rest
   * (whether its program has said no, whether it is traced already) to its tracer itself.
   */
  #attach(sender: Proc | undefined, pid: number, handle: number): Result<void, KernelError> {
    const p = this.#procs.get(pid), obj = sender?.principal.handles.get(handle);
    if (!sender || !p || p.status) return err("not-found");
    // (Asked again before it was taken: a thread that was about to wait when the others were woken is woken now.)
    if (p.attach && p.attach.pid === sender.pid) { p.principal.interrupt(); return ok(undefined); }
    const plain = (q: Proc) => q.program.personality === "posix" && !q.principal.confined && !q.principal.personality;
    if (!obj || p === sender || p.attach || !p.program.attach || p.stopped || p.freezing || !plain(p) || !plain(sender) || sender.program.memory || p.principal.program || !this.#holds(sender.principal, ATTACH)) return err("denied");
    p.attach = { pid: sender.pid, handle: p.principal.add(obj) };
    Atomics.or(p.signals, SIGNAL_WORD, RT_WAITING);
    Atomics.notify(p.signals, SIGNAL_WORD);
    p.principal.interrupt();
    return ok(undefined);
  }

  /** Job control at a terminal: see `terminal-access` in kernel.wit. */
  #terminalAccess(pid: number, foreground: number, sig: number): "allowed" | "stopped" | "refused" {
    const p = this.#procs.get(pid);
    if (!p || p.status || !foreground || p.pgid === foreground) return "allowed";
    // (The terminal is the controlling terminal of its foreground group's session.)
    const owner = [...this.#procs.values()].find((q) => q.pgid === foreground && !q.status);
    if (!owner || owner.sid !== p.sid) return "allowed";
    if ((p.ignored | p.blocked) & (1 << (sig - 1))) return sig === SIG.TTIN ? "refused" : "allowed";
    if (this.#orphaned(p.pgid)) return "refused";
    this.signal(-p.pgid, sig);
    return "stopped";
  }

  /** Whether no member of the group has a parent in another group of the same session. */
  #orphaned(pgid: number): boolean {
    for (const p of this.#procs.values()) {
      if (p.pgid !== pgid || p.status) continue;
      const parent = this.#procs.get(p.ppid);
      if (parent && !parent.status && parent.pgid !== pgid && parent.sid === p.sid) return false;
    }
    return true;
  }

  /**
   * A real-time signal (33 to 64): queued, each with its sender and value, while the
   * process handles or blocks it; otherwise ignored or the process ends. False if the queue is full.
   */
  #realTime(proc: Proc, sig: number, origin: Omit<QueuedSignal, "signal">): boolean {
    if (proc.status) return true;
    const b = highBit(sig);
    if (proc.ignoredHigh & b) return true;
    if (!((proc.caughtHigh | proc.blockedHigh) & b)) { this.#exit(proc, { code: 128 + sig, signal: sig }); return true; }
    const queue = (proc.queue ??= []);
    if (queue.length >= RT_QUEUE_MOST) return false;
    queue.push({ signal: sig, pid: origin.pid, value: origin.value, queued: origin.queued });
    this.#realTimeDue(proc, true);
    return true;
  }

  /** Bit 31 of the signal word says whether a queued real-time signal is due (handled, not blocked). A wait for one blocked (sigtimedwait) is woken all the same. */
  #realTimeDue(proc: Proc, interrupt: boolean): void {
    const due = proc.queue!.some((q) => proc.caughtHigh & ~proc.blockedHigh & highBit(q.signal));
    if (due) Atomics.or(proc.signals, SIGNAL_WORD, RT_WAITING);
    Atomics.notify(proc.signals, SIGNAL_WORD);
    if (due && interrupt) proc.principal.interrupt();
  }

  #signal(proc: Proc, sig: number): void {
    if (proc.status) return;
    const bit = 1 << (sig - 1);
    if (sig === SIG.KILL) return this.#exit(proc, { code: 128 + sig, signal: sig });
    if (sig === SIG.CONT && proc.stopped) {
      proc.stopped = false;
      proc.continuedUnreported = true;
      for (const go of proc.resume.splice(0)) go();
      // Its parent hears of it, as of a stop (waitid with WCONTINUED reports it).
      const parent = this.#procs.get(proc.ppid);
      if (parent && !parent.status) {
        for (const wake of parent.childWaiters.splice(0)) wake();
        this.#signal(parent, SIG.CHLD);
      }
    }
    const stops = sig === SIG.STOP || sig === SIG.TSTP || sig === SIG.TTIN || sig === SIG.TTOU;
    if (sig !== SIG.STOP && proc.ignored & bit) return;
    if (sig !== SIG.STOP && (proc.caught | proc.blocked) & bit) {
      // The process deals with it: note it, and wake it if it is waiting in a call.
      Atomics.or(proc.signals, SIGNAL_WORD, bit);
      Atomics.notify(proc.signals, SIGNAL_WORD);
      if (!(proc.blocked & bit)) proc.principal.interrupt();
      return;
    }
    // The default action.
    if (sig === SIG.CHLD || sig === SIG.CONT || sig === SIG.URG || sig === SIG.WINCH) return;
    if (stops) {
      // As POSIX has it: a terminal stop signal does not stop a process whose group is
      // orphaned, because nobody would be there to continue it. A program run straight from
      // the Supervisor is in that position; a shell's jobs are not.
      if (sig !== SIG.STOP && this.#orphaned(proc.pgid)) return;
      proc.stopped = true;
      proc.stopSignal = sig;
      proc.stopReported = false;
      proc.continuedUnreported = false;
      // Calls it is waiting in are abandoned (a stopped reader must not take the next line
      // typed); the personality makes them again, and they are held until it continues.
      proc.principal.interrupt();
      const parent = this.#procs.get(proc.ppid);
      if (parent && !parent.status) {
        for (const wake of parent.childWaiters.splice(0)) wake();
        this.#signal(parent, SIG.CHLD);
      }
      return;
    }
    this.#exit(proc, { code: 128 + sig, signal: sig });
  }

  /** Ends a process: stops its worker, closes its handles and wakes whoever is waiting for it. */
  #exit(proc: Proc, status: KernelExitStatus): void {
    if (proc.status) return;
    // Its last word on the processor time it used.
    if (proc.signals) this.#user(proc);
    proc.status = status;
    proc.worker.terminate();
    this.#ended(proc.signals);
    proc.endpoint.stop();
    if (proc.threads) this.#endThreads(proc);
    proc.principal.dead = true;
    // Whatever it was waiting for in a call is abandoned.
    proc.principal.interrupt();
    proc.principal.closeAll();
    for (const wake of proc.imageWaiters.splice(0)) wake();
    proc.freezing?.done(null);
    for (const go of proc.resume.splice(0)) go();
    for (const wake of proc.waiters.splice(0)) wake(status);
    for (const wake of proc.childWaiters.splice(0)) wake();
    // Its children have nobody to wait for them any more: each reads so in its call buffer, and has the signal it asked for (PR_SET_PDEATHSIG).
    for (const child of [...this.#procs.values()]) {
      if (child.ppid !== proc.pid) continue;
      child.ppid = ORPHAN_PARENT;
      child.detached = true;
      if (child.status) { this.#procs.delete(child.pid); continue; }
      Atomics.store(child.signals, PARENT_WORD, ORPHAN_PARENT);
      Atomics.notify(child.signals, PARENT_WORD);
      const asked = Atomics.load(child.signals, PARENT_SIGNAL_WORD);
      if (asked) this.signal(child.pid, asked, proc);
    }
    const parent = proc.ppid ? this.#procs.get(proc.ppid) : undefined;
    if (parent && !parent.status) {
      // A parent that ignores SIGCHLD leaves its children to be reaped for it (POSIX): no
      // zombie, and a wait that has no other child to wait for fails with ECHILD.
      if (parent.ignored & (1 << (SIG.CHLD - 1)) || parent.noChildWait) this.#reap(parent, proc);
      for (const wake of parent.childWaiters.splice(0)) wake();
      this.#signal(parent, SIG.CHLD);
    } else if (proc.ppid !== 0) proc.detached = true;
    if (proc.detached) this.#procs.delete(proc.pid);
  }
}

/** The loader's choice of shim, from the binary's import section. */
export function pickPersonality(module: WebAssembly.Module): Personality | null {
  const from = new Set(WebAssembly.Module.imports(module).map((i) => i.module));
  // (POSIX first: programs linked against our musl port make Linux system calls through "ossys"; /usr/bin/node, the Node stub, imports only ossys_node.)
  for (const [mark, personality] of IN_WORKER) if (from.has(mark)) return personality;
  // A module with no imports at all can still be started as a WASI command.
  if (from.size === 0 && WebAssembly.Module.exports(module).some((e) => e.name === "_start")) return "wasi";
  return null;
}
