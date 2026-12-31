// The Wimp's part of a snapshot, loaded only when a session is suspended or resumed: what a frozen
// desktop program holds here, saved and made again under the same numbers before the program carries on. Its windows
// (their definitions, contents and state, with the page's half: what the page was last told of each and what its
// elements held, scroll positions, text and selections), its icons, its watches and claims, and its queue of events.
// Its pixel surfaces' windows too: the personality makes the surfaces again under their tokens as the
// thawed program starts, and each window is attached to its own again, and the pointer grabbed again if it was.
// Its use of saves handed over through a pipe (use-transfers) is kept; a transfer under way is not.
// A request to the file chooser that is open is asked of the Filer again, its chooser as it first was.
// A terminal window of its own, an icon handed to it, a drag in progress are not kept: such a program is started again.
import type { CheckpointPart, DisplayPort } from "@ossys/kernel";

interface Watch { owner: number; names?: string[]; types?: string[]; send?: boolean; receive?: boolean; system?: boolean; drop(): void }
interface Win { number: number; owner: number; open: boolean; tty: unknown; surface: boolean; surfaceToken: number; raw: boolean; kind: string }
interface Ico { number: number; owner: number; giver: number | null }
interface Choice { number: number; owner: number; text: string; confined?: unknown; ask?: unknown; answered?: unknown }
type Queue = { events: unknown[]; wake: (() => void) | null };

/** What the Wimp lends its part: its tables, and how its objects are made. */
export interface WimpInside {
  display: DisplayPort | null;
  windows: Map<number, Win>;
  icons: Map<number, Ico>;
  queues: Map<number, Queue>;
  queue(owner: number): Queue;
  isWindow(rep: object): rep is Win;
  isIcon(rep: object): rep is Ico;
  makeWindow(owner: number, number: number): Win;
  makeIcon(owner: number, number: number): Ico;
  /** A window's or icon's number a thaw will make: the next ones given are past it. */
  reserve(number: number): void;
  /** The sets of watches a process may hold, by name; and one made again in a set (its `drop` as the Wimp's own). */
  watches: Record<string, Set<Watch>>;
  makeWatch(set: string, owner: number, data: { names?: string[]; types?: string[]; send?: boolean; receive?: boolean; system?: boolean }): Watch;
  /** Requests to the file chooser: whether a handle is one, those open, one made again (not yet among those open), and one asked of the Filer again. */
  isChoice(rep: object): rep is Choice;
  choices: Map<number, Choice>;
  makeChoice(d: Choice): Choice;
  askAgain(c: Choice): void;
  /** What the page said of each window and icon kept (set by the suspend, from the page's answer). */
  pages: Map<number, unknown>;
  /** Processes that were given text typed into a secret field (a password, a bucket's key): not kept exactly. */
  secretTyped: Set<number>;
  /** The window holding the pointer grab; and the grab given to a window again. */
  grabbing(): Win | null;
  grab(win: Win): void;
}

/** A window's fields that are not kept: what the system makes for it, and what goes with the moment. */
const SKIP = new Set(["number", "owner", "open", "port", "tty", "closing", "focused"]);

const plain = (v: unknown): unknown => (v instanceof Map ? { $map: [...v] } : v);
const back = (v: unknown): unknown => (v && typeof v === "object" && "$map" in v ? new Map((v as { $map: [unknown, unknown][] }).$map) : v);

