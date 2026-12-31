// Services: programs the system looks after. A service is an ordinary process,
// declared by a manifest, started and restarted here and shown apart from the user's tasks. This
// module is mechanism only: the table of services, starting them (after boot, when something
// connects to their socket, or when told), noticing when one ends and acting on its manifest,
// and the grants that come with them.
//
// Manifests come from /sys/services/*.json in the image (read once boot is over), from an
// application in /apps whose !Boot says `filer service "$APP/Name.json"` (the Filer runs it as
// *svload, and refuses the line from a !Boot elsewhere), from *svload typed at the Supervisor, and
// through the service-admin interface. Nothing else declares one.
//
// A service may have icons on the icon bar: `provides` names each as
// "icon:<side>:<sprite>:<name>". Where one stands on the bar, and whether it is seen, is the bar's
// layout's to say: each is shown for its entry there (the application's directory,
// with ":<name>" for one of several), and `side` matters only for "far-right", the system's own
// place. "applet:<name>" says the program draws an area of its own on the bar when it runs, which
// is for whoever keeps the bar's layout to start; its program is started with OSSYS_STARTED_AS=applet,
// so the !Run a double-click runs can be the same program, which then knows its role. This module shows icons from the time the service is declared (the
// system's are declared at load, so they are there with the first screen). A service started on
// demand is started by the first click, menu press or key for one of them; its program is handed
// the icons through the Wimp (hand-to) with the event that woke it, and they come back here when
// the program ends. So the program costs nothing until it is used. A service started at boot may
// have icons too (the Filer's Files and Apps): they are on the bar before its
// program runs, and a click that comes first starts it there and then.
//
// Net and the Wimp are optional (a module that will not load costs itself only):
// without Net no service can be started from a socket, without the Wimp none can have an icon, and
// such a service is reported as failed, with the reason. Everything else works.
//
// A socket in `provides` is "unix:/path" or "unix:@name" (a stream listener), or "unix-dgram:/path" (a datagram
// receiver, the Net module's: the first datagram starts the program, and those sent before it runs wait
// in the receiver's queue). The Log service is one: /dev/log. What each service writes is kept
// here, the last lines of each for *services <name>, and is also sent to /dev/log, a datagram a line
// (daemon.info for standard output, daemon.err for standard error), when something is bound there.
//
// Lookup grants live here too: *grant, *ungrant and *grants, and a manifest's `needs` and
// `users` are grants made with the service and taken away with it. The kernel keeps the table
// and makes the check; who may change it is decided by who may run the trusted commands.
//
// The module has a worker of its own: a fault or a loop here stops nothing else,
// and the kernel ends this module and loads it again. What it held goes with it (its icons leave
// the bar, its sockets close), and the programs it had started are left with nobody looking after
// them and without their icons. So each program started here is noted in the one table of this
// module's that outlives it, the kernel's grants (as a grant of MARK, which lets nothing be looked
// up); a new instance that finds such notes ends those programs as it stops a service, and then
// starts what its manifests say, as after *rmreinit.
import { barEntries, FsOpenFlags, FsReadiness, err, ok, type Caller, type DesktopEvent, type DesktopWimp, type FsDescriptor, type FsDescriptorImpl, type FsErrno, type FsPollState, type FsStat, type KernelExitStatus, type KernelModules, type Result, type SystemError, type NetLocal, type SystemServiceInfo } from "@ossys/abi";
import { programPath, type ModuleContext, type ModuleDefinition } from "@ossys/kernel";
import { launch, readFile, runImagesOf } from "./launch.ts";
import { NotAFile, waitOn } from "./net-local.ts";

const utf8 = new TextEncoder();
const text = new TextDecoder();

/** How long after boot is over the boot services start. Boot is over when the page says it has shown the desktop (the kernel's event `ossys:system/shown`); with no page (Node), at the kernel's start-up event. */
export const BOOT_DELAY_MS = 100;
/** How long after the boot services were started the commands in /sys/warm are run: the first screen's work is over by then. */
export const WARM_DELAY_MS = 1000;
const WARM_LIST = "/sys/warm";
/** If no start-up event comes (the module was loaded later), boot services start this long after it loads. */
const NO_BOOT_MS = 5000;
/** Stopping: SIGTERM, then SIGKILL if it is still there this long after. */
const KILL_AFTER_MS = 3000;
/** Restarting waits a second, doubling to thirty; five failures within a minute and it is left failed. */
const FIRST_DELAY_MS = 1000, MOST_DELAY_MS = 30_000, FAILURES = 5, FAILURE_WINDOW_MS = 60_000;
/** A service's sockets lost with the module that kept them are listened on again after this long, then at twice that, this many times. */
const REARM_MS = 1000, REARMS = 5;
/** The lines of output kept for each service. */
const KEPT_LINES = 40;
const SIGTERM = 15, SIGKILL = 9;
/** Granted to each program this module starts, so that an instance loaded after this one died knows them (it is no privileged interface: the grant gives nothing). */
const MARK = "ossys:system/services";
const SOCK_STREAM = 1, SOCK_DGRAM = 2;
/** The system log's socket, and the service there, whose own output is not sent to itself. */
const DEV_LOG = "dev/log", LOG_SERVICE = "Log";
/** Syslog's facility daemon (3) with the levels info (6) and err (3). */
const DAEMON_INFO = 3 * 8 + 6, DAEMON_ERR = 3 * 8 + 3;

export type Start = "boot" | "demand" | "manual";
export type Restart = "never" | "on-failure" | "always";
export type State = "declared" | "starting" | "running" | "stopped" | "failed";

export interface Manifest {
  name: string; version: string; program: string;
  provides: string[]; needs: string[]; users: string[];
  start: Start; restart: Restart;
}

const INTERFACE = /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*(@\d+(\.\d+){0,2})?$/;
const SOCKET = /^unix:(\/[^\0]+|@[^\0/]+)$|^unix-dgram:\/[^\0]+$/;
/** An icon on the icon bar: "icon:<side>:<sprite>:<name>". */
const ICON = /^icon:(left|right|far-right):([\w.-]+):([^\0\n]+)$/;
/** A manifest's icons, in the order it names them. */
export const iconsOf = (m: { provides: string[] }) =>
  m.provides.map((p) => ICON.exec(p)).filter((x) => x !== null).map((found) => ({ side: found[1] as "left" | "right" | "far-right", sprite: found[2]!, name: found[3]! }));
