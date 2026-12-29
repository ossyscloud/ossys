// The mark of whose a window is (ADR 0135): drawn by the page on every window's frame from what the Wimp module knows
// of the window's owner (the kernel's task name, which personality's program it is and whether the kernel confines it, whether it is the
// system's), never from anything the program supplies, and out of every theme's reach.
//
// Each mark is an element of its own, `ossys-owner`, whose own box is held by declarations in its style attribute made
// important after `all: initial` (a style sheet's rule, whatever its selector, never outweighs those), and whose
// contents are in a closed shadow root with a sheet of the page's own (no rule of the document's reaches inside, and
// nothing is inherited, the host being `initial` throughout). A theme can still hide what holds a mark (the title bar,
// the window): the cleaner (theme.ts) refuses what would single some windows out, and the page tries every theme on
// probe windows before keeping it (`marksSurvive`). Colours are the page's, never a theme's variables.

/** What the page knows of a window's owner (`window-owner`, from the Wimp module; or the page's own windows). */
export interface Owner {
  /** The kernel's name for the owner's task (a module's title; "OSSys" for the page's own windows). */
  task: string;
  /** The label of the personality whose program it is (the kernel's record), or "" for a native program. */
  personality: string;
  /** The kernel holds it to its personality's reach (the user's tick in Configure > System, ADR 0138). */
  confined: boolean;
  /** A module, the page, or a program a grant covers in the system image (the kernel's record of what it loaded). */
  system: boolean;
  /** It asks for a password, key, token or passphrase (a field that shows nothing of what is typed), or for leave. */
  secret: boolean;
}

/** Where a mark goes: in the title bar's flow (`bar`), at the top left corner of a window with none (`corner`), the frame of a system window asking a secret (`ring`), or the screen's corner over a window that fills it (`screen`, ADR 0172). */
type Place = "bar" | "corner" | "ring" | "screen";

const SHEET = `
:host { }
.mark { display: inline-flex; align-items: center; gap: 4px; height: 16px; box-sizing: border-box; font: 600 11px/16px system-ui, "Segoe UI", Helvetica, Arial, sans-serif; white-space: nowrap; cursor: default; }
.dot { flex: none; width: 10px; height: 10px; border-radius: 50%; box-sizing: border-box; border: 1px solid #fff; box-shadow: 0 0 0 1px #000; }
.program .dot { background: #707070; }
.confined .dot { background: #d27a00; }
.system .dot { background: #1f5fbf; }
.label { display: none; position: absolute; left: 0; top: 50%; transform: translateY(-50%); z-index: 1; padding: 1px 7px 1px 4px; border: 1px solid #000; border-radius: 9px; background: #ffffe0; color: #000; box-shadow: 2px 2px 0 rgba(0, 0, 0, .35); }
.label .dot { margin-right: 4px; vertical-align: -1px; display: inline-block; }
:host(:hover) .label, :host([data-open]) .label { display: block; }
.secret { padding: 0 7px 0 4px; border: 1px solid #000; border-radius: 9px; background: #b00020; color: #fff; }
.secret svg { flex: none; width: 10px; height: 12px; }
.secret .who { display: none; }
:host(:hover) .secret .who, :host([data-open]) .secret .who { display: inline; }
.screen { min-width: 16px; justify-content: center; }
.screen.finger { min-width: 36px; height: 36px; }
.screen .label { top: 0; transform: none; width: max-content; max-width: calc(100vw - 24px); white-space: normal; }
.screen.finger .label { padding: 8px 12px 8px 6px; }
.ring { position: absolute; inset: 0; box-sizing: border-box; border: 3px solid #b00020; outline: 1px solid #fff; outline-offset: -4px; pointer-events: none; }
`;

let sheet: CSSStyleSheet | null = null;
const shadows = new WeakMap<HTMLElement, ShadowRoot>(), places = new WeakMap<Element, Place>();

