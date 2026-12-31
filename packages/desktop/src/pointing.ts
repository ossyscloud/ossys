// The user points at a window for Angus to read (ossys:desktop/consent `point`, ADR 0176). Loaded when that is first asked.
//
// Who asks names no window and is told of none: the user presses one, or chooses it from the list (for a phone, where one
// window hides the rest, and for the keyboard). Its text is taken here, once; the page's own question (consent.ts) shows all
// of it, and only a yes sends that same text on. What asks for a password is refused in words. Of a window that its program draws
// itself there is no text: a picture of it is taken instead (window-picture.ts, ADR 0190), shown and agreed to in the same way.
//
// Held against programs as the question is: an element in the browser's top layer, its contents in a closed shadow root,
// real presses only, and none in its first half second.
import type { TerminalView } from "./console.ts";
import type { Consent } from "./consent.ts";
import { shown } from "./consent.ts";
import { element } from "./dom.ts";
import type { Owner } from "./owner-mark.ts";
import { jpegOf, take as takePicture } from "./window-picture.ts";

/** A window that could be pointed at. */
export interface Shown { id: number; el: HTMLElement; content: HTMLElement; terminal: TerminalView | null; reader: HTMLIFrameElement | null; site: boolean; owner: Owner | null }
export interface WindowText { title: string; program: string; text: string; cut: boolean; picture?: Uint8Array }
interface Asked { id: number; task: string; to: string; most: number; own: number[]; /** Whether a picture can be given; undefined: none is asked for. */ sight?: string }

const SETTLE_MS = 500;
/** As many characters as the question shows (consent.ts, `MOST`). */
const MOST = 20_000;

/** A form's or a box's words: each label with what its control holds, and its buttons' names. */
export function formText(root: Element): string {
  const lines: string[] = [];
  const say = (s: string | null | undefined) => { const t = (s ?? "").replace(/\s+/g, " ").trim(); if (t) lines.push(t); };
  const visit = (el: Element): void => {
    if (el.matches("label")) {
      const c = el.querySelector<HTMLInputElement | HTMLSelectElement | HTMLOutputElement>("input, select, output"), name = [...el.childNodes].filter((n) => n !== c && !(n as Element).contains?.(c)).map((n) => n.textContent).join(" ");
      if (c instanceof HTMLInputElement && (c.type === "checkbox" || c.type === "radio")) return say(`[${c.checked ? "x" : " "}] ${name}`);
      return say(`${name}: ${c?.value ?? ""}`);
    }
    if (el.matches("button")) return say(`[${el.textContent}]`);
    if (el.matches("input, select, textarea")) return say((el as HTMLInputElement).value);
    if (!el.childElementCount) return say(el.textContent);
    for (const child of el.children) visit(child);
  };
  visit(root);
  return lines.join("\n");
}

/** Why a window of either kind is never given, or null. */
export function barred(w: Shown): { no: string } | null {
  const secret = (root: ParentNode | null) => !!root?.querySelector('input[type="password"]');
  if (w.owner?.secret || secret(w.el) || secret(w.reader?.contentDocument ?? null)) return { no: "That window asks for a password or a key, so it is never read." };
  if (w.site) return { no: "That window shows a page of another site, which OSSys itself cannot see into." };
  return null;
}

/** Why there is no picture of a window its program draws itself (consent.wit, `sight`). */
const SIGHTLESS: Record<string, string> = {
  "takes-none": "That program draws its window itself, so Angus could only be shown a picture of it, and the model that answers takes none. Copy the words in it and paste them instead, or choose another model in Configure.",
  "unknown": "That program draws its window itself, so Angus could only be shown a picture of it, and whether the model that answers takes pictures could not be found out. Copy the words in it and paste them instead.",
  "no-room": "That program draws its window itself, so Angus could only be shown a picture of it, and there is no room left for one.",
  "over-limit": "That program draws its window itself, so Angus could only be shown a picture of it, and that could go over today's limit, which is in Configure, Angus.",
};

/** The text a window shows, or (`no`) why it is not given. */
export function textOf(w: Shown, most: number): { text: string; cut: boolean } | { no: string } {
  const kind = w.el.dataset.kind, inside = w.reader?.contentDocument ?? null;
  const never = barred(w);
  if (never) return never;
  const kept = () => w.el.querySelector(":scope > .window-text")?.textContent ?? "";
  let all: string;
  if (w.terminal) all = w.terminal.text();
  else if (kind === "text") all = w.content.querySelector("textarea")?.value ?? "";
  // (What is not on the screen now, a tab behind another, has no layout to be read by: its text as it was set.)
  else if (kind === "document") all = [w.el.offsetParent && inside?.body ? inside.body.innerText : kept(), ...[...inside?.querySelectorAll("textarea") ?? []].map((a) => a.value)].join("\n");
  else if (kind === "icons" || kind === "table") all = kept();
  else if (kind === "form" || kind === "box" || kind === "save") all = formText(w.content);
  else return { no: "That program draws its window itself, so OSSys does not know the words in it. Copy them and paste them instead." };
  // (What is shown is what is given, so nothing in it that would be shown as a code for no reason.)
  all = all.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").replace(/\u00a0/g, " ").trimEnd();
  if (!all.trim()) return { no: "There are no words in that window." };
  if (all.includes("PRIVATE KEY")) return { no: "There is a private key in that window, and Angus is never given one." };
  const cut = all.length > most;
  return { text: (!cut ? all : w.terminal ? all.slice(-most) : all.slice(0, most)).toWellFormed(), cut };
}

