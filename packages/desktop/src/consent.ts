// The page's own question (ossys:desktop/consent, ADR 0171): whether Angus may do something. Loaded when the first one is
// asked. The Wimp module says who asks, what kind of thing it is and its details; every word else in the box is here.
//
// What holds the box against a program, a theme or a fooled model:
//  - it is no window of the desktop's: an element of its own in the browser's top layer (a popover), above every window,
//    menu, notice and full-screen canvas, until it is answered or taken back. Its box is held by important declarations in
//    its style attribute and its contents are in a closed shadow root, as an owner mark's are (owner-mark.ts);
//  - a detail is put in as text, whole, with what cannot be seen in it, or would turn it round, written as a code;
//  - only a real press of Yes says yes: one begun on the button, half a second or more after the box was shown to a
//    page in view. Return, Escape and the cross say no, whatever has the keyboard;
//  - it takes the keyboard from whatever window has it, so that one that fills the screen gives way; Return and Space then
//    count only half a second after the last key, so that what was being typed answers nothing.
import { element } from "./dom.ts";

/** A question as the Wimp module gives it. `pictures`: what `show-picture` is about, JPEGs, drawn from the bytes that would be sent. `task` "": one of the system's modules asks. `covers`: a yes is to count for this until its asker ends (`lasting`). `items`: several changes asked about at once (ask-several), and then no kind or details of its own. */
export interface Question { id: number; task: string; kind: string; details: [string, string][]; also: boolean; covers?: string; pictures?: Uint8Array[]; items?: { kind: string; details: [string, string][] }[]; keyboard: boolean }

/** Presses in the first of these milliseconds count for nothing: they were meant for what was there before. */
const SETTLE_MS = 500;
/** A detail longer than this cannot be judged by anyone: it is not asked about. */
const MOST = 20_000;