/** Holds a host's own box against every style sheet: `all: initial`, then the place's own, all important. */
function lock(host: HTMLElement, place: Place): void {
  const s = host.style;
  s.setProperty("all", "initial", "important");
  // (Hidden with its window: never shown for one that is not.)
  s.setProperty("visibility", "inherit", "important");
  s.setProperty("z-index", "2147483647", "important");
  s.setProperty("box-sizing", "border-box", "important");
  if (place === "bar") {
    s.setProperty("display", "inline-block", "important");
    s.setProperty("position", "relative", "important");
    s.setProperty("flex", "none", "important");
    s.setProperty("align-self", "center", "important");
    s.setProperty("order", "0", "important");
    s.setProperty("margin", "0 3px", "important");
    s.setProperty("pointer-events", "auto", "important");
  } else if (place === "corner" || place === "screen") {
    // (Off the screen's very edge, where a program that scrolls by it has the pointer.)
    const at = place === "corner" ? "2px" : "4px";
    s.setProperty("display", "block", "important");
    s.setProperty("position", place === "corner" ? "absolute" : "fixed", "important");
    s.setProperty("left", at, "important");
    s.setProperty("top", at, "important");
    s.setProperty("pointer-events", "auto", "important");
  } else {
    s.setProperty("display", "block", "important");
    s.setProperty("position", "absolute", "important");
    s.setProperty("inset", "-3px", "important");
    s.setProperty("pointer-events", "none", "important");
  }
}

/** A mark's host, empty until `drawOwner` (an unknown owner shows a grey dot). */
export function ownerHost(place: Place): HTMLElement {
  const host = document.createElement("ossys-owner");
  lock(host, place);
  const shadow = host.attachShadow({ mode: "closed" });
  if (!sheet) { sheet = new CSSStyleSheet(); sheet.replaceSync(SHEET); }
  shadow.adoptedStyleSheets = [sheet];
  shadows.set(host, shadow);
  places.set(host, place);
  drawOwner(host, null);
  return host;
}

/** The words a mark says of an owner, also given to the window switcher and to readers. */
export function ownerWords(o: Owner | null): string {
  if (!o) return "whose window is not yet known";
  if (o.system) return o.task === "OSSys" ? "OSSys itself" : `OSSys: ${o.task}`;
  // (A personality's programs carry its label whether or not they are confined, ADR 0138; confinement, the exception, is said.)
  const who = o.personality ? `${o.task || "a program"} (${o.personality})` : o.task || "a program";
  return o.confined ? `${who}, confined` : `${who}, a program of yours`;
}

const SVG = "http://www.w3.org/2000/svg";
/** A padlock of our own drawing, 10 by 12. */
function padlock(): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 10 12");
  svg.setAttribute("aria-hidden", "true");
  const shackle = document.createElementNS(SVG, "path");
  shackle.setAttribute("d", "M2.5 5.5V3.5a2.5 2.5 0 0 1 5 0v2");
  shackle.setAttribute("fill", "none");
  shackle.setAttribute("stroke", "#fff");
  shackle.setAttribute("stroke-width", "1.4");
  const body = document.createElementNS(SVG, "rect");
  for (const [k, v] of [["x", "0.5"], ["y", "5.5"], ["width", "9"], ["height", "6"], ["rx", "1"], ["fill", "#fff"]]) body.setAttribute(k!, v!);
  svg.append(shackle, body);
  return svg;
}

/** Draws (again) what a mark says: its owner, for a ring the frame alone, and for the screen's how to leave (`finger`: by one). */
export function drawOwner(host: HTMLElement, o: Owner | null, finger = false): void {
  const shadow = shadows.get(host);
  if (!shadow) return;
  if (places.get(host) === "ring") {
    if (!shadow.firstChild) { const ring = document.createElement("div"); ring.className = "ring"; shadow.append(ring); }
    return;
  }
  const screen = places.get(host) === "screen";
  const words = screen ? `${ownerWords(o)}, fills the screen. ${finger ? "Tap here" : "Hold Esc, or press here,"} to leave full screen` : ownerWords(o);
  const mark = document.createElement("span");
  if (o?.system && o.secret && !screen) {
    mark.className = "mark secret";
    const who = document.createElement("span");
    who.className = "who";
    who.textContent = `: ${o.task}`;
    mark.append(padlock(), document.createTextNode("OSSys asks"), who);
    host.title = `${words}: the system asks you this, and no program can draw this mark`;
  } else {
    mark.className = `mark ${!o ? "program" : o.system ? "system" : o.confined ? "confined" : "program"}${screen ? " screen" : ""}${screen && finger ? " finger" : ""}`;
    const dot = document.createElement("span"), label = document.createElement("span");
    dot.className = "dot";
    label.className = "label";
    label.append(dot.cloneNode(), document.createTextNode(words));
    mark.append(dot, label);
    if (!screen) host.title = words;
  }
  host.setAttribute("role", screen ? "button" : "note");
  host.setAttribute("aria-label", screen ? words : `Window of ${words}`);
  shadow.replaceChildren(mark);
}

