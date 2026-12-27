// Forms of placed controls (create-form-with: what a window template becomes), and
// their edit mode. The controls themselves are made by the desktop as a form's are (`make`), so a
// placed form is drawn, focused and read by a screen reader as any form is. Each control sits in a
// "gadget": in an absolute form a box placed where the owner said; in an auto form the control's
// own element, in rows.
import type { FormControl, FormLayout } from "@ossys/kernel";
import { element } from "./dom.ts";

/** One control's place as edit mode reports it: name, x, y, width, height. */
export type Geometry = [string, number, number, number, number];

/** The text edit mode lets the user change in place (desktop 0.22.0): a field's or a number's value, none for a choice, sprite or slider, else the label. */
function editableText(c: FormControl): string | undefined {
  if (c.kind === "field" || c.kind === "number") return c.value;
  if (c.kind === "choice" || c.kind === "sprite" || c.kind === "slider") return undefined;
  return c.label;
}

/** Marks an element as a control's gadget: its name, help and the text edit mode may change. */
function mark(g: HTMLElement, c: FormControl): HTMLElement {
  g.classList.add("gadget");
  g.dataset.gadget = c.name;
  if (c.place?.help) g.dataset.help = c.place.help;
  const text = editableText(c);
  if (text !== undefined) g.dataset.text = text;
  else delete g.dataset.text;
  return g;
}

/** What each control was made as (by name): in an absolute form the element inside its gadget, in an auto form the gadget itself. */
export type Made = Map<string, { c: FormControl; el: HTMLElement }>;

/** Sets out a placed form: the body (and, in an auto form, its row of buttons), and what each control was made as. */
export function layoutForm(controls: FormControl[], layout: FormLayout, make: (c: FormControl) => HTMLElement): { body: HTMLElement; buttons: HTMLElement | null; made: Made } {
  const body = document.createElement("div");
  const made: Made = new Map();
  let fallback: HTMLElement | null = null as HTMLElement | null;
  if (layout.absolute) {
    body.className = "form-body placed";
    let [width, height] = [0, 0];
    for (const c of controls) {
      const p = c.place ?? { x: 0, y: 0, width: 0, height: 0 };
      const g = mark(document.createElement("div"), c);
      g.dataset.kind = c.kind;
      g.style.left = `${p.x}px`;
      g.style.top = `${p.y}px`;
      g.style.width = `${Math.max(1, p.width)}px`;
      g.style.height = `${Math.max(1, p.height)}px`;
      const el = c.kind === "label-box" ? labelBox(c.label) : make(c);
      g.append(el);
      made.set(c.name, { c, el });
      // The default action (Return): the button whose value says so, if any.
      if (c.kind === "button" && c.value === "default") fallback = el;
      body.append(g);
      [width, height] = [Math.max(width, p.x + p.width), Math.max(height, p.y + p.height)];
    }
    if (fallback) fallback.classList.add("default");
    body.style.width = `${layout.width || width}px`;
    body.style.height = `${layout.height || height}px`;
    return { body, buttons: null, made };
  }
  body.className = "form-body";
  const buttons = document.createElement("div");
  buttons.className = "buttons";
  let last: HTMLElement | null = null;
  for (const c of controls) {
    const g = mark(make(c), c);
    made.set(c.name, { c, el: g });
    if (c.kind === "button") { buttons.append(g); continue; }
    if (c.place?.nextTo && last) {
      // On the same row as the one before: the two (or more) share a row.
      let row = last.parentElement;
      if (!row?.classList.contains("form-row")) {
        row = document.createElement("div");
        row.className = "form-row";
        last.replaceWith(row);
        row.append(last);
      }
      row.append(g);
    } else body.append(g);
    if (c.place?.width) g.style.flex = `${c.place.width} 1 0`;
    last = g;
  }
  return { body, buttons, made };
}

/**
 * One control of a placed form made again where it is (update-controls, desktop 0.23.0): its kind, label, value and
 * options as `c` has them, its place, group and help as `was` had them. Returns what it was made as.
 */