interface Words {
  /** The question, which Yes and No answer; the details it must have, each with the label it is shown under ("": none); and what is said below them. */
  ask: string; details: [name: string, label: string][]; note(d: Record<string, string>): string;
  /** Said above the change or the command, where a long one does not hide it. */
  warn?: (details: Record<string, string>) => string;
  /** A word shown in others. (Never what a real value could be.) */
  shows?: Record<string, Record<string, string>>;
  /** What some details may be, and no other. */
  only?: Record<string, readonly string[]>;
}
const SENT = (what: string) => (d: Record<string, string>) => `${what} will be sent to ${d.to}.`;
const ACTS = "It may act as soon as it starts: reach the network, or change files and settings.";
/** What may come of a file afterwards, for the user to weigh: `later`, by its word. */
const LATER: Record<string, string> = {
  no: "",
  start: "Be careful: programs read this file as they start, or act by it. What is put in it can run later, without asking you.",
  application: "Be careful: this file is part of an application. What is put in it runs when the application is opened or shown.",
  git: "Be careful: git reads this file and may run what it says.",
  schedule: "Be careful: this file says what is run by the clock. What is put in it will run by itself.",
  script: "Be careful: this file is a program. What is put in it runs when somebody runs the file.",
  other: "Be careful: a file of this kind may be run, or tell a program what to do.",
};
const KEPT: Record<string, string> = {
  days: "Put back, in the conversation, undoes this for 30 days.",
  session: "Put back, in the conversation, undoes this until OSSys's page is closed: your home folder is only in memory.",
};
const CHANGES = { details: [["path", "File"], ["change", "What goes (-) and what comes (+)"], ["later", ""], ["kept", ""]] as [string, string][], warn: (d: Record<string, string>) => LATER[d.later!]!, note: (d: Record<string, string>) => KEPT[d.kept!]!, only: { later: Object.keys(LATER), kept: Object.keys(KEPT) } };
const NO_FOLDER = { none: "none of yours" };
const KINDS: Record<string, Words> = {
  "look-at-windows": { ask: "Let Angus look at the list of your windows?", details: [["to", ""]], note: SENT("Their titles, unless you turned titles off, and the names of the programs running") },
  "arrange-windows": { ask: "Let Angus arrange your windows?", details: [["steps", ""]], note: () => "" },
  "close-window": { ask: "Close this window?", details: [["title", "Window"], ["program", "Program"]], note: () => "What is not saved in it may be lost, and a terminal's command ends." },
  "read-file": { ask: "Let Angus read this file?", details: [["path", "File"], ["size", "Size"], ["to", ""]], note: SENT("What is in it") },
  "list-folder": { ask: "Let Angus see what is in this folder?", details: [["path", "Folder"], ["to", ""]], note: SENT("The names in it, not the files,") },
  "open-application": { ask: "Open this application?", details: [["name", "Application"], ["path", "Program"]], note: () => "" },
  "start-application": { ask: "Open this application?", details: [["name", "Application"], ["path", "Program"]], note: () => ACTS },
  "run-program": { ask: "Run this program?", details: [["path", "Program"]], note: () => "It is a program in your files, and can do anything you can." },
  "open-document": { ask: "Open this document?", details: [["path", "File"], ["program", "With"]], note: () => "" },
  "open-file": { ask: "Open this file?", details: [["path", "File"], ["program", "With"]], note: () => "A file of this kind may act when it is opened: run what is in it, or reach the network." },
  "show-folder": { ask: "Show this folder?", details: [["path", "Folder"]], note: () => "Showing a folder acts on the set-up files (!Boot) of the applications in it, which may change what opens your files." },
  "open-address": { ask: "Open this address in your browser?", details: [["address", "Address"]], note: () => "Whatever is in the address is sent to that site." },
  "change-file": { ask: "Change this file?", ...CHANGES },
  "make-file": { ask: "Make this file?", ...CHANGES },
  "run-command": { ask: "Run this command?", details: [["command", "Command"], ["folder", "Folder it can read"], ["to", ""]], shows: { folder: NO_FOLDER },
    note: (d) => `It is confined: it reaches nothing else of yours and no network, and changes nothing. What it prints will be sent to ${d.to}.` },
  "run-command-writing": { ask: "Run this command, and let it change files?", details: [["command", "Command"], ["folder", "Folder it can read and change"], ["kept", ""], ["to", ""]], only: { kept: ["days", "session", "none"] },
    warn: () => "Be careful: it can change or delete anything in this folder, and leave something there that runs later.",
    note: (d) => `It is confined: it reaches nothing else of yours and no network. What it prints will be sent to ${d.to}.\n${KEPT[d.kept!] ?? "What it changes cannot be put back: the folder is too large for a copy."}` },
  "run-command-free": { ask: "Run this command, not confined?", details: [["command", "Command"], ["folder", "Started in"], ["to", ""]],
    warn: () => "Be careful: it can read, change and delete everything you can, keys and passwords among them, and use the network. Nothing it does can be put back.",
    note: (d) => `You turned confinement off in Configure. What it prints will be sent to ${d.to}.` },
  "try-program": { ask: "Build and run this program to test it?", details: [["build", "Built by"], ["run", "Run by"], ["input", "Typed to it"], ["files", "Files it is given a copy of"], ["to", ""]],
    shows: { build: { none: "Nothing to build" }, run: { none: "Built only, not run" }, input: { none: "Nothing" } },
    note: (d) => `It is confined: it has a folder of its own with copies of these files, and reaches nothing else of yours and no network. Your files are not changed. What it prints will be sent to ${d.to}.` },
  "correct-program": { ask: "It did not work. Have it corrected, and try again?", details: [["ended", "What happened"], ["printed", "What it printed"], ["files", "Files that may be changed"], ["kept", ""], ["to", ""]],
    shows: { printed: { none: "Nothing" } }, only: { kept: ["days", "session"] },
    note: (d) => `${d.to} is asked to correct it. Yes lets these files be changed for that, and the program be built and run again, once. Each change is shown in the conversation.\n${KEPT[d.kept!]!}` },
  "go-on": { ask: "Let Angus go on?", details: [["done", "Things it has done for this request"]],
    note: () => "This allows none of what asks for your yes. Stop, in Angus's window, ends it at any moment." },
  "read-page": { ask: "Let Angus read this web page?", details: [["address", "Address, as it is sent"], ["to", ""]],
    warn: () => "Look at all of the address: every word of it is sent to that site, and it could carry something of yours there.",
    note: (d) => `OSSys fetches the page without your cookies, so as nobody signed in. The words on it will be given to ${d.to}.` },
  // (The page's own, of a window the user has pointed at: pointing.ts. No program can name it: it is not among the interface's kinds.)
  "show-window": { ask: "Show Angus this window?", details: [["title", "Window"], ["program", "Program"], ["text", "What it is given, all of it"], ["to", ""]],
    note: (d) => `This text, and nothing else of the window, will be given to ${d.to}.` },
  "show-window-picture": { ask: "Show Angus a picture of this window?", details: [["title", "Window"], ["program", "Program"], ["size", "What is sent"], ["to", ""]],
    warn: () => "OSSys cannot tell what is in a picture. Say no if there is a password, a key or anything else in it that is private.",
    note: (d) => `The picture you see here, and nothing else of the window or the screen, will be sent to ${d.to}. It was taken once: what the window shows later is not sent.` },
  // (The interface's own method, as it alone takes pictures: ADR 0185.)
  "show-picture": { ask: "Let Angus see this picture?", details: [["path", "File"], ["size", "What is sent"], ["to", ""]],
    note: (d) => `What you see here, and nothing else of the file, will be sent to ${d.to}: it was made smaller and drawn anew, so that no note of the place, the time or the camera is in it.` },
  // (Whatever is chosen in Configure: the words may be another program's, and so may be who reads the answer. ADR 0183.)
  "ask-model": { ask: "Send this question to a model?", details: [["question", "Question"], ["text", "What goes with it"], ["to", ""]], shows: { text: { none: "Nothing" } },
    note: (d) => `The command angus was started with this question. If you did not start it, say no: another program did, and it can read the answer.\nYes sends all that is shown here to ${d.to}, with your key.` },
  "clear-record": { ask: "Clear the record of what Angus did?", details: [], note: () => "Every line of it goes, and cannot be brought back. One line will say that it was cleared, and when." },
  "change-setting": { ask: "Change this setting?", details: [["setting", "Setting"], ["from", "From"], ["to", "To"]], note: () => "Put back, in the conversation, undoes this." },
};

