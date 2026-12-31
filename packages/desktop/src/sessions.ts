// Suspended sessions: the page's part. A session is kept by the Filer in /home/!Boot/snapshots/<name>/
// (session.json and the memory volumes' files), wherever /home is kept; the page adds to what the Wimp says is to come
// back what only it knows (the windows' layout: each window's place, size, stacking, workspace and whether iconised; a
// terminal's text and directory), shows that the Filer waits for the upload (or why it failed), and the screen once the
// session has ended; and, at a start, the chooser: a card over the desktop, before it
// is first shown where sessions may be kept, offering those the Filer lists; the Filer deletes and resumes them. This
// file is loaded only when a session is suspended, or at a start where sessions may be kept or the Filer finds some.
import { isCloudKind, STORAGE_KINDS } from "@ossys/abi";
import { forgetSessionKey, keyIsAnothers, sessionKey } from "./account.ts";
import type { Exact, LaidOut } from "./desktop.ts";
import { adoptSheet } from "./sheets.ts";

declare const __OSSYS_BUILD__: string | undefined;
/** The build this page is (the number of commits it was built from), and the image it was built with (none in development). */
const BUILD = typeof __OSSYS_BUILD__ === "string" ? __OSSYS_BUILD__ : "";
const IMAGE = (import.meta.env as Record<string, string | undefined>).OSSYS_IMAGE ?? "";
const FORMAT = 2;
/**
 * The development server's key for suspended sessions, which has no gate to ask: fixed, and never in a
 * production build (the test below is a constant there, and the bundler leaves the branch out).
 */
const DEV_KEY = "b3NzeXMtZGV2ZWxvcG1lbnQta2V5LW5vdC1zZWNyZXQ";

/**
 * The account's key for suspended sessions and sealed copies: asked of the sign-in gate once a session and then kept in
 * this page's memory (sessionKey in account.ts: never in any store, dropped at Log out, Restart and an account change),
 * and given to the kernel worker. `fresh` (a kept key failed to open a copy) asks the gate again. Or why there is none
 * (no gate, offline, signed out, or a key the gate says is another account's than `runningAs`, the `<name>:<uid>` this
 * page runs as: then `anothers` is called and nothing is kept).
 */
export async function snapshotKey(runningAs: string | null = null, anothers?: (account: string) => void, fresh = false): Promise<Uint8Array | string> {
  // (A test may take the development key away, as a system with no gate is: `noSessionKey` in
  // localStorage["ossys-storage-dev"], read only here, which a production build leaves out with the branch.)
  if (!import.meta.env.PROD) return devNoKey() ? "this development page was given no key for suspended sessions" : base64url(DEV_KEY);
  return sessionKey(async () => {
    try {
      const r = await fetch("/gate/api/session-key", { method: "POST", headers: { "content-type": "application/json" }, body: "{}", credentials: "same-origin", cache: "no-store" });
      if (r.status === 404) return { why: "this site's sign-in gate keeps no keys for suspended sessions" };
      if (r.status === 401) return { why: "you are not signed in to the site", status: 401 };
      if (!r.ok) return { why: `the site's sign-in gate answered ${r.status}`, status: r.status };
      const said = (await r.json()) as { key?: unknown; account?: unknown };
      // (A key the gate says is another account's than the one this page runs as, as when another signed in in another
      // tab, is never used: an account change, which the page tells the user about. A gate that does not say: as before.)
      if (keyIsAnothers(said.account, runningAs)) {
        forgetSessionKey();
        anothers?.(String(said.account));
        return { why: "this site is now signed in as another account" };
      }
      const key = base64url(String(said.key ?? ""));
      return key.length === 32 ? { key } : { why: "the site's sign-in gate gave no key" };
    } catch {
      return { why: "the site's sign-in gate could not be reached" };
    }
  }, fresh);
}

/** Whether a test has told this development page to have no key for suspended sessions. */
function devNoKey(): boolean {
  if (import.meta.env.PROD) return false;
  try { return (JSON.parse(localStorage.getItem("ossys-storage-dev") ?? "null") as { noSessionKey?: unknown } | null)?.noSessionKey === true; } catch { return false; }
}

function base64url(text: string): Uint8Array {
  try {
    const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return new Uint8Array(0);
  }
}

/** What was running, in words, for the chooser. */
function running(resume: string[]): string[] {
  return resume.flatMap((line) => {
    const words = line.split("\t");
    // (A program's line has the pid it had before its arguments; the Filer's viewers are not tasks.)
    if (words[0] === "viewer") return [];
    if (words[0] === "program") words.splice(1, 1);
    const [what, first = "", ...rest] = words;
    if (what === "terminal") return `Terminal in ${first}`;
    const app = /\/(![^/]+)\/[^/]*$/.exec(first)?.[1]?.slice(1) ?? first.split("/").pop() ?? first;
    const file = rest.find((a) => a.startsWith("/"));
    return file ? `${app}: ${file}` : app;
  });
}

/**
 * The page's half of a session's `session.json` (format 2: name, time, uid, the kernel's version, the build, the image,
 * what was running in words, the `resume` lines with a `terminal <dir>` line for each Terminal window, the layout; and,
 * `system`, the version and build of OSSys that made it, `exact`, the Terminal windows' shells frozen
 * exactly, by pid and window, and `top`, the highest pid frozen), as text, for the Filer, which adds the configuration
 * and the files. A shell frozen exactly has its pid on its `terminal` line: it is started again only if it does not
 * thaw. With it, for the Wimp alone, which seals them with the processes and leaves them out: those windows' `screens`.
 */