export function remakeControl(was: { c: FormControl; el: HTMLElement }, c: FormControl, absolute: boolean, make: (c: FormControl) => HTMLElement): HTMLElement {
  if (absolute) {
    const el = c.kind === "label-box" ? labelBox(c.label) : make(c);
    if (c.kind === "button" && c.value === "default") el.classList.add("default");
    const g = was.el.parentElement;
    if (g) { g.dataset.kind = c.kind; mark(g, c); }
    was.el.replaceWith(el);
    return el;
  }
  const g = mark(make(c), c);
  for (const keep of ["selected"]) if (was.el.classList.contains(keep)) g.classList.add(keep);
  g.style.flex = was.el.style.flex;
  was.el.replaceWith(g);
  return g;
}

/**
 * Keeps a field or number to what may be typed into it (form-options' validation, desktop 0.24.0):
 * characters outside `allow` (single characters and ranges, "0-9a-f"; a "-" first or last is itself) are taken out as
 * they come, typed or pasted, and the text is kept to `most` characters (0: any number). Added before the listener that
 * tells the owner, so that the owner hears only what was kept.
 */
export function keepTo(input: HTMLInputElement, allow: string, most: number): void {
  const ranges: [number, number][] = [];
  const cs = [...allow];
  for (let i = 0; i < cs.length; i++) {
    const a = cs[i]!.codePointAt(0)!;
    if (i + 2 < cs.length && cs[i + 1] === "-") {
      const b = cs[i + 2]!.codePointAt(0)!;
      ranges.push([Math.min(a, b), Math.max(a, b)]);
      i += 2;
    } else ranges.push([a, a]);
  }
  const ok = (ch: string) => ranges.length === 0 || ranges.some(([a, b]) => ch.codePointAt(0)! >= a && ch.codePointAt(0)! <= b);
  if (most > 0) input.maxLength = most;
  input.addEventListener("input", (event) => {
    if ((event as InputEvent).isComposing) return;
    const was = input.value, caret = input.selectionStart ?? was.length;
    const keep = (text: string) => [...text].filter(ok);
    const kept = keep(was).slice(0, most > 0 ? most : undefined).join("");
    if (kept === was) return;
    input.value = kept;
    const at = Math.min(keep(was.slice(0, caret)).length, kept.length);
    input.setSelectionRange(at, at);
  });
}

/** A label box: a bordered frame with a title, behind the controls placed in it. */
function labelBox(title: string): HTMLElement {
  const box = document.createElement("fieldset");
  box.className = "label-box";
  const legend = document.createElement("legend");
  legend.textContent = title;
  box.append(legend);
  return box;
}

/**
 * A form's edit mode (window.edit-controls), as the icon bar has one: the controls stop working; a
 * click selects one (Ctrl-click adds); in an absolute form the selection is dragged, the one selected
 * resized by its grip, or moved with the arrow keys, snapped to the grid; a double-click edits a control's
 * text in place (Return or a click elsewhere keeps it, Escape does not). Each is reported; the owner
 * decides, and sets the form again (the selection is kept by name). An absolute form shows its grid (2 or
 * more) as dots, and function keys and keys with Ctrl go to the owner (desktop 0.23.0).
 */
export class FormEdit {
  on = false;
  grid = 1;
  readonly selected = new Set<string>();
  readonly #el: HTMLElement;
  readonly #report: (why: number, controls: Geometry[], text?: string) => void;
  readonly #scale: () => number;
  readonly #keyOut: (key: string) => void;
  /** The last press on a control, to know a double-click by (the pointer-downs are the page's own here). */
  #last = { name: "", at: 0, x: 0, y: 0 };
  /** The text being edited in place, and how to end it (keeping it or not). */
  #typing: { input: HTMLInputElement; end: (keep: boolean) => void } | null = null;