const SHEET = `
* { box-sizing: border-box; }
.over { position: absolute; inset: 0; background: rgba(0, 0, 0, .12); cursor: crosshair; touch-action: none; }
.mark { position: absolute; border: 4px solid #b00020; background: rgba(176, 0, 32, .12); pointer-events: none; }
.mark[hidden] { display: none; }
.panel { position: absolute; left: 50%; bottom: 12px; transform: translateX(-50%); width: min(560px, 96%); max-height: 46%; display: flex; flex-direction: column; background: #fff; color: #000; border: 3px solid #b00020; border-radius: 6px; box-shadow: 0 0 0 1px #fff, 0 6px 30px rgba(0, 0, 0, .5); font: 15px/1.4 system-ui, "Segoe UI", Helvetica, Arial, sans-serif; }
header { padding: 4px 10px; background: #b00020; color: #fff; font-weight: 600; font-size: 13px; }
h2 { margin: 8px 14px 0; font-size: 17px; }
p { margin: 2px 14px 6px; }
.why { color: #b00020; font-weight: 600; }
.why:empty { display: none; }
.list { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 2px 14px; }
button { font: inherit; color: #000; cursor: pointer; border: 1px solid #333; border-radius: 4px; background: #eee; min-height: 40px; }
.list button { display: block; width: 100%; margin: 0 0 5px; padding: 4px 10px; text-align: left; overflow-wrap: anywhere; }
.list small { color: #444; }
.none { align-self: flex-end; margin: 6px 14px 12px; padding: 4px 16px; background: #fff; border-width: 2px; font-weight: 600; }
button:focus-visible { outline: 3px solid #1f5fbf; outline-offset: -1px; }
`;

export class Pointing {
  readonly #consent: Consent;
  readonly #windows: () => Shown[];
  readonly #answer: (id: number, window: WindowText | null) => void;
  #host: HTMLElement | null = null;
  #id = 0;
  #done: (() => void) | null = null;

