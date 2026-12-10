// ossys/toolbox: the Toolbox on QuickJS, as ossys.toolbox is for Python
// (packages/python/ossys/toolbox.py, which describes the Res file and its classes) and ossys/toolbox.h for C.
//
//     import * as toolbox from "ossys/toolbox";
//
//     const tb = toolbox.load();                     // $APP/Res; "auto" objects are made now
//     tb.entry("menu", "grid", { ticked: true });
//     for (;;) {
//       const e = tb.poll();                         // e.name "" for a desktop event of the program's own (e.wimp)
//       if (e.name === "quit") break;
//       if (e.name === "new.ok.clicked") make(e.window!.get("width"));
//     }
import * as std from "qjs:std";
import * as os from "qjs:os";
import * as ossys from "ossys";
import * as templates from "ossys/templates";
import { poll as wimpPoll } from "ossys/wimp";
import type { DesktopEvent, DesktopIcon, DesktopMenuEntry, DesktopWimp, DesktopWindow } from "ossys/abi";
import type { Gadget, TemplateWindow, WindowBody } from "ossys/templates";

export const CLASSES = ["Window", "Menu", "ProgInfo", "SaveAs", "FileInfo", "Quit", "DCS", "Iconbar"] as const;
export type ObjectClass = (typeof CLASSES)[number];
/** A Menu's entry. */
export interface Entry { name?: string; text?: string; event?: string; keys?: string; ticked?: boolean; greyed?: boolean; separator?: boolean; field?: string; submenu?: string; entries?: Entry[] }
/** An object of a Res file: its class, whether it is made at the start, and its class's own keys (a Window's are a template's body). */
export type ResObject = { class: ObjectClass; auto?: boolean; entries?: Entry[]; [key: string]: unknown } & WindowBody;
export interface ResFile { format: "ossys-res"; version?: number; include?: string[]; objects: Record<string, ResObject> }

/** What happened: `name` "" for a desktop event that is not the Toolbox's (in `wimp`). */
export interface ToolboxEvent { name: string; object: string; component: string; value: string; window?: TemplateWindow; windowId?: number; wimp: DesktopEvent }

type Action = { kind: "save"; sub: string } | { kind: "entry"; menu: string; entry: Entry; sub?: string; cls?: ObjectClass; path: string } | undefined;
type Place = { x?: number; y?: number; beside?: DesktopWindow | TemplateWindow | number };

let service: DesktopWimp | undefined;
const wimp = { wimp: (): DesktopWimp => (service ??= ossys.lookup("ossys:desktop/wimp@0.24")), poll: wimpPoll };
const NOTHING: DesktopEvent = { kind: "none", target: 0, button: 0, index: -1, text: "", shift: false, x: 0, y: 0 };
const idOf = (w: DesktopWindow | TemplateWindow | number): number => (typeof w === "number" ? w : w instanceof templates.TemplateWindow ? w.id : w.id());
const flag = (v: unknown): boolean => v === true || v === "on" || v === "true" || v === "yes";
const dirname = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) || "/" : ".");

/** The objects of a Res file, by name. */
export class Toolbox {
  readonly objects: Record<string, ResObject> = {};
  readonly app: string;
  #shown = new Map<string, TemplateWindow>();
  #made = new Map<number, [string, TemplateWindow]>();
  #icons = new Map<string, DesktopIcon>();
  #iconIds = new Map<number, string>();
  #menus = new Map<number, string>();
  #boxes = new Map<number, { name: string; window?: number; why: string; box: DesktopWindow }>();
  #saves = new Map<number, [string, DesktopWindow]>();
  #modified = new Map<number, { dcs?: string; window: DesktopWindow | TemplateWindow }>();
  #titles = new Map<number, { title: string; window: DesktopWindow | TemplateWindow }>();
  #actions: Action[] = [];
  #menuFrom: number | undefined;
  readonly #directory: string;

