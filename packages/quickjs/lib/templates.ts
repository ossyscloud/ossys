// ossys/templates: window templates on QuickJS, as ossys.templates is for Python
// (packages/python/ossys/templates.py, which describes the file) and ossys/templates.h for C.
//
//     import * as templates from "ossys/templates";
//     import * as wimp from "ossys/wimp";
//
//     const t = templates.load("/apps/!Mine/Templates");
//     const w = t.create("main", { values: { host: "example.org" } });   // also { x, y } or { beside: otherWindow }
//     for (;;) {
//       const e = templates.event(wimp.poll());      // naming the gadget, or undefined
//       if (e?.kind === "clicked" && e.name === "ok") { console.log(w.get("host")); break; }
//     }
import * as std from "qjs:std";
import * as ossys from "ossys";
import type { DesktopControlKind, DesktopEvent, DesktopFormOptions, DesktopPlacedControl, DesktopWimp, DesktopWindow } from "ossys/abi";

/** What a field's or number's value must keep to: the desktop keeps typing to `allow` and `length`; check() the rest. */
export interface Validation { allow?: string; length?: number; min?: number; max?: number; required?: boolean; message?: string }
/** A gadget as a Templates file holds it (`validate`, `event`: the Toolbox's, ossys/toolbox). */
export interface Gadget {
  type: string; name: string; text?: string; value?: string | number | boolean; options?: (string | number)[]; validation?: Validation;
  validate?: boolean; event?: string; group?: string; help?: string; x?: number; y?: number; width?: number; height?: number; join?: boolean; span?: number;
}
/** A window's body: what a Toolbox "Window" object will hold. */
export interface WindowBody {
  /** `x`, `y`: where it opens, its contents' top left on the desktop (desktop 0.21.0); none: where the desktop chooses. */
  title?: string; layout?: "absolute" | "auto"; x?: number; y?: number; width?: number; height?: number;
  flags?: { closable?: boolean; "ask-close"?: boolean }; help?: string; gadgets?: Gadget[];
}
export interface TemplatesFile { format: "ossys-templates"; version?: number; windows: Record<string, WindowBody> }

/** A gadget's type as the file names it, and the control kind the desktop knows it by. */
export const KINDS: Record<string, DesktopControlKind> = {
  label: "label", heading: "heading", button: "button", option: "tick", radio: "radio", field: "field", number: "number",
  popup: "choice", display: "display", labelbox: "label-box", sprite: "sprite", slider: "slider",
};

let service: DesktopWimp | undefined;
const wimp = (): DesktopWimp => (service ??= ossys.lookup("ossys:desktop/wimp@0.24"));
const open = new Map<number, TemplateWindow>();

const text = (v: unknown) => (typeof v === "boolean" ? (v ? "on" : "off") : String(v ?? ""));

/** Where a window made from a template opens: at `x`, `y` (its contents' top left on the desktop), or beside another of the program's windows. */
export interface Placement { x?: number; y?: number; beside?: DesktopWindow | TemplateWindow | number }
type How = { title?: string; values?: Record<string, unknown>; options?: Record<string, unknown[]> } & Placement;

/** A window body's gadgets as create-form-with's placed controls, and its form options (where it opens: `at`, else where the body says). */
export function controls(body: WindowBody, values: Record<string, unknown> = {}, options: Record<string, unknown[]> = {}, at: Placement = {}): [DesktopPlacedControl[], DesktopFormOptions] {
  const absolute = body.layout === "absolute";
  const placed = (body.gadgets ?? []).map((g): DesktopPlacedControl => {
    const kind = KINDS[g.type];
    if (!kind) throw new Error(`gadget '${g.name}': no such type '${g.type}'`);
    return {
      control: { kind, name: g.name ?? "", label: g.text ?? "", value: text(g.name in values ? values[g.name] : g.value), options: (options[g.name] ?? g.options ?? []).map(String) },
      x: g.x ?? 0, y: g.y ?? 0, width: (absolute ? g.width : g.span) ?? 0, height: g.height ?? 0,
      nextTo: !absolute && g.join === true, group: g.group ?? "", help: g.help ?? "",
    };
  });
  const form: DesktopFormOptions = { absolute, width: absolute ? body.width ?? 0 : 0, height: absolute ? body.height ?? 0 : 0, closable: body.flags?.closable !== false };
  // What may be typed (desktop 0.24.0): the page keeps to it.
  const rules = (body.gadgets ?? []).filter((g) => g.validation?.allow || g.validation?.length).map((g) => ({ name: g.name, allow: g.validation!.allow ?? "", most: Math.max(0, g.validation!.length ?? 0) }));
  if (rules.length) form.validation = rules;
  const b = at.beside;
  if (b !== undefined) form.beside = typeof b === "number" ? b : b instanceof TemplateWindow ? b.id : b.id();
  else if (at.x !== undefined && at.y !== undefined) [form.x, form.y] = [at.x, at.y];
  else if (typeof body.x === "number" && typeof body.y === "number") [form.x, form.y] = [body.x, body.y];
  return [placed, form];
}

/** A window made from a template: its gadgets' values by name. */
/** The characters a validation's `allow` lets in: single characters and ranges ("0-9a-f"; "-" first or last is itself). */
function allowed(allow: string): (ch: string) => boolean {
  const cs = [...allow], ranges: [string, string][] = [];
  for (let i = 0; i < cs.length; i++) {
    if (i + 2 < cs.length && cs[i + 1] === "-") { ranges.push(cs[i]! < cs[i + 2]! ? [cs[i]!, cs[i + 2]!] : [cs[i + 2]!, cs[i]!]); i += 2; }
    else ranges.push([cs[i]!, cs[i]!]);
  }
  return (ch) => ranges.some(([a, b]) => ch >= a && ch <= b);
}