/** What a yes covers beyond this once, where its asker is to keep it until it ends (ask-lasting, ADR 0179): the name of that, which the asker must have given, and the line that says it. */
interface Lasts { covers: string; says: string }
const path = (says: string) => (d: Record<string, string>): Lasts => ({ covers: d.path!, says });
const beneath = (folder: string): Lasts => ({ covers: `${folder}/`, says: `read everything in ${folder === "/home" ? "your home folder, /home," : folder} and the folders in it, which is then sent too. Never keys, nor names that begin with a dot` });
const site = (says: string) => (d: Record<string, string>): Lasts | null => {
  const at = addressOf(d.address!) ? new URL(d.address!) : null;
  return at && { covers: at.origin, says: `${says} of this site, ${at.host}. A long or unusual address there is asked about again` };
};
const kept = (d: Record<string, string>): Lasts | null => (d.later === "no" ? { covers: d.path!, says: "change this one file again. It is shown in the conversation each time" } : null);
const reading = (d: Record<string, string>): Lasts => {
  const folder = d.path!.slice(0, d.path!.lastIndexOf("/"));
  return /^\/[^/]+\/[^/]/.test(folder) && !d.path!.includes("/.") ? beneath(folder) : { covers: d.path!, says: "read this one file again" };
};
const LASTING: Record<string, (d: Record<string, string>) => Lasts | null> = {
  "read-file": reading, "show-picture": reading,
  "list-folder": (d) => (d.path === "/" ? null : d.path!.includes("/.") ? { covers: d.path!, says: "see the names in this one folder again" } : beneath(d.path!)),
  "read-page": site("read 20 more pages"), "open-address": site("open 20 more pages"),
  "look-at-windows": () => ({ covers: "all", says: "look at the list again" }), "arrange-windows": () => ({ covers: "all", says: "arrange your windows again, in any way" }),
  "close-window": (d) => ({ covers: d.program!, says: `close other windows of ${d.program}` }),
  "open-application": path("open this application again"), "start-application": path("open this application again"), "run-program": path("run this program again"),
  "open-document": path("open this document again"), "open-file": path("open this file with this program again"), "show-folder": path("show this folder again"),
  "change-file": kept, "make-file": kept,
  "change-setting": (d) => ({ covers: d.setting!, says: "change this one setting again, to any value" }),
  "run-command": (d) => ({ covers: d.command!, says: "run this very command in this folder again" }),
  "try-program": () => ({ covers: "try", says: "build and run programs to test them, each confined in a folder of its own" }),
  "correct-program": () => ({ covers: "correct", says: "correct programs it has written, and try them again, up to five times for one request" }),
};

