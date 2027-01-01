import { beforeEach, describe, expect, it } from "vitest";
import { BAR_LAYOUTS, barEntries, barKey, barPath, barTask, formatBarLayout, parseBarLayout, presetOf, type Client, type DesktopEvent, type DesktopWimp, type DesktopWindows, type KernelModules } from "@ossys/abi";
import { Kernel, type DisplayCommand, type DisplayEvent } from "@ossys/kernel";
import { createTestHost, type TestHost } from "@ossys/kernel/testing";
import consoleModule from "../src/console.ts";
import envModule from "../src/env.ts";
import fileswitch from "../src/fileswitch.ts";
import memfs from "../src/memfs.ts";
import wimpModule from "../src/wimp.ts";
import { here } from "./fixtures/here.ts";

/** (Env has a worker of its own: installed here, in the kernel's.) */
const env = here(envModule);

// The applets: applet icons, option watches and the theme's values, the
// window list with its events and actions, workspaces, and where iconised windows go.

const WINDOWS = "ossys:desktop/windows@0.1";

describe("Applets and the window list", () => {
  let host: TestHost;
  let kernel: Kernel;
  let wimp: DesktopWimp;
  let list: DesktopWindows;
  let other: DesktopWimp;

  const user = async (title: string, imports: string[] = []) => {
    let c!: Client;
    await kernel.install({
      manifest: { title, version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:desktop/wimp@0.10", "ossys:kernel/modules@0.2", ...imports] },
      init: (ctx) => { c = ctx.client; return {}; },
    });
    return c;
  };
  const events = async (w: DesktopWimp) => {
    const out: DesktopEvent[] = [];
    for (;;) {
      const e = await w.pollAsync(0);
      if (!e.ok || e.value.kind === "none") return out;
      out.push(e.value);
    }
  };
  const sent = <T extends DisplayCommand["type"]>(type: T) => host.displayed.filter((c): c is Extract<DisplayCommand, { type: T }> => c.type === type);
  /** The page saying how a window is now. */
  const state = (id: number, more: Partial<Extract<DisplayEvent, { type: "window-state" }>> = {}) =>
    host.user({ type: "window-state", id, shown: true, workspace: 0, iconised: false, focused: false, group: 0, front: true, x: 10, y: 20, width: 300, height: 200, z: 11, ...more });

  beforeEach(async () => {
    host = createTestHost();
    kernel = new Kernel(host);
    await kernel.install(fileswitch, null, "/=memfs");
    await kernel.install(memfs);
    await kernel.install(consoleModule);
    await kernel.install(env);
    await kernel.install(wimpModule);
    const tasks = await user("TaskList", [WINDOWS]);
    wimp = await tasks.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.10");
    list = await tasks.lookupAsync<DesktopWindows>(WINDOWS);
    other = await (await user("Edit")).lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.10");
  });

  it("puts an applet on the bar that its owner draws in and hears the pointer in", async () => {
    const applet = await wimp.createAppletAsync("Pager", 120, "right");
    if (!applet.ok) throw new Error(applet.error);
    const id = await applet.value.idAsync();
    expect(sent("applet-add")).toEqual([{ type: "applet-add", id, name: "Pager", width: 120, side: "right" }]);
    await applet.value.drawAsync("colour red\nrect 0 0 10 10");
    expect(host.displayed.at(-1)).toEqual({ type: "applet-draw", id, commands: "colour red\nrect 0 0 10 10" });
    await applet.value.setWidthAsync(0);
    expect(host.displayed.at(-1)).toEqual({ type: "applet-width", id, width: 0 });
    // Widths out of reason are refused; an ordinary icon cannot be drawn in.
    const shown = host.displayed.length;
    await applet.value.setWidthAsync(5000);
    expect(await wimp.createAppletAsync("Huge", 2000, "left")).toEqual({ ok: false, error: "invalid" });
    const icon = await wimp.createIconAsync("Plain", "x", "left");
    if (!icon.ok) throw new Error(icon.error);
    await icon.value.drawAsync("clear");
    await icon.value.setWidthAsync(50);
    expect(host.displayed.length).toBe(shown + 1);
    // Its size, and the pointer in it, go to its owner only, with the applet as the target.
    host.user({ type: "applet-size", id, width: 300, height: 79 });
    host.user({ type: "pointer", id, icon: true, phase: "down", x: 5, y: 6, button: 2, clicks: 1 });
    host.user({ type: "pointer", id, icon: true, phase: "move", x: 6, y: 6, button: 2 });
    host.user({ type: "pointer", id, icon: true, phase: "move", x: 7, y: 6, button: 2 });
    host.user({ type: "pointer", id, icon: true, phase: "up", x: 7, y: 6, button: 2 });
    expect(await events(other)).toEqual([]);
    expect((await events(wimp)).map((e) => [e.kind, e.target, e.x, e.y, e.button])).toEqual([
      ["window-resized", id, 300, 79, 0], ["pointer-down", id, 5, 6, 2], ["pointer-move", id, 7, 6, 2], ["pointer-up", id, 7, 6, 2],
    ]);
    await applet.value.dropAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "icon-remove", id });
  });

  it("tells watchers when options are set, and gives applets the theme's values", async () => {
    const watch = await other.watchOptionsAsync(["iconbar.layout", "theme."]);
    if (!watch.ok) throw new Error(watch.error);
    expect(await wimp.getOptionAsync("theme.bar-bg")).toBe("");
    host.user({ type: "theme-values", values: [["bar-bg", "rgb(1, 2, 3)"], ["bar-height", "80"]] });
    host.user({ type: "theme-values", values: [["bar-bg", "rgb(1, 2, 3)"], ["bar-height", "80"]] });
    expect(await wimp.getOptionAsync("theme.bar-bg")).toBe("rgb(1, 2, 3)");
    expect(await wimp.getOptionAsync("theme.bar-height")).toBe("80");
    await wimp.setOptionAsync("pinboard.colour", "#000");
    await wimp.setOptionAsync("desktop.style", "Modern");
    // (Once for the theme's values, which were the same the second time; the style's presets among the options set.)
    expect((await events(other)).map((e) => [e.kind, e.text])).toEqual([["option-changed", "theme."], ["option-changed", "iconbar.layout"]]);
    await watch.value.dropAsync();
    await wimp.setOptionAsync("iconbar.layout", "|");
    expect(await events(other)).toEqual([]);
  });

  it("reduced motion: system.reduced-motion is the stored setting, or unset the browser's, and its watchers hear changes", async () => {
    const watch = await other.watchOptionsAsync(["system.reduced-motion"]);
    if (!watch.ok) throw new Error(watch.error);
    expect(await wimp.getOptionAsync("system.reduced-motion")).toBe("off");
    host.user({ type: "theme-values", values: [["reduced-motion", "on"]] });
    expect([await wimp.getOptionAsync("system.reduced-motion"), await wimp.getOptionAsync("theme.reduced-motion")]).toEqual(["on", ""]);
    await wimp.setOptionAsync("desktop.reduced-motion", "on");
    await wimp.setOptionAsync("desktop.reduced-motion", "off");
    expect(await wimp.getOptionAsync("system.reduced-motion")).toBe("off");
    // (The browser's change and "off" alike, collected as one; "on" changed nothing.)
    expect((await events(other)).map((e) => [e.kind, e.text])).toEqual([["option-changed", "system.reduced-motion"]]);
    await wimp.setOptionAsync("desktop.reduced-motion", "");
    expect(await wimp.getOptionAsync("system.reduced-motion")).toBe("on");
    await watch.value.dropAsync();
  });

  it("the icon bar's layout: icons for its entries, editing in place asked of whoever holds the bar open, the bar's own menu", async () => {
    // The list as the option holds it: whole paths, each once, the first divider between left and right.
    expect(parseBarLayout("/a\n /a \nb\n|\n/b:x\n|\n/c")).toEqual({ left: ["/a"], right: ["/b:x", "/c"] });
    expect(formatBarLayout({ left: [], right: [] })).toBe("|");
    expect([barTask("/apps/!Edit"), barTask("/apps/!Filer:Files"), barTask("/bin/ls")]).toEqual(["Edit", "", ""]);
    // One icon of several may carry a directory after "=": the key before it names the icon, and is each once.
    expect([barKey("/apps/!Filer:Home=/home/a=b"), barPath("/apps/!Filer:Home=/home/a=b"), barKey("/apps/!Filer:Files"), barPath("/apps/!Filer:Files"), barKey("/x=y/!A")]).toEqual(["/apps/!Filer:Home", "/home/a=b", "/apps/!Filer:Files", "", "/x=y/!A"]);
    expect(parseBarLayout("/apps/!Filer:Home=/tmp\n/apps/!Filer:Home=/home\n|")).toEqual({ left: ["/apps/!Filer:Home=/tmp"], right: [] });
    expect(barTask("/apps/!Filer:Home=/apps/!Edit")).toBe("");
    // A layout stored while Apps was one of the Filer's icons reads as the application that stands for it now.
    expect(parseBarLayout("/apps/!Filer:Files\n/apps/!Filer:Apps\n/apps/!Apps\n|")).toEqual({ left: ["/apps/!Filer:Files", "/apps/Utilities/!Apps"], right: [] });
    // (Apps, CPU, Pager, Storage, Tasks and TaskList moved into /apps/Utilities on 5 Dec 2026: a stored layout's old entries are read as the new ones. CPU became Usage on 1 Jan 2027.)
    expect(parseBarLayout("/apps/!TaskList\n/apps/Utilities/!Apps\n/apps/!Apps\n|\n/apps/!Pager\n/apps/!CPU\n/apps/!Storage")).toEqual({ left: ["/apps/Utilities/!TaskList", "/apps/Utilities/!Apps"], right: ["/apps/Utilities/!Pager", "/apps/Utilities/!Usage", "/apps/Utilities/!Storage"] });
    expect(parseBarLayout("|\n/apps/Utilities/!CPU\n/apps/Utilities/!Usage")).toEqual({ left: [], right: ["/apps/Utilities/!Usage"] });
    expect([barEntries("/apps/!Terminal/!Run", ["Terminal"]), barEntries("/apps/!Filer/!Run", ["Files", "Home"]), barEntries("/apps/!Filer/!RunImage", ["Files"]), barEntries("/bin/svc", ["Svc"])]).toEqual([["/apps/!Terminal"], ["/apps/!Filer:Files", "/apps/!Filer:Home"], ["/apps/!Filer:Files"], ["/bin/svc"]]);
    // An icon that stands for an entry says which: the page shows it where the layout lists that, or not at all.
    const icon = await wimp.createPlacedIconAsync("Edit", "!edit", "/apps/!Edit");
    if (!icon.ok) throw new Error(icon.error);
    expect(sent("icon-add").at(-1)).toEqual({ type: "icon-add", id: await icon.value.idAsync(), name: "Edit", sprite: "!edit", side: "left", entry: "/apps/!Edit" });
    expect(await wimp.createPlacedIconAsync("Edit", "!edit", "Edit")).toEqual({ ok: false, error: "invalid" });
    // While a program holds the bar open, the page lets it be edited in place, and asks the holder for each change.
    const editing = await other.editBarAsync();
    if (!editing.ok) throw new Error(editing.error);
    expect(host.displayed.at(-1)).toEqual({ type: "option", name: "iconbar.editing", value: "on" });
    expect(await wimp.getOptionAsync("iconbar.editing")).toBe("on");
    const page = host.user;
    page({ type: "bar-edit", layout: "|\n/apps/!Edit" });
    expect((await events(other)).map((e) => [e.kind, e.text])).toEqual([["bar-edit", "|\n/apps/!Edit"]]);
    expect(await wimp.getOptionAsync("iconbar.layout")).toBe(BAR_LAYOUTS.Classic);
    await editing.value.dropAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "option", name: "iconbar.editing", value: "" });
    page({ type: "bar-edit", layout: "|" });
    // The menu button on the bar itself goes to whoever keeps the pinboard (pressed just before there is one, when there is).
    page({ type: "bar-menu" });
    const pinboard = await other.createPinboardAsync();
    if (!pinboard.ok) throw new Error(pinboard.error);
    page({ type: "bar-menu" });
    const target = await pinboard.value.idAsync();
    expect((await events(other)).map((e) => [e.kind, e.target])).toEqual([["bar-menu", target], ["bar-menu", target]]);
  });

  it("reads style presets as the style has them when unset", async () => {
    expect(await wimp.getOptionAsync("desktop.workspaces")).toBe("1");
    expect(await wimp.getOptionAsync("windows.iconise-to")).toBe("pinboard");
    expect(await wimp.getOptionAsync("iconbar.layout")).toBe(BAR_LAYOUTS.Classic);
    host.user({ type: "options", values: [["desktop.style", "Modern"]] });
    expect(await wimp.getOptionAsync("desktop.workspaces")).toBe("4");
    expect(await wimp.getOptionAsync("windows.iconise-to")).toBe("task list");
    expect(await wimp.getOptionAsync("iconbar.layout")).toBe(BAR_LAYOUTS.Modern);
    await wimp.setOptionAsync("desktop.workspaces", "6");
    await wimp.setOptionAsync("iconbar.layout", "|");
    expect(await wimp.getOptionAsync("desktop.workspaces")).toBe("6");
    expect(await wimp.getOptionAsync("iconbar.layout")).toBe("|");
    // Choosing a style writes none of them: what the user has set is kept in every style, what is unset follows the
    // style, and whoever watches an unset one hears that it reads otherwise.
    const follows = await other.watchOptionsAsync(["windows.iconise-to", "desktop.workspaces"]);
    await wimp.setOptionAsync("desktop.style", "Classic");
    expect(await wimp.getOptionAsync("desktop.workspaces")).toBe("6");
    expect(await wimp.getOptionAsync("iconbar.layout")).toBe("|");
    expect(await wimp.getOptionAsync("windows.iconise-to")).toBe("pinboard");
    expect(await wimp.getOptionAsync("windows.tabs")).toBe("off");
    expect((await events(other)).map((e) => [e.kind, e.text])).toEqual([["option-changed", "windows.iconise-to"]]);
    if (follows.ok) await follows.value.dropAsync();
    await wimp.setOptionAsync("desktop.workspaces", "");
    expect(await wimp.getOptionAsync("desktop.workspaces")).toBe("1");
    // Unset again (Configure's Default), it follows the style, and whoever watches it hears when the style changes it.
    await wimp.setOptionAsync("iconbar.layout", "");
    expect(await wimp.getOptionAsync("iconbar.layout")).toBe(BAR_LAYOUTS.Classic);
    const watch = await other.watchOptionsAsync(["iconbar.layout"]);
    await wimp.setOptionAsync("desktop.style", "Modern");
    expect(await wimp.getOptionAsync("iconbar.layout")).toBe(BAR_LAYOUTS.Modern);
    expect(await wimp.getOptionAsync("stored.iconbar.layout")).toBe("");
    expect((await events(other)).map((e) => [e.kind, e.text])).toEqual([["option-changed", "iconbar.layout"]]);
    if (watch.ok) await watch.value.dropAsync();
    await wimp.setOptionAsync("desktop.style", "Classic");
    expect(await wimp.getOptionAsync("style.windows.iconise-to")).toBe("pinboard");
    expect(presetOf("desktop.workspaces", "Modern", "10")).toBe("4");
    expect(presetOf("windows.iconise-to", "Classic", "nowhere")).toBe("pinboard");
  });

  it("lists applications' windows, not boxes, forms, save boxes, unseen consoles or the pinboard", async () => {
    const term = await other.createTerminalAsync("Terminal", 80, 24);
    const viewer = await other.createIconsAsync("/home");
    const text = await other.createTextAsync("Untitled");
    for (const made of [other.createBoxAsync("Message", "Hello", undefined, ["OK"]), other.createFormAsync("Options", []), other.createSaveAsync("Save as", "Text", "file_txt"), other.createPinboardAsync()]) {
      expect((await made).ok).toBe(true);
    }
    const lazy = await other.createConsoleAsync("Console", 80, 24);
    if (!term.ok || !viewer.ok || !text.ok || !lazy.ok) throw new Error("not made");
    const [t, v, x, c] = await Promise.all([term.value.idAsync(), viewer.value.idAsync(), text.value.idAsync(), lazy.value.idAsync()]);
    const listed = await list.listAsync();
    expect(listed.map((w) => [w.id, w.title, w.task, w.kind, w.sprite])).toEqual([
      [t, "Terminal", "Edit", "terminal", "terminal"], [v, "/home", "Edit", "icons", "directory"], [x, "Untitled", "Edit", "text", "!edit"],
    ]);
    expect(listed[0]).toMatchObject({ workspace: 0, iconised: false, focused: false, group: 0, front: true });
    // A console comes onto the list when the page shows it (something was written to it).
    state(c);
    expect((await list.listAsync()).map((w) => w.id)).toContain(c);
  });

  it("desktop 0.34.0: a task names itself and its sprite for the list (another system's application in a process of its own)", async () => {
    const named = await (await user("Runner")).lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.34");
    const win = await named.createTextAsync("Doc"), term = await named.createTerminalAsync("Term", 80, 24);
    if (!win.ok || !term.ok) throw new Error("not made");
    const watch = await list.watchAsync();
    if (!watch.ok) throw new Error(watch.error);
    expect(await named.nameTaskAsync("Sample Task", "x_!sample")).toEqual({ ok: true, value: undefined });
    const ids = [await win.value.idAsync(), await term.value.idAsync()];
    expect((await events(wimp)).map((e) => [e.target, e.text])).toEqual([[ids[0], "task"], [ids[1], "task"]]);
    expect((await list.listAsync()).filter((w) => ids.includes(w.id)).map((w) => [w.task, w.sprite])).toEqual([["Sample Task", "x_!sample"], ["Sample Task", "terminal"]]);
    // (Empty keeps what was said; a sprite's name is lower-case letters, digits and _!.- only.)
    expect((await named.nameTaskAsync("", "")).ok).toBe(true);
    expect(await named.nameTaskAsync("Other", "Bad Name")).toEqual({ ok: false, error: "invalid" });
    expect((await list.listAsync()).find((w) => w.id === ids[0])).toMatchObject({ task: "Sample Task", sprite: "x_!sample" });
    // A name alone leaves the sprite the program's own, never another application's of that name.
    const plain = await (await user("Plain")).lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.34");
    const doc = await plain.createTextAsync("Doc");
    if (!doc.ok) throw new Error(doc.error);
    await plain.nameTaskAsync("Edit", "");
    const pid = await doc.value.idAsync();
    expect((await list.listAsync()).find((w) => w.id === pid)).toMatchObject({ task: "Edit", sprite: "!plain" });
  });

  it("tells a watcher what changes, a drag's moves gathered, and only while it watches", async () => {
    const watch = await list.watchAsync();
    if (!watch.ok) throw new Error(watch.error);
    const win = await other.createTextAsync("Notes");
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    await win.value.setTitleAsync("Notes 2");
    state(id, { focused: true });
    state(id, { focused: true, x: 11 });
    state(id, { focused: true, x: 12 });
    state(id, { focused: true, x: 12, iconised: true });
    state(id, { focused: false, x: 12, iconised: true, workspace: 2, group: 5, front: false });
    await win.value.closeAsync();
    // (Two moves in a row, not yet collected, are one.)
    expect((await events(wimp)).map((e) => [e.kind, e.target, e.text])).toEqual([
      ["windows-changed", id, "opened"], ["windows-changed", id, "title"], ["windows-changed", id, "focus"], ["windows-changed", id, "moved"],
      ["windows-changed", id, "iconised"], ["windows-changed", id, "focus"], ["windows-changed", id, "workspace"], ["windows-changed", id, "group"], ["windows-changed", id, "closed"],
    ]);
    const box = await other.createBoxAsync("Message", "Hello", undefined, ["OK"]);
    if (!box.ok) throw new Error(box.error);
    expect(await events(wimp)).toEqual([]);
    await watch.value.dropAsync();
    await other.createTextAsync("Unheard");
    expect(await events(wimp)).toEqual([]);
  });

  it("acts on listed windows as the user would, through the screen", async () => {
    const win = await other.createTextAsync("Notes");
    const box = await other.createBoxAsync("Message", "Hello", undefined, ["OK"]);
    if (!win.ok || !box.ok) throw new Error("not made");
    const [id, boxId] = [await win.value.idAsync(), await box.value.idAsync()];
    expect(await list.raiseAsync(id)).toBe(true);
    expect(await list.iconiseAsync(id)).toBe(true);
    // Restoring a window that is not iconised does nothing.
    expect(await list.restoreAsync(id)).toBe(false);
    state(id, { iconised: true });
    expect(await list.restoreAsync(id)).toBe(true);
    expect(await list.closeAsync(id)).toBe(true);
    expect(sent("window-act").map((c) => [c.id, c.act])).toEqual([[id, "raise"], [id, "iconise"], [id, "restore"], [id, "close"]]);
    // Closing goes through the screen's close tool: a window that asks is asked (the screen sends the request), not closed.
    await win.value.setAskCloseAsync(true);
    host.user({ type: "window-close-request", id });
    expect((await events(other)).map((e) => e.kind)).toEqual(["close-request"]);
    expect(sent("window-close")).toEqual([]);
    // Boxes, and windows that are not there, are not the window list's.
    for (const target of [boxId, 9999]) {
      expect(await list.raiseAsync(target)).toBe(false);
      expect(await list.closeAsync(target)).toBe(false);
      expect(await list.moveToWorkspaceAsync(target, 0)).toBe(false);
    }
  });

  it("keeps workspaces: how many, which is shown, and moves", async () => {
    const watch = await list.watchAsync();
    if (!watch.ok) throw new Error(watch.error);
    const win = await other.createTerminalAsync("Terminal", 80, 24);
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    await events(wimp);
    expect([await list.workspaceAsync(), await list.workspaceCountAsync()]).toEqual([0, 1]);
    expect(await list.moveToWorkspaceAsync(id, 1)).toBe(false);
    expect(await list.switchWorkspaceAsync(1)).toBe(false);
    await wimp.setOptionAsync("desktop.workspaces", "4");
    expect(await list.workspaceCountAsync()).toBe(4);
    expect(await list.moveToWorkspaceAsync(id, 3)).toBe(true);
    expect(await list.moveToWorkspaceAsync(id, -1)).toBe(true);
    expect(await list.switchWorkspaceAsync(2)).toBe(true);
    expect(host.displayed.slice(-3)).toEqual([{ type: "window-workspace", id, workspace: 3 }, { type: "window-workspace", id, workspace: -1 }, { type: "workspace-show", workspace: 2 }]);
    // The screen says when it shows another; new windows open there.
    host.user({ type: "workspace", current: 2 });
    expect(await list.workspaceAsync()).toBe(2);
    const next = await other.createTextAsync("Here");
    const form = await other.createFormAsync("Dialogue", []);
    if (!next.ok || !form.ok) throw new Error("not made");
    expect((await list.listAsync()).find((w) => w.title === "Here")?.workspace).toBe(2);
    // Fewer workspaces: the one shown is the last that is left.
    await wimp.setOptionAsync("desktop.workspaces", "2");
    expect(await list.workspaceAsync()).toBe(1);
    expect((await events(wimp)).filter((e) => e.kind === "workspace-changed").map((e) => [e.index, e.x])).toEqual([[0, 4], [2, 4], [1, 2]]);
  });

  it("iconises to the task list only while one shows iconised windows, and to the pinboard as soon as it goes", async () => {
    const tasks = await user("Shower", [WINDOWS]);
    const shower = await tasks.lookupAsync<DesktopWindows>(WINDOWS);
    // Classic says the pinboard: a task list changes nothing.
    const first = await shower.presentIconisedAsync();
    if (!first.ok) throw new Error(first.error);
    expect(sent("iconise-to")).toEqual([]);
    await first.value.dropAsync();
    await wimp.setOptionAsync("desktop.style", "Modern");
    expect(sent("iconise-to")).toEqual([]);
    const presenter = await shower.presentIconisedAsync();
    if (!presenter.ok) throw new Error(presenter.error);
    expect(sent("iconise-to").map((c) => c.where)).toEqual(["task list"]);
    // A task list that ends (here, killed) takes the setting with it.
    const modules = await (await user("Killer")).lookupAsync<KernelModules>("ossys:kernel/modules@0.2");
    await modules.killAsync("Shower");
    expect(sent("iconise-to").map((c) => c.where)).toEqual(["task list", "pinboard"]);
    // And the option alone, with a task list, says which.
    const again = await list.presentIconisedAsync();
    if (!again.ok) throw new Error(again.error);
    await wimp.setOptionAsync("windows.iconise-to", "pinboard");
    await wimp.setOptionAsync("windows.iconise-to", "task list");
    expect(sent("iconise-to").map((c) => c.where)).toEqual(["task list", "pinboard", "task list", "pinboard", "task list"]);
  });
});