  constructor(consent: Consent, windows: () => Shown[], answer: (id: number, window: WindowText | null) => void) { this.#consent = consent; this.#windows = windows; this.#answer = answer; }

  /** Whether a key is this's, and no window's. */
  keysIn(event: Event): boolean { return this.#host !== null && event.target === this.#host; }

  withdraw(id: number): void { if (this.#id === id) this.#close(); }

  #close(): void {
    this.#host?.remove();
    this.#host = null;
    this.#done?.();
    this.#done = null;
  }

  ask(q: Asked, scale: number, take: () => () => void): void {
    if (this.#host) return this.#answer(q.id, null);
    const host = document.createElement("ossys-pointing"), s = host.style;
    s.setProperty("all", "initial", "important");
    for (const [k, v] of [["display", "block"], ["position", "fixed"], ["inset", "0"], ["margin", "0"], ["width", "auto"], ["height", "auto"], ["max-width", "none"], ["max-height", "none"], ["visibility", "visible"], ["opacity", "1"],
      ["pointer-events", "auto"], ["z-index", "2147483647"]]) s.setProperty(k!, v!, "important");
    host.setAttribute("popover", "manual");
    host.setAttribute("role", "dialog");
    host.setAttribute("aria-label", "Point at a window");
    const shadow = host.attachShadow({ mode: "closed" }), sheet = new CSSStyleSheet(), plain = (t: string) => shown(t).map((p) => p.text).join("");
    sheet.replaceSync(SHEET);
    shadow.adoptedStyleSheets = [sheet];
    const windows = () => this.#windows().filter((w) => !q.own.includes(w.id)), titled = (w: Shown) => w.el.querySelector(".title")?.textContent || "(no title)";
    const mark = element("div", "mark", { hidden: "" }), over = element("div", "over"), why = element("p", "why", { role: "alert" }), none = element("button", "none", { type: "button" }, "None of them");
    const list = element("div", "list"), panel = element("div", "panel", {}, element("header", "", {}, `OSSys asks${q.task ? `, for ${plain(q.task)}` : ""}`),
      element("h2", "", {}, "Point at the window Angus is to read"), element("p", "", {}, "Press it, or choose it here. You are shown what Angus would be given before it is."), why, list, none);
    panel.style.zoom = String(scale);
    let live = Infinity;
    const ready = (e: Event) => e.isTrusted && performance.now() >= live;
    const around = (w: Shown | null) => {
      const r = w?.el.getBoundingClientRect();
      mark.hidden = !r?.width;
      if (r) for (const [k, v] of [["left", r.left], ["top", r.top], ["width", r.width], ["height", r.height]] as const) mark.style.setProperty(k, `${v}px`);
    };
    const under = (e: MouseEvent): Shown | null => {
      const el = document.elementsFromPoint(e.clientX, e.clientY).find((x) => x !== host)?.closest<HTMLElement>(".window");
      return windows().find((w) => w.el === el) ?? null;
    };
    const choose = (w: Shown | null) => {
      if (!w) { why.textContent = "There is no window there that can be read. (Angus's own cannot be.)"; return; }
      if (w.el.dataset.kind === "canvas" && q.sight !== undefined) return void picture(w);
      const got = textOf(w, Math.min(q.most, MOST));
      if ("no" in got) { why.textContent = got.no; return; }
      question({ ...called(w), ...got }, "show-window", [["text", got.text]]);
    };
    const called = (w: Shown) => ({ title: titled(w).slice(0, 300).toWellFormed(), program: w.owner?.task || "a program" });
    /** A window that draws itself: refused before anything is taken, or taken at once, as it is at the press, and then made ready to be sent. */
    const picture = async (w: Shown) => {
      const got = barred(w) ?? (q.sight === "takes" ? takePicture(w.content) : { no: SIGHTLESS[q.sight!] ?? SIGHTLESS.unknown! });
      if ("no" in got) { why.textContent = got.no; return; }
      const name = called(w);
      live = Infinity;
      const made = await jpegOf(got).catch(() => null);
      // (Taken back meanwhile, or None of them pressed.)
      if (this.#host !== host) return;
      live = 0;
      if (!made) { why.textContent = "No picture could be made of that window."; return; }
      question({ ...name, text: "", cut: false, picture: made.bytes }, "show-window-picture", [["size", `${made.width.toLocaleString("en-GB")} by ${made.height.toLocaleString("en-GB")} pixels, ${Math.ceil(made.bytes.length / 1000)} KB`]], [made.bytes]);
    };
    const question = (window: WindowText, kind: string, more: [string, string][], pictures?: Uint8Array[]) => {
      this.#host?.remove();
      this.#host = null;
      const back = this.#done;
      this.#done = null;
      // (The keyboard goes back once the question is answered or taken back; or now, if it could not be asked.)
      let asked = false;
      this.#consent.ask({ id: q.id, task: q.task, kind, details: [["title", window.title], ["program", window.program], ...more, ["to", q.to]], ...(pictures && { pictures }), also: false, keyboard: false }, scale, () => { asked = true; return () => back?.(); },
        (id, yes) => this.#answer(id, yes ? window : null));
      if (!asked) back?.();
    };
    const end = () => { this.#close(); this.#answer(q.id, null); };
    list.append(...windows().map((w) => {
      const b = element("button", "", { type: "button" }, plain(titled(w).slice(0, 200)), " ", element("small", "", {}, plain(w.owner?.task ?? "")));
      b.addEventListener("click", (e) => { if (ready(e)) choose(w); });
      for (const on of ["focus", "pointerenter"]) b.addEventListener(on, () => around(w));
      return b;
    }));
    let down: Shown | null = null;
    over.addEventListener("pointermove", (e) => around(under(e)));
    over.addEventListener("pointerdown", (e) => { e.preventDefault(); down = ready(e) && e.button === 0 ? under(e) : null; around(down); });
    over.addEventListener("click", (e) => { const w = under(e); if (ready(e) && (w === null || w.el === down?.el)) choose(w); });
    over.addEventListener("contextmenu", (e) => e.preventDefault());
    none.addEventListener("click", (e) => { if (e.isTrusted) end(); });
    host.addEventListener("keydown", (e) => {
      e.stopPropagation();
      const ring = [...list.querySelectorAll("button"), none], i = ring.indexOf(shadow.activeElement as HTMLButtonElement), by = e.key === "ArrowDown" || (e.key === "Tab" && !e.shiftKey) ? 1 : e.key === "ArrowUp" || e.key === "Tab" ? -1 : 0;
      if (e.key === "Escape") { e.preventDefault(); if (e.isTrusted) end(); }
      else if (by) { e.preventDefault(); ring[(i + by + ring.length) % ring.length]!.focus(); }
      // (A key held since before is no choice.)
      else if (e.repeat) e.preventDefault();
    });
    host.addEventListener("keyup", (e) => e.stopPropagation());
    shadow.append(over, mark, panel);
    const above = () => { try { host.hidePopover(); host.showPopover(); } catch { /* no top layer */ } };
    document.addEventListener("fullscreenchange", above);
    const back = take();
    this.#done = () => { document.removeEventListener("fullscreenchange", above); back(); };
    this.#host = host;
    this.#id = q.id;
    if (document.pointerLockElement) document.exitPointerLock();
    document.body.append(host);
    try { host.showPopover(); } catch { /* above by its z-index */ }
    none.focus({ preventScroll: true });
    live = performance.now() + SETTLE_MS;
  }
}