/** An area on the icon bar that the program draws itself when it runs: "applet:<name>". */
const APPLET = /^applet:[^\0\n]+$/;
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** A manifest from its JSON text, or why it is not one. */
export function parseManifest(source: string): Manifest | string {
  let v: Record<string, unknown>;
  try { v = JSON.parse(source) as Record<string, unknown>; } catch { return "it is not JSON"; }
  if (!v || typeof v !== "object") return "it is not a JSON object";
  const { name, version, program } = v;
  const provides = v.provides ?? [], needs = v.needs ?? [], users = v.users ?? [];
  const start = v.start ?? "manual", restart = v.restart ?? "never";
  if (typeof name !== "string" || !/^[A-Za-z0-9][\w.-]{0,63}$/.test(name)) return "`name` must be a word of letters, digits, '.', '-' and '_'";
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return "`version` must be x.y.z";
  if (typeof program !== "string" || !program.startsWith("/")) return "`program` must be a command line starting with a whole path";
  if (!strings(provides) || !provides.every((p) => SOCKET.test(p) || INTERFACE.test(p) || ICON.test(p) || APPLET.test(p))) return "`provides` must list \"unix:/path\", \"unix:@name\" or \"unix-dgram:/path\" sockets, \"icon:<side>:<sprite>:<name>\" icons, \"applet:<name>\" and interface names";
  if (!strings(needs) || !needs.every((n) => INTERFACE.test(n))) return "`needs` must list interface names";
  if (!strings(users) || !users.every((u) => programPath([u]) === u)) return "`users` must list whole paths";
  if (start !== "boot" && start !== "demand" && start !== "manual") return "`start` must be boot, demand or manual";
  if (restart !== "never" && restart !== "on-failure" && restart !== "always") return "`restart` must be never, on-failure or always";
  if (start === "demand" && !provides.some((p) => SOCKET.test(p) || ICON.test(p))) return "a `demand` service needs a socket or an icon in `provides` to be started by (exported interfaces are not built yet)";
  if (start === "manual" && provides.some((p) => ICON.test(p))) return "a service with an icon is started by it: its `start` must be demand or boot";
  return { name, version, program, provides, needs, users, start, restart };
}

/** Splits a command line into words (no shell: double quotes only). */
const words = (line: string): string[] => [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);

/** A running service's process, as the table sees it. */
export interface Running { pid: number; kill(signal: number): Promise<void>; ended: Promise<KernelExitStatus> }
/** A socket listened on for a service, until its program is handed it. */
export interface Held {
  close(): Promise<void>;
  /** Resolves when a connection is waiting (or the socket was closed); with false if the socket has gone with the module that kept it (Net died). */
  woken: Promise<boolean | void>;
  /** The listening socket, and how the personality is to know it (a preopen's name: "listen:<type>:<name in hex>"). */
  desc?: FsDescriptor;
  preopen?: string;
}

/** A service's icons on the bar, while this module holds them. */
export interface IconHeld {
  /** Hands them to the service's process, with the event that woke it (if one did). */
  give(pid: number, wake: DesktopEvent | null): Promise<void>;
  /** Says they are about to be given to a program that is being started: the program's asking for them waits for `give` (or `back`). */
  promise(): Promise<void>;
  /** Sends on to the process an event on one of them that came here after they were given (or as they were being). */
  pass(pid: number, event: DesktopEvent): Promise<void>;
  /** Takes them back from the process (it ended). */
  back(): Promise<void>;
  /** Takes them off the bar (the service was removed). */
  hide(): Promise<void>;
}

/** What the table needs from the system: a clock and timers (a fake one in tests), processes, sockets, icons, grants. */
export interface TableDeps {
  now(): number;
  after(ms: number, f: () => void): () => void;
  /** A process already running (made again from a suspended session) as the service's: watched until it ends. */
  adopt?(m: Manifest, pid: number): Promise<Running | string>;
  /** Starts the program (with `args` after its own, if any), handing it the sockets in `held` (they move to it, whatever happens). */
  spawn(m: Manifest, held: Held[], args?: string[]): Promise<Running | string>;
  /** Listens on the manifest's sockets. */
  listen(m: Manifest): Promise<Held[] | string>;
  /** Shows the manifest's icons, or says why they cannot be shown. */
  icon?(m: Manifest): Promise<IconHeld | string>;
  grant(program: string, iface: string): boolean;
  ungrant(program: string, iface: string): boolean;
  changed(name: string): void;
  log(message: string): void;
  /** The program of a service was started for the user (its icon used, or start-with): the desktop shows it is loading. */
  started?(pid: number): void;
  /** A start for the user is about to be made, with no pid yet: says so, and gives what to call when the start has returned. */
  soon?(): () => void;
  /** Awaited before a start for the user: what is started from then on has numbers of this run's own. */
  numbers?(): Promise<void>;
  /** There is no desktop: a service with an icon is a desktop's, and stays declared, neither shown nor started (the `ossys` command). */
  headless?: boolean;
}

interface Entry {
  m: Manifest; origin: string; state: State;
  run: Running | null; held: Held[] | null;
  restarts: number; failures: number[]; delay: number; startedAt: number;
  timer: (() => void) | null; stopping: Promise<void> | null; ended: string;
  /** Its icons, once shown (`showing` until they are, or cannot be); and the event on one that is starting it. */
  icon: IconHeld | null; showing: Promise<void> | null; wake: DesktopEvent | null;
}

const describeEnd = (s: KernelExitStatus) => (s.signal ? `signal ${s.signal}` : `code ${s.code}`);

