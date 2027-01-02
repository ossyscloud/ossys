// Wimp: the window manager's kernel half. It keeps the list of windows and icons, who owns
// each, and a queue of events per owner. The screen (the page) draws them and does the moving,
// resizing, stacking and closing by itself, so nothing here or in any program can hold the
// desktop up: a program finds out what happened when it next polls.
import { BAR_EDITING, BAR_LAYOUT, CHOICES_OPTION, choicesOf, SAVED_OPTION, savedOf, UNSAVED_OPTION, err, isStoredOption, FsOpenFlags, FOLDERS_STATE_OPTION, HOME_OFFERS_OPTION, HOME_OPTION, ok, presetOf, STYLE_DEFAULTS, STYLES, styleOf, tabsOn, DEVICE_OPTION, isProfileOption, PROFILE_OPTION, PROFILE_OPTIONS, PROFILE_OPTIONS_OPTION, PROFILE_USE_OPTION, profileUseOf, type BarPlace, type Caller, type DesktopChoosingImpl, type DesktopControl, type DesktopDetail, type DesktopError, type DesktopEvent, type DesktopFileAnswer, type DesktopFileAsk, type DesktopFormOptions, type DesktopFurniture, type DesktopHandedOver, type DesktopIconImpl, type DesktopInputEvent, type DesktopItem, type DesktopKeys, type DesktopKind, type DesktopPlacedControl, type DesktopPointingImpl, type DesktopQuestionImpl, type DesktopRoom, type DesktopRow, type DesktopSight, type DesktopTerminalStyle, type DesktopTypingImpl, type DesktopWindow, type DesktopWindowImpl, type DesktopWindowText, type FsDescriptor, type FsDescriptorImpl, type KernelProcessInfo, type Result, type SystemServiceAdmin, type SystemServiceInfo } from "@ossys/abi";
import { OSSYS_VERSION, programPath, type CheckpointPart, type ConsolePort, type DisplayCommand, type ModuleDefinition } from "@ossys/kernel";
import type { ScreenCommand, ScreenEvent } from "./screen.ts";
import { checkpointOf, NOT_SEALED, SEALED_1_REFUSED, snapshotKey, type Bound, type CheckpointApi, type Held, type SnapshotStore, type Thawed } from "./checkpoint-api.ts";
import { readFile } from "./launch.ts";
import { lend, reachOf, splitAbsolute } from "./fileswitch.ts";
import { createTerminal, deviceNumber, terminalsOf, TTY_INO, type Terminal } from "./tty.ts";
import { treesOf } from "./trees.ts";

/** How long a shell has to act on a hangup when its Terminal window goes, before it is ended outright (the Terminal's own grace). */
const HANG_GRACE_MS = 1500;
const SIGHUP = 1, SIGKILL = 9, SIGCONT = 18;
/** How long an owner has to collect a close-request before its window is closed anyway. */
const CLOSE_GRACE_MS = 3000;
/** How soon after the user acted on a program's windows it may open a browser tab without the user being asked. */
const GESTURE_MS = 2000;
/** How long take-icons waits for icons that were promised to be handed over (milliseconds). */
const PROMISE_MS = 10_000;
/** Events that come from the user doing something to the owner's windows, icons or menus. */
const GESTURES = new Set<DesktopEvent["kind"]>(["icon-click", "menu-choice", "form-button", "item-click", "item-open", "window-menu", "pointer-down", "key-press", "key-down", "document-link", "box-choice"]);
/** The only kind of address a program may have opened in a browser tab. */
export const webAddress = (url: string): string | null => {
  try {
    const u = new URL(url);
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password ? u.href : null;
  } catch { return null; }
};

const NOTHING: DesktopEvent = { kind: "none", target: 0, button: 0, index: -1, text: "", shift: false, x: 0, y: 0 };
/**
 * The items of a drop, which the page sends a line each. A name may hold a line break too, and then says no more than
 * itself (ADR 0169): from a viewer an item is one of the viewer's own (`items`; the longest that fits), and what is none of
 * them is taken whole; from the computer (no `items`) each begins at a "/", which no name there holds.
 */
export function droppedItems(data: string, items?: readonly { data: string }[]): string[] {
  if (!data.includes("\n")) return [data];
  if (!items) return data.split(/\n(?=\/)/);
  const out: string[] = [];
  for (let rest = data; rest; ) {
    let item = "";
    for (const i of items) if (i.data.length > item.length && (rest === i.data || rest.startsWith(`${i.data}\n`))) item = i.data;
    out.push((item ||= rest));
    rest = rest.slice(item.length + 1);
  }
  return out;
}
/** Text from a program that is to be one line of an event's. */
const oneLine = (t: string) => t.replace(/[\n\r\t]/g, " ");
const event = (kind: DesktopEvent["kind"], target: number, more: Partial<DesktopEvent> = {}): DesktopEvent => ({ ...NOTHING, kind, target, ...more });

/** What raw input says about an event, beside it in the queue. */
type Details = Omit<DesktopInputEvent, "event">;
const NO_DETAILS: Details = { code: "", key: "", location: 0, modifiers: 0, buttons: 0, repeat: false, time: 0, dx: 0, dy: 0 };
type Queued = DesktopEvent & { details?: Details };
/** The plain event, as poll gives it. */
const plain = (e: Queued): DesktopEvent => ({ kind: e.kind, target: e.target, button: e.button, index: e.index, text: e.text, shift: e.shift, x: e.x, y: e.y });
/** Raw input's kinds as the queue has them (focus-in is the ordinary window-focus). */
const RAW_KIND = { "key-down": "key-down", "key-up": "key-up", "text": "text-input", "pointer-down": "pointer-down", "pointer-up": "pointer-up", "pointer-move": "pointer-move", "wheel": "wheel", "enter": "pointer-enter", "leave": "pointer-leave", "focus-in": "window-focus", "focus-out": "focus-out", "pointer-lock": "pointer-lock", "grab-ended": "grab-ended" } as const;

interface Queue { events: Queued[]; wake: (() => void) | null }

/** The kinds of window that can be tabs of one frame: not boxes, save boxes, forms or the pinboard. */
const GROUPABLE = new Set(["terminal", "icons", "text", "table", "canvas", "document"]);
/** The kinds of window the window list lists: the same, applications' windows. */
const LISTED = GROUPABLE;
/** How long after its last window goes a program that is not kept resident is ended. */
const LAST_WINDOW_MS = 500;
/** Windows a program cannot place (set-position) nor open a form beside: the desktop puts these itself. */
const UNPLACED = new Set(["box", "save", "pinboard"]);
/** Windows that come and go with what the user is doing: always shown on the workspace in use. */
const TRANSIENT = new Set(["box", "save", "form"]);
/** Controls that hold no value of the user's. */
const UNVALUED = new Set(["heading", "label", "button", "label-box", "sprite"]);
/** The unstored option that tells the page a start the user waits for is under way. */
const STARTING = "desktop.starting";
/** Reduced motion (stored: "" follows the browser, "on", "off"); "system.reduced-motion" reads it as it applies. */
const REDUCED_MOTION = "desktop.reduced-motion";
/**
 * How long the busy dots may show for one start with nothing to show for it. Long enough for the
 * slowest first start of a session (a GTK program under X: the X server's start, then the
 * program's own of several seconds and more on a loaded machine), short enough that a program
 * that never makes a window (a service, a tool) does not leave them for long.
 */
const STARTING_MOST_MS = 30_000;
/** The interface for the window list, which a process looks up only if granted it. */
const WINDOWS_ID = "ossys:desktop/windows@0.2.0";
/** Ending the session: also granted, not for every process. */
const SESSION_ID = "ossys:desktop/session@0.6.0";
/** How long after a no the command `angus` may not ask again whether a question may be sent (ADR 0183). */
const REFUSED_MS = 10_000;
/** Bytes of a picture that the page is asked to draw in its question (show-picture, ADR 0185). */
const PICTURE_MOST = 250_000;
/** The page's question, for !Angus alone (ADR 0171). */
const CONSENT_ID = "ossys:desktop/consent@0.11.0";
/** The page's events that are not the user doing something (the count of the rest reads as "system.activity"). */
/** A program of the system image: what nothing may be mounted over (Configure ▸ Storage's SYSTEM_TOPS). */
const SYSTEM_PROGRAM = /^\/(bin|usr|sbin|lib|apps)\//;
const QUIET_EVENTS = new Set(["pointer", "theme-values", "rasterised", "time-zone", "system", "options", "applet-size", "starting-over", "update-ready", "frame-state", "window-tasks", "window-app"]);
/** Where suspended sessions are kept; each session's frozen processes are `processes` in its directory, sealed. */
const SNAPSHOTS = "/home/!Boot/snapshots";
/**
 * A session's parts sealed under the account's key: its frozen processes (a table, its pages in `packs/` beside it), the
 * Filer's archive of its files, and what session.json would otherwise say of the user's work (`details`: the `resume`
 * lines, the windows' layout with terminals' text and directories and windows' titles, what ran in words), ADR 0106.
 */
const SEALED_PARTS = ["processes", "files", "details"] as const;
type SealedPart = (typeof SEALED_PARTS)[number];
/**
 * How the Wimp answers the Filer with a pipe's end for a session's archive or details, "transfer <number>" (and, for
 * what the Filer reads, " <bytes>"): the end is take-transfer's, by that number, the Filer's alone. Never a file: /tmp
 * is read and written by confined programs, which are never frozen and run on through a checkpoint (ADR 0116).
 */
const TRANSFER = "transfer ";
/** What a pipe of a session's holds before a write waits (the most a pipe may: F_SETPIPE_SZ's), and the pieces written. */
const SESSION_PIPE = 1 << 20;
/** How "seal" is answered with no key for suspended sessions, before why: the session is kept without its files. */
const UNKEPT = "unkept ";
/**
 * The application a process is, for the page to remember a choice by: the directory it is in (!Edit's is Edit, and
 * /usr/libexec/gimp's gimp), else its name, if it is the system's or a command. "" for a script of the user's, whose name is a file's.
 */
function appOf(p: { name: string; args: string[] } | undefined): string {
  if (!p) return "";
  const path = programPath(p.args), first = p.args[0] ?? "";
  return /^\/(?:(?:[^/]+\/)*!|usr\/libexec\/)([^/]+)\//.exec(path)?.[1] ?? (SYSTEM_PROGRAM.test(path) || (!first.includes("/") && first === p.name) ? p.name : "");
}
/** Where the system's Filer service is declared from (the image's, read-only): only its process may ask FILES_OPTION. */
const FILER_SERVICE = "/sys/services/filer.json";
/** How the Filer asks for a session's files to be sealed or opened, and is answered (`sessionFiles`). */
const FILES_OPTION = "system.session-files";
/**
 * How the Filer says what it started a program as, "<pid>" and its words, with tabs between: a suspend's lines name that, not
 * what the program is by then, so that it is started again through its application's !Run, with all that sets.
 */
const STARTED_OPTION = "system.program-started";
/** How long a Terminal's processes have to come to a wait when a session is suspended. */
const FREEZE_MS = 2000;
/** How many times a suspend tries to freeze a desktop program it found busy (BUSY), and how long it waits between. */
const FREEZE_TRIES = 5, FREEZE_AGAIN_MS = 250;
/** What a freeze says of a program caught mid-work: at a wait its wait-path list does not name (freeze.ts), or at none in FREEZE_MS. */
const BUSY = /at a wait its wait-path list does not name|did not come to a wait in time/;
/** A session's name: a leaf name of SNAPSHOTS. */
// eslint-disable-next-line no-control-regex -- control characters are what is refused
const SESSION_NAME = /^[^/.\0-\x1f][^/\0-\x1f]{0,99}$/;
/** How long an end of a save handed over through a pipe waits to be taken (take-transfer) before it is dropped. */
const TRANSFER_MS = 30_000;
/** The most one program may hand another (hand), and how long that waits: for a program that receives it, then to be taken. */
const HANDED_MOST = 1 << 18, HANDED_MS = 30_000;
/** What a descriptor holds from where it is, to its end or HANDED_MOST bytes, and the descriptor dropped. */
async function readAll(from: FsDescriptor): Promise<Uint8Array> {
  const data = new Uint8Array(HANDED_MOST);
  let at = 0;
  try {
    while (at < HANDED_MOST) {
      const r = await from.readAsync(Math.min(1 << 16, HANDED_MOST - at));
      if (!r.ok || !r.value.length) break;
      data.set(r.value, at);
      at += r.value.length;
    }
  } finally { void from.dropAsync().catch(() => {}); }
  return data.slice(0, at);
}
/** An applet's width: 16 to 1024 pixels, or 0 for the room the bar has left. */
const appletWidth = (width: number) => width === 0 || (width >= 16 && width <= 1024);
/** Node programs, whose state is the browser's engine's and is never frozen. Python and QuickJS take route b. */
const NODE = /(^|\/)node$/;
/** Where a session's own pids begin (the kernel's *sessionpids), and its programs' window and icon numbers. */
const SESSION_PIDS = 1000;
const SESSION_NUMBERS = 1_000_000;

/**
 * Who a caller is, as one number: what windows, icons and event queues are kept by. Process
 * ids and module ids are counted separately and overlap, so a module's is made negative:
 * otherwise the process with the Filer's number would share the Filer's queue of events.
 */
const who = (caller: Caller): number => (caller.kind === "process" ? caller.id : -1 - caller.id);

/** What a recovery copy is sealed as (`seal-copy`): a role, never a session's "<name>/<part>". */
const RECOVERY_LABEL = "recovery";

/** Who hears a terminal window's input: its process group, what is given each piece (null: only to look again, the size having changed), and what gives the terminal back those not taken. */
interface Hearing { group: number; give(piece: DesktopKeys | null): void; back(): void }

/** Whose a window is, as the screen marks it (ADR 0135). */
interface Mark { task: string; personality: string; confined: boolean; system: boolean }

/** A menu's entries as the screen takes them. */
const menuEntries = (entries: { text: string; info: string[]; parent: number; disabled: boolean; field?: string; ticked: boolean; keys: string; separator: boolean }[]) =>
  entries.map((e) => ({ text: e.text, info: [...e.info], parent: e.parent, disabled: e.disabled, field: e.field ?? null, ticked: e.ticked, keys: e.keys, separator: e.separator }));