  constructor(el: HTMLElement, report: (why: number, controls: Geometry[], text?: string) => void, scale: () => number, key: (key: string) => void) {
    this.#el = el;
    this.#report = report;
    this.#scale = scale;
    this.#keyOut = key;
    el.addEventListener("pointerdown", (event) => this.#down(event), true);
    // (Nothing in the form works meanwhile: a click on a label would change its tick.)
    el.addEventListener("click", (event) => { if (this.on && event.target !== this.#typing?.input && this.#body()?.contains(event.target as Node)) { event.preventDefault(); event.stopPropagation(); } }, true);
    el.addEventListener("keydown", (event) => this.#key(event), true);
  }

  set(on: boolean, grid: number): void {
    this.on = on;
    this.grid = Math.max(1, grid);
    this.#el.classList.toggle("editing", on);
    // The grid shown (desktop 0.23.0): faint dots on its points, no closer than 8 pixels (every second or fourth point of a fine one).
    this.#el.classList.toggle("edit-grid", on && this.grid > 1);
    this.#el.style.setProperty("--form-grid", `${this.grid * Math.ceil(8 / this.grid)}px`);
    // (So that the arrow keys reach it once a control is selected.)
    if (on) this.#el.tabIndex = -1;
    if (!on) { this.#typing?.end(false); this.selected.clear(); }
    this.mark();
    if (on) this.#report(2, this.#gadgets().map((g) => this.#geometry(g)));
  }

  /** Shows the selection (after the form is set again, too), with a grip on the one selected in an absolute form. */
  mark(): void {
    for (const g of this.#gadgets()) {
      const on = this.on && this.selected.has(g.dataset.gadget ?? "");
      g.classList.toggle("selected", on);
      const grip = g.querySelector(":scope > .grip");
      if (on && this.#absolute() && this.selected.size === 1) {
        if (!grip) g.append(element("span", "grip", { "aria-hidden": "true" }));
      } else grip?.remove();
    }
  }

  #body(): HTMLElement | null { return this.#el.querySelector(".form-body"); }
  #absolute(): boolean { return this.#body()?.classList.contains("placed") ?? false; }
  #gadgets(): HTMLElement[] { return [...this.#el.querySelectorAll<HTMLElement>(".content .gadget")]; }
  #named(name: string): HTMLElement | undefined { return this.#gadgets().find((g) => g.dataset.gadget === name); }

  #geometry(g: HTMLElement): Geometry {
    const name = g.dataset.gadget ?? "";
    if (this.#absolute()) return [name, parseInt(g.style.left) || 0, parseInt(g.style.top) || 0, parseInt(g.style.width) || 0, parseInt(g.style.height) || 0];
    // An auto form: where the control is shown, from the top left of the form's contents.
    const at = g.getBoundingClientRect(), from = this.#el.querySelector(".content")!.getBoundingClientRect(), scale = this.#scale();
    return [name, Math.round((at.left - from.left) / scale), Math.round((at.top - from.top) / scale), Math.round(at.width / scale), Math.round(at.height / scale)];
  }

  #snap(n: number): number { return Math.round(n / this.grid) * this.grid; }

  #selection(): Geometry[] { return [...this.selected].map((name) => this.#named(name)).filter((g) => g !== undefined).map((g) => this.#geometry(g)); }

  #down(event: PointerEvent): void {
    if (!this.on || event.button !== 0) return;
    const target = event.target as HTMLElement;
    // (In the text being edited the pointer works as in any text; anywhere else it keeps the text first.)
    if (this.#typing && target === this.#typing.input) return;
    this.#typing?.end(true);
    const body = this.#body();
    if (!body || !this.#el.querySelector(".content")!.contains(target)) return;
    event.preventDefault();
    event.stopPropagation();
    this.#el.focus({ preventScroll: true });
    const g = target.closest<HTMLElement>(".gadget");
    const name = g?.dataset.gadget;
    if (!g || name === undefined) {
      this.selected.clear();
      this.mark();
      return this.#report(0, []);
    }
    const last = this.#last, now = performance.now();
    this.#last = { name, at: now, x: event.clientX, y: event.clientY };
    if (!event.ctrlKey && last.name === name && now - last.at < 500 && Math.abs(event.clientX - last.x) + Math.abs(event.clientY - last.y) < 8 && !target.classList.contains("grip")) {
      this.#last.at = 0;
      this.selected.clear();
      this.selected.add(name);
      this.mark();
      return this.#editText(g);
    }
    if (event.ctrlKey) { if (!this.selected.delete(name)) this.selected.add(name); }
    else if (!this.selected.has(name)) { this.selected.clear(); this.selected.add(name); }
    this.mark();
    if (!this.#absolute() || !this.selected.has(name)) return this.#report(0, this.#selection());
    const resizing = target.classList.contains("grip");
    const start = this.#selection();
    const [sx, sy] = [event.clientX, event.clientY];
    let moved = false;
    const move = (e: PointerEvent) => {
      const scale = this.#scale();
      const [dx, dy] = [(e.clientX - sx) / scale, (e.clientY - sy) / scale];
      if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
      if (!moved) return;
      for (const [n, x, y, w, h] of start) {
        const el = this.#named(n);
        if (!el) continue;
        if (resizing) {
          el.style.width = `${Math.max(this.grid, this.#snap(x + w + dx) - x)}px`;
          el.style.height = `${Math.max(this.grid, this.#snap(y + h + dy) - y)}px`;
        } else {
          el.style.left = `${this.#snap(x + dx)}px`;
          el.style.top = `${this.#snap(y + dy)}px`;
        }
      }
    };
    const up = () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      this.#report(moved ? 1 : 0, this.#selection());
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
  }

  /** Edits a control's text in place: an input over the control, its text chosen; reported (why 3) only if changed. */
  #editText(g: HTMLElement): void {
    const was = g.dataset.text;
    if (was === undefined) return;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "text-edit";
    input.spellcheck = false;
    input.value = was;
    input.setAttribute("aria-label", `Text of ${g.dataset.gadget ?? ""}`);
    // (Over the control, in its place: an auto form's control is placed in the flow, so is made the input's frame for now.)
    const position = g.style.position;
    if (getComputedStyle(g).position === "static") g.style.position = "relative";
    g.classList.add("text-editing");
    g.append(input);
    const typing = {
      input,
      end: (keep: boolean) => {
        if (this.#typing !== typing) return;
        this.#typing = null;
        input.remove();
        g.classList.remove("text-editing");
        g.style.position = position;
        if (this.on) this.#el.focus({ preventScroll: true });
        if (keep && input.value !== was && g.isConnected) this.#report(3, [this.#geometry(g)], input.value);
      },
    };
    this.#typing = typing;
    input.addEventListener("blur", () => typing.end(true));
    input.focus({ preventScroll: true });
    input.select();
  }

  #key(event: KeyboardEvent): void {
    if (!this.on) return;
    if (this.#typing && event.target === this.#typing.input) {
      // Keys are the text's own while it is edited (none reaches the form or the desktop); Return keeps it, Escape does not.
      event.stopPropagation();
      if (event.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
      event.preventDefault();
      return this.#typing.end(event.key === "Enter");
    }
    // (Return and Escape do not press the form's buttons meanwhile.)
    if (event.key === "Enter" || event.key === "Escape") { event.stopPropagation(); return; }
    // Function keys and keys with Ctrl are the owner's (its shortcuts: undo, say), not the desktop's or the browser's.
    const fkey = /^F([1-9]|1[01])$/.test(event.key) && !event.ctrlKey;
    if (!event.altKey && !event.metaKey && (fkey || (event.ctrlKey && event.key.length === 1))) {
      event.preventDefault();
      event.stopPropagation();
      return this.#keyOut(fkey ? event.key : `Ctrl+${event.shiftKey ? "Shift+" : ""}${event.key.toLowerCase()}`);
    }
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!step || !this.#absolute() || this.selected.size === 0) return;
    event.preventDefault();
    event.stopPropagation();
    for (const [n, x, y, w, h] of this.#selection()) {
      const el = this.#named(n)!;
      // Shift with an arrow resizes; an arrow alone moves.
      if (event.shiftKey) {
        el.style.width = `${Math.max(this.grid, w + step[0]! * this.grid)}px`;
        el.style.height = `${Math.max(this.grid, h + step[1]! * this.grid)}px`;
      } else {
        el.style.left = `${x + step[0]! * this.grid}px`;
        el.style.top = `${y + step[1]! * this.grid}px`;
      }
    }
    this.#report(1, this.#selection());
  }
}