export function snapshot(name: string, uid: number, version: string, resume: string[], layout: LaidOut[], exact: Exact): string {
  // (Each Terminal window's shell comes back in the directory it was in.)
  const pidOf = new Map(exact.trees.map((t) => [t.window, t.pid]));
  const all = [...resume, ...layout.filter((l) => l.kind === "terminal" && l.shell).map((l) => `terminal\t${l.cwd || "/home"}${pidOf.has(l.id!) ? `\t${pidOf.get(l.id!)}` : ""}`)];
  return JSON.stringify({
    format: FORMAT, name, time: Date.now(), uid, version, build: BUILD, image: IMAGE, system: exact.system, tasks: running(all), resume: all, layout,
    exact: exact.trees, top: exact.top, screens: exact.screens, records: exact.records ?? {},
  });
}

const STYLE = `
#suspend-wait { position: fixed; inset: 0; z-index: 100003; display: grid; place-content: center; background: rgba(40, 44, 52, .62); font: 13px/1.45 system-ui, "Segoe UI", Helvetica, Arial, sans-serif; color: #0d1628; cursor: default; }
#suspend-wait .card { position: relative; background: #fff; padding: 28px 34px 26px 38px; box-shadow: 3px 3px 0 rgba(0,0,0,.35); min-width: 26rem; max-width: min(40rem, 90vw); }
#suspend-wait .card::before { content: ""; position: absolute; left: 14px; top: 14px; bottom: 14px; width: 3px; background: #0a3d8f; }
#suspend-wait h1 { font-size: 15px; margin: 0 0 10px; color: #0a3d8f; }
.card .busy-dots { display: inline-flex; gap: 5px; margin-left: 10px; vertical-align: middle; }
/* (Each dot unlit is a pale tint of its own colour, ringed in it, so all three are plain on the white card.) */
.card .busy-dots span { width: 9px; height: 9px; border: 1.5px solid var(--lit); background: var(--unlit); animation-name: card-dot; }
.card .busy-dots span:nth-child(1) { --unlit: #f6c4c4; }
.card .busy-dots span:nth-child(2) { --unlit: #c4d0f6; }
.card .busy-dots span:nth-child(3) { --unlit: #c2e6cc; }
@keyframes card-dot { 0% { background: var(--lit); } 33.4% { background: var(--unlit); } }
#suspend-wait button { display: block; margin: 14px 0 0 auto; font: inherit; padding: 3px 12px; }
/* OSSys's logo, its line beneath it, in the top right corner of a suspend's and a resume's cards: small, in the room
   the card's padding and its heading's line already leave, so the card is the size it was. */
.card .card-logo { position: absolute; top: 14px; right: 16px; width: 84px; height: auto; display: block; }
.card .card-logo + h1 { padding-right: 92px; }
/* A suspend's or a resume's bar: how far it has got, the stage under way named beneath it. */
.card .progress { margin-top: 14px; }
.card .progress .track { height: 10px; border: 1px solid #0a3d8f; background: #e6ebf5; }
.card .progress .fill { height: 100%; width: 0; background: #0a3d8f; transition: width .25s linear; }
.card .progress .stage { margin-top: 6px; font-size: 12px; color: #3c4558; }
@media (prefers-reduced-motion: reduce) { html:not([data-reduced-motion="off"]) .card .progress .fill { transition: none; } }
html[data-reduced-motion="on"] .card .progress .fill { transition: none; }
#sessions { position: fixed; inset: 0; z-index: 100001; display: grid; place-content: center; background: #777; font: 13px/1.45 system-ui, "Segoe UI", Helvetica, Arial, sans-serif; color: #0d1628; }
#sessions .card { position: relative; background: #fff; padding: 28px 34px 26px 38px; box-shadow: 3px 3px 0 rgba(0,0,0,.35); min-width: 26rem; max-width: 40rem; }
#sessions .card::before { content: ""; position: absolute; left: 14px; top: 14px; bottom: 14px; width: 3px; background: #0a3d8f; }
#sessions h1 { font-size: 15px; margin: 0 0 10px; color: #0a3d8f; }
#sessions .details { margin-bottom: 12px; }
#sessions .buttons { display: flex; gap: 8px; justify-content: flex-end; }
#sessions button { font: inherit; padding: 3px 12px; }
#sessions button:disabled { opacity: .55; }
#sessions.chooser .card { width: min(40rem, 90vw); }
#sessions .list { list-style: none; margin: 0 0 12px; padding: 0; max-height: 46vh; overflow-y: auto; border: 1px solid #8a93a6; outline: none; }
#sessions .list:focus-visible { outline: 2px solid #0a3d8f; outline-offset: 1px; }
#sessions .list li { padding: 7px 10px; border-bottom: 1px solid #e1e5ee; cursor: default; user-select: none; }
#sessions .list li:last-child { border-bottom: 0; }
#sessions .list li[aria-selected="true"] { background: #0a3d8f; color: #fff; }
#sessions .list li { position: relative; }
#sessions .list .name { font-weight: 600; }
#sessions .list li.recent .name { padding-right: 7em; }
#sessions .list .recent-label { position: absolute; top: 6px; right: 8px; font-size: 11px; font-weight: 600; line-height: 1; padding: 3px 7px; border-radius: 9px; background: #ffe36e; color: #0a3d8f; border: 1px solid #d4b000; }
#sessions .small { font-size: 12px; color: #3c4558; }
#sessions .error { color: #a01010; margin-bottom: 12px; }
#sessions .question { margin: 0 0 12px; padding: 10px 12px; background: #fff8d8; border: 1px solid #d8c060; }
#sessions .question > div:first-child { white-space: pre-line; }
#sessions .question .buttons { margin-top: 10px; }
#sessions .buttons .gap { flex: 1; }
`;