/** Whether a host is a ring (the frame a system window asking a secret has). */
export const isRing = (host: Element): boolean => places.get(host) === "ring";

/** The page's own layers, which may lie over the windows. */
const LAYERS = ".menu, #notices, #notice-history, #switcher, #busy, #signed-out, #saving, #sessions";

/**
 * Whether marks can be seen under the theme in effect: probe windows of each kind, with a title bar as every window has,
 * and each class a program can give one, are made at the top left of the windows' room above everything, measured and
 * taken away in the same task (never painted). A mark must be there, of its size, seen (not under anything, nor
 * hidden by what holds it), and so must the ring of a window asking a secret. `scale` is the page's own zoom (Configure's
 * Zoom, `display.scale`), by which the mark is drawn smaller or larger with everything else; never a theme's.
 */
export function marksSurvive(room: HTMLElement, scale = 1): string | null | undefined {
  // (Nothing can be measured while the desktop is not shown: undefined, to be tried when it is.)
  if (room.getBoundingClientRect().width === 0) return undefined;
  const kinds = ["box", "form", "canvas", "text", "icons", "table", "document", "terminal", "save"];
  const classes = ["", "focused", "stays", "fixed", "fit", "barred", "confined", "with-toolbar", "has-status", "ask-open"];
  const probes: [HTMLElement, HTMLElement, HTMLElement, string][] = [];
  for (const kind of kinds) for (const cls of kind === "form" || kind === "canvas" ? classes : ["", "focused"]) {
    const win = document.createElement("section");
    win.className = `window ${cls}`.trim();
    win.dataset.kind = kind;
    win.setAttribute("aria-hidden", "true");
    for (const [k, v] of [["position", "absolute"], ["left", "8px"], ["top", "8px"], ["z-index", "2147483647"], ["width", "320px"]]) win.style.setProperty(k!, v!, "important");
    const bar = document.createElement("header");
    bar.className = "titlebar";
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = "Probe";
    const host = ownerHost("bar"), ring = ownerHost("ring");
    bar.append(host, title);
    const content = document.createElement("div");
    content.className = "content";
    content.style.setProperty("height", "40px");
    win.append(bar, content, ring);
    probes.push([win, host, ring, `${kind}${cls ? `.${cls}` : ""}`]);
  }
  for (const [win] of probes) room.append(win);
  let failed: string | null = null;
  try {
    for (const [win, host, ring, what] of probes) {
      for (const [other] of probes) other.style.setProperty("display", other === win ? "grid" : "none", "important");
      const r = host.getBoundingClientRect(), g = ring.getBoundingClientRect(), w = win.getBoundingClientRect();
      const seen = (el: HTMLElement) => (el as HTMLElement & { checkVisibility?(o: object): boolean }).checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ?? true;
      // (Looked for beneath the page's own layers, a menu left open or the card of suspended sessions, which covers the
      // desktop at the start: they say nothing of the theme.)
      const atTop = document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2).find((el) => win.contains(el) || !el.closest(LAYERS));
      if (r.width < 8 * scale || r.height < 8 * scale || !seen(host) || atTop !== host) { failed = `a ${what} window's mark`; break; }
      if (g.width < w.width || g.height < w.height || !seen(ring)) { failed = `a ${what} window's frame`; break; }
    }
  } finally {
    for (const [win] of probes) win.remove();
  }
  return failed;
}