export default {
  manifest: {
    title: "Wimp", version: "0.66.0", kind: "js", entry: "modules/wimp", isolation: "kernel",
    exports: ["ossys:desktop/wimp@0.49.0", WINDOWS_ID, SESSION_ID, CONSENT_ID], grantOnly: [WINDOWS_ID, SESSION_ID, CONSENT_ID], imports: ["ossys:kernel/process@0.2", "ossys:fs/fileswitch@0.3", "ossys:system/env@1", "ossys:kernel/modules@0.2", "ossys:kernel/events@0.7"],
    // (The X service is frozen with the desktop's X programs at a suspend, and given back to Services at a resume.)
    optional: ["ossys:system/services@0.2", "ossys:system/service-admin@0.3"],
    commands: [
      { name: "desktop", syntax: "*desktop", help: "Shows the desktop. F12 switches between it and this console." },
      { name: "iconsprites", syntax: "*iconsprites <directory> [<prefix>_]", help: "Loads the sprites in a directory (SVG or PNG files, named as the sprites) into the desktop's sprite pool, each replacing any of its name: the sprite applied last is the one shown. With a prefix, only the sprites whose names begin so." },
    ],
  },
  async init(ctx) {
    const display = ctx.host.display;
    /** What the screen is told beyond the kernel's DisplayCommand (desktop 0.29.0: screen.ts). */
    const screen = (command: ScreenCommand) => display?.send(command as DisplayCommand);
    const procs = await ctx.lookup("ossys:kernel/process@0.2");
    ctx.grant?.("/apps/Utilities/!Angus", "ossys:desktop/consent@0.3");
    /** An asker as the page names it. ("": a module of the system's, whose question the page asks as its own.) */
    const askerCalled = async (caller: Caller) => (caller.kind === "process" ? (await procs.listAsync().catch(() => [])).find((p) => p.pid === caller.id)?.name || "a program" : "");
    /** The question being asked, if any: one at a time. */
    let asked: { id: number; end(yes: boolean, also: boolean, chosen?: boolean[]): void; window?(w: (DesktopWindowText & { picture?: Uint8Array }) | null): void } | null = null, askedId = 0, refusedUntil = -Infinity;
    /** Asks one of the page's questions (consent.wit). `covers`: what else its yes is to count for, which the page holds to its own words. `pictures`: what show-picture has it draw. */
    const askPage = async (kind: DesktopKind | "show-picture", details: DesktopDetail[], also: boolean, covers: string | undefined, caller: Caller, pictures?: Uint8Array[]): Promise<Result<DesktopQuestionImpl, string>> => {
      if (!display) return err("There is no screen to ask on.");
      if (asked) return err("Another question is waiting for an answer.");
      // (Any program can start the command that asks this: one that is told no is not to fill the screen with it. ADR 0183.)
      if (kind === "ask-model" && performance.now() < refusedUntil) return err("You said no to a question like this a moment ago.");
      const id = ++askedId;
      let settle!: (a: { yes: boolean; also: boolean }) => void;
      const answered = new Promise<{ yes: boolean; also: boolean }>((done) => { settle = done; });
      const mine = { id, end(yes: boolean, also: boolean) { if (asked === mine) asked = null; if (kind === "ask-model" && !yes) refusedUntil = performance.now() + REFUSED_MS; settle({ yes, also }); } };
      asked = mine;
      const withdraw = () => { if (asked !== mine) return; screen({ type: "consent-withdraw", id }); mine.end(false, false); };
      const task = await askerCalled(caller);
      screen({ type: "consent-ask", id, task, kind, details: details.map((d) => [d.name, d.value]), also, covers, ...(pictures && { pictures }), keyboard: [...windows.values()].some((w) => w.focused && w.open && w.owner === who(caller)) });
      return ok({ answer: () => answered, withdraw, drop: withdraw });
    };
    /** Has the user point at a window (consent.wit). `sight`: whether a picture of one can be given; undefined, for a caller that takes none. */
    const askPoint = async (to: string, most: number, sight: DesktopSight | undefined, caller: Caller): Promise<Result<DesktopPointingImpl, string>> => {
      if (!display) return err("There is no screen to ask on.");
      if (asked) return err("Another question is waiting for an answer.");
      const id = ++askedId;
      let settle!: (w: DesktopWindowText | undefined) => void, picture: Uint8Array | undefined;
      const answered = new Promise<DesktopWindowText | undefined>((done) => { settle = done; });
      const window = (w: (DesktopWindowText & { picture?: Uint8Array }) | null) => {
        if (asked === mine) asked = null;
        picture = w?.picture;
        settle(w ? { title: w.title, program: w.program, text: w.text, cut: w.cut } : undefined);
      };
      const mine = { id, end: () => window(null), window };
      asked = mine;
      const withdraw = () => { if (asked !== mine) return; screen({ type: "consent-withdraw", id }); window(null); };
      const task = await askerCalled(caller);
      // (Taken back meanwhile.)
      if (asked === mine) screen({ type: "consent-point", id, task, to, most, ...(sight && { sight }), own: [...windows.values()].filter((w) => w.owner === who(caller)).map((w) => w.number) });
      return ok({ answer: () => answered, picture: () => picture, withdraw, drop: withdraw });
    };
    /** Who waits for the page to say what room there is (windows.wit, `room`), by the number each asked with. */
    const roomHeard = new Map<number, (room: DesktopRoom) => void>();
    let roomAsked = 0;
    const terminals = terminalsOf(ctx.host);
    const fs = await ctx.lookup("ossys:fs/fileswitch@0.3");
    let nextId = 1;
    // A session's programs (pids from SESSION_PIDS) number their windows and icons from SESSION_NUMBERS,
    // apart from boot's: a frozen program's are made again under theirs at a resume, above any made since.
    // (From a thousand for each pid up to the first such program's: pids begin at a number of the run's own, so what was
    // opened in one run before a session's resume there has not the numbers of what was frozen in another.)
    let sessionId = 0;
    const numberFor = (owner: number) => (owner < SESSION_PIDS ? nextId++ : (sessionId ||= SESSION_NUMBERS + (owner % 1_000_000) * 1000, sessionId++));
    const queues = new Map<number, Queue>();
    const queue = (owner: number): Queue => {
      let q = queues.get(owner);
      if (!q) queues.set(owner, (q = { events: [], wake: null }));
      return q;
    };
    /** When each owner was last acted on by the user (see GESTURES), for open-url. */
    const gestures = new Map<number, number>();
    const post = (owner: number, event: Queued) => {
      if (GESTURES.has(event.kind)) gestures.set(owner, Date.now());
      const q = queue(owner);
      q.events.push(event);
      q.wake?.();
    };

    /**
     * A Terminal window has gone, and its terminal has hung up on the foreground group. The shell
     * itself (the leader of that group's session) is hung up on too, even if stopped, and ended
     * outright a little later if it is still there: it may ignore the hangup, or be too busy to
     * hear it. This is done here, not left to the window's owner, which may have been killed (that
     * is one way its windows go). Only a shell that is the owner's to end: its child, or an orphan
     * (the owner has gone); never the session of a program that merely made a terminal window.
     */
    const endSession = (tasks: KernelProcessInfo[], group: number, owner: number) => {
      const session = tasks.find((t) => t.group === group)?.session;
      const leader = tasks.find((t) => t.pid === session);
      if (!leader || (leader.ppid > 1 && leader.ppid !== owner)) return;
      const signal = (sig: number) => void procs.killAsync(leader.pid, sig).catch(() => {});
      signal(SIGHUP);
      signal(SIGCONT);
      setTimeout(() => signal(SIGKILL), HANG_GRACE_MS);
    };

    class Window implements DesktopWindowImpl {
      readonly number: number;
      open = true;
      /** For a terminal window: the screen's end of the terminal, and the terminal itself. */
      port: ConsolePort | null = null;
      tty: Terminal | null = null;
      /** The process the window was made on behalf of (shown-for: an X server's window, its client's), if any. */
      client = 0;
      /** A terminal window's N in /dev/ttyN. */
      ttyNumber = 0;
      kind: "terminal" | "icons" | "text" | "save" | "box" | "table" | "canvas" | "pinboard" | "form" | "document" = "terminal";
      /** For a document window: how far down it is scrolled, as last heard. */
      scrolled = 0;
      /** For a form: each control's value as last heard. */
      values = new Map<string, string>();
      /** For a form: its fields with the option `secret` (a password, a key), whose text a snapshot never holds. */
      secrets: string[] = [];
      /** Whose it is, as the screen marks it (ADR 0135: the kernel's account, never the program's word), once known; and whether it asks a secret, as last told. */
      mark: Mark | null = null;
      askedSecret = false;
      /** Tells the screen again whose it is when whether it asks a secret has changed (a form's controls set again). */
      secretsSet() { if (this.mark && this.askedSecret !== this.secrets.length > 0) tellOwner(this); }
      /** In a form of placed controls: each radio of a group, by name, and its group (so that values follow the group). */
      groups = new Map<string, string>();
      /** Whether the owner is asked before the window closes (and so before the session ends). */
      asks = false;
      /** For the Wimp's own form (Suspend's question, `askRefused`): takes its buttons and its closing, which its owner never hears of. */
      answer: ((button: string) => void) | null = null;
      /** Whether the window keeps its size (set-fixed): such a window is never a tab. */
      fixed = false;
      /** For a Terminal window (not a console): the shell on it does not outlive it (endSession). */
      shell = false;
      /** For a terminal window: whether OSSys's own Terminal made it (or a module), and who hears its input in the terminal's place (hear-keys, ADR 0183). */
      ours = false;
      hears: Hearing | null = null;
      /** For a console: whether anything has been written to it. */
      wrote = false;
      /** Running while the owner has a close-request it has not collected. */
      closing: ReturnType<typeof setTimeout> | undefined;
      /** For a text window: its text as last heard from the screen, and whether the owner knows it changed. */
      text = "";
      told = false;
      selection: [number, number] = [0, 0];
      /** For a terminal window: the text selected in it, as last heard from the screen. */
      picked = "";
      /** The owner's note of what the window stands for. */
      data = "";
      /** For the window list: its title, and how the screen last said it was. */
      title = "";
      shown = true;
      workspace = 0;
      iconised = false;
      focused = false;
      group = 0;
      front = true;
      place = { x: 0, y: 0, width: 0, height: 0, z: 0 };
      readonly owner: number;
      /**
       * Made with create-canvas-with: it hears where it is moved to and when it is iconised; a popup
       * (never listed, never a tab); the window it belongs to.
       */
      managed = false;
      popup = false;
      transientFor = 0;
      /** A canvas a press does not bring to the front (set-click-raise, desktop 0.29.0): its focus does not either. */
      stays = false;
      /** Shown scaled to fit (set-fit), as last asked. */
      fitted = false;
      constructor(owner: number, number = numberFor(owner)) { this.owner = owner; this.number = number; }
      get listed() { return this.open && this.shown && !this.popup && LISTED.has(this.kind); }

      id() { return this.number; }
      /** What each item of an icons window is, for a save box's icon dropped on one (see "item-drop"). */
      items: { sprite: string; data: string }[] = [];
      setItems(items: DesktopItem[]) {
        this.items = items.map((i) => ({ sprite: i.sprite, data: i.data }));
        if (this.open && (this.kind === "icons" || this.kind === "pinboard")) display?.send({ type: "window-items", id: this.number, items: items.map((i) => ({ name: i.name, sprite: i.sprite, data: i.data, detail: i.detail, x: i.x, y: i.y })) });
      }
      setText(text: string) {
        if (!this.open || this.kind !== "text") return;
        this.text = text;
        this.told = false;
        display?.send({ type: "window-text", id: this.number, text });
      }
      /** For a document window: whether it has an editor (edit-in-document, desktop 0.41.0), whose text and selection are then kept here as a text window's are. */
      editing = false;
      get typed() { return this.kind === "text" || (this.kind === "document" && this.editing); }
      editInDocument(at: string, text: string, language: string) {
        if (!this.open || this.kind !== "document") return;
        this.editing = at !== "";
        this.text = this.editing ? text : "";
        this.selection = [0, 0];
        this.told = false;
        screen({ type: "document-editor", id: this.number, at: at.slice(0, 200), text: this.text, language: language.length <= 32 ? language : "" });
      }
      getText(): Result<string, DesktopError> {
        if (!this.typed) return err("invalid");
        this.told = false;
        return ok(this.text);
      }
      getSelection(): [number, number] { return [...this.selection]; }
      select(start: number, end: number) {
        if (!this.open || !this.typed) return;
        this.selection = [start, end];
        display?.send({ type: "text-select", id: this.number, start, end });
      }
      setWrap(wrap: boolean) { if (this.open && this.kind === "text") display?.send({ type: "text-wrap", id: this.number, wrap }); }
      insert(text: string) { if (this.open && this.typed) display?.send({ type: "text-insert", id: this.number, text }); }
      undo(redo: boolean) { if (this.open && this.kind === "text") display?.send({ type: "text-undo", id: this.number, redo }); }
      setStyle(font: string, size: number, invert: boolean) {
        if (!this.open || (this.kind !== "text" && this.kind !== "document")) return;
        const known = ["monospace", "sans-serif", "serif"].includes(font) ? font : "monospace";
        display?.send({ type: "text-style", id: this.number, font: known, size: Math.min(72, Math.max(6, size)), invert });
      }
      setTextView(numbers: boolean, language: string) {
        if (this.open && this.kind === "text") display?.send({ type: "text-view", id: this.number, numbers, language: language.length <= 32 ? language : "" });
      }
      setData(data: string) { this.data = data; }
      setHelp(text: string) { if (this.open) display?.send({ type: "window-help", id: this.number, text }); }
      setSize(width: number, height: number) {
        const least = this.managed ? 1 : 16;
        if (this.open && this.kind === "canvas" && width >= least && width <= 8192 && height >= least && height <= 8192 && width * height <= 4096 * 4096) display?.send({ type: "window-size", id: this.number, width, height });
      }
      /** Where its contents go (any window of the owner's but boxes and the pinboard, desktop 0.21.0; the screen tells create-canvas-with's windows and placed forms where they went). */
      setPosition(x: number, y: number) {
        if (this.open && !UNPLACED.has(this.kind) && Math.abs(x) <= 65535 && Math.abs(y) <= 65535) display?.send({ type: "window-position", id: this.number, x, y });
      }
      raise() { if (this.open) display?.send({ type: "window-raise", id: this.number }); }
      /** The keyboard too, but never taken from another program: only while it is with one of the owner's windows, or none. */
      focus() {
        const holder = [...windows.values()].find((w) => w.focused && w.open);
        if (!this.open || this.popup || (holder && holder.owner !== this.owner)) return;
        if (this.stays) screen({ type: "window-act", id: this.number, act: "keyboard" });
        else display?.send({ type: "window-act", id: this.number, act: "raise" });
      }
      /** Whether a press in a canvas brings it to the front (desktop 0.29.0; RISC OS's windows: not). */
      setClickRaise(raise: boolean) {
        if (!this.open || this.kind !== "canvas") return;
        this.stays = !raise;
        screen({ type: "window-click-raise", id: this.number, raise });
      }
      /** A canvas drawn finer than the desktop (desktop 0.32.0): so many of its own pixels to each of the desktop's. */
      setDensity(density: number): boolean {
        if (!this.open || this.kind !== "canvas" || !(density >= 1 && density <= 8)) return false;
        screen({ type: "window-density", id: this.number, density });
        return true;
      }
      /** A canvas shown scaled to fit its window (desktop 0.33.0). */
      setFit(fit: boolean): boolean {
        if (!this.open || this.kind !== "canvas") return false;
        screen({ type: "window-fit", id: this.number, fit });
        this.fitted = fit;
        return true;
      }
      /** A fitted canvas's shape apart from its pixels', and its smoothing (desktop 0.40.0, ADR 0154). */
      setFitShape(width: number, height: number, smooth: boolean): boolean {
        if (!this.open || !this.fitted || (width === 0) !== (height === 0)) return false;
        screen({ type: "window-fit-shape", id: this.number, width, height, smooth });
        return true;
      }
      /** A popup stacked with one of its owner's other windows, directly above it (desktop 0.29.0; a RISC OS pane). */
      setPaneOf(parent: number): boolean {
        const under = parent ? windows.get(parent) : undefined;
        if (!this.open || !this.popup || (parent && (!under || !under.open || under.popup || under.owner !== this.owner || under === this))) return false;
        screen({ type: "window-pane", id: this.number, parent });
        return true;
      }
      /** Which of its furniture a canvas shows, tool by tool (desktop 0.35.0; a RISC OS window's flags). */
      setFurniture(furniture: DesktopFurniture): boolean {
        if (!this.open || this.kind !== "canvas" || !this.managed || this.popup) return false;
        const { title, back, close, toggle, vertical, horizontal, resize } = furniture;
        screen({ type: "window-furniture", id: this.number, furniture: { title, back, close, toggle, vertical, horizontal, resize } });
        return true;
      }
      iconise() { if (this.open && !this.popup) display?.send({ type: "window-act", id: this.number, act: "iconise" }); }
      /** A pointer grab: one program's at a time, for a canvas with raw input. */
      grabPointer(on: boolean): boolean {
        if (!display || !this.open) return false;
        if (!on) {
          if (grabbing === this) { grabbing = null; display.send({ type: "pointer-grab", id: this.number, on: false }); }
          return true;
        }
        if (!this.raw || this.kind !== "canvas" || (grabbing && grabbing.open && grabbing.owner !== this.owner)) return false;
        if (grabbing && grabbing !== this && grabbing.open) display.send({ type: "pointer-grab", id: grabbing.number, on: false });
        grabbing = windows.get(this.number) ?? null;
        display.send({ type: "pointer-grab", id: this.number, on: true });
        return true;
      }
      /** Whether a pixel surface was attached (such a canvas keeps its own size: no work area). */
      surface = false;
      /** The token of the surface attached last (0: none), for a suspended session to attach it again. */
      surfaceToken = 0;
      /** A canvas's work area (desktop 0.25.0): the page scrolls it; 0 by 0 takes it away. With a surface (0.28.0), the owner draws what is seen. */
      setExtent(width: number, height: number): boolean {
        const none = width === 0 && height === 0;
        if (!this.open || this.kind !== "canvas" || this.popup || (this.raw && !this.surface)) return false;
        if (!none && (width < 1 || height < 1 || width > 16384 || height > 16384 || width * height > 16_777_216)) return false;
        display?.send({ type: "window-extent", id: this.number, width, height, ...(this.surface ? { surface: true } : {}) });
        return true;
      }
      setScroll(x: number, y: number) { if (this.open && this.kind === "canvas") display?.send({ type: "window-scroll", id: this.number, x, y }); }
      /** A drag out of a canvas (desktop 0.28.0): the page ends it with item-sent, wherever it goes. */
      startDrag(image: { width: number; height: number; data: Uint8Array }, name: string): Result<void, DesktopError> {
        if (this.kind !== "canvas" || image.width < 1 || image.height < 1 || image.width > 128 || image.height > 128 || image.data.length !== image.width * image.height * 4) return err("invalid");
        if (!this.open) return err("closed");
        display?.send({ type: "canvas-drag", id: this.number, width: image.width, height: image.height, rgba: image.data.slice(), name: name.replace(/[/\\]/g, "") });
        return ok(undefined);
      }
      /** A canvas's owner hears the wheel over it (desktop 0.27.0): the page sends it unless the canvas has raw input or a work area. */
      setWheel(on: boolean): boolean {
        if (!this.open || this.kind !== "canvas") return false;
        display?.send({ type: "window-wheel", id: this.number, on });
        return true;
      }
      setFixed(fixed: boolean) {
        this.fixed = fixed;
        if (this.open) display?.send({ type: "window-fixed", id: this.number, fixed });
      }
      /**
       * Moves this window into another window's frame as a tab. Only the owner
       * may move it, and only into a window that can hold tabs, while tabs are on. Where it is
       * shown is the page's business: it may still refuse (a window it cannot group).
       */
      groupWith(other: number, caller: Caller): boolean {
        const into = windows.get(other);
        if (!display || !this.open || who(caller) !== this.owner || !into || into === this) return false;
        if (!tabsOn(options.get("desktop.style") ?? "", options.get("windows.tabs") ?? "")) return false;
        if (!GROUPABLE.has(this.kind) || !GROUPABLE.has(into.kind) || this.fixed || into.fixed || this.popup || into.popup) return false;
        display.send({ type: "window-group", id: this.number, with: other });
        return true;
      }
      setAskClose(ask: boolean) {
        this.asks = ask;
        if (this.open) display?.send({ type: "window-ask", id: this.number, ask });
      }
      shownFor(pid: number) {
        if (!this.open || pid < 2) return;
        this.client = pid;
        appeared(pid);
      }
      setMenuClose(tell: boolean) {
        if (this.open) display?.send({ type: "window-menu-close", id: this.number, tell });
      }
      setTerminalStyle(style: DesktopTerminalStyle) {
        if (!this.open || !this.tty) return;
        // (Only what the screen can show: sizes within reason, and colours that are colours.)
        const colour = (c: string, or: string) => (/^(#[0-9a-f]{3,8}|[a-z]+|rgba?\([\d\s.,%/]+\))$/i.test(c.trim()) ? c.trim() : or);
        // A terminal nothing has been written to is still being set up: it keeps its size in characters.
        display?.send({ type: "terminal-style", id: this.number, keep: this.wrote, style: {
          fontSize: Math.min(72, Math.max(6, style.fontSize)), foreground: colour(style.foreground, "#e5e5e5"), background: colour(style.background, "#000000"),
          palette: style.palette.slice(0, 16).map((c) => colour(c, "#000000")), scrollback: Math.min(100000, style.scrollback),
          cursor: style.cursor, blink: style.blink, bell: style.bell,
        } });
      }
      selectedText() { return this.picked; }
      setToolbar(controls: DesktopControl[]) {
        if (!this.open) return;
        display?.send({ type: "window-toolbar", id: this.number, controls: plainControls(this.barSet(controls, 0)) });
      }
      setBottomBar(controls: DesktopControl[]) {
        if (this.open) screen({ type: "window-bottom-bar", id: this.number, controls: plainControls(this.barSet(controls, 1)) });
      }
      /** The names of what each of the window's two toolbars was last given. */
      readonly #bars: [string[], string[]] = [[], []];
      /** One of them set: its controls, those to `keep` what the user wrote with that. (A toolbar's values sit with a form's: a window is one or the other.) */
      barSet(controls: DesktopControl[], at: 0 | 1): DesktopControl[] {
        const had = this.values;
        controls = controls.map((c) => (c.kind === "field" && c.options.includes("keep") && had.has(c.name) ? { ...c, value: had.get(c.name)! } : c));
        if (this.kind === "form") return controls;
        const gone = this.#bars[at];
        this.#bars[at] = controls.map((c) => c.name);
        this.values = new Map([...[...had].filter(([n]) => !gone.includes(n)), ...valuesOf(controls)]);
        this.secrets = [...this.secrets.filter((n) => !gone.includes(n)), ...secretsOf(controls)];
        this.secretsSet();
        return controls;
      }
      setStatus(text: string) { if (this.open) display?.send({ type: "window-status", id: this.number, text }); }
      setDocument(html: string, base: string, at: string) {
        if (!this.open || this.kind !== "document") return;
        this.picked = "";
        display?.send({ type: "document-set", id: this.number, html, base, at });
      }
      frameUrl(url: string) {
        const href = webAddress(url);
        if (!this.open || this.kind !== "document") return;
        this.picked = "";
        // (Anything that is not a web address is refused at once, as a framed site that will not show is.)
        if (href) display?.send({ type: "document-frame", id: this.number, url: href });
        else post(this.owner, event("frame-state", this.number, { text: "refused", index: 1 }));
      }
      findText(text: string, matchCase: boolean, backwards: boolean): boolean | Promise<boolean> {
        if (!this.open || this.kind !== "document" || !text || !display) return false;
        // The page searches (only it has the document) and answers; a stuck page is not waited for.
        return new Promise((resolve) => {
          const request = nextRequest++;
          const timer = setTimeout(() => { finding.delete(request); resolve(false); }, 5000);
          finding.set(request, (found) => { clearTimeout(timer); resolve(found); });
          display.send({ type: "document-find", id: this.number, request, text, matchCase, backwards });
        });
      }
      scrollPosition() { return this.scrolled; }
      shownText(most: number): Result<string, DesktopError> | Promise<Result<string, DesktopError>> {
        if (!this.open) return err("closed");
        if (!this.tty || !display) return err("invalid");
        // The page has the text, and answers; a stuck page is not waited for.
        return new Promise((resolve) => {
          const request = nextRequest++;
          const timer = setTimeout(() => { reading.delete(request); resolve(err("no-display")); }, 5000);
          reading.set(request, (text) => { clearTimeout(timer); reading.delete(request); resolve(ok(text)); });
          screen({ type: "terminal-text", id: this.number, request, most: Math.min(most, HANDED_MOST) });
        });
      }
      paste(text: string) { if (this.open && this.tty && text) display?.send({ type: "terminal-paste", id: this.number, text }); }
      clearScrollback() { if (this.open && this.tty) display?.send({ type: "terminal-clear", id: this.number }); }
      selectAll(all: boolean) { if (this.open && (this.kind === "icons" || this.tty)) display?.send({ type: "window-select", id: this.number, all }); }
      setLayout(layout: "large" | "small" | "full") { if (this.open && this.kind === "icons") display?.send({ type: "window-layout", id: this.number, layout }); }
      draw(commands: string) { if (this.open && this.kind === "canvas") display?.send({ type: "window-draw", id: this.number, commands }); }
      /** Raw input (set-input): whether the owner hears it. */
      raw = false;
      /**
       * A pixel surface: the screen's host finds the buffer by who asks and the token (a process can name
       * only one it posted itself; a module has none), so only the caller's identity goes with it.
       */
      attachSurface(token: number, caller: Caller): Result<void, DesktopError> {
        if (this.kind !== "canvas") return err("invalid");
        if (!this.open) return err("closed");
        this.surface = true;
        this.surfaceToken = token;
        display?.send({ type: "surface-attach", id: this.number, owner: who(caller), token });
        return ok(undefined);
      }
      setInput(raw: boolean, text: boolean) {
        if (!this.open || this.kind !== "canvas") return;
        this.raw = raw;
        display?.send({ type: "window-input", id: this.number, raw, text: raw && text });
      }
      /** The desktop's keys the owner's too while the window has the keyboard (desktop 0.38.0, ADR 0125): the page keeps only the switcher's and Shift-Ctrl-F12. */
      setCaptureKeys(capture: boolean): boolean {
        if (!this.open || this.kind !== "canvas") return false;
        screen({ type: "window-keys", id: this.number, capture });
        return true;
      }
      /** A canvas that fills the screen (desktop 0.43.0, ADR 0172): the page decides, and says when it ends. */
      setFullScreen(on: boolean): boolean {
        if (!this.open || this.kind !== "canvas" || this.popup) return false;
        screen({ type: "window-full-screen", id: this.number, on });
        return true;
      }
      setPointer(shape: string) { if (this.open && this.kind === "canvas") display?.send({ type: "window-pointer", id: this.number, shape }); }
      setPointerImage(image: { width: number; height: number; data: Uint8Array }, hotX: number, hotY: number): Result<void, DesktopError> {
        if (this.kind !== "canvas") return err("invalid");
        if (image.width < 1 || image.height < 1 || image.width > 128 || image.height > 128 || image.data.length !== image.width * image.height * 4) return err("invalid");
        if (this.open) display?.send({ type: "window-pointer-image", id: this.number, width: image.width, height: image.height, rgba: image.data.slice(), hotX, hotY });
        return ok(undefined);
      }
      lockPointer(lock: boolean) { if (this.open && this.kind === "canvas") display?.send({ type: "pointer-lock", id: this.number, on: lock }); }
      closeIfUnused() {
        if (!this.open || !this.tty || this.wrote) return false;
        this.shut(true);
        return true;
      }
      /**
       * A form's controls as its owner sets them out again, but keeping what the user has changed that the owner has not
       * yet been told of (its form-changed still waits in the queue): the owner set them out without knowing of that
       * change, which is still to come to it, and must not be undone before it arrives.
       */
      untold(controls: DesktopControl[]): DesktopControl[] {
        const waiting = new Set(queue(this.owner).events.filter((e) => e.kind === "form-changed" && e.target === this.number).map((e) => e.text));
        if (waiting.size === 0) return controls;
        return controls.map((c) => (waiting.has(c.name) && !UNVALUED.has(c.kind) && this.values.has(c.name) ? { ...c, value: this.values.get(c.name)! } : c));
      }
      setControls(controls: DesktopControl[]) {
        if (!this.open || this.kind !== "form") return;
        controls = this.untold(controls);
        this.values = valuesOf(controls);
        this.secrets = secretsOf(controls);
        this.secretsSet();
        display?.send({ type: "window-controls", id: this.number, controls: plainControls(controls) });
      }
      /** A form of placed controls (create-form-with): replaced whole; in edit mode the page keeps the selection. */
      setForm(controls: DesktopPlacedControl[], options: DesktopFormOptions) {
        if (!this.open || this.kind !== "form") return;
        const kept = this.untold(controls.map((p) => p.control));
        controls = controls.map((p, i) => (kept[i] === p.control ? p : { ...p, control: kept[i]! }));
        this.values = valuesOf(controls.map((p) => p.control));
        this.secrets = secretsOf(controls.map((p) => p.control));
        this.secretsSet();
        this.groups = groupsOf(controls, this.values);
        display?.send({ type: "window-controls", id: this.number, controls: placedControls(controls, options), layout: formLayout(options) });
      }
      /** Some of a form's controls changed in place (desktop 0.23.0): the rest, and what the user left in them, untouched. */
      updateControls(controls: DesktopControl[]) {
        if (!this.open || this.kind !== "form" || controls.length === 0) return;
        for (const [name, value] of valuesOf(controls)) if (this.values.has(name)) { this.values.set(name, value); if (value === "on") this.chose(name); }
        this.secrets = [...new Set([...this.secrets, ...secretsOf(controls)])];
        this.secretsSet();
        display?.send({ type: "form-update", id: this.number, controls: plainControls(controls) });
      }
      /** A radio of a group put on: the page puts the others of its group off, and so do the values kept here. */
      chose(name: string) {
        const group = this.groups.get(name);
        if (group) for (const [other, g] of this.groups) if (g === group && other !== name) this.values.set(other, "off");
      }
      editControls(edit: boolean, grid: number) {
        if (this.open && this.kind === "form") display?.send({ type: "form-edit", id: this.number, on: edit, grid: Math.min(256, grid) });
      }
      getValues(): [string, string][] { return [...this.values]; }
      /** The fields whose text was not all typed (was-pasted), as the page last said. */
      readonly pasted = new Set<string>();
      wasPasted(name: string) { return this.pasted.has(name); }
      setRows(rows: DesktopRow[]) {
        if (this.open && this.kind === "table") display?.send({ type: "window-rows", id: this.number, rows: rows.map((r) => ({ label: r.label, value: r.value, bar: r.bar, heading: r.heading, extra: r.extra })) });
      }
      setTitle(title: string) {
        if (!this.open) return;
        this.title = title;
        display?.send({ type: "window-title", id: this.number, title });
        announce(this, "title");
      }
      terminal(): Result<FsDescriptorImpl, DesktopError> {
        if (!this.open) return err("closed");
        return this.tty ? ok(this.tty.open()) : err("invalid");
      }
      close() { this.shut(true); }
      drop() { this.shut(true); }
      /** `tell` is false when the screen has already taken the window away. */
      shut(tell: boolean) {
        if (!this.open) return;
        const listed = this.listed;
        this.open = false;
        clearTimeout(this.closing);
        windows.delete(this.number);
        if (listed) announce(this, "closed", true);
        if (!this.popup) lastWindow(this.owner);
        // (A grab goes with its window: the screen lets go of it as the window goes.)
        if (grabbing === this) grabbing = null;
        // (Asked before the hang-up, which may end the foreground group at once.)
        const group = this.shell ? this.tty?.state().foreground ?? 0 : 0;
        const tasks = group ? procs.listAsync() : null;
        this.tty?.hangUp();
        if (this.tty) terminals.remove(deviceNumber(4, this.ttyNumber), this.tty);
        if (tasks) void tasks.then((list) => endSession(list, group, this.owner)).catch(() => {});
        if (tell) display?.send({ type: "window-close", id: this.number });
        if (this.kind === "pinboard") chooserGone(this.owner);
        // A save box that was dropped on another program has now been saved from: that program is told.
        const to = handing.get(this.number);
        handing.delete(this.number);
        // (A save that may go through a pipe: the sender may take its end just after it closes the box, as the Toolbox's
        // save box does; until it does, the file in /tmp is waited for as before.)
        const piped = to ? [...transfers].find(([, t]) => t.window === this.number && t.write)?.[0] : undefined;
        if (to) void offerWhenSaved(this.owner, to, piped).catch(() => {});
      }
    }
    // Icons their owner is about to hand to a program it is starting (icon.promise), each with the batch it was
    // promised in. The program asks for its icons as soon as it runs, and the owner can hand them over only once it
    // has the program's pid: whichever is quicker, take-icons answers when the handing over is done. A process that
    // asks waits until a batch has gone to it whole, or nothing is promised any more (PROMISE_MS at most).
    const promised = new Map<number, string>();
    const asking = new Set<{ pid: number; done: () => void }>();
    const whole = (batch: string) => ![...promised.values()].includes(batch);
    const kept = (icon: number, to?: number) => {
      const batch = promised.get(icon);
      if (batch === undefined) return;
      promised.delete(icon);
      for (const a of [...asking]) if (promised.size === 0 || (a.pid === to && whole(batch))) a.done();
    };
    class Icon implements DesktopIconImpl {
      readonly number: number;
      /** Who hears its events: the creator, or the process it was handed to. */
      owner: number;
      side = "right";
      /** An applet: a drawing area on the bar (create-applet). */
      applet = false;
      /** A personality's program's (confined or not, ADR 0138): it stays on the bar, and its program running, whatever apps.resident says. */
      kept = false;
      /** Handed to a process (hand-to): who it goes back to, and whether that process has yet to take it. */
      giver: number | null = null;
      untaken = false;
      /** The batch it was last promised in (icon.promise). */
      batch = "";
      constructor(owner: number, number = numberFor(owner)) { this.owner = owner; this.number = number; }
      id() { return this.number; }
      setName(name: string) { if (icons.has(this.number)) display?.send({ type: "icon-name", id: this.number, name }); }
      setStatus(text: string) { if (icons.has(this.number)) display?.send({ type: "icon-status", id: this.number, text: text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, 200) }); }
      draw(commands: string) { if (this.applet && icons.has(this.number)) display?.send({ type: "applet-draw", id: this.number, commands }); }
      setWidth(width: number) { if (this.applet && icons.has(this.number) && appletWidth(width)) display?.send({ type: "applet-width", id: this.number, width }); }
      setWheel(on: boolean) { if (this.applet && icons.has(this.number)) display?.send({ type: "applet-wheel", id: this.number, on }); }
      remove() { kept(this.number); if (icons.delete(this.number)) display?.send({ type: "icon-remove", id: this.number }); }
      drop() { this.remove(); }
      promise(batch: number, caller: Caller) {
        if (caller.kind === "process" || !icons.has(this.number)) return;
        promised.set(this.number, this.batch = `${who(caller)}:${batch}`);
      }
      handTo(pid: number, wake: DesktopEvent, caller: Caller) {
        if (caller.kind === "process" || !icons.has(this.number) || pid <= 0) return false;
        // Handed to that process already: this is one more event for it (something done to the icon that reached
        // the giver while the icon was on its way over). The icon stays as it is; nothing the process has is forgotten.
        if (this.giver !== null && this.owner === pid) { post(pid, { ...wake, target: this.number }); return true; }
        this.takeBack();
        this.giver = this.owner;
        this.owner = pid;
        this.untaken = true;
        post(pid, { ...wake, target: this.number });
        kept(this.number, pid);
        return true;
      }
      /** Back to whoever handed it over (what the process has not collected is forgotten). */
      takeBack() {
        kept(this.number);
        if (this.giver === null) return;
        const q = queues.get(this.owner);
        if (q && this.untaken) q.events = q.events.filter((e) => e.target !== this.number);
        this.owner = this.giver;
        this.giver = null;
        this.untaken = false;
      }
    }
    /** A process's handle on an icon handed to it: letting go of it gives the icon back. */
    class Taken implements DesktopIconImpl {
      readonly icon: Icon;
      readonly owner: number;
      constructor(icon: Icon) { this.icon = icon; this.owner = icon.owner; }
      #mine() { return this.icon.owner === this.owner && this.icon.giver !== null; }
      id() { return this.icon.number; }
      setName(name: string) { if (this.#mine()) this.icon.setName(name); }
      setStatus(text: string) { if (this.#mine()) this.icon.setStatus(text); }
      draw(commands: string) { if (this.#mine()) this.icon.draw(commands); }
      setWidth(width: number) { if (this.#mine()) this.icon.setWidth(width); }
      setWheel(on: boolean) { if (this.#mine()) this.icon.setWheel(on); }
      remove() { if (this.#mine()) this.icon.takeBack(); }
      drop() { this.remove(); }
      promise() {}
      handTo() { return false; }
      takeBack() { this.remove(); }
    }
    /** The desktop's stored options. The screen keeps them between sessions. */
    const options = new Map<string, string>(display?.options ?? []);
    /** The stored options changed since the Filer last wrote the user's Choices: the page's set, given in
     * the hello, and kept here by the same rule as the page keeps it (a stored option set adds its name; the Filer's report
     * of what it wrote takes out the names it holds as they are now). */
    const unsaved = new Set<string>((options.get(UNSAVED_OPTION) ?? "").split("\n").filter((n) => n !== ""));
    options.delete(UNSAVED_OPTION);
    /** A style preset as it reads: stored, or else the style's. */
    const preset = (name: "desktop.workspaces" | "windows.iconise-to" | typeof BAR_LAYOUT) => presetOf(name, options.get("desktop.style") ?? "", options.get(name) ?? "");
    /** The theme's colours and sizes as the screen last reported them, for applets ("bar-bg", ...). */
    const themeValues = new Map<string, string>();
    /** The page has a new version of OSSys ready for the next start (the read-only option "system.update" reads "ready"). */
    let updateReady = false;
    /** What the last "Check for updates" found (set-option("system.update", "check")): "checking", "current", "offline",
     * "none" (no service worker, as under the dev server) or "failed"; "" before any. "system.update" reads it unless one is ready. */
    let updateCheck = "";
    /** The account behind the sign-in gate, as the page was told it: JSON (login, name, email, role,
     *  networking, expires, url), "" with no gate. Read-only (system.account): Configure's Account section shows it. */
    let account = "";
    /** What only the page can find out, asked of it the first time a program reads it, never at boot: what programs have for
     * graphics ("system.graphics"), and whether the computer runs on "mains" or "battery" ("system.power"), which it tells again at each change. */
    const pageFound = new Map<string, string | Promise<string>>(), pageHeard = new Map<string, (text: string) => void>();
    const fromPage = (name: string): string | Promise<string> => {
      const known = pageFound.get(name);
      if (known !== undefined) return known;
      if (!display) return "unknown";
      const asked = new Promise<string>((heard) => {
        pageHeard.set(name, heard);
        // (Not kept if the page never answers: the next read asks again.)
        setTimeout(() => { if (pageFound.get(name) === asked) { pageFound.delete(name); heard("unknown"); } }, 3000);
      });
      pageFound.set(name, asked);
      display.send({ type: "option", name, value: "probe" });
      return asked;
    };
    /** The host browser's own reduced-motion preference, as the screen reports it ("on" or "off"; "" before it has). */
    let browserMotion = "";
    /** Reduced motion as programs should honour it (the read-only option "system.reduced-motion"): the stored
     * desktop.reduced-motion, "on" or "off"; unset, the browser's preference. */
    const reducedMotion = () => {
      const stored = options.get(REDUCED_MOTION);
      return stored === "on" || stored === "off" ? stored : browserMotion === "on" ? "on" : "off";
    };
    /** The screen's pixels to each of the desktop's (the read-only option display.density), as the page reports it. */
    let density = "1";
    /** The read-only options CloudFS sets: how /home stands, and what may be offered for it. */
    const home = new Map<string, string>();
    /** Who watches which options (watch-options). */
    const optionWatches = new Set<{ owner: number; names: string[]; drop(): void }>();
    /** Tells the watchers of an option that it was set (once, until they collect it). */
    const optionSet = (name: string) => {
      for (const w of optionWatches) {
        // ("*" stands for every option: the Filer keeps the user's Choices.)
        if (!w.names.some((n) => n === name || n === "*" || (n.endsWith(".") && name.startsWith(n)))) continue;
        const last = queue(w.owner).events.at(-1);
        if (!(last?.kind === "option-changed" && last.text === name)) post(w.owner, event("option-changed", 0, { text: name }));
      }
    };
    /** The window list: who watches it, who shows iconised windows, and the workspace shown. */
    const listWatches = new Set<{ owner: number; drop(): void }>();
    const presenters = new Set<{ owner: number; drop(): void }>();
    let workspace = 0;
    const workspaces = () => Number(preset("desktop.workspaces"));
    /** What each owner is called in a task list: a module's title, or a process's task name (looked up when first wanted). */
    const taskNames = new Map<number, string>();
    /** What a task said it is called and drawn with (name-task), over its process's name and the sprite that names (a name alone leaves the sprite the process's); by owner. */
    const namedTasks = new Map<number, { name: string; sprite: string }>();
    const taskCalled = (owner: number) => namedTasks.get(owner)?.name || (taskNames.get(owner) ?? "?");
    /** Tells the window list's watchers that something about a listed window changed (or, `gone`, that it closed). */
    const announce = (win: Window, what: string, gone = false) => {
      if (!gone && !win.listed) return;
      for (const w of listWatches) {
        const last = queue(w.owner).events.at(-1);
        if (!(last?.kind === "windows-changed" && last.target === win.number && last.text === what)) post(w.owner, event("windows-changed", win.number, { text: what }));
      }
    };
    const tellWorkspace = () => { for (const w of listWatches) post(w.owner, event("workspace-changed", 0, { index: workspace, x: workspaces() })); };
    /** Where an iconised window goes now: to the task list only while one is there to show it, so that none is ever lost. */
    let iconiseTo: "pinboard" | "task list" = "pinboard";
    const placeIconised = () => {
      const now = preset("windows.iconise-to") === "task list" && presenters.size > 0 ? "task list" : "pinboard";
      if (now === iconiseTo) return;
      iconiseTo = now;
      display?.send({ type: "iconise-to", where: now });
    };
    /** A window just made: its title, where it is, and the window list told. */
    /**
     * Starts the user is waiting for (`starting`), by pid: each one's end. A start
     * ends when it, or any process started after it (an X server started on the program's
     * connection), puts up a window, an icon or a menu, or a window is said to be shown for one
     * of those (`shown-for`: an X server already running says whose window it has made); when it
     * ends; when the page says the user clicked while the dots showed; or after STARTING_MOST_MS.
     * While any is left, the page shows the busy dots (after a quarter of a second, its own rule),
     * told by the unstored option STARTING. Module owners are negative: never later.
     */
    const starts = new Map<number, () => void>();
    /** Starts on their way that have no pid yet (`starting-soon`): each one's end. The dots show for these too. */
    const soon = new Set<() => void>();
    const waiting = () => starts.size + soon.size;
    const appeared = (owner: number) => { for (const [pid, end] of starts) if (owner >= pid) end(); };
    /** The confined owners of windows, by owner, with their confinement: what the user drops on one is lent to its tree (ADR 0136). */
    const confinedOwners = new Map<number, NonNullable<Caller["confined"]>>();
    /** Paths dropped on a confined owner's window or icon, from the page (the computer's files) or an unconfined program's window (a Filer viewer), lent to it before it hears of them. */
    const lendDropped = (owner: number, data: string, from: number) => {
      const to = confinedOwners.get(owner), source = from ? windows.get(from) : undefined;
      if (!to || (from && (!source || confinedOwners.has(source.owner)))) return;
      for (const item of droppedItems(data, source?.items)) { const path = splitAbsolute(item); if (path?.length) lend(to, path, true, owner); }
    };
    const register = (win: Window, title: string, caller: Caller) => {
      if (win.kind !== "terminal" || win.shown) appeared(win.owner);
      windows.set(win.number, win);
      if (caller.confined) confinedOwners.set(win.owner, caller.confined);
      win.title = title;
      win.workspace = TRANSIENT.has(win.kind) ? -1 : workspace;
      if (caller.kind !== "process") taskNames.set(win.owner, caller.name);
      announce(win, "opened");
      // Whose it is, for the mark the screen draws on its frame: ADR 0135. (Told at once when known, before the window is
      // opened there, which keeps it for then; else as soon as the kernel has said.)
      const mark = markFor(caller);
      if (mark instanceof Promise) void mark.then((m) => { win.mark = m; tellOwner(win); });
      else { win.mark = mark; tellOwner(win); }
    };
    /**
     * Whose a caller's windows are, by the kernel's account alone (ADR 0135): a module by its title, the system's; a
     * process by its task's name as the kernel's list has it (from what it was started or exec'd with), the label of the
     * personality it is confined to, and whether it is the system's: only a program a grant covers (the kernel's record
     * of the file it loaded, `caller.program`, ADR 0115) in the system image, as for a notification. Never its own word
     * (name-task, a title, a sprite). Kept by owner, and found again if what the process runs has changed (an exec).
     */
    const ownerMarks = new Map<number, { name: string; program: string; confined: boolean; mark: Mark | Promise<Mark> }>();
    const markFor = (caller: Caller): Mark | Promise<Mark> => {
      if (caller.kind !== "process") return { task: caller.name, personality: "", confined: false, system: true };
      const program = caller.program ?? "", was = ownerMarks.get(caller.id);
      if (was && was.name === caller.name && was.program === program && was.confined === !!caller.confined) return was.mark;
      const entry: { name: string; program: string; confined: boolean; mark: Mark | Promise<Mark> } = { name: caller.name, program, confined: !!caller.confined, mark: null as unknown as Mark };
      entry.mark = (async () => {
        const task = (await procs.listAsync().catch(() => [])).find((p) => p.pid === caller.id)?.name ?? "";
        // (The personality's label for any of its programs; confined only where the kernel holds it so, ADR 0138.)
        const known = { task, personality: caller.personality ? await markOf(caller.personality) : "", confined: !!caller.confined, system: SYSTEM_PROGRAM.test(program) };
        entry.mark = known;
        return known;
      })();
      ownerMarks.set(caller.id, entry);
      return entry.mark;
    };
    /** The screen told whose a window is, and whether it asks a secret. */
    const tellOwner = (win: Window) => {
      if (!win.open || !win.mark) return;
      win.askedSecret = win.secrets.length > 0;
      screen({ type: "window-owner", id: win.number, ...win.mark, secret: win.askedSecret, who: win.owner });
    };
    /** Owners whose windows were made again at a resume, with no caller to say whose they are: marked at their next call. */
    const unmarked = new Set<number>();
    /** The label a confined personality's windows are marked with: its manifest's desktop label (RISC OS), else its name. */
    const marks = new Map<string, Promise<string>>();
    const markOf = (name: string) => marks.get(name) ?? marks.set(name, (async () => {
      const root = await fs.rootAsync();
      if (!root.ok) return name;
      const bytes = await readFile(root.value, `usr/lib/personalities/${name}.json`, 1 << 16).finally(() => void root.value.dropAsync().catch(() => {}));
      try { const m = JSON.parse(new TextDecoder().decode(bytes ?? new Uint8Array())) as { desktop?: { label?: unknown } }; return typeof m.desktop?.label === "string" && m.desktop.label ? m.desktop.label : name; } catch { return name; }
    })()).get(name)!;
    const sprite = (win: Window, task: string) => (win.kind === "terminal" ? "terminal" : win.kind === "icons" ? "directory" : namedTasks.get(win.owner)?.sprite || `!${(taskNames.get(win.owner) ?? task).toLowerCase()}`);
    /**
     * Programs learn the time zone from TZ. The page works the rule out (the zone chosen in Configure, or the
     * browser's) and says it at the start and whenever the choice changes; `zoneHeard` is who waits for that.
     */
    const setZone = async (rule: string) => {
      await (await ctx.lookup("ossys:system/env@1")).setAsync("TZ", rule);
      // And its name, for /etc/localtime and /etc/timezone (FileSwitch): the zone chosen in Configure, or none (the browser's).
      const chosen = options.get("time.zone") ?? "";
      const name = chosen === "Automatic" ? "" : chosen;
      await (await ctx.lookup("ossys:kernel/events@0.7")).publishAsync("ossys:system/time-zone", new TextEncoder().encode(name)).catch(() => false);
    };
    let zoneHeard: (() => void) | null = null;
    /**
     * Configure's tick for the browser's video decoder (ADR 0159), as OSSYS_WEBCODECS=auto for programs started from
     * now on: a value of its own, so that a program can tell the desktop's setting from one of its user's (1 or 0),
     * which is left as it is. On unless the user has turned it off. And the tick under it, whether the browser shows web
     * pages' video itself (ADR 0205), as OSSYS_WEBCODECS_PAGES=auto: on unless turned off, and only where the browser decodes.
     */
    const setVideoDecoder = async () => {
      const env = await ctx.lookup("ossys:system/env@1");
      const decodes = options.get("video.browser-decoder") !== "off";
      for (const [name, on] of [["OSSYS_WEBCODECS", decodes], ["OSSYS_WEBCODECS_PAGES", decodes && options.get("video.pages-direct") !== "off"]] as const) {
        const now = await env.getAsync(name);
        if (on && now === undefined) await env.setAsync(name, "auto");
        else if (!on && now === "auto") await env.unsetAsync(name);
      }
    };
    performance.mark("ossys:wimp start");
    if (display) await setZone(display.tz ?? "UTC0");
    performance.mark("ossys:wimp zone");
    if (display) await setVideoDecoder();
    const plainControls = (controls: DesktopControl[]) => controls.map((c) => ({ kind: c.kind, name: c.name, label: c.label, value: c.value, options: [...c.options] }));
    /** Controls with a place (create-form-with), sizes kept to what a screen could show. */
    const clampPx = (n: number) => Math.max(-4096, Math.min(8192, n | 0));
    /** With what may be typed into each (desktop 0.24.0): characters allowed, and the most. */
    const placedControls = (controls: DesktopPlacedControl[], options: DesktopFormOptions) => {
      const rules = new Map((options.validation ?? []).map((v) => [v.name, v]));
      return controls.map((p) => {
        const rule = rules.get(p.control.name);
        return { ...plainControls([p.control])[0]!,
          place: { x: clampPx(p.x), y: clampPx(p.y), width: clampPx(p.width), height: clampPx(p.height), nextTo: p.nextTo, group: p.group, help: p.help,
            ...(rule && (rule.allow || rule.most) ? { allow: rule.allow.slice(0, 1024), most: Math.min(rule.most, 1 << 20) } : {}) } };
      });
    };
    /** A placed form's radios of a group, by name; and only the last of a group given "on" kept on, as the page shows it. */
    const groupsOf = (controls: DesktopPlacedControl[], values: Map<string, string>) => {
      const groups = new Map(controls.filter((p) => p.control.kind === "radio" && p.group).map((p) => [p.control.name, p.group]));
      const on = new Map<string, string>();
      for (const [name, group] of groups) if (values.get(name) === "on") on.set(group, name);
      for (const [name, group] of groups) if (on.has(group) && on.get(group) !== name) values.set(name, "off");
      return groups;
    };
    const formLayout = (o: DesktopFormOptions) => ({ absolute: o.absolute, width: Math.min(8192, o.width), height: Math.min(8192, o.height), closable: o.closable });
    /** What a form's get-values answers: each control the user can set (or a display field shows), by name. */
    const valuesOf = (controls: DesktopControl[]) => new Map(controls.filter((c) => !UNVALUED.has(c.kind)).map((c) => [c.name, c.value]));
    const secretsOf = (controls: DesktopControl[]) => controls.filter((c) => c.kind === "field" && c.options[0] === "secret").map((c) => c.name);
    /** The processes that have been given text typed into a secret field: never frozen into a snapshot, which could hold it in their memory. */
    const secretTyped = new Set<number>();
    /** While programs are being asked whether the session may end: takes each one's answer. */
    let quitAnswer: ((owner: number, agree: boolean) => void) | null = null;
    /** The window holding the pointer grab, if any. */
    let grabbing: Window | null = null;
    /** Who showed the menu that is up, and so who hears what is chosen from it. */
    let menuOwner: number | null = null;
    const windows = new Map<number, Window>();
    /** Where something dropped on a viewer goes: into a directory if it was dropped on one's icon, else the viewer's own. */
    const dropDirectory = (win: Window, index: number): string => {
      const onto = index >= 0 ? win.items[index] : undefined;
      return onto && /^directory(_mount)?(_open)?(\t|$)/.test(onto.sprite) ? onto.data : win.data;
    };
    /** Save boxes whose icon was dropped on another program: who gets the file, once it is saved. */
    const handing = new Map<number, { owner: number; path: string; target: number }>();
    /** Who takes what is handed to a name (receive-handed; desktop 0.47.0): the system's programs before any other. */
    const receivers = new Set<{ owner: number; types: string[]; system: boolean; drop(): void }>();
    const receives = (owner: number) => [...receivers].some((r) => r.owner === owner);
    /** What was handed over: told to its receiver and not yet taken, by number; and what waits for a receiver, one for each name. */
    const handed = new Map<number, { from: number; to: number; what: DesktopHandedOver; reply?: string; timer: ReturnType<typeof setTimeout> }>();
    const unreceived = new Map<string, { from: number; what: DesktopHandedOver; reply?: string; timer: ReturnType<typeof setTimeout> }>();
    /** What was taken and may be answered (hand-back; desktop 0.48.0), by the same number: whose it was, who took it, and the giver's own word for it. */
    const answerable = new Map<number, { from: number; to: number; reply: string }>();
    let nextHanded = 1;
    /** Tells `to` that something was handed to it. (One at a time from each giver: the last is what it means.) */
    const deliver = (from: number, to: number, what: DesktopHandedOver, target = 0, reply?: string) => {
      for (const [n, h] of handed) if (h.from === from && h.to === to) { clearTimeout(h.timer); handed.delete(n); }
      const number = nextHanded++;
      handed.set(number, { from, to, what, reply, timer: setTimeout(() => handed.delete(number), HANDED_MS) });
      post(to, event("handed", target, { index: number }));
    };
    /** Whether the user acted on this program a moment ago; each act counts for one hand-over. */
    const actedOn = (owner: number) => {
      const acted = Date.now() - (gestures.get(owner) ?? -Infinity) < GESTURE_MS;
      if (acted) gestures.delete(owner);
      return acted;
    };
    const handOver = async (to: string, about: string, name: string, data: Uint8Array, reply: string | undefined, caller: Caller): Promise<Result<boolean, DesktopError>> => {
      const from = who(caller);
      if (caller.confined || data.length > HANDED_MOST || !/^[a-z-]{1,16}$/.test(to) || !actedOn(from)) return err("invalid");
      const mark = await markFor(caller);
      const what: DesktopHandedOver = { task: mark.task, personality: mark.personality, confined: mark.confined, system: mark.system, dropped: false, about: oneLine(about).slice(0, 32), name: oneLine(name).slice(0, 255), data };
      const taker = [...receivers].filter((r) => r.types.includes(to)).sort((a, b) => Number(b.system) - Number(a.system))[0];
      if (taker) { deliver(from, taker.owner, what, 0, reply); return ok(true); }
      clearTimeout(unreceived.get(to)?.timer);
      unreceived.set(to, { from, what, reply, timer: setTimeout(() => unreceived.delete(to), HANDED_MS) });
      return ok(false);
    };
    /** What was let go on a window or an icon of a receiver's, as what is handed to it: who gave it is by the kernel's account of the one it was dragged from. */
    const deliverDropped = (from: number, to: { owner: number; path: string; target: number }, data: Uint8Array) => {
      const mark = from < 0 ? { task: taskNames.get(from) ?? "", personality: "", confined: false, system: true } : ownerMarks.get(from)?.mark;
      const { task, personality, confined, system } = !mark || mark instanceof Promise ? { task: "", personality: "", confined: false, system: false } : mark;
      deliver(from, to.owner, { task, personality, confined, system, dropped: true, about: "document", name: to.path.slice(to.path.lastIndexOf("/") + 1), data }, to.target);
    };
    /** Who hands saves over through a pipe (use-transfers; desktop 0.30.0). */
    const transferers = new Set<{ owner: number; send: boolean; receive: boolean; drop(): void }>();
    /**
     * Saves being handed over through a pipe, by number: the pipe's ends until each is taken (the Wimp holds the
     * handles, never the bytes, which go from the sender to the receiver), the sender's window, and the path in /tmp
     * the file would have had.
     */
    const transfers = new Map<number, { from: number; window: number; to: number; target: number; path: string; read: FsDescriptor | null; write: FsDescriptor | null; timer: ReturnType<typeof setTimeout> }>();
    let nextTransfer = 1;
    /**
     * Ends of pipes of a session's (its archive on its way to be sealed, or its archive or details opened), by number
     * among the transfers': each the Filer's to take once (take-transfer), dropped if not taken in TRANSFER_MS.
     */
    const sessionEnds = new Map<number, { owner: number; end: FsDescriptor; timer: ReturnType<typeof setTimeout>; taken: (yes: boolean) => void }>();
    /** One end of a new pipe handed to `owner` as a transfer's number; the other end, and whether it was taken in time. */
    const sessionPipe = async (owner: number, reads: boolean) => {
      const [read, write] = await procs.pipeAsync();
      await write.setPipeCapacityAsync(SESSION_PIPE).catch(() => {});
      const number = nextTransfer++;
      let taken!: (yes: boolean) => void;
      const took = new Promise<boolean>((r) => { taken = r; });
      const timer = setTimeout(() => { sessionEnds.delete(number); taken(false); void (reads ? read : write).dropAsync().catch(() => {}); }, TRANSFER_MS);
      sessionEnds.set(number, { owner, end: reads ? read : write, timer, taken });
      return { number, other: reads ? write : read, took };
    };
    const dropTransfer = (n: number) => {
      const t = transfers.get(n);
      if (!t) return;
      transfers.delete(n);
      clearTimeout(t.timer);
      for (const end of [t.read, t.write]) if (end) void end.dropAsync().catch(() => {});
    };
    let clipboard = "";
    /** Who watches the clipboard (watch-clipboard), and telling them it was set by someone else (`by`; null: the user, on the page). */
    const clipboardWatches = new Set<{ owner: number; drop(): void }>();
    const clipboardSet = (by: number | null) => {
      for (const w of clipboardWatches) {
        if (w.owner === by || queue(w.owner).events.at(-1)?.kind === "clipboard-changed") continue;
        post(w.owner, event("clipboard-changed", 0));
      }
    };
    /** Pictures the screen has been asked to turn into pixels, by request number: what to do with each answer. */
    const rasterising = new Map<number, (r: Result<{ width: number; height: number; data: Uint8Array }, DesktopError>) => void>();
    /** Searches in document windows the page has been asked for, by request number. */
    const finding = new Map<number, (found: boolean) => void>();
    /** Terminal windows whose text the page has been asked for (shown-text), by request number. */
    const reading = new Map<number, (text: string) => void>();
    let nextRequest = 1;
    /** The beginning of a file another program may be writing still; null if it cannot be read. */
    const startOf = async (root: FsDescriptor, path: string): Promise<Uint8Array | null> => {
      // (Its sender may be writing it still: it is whole once it has stopped growing.)
      for (let was = -1n, tries = 0; tries < 50; tries++) {
        const st = await root.statAtAsync(path.slice(1));
        if (!st.ok || st.value.kind !== "regular") return null;
        if (st.value.size === was) break;
        was = st.value.size;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const file = await root.openAtAsync(path.slice(1), FsOpenFlags.read, 0);
      return file.ok ? readAll(file.value) : null;
    };
    /**
     * Offers a handed-over file to the program it was dropped on, once it is there. (The
     * sender may put its save box away a moment before it has written the file; and if the
     * box was closed without saving, there is nothing to offer.)
     */
    const offerWhenSaved = async (from: number, to: { owner: number; path: string; target: number }, piped?: number) => {
      for (let tries = 0; tries < 30; tries++) {
        // (Its sender took the pipe: the receiver has been offered that instead.)
        if (piped !== undefined && !transfers.get(piped)?.write) return;
        const root = await fs.rootAsync();
        const there = root.ok && (await root.value.statAtAsync(to.path.slice(1))).ok;
        // (For a receiver it is read here, at once: what it gets is not a file in /tmp that others may write.)
        const data = there && receives(to.owner) ? await startOf(root.value, to.path) : null;
        if (root.ok) await root.value.dropAsync().catch(() => {});
        if (there) {
          if (piped !== undefined) dropTransfer(piped);
          return data ? deliverDropped(from, to, data) : post(to.owner, event("file-offered", 0, { text: to.path }));
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (piped !== undefined && transfers.get(piped)?.write) dropTransfer(piped);
    };
    const icons = new Map<number, Icon>();
    /** Who holds a bar-edit: while anyone does, the screen lets the bar be edited in place. */
    const barEditors = new Set<{ owner: number }>();
    let barMenuAt = -Infinity;
    /** Puts an icon on the bar: for a layout entry if `entry` is given, else on a side, known by the task that made it. */
    /**
     * Where applications are not kept resident (the option apps.resident is "off"), a program that has a running
     * task's icon and whose last window has just gone is ended, as it would stay only for that icon, which is not
     * shown. Shortly after, since a program may close one window as it opens the next. One that never had a window,
     * a personality's, the system's own modules, and a program that watches the option itself (it has work to do
     * with no window: an alarm to sound) are left alone.
     */
    const lastWindow = (owner: number) => {
      if (owner < 0 || options.get("apps.resident") !== "off") return;
      const has = () => [...icons.values()].some((i) => i.owner === owner && i.side === "right" && !i.applet && !i.kept && i.giver === null);
      if (!has() || [...optionWatches].some((w) => w.owner === owner && w.names.includes("apps.resident"))) return;
      setTimeout(() => {
        // (A console of its own that has shown nothing is no window.)
        const window = [...windows.values()].some((w) => w.owner === owner && w.open && !w.popup && (w.shown || w.kind !== "terminal"));
        if (!window && has() && options.get("apps.resident") === "off") void procs.killAsync(owner, 15).catch(() => {});
      }, LAST_WINDOW_MS);
    };
    const addIcon = async (name: string, sprite: string, side: "left" | "right" | "far-right", caller: Caller, entry?: string) => {
      const place: BarPlace = entry ? { entry } : await taskOf(caller);
      const icon = new Icon(who(caller));
      icon.side = side;
      icons.set(icon.number, icon);
      appeared(icon.owner);
      // (`kept`: a personality's program's icon, confined or not, which may be the only way to its windows, stays on the bar
      // where applications are not kept resident.)
      icon.kept = !!caller.personality;
      display!.send({ type: "icon-add", id: icon.number, name, sprite, side, ...place, ...(icon.kept ? { kept: true } : {}) });
      return ok(icon);
    };
    /** The task a process is (Edit, for !Edit's program), by which the page finds its application in the bar's layout. */
    const taskOf = async (caller: Caller): Promise<BarPlace> => {
      const task = caller.kind === "process" ? (await procs.listAsync().catch(() => [])).find((p) => p.pid === caller.id)?.name : undefined;
      return task ? { task } : {};
    };

    if (display) {
      display.onEvent = (told) => {
        const e = told as ScreenEvent;
        // (What the user did, counted: a checkpoint is made only if this has moved since the last.)
        if (!QUIET_EVENTS.has(e.type)) activity++;
        if (e.type === "consent-answer") { if (asked?.id === e.id) asked.end(e.yes, e.also, e.chosen); return; }
        if (e.type === "terminal-text") return reading.get(e.request)?.(e.text);
        if (e.type === "consent-window") { if (asked?.id === e.id) asked.window?.(e.window); return; }
        if (e.type === "window-room") { roomHeard.get(e.ask)?.(e); return; }
        if (e.type === "window-app") {
          void procs.listAsync().catch(() => []).then((list) => {
            const win = windows.get(e.id);
            // (An X window is its client's, not the server's: one whose client is not known has no name.)
            if (win?.open) screen({ type: "window-app", id: e.id, app: appOf(list.find((p) => p.pid === (win.managed ? win.client : win.owner))) });
          });
          return;
        }
        if (e.type === "field-pasted") { const pasted = windows.get(e.id)?.pasted; if (e.pasted) pasted?.add(e.name); else pasted?.delete(e.name); return; }
        if (e.type === "bar-edit") {
          for (const editor of barEditors) post(editor.owner, event("bar-edit", 0, { text: e.layout }));
          // With nobody editing the bar, applications dropped on it are the pinboard's owner's (the Filer's) to put on
          // it and run: `target` is the pinboard, `index` the line of the layout where the first dropped entry is, `x` how many.
          const pinboard = barEditors.size === 0 && e.drop ? [...windows.values()].find((w) => w.kind === "pinboard") : undefined;
          if (pinboard && e.drop) post(pinboard.owner, event("bar-edit", pinboard.number, { text: e.layout, index: e.drop.at, x: e.drop.count }));
          return;
        }
        if (e.type === "bar-menu") {
          const pinboard = [...windows.values()].find((w) => w.kind === "pinboard");
          if (pinboard) post(pinboard.owner, event("bar-menu", pinboard.number));
          // (Pressed in the moment before the pinboard's program is up: it hears of it when it is.)
          else barMenuAt = performance.now();
          return;
        }
        if (e.type === "icon-click") {
          const icon = icons.get(e.id);
          if (icon) post(icon.owner, event("icon-click", e.id, { button: e.button, text: e.ctrl ? "ctrl" : "" }));
          return;
        }
        if (e.type === "pointer" && e.icon) {
          // In an applet: as in a canvas window, with the applet as the target.
          const icon = icons.get(e.id);
          if (!icon) return;
          const kind = e.phase === "down" ? "pointer-down" : e.phase === "up" ? "pointer-up" : "pointer-move";
          const q = queue(icon.owner);
          if (kind === "pointer-move" && q.events.at(-1)?.kind === "pointer-move" && q.events.at(-1)?.target === e.id) q.events.pop();
          post(icon.owner, event(kind, e.id, { button: e.button, x: e.x, y: e.y, shift: e.shift === true, text: e.ctrl ? "ctrl" : "", index: kind === "pointer-down" ? e.clicks ?? 1 : -1 }));
          return;
        }
        if (e.type === "applet-wheel") {
          // (Only from an applet whose owner asked, icon.set-wheel, or a canvas whose owner did, window.set-wheel: ids are one count.)
          const owner = icons.get(e.id)?.owner ?? windows.get(e.id)?.owner;
          if (owner !== undefined && e.notches) post(owner, event("applet-wheel", e.id, { x: e.x, y: e.y, index: e.notches }));
          return;
        }
        if (e.type === "applet-size") {
          const icon = icons.get(e.id);
          if (icon) post(icon.owner, event("window-resized", e.id, { x: e.width, y: e.height }));
          return;
        }
        if (e.type === "time-zone") {
          void setZone(e.rule).catch(() => {}).then(() => zoneHeard?.());
          return;
        }
        if (e.type === "theme-values") {
          let changed = false;
          for (const [name, value] of e.values) {
            // (Not the theme's: the browser's motion preference, which system.reduced-motion follows while unset.)
            if (name === "reduced-motion") {
              const was = reducedMotion();
              browserMotion = value;
              if (reducedMotion() !== was) optionSet("system.reduced-motion");
              continue;
            }
            if (name === "density") {
              if (density !== value) { density = value; optionSet("display.density"); }
              continue;
            }
            if (themeValues.get(name) === value) continue;
            themeValues.set(name, value);
            changed = true;
          }
          if (changed) optionSet("theme.");
          return;
        }
        if (e.type === "workspace") {
          if (e.current === workspace || e.current < 0 || e.current >= workspaces()) return;
          workspace = e.current;
          tellWorkspace();
          return;
        }
        if (e.type === "host-chosen") {
          // What the user chose on their computer (choose-from-host), for whoever asked.
          if (e.paths.length > 0) post(e.owner, event("host-chosen", 0, { text: e.paths.join("\n") }));
          return;
        }
        if (e.type === "system") {
          if (e.name === "system.graphics" || e.name === "system.power" || e.name === DEVICE_OPTION) {
            pageFound.set(e.name, e.value);
            pageHeard.get(e.name)?.(e.value);
          }
          if (e.name === "system.account" && e.value !== account) {
            account = e.value;
            optionSet("system.account");
          }
          if (e.name === "system.suspend") suspendHeard?.(e.value);
          // (The page's answer to the suspended sessions offered on its card, for the Filer, which watches every option.)
          // (And that a phone's page has been out of sight for a moment, "on", or is seen again, "off": the Filer keeps the session then, if the user has chosen it.)
          if (e.name === "system.session-chosen" || e.name === "system.away") {
            options.set(e.name, e.value);
            optionSet(e.name);
          }
          if (e.name === "system.update") {
            if (e.value === "ready") updateReady = true;
            updateCheck = e.value;
            optionSet("system.update");
          }
          return;
        }
        if (e.type === "update-ready") {
          if (!updateReady) { updateReady = true; optionSet("system.update"); }
          return;
        }
        if (e.type === "window-tasks") {
          // The page's window switcher names each window's task, as the window list does (task names looked up once, when first wanted).
          void (async () => {
            const wins = e.ids.map((id) => windows.get(id)).filter((w): w is Window => w !== undefined && w.open);
            if (wins.some((w) => !taskNames.has(w.owner))) for (const p of await procs.listAsync().catch(() => [])) taskNames.set(p.pid, p.name);
            display?.send({ type: "window-tasks", tasks: wins.map((w) => { const task = taskCalled(w.owner); return { id: w.number, task, sprite: sprite(w, task) }; }) });
          })();
          return;
        }
        if (e.type === "starting-over") {
          // The user clicked while the dots showed: whatever is still awaited, they have stopped waiting for it.
          for (const end of [...starts.values(), ...soon]) end();
          return;
        }
        if (e.type === "options") {
          // (From the page: the user's Choices, read from their storage. Watchers hear of each that changed.)
          const changed = e.values.filter(([name, value]) => options.get(name) !== value);
          for (const [name, value] of e.values) options.set(name, value);
          display.options = [...options];
          for (const [name] of changed) optionSet(name);
          return;
        }
        if (e.type === "help") {
          for (const h of helpers) post(h.owner, event("help", 0, { text: e.text }));
          return;
        }
        if (e.type === "rasterised") {
          rasterising.get(e.request)?.(e.pixels ? ok({ width: e.width, height: e.height, data: e.pixels }) : err("invalid"));
          rasterising.delete(e.request);
          return;
        }
        if (e.type === "clipboard") {
          clipboard = e.text;
          clipboardSet(null);
          return;
        }
        if (e.type === "document-found") {
          finding.get(e.request)?.(e.found);
          finding.delete(e.request);
          return;
        }
        if (e.type === "save-drop") {
          // Straight to another program: the sender saves in /tmp, and the receiver is told when the save box closes.
          const from = windows.get(e.from);
          const owner = e.icon ? icons.get(e.id)?.owner : windows.get(e.id)?.owner;
          // (A drag out of a canvas, desktop 0.28.0, always ends with item-sent: over its owner's own window, or nowhere, with no path.)
          if (from?.kind === "canvas" && (owner === undefined || owner === from.owner)) return post(from.owner, event("item-sent", from.number, { index: owner === undefined || e.icon ? 0 : e.id, x: e.x ?? 0, y: e.y ?? 0 }));
          // (A form's icon to drag asks where something goes: there is no file to hand to a program.)
          if (!from || from.kind === "form" || owner === undefined || owner === from.owner) return;
          const path = `/tmp/${e.name.replace(/[/\\]/g, "") || "Scrap"}`;
          handing.set(from.number, { owner, path, target: e.id });
          // (Both may hand it over through a pipe: the sender is told the transfer's number with the path.)
          const piped = [...transferers].some((t) => t.owner === from.owner && t.send) && (receives(owner) || [...transferers].some((t) => t.owner === owner && t.receive));
          // (Whatever an earlier hand-over left there goes first, so that it cannot be taken for this one.)
          void (async () => {
            const root = await fs.rootAsync();
            if (root.ok) { await root.value.unlinkAtAsync(path.slice(1)); await root.value.dropAsync(); }
            let index = -1;
            if (piped && handing.get(from.number)?.path === path) {
              const [read, write] = await procs.pipeAsync();
              index = nextTransfer++;
              transfers.set(index, { from: from.owner, window: from.number, to: owner, target: e.id, path, read, write, timer: setTimeout(() => dropTransfer(index), TRANSFER_MS) });
            }
            post(from.owner, event("item-sent", from.number, { text: path, index }));
          })().catch(() => {});
          return;
        }
        if (e.type === "hotkey") {
          // For whoever owns the system's icon, at the far right.
          for (const icon of icons.values()) if (icon.side === "far-right" && !icon.applet) post(icon.owner, event("hotkey", icon.number, { text: e.name }));
          return;
        }
        if (e.type === "menu-drop") {
          // A menu's save box dropped on a viewer: its owner is told the path, as if it had been typed.
          const onto = e.icon ? undefined : windows.get(e.id);
          if (menuOwner === null) return;
          if (onto?.kind === "icons") { post(menuOwner, event("menu-choice", 0, { index: e.index, text: `${dropDirectory(onto, e.over).replace(/\/$/, "")}/${e.name}` })); return; }
          // On another program's window or icon-bar icon: handed straight to it, as a save box window's is
          // (see "save-drop"): the menu's owner saves in /tmp, and the other program is offered the file.
          const owner = e.icon ? icons.get(e.id)?.owner : onto?.owner;
          if (owner === undefined || owner === menuOwner) return;
          const to = { owner, path: `/tmp/${e.name.replace(/[/\\]/g, "") || "Scrap"}`, target: e.id };
          const saver = menuOwner;
          void (async () => {
            const root = await fs.rootAsync();
            if (root.ok) { await root.value.unlinkAtAsync(to.path.slice(1)); await root.value.dropAsync(); }
            // (Through a pipe where both can, as a save box window's: the transfer's number is the event's `y`.)
            let number = 0;
            if ([...transferers].some((t) => t.owner === saver && t.send) && (receives(owner) || [...transferers].some((t) => t.owner === owner && t.receive))) {
              const [read, write] = await procs.pipeAsync();
              number = nextTransfer++;
              transfers.set(number, { from: saver, window: 0, to: owner, target: e.id, path: to.path, read, write, timer: setTimeout(() => dropTransfer(number), TRANSFER_MS) });
            }
            post(saver, event("menu-choice", 0, { index: e.index, text: to.path, y: number }));
            await offerWhenSaved(saver, to, number || undefined);
          })().catch(() => {});
          return;
        }
        if (e.type === "menu-choice") {
          if (menuOwner !== null) post(menuOwner, event("menu-choice", 0, { index: e.index, text: e.text ?? "", x: e.keep ? 1 : 0 }));
          if (!e.keep) menuOwner = null;
          return;
        }
        if (e.type === "item-drop" && e.icon) {
          // Dropped on an icon-bar icon: its owner is told (the sender, which has no directory to hear of, is not).
          const icon = icons.get(e.id);
          if (icon) lendDropped(icon.owner, e.data, e.from);
          if (icon) post(icon.owner, event("item-drop", e.id, { index: -1, text: e.data, shift: e.shift === true }));
          return;
        }
        const win = windows.get(e.id);
        if (!win) return;
        if (win.answer && (e.type === "form-button" || e.type === "window-close-request" || e.type === "window-closed")) { win.answer(e.type === "form-button" ? e.name : "cancel"); return; }
        if (e.type === "window-close-request") {
          // The owner is asked, but not waited for: if it does not even collect the question, it
          // is stuck, and the window goes.
          clearTimeout(win.closing);
          win.closing = setTimeout(() => {
            win.shut(true);
            post(win.owner, event("window-closed", e.id));
          }, CLOSE_GRACE_MS);
          post(win.owner, event("close-request", e.id));
        } else if (e.type === "window-close-menu") {
          post(win.owner, event("close-menu", e.id, { button: 2 }));
        } else if (e.type === "box-choice") {
          win.shut(true);
          post(win.owner, event("box-choice", e.id, { index: e.index, text: e.text }));
        } else if (e.type === "window-closed") {
          win.shut(false);
          post(win.owner, event("window-closed", e.id));
        } else if (e.type === "window-focus") {
          // (A window with raw input hears of the keyboard from the keyboard itself: focus-in, below.)
          if (!win.raw) post(win.owner, event("window-focus", e.id));
        } else if (e.type === "input") {
          if (!win.raw || win.kind !== "canvas") return;
          const kind = RAW_KIND[e.kind];
          if (!kind) return;
          if (kind === "grab-ended" && grabbing === win) grabbing = null;
          const details: Details = { ...NO_DETAILS, code: e.code, key: e.key, location: e.location, modifiers: e.mods, buttons: e.buttons, repeat: e.repeat, time: e.time >>> 0, dx: e.dx, dy: e.dy };
          const q = queue(win.owner);
          const last = q.events.at(-1);
          // Movements not yet collected collapse into the latest, distances (pointer lock) added up.
          if (kind === "pointer-move" && last?.kind === "pointer-move" && last.target === e.id && last.details) {
            q.events.pop();
            details.dx += last.details.dx;
            details.dy += last.details.dy;
          }
          const keyish = kind === "key-down" || kind === "key-up";
          post(win.owner, { ...event(kind, e.id, {
            button: e.button, x: e.x, y: e.y, index: kind === "pointer-down" ? e.clicks : -1,
            text: keyish ? e.key : kind === "text-input" || kind === "pointer-lock" ? e.text : (e.mods & 2) !== 0 ? "ctrl" : "", shift: (e.mods & 1) !== 0,
          }), details });
          // (An X server's window acted on is the user acting on the client it was shown for, too: so a GTK program's
          // print or download, written by it or a child, goes at once, as one of the Wimp's own programs' does.)
          if (win.client && GESTURES.has(kind)) gestures.set(win.client, Date.now());
        } else if (e.type === "window-state") {
          // How the screen has the window now: the window list hears what changed.
          const was = { shown: win.shown, workspace: win.workspace, iconised: win.iconised, focused: win.focused, group: win.group, front: win.front, place: JSON.stringify(win.place) };
          const listed = win.listed;
          Object.assign(win, { shown: e.shown, workspace: e.workspace, iconised: e.iconised, focused: e.focused, group: e.group, front: e.front, place: { x: e.x, y: e.y, width: e.width, height: e.height, z: e.z } });
          // (A window made with create-canvas-with hears that it was iconised or brought back.)
          if (win.managed && was.iconised !== win.iconised) post(win.owner, event("window-iconised", e.id, { index: win.iconised ? 1 : 0 }));
          if (!listed) announce(win, "opened");
          else if (!win.listed) announce(win, "closed", true);
          else {
            if (was.iconised !== win.iconised) announce(win, win.iconised ? "iconised" : "restored");
            if (was.focused !== win.focused) announce(win, "focus");
            if (was.workspace !== win.workspace) announce(win, "workspace");
            if (was.group !== win.group || was.front !== win.front) announce(win, "group");
            if (was.place !== JSON.stringify(win.place)) announce(win, "moved");
          }
        } else if (e.type === "item-click") {
          const kind = e.button === 2 ? "window-menu" : e.double ? "item-open" : "item-click";
          post(win.owner, event(kind, e.id, { button: e.button, index: e.index, shift: e.shift === true, text: e.link ?? (e.selection ?? []).join(",") }));
        } else if (e.type === "document-link") {
          post(win.owner, event("document-link", e.id, { button: 1, text: e.url, shift: e.shift === true }));
        } else if (e.type === "document-scroll") {
          win.scrolled = Math.max(0, Math.round(e.y));
        } else if (e.type === "frame-state") {
          post(win.owner, event("frame-state", e.id, { text: e.state, index: e.certain ? 1 : 0 }));
        } else if (e.type === "item-drop" && e.index === -2) {
          // A form's button dragged onto another of its owner's windows (desktop 0.23.0): only between one owner's own windows.
          const from = windows.get(e.from);
          if (from?.kind === "form" && from !== win && from.owner === win.owner) post(win.owner, event("item-drop", e.id, { index: -2, text: e.data, x: e.x ?? 0, y: e.y ?? 0 }));
        } else if (e.type === "item-drop") {
          lendDropped(win.owner, e.data, e.from);
          post(win.owner, event("item-drop", e.id, { index: e.index, text: e.data, shift: e.shift === true, x: e.x ?? 0, y: e.y ?? 0 }));
          // The sender hears where it went. From a save box, that makes the path to save to.
          const from = windows.get(e.from);
          // (A form's icon let go on the backdrop, which is no directory, has gone nowhere.)
          if (from && (from.kind !== "form" || win.data)) {
            const text = e.data.startsWith("save:") ? `${dropDirectory(win, e.index).replace(/\/$/, "")}/${e.data.slice(5)}` : win.data;
            post(from.owner, event("item-sent", from.number, { text }));
          }
        } else if (e.type === "pointer") {
          const kind = e.phase === "down" ? "pointer-down" : e.phase === "up" ? "pointer-up" : "pointer-move";
          const q = queue(win.owner);
          const last = q.events.at(-1);
          // A program that is slow to collect movements gets the latest, not a backlog.
          if (kind === "pointer-move" && last?.kind === "pointer-move" && last.target === e.id) q.events.pop();
          post(win.owner, event(kind, e.id, { button: e.button, x: e.x, y: e.y, shift: e.shift === true, text: e.ctrl ? "ctrl" : "", index: kind === "pointer-down" ? e.clicks ?? 1 : -1 }));
        } else if (e.type === "key") {
          post(win.owner, event("key-press", e.id, { text: e.key }));
        } else if (e.type === "window-moved") {
          if (win.managed) post(win.owner, event("window-moved", e.id, { x: e.x, y: e.y }));
        } else if (e.type === "window-resized") {
          post(win.owner, event("window-resized", e.id, { x: e.width, y: e.height }));
        } else if (e.type === "full-screen-ended") {
          post(win.owner, event("full-screen-ended", e.id));
        } else if (e.type === "window-scrolled") {
          // (A program slow to collect them gets the latest, not a backlog.)
          const q = queue(win.owner), last = q.events.at(-1);
          if (last?.kind === "window-scrolled" && last.target === e.id) q.events.pop();
          post(win.owner, event("window-scrolled", e.id, { x: e.x, y: e.y }));
        } else if (e.type === "form-changed") {
          win.values.set(e.name, e.value);
          if (e.value && win.secrets.includes(e.name)) secretTyped.add(win.owner);
          // The owner is told which control, once until it collects that (typing in a field is many changes).
          const waiting = queue(win.owner).events.at(-1);
          if (!(waiting?.kind === "form-changed" && waiting.target === e.id && waiting.text === e.name)) post(win.owner, event("form-changed", e.id, { text: e.name }));
        } else if (e.type === "form-button") {
          post(win.owner, event("form-button", e.id, { text: e.name }));
        } else if (e.type === "controls-edited" && win.kind === "form") {
          // (Text edited in place, desktop 0.22.0: the control's name and its new text; else where controls are.)
          const text = e.why === 3 ? `${e.controls[0]?.[0] ?? ""}\t${e.text ?? ""}` : e.controls.map((c) => c.join("\t")).join("\n");
          post(win.owner, event("controls-edited", e.id, { index: e.why, text }));
        } else if (e.type === "save-typed") {
          post(win.owner, event("save-typed", e.id, { text: e.name }));
        } else if (e.type === "text-selection") {
          win.selection = [e.start, e.end];
        } else if (e.type === "text-changed") {
          win.text = e.text;
          if (!win.told) post(win.owner, event("window-changed", e.id));
          win.told = true;
        } else if (e.type === "terminal-selection") {
          win.picked = e.text;
        } else if (e.type === "terminal-input") {
          if (win.hears && win.tty?.state().foreground === win.hears.group) win.hears.give({ data: e.bytes, origin: e.origin ?? "other" });
          else { win.hears?.back(); win.port?.onInput?.(e.bytes); }
        } else if (e.type === "terminal-size" && win.port) {
          win.port.rows = e.rows;
          win.port.cols = e.cols;
          win.port.onResize?.();
          win.hears?.give(null);
        }
      };
    }

    /** The next event of a queue. An owner that collects a close-request is not stuck. */
    const take = (q: Queue): Queued => {
      const e = q.events.shift()!;
      if (e.kind === "close-request") clearTimeout(windows.get(e.target)?.closing);
      return e;
    };
    const claims = new Set<{ owner: number; types: string[]; confined?: Caller["confined"]; drop(): void }>();
    /**
     * Requests to the system's file chooser (choose-file, desktop 0.39.0, ADR 0139), by number: whose, the confinement
     * of the asker (what the user chooses is lent to its tree, as a drop is: ADR 0136), and the chooser it went to: the
     * pinboard's owner, the Filer. Nothing is kept or done here for a desktop on which nothing asks.
     */
    interface Choice { number: number; owner: number; chooser: number; text: string; confined?: Caller["confined"]; ask?: DesktopFileAsk; answered?: DesktopFileAnswer; id(): number; answer(): Result<DesktopFileAnswer, DesktopError>; drop(): void }
    const choices = new Map<number, Choice>();
    /** Every handle to one, over or not, for a suspend: what is held is kept (wimp-checkpoint.ts). */
    const choiceHandles = new WeakSet<object>();
    let choiceNumber = 1;
    const makeChoice = (c: Pick<Choice, "number" | "owner" | "chooser" | "text"> & Partial<Pick<Choice, "confined" | "ask" | "answered">>): Choice => {
      const choice: Choice = { ...c, id: () => choice.number,
        answer: () => (choice.answered ? ok(choice.answered) : err("invalid")),
        drop() { if (choices.get(choice.number) === choice) { choices.delete(choice.number); post(choice.chooser, event("file-choice-asked", choice.number, { index: 1 })); } } };
      choiceHandles.add(choice);
      return choice;
    };
    const pinboardOwner = () => [...windows.values()].find((w) => w.open && w.kind === "pinboard")?.owner;
    /** A request over: its asker told what was chosen (nothing: cancelled), what is chosen lent to it first if it is confined. */
    const endChoice = (c: Choice, paths: string[]) => {
      if (!choices.delete(c.number)) return;
      if (c.confined) for (const p of paths) { const path = splitAbsolute(p); if (path?.length) lend(c.confined, path, true, c.owner); }
      post(c.owner, event("file-chosen", c.number, { text: paths.join("\n"), index: paths.length }));
    };
    /**
     * A request handed to the chooser, which is the Filer's: the pinboard's owner, the Filer service's process (or a
     * module). `flags` and `types` as file-choice-asked's lines have them; `ask`: all of it, for an ask-file.
     */
    const askChooser = async (o: { title: string; start: string }, types: string, flags: string, caller: Caller, ask?: DesktopFileAsk): Promise<Result<Choice, DesktopError>> => {
      const owner = who(caller);
      const chooser = pinboardOwner();
      if (chooser === undefined || (chooser >= 0 && !(await serviceList()).some((v) => v.name === "Filer" && v.origin === FILER_SERVICE && v.pid === chooser))) return err("invalid");
      // (Named by the kernel's account of the asker, as its windows' mark is: never its own word.)
      const mark = await markFor(caller);
      const open = [...choices.values()].find((c) => c.owner === owner);
      if (open) { post(open.chooser, event("file-choice-asked", open.number, { index: 2 })); return err("invalid"); }
      // (A program inside an application of the system's, or in a directory of its own in /usr/libexec, is that, whatever its
      // own file is called: GIMP, not gimp-3.2; libreoffice, not soffice.bin.)
      const started = caller.kind === "process" ? (await procs.listAsync().catch(() => [])).find((p) => p.pid === caller.id)?.args[0] : undefined;
      const name = mark.personality ? `${mark.task} (${mark.personality})` : /^\/(?:apps\/(?:[^/]+\/)*!|usr\/libexec\/)([^/]+)\//.exec(started ?? "")?.[1] ?? (mark.task || caller.name);
      const c = makeChoice({ number: choiceNumber++, owner, chooser, text: [oneLine(name), oneLine(o.title), oneLine(o.start), types, flags].join("\n"), ...(caller.confined ? { confined: caller.confined } : {}), ...(ask ? { ask } : {}) });
      choices.set(c.number, c);
      post(chooser, event("file-choice-asked", c.number, { index: 0, text: c.text }));
      return ok(c);
    };
    /** The chooser has gone (the Filer's pinboard went with its process): what it was asked is cancelled. */
    const chooserGone = (chooser: number) => { for (const c of [...choices.values()]) if (c.chooser === chooser) endChoice(c, []); };
    /** Who is watching for help (the !Help application). */
    const helpers = new Set<{ owner: number; drop(): void }>();
    /** `thawed`: a suspended session's window made again: its number if free, the window it was, and its screen. */
    const terminalWindow = (title: string, cols: number, rows: number, lazy: boolean, caller: Caller, thawed?: { number: number; was: number; screen: string }): Result<Window, DesktopError> => {
      if (!display) return err("no-display");
      if (cols < 10 || cols > 500 || rows < 2 || rows > 300) return err("invalid");
      const win = new Window(who(caller));
      const id = win.number;
      win.ours = caller.kind !== "process" || caller.program?.startsWith("/apps/!Terminal/") === true;
      win.port = { write: (bytes) => { win.wrote = true; display.send({ type: "terminal-output", id, bytes }); }, onInput: null, rows, cols, onResize: null };
      // Each terminal window is /dev/ttyN (4:N, the lowest number free), so tty, ps and /proc name it.
      const n = thawed && thawed.number > 0 && !terminals.get(deviceNumber(4, thawed.number)) ? thawed.number : terminals.nextWindow();
      win.tty = createTerminal(win.port, procs, (m) => ctx.log(m), { ino: TTY_INO + BigInt(n), rdev: deviceNumber(4, n), trees: treesOf(ctx.host) });
      win.ttyNumber = n;
      terminals.add(deviceNumber(4, n), `/dev/tty${n}`, win.tty);
      win.shown = !lazy;
      win.shell = !lazy;
      register(win, title, caller);
      display.send({ type: "window-open", id, title, kind: "terminal", cols, rows, ...(lazy ? { lazy: true } : {}), ...(thawed ? { was: thawed.was, screen: thawed.screen } : {}) });
      if (thawed) win.wrote = true;
      return ok(win);
    };

    /**
     * Loads every SVG or PNG file in a directory into the sprite pool: the file's name without
     * its extension is the sprite's name ("!edit.svg" is the sprite "!edit"). Returns how many.
     * Directories asked for while another is being read are read at the same time, and go into the
     * pool in the order they were asked for: when two hold a sprite of the same name, the same one
     * always wins (the Filer asks for every application's sprites in a directory together).
     */
    let pooled: Promise<unknown> = Promise.resolve();
    function iconSprites(dir: string, system = false, only = ""): Promise<number> {
      if (!display) return Promise.resolve(0);
      // (`only`: a confined personality's program adds and replaces sprites of its own prefix alone.)
      const reading = readSprites(dir).then((all) => (only && all ? all.filter((s) => s.name.startsWith(only)) : all));
      const before = pooled;
      const result = (async () => {
        const sprites = await reading;
        await before;
        if (sprites === null) return -1;
        if (display) display.send({ type: "sprites", sprites, ...(system ? { system: true } : {}) });
        return sprites.length;
      })();
      pooled = result.catch(() => {});
      return result;
    }
    type SpriteFile = { name: string; type: string; bytes: Uint8Array };
    /** The sprite files in a directory, read together (a theme brings some seventy); null if it is not there. */
    async function readSprites(dir: string): Promise<SpriteFile[] | null> {
      const root = await fs.rootAsync();
      if (!root.ok) return [];
      try {
        const at = dir.replace(/^\/+|\/+$/g, "") || ".";
        const opened = await root.value.openAtAsync(at, FsOpenFlags.read | FsOpenFlags.directory, 0);
        if (!opened.ok) return null;
        const entries = await opened.value.readDirAsync();
        await opened.value.dropAsync();
        const read = await Promise.all((entries.ok ? entries.value : []).map(async (e): Promise<SpriteFile | null> => {
          const m = /^(.+)\.(svg|png)$/i.exec(e.name);
          const bytes = m ? await readFile(root.value, `${at}/${e.name}`) : null;
          return m && bytes ? { name: m[1]!.toLowerCase(), type: m[2]!.toLowerCase() === "svg" ? "image/svg+xml" : "image/png", bytes } : null;
        }));
        return read.filter((s): s is SpriteFile => s !== null);
      } finally {
        await root.value.dropAsync().catch(() => {});
      }
    }
    // The system's own sprites, before anything asks for them: Classic's icon set, first of all.
    void iconSprites("/usr/themes/Classic/!Sprites", true).then(() => performance.mark("ossys:wimp sprites done")).catch((e) => ctx.log(`sprites: ${String(e)}`));

    /** Asks the screen to act on a listed window, as the user would (closing asks an owner that asks). */
    const act = (id: number, what: "raise" | "iconise" | "restore" | "close"): boolean => {
      if (!display || !windows.get(id)?.listed) return false;
      display.send({ type: "window-act", id, act: what });
      return true;
    };

    /** Options have been set, all of them stored by now: what follows here from some of them, and their watchers told. `counted` and `was`: the workspaces and the style before. */
    const optionsTold = (names: string[], counted: number, was: ReturnType<typeof styleOf>) => {
      // Fewer workspaces: the screen gathers the windows of those that went (and says if it now shows another).
      if (workspaces() !== counted) {
        workspace = Math.min(workspace, workspaces() - 1);
        tellWorkspace();
      }
      placeIconised();
      for (const name of names) if (name !== "desktop.style") optionSet(name);
      if (!names.includes("desktop.style")) return;
      // (Presets and the bar's layout are never set by a style, but while one is unset it reads as the style's.)
      if (styleOf(options.get("desktop.style") ?? "") !== was) for (const unset of [...Object.keys(STYLE_DEFAULTS[was]!), BAR_LAYOUT]) if (!options.get(unset) && !names.includes(unset)) optionSet(unset);
      optionSet("desktop.style");
    };

    /** Whether a caller is the system's Filer: a module, or the process Services runs as the service declared from FILER_SERVICE. */
    const isFiler = async (caller: Caller) => caller.kind !== "process" || (await serviceList()).some((v) => v.name === "Filer" && v.origin === FILER_SERVICE && v.pid === caller.id);
    /** What the Filer started each program as (STARTED_OPTION): the words, tabs between. */
    const startedAs = new Map<number, string>();
    /**
     * What a suspend keeps of the programs running: each program the Filer started (its arguments, to be
     * started again by the Filer, as "run" lines), and each Terminal window's shell (the screen adds the directory it was
     * in); what else runs in those shells' sessions will not resume. Which window was whose task, for the screen to put
     * the new windows where these were.
     */
    const suspendPlan = async (exact?: CheckpointApi) => {
      const tasks = await procs.listAsync();
      for (const pid of startedAs.keys()) if (!tasks.some((t) => t.pid === pid)) startedAs.delete(pid);
      const filer = [...windows.values()].find((w) => w.open && w.kind === "pinboard")?.owner ?? 0;
      const shells = new Map<number, Window>();
      for (const w of windows.values()) {
        if (!w.open || !w.shell || !w.tty) continue;
        const session = tasks.find((t) => t.group === w.tty!.state().foreground)?.session;
        if (session) shells.set(session, w);
      }
      for (const t of tasks) if (!taskNames.has(t.pid)) taskNames.set(t.pid, t.name);
      const report: { pid: number; name: string; resumes: boolean; why: string }[] = [];
      const resume: string[] = [];
      // (Whether each shell's tree can be frozen exactly, as far as can be told before it is tried.)
      const tree = (root: number) => {
        const pids = [root];
        for (let i = 0; i < pids.length; i++) for (const t of tasks) if (t.ppid === pids[i] && !pids.includes(t.pid)) pids.push(t.pid);
        return pids;
      };
      // (Less the members a freeze would leave out, which will not resume: their parents see them end.)
      const lost = new Map<number, string>();
      const keptOf = async (root: number) => { const all = tree(root); for (const [pid, why] of await exact!.apart(all)) lost.set(pid, why); return all.filter((p) => !lost.has(p)); };
      const unfrozen = new Map(await Promise.all([...shells.keys()].map(async (pid) => [pid, exact ? await exact.check(await keptOf(pid)) : "it was not looked at"] as const)));
      // The desktop programs the Filer started, each frozen exactly where it can be: the rest started again.
      const programs = new Set<number>(), inShells = new Set<number>();
      /** The programs started again by their kind, not for anything in them (no windows, Node, ...): what a suspend does not say it lost. */
      const ordinary = new Set<number>();
      /** The services' processes frozen with the programs connected to them (the X server): by root, its service's name and its tree. */
      const servers = new Map<number, { name: string; pids: number[] }>();
      // (A service's process thawed at an earlier resume is the Filer's child, but the service's, not a program of the session.)
      const services = await serviceList();
      for (const t of tasks) {
        if (shells.has(t.session)) {
          const leader = t.pid === t.session && !lost.has(t.pid), why = lost.get(t.pid) ?? unfrozen.get(t.session)!;
          if (!why) inShells.add(t.pid);
          report.push(!why ? { pid: t.pid, name: t.name, resumes: true, why: "resumes as it is" }
            : { pid: t.pid, name: t.name, resumes: leader, why: leader ? `started again: a new shell in its directory (${why})` : `will not resume (it ran in a Terminal's shell: ${why})` });
        } else if (filer && t.ppid === filer && t.args.length > 0 && !t.args.some((a) => a.endsWith("/!Boot")) && !services.some((v) => v.pid === t.pid)) {
          // (What the Wimp's part does not keep, said here rather than found at the freeze.)
          const mine = [...windows.values()].filter((w) => w.open && w.owner === t.pid);
          let keep = tree(t.pid);
          const kind = !mine.some((w) => !w.tty) ? "it has no windows" : NODE.test(t.args[0] ?? "") ? "it is a Node program, whose state is the browser's"
            : mine.some((w) => w.tty) ? "it has a terminal window of its own"
            : [...icons.values()].some((i) => i.owner === t.pid && i.giver !== null) ? "it holds an icon another program handed it" : "";
          let why = kind || (exact ? await exact.check(keep = await keptOf(t.pid)) : "it was not looked at");
          // (An X program connected to the X service: frozen with the server's tree, if that can be.
          // Its windows are the server's, so it has none of its own.)
          const X = /^pid \d+: it is connected to the X server \(pid (\d+)\)/;
          // (Less the members a freeze would leave out, as for any program: a compiler it runs, busy, says nothing of the X connection.)
          if (exact && why === "it has no windows") { const c = await exact.check(keep = await keptOf(t.pid)); if (X.test(c)) why = c; }
          const x = exact && X.exec(why);
          const service = x ? services.find((v) => v.pid === Number(x[1])) : undefined;
          if (exact && x && service) {
            const server = Number(x[1]);
            why = await exact.check([...keep, ...tree(server)]);
            if (!why) servers.set(server, { name: service.name, pids: tree(server) });
          }
          if (!why) programs.add(t.pid);
          else if (why === kind) ordinary.add(t.pid);
          report.push({ pid: t.pid, name: t.name, resumes: true, why: why ? `started again (${why})` : "resumes as it is" });
          if (!why) for (const p of tasks) if (lost.has(p.pid) && tree(t.pid).includes(p.pid)) report.push({ pid: p.pid, name: p.name, resumes: false, why: `will not resume (it ran under ${t.name}: ${lost.get(p.pid)})` });
          resume.push(["program", String(t.pid), startedAs.get(t.pid) ?? t.args.join("\t")].join("\t"));
        }
      }
      // (The services frozen with them, thawed first at a resume and given back to Services: "service" lines, which the Filer passes over.)
      for (const [pid, v] of servers) resume.push(`service\t${v.name}\t${pid}`);
      // (And the Filer's directory viewers, which it opens again.)
      for (const w of windows.values()) if (w.open && w.owner === filer && w.kind === "icons" && w.data.startsWith("/") && !w.data.includes("\n")) resume.push(`viewer\t${w.data}`);
      const kept = [...windows.values()].filter((w) => w.open && (w.listed || (w.kind === "terminal" && w.shell)));
      return { report, resume, shells, programs, inShells, servers, ordinary, windows: kept.map((w) => ({ id: w.number, task: taskNames.get(w.owner) ?? "?", kind: w.kind, shell: w.shell })) };
    };

    /** What became of each tree of a thaw, for the Filer: "<pid> thawed", or "<pid> <why>\t<its programs>", a line each. */
    const treesSaid = (trees: Thawed["trees"]) => trees.map((t) => (t.why ? `${t.root} ${oneLine(t.why)}\t${oneLine((t.names ?? []).join(", "))}` : `${t.root} thawed`)).join("\n");
    /** The services declared (none if the Services module is not there). */
    const serviceList = async (): Promise<SystemServiceInfo[]> => {
      try { return await (await ctx.lookup("ossys:system/services@0.2")).listAsync(); } catch { return []; }
    };
    /**
     * A suspended session's services: each service whose process was frozen with the
     * desktop programs connected to it (session.json's "service" lines: the X server) is stopped before the thaw, so
     * that Services lets go of its sockets (the thawed process makes its own listener again); the process is thawed with
     * the programs, in the same thaw, and then given to Services as the service's running program. Returns what to do
     * after the thaw, given the trees that came back.
     */
    const resumeServices = async (name: string): Promise<(back: Set<number>) => Promise<void>> => {
      const root = await fs.rootAsync();
      if (!root.ok) return async () => {};
      const bytes = await readFile(root.value, `${SNAPSHOTS}/${name}/session.json`.slice(1)).finally(() => void root.value.dropAsync().catch(() => {}));
      let lines: string[];
      // (Format 3 keeps them as `services`, its `resume` lines being in the sealed details; 2 among its `resume` lines.)
      try { const j = JSON.parse(new TextDecoder().decode(bytes ?? new Uint8Array())) as { resume?: unknown; services?: unknown }; lines = [...(j.resume as string[] | undefined ?? []), ...(j.services as string[] | undefined ?? [])].filter((l) => typeof l === "string" && l.startsWith("service\t")); } catch { return async () => {}; }
      if (lines.length === 0) return async () => {};
      let admin: SystemServiceAdmin;
      try { admin = await ctx.lookup("ossys:system/service-admin@0.3"); } catch { ctx.log("resume: the services cannot be given back (no Services module)"); return async () => {}; }
      const stopped: [service: string, pid: number][] = [];
      for (const line of lines) {
        const [, service = "", pid = "0"] = line.split("\t");
        const now = (await serviceList()).find((v) => v.name === service);
        if (!now) { ctx.log(`resume: the service ${service} is not declared: its frozen process is not given back to it`); continue; }
        // (Running already, as the resumed configuration starts the services that ran: the frozen process takes its place.)
        if (now.pid) ctx.log(`resume: the service ${service} is stopped (pid ${now.pid}) for its frozen process to take its place`);
        await admin.stopAsync(service);
        stopped.push([service, Number(pid)]);
      }
      return async (back) => {
        for (const [service, pid] of stopped) {
          const r = await admin.adoptAsync(service, back.has(pid) ? pid : 0);
          if (!r.ok && back.has(pid)) { ctx.log(`resume: the service ${service} would not take its process ${pid} (${r.error}): it is ended`); await procs.killAsync(pid, 9).catch(() => {}); await admin.adoptAsync(service, 0); }
        }
      };
    };
    /** The Checkpoint module's offer, the module loaded first if it is not (only when a session is suspended or resumed); or why not. */
    const checkpoint = async (): Promise<CheckpointApi | string> => {
      const have = checkpointOf(ctx.host);
      if (have) return have;
      const r = await (await ctx.lookup("ossys:kernel/modules@0.2")).loadAsync("checkpoint");
      return checkpointOf(ctx.host) ?? `the Checkpoint module could not be loaded (${r.ok ? "it offered nothing" : r.error})`;
    };
    /** What a Terminal window is, for a snapshot: its number, title, size, the shell it was made for and the screen the page gave. */
    const describeTerminal = (rdev: bigint, screens: Record<string, string>, shells: Map<number, Window>) => {
      const w = [...windows.values()].find((x) => x.tty && x.kind === "terminal" && deviceNumber(4, x.ttyNumber) === rdev);
      const shell = [...shells].find(([, x]) => x === w)?.[0] ?? 0;
      return w ? { number: w.ttyNumber, was: w.number, title: w.title, cols: w.port?.cols ?? 80, rows: w.port?.rows ?? 24, shell, screen: screens[String(w.number)] ?? "", ...(w.shown ? {} : { lazy: true }) } : null;
    };
    /**
     * Freezes the shells of Terminal windows (each with what runs in it) for a suspend, holding them at rest until the
     * snapshot is kept: null if there are none, or the account's key could not be had, or nothing could be frozen
     * (each is then started again from its command line, `why` saying so).
     */
    const freezeShells = async (shells: Map<number, Window>, programs: Set<number>, servers: Map<number, { name: string }> = new Map(), ask = false, promised: ReadonlySet<number> = new Set()): Promise<{ api: CheckpointApi; held: Held; key: Uint8Array; screens: Record<string, string> } | { why: string } | { refused: number[] } | null> => {
      if (shells.size === 0 && programs.size === 0) return null;
      const key = await snapshotKey(ctx.host);
      if (typeof key === "string") return { why: key };
      const api = await checkpoint();
      if (typeof api === "string") return { why: api };
      let screens: Record<string, string> = {};
      // (The desktop programs too: tagged, for the Filer to have them thawed before the Terminal's shells.)
      // (And the services they are connected to: thawed with them, in one thaw, as a connection is kept only between
      // processes made again together.)
      const tags = new Map<number, string>([...programs, ...servers.keys()].map((pid) => [pid, "program"] as const));
      // (The servers first: a program is frozen only with the X server it is connected to frozen already.)
      const freeze = () => { screens = {}; return api.freeze([...servers.keys(), ...shells.keys(), ...programs], { ms: FREEZE_MS, terminal: (rdev) => describeTerminal(rdev, screens, shells), tags }); };
      let held = await freeze();
      // A program caught busy, at a wait its list does not name (a GTK program's round trip to the X server as it draws)
      // or at none in time: everything carries on and the freeze is tried again a moment later, when it is likely at rest.
      for (let tries = 1; tries < FREEZE_TRIES && held.again.some((a) => (programs.has(a.pid) || servers.has(a.pid) || promised.has(a.pid)) && BUSY.test(a.why)); tries++) {
        held.release(true);
        ctx.log(`suspend: ${held.again.filter((a) => BUSY.test(a.why)).map((a) => a.pid).join(", ")} found busy; trying again`);
        await new Promise((r) => setTimeout(r, FREEZE_AGAIN_MS));
        held = await freeze();
      }
      // (`ask`, a suspend: desktop programs promised to resume exactly and refused even so are not left to be started
      // again unsaid, nor a Terminal's shell promised so (`promised`). Nothing is held while the user is asked.)
      const refused = held.again.filter((a) => programs.has(a.pid) || promised.has(a.pid)).map((a) => a.pid);
      if (ask && refused.length) { held.release(true); return { refused }; }
      if (held.exact.length === 0) { held.release(true); return { why: held.again[0]?.why ?? "nothing could be frozen" }; }
      for (const a of held.again) ctx.log(`suspend: ${programs.has(a.pid) ? "the program" : servers.has(a.pid) ? "the service's process" : "the shell"} ${a.pid} will be started again: ${a.why}`);
      for (const l of held.exact.flatMap((t) => t.lost)) ctx.log(`suspend: pid ${l.pid} is left out, and will not resume: ${l.why}`);
      return { api, held, key, screens };
    };
    /**
     * Where a keeping writes the frozen processes: beside the last session's (`processes.new`), which the Filer puts
     * in place with the rest once all of it is stored, so that a tab lost meanwhile leaves the last session whole
     * (session.c, "Beside"). Known as `processes` is, so that an unchanged checkpoint is still not written: by its
     * size and time, which a rename keeps (not its inode number, which a host folder's does not).
     */
    const beside = (api: CheckpointApi, name: string, key: Uint8Array, id: string): SnapshotStore => {
      const packs = `${SNAPSHOTS}/${name}/packs`;
      const kept = api.sealed(`${SNAPSHOTS}/${name}/processes`, key, `${name}/processes`, { packs });
      const next = api.sealed(`${SNAPSHOTS}/${name}/processes.new`, key, `${name}/processes`, { packs, id });
      return {
        write: (bytes) => next.write(bytes),
        read: () => kept.read(),
        ...(kept.id ? { id: kept.id } : {}),
        ...(next.packs ? { packs: next.packs } : {}),
        stamp: async () => { const s = (await next.stamp?.()) ?? (await kept.stamp?.()) ?? null; return s && s.slice(s.indexOf(" ") + 1); },
      };
    };
    /** The tables kept beside a session's packs (each that is there names packs that must stay). */
    const tablesOf = (api: CheckpointApi, name: string, key: Uint8Array): SnapshotStore[] =>
      ["processes", "processes.new"].map((n) => api.sealed(`${SNAPSHOTS}/${name}/${n}`, key, `${name}/processes`));
    /**
     * A session's sealed part (its frozen processes, or its files) as a thaw or the Filer reads it: `processes`, or, where
     * that will not open, `processes.renamed` (sealed for this name by `reseal` and not yet put in its place when a
     * rename stopped).
     */
    const keptOf = (api: CheckpointApi, name: string, key: Uint8Array, part: SealedPart = "processes"): SnapshotStore => {
      const packs = part === "processes" ? { packs: `${SNAPSHOTS}/${name}/packs` } : {};
      const kept = api.sealed(`${SNAPSHOTS}/${name}/${part}`, key, `${name}/${part}`, packs);
      const renamed = api.sealed(`${SNAPSHOTS}/${name}/${part}.renamed`, key, `${name}/${part}`, packs);
      return {
        write: (bytes) => kept.write(bytes),
        read: () => kept.read().catch((e: unknown) => renamed.read().catch(() => { throw e; })),
        opened: () => kept.opened!().catch((e: unknown) => renamed.opened!().catch(() => { throw e; })),
        ...(kept.packs ? { packs: kept.packs } : {}),
      };
    };
    /** Whether a session has a part (`processes`, or the one a rename left beside it). */
    const hasPart = async (name: string, part: SealedPart): Promise<boolean> => {
      const root = await fs.rootAsync();
      if (!root.ok) return false;
      try { return (await root.value.statAtAsync(`${SNAPSHOTS}/${name}/${part}`.slice(1))).ok || (await root.value.statAtAsync(`${SNAPSHOTS}/${name}/${part}.renamed`.slice(1))).ok; } finally { void root.value.dropAsync().catch(() => {}); }
    };
    /**
     * Which keeping's files and details a session's other parts must be (ADR 0106): what its frozen processes' table
     * names, where it has them; else what its details name of its files. Null: a session an OSSys before 1.4 kept, whose
     * parts name nothing (read as they are), or one with neither.
     */
    const expected = async (api: CheckpointApi, name: string, key: Uint8Array): Promise<{ files: string | null; details: string | null } | null> => {
      // (A table an OSSys before 1.4 kept, sealed as 1 (refused since 1.5, seal.ts) or not at all, names no parts: what it
      // is decides nothing here, as it is never thawed beside parts of 1.4. One sealed as 1.4 seals it that does not open refuses.)
      if (await hasPart(name, "processes")) {
        const b = await api.bound(keptOf(api, name, key)).catch((e: unknown) => { if (e instanceof Error && (e.message === NOT_SEALED || e.message === SEALED_1_REFUSED)) return null; throw e; });
        if (b) return { files: b.files, details: b.session };
      }
      if (!(await hasPart(name, "details"))) return null;
      const d = await keptOf(api, name, key, "details").opened!();
      return { files: (JSON.parse(new TextDecoder().decode(d.bytes)) as { filesId?: string | null }).filesId ?? null, details: d.id };
    };
    /**
     * A session's `files` (the Filer's archive of the memory volumes) sealed as its `processes` are, under the account's
     * key with "<name>/files" and the keeping's id as associated data, since no process may have the key; and the rest
     * of a keeping that needed to know whether the files changed (ADR 0106). The bytes go between the Filer (`owner`)
     * and the Wimp through pipes, never a file (ADR 0116): "send" answers TRANSFER and the number of a pipe's write end,
     * for the Filer to take and write the archive into, which is read meanwhile; "seal" then writes what came, once the
     * Filer closed its end, sealed beside the last (`files.new`, stored before this answers); "same" says the files are as
     * last kept; "none" that none are kept. Then, for the keeping under way, its `details` are written beside the last
     * (`details.new`) where they changed, and its table is made, naming the ids of both (so a resume takes no part from
     * another keeping), and stored, before this answers. "open" opens `files` (or `files.renamed`) whole, so that one
     * changed is refused before anything is put back, and "details" opens `details`: each answered TRANSFER, a pipe's
     * read end and the size, written into once answered; each refused if it is not the keeping's that the rest names.
     * "" or why not. An archive kept unsealed (before OSSys 1.4) is refused, as a snapshot of an earlier format is. With
     * no key, "seal" keeps nothing (never the files unsealed): UNKEPT and why, which the suspend's card says
     * (`filesUnkept`).
     */
    const sessionFiles = async (how: string, name: string, owner: number): Promise<string> => {
      if (!SESSION_NAME.test(name)) return "it has no name a session may have";
      if (how === "send") {
        const p = await sessionPipe(owner, false);
        const chunks: Uint8Array[] = [];
        sent = { owner, bytes: (async () => {
          try {
            for (;;) {
              const r = await p.other.readAsync(SESSION_PIPE);
              if (!r.ok) return null;
              if (r.value.length === 0) break;
              chunks.push(r.value);
            }
          } finally { await p.other.dropAsync().catch(() => {}); }
          // (An end never taken was dropped: nothing came, which is no archive.)
          if (!(await p.took)) return null;
          const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
          let at = 0;
          for (const c of chunks.splice(0)) { all.set(c, at); at += c.length; }
          return all;
        })() };
        return `${TRANSFER}${p.number}`;
      }
      // (What the Filer sent, taken once whether or not it is sealed.)
      const archive = how === "seal" && sent?.owner === owner ? sent.bytes : null;
      if (how === "seal") sent = null;
      // (The keeping under way asked for the key once, at its start.)
      const key = pending?.name === name && pending.key ? pending.key : await snapshotKey(ctx.host);
      if (typeof key === "string" && how === "seal") { filesUnkept = key; return `${UNKEPT}${key}`; }
      if (typeof key === "string") return how === "same" || how === "none" ? `${UNKEPT}${key}` : key;
      const api = await checkpoint();
      if (typeof api === "string") return api;
      /** `bytes` handed to the Filer through a pipe: TRANSFER, the number of its read end, and the size. */
      const handBack = async (bytes: Uint8Array) => {
        const p = await sessionPipe(owner, true);
        void (async () => {
          try {
            for (let at = 0; at < bytes.length;) {
              const r = await p.other.writeAsync(bytes.subarray(at, at + SESSION_PIPE));
              if (!r.ok || r.value === 0) break;
              at += r.value;
            }
          } finally { await p.other.dropAsync().catch(() => {}); }
        })().catch(() => {});
        return `${TRANSFER}${p.number} ${bytes.length}`;
      };
      try {
        if (how === "seal" || how === "same" || how === "none") {
          let files: string | null = null;
          if (how === "seal") {
            const bytes = archive ? await archive : null;
            if (!bytes) return "the archive did not come whole from the Filer";
            files = pending?.name === name ? pending.keeping : freshId();
            await api.sealed(`${SNAPSHOTS}/${name}/files.new`, key, `${name}/files`, { id: files }).write(bytes);
            filesKept.set(name, files);
          } else if (how === "same") files = filesKept.get(name) ?? (await keptOf(api, name, key, "files").opened!()).id;
          return await keepRest(api, key, name, files);
        }
        const want = await expected(api, name, key);
        if (how === "details") {
          const d = await keptOf(api, name, key, "details").opened!();
          if (want && d.id !== want.details) return "its details are not those kept with the rest of it (another keeping's)";
          return await handBack(d.bytes);
        }
        // (None kept with the rest, by what the rest names: "none", whatever session.json says.)
        if (want && want.files === null) return "none";
        const f = await keptOf(api, name, key, "files").opened!();
        if (want && f.id !== want.files) return "they are not those kept with the rest of it (another keeping's)";
        return await handBack(f.bytes);
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        return why === NOT_SEALED ? "they were kept unsealed, by an OSSys before 1.4, and are not put back" : why;
      }
    };
    /** The archive the Filer is sending (`sessionFiles`'s "send"), as it comes: null if it did not come whole. */
    let sent: { owner: number; bytes: Promise<Uint8Array | null> } | null = null;
    /**
     * The rest of the keeping under way once its files are known (`files`: their id, or null for none): its details
     * written beside the last if they changed (else the last's id kept), then its table made with both ids and stored.
     * "" or why not (the keeping fails then, and the last session stays as it was).
     */
    const keepRest = async (api: CheckpointApi, key: Uint8Array, name: string, files: string | null): Promise<string> => {
      const k = pending;
      if (!k || k.name !== name) return "";
      const text = JSON.stringify({ ...k.details, filesId: files });
      const last = detailsKept.get(name);
      let details = last?.id ?? null;
      if (!last || last.text !== text || !(await hasPart(name, "details"))) {
        details = k.keeping;
        await api.sealed(`${SNAPSHOTS}/${name}/details.new`, key, `${name}/details`, { id: details }).write(new TextEncoder().encode(text));
        detailsKept.set(name, { text, id: details });
      }
      if (!k.bind) return "";
      k.bind({ files, session: details });
      try { await k.writing; } catch (e) { return `its frozen programs could not be kept: ${e instanceof Error ? e.message : String(e)}`; }
      return "";
    };
    /** A keeping under way: its name and id, the details it keeps, and (where it froze processes) what makes and stores its table once told the parts' ids. */
    let pending: { name: string; keeping: string; key?: Uint8Array; details: Record<string, unknown>; bind?: (b: Bound | null) => void; writing?: Promise<number> } | null = null;
    /**
     * What of the page's session.json is the user's work, taken out of it for the keeping's `details` (sealed): the
     * `resume` lines, the layout (terminals' text and directories, windows' titles) and what ran in words; session.json
     * keeps what the chooser shows, what ran by its programs' names, and each desktop program's pid with (a program of the
     * system image's) its path, without arguments (`programs`: so a kept session's Edits are known), with each process of
     * the system image's frozen in a Terminal's shell's tree (`inTrees`, so lined). With no key (`keyed` false) nothing of it is kept
     * sealed, so session.json keeps only what is not the user's: each `resume` line's program without its arguments (a
     * terminal in /home, no viewer), the layout without text, directories or titles.
     */
    const privateOf = (page: Record<string, unknown>, keyed: boolean, inTrees: string[] = []): Record<string, unknown> => {
      const resume = page.resume as string[] | undefined, layout = page.layout as Record<string, unknown>[] | undefined, tasks = page.tasks as string[] | undefined;
      if (tasks) page.tasks = tasks.map((t) => t.split(/ in |: /)[0]);
      // (Format 3: session.json with its user's work in `details`; 2 as before, without what is the user's.)
      // (A service's line names the service and its process alone, and is read before the details are opened: kept as `services`.)
      if (keyed) {
        const services = (resume ?? []).filter((l) => l.startsWith("service\t"));
        if (services.length) page.services = services;
        // (And each desktop program by its pid and, for a program of the system image, its path alone, as `programs`: how
        // Edit and the Filer know which Edit's recovery copies a kept session holds without the key (recover.c in !Edit).)
        const programs = (resume ?? []).flatMap((l) => {
          const w = l.split("\t");
          return w[0] === "program" ? [["program", w[1] ?? "0", ...(SYSTEM_PROGRAM.test(w[2] ?? "") ? [w[2]!] : [])].join("\t")] : [];
        });
        programs.push(...inTrees);
        if (programs.length) page.programs = programs;
        delete page.resume; delete page.layout; page.format = 3;
      } else {
        if (resume) {
          page.resume = resume.flatMap((l) => {
            const w = l.split("\t");
            if (w[0] === "viewer") return [];
            if (w[0] === "terminal") return [["terminal", "/home", ...w.slice(2, 3)].join("\t")];
            return [w.slice(0, w[0] === "program" ? 3 : 2).join("\t")];
          });
        }
        if (layout) page.layout = layout.map((l) => { const rest = { ...l }; delete rest.text; delete rest.cwd; delete rest.title; return rest; });
      }
      return { resume: resume ?? [], layout: layout ?? [], tasks: tasks ?? [] };
    };
    /** What was last kept of each session's files and details in this run: their ids (and the details' text), so that the same are not written again. */
    const filesKept = new Map<string, string>(), detailsKept = new Map<string, { text: string; id: string }>();
    const freshId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    /** Removes a file, if it is there. */
    const unlink = async (path: string) => {
      const root = await fs.rootAsync();
      if (!root.ok) return;
      await root.value.unlinkAtAsync(path.slice(1)).catch(() => {});
      await root.value.dropAsync().catch(() => {});
    };

    /** How many things the user has done (events of the page's that are theirs). */
    let activity = 0;
    /** Whether a session is being kept now (a suspend, or a checkpoint): one at a time. */
    let keeping = false;
    /** Why this keeping's files were not kept (no key), or "": a suspend says so on its card; a checkpoint says nothing. */
    let filesUnkept = "";
    /** A suspend under way: told the next word of the page, then of the Filer (or "failed", if none comes in `ms`). */
    let suspendHeard: ((word: string) => void) | null = null;
    /** How a resume's thaw goes (processes made of the snapshot's), for the page's card: the latest, at most ten times a second. */
    const thawing = (tag: string) => {
      let at = 0, word = "", timer: ReturnType<typeof setTimeout> | undefined;
      const send = () => { at = Date.now(); timer = undefined; display?.send({ type: "option", name: "system.sessions-kept", value: word }); };
      return (done: number, all: number) => { word = JSON.stringify({ state: "thawing", tag, done, all }); timer ??= setTimeout(send, Math.max(0, at + 100 - Date.now())); };
    };
    const heard = (ms: number) => new Promise<string>((resolve) => {
      const timer = setTimeout(() => { suspendHeard = null; resolve("failed nothing answered"); }, ms);
      suspendHeard = (word) => { clearTimeout(timer); suspendHeard = null; resolve(word); };
    });

    /**
     * Keeps the session as `name`. `ends`: a suspend, which asks the programs first, says how it goes over the
     * desktop and ends everything once it is stored. Otherwise a checkpoint: nobody is asked, nothing is shown,
     * the frozen processes carry on as soon as they are written (the Filer keeps the files after), and the
     * session goes on. One at a time.
     */
    const keepSession = async (name: string, ends: boolean, caller?: Caller): Promise<Result<boolean, DesktopError>> => {
      if (keeping) return ok(false);
      keeping = true;
      try { return await keepingSession(name, ends, caller); } finally { keeping = false; }
    };
    /**
     * Suspend's question when desktop programs it promised would resume exactly are refused even after the retries (the
     * owner's decision of 24 Dec 2026): one form, in the Suspend form's style, naming them all, everything carrying on
     * meanwhile. A program that ends leaves the list; once none is left the suspend goes on ("again"). `lines`: what each
     * listed is said to lose (a Terminal's shell, `shells`, its running command). The button pressed ("cancel", "again",
     * "anyway") and those still listed.
     */
    const askRefused = (refused: number[], lines: Map<number, string>, shells: ReadonlyMap<number, unknown>, caller: Caller) => new Promise<{ button: string; left: Set<number> }>((resolve) => {
      const left = new Set(refused), win = new Window(who(caller));
      const label = (text: string) => ({ kind: "label" as const, name: "", label: text, value: "", options: [] as string[] });
      const controls = () => [
        label(left.size === 1 ? "This program could not be frozen just now:" : "These programs could not be frozen just now:"),
        ...[...left].map((pid) => label(lines.get(pid) ?? String(pid))),
        label(`${[...left].some((pid) => !shells.has(pid)) ? "Suspend anyway asks each program to save its work first. " : ""}Or try again in a moment.`),
        ...[["cancel", "Cancel"], ["again", "Try again"], ["anyway", "Suspend anyway"]].map(([name, text]) => ({ kind: "button" as const, name: name!, label: text!, value: "", options: [] as string[] })),
      ];
      const watch = setInterval(() => void procs.listAsync().then((tasks) => {
        const was = left.size;
        for (const pid of left) if (!tasks.some((t) => t.pid === pid)) left.delete(pid);
        if (left.size === 0) win.answer?.("again");
        else if (left.size < was) display?.send({ type: "window-controls", id: win.number, controls: controls() });
      }, () => {}), 500);
      win.kind = "form";
      win.answer = (button) => { win.answer = null; clearInterval(watch); win.shut(true); resolve({ button, left }); };
      register(win, "Suspend session", caller);
      display?.send({ type: "window-open", id: win.number, title: "Suspend session", kind: "form", controls: controls() });
    });
    const keepingSession = async (name: string, ends: boolean, caller?: Caller): Promise<Result<boolean, DesktopError>> => {
      if (!display) return err("no-display");
      filesUnkept = "";
      const state = (value: string) => { if (ends) display?.send({ type: "option", name: "system.suspend-state", value }); else if (value.startsWith("failed")) ctx.log(`checkpoint: ${value}`); };
      // (A leaf name of /home/!Boot/snapshots, where sessions are kept: only while /home is the user's storage, connected.)
      name = name.trim();
      if (!SESSION_NAME.test(name) || !/^(?!memory )\S+ online/.test(home.get(HOME_OPTION) ?? "")) return err("invalid");
      // What is to come back, and which window was whose, before any of them goes; the page adds the layout, the
      // Filer keeps the snapshot and says when it is safely stored (or why not: the page shows it, nothing ends).
      // (The desktop programs to be frozen exactly are not asked before closing: they keep what they hold.)
      const looked = await suspendPlan();
      const api = looked.programs.size || looked.shells.size ? await checkpoint() : "";
      let plan = typeof api === "string" ? looked : await suspendPlan(api);
      // (Nor what runs in a Terminal's shell that is to be frozen: an X server there, asked, would end with its clients.)
      // (Nor a service frozen with the programs connected to it: the X server's windows are its clients'.)
      if (ends && !(await askQuit(new Set([...plan.programs, ...plan.inShells, ...[...plan.servers.values()].flatMap((v) => v.pids)])))) return ok(false);
      // (The page says so over the desktop from here on, while the programs are frozen and the snapshot is kept.)
      state(`starting ${name}`);
      // The Terminal windows' shells and the desktop programs, frozen exactly where they can be and held at rest until
      // the snapshot is kept; the page gives each shell's screen, and what it has of each program's
      // windows, which go into the sealed snapshot, not session.json.
      let frozen = await freezeShells(plan.shells, plan.programs, plan.servers, ends && !!caller, plan.inShells);
      // Programs promised to resume exactly that would not freeze: the user is asked, in one form, with the desktop
      // uncovered. Anyway: each listed is asked to quit as Log out asks (one cancelling stops the suspend), and is started
      // again. Then planned afresh (what ended meanwhile is gone from it) and frozen again.
      for (let anyway = new Set<number>(); frozen && "refused" in frozen;) {
        state("asking");
        // (A Terminal's shell by its window and what runs in it, which is what it loses: it has nothing to be asked.)
        const tasks = await procs.listAsync(), lines = new Map(plan.report.map((t) => [t.pid, `${t.name}: would be started again when the session is resumed, losing its unsaved work`]));
        for (const [pid, w] of plan.shells) lines.set(pid, `${w.title} (${tasks.findLast((t) => t.group === w.tty?.state().foreground)?.name ?? "its shell"}): would be started again as a new shell in its directory, its screen kept, losing the command running in it`);
        const answer = await askRefused(frozen.refused, lines, plan.shells, caller!);
        if (answer.button === "cancel" || (answer.button === "anyway" && !(await askQuit(new Set(), answer.left)))) return ok(false);
        if (answer.button === "anyway") anyway = new Set([...anyway, ...answer.left]);
        plan = await suspendPlan(typeof api === "string" ? undefined : api);
        for (const pid of anyway) { plan.programs.delete(pid); plan.inShells.delete(pid); }
        state(`starting ${name}`);
        frozen = await freezeShells(plan.shells, plan.programs, plan.servers, true, plan.inShells);
      }
      const exact = frozen && "held" in frozen ? frozen : null;
      if (frozen && "why" in frozen) ctx.log(`suspend: the Terminal windows' shells and the desktop programs will be started again: ${frozen.why}`);
      const trees = exact ? exact.held.exact.map((t) => ({ pid: t.root, window: plan.shells.get(t.root)?.number ?? 0 })) : [];
      // (Every frozen process's windows, a Terminal's shell's tree's too: an X server run there has its windows kept.)
      const still = new Set(exact ? exact.held.exact.flatMap((t) => t.pids) : []);
      // (A pointer grab of a frozen program's is let go: the page tells no one, as its owner is at rest.)
      if (grabbing && still.has(grabbing.owner)) { display.send({ type: "pointer-grab", id: grabbing.number, on: false }); grabbing = null; }
      const programs = [...windows.values(), ...icons.values()].filter((w) => still.has(w.owner)).map((w) => w.number);
      const laid = heard(10_000);
      display.send({ type: "option", name: "system.suspend", value: JSON.stringify({ name, resume: plan.resume, windows: plan.windows, exact: trees, programs, top: exact?.held.top ?? 0, system: OSSYS_VERSION }) });
      let snapshot = await laid;
      if (snapshot.startsWith("failed")) { exact?.held.release(true); state(snapshot); return ok(false); }
      if (exact) {
        const page = JSON.parse(snapshot) as { screens?: Record<string, string>; records?: Record<string, unknown>; exact?: unknown[] };
        Object.assign(exact.screens, page.screens ?? {});
        delete page.screens;
        pages.clear();
        for (const [n, record] of Object.entries(page.records ?? {})) pages.set(Number(n), record);
        delete page.records;
        // (A seal for this name left by a rename that stopped is not the session's any more.)
        await unlink(`${SNAPSHOTS}/${name}/processes.renamed`);
        // The table is made once the Filer has said whether the files changed (`keepRest`), naming the ids of the parts
        // kept with it; the processes carry on (a checkpoint's) as soon as all is taken, which is at once.
        // (Its packs are stored before the Filer is told, as the whole snapshot was: the card's bar says so, and the
        // files' upload follows, not beside them. The table is asked for its binding once they are.)
        const keeping = freshId();
        let bind: (b: Bound | null) => void = () => {}, packed: () => void = () => {};
        const bound = new Promise<Bound | null>((resolve) => { bind = resolve; });
        const stored = new Promise<void>((resolve) => { packed = resolve; });
        const writing = exact.held.write(beside(exact.api, name, exact.key, keeping), ends ? undefined : () => exact.held.release(true), !ends, () => { packed(); return bound; });
        writing.catch((e: unknown) => ctx.log(`suspend: the frozen processes could not be kept: ${e instanceof Error ? e.message : String(e)}`));
        pending = { name, keeping, key: exact.key, details: {}, bind, writing };
        await Promise.race([stored, writing.then(() => {}, () => {})]);
        snapshot = JSON.stringify(page);
      } else {
        // (What the page had of the windows goes only into the sealed snapshot, never into session.json.)
        const page = JSON.parse(snapshot) as { screens?: unknown; records?: unknown };
        delete page.screens;
        delete page.records;
        snapshot = JSON.stringify(page);
        const key = await snapshotKey(ctx.host);
        pending = { name, keeping: freshId(), ...(typeof key === "string" ? {} : { key }), details: {} };
      }
      {
        // (The user's work goes into the sealed details, never into session.json.)
        const page = JSON.parse(snapshot) as Record<string, unknown>;
        // (And the processes frozen in a Terminal's shell's tree, as Edit started there, which no `program` line names.)
        const named = new Set(plan.resume.flatMap((l) => (l.startsWith("program\t") ? [Number(l.split("\t")[1])] : [])));
        const inTrees = exact ? (await procs.listAsync().catch(() => [])).filter((p) => still.has(p.pid) && !named.has(p.pid) && SYSTEM_PROGRAM.test(p.args[0] ?? "")).map((p) => `program\t${p.pid}\t${p.args[0]}`) : [];
        pending.details = privateOf(page, !!pending.key, inTrees);
        snapshot = JSON.stringify(page);
      }
      // (None now: none written beside, for the Filer to put in place; the last session's goes once the new one is kept.)
      const none = !exact;
      if (none) await unlink(`${SNAPSHOTS}/${name}/processes.new`);
      // (A checkpoint's, said so: the Filer writes none of it that is the same as it last wrote there.)
      if (!ends) snapshot = JSON.stringify({ ...JSON.parse(snapshot) as object, checkpoint: true });
      options.set("system.suspend", snapshot);
      optionSet("system.suspend");
      // (The Filer says "writing" every few seconds while it writes, "writing <done> <total>" for a suspend's card, and
      // "uploading" once it waits for the upload.)
      let word = await heard(60_000);
      for (; word.startsWith("writing") || word === "uploading"; word = await heard(word === "uploading" ? 30 * 60_000 : 60_000)) {
        if (word !== "writing") state(word);
      }
      options.delete("system.suspend");
      const kept = pending;
      pending = null;
      // (A table not yet made is not made now; the processes carry on, a checkpoint's already.)
      kept?.bind?.(null);
      if (word !== "done") {
        exact?.held.release(true);
        state(word);
        return ok(false);
      }
      if (!ends) exact?.held.release(true);
      if (none) { await unlink(`${SNAPSHOTS}/${name}/processes`); await unlink(`${SNAPSHOTS}/${name}/processes.renamed`); }
      // Packs that no table kept beside them names any more go, now that the new table is in its place.
      if (exact) await exact.api.collect(beside(exact.api, name, exact.key, freshId()), tablesOf(exact.api, name, exact.key)).catch(() => 0);
      if (!ends) return ok(true);
      // What of the session was not kept as it was, for the page to say with the session's name, a line each: every task of
      // the form that was not frozen, but for the programs started again for their kind alone.
      const thawable = still;
      const again = new Set([...plan.shells.keys(), ...plan.resume.flatMap((l) => (l.startsWith("program\t") ? [Number(l.split("\t")[1])] : []))]);
      const lost = plan.report.filter((t) => !thawable.has(t.pid) && !plan.ordinary.has(t.pid)).map((t) => `${t.name} (${again.has(t.pid) ? "started again" : "not resumed"})`);
      if (filesUnkept) lost.push(`the files in memory, such as /tmp's (not kept at all: there is no key to seal them, as ${filesUnkept})`);
      for (const t of await procs.listAsync()) await procs.killAsync(t.pid, 9).catch(() => {});
      display.send({ type: "option", name: "system.suspended", value: [name, ...lost].join("\n") });
      display.send({ type: "power", restart: false });
      return ok(true);
    };

    /** The Wimp's part of a snapshot, once loaded; and what the page gave of each frozen program's windows and icons. */
    let part: CheckpointPart | undefined;
    const pages = new Map<number, unknown>();
    const requestQuit = (): boolean | Promise<boolean> => askQuit(new Set());
    const askQuit = (except: ReadonlySet<number>, only?: ReadonlySet<number>): boolean | Promise<boolean> => {
      // Ask each program that has a window which asks before closing. Nobody is waited
      // for longer than a stuck program is ever allowed.
      // (And whoever watches every option, which is the Filer keeping the user's Choices: it writes what waits to be
      // written before agreeing. `only`: those programs alone, Suspend anyway's.)
      const owners = new Set([...[...windows.values()].filter((w) => w.asks && !except.has(w.owner) && (!only || only.has(w.owner))).map((w) => w.owner), ...only ? [] : [...optionWatches].filter((w) => w.names.includes("*")).map((w) => w.owner)]);
      if (owners.size === 0) return true;
      return new Promise<boolean>((resolve) => {
        const waiting = new Set(owners);
        let agreed = true;
        const finish = () => { clearTimeout(timer); quitAnswer = null; resolve(agreed); };
        const timer = setTimeout(finish, CLOSE_GRACE_MS);
        quitAnswer = (owner, agree) => {
          if (!waiting.delete(owner)) return;
          if (!agree) agreed = false;
          if (!agree || waiting.size === 0) finish();
        };
        for (const owner of owners) post(owner, event("quit-request", 0));
      });
    };

    /** The browser the kernel runs in, as "Chrome 131.0.0.0". */
    const browser = () => /(Firefox|Edg|Chrome|Safari)\/[\d.]+/.exec((globalThis.navigator as { userAgent?: string } | undefined)?.userAgent ?? "")?.[0].replace("Edg", "Edge").replace("/", " ") ?? "unknown";

    /**
     * The browser's storage for this site (where the system image is kept), as "<bytes used> <bytes allowed>";
     * empty where the browser will not say. A program cannot ask the browser itself (the Filer's Free space display does).
     */
    const storage = async (): Promise<string> => {
      const estimate = await (globalThis.navigator as { storage?: { estimate?: () => Promise<{ usage?: number; quota?: number }> } } | undefined)?.storage?.estimate?.().catch(() => undefined);
      return estimate?.quota ? `${Math.round(estimate.usage ?? 0)} ${Math.round(estimate.quota)}` : "";
    };

    const show = (desktop: boolean): Result<void, DesktopError> => {
      if (!display) return err("no-display");
      display.send({ type: "show", desktop });
      return ok(undefined);
    };

    return {
      exports: {
        "ossys:desktop/wimp@0.49.0": {
          createIcon(name, sprite, side, caller) {
            if (!display) return err("no-display");
            // (The far right is the system's: a program there would hear the shutdown key.)
            if (!name || (side === "far-right" && caller.kind === "process")) return err("invalid");
            return addIcon(name, sprite, side, caller);
          },
          createPlacedIcon(name, sprite, entry, caller) {
            if (!display) return err("no-display");
            if (!name || !entry.startsWith("/")) return err("invalid");
            return addIcon(name, sprite, "left", caller, entry);
          },
          editBar(caller) {
            if (!display) return err("no-display");
            const editor = { owner: who(caller), drop() { if (barEditors.delete(editor) && barEditors.size === 0) display.send({ type: "option", name: BAR_EDITING, value: "" }); } };
            barEditors.add(editor);
            if (barEditors.size === 1) display.send({ type: "option", name: BAR_EDITING, value: "on" });
            return ok(editor);
          },
          async takeIcons(caller) {
            // (Icons of a batch still on its way are waited for: so are any, while the caller has none and some are promised.)
            const coming = () => promised.size > 0 && [...icons.values()].filter((i) => i.untaken && i.owner === who(caller)).every((i) => !whole(i.batch));
            if (caller.kind === "process" && coming()) {
              await new Promise<void>((done) => {
                const late = setTimeout(() => asked.done(), PROMISE_MS);
                const asked = { pid: caller.id, done: () => { clearTimeout(late); asking.delete(asked); done(); } };
                asking.add(asked);
              });
            }
            const mine = [...icons.values()].filter((i) => i.untaken && i.owner === who(caller));
            for (const i of mine) i.untaken = false;
            return mine.map((i) => new Taken(i));
          },
          async createApplet(name, width, side, caller) {
            if (!display) return err("no-display");
            if (!appletWidth(width)) return err("invalid");
            const place = await taskOf(caller);
            const icon = new Icon(who(caller));
            icon.side = side;
            icon.applet = true;
            icons.set(icon.number, icon);
            appeared(icon.owner);
            display.send({ type: "applet-add", id: icon.number, name, width, side, ...place });
            return ok(icon);
          },
          watchOptions(names, caller) {
            const watch = { owner: who(caller), names: [...names], drop() { optionWatches.delete(watch); } };
            optionWatches.add(watch);
            return ok(watch);
          },
          createTerminal: (title, cols, rows, caller) => terminalWindow(title, cols, rows, false, caller),
          createConsole: (title, cols, rows, caller) => terminalWindow(title, cols, rows, true, caller),
          createBox(title, message, field, buttons, caller) {
            if (!display) return err("no-display");
            if (buttons.length === 0) return err("invalid");
            const win = new Window(who(caller));
            win.kind = "box";
            register(win, title, caller);
            display.send({ type: "window-open", id: win.number, title, kind: "box", message, field: field ?? null, buttons });
            return ok(win);
          },
          watchHelp(caller) {
            if (!display) return err("no-display");
            const watch = { owner: who(caller), drop() { helpers.delete(watch); if (helpers.size === 0) display.send({ type: "help-watch", on: false }); } };
            if (helpers.size === 0) display.send({ type: "help-watch", on: true });
            helpers.add(watch);
            return ok(watch);
          },
          typeText(text) { display?.send({ type: "type-text", text }); },
          // A notification (desktop 0.36.0): to the page as it is, with the task that sent it, its texts cut short; the page
          // shows them as text, in a box of its own while the tab is in view, else as the browser's notification if allowed.
          // (With no display, ?shell or the ossys command, there is nowhere to show it: system.display says so, which
          // notify-send asks first. The page shows the task's name and, for a program not of the system image, where it is.)
          // The program and the system's mark are the kernel's account of what the process runs (caller.program, ADR 0115:
          // only a program a grant covers has one, each service's among them), never its arguments, which it chose; a module
          // (Net, of the tunnel) is the system's. Any other sender is shown by its task's name alone, unmarked.
          async notify(summary, body, urgency, timeout, caller) {
            if (!display) return;
            const info = caller.kind === "process" ? (await procs.listAsync().catch(() => [])).find((p) => p.pid === caller.id) : undefined;
            const program = caller.kind === "process" ? (caller.program ?? "") : "";
            screen({ type: "notify", from: caller.kind === "module" ? caller.name : (info?.name ?? ""), summary: summary.slice(0, 200), body: body.slice(0, 1000), urgency: Math.min(urgency, 2), timeout: Math.min(timeout, 60_000),
              program, system: caller.kind !== "process" || SYSTEM_PROGRAM.test(program) });
          },
          measureText(text, size, family) {
            // Measured here where there is a canvas to measure with (a browser's worker); guessed otherwise.
            const px = Math.min(400, Math.max(1, size));
            const Canvas = (globalThis as { OffscreenCanvas?: new (w: number, h: number) => { getContext(kind: "2d"): { font: string; measureText(t: string): { width: number } } | null } }).OffscreenCanvas;
            const ctx2d = Canvas ? new Canvas(1, 1).getContext("2d") : null;
            if (!ctx2d) return Math.round(text.length * px * 0.55);
            ctx2d.font = `${px}px ${family.replace(/[^\w ,-]/g, "") || "sans-serif"}`;
            return Math.round(ctx2d.measureText(text).width);
          },
          rasterise(data, mediaType, width, height) {
            if (!display) return err("no-display");
            if (width > 1024 || height > 1024 || (width === 0) !== (height === 0) || !/^image\/[\w.+-]+$/.test(mediaType)) return err("invalid");
            // The screen draws it (only the page can draw an SVG) and answers; a stuck page is not waited for.
            return new Promise((resolve) => {
              const request = nextRequest++;
              const timer = setTimeout(() => { rasterising.delete(request); resolve(err("invalid")); }, 10_000);
              rasterising.set(request, (r) => { clearTimeout(timer); resolve(r); });
              display.send({ type: "rasterise", request, picture: { type: mediaType, bytes: data }, width, height });
            });
          },
          setClipboard(text, caller) {
            clipboard = text;
            display?.send({ type: "clipboard", text });
            clipboardSet(who(caller));
          },
          getClipboard: () => clipboard,
          starting(pid) {
            // (One already showing something, or already waited for, is not waited for again.)
            if (!display || pid < 2 || starts.has(pid) || [...windows.values(), ...icons.values()].some((w) => w.owner >= pid || (w instanceof Window && w.client >= pid))) return;
            let done = false;
            let unwatch: (() => void) | null = null;
            const end = () => {
              if (done) return;
              done = true;
              clearTimeout(limit);
              starts.delete(pid);
              unwatch?.();
              if (waiting() === 0) display.send({ type: "option", name: STARTING, value: "" });
            };
            const limit = setTimeout(end, STARTING_MOST_MS);
            starts.set(pid, end);
            if (waiting() === 1) display.send({ type: "option", name: STARTING, value: "on" });
            void procs.watchAsync(pid).then(async (w) => {
              if (!w.ok || done) { if (w.ok) void w.value.dropAsync().catch(() => {}); return end(); }
              unwatch = () => void w.value.dropAsync().catch(() => {});
              await w.value.waitReadableAsync(STARTING_MOST_MS).catch(() => {});
              end();
            }, end);
          },
          startingSoon(caller) {
            const held = { owner: who(caller), drop() { end(); } };
            const end = () => {
              if (!soon.delete(end)) return;
              clearTimeout(limit);
              if (waiting() === 0) display?.send({ type: "option", name: STARTING, value: "" });
            };
            const limit = setTimeout(end, 4 * STARTING_MOST_MS);
            soon.add(end);
            if (waiting() === 1) display?.send({ type: "option", name: STARTING, value: "on" });
            return ok(held);
          },
          watchClipboard(caller) {
            const watch = { owner: who(caller), drop() { clipboardWatches.delete(watch); } };
            clipboardWatches.add(watch);
            return ok(watch);
          },
          claimFiles(types, caller) {
            // (A confined program claims only files' own types, never "*" nor the desktop's words for itself, terminal-here and configure.)
            if (caller.confined && types.some((t) => !/^[a-z0-9]{1,16}$/i.test(t) || t.toLowerCase() === "configure")) return err("invalid");
            const claim = { owner: who(caller), types: types.map((t) => t.toLowerCase()), confined: caller.confined, drop() { claims.delete(claim); } };
            claims.add(claim);
            return ok(claim);
          },
          useTransfers(send, receive, caller) {
            const t = { owner: who(caller), send, receive, drop() { transferers.delete(t); } };
            transferers.add(t);
            return ok(t);
          },
          takeTransfer(number, caller) {
            const t = transfers.get(number), me = who(caller);
            const s = sessionEnds.get(number);
            if (s) {
              if (s.owner !== me) return err("invalid");
              sessionEnds.delete(number);
              clearTimeout(s.timer);
              s.taken(true);
              return ok(s.end);
            }
            if (!t) return err("invalid");
            if (me === t.from && t.write) {
              // The sender writes the file into its end: the receiver is offered the other at once, and the save box's closing offers nothing.
              const write = t.write;
              t.write = null;
              handing.delete(t.window);
              clearTimeout(t.timer);
              t.timer = setTimeout(() => dropTransfer(number), TRANSFER_MS);
              if (receives(t.to)) {
                // (A receiver of what is handed gets it whole, with who gave it: read here, to its end.)
                const read = t.read!;
                t.read = null;
                void readAll(read).then((data) => deliverDropped(t.from, { owner: t.to, path: t.path, target: t.target }, data)).catch(() => {}).finally(() => dropTransfer(number));
                return ok(write);
              }
              post(t.to, event("file-offered", 0, { text: t.path, index: number }));
              return ok(write);
            }
            if (me === t.to && t.read && !t.write) {
              const read = t.read;
              t.read = null;
              dropTransfer(number);
              return ok(read);
            }
            return err("invalid");
          },
          hand: (to, about, name, data, caller) => handOver(to, about, name, data, undefined, caller),
          handForReply: (to, about, name, data, reply, caller) => (reply.length > 64 ? err("invalid") : handOver(to, about, name, data, reply, caller)),
          takesReply: (number, caller) => answerable.get(number)?.to === who(caller),
          async handBack(number, data, caller) {
            const from = who(caller), a = answerable.get(number);
            if (!a || a.to !== from || data.length > HANDED_MOST || !actedOn(from)) return err("invalid");
            const mark = await markFor(caller);
            if (a.from >= 0 && !(await procs.listAsync().catch(() => [])).some((p) => p.pid === a.from)) { answerable.delete(number); return err("invalid"); }
            deliver(from, a.from, { task: mark.task, personality: mark.personality, confined: mark.confined, system: mark.system, dropped: false, about: "reply", name: a.reply, data });
            return ok(undefined);
          },
          async receiveHanded(types, caller) {
            if (caller.confined) return err("invalid");
            const { system } = await markFor(caller);
            const r = { owner: who(caller), types: [...types], system, drop() { receivers.delete(r); } };
            receivers.add(r);
            // (What was handed while its receiver was being started.)
            for (const type of types) {
              const w = unreceived.get(type);
              if (!w) continue;
              clearTimeout(w.timer);
              unreceived.delete(type);
              deliver(w.from, r.owner, w.what, 0, w.reply);
            }
            return ok(r);
          },
          takeHanded(number, caller) {
            const h = handed.get(number);
            if (!h || h.to !== who(caller)) return err("invalid");
            clearTimeout(h.timer);
            handed.delete(number);
            if (h.reply !== undefined) {
              answerable.set(number, { from: h.from, to: h.to, reply: h.reply });
              // (The oldest goes: nothing says when the last answer to one has been given.)
              if (answerable.size > 64) answerable.delete(answerable.keys().next().value!);
            }
            return ok(h.what);
          },
          offerFile(path, fileType) {
            const type = fileType.toLowerCase();
            // (A confined program's claim takes only a file within its reach: one it could open, whose name it may know.)
            const taker = [...claims].find((c) => (c.types.includes(type) || c.types.includes("*")) && (!c.confined || reachOf({ confined: c.confined } as Caller, splitAbsolute(path) ?? [])));
            if (!taker) return false;
            post(taker.owner, event("file-offered", 0, { text: path }));
            return true;
          },
          createIcons(title, caller) {
            if (!display) return err("no-display");
            const win = new Window(who(caller));
            win.kind = "icons";
            register(win, title, caller);
            display.send({ type: "window-open", id: win.number, title, kind: "icons" });
            return ok(win);
          },
          createCanvas(title, width, height, caller) {
            if (!display) return err("no-display");
            if (width < 16 || width > 4096 || height < 16 || height > 4096) return err("invalid");
            const win = new Window(who(caller));
            win.kind = "canvas";
            register(win, title, caller);
            display.send({ type: "window-open", id: win.number, title, kind: "canvas", width, height });
            return ok(win);
          },
          createCanvasWith(title, width, height, options, caller) {
            if (!display) return err("no-display");
            if (width < 1 || width > 4096 || height < 1 || height > 4096) return err("invalid");
            if (options.placed && (Math.abs(options.x) > 65535 || Math.abs(options.y) > 65535)) return err("invalid");
            // (Only one of the caller's own windows can be the one it belongs to.)
            const under = options.transientFor ? windows.get(options.transientFor) : undefined;
            if (options.transientFor && (!under || under.owner !== who(caller))) return err("invalid");
            const win = new Window(who(caller));
            win.kind = "canvas";
            win.managed = true;
            win.popup = options.popup;
            win.transientFor = options.popup ? 0 : options.transientFor;
            register(win, title, caller);
            display.send({
              type: "window-open", id: win.number, title, kind: "canvas", width, height, managed: true,
              ...(options.placed ? { x: options.x, y: options.y } : {}), ...(win.popup ? { popup: true } : {}), ...(win.transientFor ? { transient: win.transientFor } : {}),
            });
            return ok(win);
          },
          createPinboard(caller) {
            if (!display) return err("no-display");
            if ([...windows.values()].some((w) => w.kind === "pinboard")) return err("invalid");
            const win = new Window(who(caller));
            win.kind = "pinboard";
            register(win, "Pinboard", caller);
            display.send({ type: "pinboard", id: win.number });
            if (performance.now() - barMenuAt < 3000) post(win.owner, event("bar-menu", win.number));
            return ok(win);
          },
          requestQuit,
          answerQuit(agree, caller) { quitAnswer?.(who(caller), agree); },
          createForm(title, controls, caller) {
            if (!display) return err("no-display");
            const win = new Window(who(caller));
            win.kind = "form";
            register(win, title, caller);
            win.values = valuesOf(controls);
            win.secrets = secretsOf(controls);
            display.send({ type: "window-open", id: win.number, title, kind: "form", controls: plainControls(controls) });
            return ok(win);
          },
          createFormWith(title, controls, options, caller) {
            if (!display) return err("no-display");
            const win = new Window(who(caller));
            win.kind = "form";
            register(win, title, caller);
            win.values = valuesOf(controls.map((p) => p.control));
            win.secrets = secretsOf(controls.map((p) => p.control));
            win.groups = groupsOf(controls, win.values);
            // Where it opens (desktop 0.21.0): beside one of the caller's own windows, or at a place; then it hears where it is moved to.
            const beside = options.beside === undefined ? undefined : windows.get(options.beside);
            const near = beside && beside.open && beside.owner === win.owner && !UNPLACED.has(beside.kind) ? beside.number : undefined;
            const at = options.x !== undefined && options.y !== undefined && Math.abs(options.x) <= 65535 && Math.abs(options.y) <= 65535 ? { x: options.x, y: options.y } : undefined;
            win.managed = near !== undefined || at !== undefined;
            display.send({ type: "window-open", id: win.number, title, kind: "form", controls: placedControls(controls, options), layout: formLayout(options),
              ...(near !== undefined ? { beside: near } : at ?? {}) });
            return ok(win);
          },
          getOption: (name) => (
            // (Tabs as they are: on or off as set; unset, as the style has them.)
            name === "windows.tabs" ? (tabsOn(options.get("desktop.style") ?? "", options.get(name) ?? "") ? "on" : "off")
            // (Style presets as they read when unset; and the theme's values as the screen reported them.)
            : name === "desktop.workspaces" || name === "windows.iconise-to" || name === BAR_LAYOUT ? preset(name)
            : name === BAR_EDITING ? (barEditors.size > 0 ? "on" : "")
            : name.startsWith("theme.") ? themeValues.get(name.slice(6)) ?? ""
            : name === "system.activity" ? String(activity)
            : name === "system.browser" ? browser()
            : name === "system.display" ? (display ? "on" : "")
            // (The page's origin, where its own files are, such as What's new's changelog.html: "" with no screen.)
            : name === "system.origin" ? (display ? (globalThis as { location?: { origin?: string } }).location?.origin ?? "" : "")
            // (Connecting a folder of the computer: Chromium's showDirectoryPicker. Not Firefox's or Safari's.)
            : name === "system.host-folders" ? (/^(Chrome|Edge) /.test(browser()) ? "on" : "off")
            : name === "system.storage" ? storage()
            : name === HOME_OPTION || name === HOME_OFFERS_OPTION || name === FOLDERS_STATE_OPTION ? home.get(name) ?? ""
            // (A new version waits for the next start: the task manager offers Restart for it.)
            : name === "system.update" ? (updateReady ? "ready" : updateCheck)
            // (OpenGL ES on WebGL 2, or none: the page finds out the first time it is asked.)
            // (And whether it is on battery: "mains", "battery", or "unknown" where the browser does not say.)
            : name === "system.graphics" || name === "system.power" || name === DEVICE_OPTION ? fromPage(name)
            : name === "system.reduced-motion" ? reducedMotion()
            : name === "display.density" ? density
            : name === "system.account" ? account
            // (The system's version and build: a suspended session's processes resume exactly only on the same.)
            : name === "system.version" ? OSSYS_VERSION
            // (Every stored option, as the two files of $CHOICES keep them.)
            : name === CHOICES_OPTION ? JSON.stringify(choicesOf(options, options.has(PROFILE_OPTION)))
            : name === PROFILE_OPTIONS_OPTION ? JSON.stringify(Object.fromEntries(PROFILE_OPTIONS.map((n) => [n, options.get(n) ?? ""])))
            : name === UNSAVED_OPTION ? [...unsaved].join("\n")
            // (What the style in use sets an option to, for Configure's Default.)
            : name.startsWith("style.") ? STYLES[styleOf(options.get("desktop.style") ?? "")]![name.slice(6)] ?? STYLE_DEFAULTS[styleOf(options.get("desktop.style") ?? "")]![name.slice(6)] ?? ""
            // (An option exactly as stored, "" when it is not: for telling a preset that was never set from one set to the style's own value.)
            : name.startsWith("stored.") ? options.get(name.slice(7)) ?? ""
            : options.get(name) ?? ""),
          // Files for the screen that it cannot read itself: passed on as they are; the page sets the limits and does the cleaning.
          supply(what, path, data, more) { display?.send({ type: "supply", what, path, bytes: data.slice(), more }); },
          async setOption(name, value, caller) {
            // How /home and the further folders stand: read-only, kept up to date by CloudFS (a module), never stored.
            if (name === HOME_OPTION || name === HOME_OFFERS_OPTION || name === FOLDERS_STATE_OPTION) {
              if (caller.kind !== "module" || home.get(name) === value) return;
              home.set(name, value);
              optionSet(name);
              return;
            }
            // Not an option to keep: "check" asks the page to look for a new version now; "system.update" then reads
            // "checking" and, when the page answers, what it found, its watchers told each time. Anyone may ask: it is harmless.
            if (name === "system.update") {
              if (value !== "check" || updateCheck === "checking") return;
              updateCheck = display ? "checking" : "none";
              display?.send({ type: "option", name, value });
              // (The page answers within a minute; should it not, the check has failed rather than stuck.)
              if (display) setTimeout(() => { if (updateCheck === "checking") { updateCheck = "failed"; optionSet(name); } }, 90_000);
              optionSet(name);
              return;
            }
            // Suspended sessions: how the Filer's keeping of a snapshot goes ("uploading", "done", "failed <why>");
            // the name a resumed session had, and that the sessions have been offered (for a Filer started again), which it sets.
            if (name === "system.suspend-state") return suspendHeard?.(value);
            // (Whether sessions with exact parts are kept, which the Filer finds at a start: the page holds an update back meanwhile.)
            if (name === "system.exact-sessions") return display?.send({ type: "option", name, value });
            if (name === "system.session-name" || name === "system.sessions-offered") {
              options.set(name, value);
              optionSet(name);
              return;
            }
            // (And the layout of the session it resumes, for the page to place the windows as they come.)
            if (name === "system.resume-layout") return display?.send({ type: "option", name, value });
            // (And a checkpoint asked for, by the Filer when one is due: the session kept under this name, and carrying
            // on. Not kept as an option. Anyone may ask: nothing ends, and one is made at a time.)
            if (name === "system.checkpoint") { void keepSession(value, false).catch(() => {}); return; }
            // (And a session's files sealed or opened for the Filer, "<how> <n> <name>": answered once done as the
            // option's value, "<n> " and "", TRANSFER and a pipe's end, or why not (`sessionFiles`). Not kept as asked. Only the Filer's: a module, or the process
            // Services runs as the service declared from FILER_SERVICE; anyone else is not answered.)
            if (name === FILES_OPTION) {
              const [how, n, ...rest] = value.split(" ");
              if (!how || !["send", "seal", "same", "none", "open", "details"].includes(how) || !n) return;
              if (!(await isFiler(caller))) return;
              options.set(name, `${n} ${await sessionFiles(how, rest.join(" "), who(caller))}`);
              optionSet(name);
              return;
            }
            // (And what it started a program as, for a suspend: the Filer's alone to say, and told to nobody.)
            if (name === STARTED_OPTION) {
              const tab = value.indexOf("\t"), pid = Number(value.slice(0, tab));
              if (tab > 0 && pid > 0 && (await isFiler(caller))) startedAs.set(pid, value.slice(tab + 1));
              return;
            }
            // (And Leave chosen where the page asked about being left: its own word back, for it to go.)
            if (name === "system.leave") return display?.send({ type: "option", name, value });
            // (And the page's list of this session's notifications asked for, from the OSSys menu: never kept, ADR 0101.)
            if (name === "system.notifications") return display?.send({ type: "option", name, value });
            // (And the sessions kept, for the page's chooser, and how the resume chosen there goes.)
            if (name === "system.sessions-kept") return display?.send({ type: "option", name, value });
            // Not an option to keep either: the Filer has written the Choices files, with what this part of system.choices holds.
            // What it holds as it is now is saved; the page is told which names, and forgets them too.
            if (name === SAVED_OPTION) {
              const saved = savedOf(unsaved, value, (n) => options.get(n) ?? "", options.has(PROFILE_OPTION));
              if (saved.length === 0) return;
              for (const n of saved) unsaved.delete(n);
              display?.send({ type: "option", name, value: saved.join("\n") });
              return;
            }
            // (And another profile, chosen: the Filer's alone to say, once what was changed here is in the file of the one
            // left. Nothing changes while some of it is not, unless that profile is gone. It reads system.profile to know.)
            if (name === PROFILE_USE_OPTION) {
              const use = profileUseOf(value);
              if (!use || !(await isFiler(caller))) return;
              const waiting = [...unsaved].filter(isProfileOption);
              if (waiting.length > 0 && !use.dropped) return;
              for (const n of waiting) unsaved.delete(n);
              const counted = workspaces(), was = styleOf(options.get("desktop.style") ?? "");
              const changed = [...use.options].filter(([n, v]) => (options.get(n) ?? "") !== v);
              for (const [n, v] of use.options) if (v) options.set(n, v); else options.delete(n);
              if (use.profile) options.set(PROFILE_OPTION, use.profile); else options.delete(PROFILE_OPTION);
              if (display) display.options = [...options];
              screen({ type: "profile", profile: use.profile, values: changed });
              optionsTold(changed.map(([n]) => n), counted, was);
              for (const heard of display?.optionListeners ?? []) for (const [n, v] of changed) heard(n, v);
              optionSet(PROFILE_OPTION);
              return;
            }
            // Read-only names: what modules and the page say, and what reads differently, are never stored,
            // whoever asks (reads ignored them, but they were kept, and copied into the user's Choices).
            if (!isStoredOption(name)) return;
            const counted = workspaces();
            const motion = reducedMotion();
            const was = styleOf(options.get("desktop.style") ?? "");
            // (Set to what it was is no change: another browser's newer value in the file is not written over for it.)
            if (!options.has(name) || options.get(name) !== value) unsaved.add(name);
            options.set(name, value);
            // The host's copy is what modules without a desktop read (the Net module reads network.*).
            if (display) display.options = [...options];
            // A style sets its own theme and nothing else: its presets are only what is read while they are unset, so
            // one the user has set is kept across a change of theme. The look that follows from options is the page's.
            const presets = name === "desktop.style" ? Object.entries(STYLES[styleOf(value)]!) : [];
            if (name === "desktop.style") {
              for (const [preset, to] of presets) {
                if (options.get(preset) !== to) unsaved.add(preset);
                options.set(preset, to);
                display?.send({ type: "option", name: preset, value: to });
              }
              if (display) display.options = [...options];
            }
            display?.send({ type: "option", name, value });
            // (A program started as soon as this returns has the new zone: the page answers with its rule.)
            if (name === "time.zone" && display) await new Promise<void>((heard) => { zoneHeard = heard; setTimeout(heard, 1000); });
            if (name === "video.browser-decoder" || name === "video.pages-direct") await setVideoDecoder();
            optionsTold([...presets.map(([preset]) => preset), name], counted, was);
            if (reducedMotion() !== motion) optionSet("system.reduced-motion");
            for (const heard of display?.optionListeners ?? []) heard(name, value);
          },
          createTable(title, caller) {
            if (!display) return err("no-display");
            const win = new Window(who(caller));
            win.kind = "table";
            register(win, title, caller);
            display.send({ type: "window-open", id: win.number, title, kind: "table" });
            return ok(win);
          },
          power(restart, caller) {
            if (!display) return err("no-display");
            if (caller.kind === "process") return err("invalid");
            display.send({ type: "power", restart });
            return ok(undefined);
          },
          createDocument(title, caller) {
            if (!display) return err("no-display");
            const win = new Window(who(caller));
            win.kind = "document";
            register(win, title, caller);
            display.send({ type: "window-open", id: win.number, title, kind: "document" });
            return ok(win);
          },
          openUrl(url, caller) {
            if (!display) return err("no-display");
            const href = webAddress(url);
            if (!href) return err("invalid");
            // Straight away only just after the user acted on this program, and once for each
            // time they did; otherwise the page asks them (and it checks again for itself).
            const owner = who(caller);
            const fresh = Date.now() - (gestures.get(owner) ?? -Infinity) < GESTURE_MS;
            if (fresh) gestures.delete(owner);
            display.send({ type: "open-url", url: href, gesture: fresh });
            return ok(undefined);
          },
          chooseFromHost(what, caller) {
            if (!display) return err("no-display");
            // (Since 5 Dec 2026: a host folder is chosen to be mounted, "mount" or "mount-write",
            // answered by "folder:<number>:<name>", the number by which the page keeps its handle; "allow-folders" asks the
            // browser to allow again every host folder it wants allowed. Folders are no longer connected under /host.)
            if (!/^(files|folder|mount|mount-write|allow-folders)$/.test(what)) return err("invalid");
            // The browser's chooser at once only just after the user acted on this program, as for open-url.
            const owner = who(caller);
            const fresh = Date.now() - (gestures.get(owner) ?? -Infinity) < GESTURE_MS;
            if (fresh) gestures.delete(owner);
            display.send({ type: "host-choose", owner, what, gesture: fresh });
            return ok(undefined);
          },
          async offerDownload(name, token, writer, sinceMs, caller) {
            if (caller.kind === "process") return err("invalid");
            if (!display) return err("no-display");
            // At once if the user acted on the writer, or on a process it came from (the Filer, for the zip it
            // started), from two seconds before the file was opened; otherwise the page asks.
            const since = Number(sinceMs) - GESTURE_MS;
            const list = await procs.listAsync().catch(() => []);
            let fresh = false;
            for (let pid = writer, hops = 0; pid > 0 && hops < 32 && !fresh; hops++) {
              fresh = (gestures.get(pid) ?? -Infinity) >= since;
              pid = list.find((p) => p.pid === pid)?.ppid ?? 0;
            }
            display.send({ type: "download", token, name, gesture: fresh });
            return ok(undefined);
          },
          createText(title, caller) {
            if (!display) return err("no-display");
            const win = new Window(who(caller));
            win.kind = "text";
            register(win, title, caller);
            display.send({ type: "window-open", id: win.number, title, kind: "text" });
            return ok(win);
          },
          async chooseFile(o, caller) {
            if (!display) return err("no-display");
            // (A start that is not absolute, or that would make the request's lines more than they are, is refused.)
            if ((o.start && !o.start.startsWith("/")) || o.types.some((t) => !/^[A-Za-z0-9_+-]{1,16}$/.test(t))) return err("invalid");
            return askChooser(o, o.types.map((t) => t.toLowerCase()).join(","), [o.several ? "several" : "", o.directory ? "directory" : ""].filter(Boolean).join(" "), caller);
          },
          async askFile(o, caller) {
            if (!display) return err("no-display");
            const long = (t: string, most: number) => t.length > most;
            if ((o.start && !o.start.startsWith("/")) || o.name.includes("/") || long(o.name, 255) || o.filters.length > 512 || o.questions.length > 16 || o.buttons.length > 4
              || (o.filters.length > 0 && o.filter >= o.filters.length) || o.filters.some((f) => f.patterns.length > 512 || f.patterns.some((p) => !p || long(p, 128)))
              || o.questions.some((q) => q.options.length > 1024)) return err("invalid");
            // (Every word of the program's is one line, and no longer than a control has room for: they are shown in the system's window.)
            const word = (t: string) => oneLine(t).slice(0, 80);
            const ask: DesktopFileAsk = { ...o, title: oneLine(o.title).slice(0, 200), name: oneLine(o.name), filters: o.filters.map((f) => ({ ...f, name: word(f.name) })), buttons: o.buttons.map(word), more: word(o.more),
              questions: o.questions.map((q) => ({ label: word(q.label), options: q.options.map(word), value: word(q.value) })) };
            return askChooser(ask, "", "asked", caller, ask);
          },
          fileAsked(number, caller) {
            const c = choices.get(number);
            return c?.ask && c.chooser === who(caller) ? ok(c.ask) : err("invalid");
          },
          answerFileAsk(number, paths, answer, caller) {
            const c = choices.get(number);
            if (!c?.ask || c.chooser !== who(caller) || paths.some((p) => !p.startsWith("/") || p.includes("\n"))) return err("invalid");
            c.answered = answer;
            endChoice(c, paths);
            return ok(undefined);
          },
          answerFileChoice(number, paths, caller) {
            const c = choices.get(number);
            if (!c || c.chooser !== who(caller) || paths.some((p) => !p.startsWith("/") || p.includes("\n"))) return err("invalid");
            endChoice(c, paths);
            return ok(undefined);
          },
          createSave(title, name, sprite, caller) {
            if (!display) return err("no-display");
            if (!name || name.endsWith("/")) return err("invalid");
            const win = new Window(who(caller));
            win.kind = "save";
            register(win, title, caller);
            display.send({ type: "window-open", id: win.number, title, kind: "save", name, sprite });
            return ok(win);
          },
          showMenu(title, entries, caller) {
            if (!display) return err("no-display");
            if (entries.length === 0) return err("invalid");
            menuOwner = who(caller);
            appeared(menuOwner);
            screen({ type: "menu-from", who: menuOwner });
            display.send({ type: "menu-show", title, entries: menuEntries(entries) });
            return ok(undefined);
          },
          /** A menu where its program puts it (desktop 0.29.0; RISC OS's Wimp_CreateMenu). */
          showMenuAt(x, y, title, entries, caller) {
            if (!display) return err("no-display");
            if (entries.length === 0 || Math.abs(x) > 65535 || Math.abs(y) > 65535) return err("invalid");
            menuOwner = who(caller);
            appeared(menuOwner);
            screen({ type: "menu-from", who: menuOwner });
            screen({ type: "menu-show-at", x, y, title, entries: menuEntries(entries) });
            return ok(undefined);
          },
          poll(timeoutMs, caller: Caller) {
            if (unmarked.size > 0 && unmarked.delete(who(caller))) {
              void Promise.resolve(markFor(caller)).then((mark) => { for (const w of windows.values()) if (w.owner === who(caller)) { w.mark = mark; tellOwner(w); } });
            }
            const q = queue(who(caller));
            if (q.events.length > 0) return ok(plain(take(q)));
            if (timeoutMs === 0) return ok(NOTHING);
            // Only the caller waits. Events for it pile up in its queue meanwhile.
            return new Promise<Result<DesktopEvent, DesktopError>>((resolve) => {
              let timer: ReturnType<typeof setTimeout> | undefined;
              const done = (r: Result<DesktopEvent, DesktopError>) => {
                forget();
                if (timer !== undefined) clearTimeout(timer);
                if (q.wake === woken) q.wake = null;
                resolve(r);
              };
              const woken = () => done(ok(q.events.length > 0 ? plain(take(q)) : NOTHING));
              const forget = caller.onInterrupt(() => done(err("interrupted")));
              if (timeoutMs > 0) timer = setTimeout(() => done(ok(NOTHING)), timeoutMs);
              q.wake?.();
              q.wake = woken;
            });
          },
          pollInput(timeoutMs, max, caller: Caller) {
            const q = queue(who(caller));
            const some = (): DesktopInputEvent[] => {
              const got: DesktopInputEvent[] = [];
              while (q.events.length > 0 && got.length < Math.max(1, max)) {
                const e = take(q);
                got.push({ event: plain(e), ...(e.details ?? NO_DETAILS) });
              }
              return got;
            };
            if (q.events.length > 0 || timeoutMs === 0) return ok(some());
            // As poll: only the caller waits.
            return new Promise<Result<DesktopInputEvent[], DesktopError>>((resolve) => {
              let timer: ReturnType<typeof setTimeout> | undefined;
              const done = (r: Result<DesktopInputEvent[], DesktopError>) => {
                forget();
                if (timer !== undefined) clearTimeout(timer);
                if (q.wake === woken) q.wake = null;
                resolve(r);
              };
              const woken = () => done(ok(some()));
              const forget = caller.onInterrupt(() => done(err("interrupted")));
              if (timeoutMs > 0) timer = setTimeout(() => done(ok([])), timeoutMs);
              q.wake?.();
              q.wake = woken;
            });
          },
          show,
          nameTask(name, sprite, caller) {
            // (A confined personality's program names only a sprite of its own prefix, as *iconsprites takes only those.)
            if (name.length > 64 || [...name].some((c) => c < " ") || sprite.length > 64 || (sprite && !/^[a-z0-9_!.-]+$/.test(sprite))) return err("invalid");
            if (sprite && caller.confined && !sprite.startsWith(`${caller.confined.name}_`)) return err("invalid");
            const owner = who(caller), was = namedTasks.get(owner);
            const now = { name: name || was?.name || "", sprite: sprite || was?.sprite || "" };
            namedTasks.set(owner, now);
            if (now.name !== was?.name || now.sprite !== was?.sprite) for (const w of windows.values()) if (w.owner === owner) announce(w, "task");
            return ok(undefined);
          },
          // Recovery copies of untitled documents (Edit), sealed with the account's key as a session's parts are, bound
          // to the role "recovery" (no session's label lacks a "/"), never for a confined program; seal.ts is loaded only now.
          async sealCopy(data, caller) {
            const key = caller.confined ? "" : await snapshotKey(ctx.host);
            if (typeof key === "string") return err("invalid");
            const { seal, freshId } = await import("./seal.ts");
            return ok(await seal(data, key, RECOVERY_LABEL, freshId()));
          },
          async openCopy(data, caller) {
            if (caller.confined) return err("invalid");
            const { unseal } = await import("./seal.ts");
            // (The page keeps the key for the session: one that fails to open the copy is asked for afresh, once.)
            for (const fresh of [false, true]) {
              const key = await snapshotKey(ctx.host, fresh);
              if (typeof key === "string") return err("invalid");
              try { return ok((await unseal(data, key, RECOVERY_LABEL)).bytes); } catch { /* asked afresh, once */ }
            }
            return err("invalid");
          },
        },
        [SESSION_ID]: {
          async suspendReport() {
            if (!display) return err("no-display");
            // (The Checkpoint module only if there are Terminal windows' shells to say of.)
            const first = await suspendPlan();
            if (first.shells.size === 0 && !first.report.some((t) => t.why === "started again (it was not looked at)")) return ok(first.report);
            const api = await checkpoint();
            return ok((await suspendPlan(typeof api === "string" ? undefined : api)).report);
          },
          suspend: (name, caller) => keepSession(name, true, caller),
          async resumeTerminals(name, caller) {
            if (!display) return err("no-display");
            if (!SESSION_NAME.test(name)) return err("invalid");
            // What became of each tree, for the Filer, which starts again those that did not come back.
            const said = (text: string) => { options.set("system.resumed-terminals", text); optionSet("system.resumed-terminals"); };
            const key = await snapshotKey(ctx.host);
            if (typeof key === "string") { said(`0 ${key}`); return ok([]); }
            const api = await checkpoint();
            if (typeof api === "string") { said(`0 ${api}`); return ok([]); }
            const made: { win: Window; shell: number }[] = [];
            let thawed;
            try {
              thawed = await api.thaw(keptOf(api, name, key), {
                ...(caller.kind === "process" ? { parent: caller.id } : {}), tag: "", progress: thawing("terminal"),
                terminal: async (_rdev, described) => {
                  const d = described as { number: number; was: number; title: string; cols: number; rows: number; shell: number; screen: string } | null;
                  if (!d) return null;
                  const r = terminalWindow(d.title || "Terminal", d.cols, d.rows, false, caller, { number: d.number, was: d.was, screen: d.screen });
                  if (!r.ok) return null;
                  made.push({ win: r.value, shell: d.shell });
                  return deviceNumber(4, r.value.ttyNumber);
                },
              });
            } catch (e) {
              for (const m of made) m.win.shut(true);
              said(`0 ${e instanceof Error ? e.message : String(e)}`);
              return ok([]);
            }
            for (const line of thawed.report) ctx.log(`resume: ${line}`);
            // A window whose shell's tree did not come back goes again.
            const back = new Set(thawed.trees.filter((t) => !t.why).map((t) => t.root));
            const out = made.flatMap((m) => (back.has(m.shell) ? [{ window: m.win as unknown as DesktopWindow, shell: m.shell }] : (m.win.shut(true), [])));
            said(treesSaid(thawed.trees) || "0 nothing was frozen");
            return ok(out);
          },
          async reseal(name, newName) {
            // A rename's first step: the frozen processes and the files sealed again for the new name, each beside its
            // old seal ("<part>.renamed"), which stays until the Filer has moved the directory. Nothing else changes here.
            if (!SESSION_NAME.test(name) || !SESSION_NAME.test(newName)) return err("invalid");
            const root = await fs.rootAsync();
            if (!root.ok) return err("invalid");
            const parts: SealedPart[] = [];
            try {
              for (const part of SEALED_PARTS) if ((await root.value.statAtAsync(`${SNAPSHOTS}/${name}/${part}`.slice(1))).ok) parts.push(part);
            } finally { void root.value.dropAsync().catch(() => {}); }
            if (parts.length === 0) return err("invalid");
            const key = await snapshotKey(ctx.host);
            if (typeof key === "string") return ok(key);
            const api = await checkpoint();
            if (typeof api === "string") return ok(api);
            for (const part of parts) {
              try {
                // (Under the id it had: what names it, names it still.)
                const { bytes, id } = await keptOf(api, name, key, part).opened!();
                await api.sealed(`${SNAPSHOTS}/${name}/${part}.renamed`, key, `${newName}/${part}`, id ? { id } : {}).write(bytes);
              } catch (e) {
                const why = e instanceof Error ? e.message : String(e);
                // (Files an earlier OSSys kept unsealed, and a table 1.3 or earlier sealed, move as they are: a resume
                // refuses the one and never thaws the other, it being another version's, wherever they are.)
                if ((part === "files" && why === NOT_SEALED) || (part === "processes" && why === SEALED_1_REFUSED)) continue;
                for (const p of parts) await unlink(`${SNAPSHOTS}/${name}/${p}.renamed`);
                return ok(why);
              }
            }
            return ok("");
          },
          async resumePrograms(name, caller) {
            if (!display) return err("no-display");
            if (!SESSION_NAME.test(name)) return err("invalid");
            const said = (text: string) => { options.set("system.resumed-programs", text); };
            said("");
            const key = await snapshotKey(ctx.host);
            const api = await checkpoint();
            if (typeof key === "string" || typeof api === "string") { const why = typeof key === "string" ? key : api as string; said(`0 ${oneLine(why)}`); ctx.log(`resume: the desktop programs will be started again: ${why}`); return ok([]); }
            const made: Window[] = [];
            // The services the programs were connected to (the X server) stopped first, given back to Services after.
            const giveBack = await resumeServices(name);
            try {
              // Their windows, icons and events first, made by the Wimp's part as each process's objects are; then the processes.
              const thawed = await api.thaw(keptOf(api, name, key), {
                ...(caller.kind === "process" ? { parent: caller.id } : {}), tag: "program", progress: thawing("program"),
                // (The console a program the Filer started had: the caller's again, shown only if it was.)
                terminal: async (_rdev, described) => {
                  const d = described as { number: number; was: number; title: string; cols: number; rows: number; screen: string; lazy?: boolean } | null;
                  const r = d ? terminalWindow(d.title || "Terminal", d.cols, d.rows, d.lazy === true, caller, { number: d.number, was: d.was, screen: d.screen }) : null;
                  if (!r?.ok) return null;
                  made.push(r.value);
                  return deviceNumber(4, r.value.ttyNumber);
                },
              });
              for (const line of thawed.report) ctx.log(`resume: ${line}`);
              const back = thawed.trees.filter((t) => !t.why).map((t) => t.root);
              await giveBack(new Set(back));
              said(treesSaid(thawed.trees));
              return ok(back);
            } catch (e) {
              said(`0 ${oneLine(e instanceof Error ? e.message : String(e))}`);
              await giveBack(new Set());
              for (const w of made) w.shut(true);
              ctx.log(`resume: the desktop programs will be started again: ${e instanceof Error ? e.message : String(e)}`);
              return ok([]);
            }
          },
          async power(restart) {
            if (!display) return err("no-display");
            // Programs with work to lose are asked first; one that objects tells the user why.
            if (!(await requestQuit())) return ok(false);
            for (const t of await procs.listAsync()) await procs.killAsync(t.pid, 9).catch(() => {});
            display.send({ type: "power", restart });
            return ok(true);
          },
          async logOut() {
            if (!display) return err("no-display");
            // (Only behind the site's sign-in gate, which tells the page whose account this is.)
            if (!account) return err("invalid");
            if (!(await requestQuit())) return ok(false);
            for (const t of await procs.listAsync()) await procs.killAsync(t.pid, 9).catch(() => {});
            display.send({ type: "power", restart: false, logOut: true });
            return ok(true);
          },
        },
        [CONSENT_ID]: {
          ask: (kind, details, also, caller) => askPage(kind, details, also, undefined, caller),
          askLasting: (kind, details, covers, caller) => askPage(kind, details, false, covers, caller),
          async hearKeys(terminal, caller): Promise<Result<DesktopTypingImpl, string>> {
            const win = [...windows.values()].find((w) => w.open && w.tty && deviceNumber(4, w.ttyNumber) === terminal);
            if (!win?.ours) return err("Angus talks in a window of OSSys's Terminal, as only there is it known what you type.");
            const group = caller.kind === "process" ? (await procs.listAsync().catch(() => [])).find((p) => p.pid === caller.id)?.group ?? 0 : 0;
            if (!group || win.tty!.state().foreground !== group) return err("Angus was not started in the front of this terminal.");
            if (win.hears) return err("Angus is in use in this window already.");
            const pieces: DesktopKeys[] = [];
            let waiting: (() => void) | null = null, again = false;
            const mine: Hearing = win.hears = { group, give(piece) { if (piece) pieces.push(piece); again = !waiting; waiting?.(); },
              // (Typed ahead, for the shell, as the hearer was ending.)
              back() { for (const p of pieces.splice(0)) win.port?.onInput?.(p.data); } };
            const drop = () => { if (win.hears === mine) win.hears = null; mine.back(); waiting?.(); };
            return ok({
              window: () => win.number,
              next: (timeoutMs, by) => new Promise<DesktopKeys | undefined>((done) => {
                if (pieces.length || timeoutMs === 0 || again) { again = false; return done(pieces.shift()); }
                const end = () => { waiting = null; clearTimeout(timer); forget(); done(pieces.shift()); };
                const timer = timeoutMs > 0 ? setTimeout(end, timeoutMs) : undefined, forget = by.onInterrupt(() => end());
                waiting?.();
                waiting = end;
              }),
              drop,
            });
          },
          async showPicture(details, covers, pictures, caller) {
            if (!pictures.length || pictures.length > 4 || pictures.some((p) => p.length > PICTURE_MOST || p[0] !== 0xff || p[1] !== 0xd8 || p[2] !== 0xff)) return err("Those are not pictures that can be shown.");
            return askPage("show-picture", details, false, covers || undefined, caller, pictures.map((p) => p.slice()));
          },
          async askSeveral(items, caller): Promise<Result<DesktopChoosingImpl, string>> {
            if (!display) return err("There is no screen to ask on.");
            if (asked) return err("Another question is waiting for an answer.");
            if (items.length < 2 || items.length > 12) return err("That is not a list that can be asked about.");
            const id = ++askedId, no = items.map(() => false);
            let settle!: (chosen: boolean[]) => void;
            const answered = new Promise<boolean[]>((done) => { settle = done; });
            const mine = { id, end(yes: boolean, _also: boolean, chosen?: boolean[]) { if (asked === mine) asked = null; settle(yes && chosen?.length === items.length ? chosen : no); } };
            asked = mine;
            const withdraw = () => { if (asked !== mine) return; screen({ type: "consent-withdraw", id }); mine.end(false, false); };
            const task = await askerCalled(caller);
            if (asked === mine) screen({ type: "consent-ask", id, task, kind: "", details: [], also: false, items: items.map((i) => ({ kind: i.kind, details: i.details.map((d): [string, string] => [d.name, d.value]) })), keyboard: [...windows.values()].some((w) => w.focused && w.open && w.owner === who(caller)) });
            return ok({ answer: () => answered, withdraw, drop: withdraw });
          },
          point: (to, most, caller) => askPoint(to, most, undefined, caller),
          pointWithPicture: (to, most, sight, caller) => askPoint(to, most, sight, caller),
        },
        [WINDOWS_ID]: {
          async list() {
            const listed = [...windows.values()].filter((w) => w.listed);
            // (Task names of processes are looked up once, when first wanted.)
            if (listed.some((w) => !taskNames.has(w.owner))) {
              for (const p of await procs.listAsync()) taskNames.set(p.pid, p.name);
            }
            return listed.map((w) => {
              const task = taskCalled(w.owner);
              return { id: w.number, title: w.title, task, kind: w.kind, sprite: sprite(w, task), workspace: w.workspace, iconised: w.iconised, focused: w.focused, group: w.group, front: w.front, ...w.place };
            });
          },
          watch(caller) {
            const watch = { owner: who(caller), drop() { listWatches.delete(watch); } };
            listWatches.add(watch);
            return ok(watch);
          },
          presentIconised(caller) {
            // (Dropped, by the owner or because it ended: windows iconise to the pinboard again, and those iconised get icons there.)
            const presenter = { owner: who(caller), drop() { presenters.delete(presenter); placeIconised(); } };
            presenters.add(presenter);
            placeIconised();
            return ok(presenter);
          },
          raise: (id) => act(id, "raise"),
          iconise: (id) => act(id, "iconise"),
          restore: (id) => windows.get(id)?.iconised === true && act(id, "restore"),
          close: (id) => act(id, "close"),
          moveToWorkspace(id, to) {
            const win = windows.get(id);
            if (!display || !win?.listed || to < -1 || to >= workspaces()) return false;
            display.send({ type: "window-workspace", id, workspace: to });
            return true;
          },
          place(id, x, y, width, height) {
            if (!display || !windows.get(id)?.listed) return false;
            screen({ type: "window-place", id, x, y, width, height });
            return true;
          },
          room: () => {
            if (!display) return err("no-display");
            const ask = ++roomAsked;
            return new Promise((done) => {
              const end = (r: Result<DesktopRoom, "no-display">) => { roomHeard.delete(ask); clearTimeout(late); done(r); };
              const late = setTimeout(() => end(err("no-display")), 2000);
              roomHeard.set(ask, ({ width, height, phone, seen }) => end(ok({ width, height, phone, seen })));
              screen({ type: "window-room", ask });
            });
          },
          workspace: () => workspace,
          workspaceCount: () => workspaces(),
          switchWorkspace(to) {
            if (!display || to >= workspaces()) return false;
            display.send({ type: "workspace-show", workspace: to });
            return true;
          },
        },
      },
      async command(name, tail, out, confined) {
        if (name === "iconsprites") {
          const words = tail.split(/\s+/).filter(Boolean);
          const dir = words[0];
          // (A prefix, "riscos_": only sprites so named, as the Filer asks for what a confined personality's boot converted; a confined caller, its own alone.)
          if (!dir || words.length > 2 || (words[1] !== undefined && !/^[a-z0-9]+_$/.test(words[1]))) { await out.write("Syntax: *iconsprites <directory> [<prefix>_]\n"); return 1; }
          const loaded = await iconSprites(dir, false, confined ? `${confined}_` : words[1] ?? "");
          if (loaded < 0) { await out.write(`'${dir}' not found\n`); return 1; }
          return 0;
        }
        if (show(true).ok) return 0;
        await out.write("There is no screen for a desktop here\n");
        return 1;
      },
      // What a frozen program holds here, in a module of its own, loaded only for a suspend or a resume.
      checkpoint: async () => (part ??= (await import("./wimp-checkpoint.ts")).wimpPart({
        display: display ?? null, windows, icons, queues, queue, pages, secretTyped,
        grabbing: () => grabbing,
        grab: (w) => { const win = windows.get(w.number); if (display && win?.open && win.raw && !(grabbing && grabbing.open)) { grabbing = win; display.send({ type: "pointer-grab", id: win.number, on: true }); } },
        isWindow: (rep): rep is Window => rep instanceof Window,
        isIcon: (rep): rep is Icon => rep instanceof Icon,
        makeWindow: (owner, n) => { sessionId = Math.max(sessionId, n + 1); unmarked.add(owner); return new Window(owner, n); },
        makeIcon: (owner, n) => { sessionId = Math.max(sessionId, n + 1); return new Icon(owner, n); },
        reserve: (n) => { sessionId = Math.max(sessionId, n + 1); },
        isChoice: (rep): rep is Choice => choiceHandles.has(rep), choices,
        makeChoice: (d) => { choiceNumber = Math.max(choiceNumber, d.number + 1); return makeChoice({ ...d, chooser: 0 } as Choice); },
        // (The Filer's window for it went with the desktop: it is asked anew, as the request was; with no Filer, it is cancelled.)
        askAgain: (c) => {
          const chooser = pinboardOwner();
          if (chooser === undefined) return endChoice(c as Choice, []);
          (c as Choice).chooser = chooser;
          post(chooser, event("file-choice-asked", c.number, { index: 0, text: c.text }));
        },
        watches: { options: optionWatches, list: listWatches, clipboard: clipboardWatches, claims, helpers, receivers, transfers: transferers },
        makeWatch: (set, owner, d) => {
          const into = ({ options: optionWatches, list: listWatches, clipboard: clipboardWatches, claims, helpers, receivers, transfers: transferers } as Record<string, Set<{ owner: number; drop(): void }>>)[set]!;
          const w = { owner, ...(d.names ? { names: d.names } : {}), ...(d.types ? { types: d.types } : {}), ...(set === "receivers" ? { system: d.system === true } : {}), ...(set === "transfers" ? { send: d.send === true, receive: d.receive === true } : {}), drop() { into.delete(w); if (into === helpers && helpers.size === 0) display?.send({ type: "help-watch", on: false }); } };
          if (into === helpers && helpers.size === 0) display?.send({ type: "help-watch", on: true });
          into.add(w);
          return w;
        },
      })),
      final() {
        for (const w of [...windows.values()]) w.shut(true);
        for (const i of [...icons.values()]) i.remove();
        for (const q of queues.values()) q.wake?.();
        if (display) {
          display.onEvent = null;
          display.send({ type: "show", desktop: false });
        }
      },
    };
  },
} satisfies ModuleDefinition;