  constructor(data: ResFile, directory = ".") {
    if (data?.format !== "ossys-res") throw new Error("not a Res file");
    this.#directory = directory;
    for (const inc of data.include ?? []) {
      for (const [name, body] of Object.entries(templates.load(`${directory}/${inc}`).data.windows ?? {})) this.objects[name] = { ...body, class: "Window" };
    }
    for (const [name, body] of Object.entries(data.objects ?? {})) {
      if (!CLASSES.includes(body.class)) throw new Error(`object '${name}': no such class '${String(body.class)}'`);
      this.objects[name] = JSON.parse(JSON.stringify(body)) as ResObject;
    }
    const info = this.#first("ProgInfo");
    this.app = String((info && this.objects[info]!.name) || this.#bangInfo().name || directory.replace(/\/+$/, "").split("/").pop()!.replace(/^!/, "") || "this program");
    for (const [name, body] of Object.entries(this.objects)) if (body.auto) this.create(name);
  }

  #class(name: string): ObjectClass {
    const o = this.objects[name];
    if (!o) throw new Error(`no object '${name}' in the Res file`);
    return o.class;
  }
  #first(cls: ObjectClass): string | undefined { return Object.keys(this.objects).find((n) => this.objects[n]!.class === cls); }
  #bangInfo(): Record<string, string> {
    const text = std.loadFile(`${this.#directory}/!Info`) ?? "";
    return Object.fromEntries([...text.matchAll(/^\s*([\w-]+)\s*=\s*"([^"]*)"/gm)].map((m) => [m[1]!, m[2]!]));
  }
  #sprite(): string { return "!" + this.app.toLowerCase(); }