/** Not seen, or not as they are: controls, spaces that are none, marks that turn text round, joiners, tags. */
const UNSEEN = /(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/gu;

/** Of a program tried: what has lines of its own, as below. */
const PARTS = new Set(["build", "run", "input", "files", "printed"]);

/** A detail as it is shown: its text and, apart, the codes in it. Only `steps`, `command`, `question`, `text` and `change` have lines of their own. */
export function shown(value: string, lines = false): { text: string; code: boolean }[] {
  const out: { text: string; code: boolean }[] = [];
  const push = (text: string, code: boolean) => { if (text) out.push({ text, code }); };
  let at = 0;
  for (const m of value.matchAll(UNSEEN)) {
    if (lines && m[0] === "\n") continue;
    push(value.slice(at, m.index), false);
    push(`[U+${m[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`, true);
    at = m.index + m[0].length;
  }
  push(value.slice(at), false);
  return out;
}

/** The address a yes opens, as the browser reads it, which is how it is shown: http or https, nobody's name or password in it. Null for any other. */
export function addressOf(value: string): string | null {
  try {
    const u = new URL(value);
    return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password ? u.href : null;
  } catch { return null; }
}

/** The words of a question, or null for one that cannot be asked: a kind or a detail not known, one missing, empty or too long, or a yes that is to cover other than what its line would say. `lasts`: that line. */
export function wordsOf(q: Question): { words: Words; details: Record<string, string>; lasts?: string } | null {
  const words = Object.hasOwn(KINDS, q.kind) ? KINDS[q.kind]! : null, details = Object.fromEntries(q.details);
  if (!words || q.details.length !== words.details.length || words.details.some(([name]) => !Object.hasOwn(details, name) || !details[name] || (Object.hasOwn(words.only ?? {}, name) && !words.only![name]!.includes(details[name]))) || q.details.some(([, v]) => v.length > MOST)) return null;
  if ((q.kind === "show-picture" || q.kind === "show-window-picture") !== !!q.pictures?.length) return null;
  if (q.kind === "open-address") {
    const href = addressOf(details.address!);
    if (!href) return null;
    details.address = href;
  }
  // (Fetched by the asker, and so only if what it will send is what is shown.)
  if (q.kind === "read-page" && addressOf(details.address!) !== details.address) return null;
  if (q.covers === undefined) return { words, details };
  const lasts = Object.hasOwn(LASTING, q.kind) ? LASTING[q.kind]!(details) : null;
  return lasts?.covers === q.covers ? { words, details, lasts: `Until Angus quits, yes also lets it ${lasts.says}.` } : null;
}

/** What may be in a list with one yes (ask-several, ADR 0189), as each is headed there: changes that nothing runs, and that Put back undoes. */
const LISTED: Record<string, string> = { "change-file": "Change a file", "make-file": "Make a file", "change-setting": "Change a setting" };

/** The changes of a list, or null for one that cannot be asked about at once: with another kind in it, one that something may run, a file or a setting twice, or more than can be judged. */
export function severalOf(q: Question): { head: string; words: Words; details: Record<string, string> }[] | null {
  const items = q.items ?? [];
  if (items.length < 2 || items.length > 12) return null;
  const all = items.map((i) => (Object.hasOwn(LISTED, i.kind) ? { head: LISTED[i.kind]!, what: wordsOf({ ...q, kind: i.kind, details: i.details, covers: undefined, pictures: undefined }) } : null));
  if (!all.every((i) => i?.what && (i.what.details.later ?? "no") === "no")) return null;
  const found = all.map((i) => ({ head: i!.head, words: i!.what!.words, details: i!.what!.details }));
  if (new Set(found.map((f) => (f.details.path ? `file ${f.details.path}` : `setting ${f.details.setting}`))).size !== found.length) return null;
  return found.reduce((n, f) => n + (f.details.change?.length ?? 0), 0) > MOST ? null : found;
}

const SHEET = `
:host { }
* { box-sizing: border-box; }
.box { display: flex; flex-direction: column; max-height: inherit; background: #fff; color: #000; border: 3px solid #b00020; border-radius: 6px; box-shadow: 0 0 0 1px #fff, 0 6px 30px rgba(0, 0, 0, .5); font: 15px/1.4 system-ui, "Segoe UI", Helvetica, Arial, sans-serif; overflow: hidden; }
header { flex: none; display: flex; align-items: center; gap: 8px; padding: 4px 6px 4px 10px; background: #b00020; color: #fff; font-weight: 600; font-size: 13px; }
header span { flex: 1; overflow-wrap: anywhere; }
header button { flex: none; width: 32px; height: 32px; border: 0; background: none; color: inherit; font: 20px/1 system-ui, sans-serif; cursor: pointer; }
.body { flex: 1 1 auto; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 12px 16px 6px; }
h2 { flex: 1 1 200px; margin: 0; font-size: 17px; line-height: 1.3; }
.label { font-size: 12px; color: #444; }
.value { margin: 1px 0 10px; padding: 6px 8px; border: 1px solid #999; border-radius: 3px; background: #f3f3f3; font: 14px/1.4 ui-monospace, "DejaVu Sans Mono", Menlo, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; unicode-bidi: isolate; direction: ltr; user-select: text; }
.line { padding: 0 2px 0 1.5ch; text-indent: -1.5ch; min-height: 1.4em; }
.goes { background: #ffdcd7; }
.comes { background: #d3f3d3; }
.where { color: #555; border-top: 1px solid #bbb; }
.lasts { margin: 0 0 10px; padding: 6px 8px; border-left: 4px solid #b00020; background: #fdeeee; font-weight: 600; overflow-wrap: anywhere; }
fieldset { margin: 0 0 14px; padding: 8px 12px 2px; border: 1px solid #999; border-radius: 4px; min-width: 0; }
fieldset.out > :not(.pick) { opacity: .45; }
.pick { display: flex; align-items: center; gap: 8px; min-height: 32px; margin-bottom: 6px; font-weight: 600; }
.pick input { width: 20px; height: 20px; margin: 0; flex: none; }
.picture { display: block; max-width: 100%; height: auto; margin: 0 auto 10px; border: 1px solid #999; }
.code { background: #ffd54a; border-radius: 2px; }
.note { margin: 0 0 10px; white-space: pre-line; }
.warn { font-weight: 600; color: #b00020; }
.more { flex: 1 1 100%; margin-top: -4px; font-size: 13px; color: #444; text-align: right; }
.more[hidden] { display: none; }
.ask { flex: none; display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: 10px; padding: 10px 16px; border-bottom: 1px solid #999; }
.ask button { min-width: 96px; min-height: 40px; padding: 4px 16px; border: 1px solid #333; border-radius: 4px; background: #eee; color: #000; font: inherit; cursor: pointer; }
.ask .no { background: #fff; border-width: 2px; font-weight: 600; }
.ask .yes[aria-disabled="true"] { opacity: .5; }
button:focus-visible { outline: 3px solid #1f5fbf; outline-offset: 2px; }
header button:focus-visible { outline-color: #fff; outline-offset: -4px; }
`;

/** The questions' box: one at a time. */
export class Consent {
  readonly #answer: (id: number, yes: boolean, also: boolean, chosen?: boolean[]) => void;
  #host: HTMLElement | null = null;
  #id = 0;
  #done: (() => void) | null = null;

  constructor(answer: (id: number, yes: boolean, also: boolean, chosen?: boolean[]) => void) { this.#answer = answer; }

  /** Takes a question from the screen. */
  withdraw(id: number): void { if (this.#host && this.#id === id) this.#close(); }

  #close(): void {
    this.#done?.();
    this.#done = null;
    this.#host?.remove();
    this.#host = null;
  }

  /** `take` takes the keyboard from another's window, and gives what puts it back. `answer`: who hears of it, if not the asker. */
  ask(q: Question, scale: number, take: () => () => void, answer = this.#answer): void {
    const several = q.items ? severalOf(q) : null;
    const what = several ? { words: { ask: `Make these ${several.length} changes?`, details: [], note: () => "Take the tick from any that is not to be made. Yes makes those that are ticked, and no other." } as Words, details: {} as Record<string, string>, lasts: undefined } : q.items ? null : wordsOf(q);
    if (this.#host || !what) return answer(q.id, false, false);
    const { words, details, lasts } = what;
    const host = document.createElement("ossys-consent"), s = host.style;
    s.setProperty("all", "initial", "important");
    for (const [k, v] of [["display", "block"], ["position", "fixed"], ["inset", "0"], ["margin", "auto"], ["width", `min(${several || details.change || details.command || details.run || details.printed || details.text || q.pictures ? 760 : 520}px, ${98 / scale}vw)`], ["height", "fit-content"], ["max-height", `${96 / scale}dvh`],
      ["visibility", "visible"], ["opacity", "1"], ["pointer-events", "auto"], ["z-index", "2147483647"], ["zoom", String(scale)]]) s.setProperty(k!, v!, "important");
    host.setAttribute("popover", "manual");
    host.setAttribute("role", "alertdialog");
    host.setAttribute("aria-label", words.ask);
    const shadow = host.attachShadow({ mode: "closed" });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(SHEET);
    shadow.adoptedStyleSheets = [sheet];

    const cross = element("button", "", { type: "button", "aria-label": "No" }, "\u00d7");
    const no = element("button", "no", { type: "button" }, "No"), yes = element("button", "yes", { type: "button", "aria-disabled": "true" }, "Yes");
    const body = element("div", "body", { tabindex: "0" });
    const draw = (into: HTMLElement, words: Words, details: Record<string, string>) => { for (const [name, label] of words.details) {
      if (name === "to" && !label || name === "later" || name === "kept") continue;
      const value = element("div", "value");
      // (Each line of a change is a box of its own, coloured by its first character, so that a long one, or one that begins with another's sign, is not taken for two.)
      const warning = name === "change" || name === "command" || name === "address" || name === "size" ? words.warn?.(details) : "";
      if (warning) into.append(element("p", "note warn", {}, warning));
      if (name === "change") {
        for (const line of details.change!.split("\n")) {
          const row = element("div", `line ${{ "-": "goes", "+": "comes", "@": "where" }[line[0] ?? ""] ?? ""}`.trim());
          for (const piece of shown(line)) row.append(piece.code ? element("span", "code", {}, piece.text) : piece.text);
          value.append(row);
        }
        into.append(element("div", "label", {}, label), value);
        continue;
      }
      for (const piece of shown(words.shows?.[name]?.[details[name]!] ?? details[name]!, name === "steps" || name === "command" || name === "text" || name === "question" || PARTS.has(name))) value.append(piece.code ? element("span", "code", {}, piece.text) : piece.text);
      if (label) into.append(element("div", "label", {}, label));
      into.append(value);
    } };
    draw(body, words, details);
    const ticks = (several ?? []).map((s, i) => {
      const tick = element("input", "", { type: "checkbox" });
      tick.checked = true;
      const item = element("fieldset", "", {}, element("label", "pick", {}, tick, `${i + 1}. ${s.head}`));
      draw(item, s.words, s.details);
      item.append(element("p", "note", {}, s.words.note(s.details)));
      tick.addEventListener("change", () => { item.classList.toggle("out", !tick.checked); look(); });
      body.append(item);
      return tick;
    });
    // (Drawn by the browser from the bytes themselves, as an address of the page's own that is given back when the box goes. None is a no.)
    const urls: string[] = [];
    let drawn = !q.pictures?.length;
    if (q.pictures?.length) {
      const imgs = q.pictures.map((p, i) => {
        const img = element("img", "picture", { alt: `Picture ${i + 1} of ${q.pictures!.length}, as it would be sent` });
        img.src = urls[urls.push(URL.createObjectURL(new Blob([p.slice()], { type: "image/jpeg" }))) - 1]!;
        body.append(img);
        return img;
      });
      void Promise.all(imgs.map((i) => i.decode())).then(() => { drawn = true; look(); }, () => { if (this.#host === host) { this.#close(); answer(q.id, false, false); } });
    }
    const note = words.note(Object.fromEntries(Object.entries(details).map(([k, v]) => [k, shown(v).map((p) => p.text).join("")])));
    if (note) body.append(element("p", "note", {}, note));
    // (First, where it is seen without scrolling.)
    if (lasts) body.prepend(element("p", "lasts", {}, shown(lasts).map((p) => p.text).join("")));
    // A command, a window's text or an address to be read is seen to its end before Yes can be pressed: a bad line at the foot of a long one would otherwise be agreed to unseen. So is a change to a file
    // that runs by itself. Any other change can be put back, and is not held up (the owner, 1 Jan 2027): that there is more is said beside Yes.
    const heldUp = !several && (!!details.command || !!details.text || !!q.pictures || q.kind === "read-page" || (!!details.change && !["no", "script", "other"].includes(details.later!)));
    const rest = element("div", "more", { hidden: "" }, heldUp ? "Scroll down to see all of it, then answer." : "There is more below.");
    let live = Infinity, seen = !heldUp, ended = false;
    const none = () => ticks.length > 0 && !ticks.some((t) => t.checked);
    const look = () => {
      if (drawn && body.scrollHeight - body.clientHeight - body.scrollTop <= 4) seen = ended = true;
      rest.hidden = ended;
      yes.setAttribute("aria-disabled", String(!seen || none() || performance.now() < live));
    };
    body.addEventListener("scroll", look);
    // (The asker by the kernel's name for it, as a window's mark says it.)
    shadow.append(element("div", "box", {}, element("header", "", {}, element("span", "", {}, `OSSys asks${q.task ? `, for ${shown(q.task).map((p) => p.text).join("")}` : ""}`), cross), element("div", "ask", {}, element("h2", "", {}, words.ask), no, yes, rest), body));

    const end = (said: boolean) => { const { id } = q; const chosen = several ? ticks.map((t) => said && t.checked) : undefined; this.#close(); answer(id, said, false, chosen); };
    let down = false;
    // (A browser's timer may end a little before its clock says so, as Firefox's does: Yes would then stay grey.)
    const awake = () => { const early = live - performance.now(); if (early > 0 && early < Infinity) setTimeout(awake, early + 1); else look(); };
    const settle = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", settle);
      live = performance.now() + SETTLE_MS;
      setTimeout(awake, SETTLE_MS);
    };
    document.addEventListener("visibilitychange", settle);
    no.addEventListener("click", (e) => { if (e.isTrusted && performance.now() >= live) end(false); });
    cross.addEventListener("click", (e) => { if (e.isTrusted) end(false); });
    // (A press begun before the box was live, or begun elsewhere, is not one of Yes.)
    yes.addEventListener("pointerdown", (e) => { down = e.isTrusted && seen && !none() && performance.now() >= live; });
    yes.addEventListener("click", (e) => {
      const pressed = e.isTrusted && seen && !none() && performance.now() >= live && (down || e.detail === 0);
      down = false;
      if (!pressed) return;
      // (Opened here, by the user's own press, so that the browser lets it be and what opens is what was shown.)
      if (q.kind === "open-address") window.open(addressOf(details.address!)!, "_blank", "noopener,noreferrer");
      end(true);
    });
    // Every key pressed in the box stays in it. (The desktop's own listener lets those for this element pass: keysIn.)
    let held = "", keyAt = -Infinity;
    host.addEventListener("keydown", (e) => {
      e.stopPropagation();
      const quiet = performance.now() - keyAt >= SETTLE_MS;
      if (e.key !== "Tab" && e.key !== "Shift") keyAt = performance.now();
      if (e.key === "Enter" && !quiet) e.preventDefault();
      else if (e.key === "Enter" || e.key === "Escape") { e.preventDefault(); if (e.isTrusted && !e.repeat && performance.now() >= live) end(false); }
      else if (e.key === "Tab") {
        const ring: HTMLElement[] = [no, yes, cross, body, ...ticks], i = ring.indexOf(shadow.activeElement as HTMLElement);
        e.preventDefault();
        ring[(i + (e.shiftKey ? ring.length - 1 : 1)) % ring.length]!.focus();
      } else if (e.key === " " && shadow.activeElement !== body) { if (!quiet || e.repeat || performance.now() < live) { e.preventDefault(); held = "early"; } else held = ""; }
    });
    host.addEventListener("keyup", (e) => { e.stopPropagation(); if (e.key === " " && held) { e.preventDefault(); held = ""; } });

    const before = document.activeElement as HTMLElement | null;
    const back = q.keyboard ? null : take();
    // (What fills the browser's screen after the box came would be above it.)
    const above = () => { try { host.hidePopover(); host.showPopover(); if (document.hasFocus()) no.focus({ preventScroll: true }); } catch { /* no top layer */ } };
    document.addEventListener("fullscreenchange", above);
    this.#host = host;
    this.#id = q.id;
    this.#done = () => {
      for (const url of urls) URL.revokeObjectURL(url);
      document.removeEventListener("visibilitychange", settle);
      document.removeEventListener("fullscreenchange", above);
      const mine = document.activeElement === host;
      back?.();
      if (mine && before?.isConnected) before.focus();
    };
    // (Nothing holds the pointer, nor the whole screen, from it: a canvas that had them asks again.)
    if (document.pointerLockElement) document.exitPointerLock();
    document.body.append(host);
    try { host.showPopover(); } catch { /* no top layer in this browser: above by its z-index */ }
    no.focus({ preventScroll: true });
    settle();
  }

  /** Whether a key is the box's, and no window's. */
  keysIn(event: Event): boolean { return this.#host !== null && event.target === this.#host; }
}