/** The table of services and what happens to them. Exported for tests, which give it a fake clock. */
export function createTable(deps: TableDeps) {
  const table = new Map<string, Entry>();
  let booted = false;
  /** Who granted what: [program, interface base] by key, and the reasons ("*grant", or a service's name). */
  const grantSources = new Map<string, { program: string; iface: string; by: Set<string> }>();

  function setState(e: Entry, state: State): void {
    // Every change of state is logged (the kernel's ring: dmesg, and logread -k), as a service's
    // starts, stops and failures are what one looks for when something is not working.
    if (e.state !== state) deps.log(`${e.m.name}: ${state}${state === "running" && e.run ? ` (pid ${e.run.pid})` : ""}`);
    e.state = state;
    deps.changed(e.m.name);
  }

  function addGrant(program: string, iface: string, by: string): boolean {
    if (!deps.grant(program, iface)) return false;
    const key = `${program}\n${iface.replace(/@.*/, "")}`;
    const g = grantSources.get(key) ?? { program, iface, by: new Set<string>() };
    grantSources.set(key, g);
    g.by.add(by);
    return true;
  }
  /** *ungrant: takes away what *grant gave (or an application's !Boot, or a module). Null, or why it stays: a service's manifest asks for it. */
  function takeGrant(program: string, iface: string): string | null {
    const key = `${program}\n${iface.replace(/@.*/, "")}`;
    const g = grantSources.get(key);
    g?.by.delete("*grant");
    if (g && g.by.size > 0) return `${program} keeps ${iface}: ${[...g.by].join(", ")} needs it (*svkill takes a service's grants away with it)`;
    grantSources.delete(key);
    return deps.ungrant(program, iface) ? null : `${program} has no grant of ${iface} (*grants lists them)`;
  }
  function dropGrants(by: string): void {
    for (const [key, g] of grantSources) {
      if (!g.by.delete(by) || g.by.size > 0) continue;
      grantSources.delete(key);
      deps.ungrant(g.program, g.iface);
    }
  }

  async function release(e: Entry): Promise<void> {
    const held = e.held;
    e.held = null;
    for (const h of held ?? []) await h.close().catch(() => {});
  }

  /** A demand service waits for its first connection: its sockets are held here until then. */
  async function arm(e: Entry, again = 0): Promise<void> {
    if (e.held) return;
    const held = await deps.listen(e.m);
    if (table.get(e.m.name) !== e || e.state !== "declared") { if (typeof held !== "string") for (const h of held) await h.close().catch(() => {}); return; }
    // (After its sockets were lost: the module that keeps them may not be back yet, so it is tried a few times.)
    const later = () => { e.timer = deps.after(REARM_MS * 2 ** again, () => { e.timer = null; if (e.state === "declared" && table.get(e.m.name) === e) void arm(e, again + 1); }); };
    if (typeof held === "string" && again > 0 && again < REARMS) return later();
    if (typeof held === "string") { e.ended = held; deps.log(`${e.m.name}: ${held}`); setState(e, "failed"); return; }
    e.held = held;
    void Promise.race(held.map((h) => h.woken)).then((there) => {
      if (e.held !== held || e.state !== "declared" || table.get(e.m.name) !== e) return;
      if (there !== false) return void start(e);
      // The sockets have gone with the module that kept them (Net died, and is being loaded again): nobody is
      // connecting, so the program is not started; they are listened on again once the module is back.
      deps.log(`${e.m.name}: its sockets were lost; listening again`);
      e.held = null;
      for (const h of held) void h.close().catch(() => {});
      again = 0;
      later();
    });
  }

  async function start(e: Entry, args?: string[]): Promise<void> {
    if (e.state === "running" || (e.state === "starting" && !e.timer)) return;
    e.timer?.();
    e.timer = null;
    setState(e, "starting");
    // (Its icons are on their way to the bar: it is started once they are there to be handed over, or not at all.)
    if (e.showing) {
      await e.showing;
      if (e.state !== "starting" || table.get(e.m.name) !== e) return;
    }
    // A demand service is always started with its sockets, listened on now if they were not.
    let held = e.held ?? [];
    if (e.m.start === "demand" && !e.held) {
      const got = await deps.listen(e.m);
      if (typeof got === "string") return ended(e, null, got);
      held = got;
    }
    e.held = null;
    // (The program asks for its icons as soon as it runs, and may well run before its pid has come back here.)
    if (e.icon) await e.icon.promise().catch(() => {});
    // (For the user, as far as is known yet: the desktop shows a start is on its way while the program is fetched and compiled.)
    const user = e.wake !== null || args !== undefined, soon = user ? deps.soon?.() : undefined;
    if (user) await deps.numbers?.();
    const r = await deps.spawn(e.m, held, args).finally(() => soon?.());
    // (For the user: woken by its icon, at any moment until now, or started with arguments.)
    const byUser = e.wake !== null || args !== undefined;
    if (table.get(e.m.name) !== e) { if (typeof r !== "string") void r.kill(SIGKILL); return; }
    if (typeof r === "string") return ended(e, null, r);
    e.run = r;
    e.startedAt = deps.now();
    setState(e, "running");
    if (byUser) deps.started?.(r.pid);
    // (Its icon goes to it, with the click or key that woke it.)
    const wake = e.wake;
    e.wake = null;
    if (e.icon) await e.icon.give(r.pid, wake).catch(() => {});
    void r.ended.then((status) => { if (e.run === r) ended(e, status, describeEnd(status)); });
  }

  /** Its process ended (or never started: `status` null). Acts on what the manifest says. */
  function ended(e: Entry, status: KernelExitStatus | null, how: string): void {
    e.run = null;
    e.ended = how;
    e.wake = null;
    void e.icon?.back().catch(() => {});
    if (e.stopping) return setState(e, "stopped");
    const clean = status !== null && status.code === 0 && status.signal === 0;
    const now = deps.now();
    // A run as long as the window of failures starts the doubling again.
    if (status && now - e.startedAt >= FAILURE_WINDOW_MS) e.delay = FIRST_DELAY_MS;
    if (!clean) {
      e.failures = [...e.failures.filter((t) => now - t < FAILURE_WINDOW_MS), now];
      deps.log(`${e.m.name}: ${status ? `ended (${how})` : `could not be started: ${how}`}`);
      if (e.failures.length >= FAILURES) {
        deps.log(`${e.m.name}: failed ${FAILURES} times within a minute; left stopped until started by hand`);
        return setState(e, "failed");
      }
    }
    if (e.m.restart === "always" || (e.m.restart === "on-failure" && !clean)) {
      const delay = e.delay;
      e.delay = Math.min(e.delay * 2, MOST_DELAY_MS);
      setState(e, "starting");
      e.timer = deps.after(delay, () => { e.timer = null; e.restarts++; e.state = "declared"; void start(e); });
      return;
    }
    // A demand service that ended cleanly waits for the next connection.
    if (e.m.start === "demand" && clean) { setState(e, "declared"); void arm(e); return; }
    setState(e, clean ? "stopped" : "failed");
  }

  /** SIGTERM, then SIGKILL three seconds later. Resolves once it has ended. */
  function stop(e: Entry): Promise<void> {
    if (e.run && !e.stopping) deps.log(`${e.m.name}: stopping (pid ${e.run.pid})`);
    e.timer?.();
    e.timer = null;
    const run = e.run;
    if (!run) {
      if (e.stopping) return e.stopping;
      // (Resolved once its sockets are closed: a process made again from a suspended session listens on them next.)
      setState(e, "stopped");
      return release(e);
    }
    if (e.stopping) return e.stopping;
    e.stopping = (async () => {
      await run.kill(SIGTERM).catch(() => {});
      const cancel = deps.after(KILL_AFTER_MS, () => { if (e.run === run) void run.kill(SIGKILL).catch(() => {}); });
      await run.ended.catch(() => {});
      cancel();
      if (e.run === run) ended(e, null, "stopped");
    })().finally(() => { e.stopping = null; });
    return e.stopping;
  }

  /** When the system is up: what boot starts (and what is declared later starts at once). */
  const consider = (e: Entry) => {
    if (deps.headless && iconsOf(e.m).length > 0) return;
    // (A boot service's icons are on the bar before it runs; one whose icons cannot be shown is not started.)
    e.showing = show(e).finally(() => { e.showing = null; });
    if (e.m.start === "boot") void e.showing.then(() => { if (booted && e.state === "declared" && table.get(e.m.name) === e) void start(e); });
    else if (e.m.start === "demand") void e.showing.then(() => arm(e));
  };

  /** Puts a service's icon on the bar, if it has one; a service whose icon cannot be shown has failed. */
  async function show(e: Entry): Promise<void> {
    if (iconsOf(e.m).length === 0 || !deps.icon) return;
    const r = await deps.icon(e.m);
    if (table.get(e.m.name) !== e) { if (typeof r !== "string") await r.hide().catch(() => {}); return; }
    if (typeof r !== "string") { e.icon = r; return; }
    e.ended = r;
    deps.log(`${e.m.name}: ${r}`);
    setState(e, "failed");
  }

  const find = (name: string) => table.get(name) ?? [...table.values()].find((e) => e.m.name.toLowerCase() === name.toLowerCase());

  return {
    /** Declares a service. Its grants are made now, and it starts if its `start` says so. */
    declare(m: Manifest, origin: string): Result<SystemServiceInfo, SystemError> {
      if (find(m.name)) return err("exists");
      const e: Entry = { m, origin, state: "declared", run: null, held: null, restarts: 0, failures: [], delay: FIRST_DELAY_MS, startedAt: 0, timer: null, stopping: null, ended: "", icon: null, showing: null, wake: null };
      // (An application's !Run that is a script runs its !RunImage, which is the application's program as much.)
      const program = programPath(words(m.program));
      for (const iface of m.needs) for (const p of program ? [program, ...runImagesOf(program)] : []) addGrant(p, iface, `service ${m.name}`);
      for (const user of m.users) for (const iface of m.provides.filter((p) => INTERFACE.test(p))) addGrant(user, iface, `service ${m.name}`);
      table.set(m.name, e);
      deps.changed(m.name);
      consider(e);
      return ok(info(e));
    },
    async remove(name: string): Promise<Result<void, SystemError>> {
      const e = find(name);
      if (!e) return err("not-found");
      await stop(e);
      table.delete(e.m.name);
      await release(e);
      await e.icon?.hide().catch(() => {});
      e.icon = null;
      dropGrants(`service ${e.m.name}`);
      deps.changed(e.m.name);
      return ok(undefined);
    },
    async start(name: string): Promise<Result<void, SystemError>> {
      const e = find(name);
      if (!e) return err("not-found");
      if (e.stopping) await e.stopping;
      e.failures = [];
      e.delay = FIRST_DELAY_MS;
      await start(e);
      return e.state === "running" ? ok(undefined) : err("failed");
    },
    /** Starts a service that is not running with more arguments, for this run only. */
    async startWith(name: string, args: string[]): Promise<Result<void, SystemError>> {
      const e = find(name);
      if (!e) return err("not-found");
      if (e.stopping) await e.stopping;
      if (e.run || (e.state === "starting" && !e.timer)) return err("failed");
      e.failures = [];
      e.delay = FIRST_DELAY_MS;
      await start(e, args);
      return e.state === "running" ? ok(undefined) : err("failed");
    },
    async stop(name: string): Promise<Result<void, SystemError>> {
      const e = find(name);
      if (!e) return err("not-found");
      await stop(e);
      return ok(undefined);
    },
    /**
     * A process made again from a suspended session is the service's running program: the
     * sockets held while it waited are let go first, its own listener being made again in their place. Pid 0: none came
     * back, and it waits as after boot (a demand service for its sockets, a boot service started).
     */
    async adopt(name: string, pid: number): Promise<Result<void, SystemError>> {
      const e = find(name);
      if (!e) return err("not-found");
      if (e.stopping) await e.stopping;
      if (e.run || (e.state === "starting" && !e.timer)) return err("failed");
      e.timer?.();
      e.timer = null;
      await release(e);
      e.failures = [];
      e.delay = FIRST_DELAY_MS;
      if (pid === 0) {
        setState(e, "declared");
        if (e.m.start === "demand") void arm(e);
        else if (e.m.start === "boot" && booted) await start(e);
        return ok(undefined);
      }
      const r = await deps.adopt?.(e.m, pid) ?? "it cannot be done here";
      if (typeof r === "string") { deps.log(`${e.m.name}: process ${pid} could not be taken as its own: ${r}`); return err("failed"); }
      e.run = r;
      e.startedAt = deps.now();
      setState(e, "running");
      if (e.icon) await e.icon.give(r.pid, null).catch(() => {});
      void r.ended.then((status) => { if (e.run === r) ended(e, status, describeEnd(status)); });
      return ok(undefined);
    },
    async restart(name: string): Promise<Result<void, SystemError>> {
      const e = find(name);
      if (!e) return err("not-found");
      await stop(e);
      return this.start(name);
    },
    /**
     * Something happened on a service's icon while the icon was here: the user's doing, so it
     * starts the service (one that failed or was stopped too), and the program is handed the event.
     */
    wake(name: string, event: DesktopEvent): void {
      const e = find(name);
      if (!e?.icon || e.stopping) return;
      // Its program is running: the icon is on its way to it, or there already, and this was done to the icon just
      // before it left (the page's event, and this module's hearing of it, are not the same moment as the handing
      // over). It follows the icon, or a click made as the program starts would be lost.
      if (e.run) { void e.icon.pass(e.run.pid, event).catch(() => {}); return; }
      // (On its way up already, at boot: the first thing the user did on its icon goes to it with the icon.)
      if (e.state === "starting") { e.wake ??= event; return; }
      e.failures = [];
      e.delay = FIRST_DELAY_MS;
      e.wake = event;
      if (e.state !== "declared") e.state = "declared";
      void release(e).then(() => start(e));
    },
    /** The system is up: boot services start. */
    boot(): Promise<void>[] {
      booted = true;
      return [...table.values()].filter((e) => e.m.start === "boot" && e.state === "declared" && !(deps.headless && iconsOf(e.m).length > 0)).map((e) => start(e));
    },
    get booted() { return booted; },
    list: () => [...table.values()].map(info),
    find: (name: string) => { const e = find(name); return e ? info(e) : null; },
    pids: () => [...table.values()].flatMap((e) => (e.run ? [e.run.pid] : [])),
    grant: (program: string, iface: string) => addGrant(program, iface, "*grant"),
    ungrant: takeGrant,
  };

  function info(e: Entry): SystemServiceInfo {
    const { name, version, program, provides, needs, start, restart } = e.m;
    return { name, version, program, provides, needs, start, restart, state: e.state, pid: e.run?.pid ?? 0, restarts: e.restarts, ended: e.ended, origin: e.origin };
  }
}