  /** A ProgInfo's or FileInfo's box as a menu entry's info lines: "title<tab>sprite", then "Label: value". */
  infoLines(name: string): string[] {
    const b = this.objects[name]!, s = (k: string) => String(b[k] ?? "");
    let head: string, rows: [string, string][];
    if (this.#class(name) === "ProgInfo") {
      const more = this.#bangInfo();
      head = `${s("title") || "About this program"}\t${s("sprite") || this.#sprite()}`;
      rows = [["Name", s("name") || this.app], ...(["purpose", "author", "licence", "version"] as const).map((k): [string, string] => [k[0]!.toUpperCase() + k.slice(1), s(k) || more[k] || ""])];
    } else {
      const file = s("file");
      let size = b.size === undefined ? "" : `${s("size")} bytes`, date = s("date");
      if (file.startsWith("/") && (b.size === undefined || b.date === undefined)) {
        const [st, error] = os.stat(file);
        if (!error) {
          if (b.size === undefined) size = `${st.size} bytes`;
          if (b.date === undefined) date = new Date(st.mtime).toISOString().replace("T", " ").slice(0, 19);
        }
      }
      head = `${s("title") || "About this file"}\t${s("sprite") || `file_${s("type") || "xxx"}`}`;
      rows = [["Modified", flag(b.modified) ? "YES" : "NO"], ["Type", s("type")], ["Name", file], ["Size", size], ["Date", date]];
    }
    return [head, ...rows.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`)];
  }

  #infoBody(name: string): WindowBody {
    const [head, ...rows] = this.infoLines(name);
    const [title, sprite] = head!.split("\t");
    const gadgets: Gadget[] = [{ type: "sprite", name: "icon", value: sprite ?? "", x: 0, y: 0, width: 40, height: 40 }];
    rows.forEach((line, n) => {
      const at = line.indexOf(": "), label = line.slice(0, at);
      gadgets.push({ type: "label", name: `label-${label.toLowerCase()}`, text: label, x: 50, y: 30 * n + 3, width: 70, height: 22 },
        { type: "display", name: label.toLowerCase(), value: line.slice(at + 2), x: 126, y: 30 * n, width: 230, height: 26 });
    });
    return { title, layout: "absolute", width: 356, height: Math.max(40, 30 * rows.length - 4), flags: { closable: true }, gadgets };
  }

  #note(name: string, w: TemplateWindow, title: unknown): TemplateWindow {
    this.#made.set(w.id, [name, w]);
    this.#titles.set(w.id, { title: String(title ?? name), window: w });
    const menu = this.objects[name]!.menu;
    if (typeof menu === "string" && menu) this.#menus.set(w.id, menu);
    return w;
  }

  /** Makes an object: a Window anew each time (returned), an Iconbar's icon (returned); any other is shown. */
  create(name: string, how: { title?: string; values?: Record<string, unknown>; options?: Record<string, unknown[]> } & Place = {}): TemplateWindow | DesktopIcon | DesktopWindow | undefined {
    const cls = this.#class(name), b = this.objects[name]!;
    if (cls === "Window") return this.#note(name, new templates.TemplateWindow(name, b, how), how.title ?? b.title);
    if (cls === "Iconbar") {
      const side = b.side === "left" ? "left" : "right", text = String(b.text ?? this.app);
      const icon = flag(b.applet) ? wimp.wimp().createApplet(text, Number(b.width ?? 0), side) : wimp.wimp().createIcon(text, String(b.sprite ?? this.#sprite()), side);
      this.#icons.set(name, icon);
      this.#iconIds.set(icon.id(), name);
      return icon;
    }
    return this.show(name, how);
  }

  /** Shows an object: a Window or a ProgInfo or FileInfo as a window (one, raised if open), a SaveAs's save box, a Quit or DCS box (for `window`), a Menu, or an Iconbar's icon. */
  show(name: string, how: Place & { title?: string; window?: number } = {}): TemplateWindow | DesktopIcon | DesktopWindow | undefined {
    const cls = this.#class(name), b = this.objects[name]!;
    if (cls === "Window" || cls === "ProgInfo" || cls === "FileInfo") {
      const was = this.#shown.get(name);
      if (was) { was.window.raise(); return was; }
      const body = cls === "Window" ? b : this.#infoBody(name);
      const w = this.#note(name, new templates.TemplateWindow(name, body, how), how.title ?? body.title);
      this.#shown.set(name, w);
      return w;
    }
    if (cls === "Menu") { this.showMenu(name); return undefined; }
    if (cls === "SaveAs") {
      const box = wimp.wimp().createSave(String(b.title ?? "Save as"), String(b.file ?? ""), String(b.sprite ?? `file_${String(b.type || "text")}`));
      this.#saves.set(box.id(), [name, box]);
      return box;
    }
    if (cls === "Quit" || cls === "DCS") return this.ask(name, { window: how.window, why: "menu" });
    return this.#icons.get(name) ?? this.create(name);
  }

  /** Shows a Quit or DCS box for `window`, saying `message` (else the object's own): what it is about. The answer ("<name>.discard", ".save", ".cancel"; a Quit's ".quit") has `why` as its value, so the program knows which of its actions it belongs to. Titled "Message from <the application>" unless the file gives a title. */
  ask(name: string, how: { window?: number; message?: string; why?: string } = {}): DesktopWindow {
    const cls = this.#class(name), b = this.objects[name]!;
    if (cls !== "Quit" && cls !== "DCS") throw new Error(`'${name}' is a ${cls}, not a Quit or DCS`);
    const buttons = Array.isArray(b.buttons) ? (b.buttons as unknown[]).slice(0, 3).map(String) : ["Discard", "Cancel", "Save"];
    const n = this.#modified.size;
    const message = how.message || String(b.message ?? (cls === "Quit" ? `${n} file${n === 1 ? "" : "s"} modified` : "This document has changes that have not been saved."));
    const box = wimp.wimp().createBox(String(b.title || `Message from ${this.app}`), message, undefined, buttons);
    this.#boxes.set(box.id(), { name, window: how.window, why: how.why ?? "", box });
    return box;
  }

  /** Takes an object away: the window shown of it, its save boxes, its icon. */
  hide(name: string): void {
    const w = this.#shown.get(name);
    if (w) { this.#shown.delete(name); this.#forget(w.id); w.close(); }
    for (const [id, [n, box]] of this.#saves) if (n === name) { this.#saves.delete(id); box.drop(); }
    const icon = this.#icons.get(name);
    if (icon) { this.#icons.delete(name); this.#iconIds.delete(icon.id()); icon.remove(); icon.drop(); }
  }

  /** Closes one window the Toolbox made (create makes a Window anew each time) and lets it go. */
  close(w: TemplateWindow): void {
    for (const [name, shown] of this.#shown) if (shown === w) this.#shown.delete(name);
    this.#forget(w.id);
    w.close();
  }

  /** The window made of an object (by show, or the first by create) that is open. */
  window(name: string): TemplateWindow | undefined { return this.#shown.get(name) ?? [...this.#made.values()].find(([n]) => n === name)?.[1]; }
  /** An icon handed to the program (wimp.takeIcons: a service's) as the Iconbar object `name`'s, so that its clicks, menu and drops are the Toolbox's as if it had made it. */
  takeIcon(name: string, icon: DesktopIcon): void {
    if (this.#class(name) !== "Iconbar") throw new Error(`'${name}' is not an Iconbar`);
    this.#icons.set(name, icon);
    this.#iconIds.set(icon.id(), name);
  }
  /** An Iconbar object's icon or applet, once made. */
  icon(name: string): DesktopIcon | undefined { return this.#icons.get(name); }
  /** A message in a box, "Message from <the application>". */
  say(message: string): void {
    const box = wimp.wimp().createBox(`Message from ${this.app}`, message, undefined, ["OK"]);
    this.#boxes.set(box.id(), { name: "", why: "message", box });
  }

  /** An object's property, as the file has it or as set since. */
  get(name: string, key: string): unknown { this.#class(name); return this.objects[name]![key]; }
  /** Sets an object's property (a SaveAs's file or path, a FileInfo's modified, an Iconbar's text...). */
  set(name: string, key: string, value: unknown): void {
    this.#class(name);
    this.objects[name]![key] = value;
    const icon = this.#icons.get(name);
    if (icon && key === "text") icon.setName(String(value));
    if (icon && key === "width") icon.setWidth(Number(value));
    const shown = this.#shown.get(name);
    if (key === "title" && shown) this.setTitle(shown, String(value));
  }
  /** Sets a Menu entry's properties: text, ticked, greyed, keys, field, separator, submenu. */
  entry(menu: string, entry: string, props: Partial<Entry>): void {
    const en = (this.objects[menu]?.entries ?? []).find((e) => e.name === entry);
    if (!en) throw new Error(`no entry '${entry}' in the menu '${menu}'`);
    Object.assign(en, props);
  }

  /** The menu button in `window` (any of the program's windows) shows the Menu `menu`. */
  attachMenu(window: DesktopWindow | TemplateWindow | number, menu: string): void { this.#menus.set(idOf(window), menu); }

  /** Replaces a Menu's entries, for a list that changes: folders, files. An entry with `entries` of its own leads to them as a submenu; a choice
   * there is reported with its path ("<entry>/<entry>", names from the top) as the component, and as "<menu>.<path>.chosen" unless it has an event. */
  setEntries(menu: string, entries: Entry[]): void {
    if (this.#class(menu) !== "Menu") throw new Error(`'${menu}' is not a Menu`);
    this.objects[menu]!.entries = JSON.parse(JSON.stringify(entries)) as Entry[];
    this.#actions = [];
  }

  /** Shows a Menu where the menu button was last pressed, with its submenus and boxes. */
  showMenu(name: string, window?: number): void {
    const entries: DesktopMenuEntry[] = [], actions: Action[] = [];
    this.#build(name, -1, entries, actions, 0);
    this.#actions = actions;
    this.#menuFrom = window;
    wimp.wimp().showMenu(String(this.objects[name]!.title ?? this.app), entries);
  }

  #build(menu: string, parent: number, entries: DesktopMenuEntry[], actions: Action[], depth: number, held?: Entry[], path = ""): void {
    for (const en of held ?? this.objects[menu]!.entries ?? []) {
      const sub = en.submenu && this.objects[en.submenu] ? en.submenu : undefined;
      const cls = sub ? this.objects[sub]!.class : undefined, at = entries.length;
      entries.push({ text: String(en.text ?? ""), info: cls === "ProgInfo" || cls === "FileInfo" ? this.infoLines(sub!) : [], parent, disabled: flag(en.greyed),
        field: en.field !== undefined && !cls ? String(en.field) : undefined, ticked: flag(en.ticked), keys: String(en.keys ?? ""), separator: flag(en.separator) });
      // (Entries an entry holds: a submenu made with it, whose choices name their path from the menu's top.)
      const inner = !cls && Array.isArray(en.entries) ? en.entries : undefined, here = path ? `${path}/${en.name ?? ""}` : String(en.name ?? "");
      actions.push(cls === "ProgInfo" || cls === "FileInfo" || cls === "Menu" || cls === "SaveAs" || inner ? undefined : { kind: "entry", menu, entry: en, sub, cls, path: here });
      if (inner && depth < 8) this.#build(menu, at, entries, actions, depth + 1, inner, here);
      else if (cls === "Menu" && depth < 8) this.#build(sub!, at, entries, actions, depth + 1);
      else if (cls === "SaveAs") {
        const s = this.objects[sub!]!;
        entries.push({ text: "", info: [`${String(s.title ?? "Save as")}\t${String(s.sprite ?? `file_${String(s.type || "text")}`)}`], parent: at, disabled: false, field: String(s.file ?? ""), ticked: false, keys: "", separator: false });
        actions.push({ kind: "save", sub: sub! });
      }
    }
  }

  /** Whether a window holds unsaved work: closing it then asks (the DCS `dcs`, else the file's first), and so does ending the session or a Quit entry. */
  /** Its title (one the Toolbox made, or set by setTitle) starts with "* " while it does. */
  setModified(window: DesktopWindow | TemplateWindow, modified = true, dcs?: string): void {
    const id = idOf(window), handle = window instanceof templates.TemplateWindow ? window.window : window, was = this.#modified.has(id);
    if (modified) { this.#modified.set(id, { dcs: dcs ?? this.#first("DCS"), window }); if (!was) handle.setAskClose(true); }
    else if (this.#modified.delete(id)) handle.setAskClose(false);
    const titled = this.#titles.get(id);
    if (was !== modified && titled) this.setTitle(window, titled.title);
  }

  /** Sets a window's title, kept with "* " in front while the window is modified (setModified). */
  setTitle(window: DesktopWindow | TemplateWindow, title: string): void {
    const id = idOf(window), handle = window instanceof templates.TemplateWindow ? window.window : window;
    this.#titles.set(id, { title, window });
    handle.setTitle((this.#modified.has(id) ? "* " : "") + title);
  }

  #event(name: string, object: string, component: string, value: string, wimp: DesktopEvent, window?: TemplateWindow, windowId?: number): ToolboxEvent {
    return { name, object, component, value, window, windowId, wimp };
  }

  /** Quit, as a Quit object has it: asks first if any window is modified, else reports "<name>.quit". */
  quit(name = this.#first("Quit") ?? "", e: DesktopEvent = NOTHING, why = "menu"): ToolboxEvent | undefined {
    if (this.#modified.size && name) {
      this.ask(name, { why });
      return undefined;
    }
    return this.#event(`${name}.quit`, name, "", why, e);
  }

  #saved(name: string, text: string, e: DesktopEvent, windowId?: number): ToolboxEvent | undefined {
    const base = String(this.objects[name]!.path ?? "");
    const path = text.startsWith("/") ? text : base.startsWith("/") ? `${dirname(base)}/${text}` : undefined;
    if (path === undefined) { this.say("To save, drag the icon to a directory window, or type a full path."); return undefined; }
    return this.#event(String(this.objects[name]!.event || `${name}.save`), name, "", path, e, undefined, windowId);
  }

  #forget(id: number): void {
    this.#made.delete(id);
    this.#menus.delete(id);
    this.#modified.delete(id);
    this.#titles.delete(id);
    templates.forget(id);
  }

  /** A desktop event as the Toolbox has it: a ToolboxEvent (name "" for one that is not the Toolbox's), or undefined when the Toolbox dealt with it itself. */
  event(e: DesktopEvent): ToolboxEvent | undefined {
    const made = this.#made.get(e.target);
    if (made) {
      const [name, w] = made, te = templates.event(e);
      if (te) {
        const g = (w.body.gadgets ?? []).find((x) => x.name === te.name);
        switch (te.kind) {
          case "clicked": {
            const bad = g?.validate ? w.check() : undefined;
            if (bad) { this.say(bad.why); return undefined; }
            return this.#event(g?.event || `${name}.${te.name}.clicked`, name, te.name, "", e, w, w.id);
          }
          case "changed": return this.#event(g?.event || `${name}.${te.name}.changed`, name, te.name, te.value, e, w, w.id);
          case "closed":
            this.#forget(w.id);
            if (this.#shown.get(name) === w) this.#shown.delete(name);
            return this.#event(`${name}.closed`, name, "", "", e, w, w.id);
          case "text": return this.#event(`${name}.${te.name}.text`, name, te.name, te.value, e, w, w.id);
          default: return this.#event(`${name}.edited`, name, "", te.value, e, w, w.id);
        }
      }
    }
    if (e.kind === "menu-choice" && this.#actions.length) {
      const a = this.#actions[e.index];
      if (!a) return undefined;
      if (a.kind === "save") return this.#saved(a.sub, e.text, e, this.#menuFrom);
      if (a.cls === "Window") this.show(a.sub!, this.#menuFrom === undefined ? {} : { beside: this.#menuFrom });
      else if (a.cls === "Quit") return this.quit(a.sub, e);
      else if (a.cls === "DCS") this.ask(a.sub!, { window: this.#menuFrom, why: "menu" });
      if (a.cls && !a.entry.event) return undefined;
      return this.#event(a.entry.event || `${a.menu}.${a.path}.chosen`, a.menu, a.path, e.text, e, undefined, this.#menuFrom);
    }
    const asked = this.#boxes.get(e.target);
    if (asked && e.kind === "box-choice") {
      this.#boxes.delete(e.target);
      if (!asked.name) return undefined;
      const quit = this.objects[asked.name]!.class === "Quit";
      const what = e.index <= 0 ? (quit ? "quit" : "discard") : e.index === 1 ? "cancel" : "save";
      return this.#event(`${asked.name}.${what}`, asked.name, "", asked.why, e, undefined, asked.window);
    }
    const save = this.#saves.get(e.target);
    if (save && (e.kind === "item-sent" || e.kind === "save-typed")) {
      const out = this.#saved(save[0], e.text, e);
      if (out) { this.#saves.delete(e.target); save[1].drop(); }
      return out;
    }
    if (e.kind === "window-closed" && (asked || save)) { this.#boxes.delete(e.target); this.#saves.delete(e.target); return undefined; }
    const icon = this.#iconIds.get(e.target);
    if (icon !== undefined) {
      const b = this.objects[icon]!;
      if (e.kind === "icon-click" || (e.kind === "pointer-down" && flag(b.applet))) {
        if (e.button === 2) {
          if (typeof b.menu === "string" && b.menu) { this.showMenu(b.menu); return undefined; }
          return this.#event(`${icon}.menu`, icon, "", "", e);
        }
        if (typeof b.show === "string" && b.show) this.show(b.show);
        if (b.event || !b.show) return this.#event(String(b.event || `${icon}.select`), icon, "", "", e);
        return undefined;
      }
      if (e.kind === "item-drop") return this.#event(`${icon}.dropped`, icon, "", e.text, e);
    }
    const menu = this.#menus.get(e.target);
    if (menu && (e.kind === "window-menu" || (e.kind === "pointer-down" && e.button === 2))) { this.showMenu(menu, e.target); return undefined; }
    const changed = this.#modified.get(e.target);
    if (e.kind === "close-request" && changed?.dcs) { this.ask(changed.dcs, { window: e.target, why: "close" }); return undefined; }
    if (e.kind === "quit-request" && this.#first("Quit")) {
      wimp.wimp().answerQuit(this.#modified.size === 0);
      return this.#modified.size ? this.quit(undefined, e, "shutdown") : undefined;
    }
    return this.#event("", "", "", "", e);
  }

  /** The next event for the program (name "" for a desktop event of its own; kind "none" when the time ran out). */
  poll(timeoutMs = -1): ToolboxEvent {
    const until = timeoutMs < 0 ? undefined : Date.now() + timeoutMs;
    for (;;) {
      const left = until === undefined ? -1 : Math.max(0, until - Date.now());
      const e = wimp.poll(left);
      const out = this.event(e);
      if (out) return out;
      if (until !== undefined && Date.now() >= until) return this.#event("", "", "", "", { ...e, kind: "none" });
    }
  }

  /** Calls handlers[name](event) for each named event, otherwise(wimp event) for the rest, until one returns false. */
  run(handlers: Record<string, (e: ToolboxEvent) => unknown>, otherwise?: (e: DesktopEvent) => unknown, timeoutMs = -1): void {
    for (;;) {
      const e = this.poll(timeoutMs);
      if ((e.name ? handlers[e.name]?.(e) : otherwise?.(e.wimp)) === false) return;
    }
  }
}

export const parse = (json: string, directory = "."): Toolbox => new Toolbox(JSON.parse(json) as ResFile, directory);

/** A Res file (by default the application's: $APP/Res), its "auto" objects made. */
export function load(path = `${std.getenv("APP") ?? "."}/Res`): Toolbox {
  const json = std.loadFile(path);
  if (json === null) throw new Error(`${path}: cannot be read`);
  return parse(json, dirname(path));
}