/** Its style sheet, once: a constructed one (the page's policy allows no inline style; sheets.ts). */
let sheet: CSSStyleSheet | null = null;
function styled(): void {
  sheet ??= adoptSheet(document, STYLE);
}

/** A stage of a long wait: its id, its word under the bar, and its share of the bar where every stage comes. */
type Stage = readonly [id: string, word: string, share: number];

/**
 * A bar that says how far a suspend or a resume has got, a stage at a time: each stage has its share of what is left of
 * the bar when it begins (a stage that does not come is left out, those after it sharing its room), and within a stage
 * the bar moves only by what was measured (a stage that cannot be measured is named, the bar standing still). It never
 * goes back, and is full only once all is done: the last stage is never measured.
 */
class Bar {
  readonly #stages: readonly Stage[];
  #at = -1;
  #from = 0;
  #span = 0;
  #value = 0;
  #shown = -1;
  readonly el = el("div", "progress");
  readonly #track = el("div", "track");
  readonly #fill = el("div", "fill");
  readonly #word = el("div", "stage");
  constructor(stages: readonly Stage[], label: string) {
    this.#stages = stages;
    this.#track.setAttribute("role", "progressbar");
    this.#track.setAttribute("aria-label", label);
    this.#track.setAttribute("aria-valuemin", "0");
    this.#track.setAttribute("aria-valuemax", "100");
    this.#track.append(this.#fill);
    this.el.append(this.#track, this.#word);
  }
  /** The stage under way ("" before the first). */
  get stage(): string { return this.#stages[this.#at]?.[0] ?? ""; }
  /** Stage `id` begins: only one after the stage under way. */
  enter(id: string): void {
    const i = this.#stages.findIndex((s) => s[0] === id);
    if (i <= this.#at) return;
    const left = this.#stages.slice(i).reduce((n, s) => n + s[2], 0);
    this.#at = i;
    this.#from = this.#value;
    this.#span = (1 - this.#value) * (this.#stages[i]![2] / left);
    this.#show();
  }
  /** How much of the stage under way is done, as measured (0 to 1). */
  part(done: number): void {
    if (this.#at < 0 || !(done >= 0)) return;
    const value = this.#from + this.#span * Math.min(1, done);
    if (value > this.#value) { this.#value = value; this.#show(); }
  }
  /** All done. */
  full(): void { this.#value = 1; this.#show(); }
  #show(): void {
    const percent = Math.floor(this.#value * 100), word = this.#value === 1 ? "Done" : this.#stages[this.#at]?.[1] ?? "";
    if (percent === this.#shown && this.#word.textContent === word) return;
    this.#shown = percent;
    this.#fill.style.width = `${(this.#value * 100).toFixed(1)}%`;
    this.#track.setAttribute("aria-valuenow", String(percent));
    this.#track.setAttribute("aria-valuetext", `${word}, ${percent}%`);
    this.#word.textContent = word;
  }
}

/**
 * A suspend's stages, by where /home is kept. Shares by the time each typically takes:
 * freezing, compressing and sealing the programs (not measured); with a cloud provider (Dropbox, Google Drive, OneDrive),
 * their upload (bytes sent of those to send); the memory volumes' files written (bytes of the Filer's); their upload
 * (bytes); and session.json (not measured).
 */
const suspendCloud = (provider: string): readonly Stage[] => {
  const name = STORAGE_KINDS.find((k) => k.id === provider)?.name ?? provider;
  return [
    ["freeze", "Freezing the programs", 0.2], ["programs", `Saving the programs to ${name}`, 0.45],
    ["files", "Keeping the files", 0.05], ["upload", `Saving the files to ${name}`, 0.15], ["finish", "Finishing", 0.15],
  ];
};
const SUSPEND_HERE: readonly Stage[] = [["freeze", "Freezing and keeping the programs", 0.5], ["files", "Keeping the files", 0.35], ["finish", "Finishing", 0.15]];
/**
 * A resume's: the session marked as taken (not measured), fetched (bytes of the session's size, as CloudFS fetches
 * them; not measured from a host folder), its files put back (bytes of the archive read), the desktop's start and the
 * settings (not measured), the programs (processes thawed of those frozen); then what is started again (not measured).
 */
const RESUME: readonly Stage[] = [
  ["prepare", "Marking it as being resumed", 0.1], ["fetch", "Fetching the session", 0.2], ["files", "Putting back its files", 0.05],
  ["settings", "Putting back its settings", 0.1], ["programs", "Bringing back its programs", 0.5], ["finish", "Starting its other programs", 0.05],
];

/**
 * How keeping the session goes, said over the whole desktop on a card like the one that follows the suspend (the desktop
 * dimmed behind it, and taking no clicks meanwhile): "starting <name>" from the moment the programs are frozen,
 * "writing <done> <total>" as the Filer writes the files, "uploading" while it waits for the snapshot's upload, the bar
 * saying how far (`home`: where /home is kept, and the bytes it had still to save then);
 * "failed <why>" puts the reason in its place, with OK: the session carries on; "asking" takes the card away.
 */
let waitingFor = "";
let suspendBar: Bar | null = null;
let suspendHome = "";
/** Bytes saved to the storage since the card came, still to save, and saved when the stage under way began. */
const saved = { sent: 0, left: 0, from: 0 };
const uploaded = (): number => { const sent = saved.sent - saved.from; return sent + saved.left > 0 ? sent / (sent + saved.left) : 0; };
export function waiting(word: string, home?: { provider: string; unsaved: number }): void {
  // ("asking": the Wimp asks about programs it could not freeze, the desktop uncovered meanwhile.)
  if (word === "asking") { suspendBar = null; document.getElementById("suspend-wait")?.remove(); return; }
  styled();
  if (word.startsWith("starting")) { waitingFor = word.slice(9); suspendBar = null; }
  let box = document.getElementById("suspend-wait");
  if (!box) {
    box = document.createElement("div");
    box.id = "suspend-wait";
    box.setAttribute("role", "alertdialog");
    box.setAttribute("aria-live", "assertive");
    document.body.append(box);
  }
  if (word.startsWith("starting") || word.startsWith("writing ") || word === "uploading") {
    if (!suspendBar || !box.contains(suspendBar.el)) {
      suspendHome = home?.provider ?? "";
      Object.assign(saved, { sent: 0, left: home?.unsaved ?? 0, from: 0 });
      suspendBar = new Bar(isCloudKind(suspendHome) ? suspendCloud(suspendHome) : SUSPEND_HERE, "Suspending the session");
      const card = el("div", "card");
      card.append(logo(), el("h1", "", waitingFor ? `Suspending session '${waitingFor}'` : "Suspending the session"), el("div", "details", "Keeping its programs and windows. Please leave this page open."), suspendBar.el);
      box.replaceChildren(card);
      suspendBar.enter("freeze");
    }
    const bar = suspendBar;
    if (word.startsWith("writing ")) {
      const [done = 0, total = 0] = word.split(" ").slice(1).map(Number);
      bar.enter("files");
      bar.part(total > 0 ? done / total : 1);
      if (done >= total && !isCloudKind(suspendHome)) bar.enter("finish");
    } else if (word === "uploading") {
      box.querySelector(".details")!.textContent = "Waiting for your home to finish uploading. Please leave this page open.";
      saved.from = saved.sent;
      bar.enter("upload");
      bar.part(uploaded());
    }
    return;
  }
  suspendBar = null;
  const card = document.createElement("div");
  card.className = "card";
  const title = document.createElement("h1");
  const details = document.createElement("div");
  card.append(title, details);
  box.replaceChildren(card);
  title.textContent = "The session was not suspended";
  details.textContent = `${(word.replace(/^failed\s*/, "") || "it could not be kept").replace(/^./, (c) => c.toUpperCase())}. Your session carries on.`;
  const ok = document.createElement("button");
  ok.type = "button";
  ok.textContent = "OK";
  ok.addEventListener("click", () => box.remove());
  card.append(ok);
  ok.focus();
}

/**
 * What the storage says as it saves: how many wait, and their bytes. While a suspend's card is up, with a cloud provider, the
 * programs' upload is the bytes saved once some are to be (only the frozen programs are written while they are
 * frozen), and the files' upload from the Filer's "uploading" until nothing waits.
 */
export function saving(pending: number, bytes: number): void {
  const bar = suspendBar;
  if (!bar) return;
  if (pending === 0) bytes = 0;
  if (bytes < saved.left) saved.sent += saved.left - bytes;
  saved.left = bytes;
  if (bar.stage === "freeze" && bytes > 0 && isCloudKind(suspendHome)) { saved.from = saved.sent; bar.enter("programs"); }
  if (bar.stage === "programs" || bar.stage === "upload") bar.part(uploaded());
  if (bar.stage === "upload" && pending === 0) bar.enter("finish");
}

/** Once a suspend is done, how long its full bar stays before the screen that follows. */
const SUSPENDED_LINGER_MS = 300;

/**
 * The screen after a suspend: the session's name, which programs were not kept as they were (`lost`, the Wimp's words:
 * none if all came through as was expected), Start again (the session is offered once /home is connected), and (behind
 * the gate, `gate`) Log out, which asks first, there on the card: this browser then forgets the storage (boot.ts's
 * logOutNow), the session staying in /home.
 */
export function showSuspended(name: string, gate: { logOut(): void; waiting: number; to: string } | null, lost: string[] = []): void {
  if (suspendBar) {
    suspendBar.full();
    suspendBar = null;
    setTimeout(() => showSuspended(name, gate, lost), SUSPENDED_LINGER_MS);
    return;
  }
  document.getElementById("suspend-wait")?.remove();
  styled();
  const root = document.createElement("div");
  root.id = "sessions";
  root.setAttribute("role", "dialog");
  // (Built by DOM calls, as everything the page shows is: dom.ts.)
  const buttons = el("div", "buttons");
  if (gate) buttons.append(button("Log out", "logout"));
  buttons.append(button("Start again", "start"));
  const card = el("div", "card");
  card.append(logo(), el("h1", "", `Session '${name}' suspended`), el("div", "details", "It is kept in /home/!Boot/snapshots, wherever your home is kept: the next start offers it once your home is connected, in this browser or another."), buttons);
  root.append(card);
  if (lost.length) root.querySelector(".details")!.after(el("div", "details lost", `Not kept as ${lost.length === 1 ? "it was" : "they were"}: ${lost.join(", ")}.`));
  document.body.append(root);
  root.addEventListener("click", (e) => {
    const what = (e.target as HTMLElement).closest("button")?.dataset.do;
    if (what === "start") location.reload();
    else if (what === "logout" && gate) {
      // (Asked on the card: what this browser forgets, and what waits to be sent, which is lost.)
      const n = gate.waiting, to = STORAGE_KINDS.find((k) => k.id === gate.to)?.name ?? "your storage";
      card.querySelector(".details.lost")?.remove();
      const details = card.querySelector(".details")!;
      details.textContent = `Log out? This browser then forgets your storage: its connection to ${to}, the copy of your files kept here and anything not yet sent. Your files there, and this session, stay in your home folder.${n ? ` ${n} change${n === 1 ? "" : "s"} waiting to be sent will be lost.` : ""}`;
      // (A VPN tunnel kept here, its key with it, is forgotten too: said when there is one, as the task manager's question says it.)
      void keptHere("ossys-tunnel").then((kept) => { if (kept && details.isConnected) details.textContent += " It also forgets every VPN tunnel kept here, with its configuration and private key."; });
      void keptHere("ossys-model").then((kept) => { if (kept && details.isConnected) details.textContent += " It also forgets the model chosen for Angus, with its key, what Angus may do, and the record of what it did."; });
      void keptHere("ossys-helper").then((kept) => { if (kept && details.isConnected) details.textContent += " It also forgets its pairing with OSSys Helper on this computer."; });
      buttons.replaceChildren(button("Cancel", "cancel"), button("Log out", "logout-now"));
      card.querySelector<HTMLButtonElement>('[data-do="cancel"]')!.focus();
    } else if (what === "cancel") { root.remove(); showSuspended(name, gate, lost); }
    else if (what === "logout-now" && gate) gate.logOut();
  });
  root.querySelector<HTMLButtonElement>('[data-do="start"]')!.focus();
}

/** Whether this browser keeps a WireGuard tunnel, or a model for Angus (the Net module's IndexedDBs `ossys-tunnel` and `ossys-model`, which Log out deletes). */
async function keptHere(name: string): Promise<boolean> {
  const all = await indexedDB.databases?.().catch(() => null);
  return !!all?.some((d) => d.name === name);
}

/** What the page's chooser needs of the page (boot.ts). */
export interface ChooserHost {
  /**
   * The answer, for the Filer (the Wimp's `system.session-chosen`): "new", "resume\t<name>", "resume-anyway\t<name>"
   * "delete\t<name>".
   */
  tell(word: string): void;
  /** Whether sessions are kept, as the Filer found them: the note in this browser that has the next start wait for them. */
  kept(some: boolean): void;
  /** The card has gone: the desktop has the keyboard again. */
  ended(): void;
  /** A resume's card is up (or has gone): the storage tells the bytes it fetches meanwhile (`fetched`). */
  fetching(on: boolean): void;
}

/** A session as the Filer offers it: its name and the lines it has said of it (text from the snapshot's session.json, shown as text). */
interface Kept { name: string; about: string; exact: boolean; taken: string }
/** The Filer's word (the Wimp's `system.sessions-kept`; `session_offer` in `!Filer/session.c`). */
interface KeptWord {
  state?: string; sessions?: Kept[]; update?: boolean; ask?: string; error?: string; name?: string;
  /** How a resume goes: the Filer's stage ("progress"), how far, and the Wimp's processes thawed ("thawing", by tag). */
  stage?: string; done?: number; total?: number; tag?: string; all?: number;
}

/** Once a resume's windows are back, how long the cover stays (those started again are on their way); and the most it waits for that. */
const RESUMED_LINGER_MS = 600;
const RESUMING_MOST_MS = 120_000;

/**
 * The chooser. Where sessions may be kept (the note in this browser, or exact ones),
 * the desktop is covered from the moment it would first be shown, the card saying that it waits for /home (with any
 * question the storage has, whose button is then the click the browser needs), until the Filer, once /home is
 * connected and its !Boot acted on, lists the sessions: the card offers them (or goes, if there are none). New session
 * (or Escape) starts afresh, the sessions kept; Resume (Return, or a double-click on one) has the Filer resume it, the
 * card staying until its windows are back; Delete (the Delete key) asks on the card first. Started where none were
 * thought to be (a new browser), it is the same card, over the desktop already shown.
 */
const chooser = {
  host: null as ChooserHost | null,
  root: null as HTMLElement | null,
  /** waiting: for /home; offer: the list; busy: an answer told, the Filer's word awaited; resuming; done (never again this page). */
  phase: "idle" as "idle" | "waiting" | "offer" | "busy" | "resuming" | "done",
  sessions: [] as Kept[],
  selected: "",
  update: false,
  error: "",
  /** A question on the card: the storage's, or Delete's or a taken session's. */
  question: null as null | { text: string; yes: string; no: string; then: () => void; otherwise: () => void },
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  /** What on the desktop last asked for the keyboard while the card had it (a resumed window's): given it when the card goes. */
  wanted: null as HTMLElement | null,
  /** Whether the Filer has said the resume began ("resuming"): until then the page's own Resuming card may still go back to the list. */
  confirmed: false,
  /** A resume's bar; the bytes fetched as the storage last said and when fetching began, and the session's size; processes thawed, by tag. */
  bar: null as Bar | null,
  fetched: 0,
  fetchedFrom: 0,
  size: 0,
  thawed: new Map<string, number>(),
};

/** A resume's bar begins (the storage told to say what it fetches), or goes. */
function resumeBar(on: boolean): void {
  if (on === (chooser.bar !== null)) return;
  chooser.bar = on ? new Bar(RESUME, "Resuming the session") : null;
  chooser.bar?.enter("prepare");
  chooser.thawed.clear();
  chooser.host?.fetching(on);
}

/** The bytes the storage has fetched since the resume's card asked. */
export function fetched(bytes: number): void {
  chooser.fetched = bytes;
  if (chooser.bar?.stage === "fetch" && chooser.size > 0) chooser.bar.part((bytes - chooser.fetchedFrom) / chooser.size);
}

/** The desktop is about to be shown, and sessions may be kept: it is covered, the card waiting for /home. */
export function cover(host: ChooserHost): void {
  if (chooser.phase !== "idle") return;
  chooser.host = host;
  chooser.phase = "waiting";
  draw();
}

/** The Filer's word: the sessions kept (shown, even where the desktop was not covered), none, or how a resume goes. */
export function sessionsKept(value: string, host: ChooserHost): void {
  let word: KeptWord;
  try { word = JSON.parse(value) as KeptWord; } catch { return; }
  chooser.host ??= host;
  if (word.state === "offer" && Array.isArray(word.sessions)) {
    host.kept(word.sessions.length > 0);
    // (A resume the page showed at once, refused or failed by the Filer: back to the list, with why or its question.)
    if (chooser.phase === "done" || (chooser.phase === "resuming" && chooser.confirmed)) return;
    resumeBar(false);
    clearTimeout(chooser.timer);
    chooser.sessions = word.sessions.filter((k) => typeof k?.name === "string").map((k) => ({
      name: k.name, about: String(k.about ?? ""), exact: k.exact === true, taken: typeof k.taken === "string" ? k.taken : "",
    }));
    if (chooser.sessions.length === 0) return end();
    if (!chooser.sessions.some((k) => k.name === chooser.selected)) chooser.selected = chooser.sessions[0]!.name;
    chooser.update = word.update === true;
    chooser.error = typeof word.error === "string" ? word.error : "";
    chooser.phase = "offer";
    chooser.question = null;
    const ask = typeof word.ask === "string" ? word.ask : "";
    if (ask && chooser.sessions.some((k) => k.name === ask)) {
      chooser.selected = ask;
      const since = chooser.sessions.find((k) => k.name === ask)?.taken;
      chooser.question = {
        text: `This session has been marked as being resumed${since ? ` since ${since}` : ""}, in another browser or by a resume that did not finish. Resume it here anyway?`, yes: "Resume", no: "Cancel",
        then: () => resumeNow(ask, `resume-anyway\t${ask}`), otherwise: () => {},
      };
    }
    draw();
  } else if (word.state === "none") {
    host.kept(false);
    if (chooser.phase !== "resuming" || !chooser.confirmed) end();
  } else if (word.state === "resuming" && chooser.phase !== "done") {
    const shown = chooser.phase === "resuming";
    chooser.phase = "resuming";
    chooser.confirmed = true;
    chooser.selected = String(word.name ?? chooser.selected);
    chooser.question = null;
    resumeBar(true);
    if (!shown) draw();
    clearTimeout(chooser.timer);
    chooser.timer = setTimeout(end, RESUMING_MOST_MS);
  } else if (word.state === "progress" && chooser.phase === "resuming" && chooser.bar) {
    // (The Filer's stage, and how far where it measures it.)
    const bar = chooser.bar, stage = String(word.stage ?? ""), done = Number(word.done ?? 0), total = Number(word.total ?? 0);
    bar.enter(stage);
    if (stage === "fetch") { chooser.size = total; chooser.fetchedFrom = chooser.fetched; }
    else if (total > 0) bar.part(done / total);
  } else if (word.state === "thawing" && chooser.phase === "resuming" && chooser.bar) {
    // (The Wimp's: processes made again, the desktop programs' and then the Terminal windows', of all those frozen.)
    chooser.thawed.set(String(word.tag ?? ""), Number(word.done ?? 0));
    chooser.bar.enter("programs");
    const all = Number(word.all ?? 0);
    if (all > 0) chooser.bar.part([...chooser.thawed.values()].reduce((n, d) => n + d, 0) / all);
  } else if (word.state === "resumed" && chooser.phase === "resuming") {
    chooser.bar?.full();
    clearTimeout(chooser.timer);
    chooser.timer = setTimeout(end, RESUMED_LINGER_MS);
  }
}

/**
 * A question the storage asks while the card waits for /home (Allow the host folders again): asked on the card, whose
 * button is the click the browser needs. `declined`: the other button means /home is not coming (the card then goes).
 * False if the card is not waiting.
 */
export function coverAsk(title: string, message: string, go: string, then: () => void, cancel = "Cancel", declined?: () => void): boolean {
  if (chooser.phase !== "waiting") return false;
  chooser.question = { text: `${title}: ${message}`, yes: go, no: cancel, then, otherwise: declined ?? (() => {}) };
  draw();
  return true;
}

/** No /home is coming now: the card that waited for it goes (it is offered later, over the desktop, if /home connects). */
export function homeless(): void {
  if (chooser.phase === "waiting") end();
}

/**
 * Resume chosen: the card says "Resuming session '<name>'" at once, before the Filer is told (which first marks the
 * session taken, a write that waits for its upload to a cloud provider), so nothing more can be pressed; the Filer's refusal
 * (an offer again, with why or its question) brings the list back.
 */
function resumeNow(name: string, word: string): void {
  chooser.phase = "resuming";
  chooser.confirmed = false;
  resumeBar(true);
  chooser.selected = name;
  chooser.question = null;
  chooser.error = "";
  draw();
  clearTimeout(chooser.timer);
  chooser.timer = setTimeout(end, RESUMING_MOST_MS);
  chooser.host?.tell(word);
}

function answer(word: string): void {
  chooser.host?.tell(word);
  if (word === "new") return end();
  chooser.phase = "busy";
  chooser.error = "";
  chooser.question = null;
  draw();
}

function end(): void {
  clearTimeout(chooser.timer);
  resumeBar(false);
  const was = chooser.root;
  chooser.phase = "done";
  chooser.root = null;
  chooser.question = null;
  document.removeEventListener("focusin", keepFocus, true);
  delete document.body.dataset.covered;
  if (was) {
    was.remove();
    const wanted = chooser.wanted;
    chooser.wanted = null;
    if (wanted?.isConnected) wanted.focus();
    else chooser.host?.ended();
  }
}

/** While the card is up the keyboard stays on it: a window opening behind it does not take it. */
function keepFocus(event: FocusEvent): void {
  const root = chooser.root;
  if (!root || root.contains(event.target as Node)) return;
  if (event.target instanceof HTMLElement && event.target !== document.body) chooser.wanted = event.target;
  focusCard();
}
function focusCard(): void {
  const root = chooser.root;
  (root?.querySelector<HTMLElement>(".question button[data-do=\"no\"], .list, button[data-do=\"new\"]") ?? root)?.focus();
}

/** OSSys's logo for a card's corner: the page's own drawing of it (the splash's), with the line the splash has beneath it. */
function logo(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "card-logo");
  svg.setAttribute("viewBox", "0 0 3130 1116");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", "#ossys-logo");
  const line = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  for (const [name, value] of [["x", "0"], ["y", "1022"], ["width", "3130"], ["height", "94"], ["rx", "47"], ["fill", "#FFBB00"]] as const) line.setAttribute(name, value);
  svg.append(use, line);
  return svg;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text) e.textContent = text;
  return e;
}
function button(text: string, what: string, disabled = false): HTMLButtonElement {
  const b = el("button", "", text);
  b.type = "button";
  b.dataset.do = what;
  b.disabled = disabled;
  return b;
}
function dots(): HTMLElement {
  const d = el("span", "busy-dots");
  d.setAttribute("aria-hidden", "true");
  for (let i = 0; i < 3; i++) d.append(el("span"));
  return d;
}

/** The card as the chooser now stands. (Every text from a session's file is set as text.) */
function draw(): void {
  styled();
  let root = chooser.root;
  if (!root) {
    root = chooser.root = el("div", "chooser");
    root.id = "sessions";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-label", "Suspended sessions");
    // (Focusable itself, so that while it has nothing else to focus, a resume's windows coming behind it do not get the keys.)
    root.tabIndex = -1;
    root.addEventListener("click", clicked);
    root.addEventListener("dblclick", doubleClicked);
    root.addEventListener("keydown", keyed);
    // (What had the keyboard on the desktop when the card came over it, a window already there, has it again when the
    // card goes, unless something asked for it meanwhile.)
    const had = document.activeElement;
    if (had instanceof HTMLElement && had !== document.body && !chooser.wanted) chooser.wanted = had;
    document.body.append(root);
    document.body.dataset.covered = "";
    document.addEventListener("focusin", keepFocus, true);
  }
  const hadFocus = root.contains(document.activeElement);
  const card = el("div", "card");
  const title = el("h1");
  card.append(logo(), title);
  const q = chooser.question;
  const question = (): HTMLElement => {
    const box = el("div", "question");
    box.setAttribute("role", "alertdialog");
    const row = el("div", "buttons");
    row.append(button(q!.no, "no"), button(q!.yes, "yes"));
    box.append(el("div", "", q!.text), row);
    return box;
  };
  if (chooser.phase === "waiting") {
    title.textContent = "Waiting for home";
    title.append(dots());
    card.append(el("div", "details", "Waiting for your home to be connected: your suspended sessions are kept there, in /home/!Boot/snapshots. The desktop is shown once you have chosen whether to resume one."));
    if (q) card.append(question());
    const row = el("div", "buttons");
    row.append(button("New session", "new"));
    card.append(row);
  } else if (chooser.phase === "resuming") {
    title.textContent = `Resuming session '${chooser.selected}'`;
    card.append(el("div", "details", "Putting back its files, settings, windows and programs. Please leave this page open."));
    if (chooser.bar) card.append(chooser.bar.el);
  } else {
    const busy = chooser.phase === "busy";
    title.textContent = "Suspended sessions";
    if (busy) title.append(dots());
    card.append(el("div", "details", "Sessions suspended under this account, kept in /home/!Boot/snapshots: resume one, or start a new session."));
    const list = el("ul", "list");
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", "Suspended sessions");
    list.tabIndex = 0;
    chooser.sessions.forEach((k, i) => {
      const item = el("li");
      item.id = `session-${i}`;
      item.setAttribute("role", "option");
      item.dataset.index = String(i);
      const chosen = k.name === chooser.selected;
      item.setAttribute("aria-selected", String(chosen));
      if (chosen) list.setAttribute("aria-activedescendant", item.id);
      // (Its name and when it was suspended alone: Configure's Checkpointing has the rest, 9 Dec 2026.)
      item.append(el("div", "name", k.name), el("div", "about", k.about));
      // (The Filer lists them newest first: the first is the one suspended most recently, selected at the start; said
      // only where there is another.)
      if (i === 0 && chooser.sessions.length > 1) { item.classList.add("recent"); item.append(el("span", "recent-label", "Most recent")); }
      list.append(item);
    });
    card.append(list);
    if (chooser.update) card.append(el("div", "details small", "An update of OSSys is waiting. It is taken at a start when this is the only window of OSSys open."));
    if (chooser.error) {
      const error = el("div", "error", chooser.error);
      error.setAttribute("role", "alert");
      card.append(error);
    }
    if (q) card.append(question());
    const row = el("div", "buttons");
    row.append(button("Delete", "delete", busy || !!q), el("span", "gap"), button("New session", "new", busy), button("Resume", "resume", busy || !!q));
    card.append(row);
  }
  root.replaceChildren(card);
  fitList();
  root.querySelector<HTMLElement>("li[aria-selected=\"true\"]")?.scrollIntoView({ block: "nearest" });
  if (hadFocus || q || chooser.phase === "offer" || !root.contains(document.activeElement)) focusCard();
}

/** Most sessions the list shows at once; with more it scrolls, its height that of its three tallest, so the card keeps its size. */
const LIST_SHOWS = 3;
function fitList(): void {
  const list = chooser.root?.querySelector<HTMLElement>(".list");
  if (!list) return;
  const items = [...list.querySelectorAll<HTMLElement>("li[data-index]")];
  if (items.length <= LIST_SHOWS) return;
  const tallest = items.map((li) => li.offsetHeight).sort((a, b) => b - a).slice(0, LIST_SHOWS);
  list.style.height = `${tallest.reduce((n, h) => n + h, 0)}px`;
}

function selectedSession(): Kept | undefined { return chooser.sessions.find((k) => k.name === chooser.selected); }

function act(what: string): void {
  const q = chooser.question;
  if (what === "yes" && q) { chooser.question = null; q.then(); if (chooser.phase === "waiting") draw(); return; }
  if (what === "no" && q) { chooser.question = null; draw(); q.otherwise(); return; }
  // (Nothing once a resume is shown: a second press, or Escape, does nothing.)
  if (chooser.phase === "resuming" || chooser.phase === "done") return;
  if (what === "new") return answer("new");
  if (chooser.phase !== "offer" || q) return;
  const k = selectedSession();
  if (!k) return;
  if (what === "resume") {
    // (One marked taken, as the list said: asked about at once, here; the Filer looks again, and asks if it has been since.)
    if (k.taken) {
      const word = `resume-anyway\t${k.name}`;
      chooser.question = {
        text: `This session has been marked as being resumed since ${k.taken}, in another browser or by a resume that did not finish. Resume it here anyway?`, yes: "Resume", no: "Cancel",
        then: () => resumeNow(k.name, word), otherwise: () => {},
      };
      draw();
    } else resumeNow(k.name, `resume\t${k.name}`);
  }
  else if (what === "delete") {
    chooser.question = {
      text: `Delete the session '${k.name}'? Its files, and the programs kept with it, are deleted from /home/!Boot/snapshots: it cannot be resumed afterwards.`, yes: "Delete", no: "Cancel",
      then: () => answer(`delete\t${k.name}`), otherwise: () => {},
    };
    draw();
  }
}

function clicked(event: MouseEvent): void {
  const target = event.target as HTMLElement;
  const b = target.closest("button");
  if (b) return act(b.dataset.do ?? "");
  const item = target.closest<HTMLElement>("li[data-index]");
  if (item && chooser.phase === "offer" && !chooser.question) select(Number(item.dataset.index));
}

/** One session chosen in the list, in place (the list is not made again, so a double-click's second click finds the same item). */
function select(index: number): void {
  const k = chooser.sessions[index], list = chooser.root?.querySelector<HTMLElement>(".list");
  if (!k || !list) return;
  chooser.selected = k.name;
  for (const item of list.querySelectorAll<HTMLElement>("li[data-index]")) {
    const on = item.dataset.index === String(index);
    item.setAttribute("aria-selected", String(on));
    if (on) { list.setAttribute("aria-activedescendant", item.id); item.scrollIntoView({ block: "nearest" }); }
  }
  list.focus();
}

function doubleClicked(event: MouseEvent): void {
  const item = (event.target as HTMLElement).closest<HTMLElement>("li[data-index]");
  if (!item || chooser.phase !== "offer" || chooser.question) return;
  chooser.selected = chooser.sessions[Number(item.dataset.index)]?.name ?? chooser.selected;
  act("resume");
}

function keyed(event: KeyboardEvent): void {
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  const onButton = (event.target as HTMLElement).closest("button") !== null;
  const q = chooser.question;
  let done = true;
  if (event.key === "Escape") act(q ? "no" : "new");
  else if (q || chooser.phase !== "offer") done = false;
  else if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
    const at = chooser.sessions.findIndex((k) => k.name === chooser.selected), last = chooser.sessions.length - 1;
    const to = event.key === "Home" ? 0 : event.key === "End" ? last : Math.max(0, Math.min(last, at + (event.key === "ArrowDown" ? 1 : -1)));
    select(to);
  } else if (event.key === "Enter" && !onButton) act("resume");
  else if (event.key === "Delete") act("delete");
  else done = false;
  if (done) { event.preventDefault(); event.stopPropagation(); }
}