/** A watch on the table: readable while some service has changed since the last read, which gives their names. */
class Watch extends NotAFile implements FsDescriptorImpl {
  readonly names = new Set<string>();
  readonly waiting: (() => void)[] = [];
  closed = false;
  readonly watches: Set<Watch>;
  constructor(watches: Set<Watch>) { super(); this.watches = watches; }
  note(name: string): void {
    this.names.add(name);
    for (const w of this.waiting.splice(0)) w();
  }
  #state(): FsPollState { return { ready: this.names.size > 0 ? FsReadiness.readable : 0, bytes: 0 }; }
  async read(len: number, caller: Caller): Promise<Result<Uint8Array, FsErrno>> {
    while (this.names.size === 0) if ((await waitOn(this.waiting, caller)) === "intr") return err("intr");
    const out = utf8.encode([...this.names].map((n) => `${n}\n`).join("")).subarray(0, len);
    this.names.clear();
    return ok(out);
  }
  async poll(want: number, timeoutMs: number, caller: Caller): Promise<Result<FsPollState, FsErrno>> {
    if (!(this.#state().ready & want) && timeoutMs !== 0 && (await waitOn(this.waiting, caller, timeoutMs)) === "intr") return err("intr");
    return ok(this.#state());
  }
  async waitReadable(timeoutMs: number, caller: Caller): Promise<Result<boolean, FsErrno>> {
    const r = await this.poll(FsReadiness.readable, timeoutMs, caller);
    return r.ok ? ok((r.value.ready & FsReadiness.readable) !== 0) : r;
  }
  stat(): Result<FsStat, FsErrno> { return ok({ kind: "unknown", size: 0n, mtimeNs: 0n, mode: 0o444, ino: 0n, dev: 0n, nlink: 1 }); }
  drop(): void { this.closed = true; this.watches.delete(this); }
}

/** An abstract name's bytes, or a path's and its NUL, as sun_path holds them. */
function socketName(where: string): Uint8Array {
  return where.startsWith("@") ? new Uint8Array([0, ...utf8.encode(where.slice(1))]) : new Uint8Array([...utf8.encode(where), 0]);
}
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const rel = (path: string) => path.replace(/^\/+/, "") || ".";

export default {
  manifest: {
    title: "Services", version: "0.10.4", kind: "js", entry: "modules/services", isolation: "worker",
    exports: ["ossys:system/services@0.4.0", "ossys:system/service-admin@0.4.0"],
    grantOnly: ["ossys:system/service-admin@0.4.0"],
    imports: ["ossys:fs/fileswitch@0.3", "ossys:kernel/process@0.2", "ossys:system/env@1"],
    // (Sockets for services started on demand, and icons for those with one: looked up when first wanted.)
    optional: ["ossys:net/local@0.2", "ossys:desktop/wimp@0.31", "ossys:kernel/modules@0.2"],
    events: ["ossys:system/startup", "ossys:system/shown"],
    commands: [
      { name: "services", syntax: "*services [<name>]", help: "Lists the services: name, version, state, process, what each provides, restarts. With a name, also the last lines it wrote." },
      { name: "svload", syntax: "*svload <manifest>", help: "Declares a service from its manifest (a JSON file) and starts it if its start says so.", trusted: true },
      { name: "svkill", syntax: "*svkill <name>", help: "Stops a service and forgets it, with its grants.", trusted: true },
      { name: "svensure", syntax: "*svensure <name> [<version>]", help: "Succeeds if the service is declared at that version or newer, starting it if it is not running.", trusted: true },
      { name: "svstart", syntax: "*svstart <name>", help: "Starts a declared service.", trusted: true },
      { name: "svstop", syntax: "*svstop <name>", help: "Stops a service (SIGTERM, then SIGKILL after three seconds).", trusted: true },
      { name: "svreinit", syntax: "*svreinit <name>", help: "Stops a service and starts it again.", trusted: true },
      { name: "grant", syntax: "*grant <program> <interface>", help: "Lets the program (a whole path; a directory covers the programs in it) look up a privileged interface, such as ossys:desktop/windows@0.1.", trusted: true },
      { name: "ungrant", syntax: "*ungrant <program> <interface>", help: "Takes away what *grant gave, named as *grants lists it. A program that has looked the interface up already keeps it until it ends.", trusted: true },
      { name: "grants", syntax: "*grants", help: "Lists the programs granted privileged interfaces." },
    ],
  },
  // (Its argument "headless", the `ossys` command's: there is no desktop, so the services with icons are left declared,
  // and /sys/warm is not run, as each run is a process of its own. "sparing", a phone's: /sys/warm is not run there either.)
  async init(ctx: ModuleContext, args = "") {
    const headless = args.split(/\s+/).includes("headless"), sparing = args.split(/\s+/).includes("sparing");
    const fs = await ctx.lookup("ossys:fs/fileswitch@0.3");
    const procs = await ctx.lookup("ossys:kernel/process@0.2");
    const vars = await ctx.lookup("ossys:system/env@1");
    /** An optional interface: looked up the first time it is wanted, and null if no module provides it (then, and from then on). */
    const optional = <T>(name: "ossys:net/local@0.2" | "ossys:desktop/wimp@0.31") => {
      let found: Promise<T | null> | null = null;
      // (`again`: looked up afresh, for when the module that provided it has been loaded again and the handle held is revoked.)
      return (again = false) => (found = (again ? null : found) ?? (ctx.lookup(name) as Promise<T>).catch(() => null));
    };
    const netLocal = optional<NetLocal>("ossys:net/local@0.2");
    /** This run's numbers were set (once). */
    let numbered: Promise<void> | null = null;
    const wimpOf = optional<DesktopWimp>("ossys:desktop/wimp@0.31");
    /** The services' icons, by id, and whether this module is polling for their events. */
    const icons = new Map<number, string>();
    let polling = false;
    /** (Each start promises its icons under a number of its own: icon.promise.) */
    let batches = 0;
    let stopped = false;
    /** How many services are being started and are not yet processes. */
    let starting = 0;
    const watches = new Set<Watch>();
    const output = new Map<string, string[]>();
    const withRoot = async <T>(f: (root: FsDescriptor) => Promise<T>): Promise<T | null> => {
      const root = await fs.rootAsync();
      if (!root.ok) return null;
      try { return await f(root.value); } finally { await root.value.dropAsync().catch(() => {}); }
    };

    // An instance before this one died if the kernel's grants still note programs it started (`final` takes the
    // notes away). Those still running are ended, as a service is stopped; nothing is started here until they have gone.
    const noted = (ctx.grants?.() ?? []).filter(([, iface]) => iface === MARK).map(([program]) => program);
    const cleared = (async () => {
      if (noted.length === 0) return;
      const left = (await procs.listAsync()).filter((p) => noted.includes(programPath(p.args)));
      ctx.log(`an earlier instance died: ending what it had started (${left.map((p) => `${p.name} ${p.pid}`).join(", ") || "nothing is running"})`);
      await Promise.all(left.map(async (p) => {
        const gone = await procs.watchAsync(p.pid);
        if (!gone.ok) return;
        await procs.killAsync(p.pid, SIGTERM);
        const went = await gone.value.waitReadableAsync(KILL_AFTER_MS);
        if (!went.ok || !went.value) { await procs.killAsync(p.pid, SIGKILL); await gone.value.waitReadableAsync(-1); }
        await gone.value.dropAsync().catch(() => {});
      }));
      for (const program of noted) ctx.ungrant?.(program, MARK);
    })().catch((e) => ctx.log(`ending what an earlier instance started: ${String(e)}`));

    /** Where /dev/log is (its key, "fs:<dev>:<ino>"), found when first wanted; null if it is not a socket. */
    let logKey: Promise<string | null> | null = null;
    /** Lines on their way to /dev/log, one after another so that they arrive in order. */
    let logging = Promise.resolve();
    /** Sends a service's lines to the system log, if anything is bound at /dev/log; nothing waits for it. */
    const forward = (name: string, pid: number, priority: number, lines: string[]) => {
      if (name === LOG_SERVICE || lines.length === 0) return;
      logging = logging.then(async () => {
        logKey ??= withRoot(async (root) => {
          const st = await root.statAtAsync(DEV_LOG);
          return st.ok && st.value.kind === "socket" ? `fs:${st.value.dev}:${st.value.ino}` : null;
        }).catch(() => null);
        const key = await logKey;
        const local = key ? await netLocal() : null;
        if (!key || !local) return;
        for (const line of lines) {
          const r = await local.sendDatagramAsync(key, utf8.encode(`<${priority}>${name}[${pid}]: ${line}`), new Uint8Array(0), false).catch(() => null);
          // (Nobody bound there, or the Net module gone: the rest are not tried.)
          if (!r?.ok) break;
        }
      }).catch(() => {});
    };
    /**
     * The output of processes being made again from a suspended session (`output-for`), by pid, until `adopt` says
     * whose service each is (`name`): the lines so far, with their priorities, and how many of its pipes are still open.
     */
    type Thawed = { name: string | null; held: [priority: number, line: string][]; open: number };
    const thawed = new Map<number, Thawed>();
    /** Keeps what a service writes (`to`: its name, or a thawed process's entry until it is adopted), line by line, as it comes, and sends it on to the system log. */
    const collect = (to: string | Thawed, pid: number, priority: number, from: FsDescriptor) => void (async () => {
      const keep = (lines: string[]) => {
        const name = typeof to === "string" ? to : to.name;
        if (name === null) { const t = to as Thawed; t.held = [...t.held, ...lines.map((l): [number, string] => [priority, l])].slice(-KEPT_LINES); return; }
        output.set(name, [...(output.get(name) ?? []), ...lines].slice(-KEPT_LINES));
        forward(name, pid, priority, lines);
      };
      let partial = "";
      for (;;) {
        const r = await from.readAsync(4096);
        if (!r.ok || r.value.length === 0) break;
        const lines = (partial + text.decode(r.value, { stream: true })).split("\n");
        partial = lines.pop()!;
        keep(lines);
      }
      if (partial) keep([partial]);
      await from.dropAsync().catch(() => {});
      // (A thawed process that ended before it was adopted: what it wrote goes with it.)
      if (typeof to !== "string" && --to.open === 0 && thawed.get(pid) === to) thawed.delete(pid);
    })().catch(() => {});

    /** The last start by pid told to the desktop. */
    let told: Promise<unknown> = Promise.resolve();
    const table = createTable({
      headless,
      now: () => performance.now(),
      after: (ms, f) => { const t = setTimeout(f, ms); return () => clearTimeout(t); },
      grant: (program, iface) => ctx.grant?.(program, iface) ?? false,
      ungrant: (program, iface) => ctx.ungrant?.(program, iface) ?? false,
      changed: (name) => { for (const w of watches) w.note(name); },
      log: (message) => ctx.log(message),
      started: (pid) => void (told = wimpOf().then((wimp) => wimp?.startingAsync(pid)).catch(() => {})),
      // (The Filer does this at its own start, in the same way: `session_pids`, session.c. But the bar's icons may be pressed before it runs, and a
      // Terminal would then have a number of boot's, which another run has too: a suspended session with it could not come back there.
      // Whichever is later changes nothing unless its number is higher.)
      numbers: () => (numbered ??= (async () => {
        const out = await withRoot((root) => root.openAtAsync("dev/null", FsOpenFlags.write, 0));
        if (!out?.ok) return;
        try {
          const modules = await ctx.lookup("ossys:kernel/modules@0.2") as KernelModules;
          await modules.runCommandAsync(`sessionpids ${10_000 + crypto.getRandomValues(new Uint32Array(1))[0]! % 80_000}`, out.value);
        } finally { await out.value.dropAsync().catch(() => {}); }
      })().catch(() => {})),
      soon: () => {
        const held = wimpOf().then((wimp) => wimp?.startingSoonAsync()).catch(() => undefined);
        // (Let go a moment later, once the start by pid has been said, so that the dots do not go out between the two.)
        return () => void held.then(async (r) => { await new Promise((f) => setTimeout(f, 0)); await told; if (r?.ok) await r.value.dropAsync(); }).catch(() => {});
      },
      async listen(m) {
        // (What an instance that died had started may still hold these sockets: not until it has gone.)
        await cleared;
        const held: Held[] = [];
        const sockets = m.provides.filter((p) => SOCKET.test(p)).map((p) => p.slice(p.indexOf(":") + 1));
        const kinds = m.provides.filter((p) => SOCKET.test(p)).map((p) => (p.startsWith("unix-dgram:") ? SOCK_DGRAM : SOCK_STREAM));
        let local = sockets.length ? ((await netLocal()) ?? (await netLocal(true))) : null;
        if (sockets.length && !local) return "sockets are not available: the Net module is not loaded";
        for (const [i, where] of sockets.entries()) {
          const kind = kinds[i]!;
          let key = where;
          if (!where.startsWith("@")) {
            // A name in the file tree: the socket's node, made if it is not there (one left by an earlier listener is used again).
            const st = await withRoot(async (root) => {
              let made = await root.makeNodeAtAsync(rel(where), "socket", 0o777);
              if (!made.ok && made.error === "noent") {
                // (Its directory too, if that is missing: /tmp is empty at boot, and X's socket is in /tmp/.X11-unix.)
                const dirs = rel(where).split("/").slice(0, -1);
                for (let i = 1; i <= dirs.length; i++) await root.createDirAtAsync(dirs.slice(0, i).join("/"), 0o777).catch(() => {});
                made = await root.makeNodeAtAsync(rel(where), "socket", 0o777);
              }
              if (!made.ok && made.error !== "exist") return made;
              return root.statAtAsync(rel(where));
            });
            if (!st?.ok) return `cannot make the socket ${where} (${st?.error ?? "no file system"})`;
            if (st.value.kind !== "socket") return `${where} is there and is not a socket`;
            key = `fs:${st.value.dev}:${st.value.ino}`;
          }
          const name = socketName(where);
          // (A call that fails outright: the Net module died and the interface held is the dead one's. It is looked up again, once.)
          // (A datagram socket is a receiver bound there: what is sent before the program runs waits in its queue.)
          const open = (l: NetLocal) => (kind === SOCK_DGRAM ? l.bindDatagramAsync(key, name) : l.listenAsync(key, name, SOCK_STREAM, 128));
          const r = await open(local!).catch(async () => {
            local = await netLocal(true);
            return local ? open(local).catch(() => null) : null;
          });
          if (!r) {
            for (const h of held) await h.close().catch(() => {});
            return "sockets are not available: the Net module is not loaded";
          }
          if (!r.ok) {
            for (const h of held) await h.close();
            return `cannot listen on ${where} (${r.error})`;
          }
          const desc = r.value;
          held.push({ close: () => desc.dropAsync(), woken: desc.waitReadableAsync(-1).then(() => true, () => false), desc, preopen: `listen:${kind}:${hex(name)}` });
        }
        return held;
      },
      async icon(m) {
        const specs = iconsOf(m);
        const wimp = await wimpOf();
        if (!wimp) return "icons are not available: the Wimp module is not loaded";
        // (The far right is the system's own place; every other icon is shown where the bar's layout lists its entry.)
        const entries = barEntries(programPath(words(m.program)) || m.program, specs.filter((spec) => spec.side !== "far-right").map((spec) => spec.name));
        const made = await Promise.all(specs.map((spec) => (spec.side === "far-right" ? wimp.createIconAsync(spec.name, spec.sprite, spec.side) : wimp.createPlacedIconAsync(spec.name, spec.sprite, entries.shift()!))));
        const shown = made.flatMap((r) => (r.ok ? [r.value] : []));
        const refused = made.find((r) => !r.ok);
        if (refused && !refused.ok) {
          for (const icon of shown) await icon.dropAsync().catch(() => {});
          return `its icon cannot be shown (${refused.error})`;
        }
        const ids = await Promise.all(shown.map((icon) => icon.idAsync()));
        for (const id of ids) icons.set(id, m.name);
        if (!polling) void poll(wimp);
        return {
          give: async (pid, wake) => {
            // (The event goes with the icon it is about; the others are handed over with none.)
            for (const [i, icon] of shown.entries()) {
              const id = ids[i]!;
              await icon.handToAsync(pid, wake && wake.target === id ? wake : { kind: "none", target: id, button: 0, index: -1, text: "", shift: false, x: 0, y: 0 });
            }
          },
          promise: async () => { const batch = ++batches; await Promise.all(shown.map((icon) => icon.promiseAsync(batch))); },
          // (Handing an icon again to the process that has it passes the event and changes nothing: the Wimp's rule.)
          pass: async (pid, event) => { await shown[ids.indexOf(event.target)]?.handToAsync(pid, event); },
          back: async () => { for (const icon of shown) await icon.takeBackAsync(); },
          hide: async () => { for (const [i, icon] of shown.entries()) { icons.delete(ids[i]!); await icon.dropAsync(); } },
        };
      },
      async adopt(m, pid) {
        const gone = await procs.watchAsync(pid);
        if (!gone.ok) return "it is not running";
        for (const p of [programPath(words(m.program)), ...runImagesOf(programPath(words(m.program)))]) if (p) ctx.grant?.(p, MARK);
        // Its output, given it at the thaw (`output-for`), is the service's from now on, as a started program's is: what it
        // wrote meanwhile first.
        const out = thawed.get(pid);
        if (out) {
          thawed.delete(pid);
          out.name = m.name;
          output.set(m.name, out.held.map(([, line]) => line));
          for (const [priority, line] of out.held) forward(m.name, pid, priority, [line]);
          out.held = [];
        }
        // (Not its parent's: how it ended is not known, and it is taken as clean, as a demand service waits again after.)
        return {
          pid,
          kill: async (signal) => { await procs.killAsync(pid, signal); },
          ended: gone.value.waitReadableAsync(-1).then(async () => { await gone.value.dropAsync().catch(() => {}); return { code: 0, signal: 0 } as KernelExitStatus; }),
        };
      },
      async spawn(m, held, args = []) {
        const more = held.flatMap((h) => (h.desc && h.preopen ? [{ name: h.preopen, dir: h.desc }] : []));
        const stdin = await withRoot((root) => root.openAtAsync("dev/null", FsOpenFlags.read, 0));
        const [outR, outW] = await procs.pipeAsync();
        const [errR, errW] = await procs.pipeAsync();
        if (!stdin?.ok) {
          for (const d of [outR, outW, errR, errW, ...more.map((p) => p.dir)]) await d.dropAsync().catch(() => {});
          return "/dev/null cannot be opened";
        }
        starting++;
        await cleared;
        for (const p of [programPath(words(m.program)), ...runImagesOf(programPath(words(m.program)))]) if (p) ctx.grant?.(p, MARK);
        // (Why it was started, for a program with more than one role: an applet's is the icon bar's. Its !Run is the one a double-click runs.)
        const why: [string, string][] = m.provides.some((p) => p.startsWith("applet:")) ? [["OSSYS_STARTED_AS", "applet"]] : [];
        const child = await launch({ fs, procs, vars }, [...words(m.program), ...args], "/", [stdin.value, outW, errW], more, why).finally(() => { starting--; });
        if (typeof child === "string") {
          await outR.dropAsync().catch(() => {});
          await errR.dropAsync().catch(() => {});
          return child;
        }
        output.set(m.name, []);
        const pid = await child.pidAsync();
        collect(m.name, pid, DAEMON_INFO, outR);
        collect(m.name, pid, DAEMON_ERR, errR);
        return {
          pid,
          kill: async (signal) => { await child.killAsync(signal); },
          ended: child.waitAsync().then(async (status) => { await child.dropAsync().catch(() => {}); return status; }),
        };
      },
    });

    /** Events on the services' icons while they are here: each starts its service. */
    async function poll(wimp: DesktopWimp): Promise<void> {
      polling = true;
      while (!stopped) {
        const e = await wimp.pollAsync(-1).catch(() => null);
        if (!e?.ok) break;
        const name = icons.get(e.value.target);
        if (name) table.wake(name, e.value);
      }
      polling = false;
    }

    /** Declares the manifest in a file (its bytes, if they have been read already). Returns a sentence if it could not be. */
    async function load(path: string, read?: Uint8Array | null): Promise<string | null> {
      const at = path.startsWith("/") ? path : `${(await fs.getDirAsync()).replace(/\/+$/, "")}/${path}`;
      const bytes = read === undefined ? await withRoot((root) => readFile(root, at, 64 * 1024)) : read;
      if (!bytes) return `cannot read ${path}`;
      const m = parseManifest(text.decode(bytes));
      if (typeof m === "string") return `${path} is not a service manifest: ${m}`;
      const r = table.declare(m, at);
      return r.ok ? null : `a service called '${m.name}' is declared already`;
    }

    // The image's manifests are read now, together and without holding the boot up, so that a
    // service's icon is on the first screen; boot waits for no service: those that start at boot
    // start once the kernel says boot is over (and the desktop has been shown).
    const image = (async () => {
      // In as few turns as may be: each is a call to the kernel's worker, which is busy with boot, and
      // the icons are wanted on the first screen. (Nothing closed is waited for; the Wimp is looked up meanwhile.)
      void wimpOf();
      const root = await fs.rootAsync();
      if (!root.ok) return;
      const dir = await root.value.openAtAsync("sys/services", FsOpenFlags.read | FsOpenFlags.directory, 0);
      const list = dir.ok ? await dir.value.readDirAsync() : dir;
      if (dir.ok) void dir.value.dropAsync().catch(() => {});
      const names = list.ok ? list.value.map((e) => e.name).filter((n) => n.endsWith(".json")).sort() : [];
      // (Read together, declared in the order of their names. A regular file, whole, of at most 64 KiB.)
      const read = await Promise.all(names.map(async (n) => {
        const file = await root.value.openAtAsync(`sys/services/${n}`, FsOpenFlags.read, 0);
        if (!file.ok) return null;
        const [st, bytes] = await Promise.all([file.value.statAsync(), file.value.readAsync(64 * 1024)]);
        void file.value.dropAsync().catch(() => {});
        return st.ok && bytes.ok && st.value.kind === "regular" && st.value.size === BigInt(bytes.value.length) ? bytes.value : null;
      }));
      void root.value.dropAsync().catch(() => {});
      for (const [i, n] of names.entries()) {
        const failed = await load(`/sys/services/${n}`, read[i] ?? null);
        if (failed) ctx.log(failed);
      }
      performance.mark("ossys:services declared");
    })().catch((e) => ctx.log(`/sys/services: ${String(e)}`));
    const boot = async () => {
      if (table.booted) return;
      clearTimeout(bootTimer);
      performance.mark("ossys:services start");
      await image;
      await Promise.all(table.boot());
      performance.mark("ossys:services started");
      // (Warmed once in a session: not again by an instance loaded after another died.)
      if (noted.length || headless || sparing) return;
      warmTimer = setTimeout(() => void warm().catch((e) => ctx.log(`warm: ${String(e)}`)), WARM_DELAY_MS);
      (warmTimer as unknown as { unref?: () => void }).unref?.();
    };
    // Once boot is over and its services have had their start, each command in /sys/warm (one to a
    // line) is run once, with nothing to read and nowhere to write, so that the first program the
    // user starts in that language does not wait for it to be compiled: the kernel keeps compiled
    // programs, and a browser that compiles a function when it is first called (Chromium) has by
    // then compiled what a start calls. Nothing waits for this, so they run one after another; a
    // program some process is already running (the style's applets, in Python) is left out.
    let warmTimer: ReturnType<typeof setTimeout> | undefined;
    const warm = async (): Promise<void> => {
      // (A service still on its way to being a process, on a slow machine: its program is not in the list yet.)
      if (starting) { warmTimer = setTimeout(() => void warm().catch(() => {}), WARM_DELAY_MS); return; }
      const list = await withRoot((root) => readFile(root, WARM_LIST, 64 * 1024));
      if (!list) return;
      const running = new Set((await procs.listAsync()).map((p) => p.args[0]));
      for (const line of text.decode(list).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/"))) {
        const argv = words(line);
        if (stopped || running.has(argv[0])) continue;
        const stdio = await withRoot(async (root) => {
          const opened = await Promise.all([FsOpenFlags.read, FsOpenFlags.write, FsOpenFlags.write].map((how) => root.openAtAsync("dev/null", how, 0)));
          if (opened.every((d) => d.ok)) return opened.map((d) => d.value!);
          for (const d of opened) if (d.ok) await d.value.dropAsync().catch(() => {});
          return null;
        });
        if (!stdio) return;
        const child = await launch({ fs, procs, vars }, argv, "/", stdio);
        if (typeof child === "string") { ctx.log(`${WARM_LIST}: ${child}`); continue; }
        await child.waitAsync();
        await child.dropAsync().catch(() => {});
      }
      performance.mark("ossys:services warmed");
    };
    let bootTimer: ReturnType<typeof setTimeout> | undefined;
    // (Loaded in place of an instance that died, boot is long over: its services start as soon as the old ones have gone.)
    const bootIn = (ms: number) => {
      clearTimeout(bootTimer);
      bootTimer = setTimeout(() => void boot().catch((e) => ctx.log(`boot: ${String(e)}`)), ms);
      (bootTimer as unknown as { unref?: () => void }).unref?.();
    };
    bootIn(NO_BOOT_MS);
    if (noted.length) void cleared.then(() => bootIn(BOOT_DELAY_MS));

    const named = async (tail: string, out: { write(t: string): Promise<void> }, syntax: string): Promise<string | null> => {
      const name = tail.split(/\s+/)[0] ?? "";
      if (!name) { await out.write(`Syntax: ${syntax}\n`); return null; }
      if (!table.find(name)) { await out.write(`No service called '${name}'\n`); return null; }
      return name;
    };

    return {
      exports: {
        "ossys:system/services@0.4.0": {
          list: () => table.list(),
          watch: () => { const w = new Watch(watches); watches.add(w); return w; },
          output: (name) => { const s = table.find(name); return s ? ok(output.get(s.name) ?? []) : err("not-found"); },
        },
        "ossys:system/service-admin@0.4.0": {
          declare: (manifest, origin) => {
            const m = parseManifest(manifest);
            if (typeof m === "string") { ctx.log(`declare: ${m}`); return err("invalid"); }
            return table.declare(m, origin);
          },
          remove: (name) => table.remove(name),
          start: (name) => table.start(name),
          startWith: (name, args) => table.startWith(name, args),
          stop: (name) => table.stop(name),
          restart: (name) => table.restart(name),
          adopt: (name, pid) => table.adopt(name, pid),
          async outputFor(pid) {
            // (Made as `spawn` makes a started service's: two pipes, read here.)
            const [outR, outW] = await procs.pipeAsync();
            const [errR, errW] = await procs.pipeAsync();
            const out: Thawed = { name: null, held: [], open: 2 };
            thawed.set(pid, out);
            collect(out, pid, DAEMON_INFO, outR);
            collect(out, pid, DAEMON_ERR, errR);
            return [outW, errW];
          },
        },
      },
      async command(name, tail, out) {
        switch (name) {
          case "services": {
            const only = tail.split(/\s+/)[0];
            const all = table.list().filter((s) => !only || s.name.toLowerCase() === only.toLowerCase());
            if (only && all.length === 0) { await out.write(`No service called '${only}'\n`); return 1; }
            if (all.length === 0) { await out.write("No services\n"); return 0; }
            const width = Math.max(4, ...all.map((s) => s.name.length));
            await out.write(`${"Name".padEnd(width)}  Version  State     Pid  Restarts  Provides\n`);
            for (const s of all) {
              await out.write(`${s.name.padEnd(width)}  ${s.version.padEnd(7)}  ${s.state.padEnd(8)} ${String(s.pid || "-").padStart(4)}  ${String(s.restarts).padStart(8)}  ${s.provides.join(" ") || "-"}\n`);
            }
            if (only) {
              const s = all[0]!;
              await out.write(`Program: ${s.program}\nStart: ${s.start}, restart: ${s.restart}\nFrom: ${s.origin}\n${s.needs.length ? `Needs: ${s.needs.join(" ")}\n` : ""}${s.ended ? `Last ended: ${s.ended}\n` : ""}`);
              for (const line of output.get(s.name) ?? []) await out.write(`| ${line}\n`);
            }
            return 0;
          }
          case "svload": {
            const path = tail.trim();
            if (!path) { await out.write("Syntax: *svload <manifest>\n"); return 1; }
            const why = await load(path);
            if (why) { await out.write(`${why}\n`); return 1; }
            return 0;
          }
          case "svkill": case "svstart": case "svstop": case "svreinit": {
            const which = await named(tail, out, `*${name} <name>`);
            if (!which) return 1;
            const r = await (name === "svkill" ? table.remove(which) : name === "svstart" ? table.start(which) : name === "svstop" ? table.stop(which) : table.restart(which));
            if (r.ok) return 0;
            await out.write(`'${which}' could not be started: ${table.find(which)?.ended || r.error}\n`);
            return 1;
          }
          case "svensure": {
            const [which = "", version = "0.0.0"] = tail.split(/\s+/).filter(Boolean);
            if (!which) { await out.write("Syntax: *svensure <name> [<version>]\n"); return 1; }
            const s = table.find(which);
            if (!s) { await out.write(`Service '${which}' is not declared\n`); return 1; }
            const want = version.split(".").map(Number), have = s.version.split(".").map(Number);
            if (want.length !== 3 || want.some(Number.isNaN)) { await out.write(`'${version}' is not a version\n`); return 1; }
            const cmp = have[0]! - want[0]! || have[1]! - want[1]! || have[2]! - want[2]!;
            if (cmp < 0) { await out.write(`Service '${which}' is older than ${version}\n`); return 1; }
            if (s.state === "running" || s.state === "starting") return 0;
            if (s.start === "demand" && s.state === "declared") return 0; // (Listening: it starts when used.)
            const r = await table.start(s.name);
            if (!r.ok) { await out.write(`'${s.name}' could not be started: ${table.find(s.name)?.ended || r.error}\n`); return 1; }
            return 0;
          }
          case "grants": {
            const all = (ctx.grants?.() ?? []).filter(([, iface]) => iface !== MARK);
            await out.write(all.length ? all.map(([program, iface]) => `${program}  ${iface}\n`).join("") : "No grants\n");
            return 0;
          }
          case "ungrant": {
            const [program, iface, ...rest] = tail.split(/\s+/).filter(Boolean);
            if (!program || !iface || rest.length) { await out.write("Syntax: *ungrant <program> <interface>\n"); return 1; }
            const why = iface.replace(/@.*/, "") === MARK ? `${iface} is not a grant to take away` : table.ungrant(program, iface);
            if (why === null) return 0;
            await out.write(`${why}\n`);
            return 1;
          }
          case "grant": {
            const [program, iface, ...rest] = tail.split(/\s+/).filter(Boolean);
            if (!program || !iface || rest.length) { await out.write("Syntax: *grant <program> <interface>\n"); return 1; }
            if (table.grant(program, iface)) return 0;
            await out.write(`Cannot grant ${iface} to ${program}: give the program's whole path (or its directory's) and an interface name\n`);
            return 1;
          }
        }
        return 1;
      },
      event(topic) {
        // Boot is over when the page has shown the desktop, not when the kernel has loaded its modules: the
        // kernel can be well ahead of the page. The kernel says so with `shown` (at once where no page will
        // tell it, as in Node); if none comes within NO_BOOT_MS of start-up (a page that could not put
        // anything up), the start-up event is all there is.
        if (!table.booted) bootIn(topic === "ossys:system/shown" ? BOOT_DELAY_MS : NO_BOOT_MS);
      },
      async final() {
        stopped = true;
        clearTimeout(bootTimer);
        clearTimeout(warmTimer);
        for (const s of table.list()) await table.remove(s.name);
        for (const [program, iface] of ctx.grants?.() ?? []) if (iface === MARK) ctx.ungrant?.(program, MARK);
      },
    };
  },
} satisfies ModuleDefinition;