export function wimpPart(w: WimpInside): CheckpointPart {
  // What describe returned, by number: the page's half is added to it before the snapshot is written.
  const described = new Map<number, Record<string, unknown>>();
  // Windows made again that showed a pixel surface: attached to it once their programs are thawed (restore).
  const attach: { win: Win; grabbed: boolean }[] = [];
  // Requests to the file chooser that were open, made again: asked again then too. `asking`: a suspend described one.
  const again: Choice[] = [];
  let asking = false;
  return {
    describe(rep) {
      if (w.isWindow(rep)) {
        if (!rep.open || rep.tty) return undefined;
        const fields = Object.fromEntries(Object.entries(rep).filter(([k, v]) => !SKIP.has(k) && typeof v !== "function").map(([k, v]) => [k, plain(v)]));
        // (Never the text of a secret field.)
        const secrets = (rep as unknown as { secrets?: string[] }).secrets ?? [];
        if (secrets.length && fields.values) fields.values = { $map: (fields.values as { $map: [string, string][] }).$map.map(([k, v]) => [k, secrets.includes(k) ? "" : v]) };
        const d: Record<string, unknown> = { what: "window", n: rep.number, owner: rep.owner, fields, ...(w.grabbing() === rep ? { grabbed: true } : {}) };
        described.set(rep.number, d);
        return d;
      }
      if (w.isIcon(rep)) {
        if (rep.giver !== null || !w.icons.has(rep.number)) return undefined;
        const d: Record<string, unknown> = { what: "icon", n: rep.number, owner: rep.owner, fields: Object.fromEntries(Object.entries(rep).filter(([k, v]) => !SKIP.has(k) && typeof v !== "function")) };
        described.set(rep.number, d);
        return d;
      }
      if (w.isChoice(rep)) {
        const open = w.choices.get(rep.number) === rep;
        asking ||= open;
        return { what: "choice", owner: rep.owner, number: rep.number, text: rep.text, open, ...(rep.ask ? { ask: rep.ask } : {}), ...(rep.answered ? { answered: rep.answered } : {}) };
      }
      for (const [name, set] of Object.entries(w.watches)) {
        if (!set.has(rep as Watch)) continue;
        const x = rep as Watch;
        return { what: "watch", set: name, owner: x.owner, ...(x.names ? { names: x.names } : {}), ...(x.types ? { types: x.types } : {}), ...(x.system !== undefined ? { system: x.system } : {}), ...(x.send !== undefined ? { send: x.send, receive: x.receive } : {}) };
      }
      return undefined;
    },
    keeps(rep) {
      // (A program given a secret typed in one of its windows may hold it in its memory, which a snapshot would keep in /home:
      // it is started again at the resume instead.)
      if ((w.isWindow(rep) || w.isIcon(rep)) && w.secretTyped.has(rep.owner)) return "it was given a secret typed in one of its windows (a key or a password), which a snapshot does not keep";
      if (w.isWindow(rep)) return !rep.open ? "it holds a window it has closed" : rep.tty ? "it has a terminal window of its own" : "";
      if (w.isIcon(rep)) return rep.giver !== null ? "it holds an icon another program handed it" : !w.icons.has(rep.number) ? "it holds an icon it has removed" : "";
      // (What a confined program chooses is lent to its tree, which a thaw does not make again.)
      if (w.isChoice(rep) && rep.confined) return "it asked for a file with the system's file chooser, confined";
      return "";
    },
    reserve(data) {
      for (const d of data as { n?: unknown }[]) if (typeof d.n === "number") w.reserve(d.n);
    },
    remake(data) {
      const d = data as { what: string; n: number; owner: number; fields: Record<string, unknown>; page?: unknown; set?: string; names?: string[]; types?: string[]; send?: boolean; receive?: boolean; system?: boolean; grabbed?: true };
      if (d.what === "watch") return w.makeWatch(d.set!, d.owner, d);
      if (d.what === "choice") {
        const { number, owner, text, open, ask, answered } = data as Choice & { open: boolean };
        if (open && w.choices.has(number)) throw new Error(`file choice ${number} is in use`);
        const c = w.makeChoice({ number, owner, text, ...(ask ? { ask } : {}), ...(answered ? { answered } : {}) });
        if (open) { w.choices.set(number, c); again.push(c); }
        return c;
      }
      if (d.what === "icon") {
        if (w.icons.has(d.n)) throw new Error(`icon ${d.n} is in use`);
        const icon = Object.assign(w.makeIcon(d.owner, d.n), d.fields);
        w.icons.set(d.n, icon);
        w.display?.send({ type: "icon-thawed", id: d.n, page: d.page ?? null });
        return icon;
      }
      if (w.windows.has(d.n)) throw new Error(`window ${d.n} is in use`);
      const win = w.makeWindow(d.owner, d.n);
      for (const [k, v] of Object.entries(d.fields)) (win as unknown as Record<string, unknown>)[k] = back(v);
      w.windows.set(d.n, win);
      // The page makes it again from what it was told of it, with what its elements held, and puts it where it was.
      w.display?.send({ type: "window-thawed", id: d.n, page: d.page ?? null });
      if (win.surface && win.surfaceToken) attach.push({ win, grabbed: d.grabbed === true });
      return win;
    },
    save(pids) {
      // (The page's half of each window and icon described, now that the page has given it.)
      for (const [n, d] of described) if (w.pages.has(n)) d.page = w.pages.get(n);
      // (Kept whenever windows were, so that restore is called for their surfaces.)
      const some = asking || [...described.values()].some((d) => d.what === "window");
      asking = false;
      described.clear();
      const queues: [number, unknown[]][] = [];
      for (const pid of pids) {
        const q = w.queues.get(pid);
        if (q?.events.length) queues.push([pid, q.events]);
      }
      return queues.length || some ? { queues } : null;
    },
    restore(data, _hooks, pids) {
      // (The host waits for the thawed worker to post each surface, made again under its token as the program starts.)
      for (const { win, grabbed } of attach.splice(0)) {
        if (!pids.has(win.owner) || !win.open) continue;
        w.display?.send({ type: "surface-attach", id: win.number, owner: win.owner, token: win.surfaceToken, later: true });
        if (grabbed) w.grab(win);
      }
      for (const c of again.splice(0)) if (pids.has(c.owner) && w.choices.get(c.number) === c) w.askAgain(c);
      for (const [pid, events] of (data as { queues: [number, unknown[]][] } | null)?.queues ?? []) {
        if (!pids.has(pid)) continue;
        const q = w.queue(pid);
        q.events.unshift(...events);
        q.wake?.();
      }
    },
  };
}