/** Why a value does not keep to a gadget's validation (undefined if it does, or the gadget has none). */
export function check(g: Gadget, value: string): string | undefined {
  const v = g.validation;
  if (!v) return undefined;
  const label = (g.text || g.name).replace(/:$/, "");
  const [lo, hi] = [v.min, v.max];
  let what = lo !== undefined && hi !== undefined ? `a number from ${lo} to ${hi}` : lo !== undefined ? `a number of at least ${lo}` : hi !== undefined ? `a number of at most ${hi}` : "";
  let bad = false;
  if (value.trim() === "") { bad = v.required === true; what ||= "given"; }
  else {
    if (v.allow && ![...value].every(allowed(v.allow))) { bad = true; what ||= `made of the characters ${v.allow}`; }
    if (v.length && [...value].length > v.length) { bad = true; what ||= `at most ${v.length} characters long`; }
    if (lo !== undefined || hi !== undefined) {
      const n = Number(value);
      if (value.trim() === "" || Number.isNaN(n) || (lo !== undefined && n < lo) || (hi !== undefined && n > hi)) bad = true;
      if (Number.isInteger(lo) && Number.isInteger(hi) && !Number.isInteger(n)) bad = true;
    }
  }
  return bad ? v.message || `${label} must be ${what}.` : undefined;
}

export class TemplateWindow {
  readonly name: string;
  readonly window: DesktopWindow;
  readonly id: number;
  readonly body: WindowBody;
  #placed: DesktopPlacedControl[];
  #form: DesktopFormOptions;

  constructor(name: string, body: WindowBody, how: How = {}) {
    this.name = name;
    this.body = body;
    [this.#placed, this.#form] = controls(body, how.values, how.options, how);
    this.window = wimp().createFormWith(how.title ?? body.title ?? name, this.#placed, this.#form);
    this.id = this.window.id();
    if (body.help) this.window.setHelp(body.help);
    if (body.flags?.["ask-close"]) this.window.setAskClose(true);
    open.set(this.id, this);
  }

  /** Every gadget's value, by name, as the user has left it. */
  values(): Record<string, string> { return Object.fromEntries(this.window.getValues()); }
  get(name: string): string { return this.values()[name] ?? ""; }

  /** Sets gadgets' values (and options): those gadgets alone change (desktop 0.23), the others keep what the user has left in them. */
  set(values: Record<string, unknown>, options: Record<string, unknown[]> = {}): void {
    let now: Record<string, string> | undefined;
    const changed = this.#placed.filter((p) => p.control.name in values || options[p.control.name]).map((p) => {
      const n = p.control.name;
      // (Its options alone: its value as the user has left it.)
      p.control.value = n in values ? text(values[n]) : (now ??= this.values())[n] ?? p.control.value;
      if (options[n]) p.control.options = options[n].map(String);
      return p.control;
    });
    if (changed.length) this.window.updateControls(changed);
  }

  /** Whether the gadgets' values keep to their validation: undefined if they do, else the first that does not and why. */
  check(values: Record<string, string> = this.values()): { gadget: string; why: string } | undefined {
    for (const g of this.body.gadgets ?? []) {
      const why = check(g, values[g.name] ?? "");
      if (why) return { gadget: g.name, why };
    }
    return undefined;
  }

  close(): void {
    open.delete(this.id);
    this.window.drop();
  }
}

/** (For ossys/toolbox: a window closed is forgotten.) */
export const forget = (id: number): boolean => open.delete(id);

/** The windows of a Templates file, by name. */
export class Templates {
  readonly data: TemplatesFile;
  constructor(data: TemplatesFile) {
    this.data = data;
    if (data?.format !== "ossys-templates") throw new Error("not a templates file");
  }
  names(): string[] { return Object.keys(this.data.windows ?? {}); }
  create(name: string, how: How = {}): TemplateWindow {
    const body = this.data.windows?.[name];
    if (!body) throw new Error(`no window '${name}' in the templates`);
    return new TemplateWindow(name, body, how);
  }
}

export const parse = (json: string): Templates => new Templates(JSON.parse(json) as TemplatesFile);

/** A Templates file, read whole. */
export function load(path: string): Templates {
  const json = std.loadFile(path);
  if (json === null) throw new Error(`${path}: cannot be read`);
  return parse(json);
}

/** What happened in a window made from a template: a button clicked, a gadget changed (its value now), the window closed, or (edit mode) controls edited, or a gadget's text edited in place (the new text; desktop 0.22). */
export interface TemplateEvent { kind: "clicked" | "changed" | "closed" | "edited" | "text"; name: string; value: string; window: TemplateWindow }

/** A wimp event for a window made from a template, naming the gadget; undefined for any other. */
export function event(e: DesktopEvent): TemplateEvent | undefined {
  const window = open.get(e.target);
  if (!window) return undefined;
  switch (e.kind) {
    case "form-button": return { kind: "clicked", name: e.text, value: "", window };
    case "form-changed": return { kind: "changed", name: e.text, value: window.get(e.text), window };
    case "window-closed": open.delete(e.target); return { kind: "closed", name: "", value: "", window };
    case "controls-edited": {
      if (e.index !== 3) return { kind: "edited", name: "", value: e.text, window };
      const tab = e.text.indexOf("\t");
      return { kind: "text", name: e.text.slice(0, tab < 0 ? e.text.length : tab), value: tab < 0 ? "" : e.text.slice(tab + 1), window };
    }
    default: return undefined;
  }
}
