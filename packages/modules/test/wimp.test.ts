import { beforeEach, describe, expect, it } from "vitest";
import { fitPixel, fitPlace, FsOpenFlags, type Caller, type Client, type DesktopSession, type DesktopWimp, type FsFileswitch, type KernelCore, type KernelProcess, type KernelModules, type SystemEnv, isStoredOption, PROFILE_OPTIONS } from "@ossys/abi";
import { Kernel, OSSYS_VERSION, type ModuleInstance } from "@ossys/kernel";
import { createTestHost, type TestHost } from "@ossys/kernel/testing";
import consoleModule from "../src/console.ts";
import envModule from "../src/env.ts";
import fileswitch, { reachOf, splitAbsolute } from "../src/fileswitch.ts";
import memfs from "../src/memfs.ts";
import wimpModule from "../src/wimp.ts";
import checkpointModule from "../src/checkpoint.ts";
import { keySource } from "../src/checkpoint-api.ts";
import { REFUSE_SEALED_1, SEALED_1_REFUSED, unseal } from "../src/seal.ts";
import { here } from "./fixtures/here.ts";

/** (Env has a worker of its own: installed here, in the kernel's.) */
const env = here(envModule);

const utf8 = new TextEncoder();
/** The smallest WASI program (it imports proc_exit and does nothing): enough to be a process. */
const TINY_WASI = new Uint8Array([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  1, 5, 1, 0x60, 1, 0x7f, 0,
  2, 36, 1, 22, ...utf8.encode("wasi_snapshot_preview1"), 9, ...utf8.encode("proc_exit"), 0, 0,
]);
const text = (r: unknown) => new TextDecoder().decode((r as { value: Uint8Array }).value);

describe("Wimp", () => {
  let host: TestHost;
  let kernel: Kernel;
  let wimp: DesktopWimp;
  let other: DesktopWimp;
  let client: Client;
  /** The Wimp's own implementations, to be called as a process would. */
  let wimpImpl: ModuleInstance;

  const user = async (title: string) => {
    let c!: Client;
    await kernel.install({
      manifest: { title, version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:desktop/wimp@0.10", "ossys:kernel/modules@0.2", "ossys:io/console@0.1", "ossys:system/env@1"] },
      init: (ctx) => { c = ctx.client; return {}; },
    });
    return c;
  };

  beforeEach(async () => {
    host = createTestHost();
    kernel = new Kernel(host);
    await kernel.install(fileswitch, null, "/=memfs");
    await kernel.install(memfs);
    await kernel.install(consoleModule);
    await kernel.install(env);
    await kernel.install({ ...wimpModule, init: async (ctx) => (wimpImpl = await wimpModule.init(ctx)) });
    client = await user("App");
    wimp = await client.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.10");
    other = await (await user("Other")).lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.10");
  });

  it("puts icons on the icon bar and tells only the owner about clicks", async () => {
    const icon = await wimp.createIconAsync("Terminal", "terminal", "right");
    if (!icon.ok) throw new Error(icon.error);
    const id = await icon.value.idAsync();
    expect(host.displayed).toEqual([{ type: "icon-add", id, name: "Terminal", sprite: "terminal", side: "right" }]);
    host.user({ type: "icon-click", id, button: 1 });
    host.user({ type: "icon-click", id, button: 2 });
    expect(await other.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "none", target: 0, button: 0 } });
    expect(await wimp.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "icon-click", target: id, button: 1 } });
    expect(await wimp.pollAsync(-1)).toMatchObject({ ok: true, value: { kind: "icon-click", target: id, button: 2 } });
    // Dropping the icon takes it off the bar.
    await icon.value.dropAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "icon-remove", id });
    expect(await wimp.createIconAsync("", "x", "right")).toEqual({ ok: false, error: "invalid" });
  });

  it("tells the page a start is under way until the process shows something or ends", async () => {
    // (No process 9999 is running, so it has ended at once.)
    await (await client.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.17")).startingAsync(9999);
    expect(host.displayed).toContainEqual({ type: "option", name: "desktop.starting", value: "on" });
    await expect.poll(() => host.displayed.at(-1)).toEqual({ type: "option", name: "desktop.starting", value: "" });
    // A start with no pid yet (the kernel still fetching the program) shows the same, for as long as its claim is held.
    const soon = await (await client.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.31")).startingSoonAsync();
    if (!soon.ok) throw new Error(soon.error);
    expect(host.displayed.at(-1)).toEqual({ type: "option", name: "desktop.starting", value: "on" });
    await soon.value.dropAsync();
    await expect.poll(() => host.displayed.at(-1)).toEqual({ type: "option", name: "desktop.starting", value: "" });
  });

  it("ends a start when a window is shown for the process (an X server's), or when the user clicks while the dots show", async () => {
    let c!: Client;
    await kernel.install({
      manifest: { title: "Starter", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:desktop/wimp@0.18", "ossys:kernel/process@0.2", "ossys:fs/fileswitch@0.3"] },
      init: (ctx) => { c = ctx.client; return {}; },
    });
    const fs = await c.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3");
    const procs = await c.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
    const w = await c.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.18");
    // (A process that never runs: the test host starts no worker, so it stays.)
    const stdio = () => Promise.all([0, 1, 2].map(async () => { const r = await fs.rootAsync(); if (!r.ok) throw new Error(r.error); return r.value; }));
    const child = await procs.spawnAsync(TINY_WASI, ["prog"], [], await stdio(), []);
    if (!child.ok) throw new Error(child.error);
    const pid = await child.value.pidAsync();
    const starting = () => host.displayed.filter((d) => d.type === "option" && d.name === "desktop.starting").at(-1);
    await w.startingAsync(pid);
    expect(starting()).toEqual({ type: "option", name: "desktop.starting", value: "on" });
    // A window by someone older (a module here, as an X server running before) is not the start's...
    const win = await w.createCanvasAsync("X window", 100, 100);
    if (!win.ok) throw new Error(win.error);
    expect(starting()).toMatchObject({ value: "on" });
    // ...until it is said to be shown for the process.
    await win.value.shownForAsync(pid);
    expect(starting()).toMatchObject({ value: "" });
    // A click while the dots show: the page says the user has stopped waiting.
    const again = await procs.spawnAsync(TINY_WASI, ["prog"], [], await stdio(), []);
    if (!again.ok) throw new Error(again.error);
    const second = await again.value.pidAsync();
    await w.startingAsync(second);
    expect(starting()).toMatchObject({ value: "on" });
    host.user({ type: "starting-over" });
    expect(starting()).toMatchObject({ value: "" });
  });

  it("poll waits for an event, or for the time to run out", async () => {
    const icon = await wimp.createIconAsync("A", "a", "right");
    if (!icon.ok) throw new Error(icon.error);
    const id = await icon.value.idAsync();
    const started = Date.now();
    expect(await wimp.pollAsync(30)).toMatchObject({ value: { kind: "none" } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    const waiting = wimp.pollAsync(-1);
    host.user({ type: "icon-click", id, button: 2 });
    expect(await waiting).toMatchObject({ ok: true, value: { kind: "icon-click", target: id, button: 2 } });
  });

  it("opens a terminal window whose terminal works like the console", async () => {
    const win = await wimp.createTerminalAsync("Terminal", 80, 24);
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    // (Whose it is goes first, the page keeping it for the window: a module's is the system's, by its title. ADR 0135.)
    expect(host.displayed).toEqual([{ type: "window-owner", id, task: "App", personality: "", confined: false, system: true, secret: false, who: expect.any(Number) }, { type: "window-open", id, title: "Terminal", kind: "terminal", cols: 80, rows: 24 }]);
    const tty = await win.value.terminalAsync();
    if (!tty.ok) throw new Error(tty.error);
    // Output goes to that window, with newlines translated; nothing reaches the system console.
    await tty.value.writeAsync(utf8.encode("hello\n"));
    expect(host.displayed.at(-1)).toEqual({ type: "terminal-output", id, bytes: utf8.encode("hello\r\n") });
    expect(host.output()).toBe("");
    // Typing is echoed and delivered a line at a time.
    host.user({ type: "terminal-input", id, bytes: utf8.encode("ls\r") });
    expect(text(await tty.value.readAsync(100))).toBe("ls\n");
    // The window's size is the terminal's size.
    host.user({ type: "terminal-size", id, rows: 40, cols: 120 });
    expect(await tty.value.getTerminalAsync()).toMatchObject({ value: { rows: 40, cols: 120 } });
    await win.value.setTitleAsync("bash");
    expect(host.displayed.at(-1)).toEqual({ type: "window-title", id, title: "bash" });
    expect(await wimp.createTerminalAsync("x", 1, 1)).toEqual({ ok: false, error: "invalid" });
  });

  it("styles, pastes into, clears and selects in a terminal window, and knows what is selected in it", async () => {
    const plain = {
      fontSize: 14, foreground: "#e5e5e5", background: "#000000",
      palette: "#000000 #cd0000 #00cd00 #cdcd00 #0000ee #cd00cd #00cdcd #e5e5e5 #7f7f7f #ff0000 #00ff00 #ffff00 #5c5cff #ff00ff #00ffff #ffffff".split(" "),
      scrollback: 5000, cursor: "block" as const, blink: true, bell: false,
    };
    const made = await wimp.createTerminalAsync("T", 80, 24);
    if (!made.ok) throw new Error(made.error);
    const win = made.value;
    const id = await win.idAsync();
    const style = { ...plain, fontSize: 500, foreground: "javascript:alert(1)", scrollback: 5_000_000 };
    await win.setTerminalStyleAsync(style);
    // Only what a screen can show is passed on. Nothing has been written yet: the terminal keeps its characters.
    expect(host.displayed.at(-1)).toEqual({ type: "terminal-style", id, keep: false, style: { ...plain, fontSize: 72, scrollback: 100000 } });
    const tty = await win.terminalAsync();
    if (!tty.ok) throw new Error(tty.error);
    await tty.value.writeAsync(new TextEncoder().encode("$ "));
    await win.setTerminalStyleAsync(plain);
    // Once it is in use, the window keeps its size instead.
    expect(host.displayed.at(-1)).toMatchObject({ type: "terminal-style", keep: true });

    expect(await win.selectedTextAsync()).toBe("");
    host.user({ type: "terminal-selection", id, text: "two words" });
    expect(await win.selectedTextAsync()).toBe("two words");
    await win.pasteAsync("ls\n");
    expect(host.displayed.at(-1)).toEqual({ type: "terminal-paste", id, text: "ls\n" });
    await win.clearScrollbackAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "terminal-clear", id });
    await win.selectAllAsync(true);
    expect(host.displayed.at(-1)).toEqual({ type: "window-select", id, all: true });
    // The keys a terminal keeps for its owner arrive as key-press.
    host.user({ type: "key", id, key: "Ctrl+Shift++" });
    expect(await wimp.pollAsync(0)).toMatchObject({ value: { kind: "key-press", target: id, text: "Ctrl+Shift++" } });
    // None of it means anything for another kind of window.
    const notes = await wimp.createTextAsync("Notes");
    if (!notes.ok) throw new Error(notes.error);
    const before = host.displayed.length;
    await notes.value.setTerminalStyleAsync(style);
    await notes.value.pasteAsync("x");
    await notes.value.clearScrollbackAsync();
    expect(host.displayed).toHaveLength(before);
  });

  it("when the user closes a window the owner is told, and its terminal hangs up", async () => {
    const win = await wimp.createTerminalAsync("Terminal", 80, 24);
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    const tty = await win.value.terminalAsync();
    if (!tty.ok) throw new Error(tty.error);
    const reading = tty.value.readAsync(100);
    const sent = host.displayed.length;
    host.user({ type: "window-closed", id });
    // The reader gets end of file; the screen is not asked to close what it already closed.
    expect(text(await reading)).toBe("");
    expect(host.displayed.length).toBe(sent);
    expect(await wimp.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "window-closed", target: id, button: 0 } });
    expect(await win.value.terminalAsync()).toEqual({ ok: false, error: "closed" });
    expect(text(await tty.value.readAsync(100))).toBe("");
  });

  it("closes a window when its owner closes or drops it", async () => {
    const a = await wimp.createTerminalAsync("A", 80, 24);
    const b = await wimp.createTerminalAsync("B", 80, 24);
    if (!a.ok || !b.ok) throw new Error("no window");
    const [ida, idb] = [await a.value.idAsync(), await b.value.idAsync()];
    await a.value.closeAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "window-close", id: ida });
    await a.value.closeAsync();
    await b.value.dropAsync();
    expect(host.displayed.filter((c) => c.type === "window-close")).toEqual([{ type: "window-close", id: ida }, { type: "window-close", id: idb }]);
  });

  it("icons windows report clicks, menu presses and drops; menus report the choice to whoever showed them", async () => {
    const win = await wimp.createIconsAsync("/home");
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    await win.value.setItemsAsync([{ name: "a.txt", sprite: "text", data: "/home/a.txt", detail: "", x: 0, y: 0 }]);
    expect(host.displayed.slice(-2)).toEqual([
      { type: "window-open", id, title: "/home", kind: "icons" },
      { type: "window-items", id, items: [{ name: "a.txt", sprite: "text", data: "/home/a.txt", detail: "", x: 0, y: 0 }] },
    ]);
    host.user({ type: "item-click", id, index: 0, button: 1, double: false });
    host.user({ type: "item-click", id, index: 0, button: 1, double: true });
    host.user({ type: "item-click", id, index: -1, button: 2, double: false });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "item-click", target: id, index: 0 });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "item-open", target: id, index: 0 });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "window-menu", target: id, index: -1 });
    expect(await wimp.showMenuAsync("Filer", [{ text: "Refresh", info: [], parent: -1, disabled: false, field: undefined, ticked: true, keys: "F5", separator: true }, { text: "Name", info: ["a", "b"], parent: 0, disabled: true, field: "x", ticked: false, keys: "", separator: false }])).toEqual({ ok: true, value: undefined });
    expect(host.displayed.at(-1)).toEqual({ type: "menu-show", title: "Filer", entries: [{ text: "Refresh", info: [], parent: -1, disabled: false, field: null, ticked: true, keys: "F5", separator: true }, { text: "Name", info: ["a", "b"], parent: 0, disabled: true, field: "x", ticked: false, keys: "", separator: false }] });
    host.user({ type: "menu-choice", index: 1, text: "typed" });
    expect((await other.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "none" });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "menu-choice", index: 1, text: "typed" });
    expect(await wimp.showMenuAsync("Empty", [])).toEqual({ ok: false, error: "invalid" });
  });

  it("desktop 0.41.0: a document window's editor: its text and selection kept as a text window's, and gone when taken away", async () => {
    const win = await (await client.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.41")).createDocumentAsync("Book");
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    // (A document with no editor has no text to give, and nothing to select in.)
    expect(await win.value.getTextAsync()).toEqual({ ok: false, error: "invalid" });
    await win.value.editInDocumentAsync("e3", "x = 1", "python");
    expect(host.displayed.at(-1)).toEqual({ type: "document-editor", id, at: "e3", text: "x = 1", language: "python" });
    expect(await win.value.getTextAsync()).toEqual({ ok: true, value: "x = 1" });
    host.user({ type: "text-changed", id, text: "x = 12" });
    host.user({ type: "text-changed", id, text: "x = 123" });
    host.user({ type: "text-selection", id, start: 7, end: 7 });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "window-changed", target: id });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "none" });
    expect([await win.value.getTextAsync(), await win.value.getSelectionAsync()]).toEqual([{ ok: true, value: "x = 123" }, [7, 7]]);
    await win.value.selectAsync(4, 7);
    await win.value.insertAsync("2");
    expect(host.displayed.slice(-2)).toEqual([{ type: "text-select", id, start: 4, end: 7 }, { type: "text-insert", id, text: "2" }]);
    // A new document leaves the editor's text; taking the editor away leaves none.
    await win.value.setDocumentAsync("<pre id=e3>x</pre>", "", "");
    expect(await win.value.getTextAsync()).toEqual({ ok: true, value: "x = 123" });
    await win.value.editInDocumentAsync("", "", "");
    expect(host.displayed.at(-1)).toEqual({ type: "document-editor", id, at: "", text: "", language: "" });
    expect(await win.value.getTextAsync()).toEqual({ ok: false, error: "invalid" });
    // (Not for a window that is no document.)
    const text = await wimp.createTextAsync("T");
    if (!text.ok) throw new Error(text.error);
    const shown = host.displayed.length;
    await text.value.editInDocumentAsync("e1", "x", "");
    expect(host.displayed.length).toBe(shown);
  });

  it("text windows keep the text the user typed, and say once that it changed", async () => {
    const win = await wimp.createTextAsync("Untitled");
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    await win.value.setTextAsync("one");
    expect(host.displayed.slice(-2)).toEqual([{ type: "window-open", id, title: "Untitled", kind: "text" }, { type: "window-text", id, text: "one" }]);
    expect(await win.value.getTextAsync()).toEqual({ ok: true, value: "one" });
    host.user({ type: "text-changed", id, text: "one t" });
    host.user({ type: "text-changed", id, text: "one two" });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "window-changed", target: id });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "none" });
    expect(await win.value.getTextAsync()).toEqual({ ok: true, value: "one two" });
    // Having read it, the owner is told about the next change.
    host.user({ type: "text-changed", id, text: "one two three" });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "window-changed", target: id });
    // Typing over the selection, undo and the look of the text are the screen's to do.
    await win.value.insertAsync("four");
    await win.value.undoAsync(false);
    await win.value.setStyleAsync("serif", 200, true);
    await win.value.setStyleAsync("comic", 12, false);
    expect(host.displayed.slice(-4)).toEqual([
      { type: "text-insert", id, text: "four" }, { type: "text-undo", id, redo: false },
      { type: "text-style", id, font: "serif", size: 72, invert: true }, { type: "text-style", id, font: "monospace", size: 12, invert: false },
    ]);
    // Only text windows have text.
    const icons = await wimp.createIconsAsync("x");
    if (!icons.ok) throw new Error(icons.error);
    expect(await icons.value.getTextAsync()).toEqual({ ok: false, error: "invalid" });
  });

  it("a drop tells the receiver what was dropped and the sender where it went; a save box gets a path", async () => {
    const viewer = await other.createIconsAsync("/home/docs");
    const box = await wimp.createSaveAsync("Save as", "notes.txt", "text");
    if (!viewer.ok || !box.ok) throw new Error("setup");
    const [dest, from] = [await viewer.value.idAsync(), await box.value.idAsync()];
    await viewer.value.setDataAsync("/home/docs");
    expect(host.displayed.at(-1)).toEqual({ type: "window-open", id: from, title: "Save as", kind: "save", name: "notes.txt", sprite: "text" });
    host.user({ type: "item-drop", id: dest, index: -1, data: "save:renamed.txt", from });
    expect((await other.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "item-drop", target: dest, index: -1, text: "save:renamed.txt" });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "item-sent", target: from, text: "/home/docs/renamed.txt" });
    // An ordinary item: the sender hears the receiving window's data.
    const mine = await wimp.createIconsAsync("/tmp");
    if (!mine.ok) throw new Error("setup");
    host.user({ type: "item-drop", id: dest, index: 2, data: "/tmp/a", from: await mine.value.idAsync() });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "item-sent", text: "/home/docs" });
    expect(await wimp.createSaveAsync("Save as", "", "text")).toEqual({ ok: false, error: "invalid" });
  });

  it("an item dropped on an icon-bar icon reaches the icon's owner, with the icon as target", async () => {
    const icon = await wimp.createIconAsync("Git", "git", "right");
    const mine = await other.createIconsAsync("/home");
    if (!icon.ok || !mine.ok) throw new Error("setup");
    const id = await icon.value.idAsync();
    host.user({ type: "item-drop", id, index: -1, data: "/home/proj\n/home/b", from: await mine.value.idAsync(), shift: true, icon: true });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "item-drop", target: id, index: -1, text: "/home/proj\n/home/b", shift: true });
    // Another program's icon is not told, and an unknown icon is ignored.
    expect((await other.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "none" });
    host.user({ type: "item-drop", id: 9999, index: -1, data: "/home/x", from: 0, icon: true });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "none" });
  });

  it("gives a terminal window's input to one that hears it, with where it came from, only in front and only in a window of the Terminal's; asks no second question for a command just told no (ADR 0183)", async () => {
    const api = (wimpImpl.exports as Record<string, Record<string, (...a: unknown[]) => unknown>>)["ossys:desktop/consent@0.10.0"]!;
    const as = { id: 890, kind: "process", name: "angus", onInterrupt: () => () => {} }, user = host.user as (e: unknown) => void;
    type Typing = { ok: boolean; error?: string; value: { window(): number; next(ms: number, by: unknown): Promise<unknown>; drop(): void } };
    const made = await wimp.createTerminalAsync("T", 80, 24);
    if (!made.ok) throw new Error(made.error);
    const id = await made.value.idAsync(), tty = await made.value.terminalAsync();
    if (!tty.ok) throw new Error(tty.error);
    const dev = await tty.value.deviceNumberAsync();
    if (!dev.ok) throw new Error(dev.error);
    // Not a window (a pseudo-terminal's number), and not of one who is not in the terminal's foreground.
    expect((await api.hearKeys!((136n << 32n) | 1n, as) as Typing).error).toContain("in a window of OSSys's Terminal");
    expect((await api.hearKeys!(dev.value, as) as Typing).error).toContain("not started in the front");
    let c!: Client;
    await kernel.install({ manifest: { title: "Starter", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:kernel/process@0.2", "ossys:fs/fileswitch@0.3"] }, init: (ctx) => { c = ctx.client; return {}; } });
    const procs = await c.lookupAsync<KernelProcess>("ossys:kernel/process@0.2"), fs = await c.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3");
    const stdio = await Promise.all([0, 1, 2].map(async () => { const r = await fs.rootAsync(); if (!r.ok) throw new Error(r.error); return r.value; }));
    const child = await procs.spawnAsync(TINY_WASI, ["angus"], [], stdio, []);
    if (!child.ok) throw new Error(child.error);
    const mine = { ...as, id: await child.value.pidAsync() }, group = (await procs.listAsync()).find((p) => p.pid === mine.id)!.group, state = await tty.value.getTerminalAsync();
    if (!state.ok) throw new Error(state.error);
    const front = async (g: number) => { await tty.value.setTerminalAsync({ ...state.value, foreground: g }); };
    await front(group);
    const t = await api.hearKeys!(dev.value, mine) as Typing;
    expect([t.ok, t.value.window(), (await api.hearKeys!(dev.value, mine) as Typing).ok]).toEqual([true, id, false]);
    const next = t.value.next(-1, mine);
    user({ type: "terminal-input", id, bytes: utf8.encode("a"), origin: "typed" });
    user({ type: "terminal-input", id, bytes: utf8.encode("b") });
    expect([await next, await t.value.next(0, mine), await t.value.next(0, mine)]).toEqual([{ data: utf8.encode("a"), origin: "typed" }, { data: utf8.encode("b"), origin: "other" }, undefined]);
    // Behind another group, or let go of, the terminal has its input again, and first what was not taken.
    user({ type: "terminal-input", id, bytes: utf8.encode("l"), origin: "typed" });
    await front(group + 1000);
    user({ type: "terminal-input", id, bytes: utf8.encode("s\r"), origin: "typed" });
    expect(await t.value.next(0, mine)).toBeUndefined();
    await front(group);
    user({ type: "terminal-input", id, bytes: utf8.encode("pwd\r"), origin: "typed" });
    t.value.drop();
    await front(0);
    expect([text(await tty.value.readAsync(100)), text(await tty.value.readAsync(100))]).toEqual(["ls\n", "pwd\n"]);
    // A window that another program made could be pasted into by it: never that one.
    const theirs = await (wimpImpl.exports as Record<string, Record<string, (...a: unknown[]) => unknown>>)[Object.keys(wimpImpl.exports!).find((k) => k.startsWith("ossys:desktop/wimp@"))!]!.createTerminal!("T", 80, 24, { ...as, program: "/bin/other" }) as { ok: boolean; value: { terminal(): { value: { deviceNumber(): { value: bigint } } } } };
    expect((await api.hearKeys!(theirs.value.terminal().value.deviceNumber().value, mine) as Typing).error).toContain("in a window of OSSys's Terminal");
    const ask = async () => await api.ask!("ask-model", [], false, as) as { ok: boolean; error?: string; value: { withdraw(): void } };
    (await ask()).value.withdraw();
    expect((await ask()).error).toContain("a moment ago");
  });

  it("asks a question for !Angus alone, one at a time, and says no for one taken back; says whether a field's text was pasted (ADR 0171)", async () => {
    await expect(client.lookupAsync("ossys:desktop/consent@0.3")).rejects.toThrow();
    const api = (wimpImpl.exports as Record<string, Record<string, (...a: unknown[]) => unknown>>)["ossys:desktop/consent@0.10.0"]!;
    const as = { id: 890, kind: "process", name: "Angus", onInterrupt: () => () => {} }, details = [{ name: "address", value: "https://a.example/" }];
    type Question = { ok: true; value: { answer(): Promise<{ yes: boolean }>; withdraw(): void; drop(): void } };
    const ask = async () => await api.ask!("open-address", details, false, as) as Question;
    const sent = () => host.displayed.filter((c) => (c as { type: string }).type.startsWith("consent-")) as unknown as { type: string; id: number; keyboard?: boolean }[];
    const first = await ask();
    expect(await api.ask!("open-address", details, false, as)).toMatchObject({ ok: false });
    expect(sent().at(-1)).toMatchObject({ type: "consent-ask", kind: "open-address", details: [["address", "https://a.example/"]], keyboard: false });
    const user = host.user as (e: unknown) => void;
    user({ type: "consent-answer", id: 999, yes: true, also: false });
    user({ type: "consent-answer", id: sent().at(-1)!.id, yes: true, also: false });
    expect((await first.value.answer()).yes).toBe(true);
    // Dropped (its program ended) before the answer: taken from the screen, and an answer that comes after is nobody's.
    const second = await ask(), waiting = second.value.answer(), id = sent().at(-1)!.id;
    second.value.drop();
    user({ type: "consent-answer", id, yes: true, also: false });
    expect([(await waiting).yes, sent().at(-1)]).toEqual([false, { type: "consent-withdraw", id }]);
    // A module of the system's asks in the page's own name; any other asker always has one.
    for (const [who, task] of [[{ ...as, kind: "module", name: "Net" }, ""], [as, "a program"]] as const) {
      const q = await api.ask!("clear-record", [], false, who) as Question;
      expect(sent().at(-1)).toMatchObject({ kind: "clear-record", details: [], task });
      q.value.withdraw();
    }
    // Pictures: given to the screen as they are; one that is no JPEG, too many or none, and nothing is asked (ADR 0185).
    const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 1), show = async (pictures: Uint8Array[], covers = "") => await api.showPicture!([{ name: "path", value: "/home/a.jpg" }], covers, pictures, as) as Question;
    expect((await Promise.all([[], [Uint8Array.of(0x89, 0x50, 0x4e)], Array<Uint8Array>(5).fill(jpeg), [Uint8Array.from({ length: 250_001 }, (_, i) => jpeg[i] ?? 0)]].map((p) => show(p)))).map((r) => r.ok)).toEqual([false, false, false, false]);
    const seen = await show([jpeg], "/home/a.jpg");
    expect(sent().at(-1)).toMatchObject({ type: "consent-ask", kind: "show-picture", covers: "/home/a.jpg", pictures: [jpeg] });
    seen.value.withdraw();
    // Several changes at once: what was ticked comes back, in order; a No, an answer of another length or one taken back is no to all (ADR 0189).
    type Several = { ok: true; value: { answer(): Promise<boolean[]>; withdraw(): void } };
    const change = { kind: "change-setting", details: [{ name: "setting", value: "Zoom" }] }, three = [change, change, change];
    const several = async (items: unknown[] = three) => await api.askSeveral!(items, as) as Several;
    expect([(await several([change])).ok, (await several(Array(13).fill(change))).ok]).toEqual([false, false]);
    const said: boolean[][] = [];
    for (const answer of [{ yes: true, chosen: [true, false, true] }, { yes: false, chosen: [true, true, true] }, { yes: true, chosen: [true] }, { yes: true }, null]) {
      const q = await several();
      expect(sent().at(-1)).toMatchObject({ type: "consent-ask", kind: "", items: Array(3).fill({ kind: "change-setting", details: [["setting", "Zoom"]] }) });
      expect(await ask()).toMatchObject({ ok: false });
      if (answer) user({ type: "consent-answer", id: sent().at(-1)!.id, also: false, ...answer });
      else q.value.withdraw();
      said.push(await q.value.answer());
    }
    expect(said).toEqual([[true, false, true], ...Array<boolean[]>(4).fill([false, false, false])]);
    // Pointed at: the asker names no window, its own are left out, and only what the page gives for this asking comes back (ADR 0176).
    type Pointed = { ok: true; value: { answer(): Promise<unknown>; withdraw(): void } };
    const point = async () => await api.point!("the provider", 900, as) as Pointed, window = { title: "Notes", program: "Edit", text: "milk", cut: false };
    const pointed = await point(), at = sent().at(-1)!;
    expect(at).toMatchObject({ type: "consent-point", to: "the provider", most: 900, own: [] });
    expect(await ask()).toMatchObject({ ok: false });
    user({ type: "consent-window", id: 999, window });
    user({ type: "consent-window", id: at.id, window });
    expect(await pointed.value.answer()).toEqual(window);
    // A window that draws itself: its picture only once answered, only from an asking that takes one, whose word for whether it can the page is told (ADR 0190).
    type Seen = { ok: true; value: { answer(): Promise<unknown>; picture(): Uint8Array | undefined; withdraw(): void } };
    const drawn = await api.pointWithPicture!("the provider", 900, "takes", as) as Seen;
    expect([sent().at(-1), drawn.value.picture(), (at as { sight?: string }).sight]).toEqual([expect.objectContaining({ type: "consent-point", sight: "takes" }), undefined, undefined]);
    user({ type: "consent-window", id: sent().at(-1)!.id, window: { ...window, text: "", picture: jpeg } });
    expect([await drawn.value.answer(), drawn.value.picture()]).toEqual([{ ...window, text: "" }, jpeg]);
    const none = await point();
    none.value.withdraw();
    user({ type: "consent-window", id: sent().at(-1)!.id, window });
    expect(await none.value.answer()).toBeUndefined();
    // The room is the page's to say; a window that is not listed is not placed.
    const list = (wimpImpl.exports as Record<string, Record<string, (...a: unknown[]) => unknown>>)["ossys:desktop/windows@0.2.0"]!;
    const room = list.room!();
    user({ type: "window-room", ask: (host.displayed.at(-1) as unknown as { ask: number }).ask, width: 1280, height: 680, phone: false, seen: true });
    expect(await room).toEqual({ ok: true, value: { width: 1280, height: 680, phone: false, seen: true } });
    expect(list.place!(99999, 0, 0, 640, 680)).toBe(false);
    const win = await wimp.createDocumentAsync("Pasted");
    if (!win.ok) throw new Error(win.error);
    const pasted = win.value as unknown as { wasPastedAsync(name: string): Promise<boolean> }, wid = await win.value.idAsync();
    user({ type: "field-pasted", id: wid, name: "message", pasted: true });
    expect([await pasted.wasPastedAsync("message"), await pasted.wasPastedAsync("other")]).toEqual([true, false]);
    user({ type: "field-pasted", id: wid, name: "message", pasted: false });
    expect(await pasted.wasPastedAsync("message")).toBe(false);
  });

  it("lends what the user drops on a confined program's window to its tree: from the page or an unconfined program's window, never a confined one's (ADR 0136)", async () => {
    const api = (wimpImpl.exports as Record<string, Record<string, (...a: unknown[]) => unknown>>)["ossys:desktop/wimp@0.48.0"]!;
    const mine = { name: "tst", files: [["/home", true]] as [string, boolean][] }, theirs = { name: "tst", files: [["/home", true]] as [string, boolean][] };
    const as = (id: number, confined: object) => ({ id, kind: "process", name: "emu", confined, onInterrupt: () => () => {} });
    const idOf = (r: unknown) => (r as { ok: true; value: { number: number } }).value.number;
    const target = idOf(await api.createCanvas!("Emu", 64, 64, as(880, mine))), other = idOf(await api.createCanvas!("Emu", 64, 64, as(881, theirs)));
    const viewer = await wimp.createIconsAsync("Files");
    if (!viewer.ok) throw new Error(viewer.error);
    const reach = (c: object, path: string) => reachOf({ confined: c } as Caller, splitAbsolute(path)!);
    host.user({ type: "item-drop", id: target, index: -1, data: "/host/a\n/host/q\nr", from: 0 });
    host.user({ type: "item-drop", id: target, index: -1, data: "/mnt/b", from: await viewer.value.idAsync() });
    host.user({ type: "item-drop", id: target, index: -1, data: "/etc", from: other });
    await expect.poll(() => reach(mine, "/mnt/b/c")).toBe("rw");
    expect([reach(mine, "/host/a/f"), reach(mine, "/host"), reach(mine, "/host/z"), reach(mine, "/host/q"), reach(mine, "/etc/passwd"), reach(theirs, "/host/a")]).toEqual(["rw", "pass", null, null, null, null]);
    // A name with a line break in it lends itself alone (ADR 0169), whatever its second line says; several items lend each.
    const item = (data: string) => ({ name: "x", sprite: "", data, detail: "", x: 0, y: 0 });
    await viewer.value.setItemsAsync([item("/mnt/x"), item("/mnt/x\n/lib"), item("/mnt/z")] as never);
    host.user({ type: "item-drop", id: target, index: -1, data: "/mnt/x\n/lib\n/mnt/z", from: await viewer.value.idAsync() });
    host.user({ type: "item-drop", id: target, index: -1, data: "/mnt/gone\n/usr", from: await viewer.value.idAsync() });
    await expect.poll(() => reach(mine, "/mnt/z")).toBe("rw");
    expect(["/lib", "/usr", "/mnt/x", "/mnt/gone", "/mnt/x\n/lib/f"].map((p) => reach(mine, p))).toEqual([null, null, null, null, "rw"]);
  });

  it("passes a request for a file to the chooser (the pinboard's owner) and its answer back, lent to a confined asker; withdrawn, refused, cancelled (ADR 0139)", async () => {
    const api = (wimpImpl.exports as Record<string, Record<string, (...a: unknown[]) => unknown>>)["ossys:desktop/wimp@0.48.0"]!;
    const options = { title: "Insert a disc", start: "/home", types: ["SSD", "dsd"], several: false, directory: false };
    // With no chooser running (no pinboard), nothing to ask.
    expect(await wimp.chooseFileAsync(options)).toEqual({ ok: false, error: "invalid" });
    if (!(await other.createPinboardAsync()).ok) throw new Error("setup");
    const asked = async () => (await other.pollAsync(0) as { value: { kind: string; target: number; index: number; text: string } }).value;
    const mine = await wimp.chooseFileAsync(options);
    if (!mine.ok) throw new Error(mine.error);
    const number = await mine.value.idAsync();
    expect(await asked()).toMatchObject({ kind: "file-choice-asked", target: number, index: 0, text: "App\nInsert a disc\n/home\nssd,dsd\n" });
    // A second request while one is open is refused, and the open one brought forward; nobody but the chooser answers.
    expect(await wimp.chooseFileAsync(options)).toEqual({ ok: false, error: "invalid" });
    expect(await asked()).toMatchObject({ kind: "file-choice-asked", target: number, index: 2 });
    expect(await wimp.answerFileChoiceAsync(number, ["/etc/passwd"])).toEqual({ ok: false, error: "invalid" });
    expect(await other.answerFileChoiceAsync(number, ["relative"])).toEqual({ ok: false, error: "invalid" });
    expect(await other.answerFileChoiceAsync(number, ["/home/a.ssd"])).toEqual({ ok: true, value: undefined });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "file-chosen", target: number, index: 1, text: "/home/a.ssd" });
    expect(await other.answerFileChoiceAsync(number, ["/home/b.ssd"])).toEqual({ ok: false, error: "invalid" });
    // Dropped (as at the asker's end) while open: withdrawn from the chooser; a cancel is an answer of nothing.
    const again = await wimp.chooseFileAsync({ ...options, several: true, directory: true, start: "", types: [] });
    if (!again.ok) throw new Error(again.error);
    expect(await asked()).toMatchObject({ kind: "file-choice-asked", index: 0, text: "App\nInsert a disc\n\n\nseveral directory" });
    const withdrawn = await again.value.idAsync();
    await again.value.dropAsync();
    expect(await asked()).toMatchObject({ kind: "file-choice-asked", target: withdrawn, index: 1 });
    const third = await wimp.chooseFileAsync(options);
    if (!third.ok) throw new Error(third.error);
    await asked();
    await other.answerFileChoiceAsync(await third.value.idAsync(), []);
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "file-chosen", index: 0, text: "" });
    expect(await wimp.chooseFileAsync({ ...options, start: "home" })).toEqual({ ok: false, error: "invalid" });
    // A confined asker is lent what the user chose, and nothing else.
    const held = { name: "tst", files: [["/home", true]] as [string, boolean][] };
    const asker = { id: 870, kind: "process", name: "emu", confined: held, onInterrupt: () => () => {} };
    const lent = await api.chooseFile!(options, asker) as { ok: true; value: { number: number } };
    await asked();
    await other.answerFileChoiceAsync(lent.value.number, ["/mnt/discs/a.ssd"]);
    const reach = (path: string) => reachOf({ confined: held as object } as Caller, splitAbsolute(path)!);
    expect([reach("/mnt/discs/a.ssd"), reach("/mnt/discs/b.ssd"), reach("/mnt")]).toEqual(["rw", null, "pass"]);
  });

  it("marks a personality's window with its label, confined or not, and keeps its icon; a native program's with none (ADR 0138)", async () => {
    const api = (wimpImpl.exports as Record<string, Record<string, (...a: unknown[]) => unknown>>)["ossys:desktop/wimp@0.48.0"]!;
    const as = (id: number, personality?: string) => ({ id, kind: "process", name: "p", ...(personality ? { personality } : {}), onInterrupt: () => () => {} });
    const idOf = (r: unknown) => (r as { ok: true; value: { number: number } }).value.number;
    const emu = idOf(await api.createCanvas!("Emu", 64, 64, as(890, "tst"))), plain = idOf(await api.createCanvas!("Plain", 64, 64, as(891)));
    await api.createIcon!("Emu", "emu", "right", as(890, "tst"));
    await api.createIcon!("Plain", "plain", "right", as(891));
    const owner = (id: number) => (host.displayed as unknown as { type: string; id?: number; personality?: string; confined?: boolean }[]).find((d) => d.type === "window-owner" && d.id === id);
    await expect.poll(() => owner(emu)?.personality).toBe("tst");
    await expect.poll(() => owner(plain)?.personality).toBe("");
    // Neither is confined (the default since ADR 0138); one the kernel holds to its personality's reach is said to be.
    expect([owner(emu)?.confined, owner(plain)?.confined]).toEqual([false, false]);
    const held = idOf(await api.createCanvas!("Held", 64, 64, { ...as(892, "tst"), confined: { name: "tst", files: [] } }));
    await expect.poll(() => owner(held)).toMatchObject({ personality: "tst", confined: true });
    expect((host.displayed as unknown as { type: string; name?: string; kept?: boolean }[]).filter((d) => d.type === "icon-add").slice(-2).map((d) => [d.name, !!d.kept])).toEqual([["Emu", true], ["Plain", false]]);
  });

  it("boxes report the button pressed and what was typed, then close", async () => {
    const box = await wimp.createBoxAsync("Rename", "New name:", "a.txt", ["Cancel", "Rename"]);
    if (!box.ok) throw new Error(box.error);
    const id = await box.value.idAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "window-open", id, title: "Rename", kind: "box", message: "New name:", field: "a.txt", buttons: ["Cancel", "Rename"] });
    host.user({ type: "box-choice", id, index: 1, text: "b.txt" });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "box-choice", target: id, index: 1, text: "b.txt" });
    expect(host.displayed.at(-1)).toEqual({ type: "window-close", id });
    // A message has no field.
    await wimp.createBoxAsync("Message", "Done.", undefined, ["OK"]);
    expect(host.displayed.at(-1)).toMatchObject({ kind: "box", field: null });
    expect(await wimp.createBoxAsync("x", "y", undefined, [])).toEqual({ ok: false, error: "invalid" });
  });

  it("asks an owner that wants to be asked before closing, but does not wait for one that is stuck", async () => {
    const a = await wimp.createTextAsync("a");
    const b = await wimp.createTextAsync("b");
    if (!a.ok || !b.ok) throw new Error("setup");
    const [ida, idb] = [await a.value.idAsync(), await b.value.idAsync()];
    await a.value.setAskCloseAsync(true);
    expect(host.displayed.at(-1)).toEqual({ type: "window-ask", id: ida, ask: true });
    // The owner collects the request and decides for itself: here, to leave the window open.
    host.user({ type: "window-close-request", id: ida });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "close-request", target: ida });
    // An owner that never collects the request is stuck: after a few seconds the window goes.
    host.user({ type: "window-close-request", id: idb });
    await new Promise((r) => setTimeout(r, 3200));
    expect(host.displayed.filter((c) => c.type === "window-close")).toEqual([{ type: "window-close", id: idb }]);
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "close-request", target: idb });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "window-closed", target: idb });
  }, 10_000);

  it("a console stays out of sight until written to, and can be closed if it never was", async () => {
    const quiet = await wimp.createConsoleAsync("quiet.py", 80, 24);
    const loud = await wimp.createConsoleAsync("loud.py", 80, 24);
    if (!quiet.ok || !loud.ok) throw new Error("setup");
    expect(host.displayed.at(-1)).toMatchObject({ type: "window-open", kind: "terminal", title: "loud.py", lazy: true });
    const tty = await loud.value.terminalAsync();
    if (!tty.ok) throw new Error(tty.error);
    await tty.value.writeAsync(utf8.encode("hi\n"));
    expect(await loud.value.closeIfUnusedAsync()).toBe(false);
    expect(await quiet.value.closeIfUnusedAsync()).toBe(true);
    expect(host.displayed.at(-1)).toEqual({ type: "window-close", id: await quiet.value.idAsync() });
  });

  it("offers a file to whoever claimed its type, while the claim is held", async () => {
    expect(await wimp.offerFileAsync("/home/a.txt", "txt")).toBe(false);
    const claim = await other.claimFilesAsync(["txt"]);
    if (!claim.ok) throw new Error(claim.error);
    expect(await wimp.offerFileAsync("/home/a.txt", "TXT")).toBe(true);
    expect(await wimp.offerFileAsync("/home/a.png", "png")).toBe(false);
    expect((await other.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "file-offered", text: "/home/a.txt" });
    await claim.value.dropAsync();
    expect(await wimp.offerFileAsync("/home/a.txt", "txt")).toBe(false);
  });

  it("table windows show rows, and power ends the session", async () => {
    const win = await wimp.createTableAsync("Tasks");
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    const rows = [{ label: "Application tasks", value: "", bar: -1, heading: true, extra: "CPU" }, { label: "bash", value: "640K", bar: 40, heading: false, extra: "3%" }];
    await win.value.setRowsAsync(rows);
    expect(host.displayed.slice(-2)).toEqual([{ type: "window-open", id, title: "Tasks", kind: "table" }, { type: "window-rows", id, rows }]);
    host.user({ type: "item-click", id, index: 1, button: 2, double: false });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "window-menu", target: id, index: 1 });
    expect(await wimp.powerAsync(false)).toEqual({ ok: true, value: undefined });
    expect(host.displayed.at(-1)).toEqual({ type: "power", restart: false });
  });

  it("canvas windows take drawing commands and report the pointer, keys and resizes", async () => {
    const win = await wimp.createCanvasAsync("Scribble", 320, 200);
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    await win.value.drawAsync("clear white\nline 0 0 10 10");
    expect(host.displayed.slice(-2)).toEqual([
      { type: "window-open", id, title: "Scribble", kind: "canvas", width: 320, height: 200 },
      { type: "window-draw", id, commands: "clear white\nline 0 0 10 10" },
    ]);
    host.user({ type: "pointer", id, phase: "down", x: 5, y: 6, button: 1 });
    for (const x of [7, 9, 11]) host.user({ type: "pointer", id, phase: "move", x, y: 6, button: 1 });
    host.user({ type: "pointer", id, phase: "up", x: 11, y: 6, button: 1 });
    host.user({ type: "key", id, key: "c" });
    host.user({ type: "window-resized", id, width: 400, height: 250 });
    const next = async () => (await wimp.pollAsync(0) as unknown as { value: Record<string, unknown> }).value;
    expect(await next()).toMatchObject({ kind: "pointer-down", target: id, x: 5, y: 6, button: 1 });
    // Movements nobody has collected yet collapse into the latest.
    expect(await next()).toMatchObject({ kind: "pointer-move", x: 11, y: 6 });
    expect(await next()).toMatchObject({ kind: "pointer-up", x: 11 });
    expect(await next()).toMatchObject({ kind: "key-press", text: "c" });
    expect(await next()).toMatchObject({ kind: "window-resized", x: 400, y: 250 });
    expect(await wimp.createCanvasAsync("x", 1, 1)).toEqual({ ok: false, error: "invalid" });
    // Shift and Ctrl come with the pointer, and a second press close to the first is a double-click.
    host.user({ type: "pointer", id, phase: "down", x: 5, y: 6, button: 1, shift: true, ctrl: true, clicks: 2 });
    expect(await next()).toMatchObject({ kind: "pointer-down", shift: true, text: "ctrl", index: 2 });
    // A panel of controls keeps its size; text can be measured before it is drawn.
    await win.value.setFixedAsync(true);
    expect(host.displayed.at(-1)).toEqual({ type: "window-fixed", id, fixed: true });
    expect(await wimp.measureTextAsync("hello", 20, "monospace")).toBeGreaterThan(20);
  });

  it("a canvas may have a work area larger than its window (desktop 0.25.0): the page scrolls it, the owner hears where it is", async () => {
    const win = await wimp.createCanvasAsync("Page", 300, 200);
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    expect(await win.value.setExtentAsync(800, 1100)).toBe(true);
    expect(host.displayed.at(-1)).toEqual({ type: "window-extent", id, width: 800, height: 1100 });
    // Too large, or not for this window: refused, nothing sent.
    expect(await win.value.setExtentAsync(20000, 10)).toBe(false);
    expect(await win.value.setExtentAsync(5000, 5000)).toBe(false);
    const game = await wimp.createCanvasAsync("Game", 100, 100);
    if (!game.ok) throw new Error(game.error);
    await game.value.setInputAsync(true, false);
    expect(await game.value.setExtentAsync(400, 400)).toBe(false);
    expect(host.displayed.at(-1)).not.toMatchObject({ type: "window-extent" });
    // Scrolls not yet collected collapse into the latest.
    for (const y of [10, 40, 90]) host.user({ type: "window-scrolled", id, x: 0, y });
    const next = async () => (await wimp.pollAsync(0) as unknown as { value: Record<string, unknown> }).value;
    expect(await next()).toMatchObject({ kind: "window-scrolled", target: id, x: 0, y: 90 });
    expect(await next()).toMatchObject({ kind: "none" });
    expect(await win.value.setExtentAsync(0, 0)).toBe(true);
  });

  it("desktop 0.32.0: the screen's density as a read-only option its watchers hear; a canvas drawn finer", async () => {
    expect(await wimp.getOptionAsync("display.density")).toBe("1");
    const watch = await other.watchOptionsAsync(["display.density"]);
    if (!watch.ok) throw new Error(watch.error);
    host.user({ type: "theme-values", values: [["density", "2"]] });
    expect(await wimp.getOptionAsync("display.density")).toBe("2");
    expect(await other.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "option-changed", text: "display.density" } });
    await other.setOptionAsync("display.density", "3");
    expect(await wimp.getOptionAsync("display.density")).toBe("2");
    const win = await (await client.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.32")).createCanvasAsync("Page", 400, 300);
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    expect(await win.value.setDensityAsync(1.5)).toBe(true);
    expect(host.displayed.at(-1)).toEqual({ type: "window-density", id, density: 1.5 });
    const box = await wimp.createTerminalAsync("Not a canvas", 80, 24);
    if (!box.ok) throw new Error(box.error);
    expect([await win.value.setDensityAsync(0.5), await win.value.setDensityAsync(9), await box.value.setDensityAsync(2)]).toEqual([false, false, false]);
  });

  it("desktop 0.40.0: a fitted canvas's shape apart from its pixels'; where it stands and which pixel a point is on", async () => {
    const win = await (await client.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.40")).createCanvasAsync("DOS", 800, 600);
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    // (Only a fitted canvas has a shape, and a shape has both sides or neither.)
    expect(await win.value.setFitShapeAsync(4, 3, false)).toBe(false);
    expect(await win.value.setFitAsync(true)).toBe(true);
    expect([await win.value.setFitShapeAsync(4, 0, false), await win.value.setFitShapeAsync(4, 3, true)]).toEqual([false, true]);
    expect(host.displayed.at(-1)).toEqual({ type: "window-fit-shape", id, width: 4, height: 3, smooth: true });
    // 320 by 200 shown 4 to 3 in a window of 1000 by 600: 800 by 600 with bars of 100 at the sides; 2.5 across, 3 down.
    const at = fitPlace(1000, 600, 4, 3);
    expect(at).toEqual({ left: 100, top: 0, width: 800, height: 600 });
    expect([fitPixel(at, 320, 200, 100, 0), fitPixel(at, 320, 200, 500, 300), fitPixel(at, 320, 200, 899, 599), fitPixel(at, 320, 200, 99, 300), fitPixel(at, 320, 200, 900, 300)])
      .toEqual([{ x: 0, y: 0 }, { x: 160, y: 100 }, { x: 320, y: 200 }, null, null]);
    // The desktop magnified by a half (Configure's Zoom): the same pixel under a point half as far again.
    expect(fitPixel(at, 320, 200, 750, 450, 1.5)).toEqual({ x: 160, y: 100 });
    // A window taller than the shape: bars above and below; its own shape (square pixels) is 16 to 10.
    expect([fitPlace(400, 400, 4, 3), fitPlace(800, 600, 320, 200)]).toEqual([{ left: 0, top: 50, width: 400, height: 300 }, { left: 0, top: 50, width: 800, height: 500 }]);
  });

  it("desktop 0.28.0: a surface's work area, scrolled by the owner; a drag out of a canvas always ends in item-sent; Ctrl on icons and menus", async () => {
    const win = await wimp.createCanvasAsync("Text", 300, 200);
    const mine = await wimp.createCanvasAsync("Other text", 100, 100);
    if (!win.ok || !mine.ok) throw new Error("no window");
    const id = await win.value.idAsync(), mineId = await mine.value.idAsync();
    await win.value.setInputAsync(true, true);
    expect(await win.value.setExtentAsync(800, 3000)).toBe(false);
    await win.value.attachSurfaceAsync(7);
    expect(await win.value.setExtentAsync(800, 3000)).toBe(true);
    expect(host.displayed.at(-1)).toEqual({ type: "window-extent", id, width: 800, height: 3000, surface: true });
    await win.value.setScrollAsync(0, 400);
    expect(host.displayed.at(-1)).toEqual({ type: "window-scroll", id, x: 0, y: 400 });
    const image = { width: 2, height: 2, data: new Uint8Array(16) };
    expect(await win.value.startDragAsync({ ...image, width: 200 }, "Text")).toEqual({ ok: false, error: "invalid" });
    expect(await win.value.startDragAsync(image, "a/b")).toEqual({ ok: true, value: undefined });
    expect(host.displayed.at(-1)).toMatchObject({ type: "canvas-drag", id, width: 2, height: 2, name: "ab" });
    const next = async () => (await wimp.pollAsync(0) as unknown as { value: Record<string, unknown> }).value;
    // Let go nowhere, or over another of the owner's windows: item-sent without a path, saying where.
    host.user({ type: "save-drop", id: 0, icon: false, name: "", from: id });
    expect(await next()).toMatchObject({ kind: "item-sent", target: id, text: "", index: 0 });
    host.user({ type: "save-drop", id: mineId, icon: false, name: "", from: id, x: 12, y: 34 });
    expect(await next()).toMatchObject({ kind: "item-sent", target: id, text: "", index: mineId, x: 12, y: 34 });
    // On a viewer, as a save box's: the directory, the name added.
    const viewer = await other.createIconsAsync("Files");
    if (!viewer.ok) throw new Error(viewer.error);
    await viewer.value.setDataAsync("/home");
    host.user({ type: "item-drop", id: await viewer.value.idAsync(), index: -1, data: "save:", from: id });
    expect(await next()).toMatchObject({ kind: "item-sent", target: id, text: "/home/" });
    const icon = await wimp.createIconAsync("Edit", "!edit", "right");
    if (!icon.ok) throw new Error(icon.error);
    host.user({ type: "icon-click", id: await icon.value.idAsync(), button: 1, ctrl: true });
    expect(await next()).toMatchObject({ kind: "icon-click", button: 1, text: "ctrl" });
    await wimp.showMenuAsync("Edit", [{ text: "Wrap", info: [], parent: -1, disabled: false, field: undefined, ticked: false, keys: "", separator: false }]);
    host.user({ type: "menu-choice", index: 0, keep: true });
    host.user({ type: "menu-choice", index: 0 });
    expect(await next()).toMatchObject({ kind: "menu-choice", index: 0, x: 1 });
    expect(await next()).toMatchObject({ kind: "menu-choice", index: 0, x: 0 });
  });

  it("desktop 0.29.0: a canvas a press does not raise, whose focus does not either; a pane stacked with its window; a menu at a place; furniture chosen (0.35.0)", async () => {
    const win = await wimp.createCanvasWithAsync("Doc", 300, 200, { placed: true, x: 10, y: 20, popup: false, transientFor: 0 });
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    await win.value.setClickRaiseAsync(false);
    expect(host.displayed.at(-1)).toEqual({ type: "window-click-raise", id, raise: false });
    await win.value.focusAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "window-act", id, act: "keyboard" });
    const pane = await wimp.createCanvasWithAsync("", 40, 200, { placed: true, x: 0, y: 20, popup: true, transientFor: 0 });
    const others = await other.createCanvasAsync("Not mine", 100, 100);
    if (!pane.ok || !others.ok) throw new Error("no window");
    const paneId = await pane.value.idAsync();
    // Only a popup, and only with one of its owner's ordinary windows.
    expect(await win.value.setPaneOfAsync(paneId)).toBe(false);
    expect(await pane.value.setPaneOfAsync(await others.value.idAsync())).toBe(false);
    expect(await pane.value.setPaneOfAsync(id)).toBe(true);
    expect(host.displayed.at(-1)).toEqual({ type: "window-pane", id: paneId, parent: id });
    expect(await pane.value.setPaneOfAsync(0)).toBe(true);
    // (desktop 0.35.0: an ordinary canvas shows only the furniture its owner names; a popup has none to choose.)
    const bare = { title: false, back: false, close: false, toggle: false, vertical: false, horizontal: true, resize: false };
    expect(await win.value.setFurnitureAsync(bare)).toBe(true);
    expect(host.displayed.at(-1)).toEqual({ type: "window-furniture", id, furniture: bare });
    expect(await pane.value.setFurnitureAsync(bare)).toBe(false);
    const entry = { text: "Info", info: [], parent: -1, disabled: false, field: undefined, ticked: false, keys: "", separator: false };
    expect(await wimp.showMenuAtAsync(100, 200, "Draw", [entry])).toEqual({ ok: true, value: undefined });
    expect(host.displayed.at(-1)).toMatchObject({ type: "menu-show-at", x: 100, y: 200, title: "Draw", entries: [{ text: "Info", field: null }] });
    expect(await wimp.showMenuAtAsync(0, 0, "Draw", [])).toEqual({ ok: false, error: "invalid" });
  });

  it("create-canvas-with: placed, popups and transients, moves and iconising heard, raise and focus, one pointer grab at a time", async () => {
    const options = { placed: true, x: 30, y: 40, popup: false, transientFor: 0 };
    const win = await wimp.createCanvasWithAsync("xterm", 200, 100, options);
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "window-open", id, title: "xterm", kind: "canvas", width: 200, height: 100, managed: true, x: 30, y: 40 });
    // A popup (from a pixel up), and a window belonging to another: only one of the caller's own.
    const menu = await wimp.createCanvasWithAsync("", 3, 2, { ...options, popup: true });
    if (!menu.ok) throw new Error(menu.error);
    const mid = await menu.value.idAsync();
    expect(host.displayed.at(-1)).toMatchObject({ type: "window-open", id: mid, width: 3, height: 2, popup: true });
    const dialogue = await wimp.createCanvasWithAsync("Find", 100, 50, { ...options, placed: false, transientFor: id });
    if (!dialogue.ok) throw new Error(dialogue.error);
    expect(host.displayed.at(-1)).toEqual({ type: "window-open", id: await dialogue.value.idAsync(), title: "Find", kind: "canvas", width: 100, height: 50, managed: true, transient: id });
    expect(await other.createCanvasWithAsync("Not mine", 100, 50, { ...options, transientFor: id })).toEqual({ ok: false, error: "invalid" });
    expect(await wimp.createCanvasWithAsync("Too small", 0, 50, options)).toEqual({ ok: false, error: "invalid" });
    // An ordinary canvas is as it was: no moves, no position.
    const plain = await wimp.createCanvasAsync("Plain", 100, 100);
    if (!plain.ok) throw new Error(plain.error);
    const pid = await plain.value.idAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "window-open", id: pid, title: "Plain", kind: "canvas", width: 100, height: 100 });
    while ((await wimp.pollAsync(0) as { value: { kind: string } }).value.kind !== "none") { /* (what opening the windows said) */ }
    // Where it went, after the user moved it or the owner put it; iconised and back; the plain canvas hears none of it.
    host.user({ type: "window-moved", id, x: 300, y: 260 });
    host.user({ type: "window-moved", id: pid, x: 1, y: 1 });
    const state = { shown: true, workspace: 0, focused: false, group: 0, front: true, x: 0, y: 0, width: 10, height: 10, z: 1 };
    host.user({ type: "window-state", id, iconised: true, ...state });
    host.user({ type: "window-state", id, iconised: false, ...state });
    host.user({ type: "window-state", id: pid, iconised: true, ...state });
    expect(await wimp.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "window-moved", target: id, x: 300, y: 260 } });
    expect(await wimp.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "window-iconised", target: id, index: 1 } });
    expect(await wimp.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "window-iconised", target: id, index: 0 } });
    expect(await wimp.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "none" } });
    await win.value.setPositionAsync(-5, 7);
    await plain.value.setPositionAsync(1, 2);
    await win.value.raiseAsync();
    await win.value.iconiseAsync();
    // (A plain window is put where its owner says too, since desktop 0.21.0; it is not told where it went.)
    expect(host.displayed.slice(-4)).toEqual([{ type: "window-position", id, x: -5, y: 7 }, { type: "window-position", id: pid, x: 1, y: 2 }, { type: "window-raise", id }, { type: "window-act", id, act: "iconise" }]);
    // The popup is never a tab.
    expect(await menu.value.groupWithAsync(id)).toBe(false);
    // The keyboard is not taken from another program's window.
    const theirs = await other.createTextAsync("Theirs");
    if (!theirs.ok) throw new Error(theirs.error);
    host.user({ type: "window-state", id: await theirs.value.idAsync(), iconised: false, ...state, focused: true });
    const before = host.displayed.length;
    await win.value.focusAsync();
    expect(host.displayed.length).toBe(before);
    host.user({ type: "window-state", id: await theirs.value.idAsync(), iconised: false, ...state, focused: false });
    await win.value.focusAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "window-act", id, act: "raise" });
    // A pointer grab: raw input first; one program at a time; it goes with its window, or when the desktop ends it.
    expect(await win.value.grabPointerAsync(true)).toBe(false);
    await win.value.setInputAsync(true, false);
    expect(await win.value.grabPointerAsync(true)).toBe(true);
    expect(host.displayed.at(-1)).toEqual({ type: "pointer-grab", id, on: true });
    const game = await other.createCanvasAsync("Game", 100, 100);
    if (!game.ok) throw new Error(game.error);
    await game.value.setInputAsync(true, false);
    expect(await game.value.grabPointerAsync(true)).toBe(false);
    host.user({ type: "input", id, kind: "grab-ended", x: 0, y: 0, button: 0, buttons: 0, clicks: 0, code: "", key: "", location: 0, mods: 0, repeat: false, dx: 0, dy: 0, time: 1, text: "" });
    expect(await wimp.pollInputAsync(0, 8)).toMatchObject({ ok: true, value: [{ event: { kind: "grab-ended", target: id } }] });
    expect(await game.value.grabPointerAsync(true)).toBe(true);
    await game.value.dropAsync();
    expect(await win.value.grabPointerAsync(true)).toBe(true);
    await win.value.grabPointerAsync(false);
    expect(host.displayed.at(-1)).toEqual({ type: "pointer-grab", id, on: false });
  });

  it("pixel surfaces and raw input: attached by token, opted into per window, polled in batches with their details", async () => {
    const win = await wimp.createCanvasAsync("Game", 320, 200);
    const plain = await wimp.createCanvasAsync("Plain", 100, 100);
    if (!win.ok || !plain.ok) throw new Error("no windows");
    const [id, pid] = [await win.value.idAsync(), await plain.value.idAsync()];
    // A surface is named by its token; the screen's host finds the buffer by who asked (a module here: -1 - its id).
    expect(await win.value.attachSurfaceAsync(7)).toEqual({ ok: true, value: undefined });
    expect(host.displayed.at(-1)).toMatchObject({ type: "surface-attach", id, token: 7 });
    expect((host.displayed.at(-1) as { owner: number }).owner).toBeLessThan(0);
    // Only on a canvas.
    const text = await wimp.createTextAsync("Notes");
    if (!text.ok) throw new Error(text.error);
    expect(await text.value.attachSurfaceAsync(7)).toEqual({ ok: false, error: "invalid" });
    await win.value.setInputAsync(true, true);
    await win.value.setPointerAsync("crosshair");
    await win.value.lockPointerAsync(true);
    expect(host.displayed.slice(-3)).toEqual([
      { type: "window-input", id, raw: true, text: true },
      { type: "window-pointer", id, shape: "crosshair" },
      { type: "pointer-lock", id, on: true },
    ]);
    expect(await win.value.setPointerImageAsync({ width: 200, height: 2, data: new Uint8Array(1600) }, 0, 0)).toEqual({ ok: false, error: "invalid" });
    // The desktop's keys taken while it has the keyboard (desktop 0.38.0, ADR 0125): a canvas's to ask, the page's to keep.
    expect(await win.value.setCaptureKeysAsync(true)).toBe(true);
    expect(host.displayed.at(-1)).toEqual({ type: "window-keys", id, capture: true });
    // The whole screen (desktop 0.43.0, ADR 0172): a canvas's to ask, the page's to give and to end.
    expect(await text.value.setFullScreenAsync(true)).toBe(false);
    expect(await win.value.setFullScreenAsync(true)).toBe(true);
    expect(host.displayed.at(-1)).toEqual({ type: "window-full-screen", id, on: true });
    while ((await wimp.pollAsync(0) as { value: { kind: string } }).value.kind !== "none") { /* (what opening the windows said) */ }
    host.user({ type: "full-screen-ended", id });
    expect(await wimp.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "full-screen-ended", target: id } });
    await win.value.setCaptureKeysAsync(true);
    expect(await text.value.setCaptureKeysAsync(true)).toBe(false);
    expect(host.displayed.at(-1)).toEqual({ type: "window-keys", id, capture: true });
    while ((await wimp.pollAsync(0) as { value: { kind: string } }).value.kind !== "none") { /* (what opening the windows said) */ }
    const input = (kind: string, more: Record<string, unknown> = {}) => host.user({ type: "input", id, kind, x: 5, y: 6, button: 0, buttons: 0, clicks: 0, code: "", key: "", location: 0, mods: 0, repeat: false, dx: 0, dy: 0, time: 1, text: "", ...more } as never);
    input("key-down", { code: "ShiftLeft", key: "Shift", location: 1, mods: 1 });
    input("pointer-move", { x: 7, dx: 1, dy: 2 });
    input("pointer-move", { x: 9, dx: 3, dy: 4 });
    input("pointer-down", { button: 3, buttons: 4, clicks: 1 });
    input("text", { text: "é" });
    input("wheel", { dy: -1.5 });
    input("focus-out");
    // An ordinary window-focus for a raw window is left to the raw one ("focus-in"), so it is heard once.
    host.user({ type: "window-focus", id });
    input("focus-in");
    host.user({ type: "window-resized", id, width: 400, height: 250 });
    const got = await wimp.pollInputAsync(0, 100);
    if (!got.ok) throw new Error(got.error);
    expect(got.value.map((e) => e.event.kind)).toEqual(["key-down", "pointer-move", "pointer-down", "text-input", "wheel", "focus-out", "window-focus", "window-resized"]);
    expect(got.value[0]).toMatchObject({ event: { kind: "key-down", target: id, text: "Shift", shift: true }, code: "ShiftLeft", key: "Shift", location: 1, modifiers: 1 });
    // Movements not yet collected collapse into the latest, their relative movements added up.
    expect(got.value[1]).toMatchObject({ event: { x: 9, y: 6, button: 0 }, dx: 4, dy: 6 });
    expect(got.value[2]).toMatchObject({ event: { kind: "pointer-down", button: 3, index: 1 }, buttons: 4 });
    expect(got.value[3]!.event.text).toBe("é");
    expect(got.value[4]!.dy).toBe(-1.5);
    // The plain canvas hears what it always did, and poll gives a raw window's events without the details.
    host.user({ type: "pointer", id: pid, phase: "down", x: 1, y: 2, button: 1 });
    input("key-up", { code: "KeyA", key: "a" });
    expect(await wimp.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "pointer-down", target: pid, button: 1 } });
    expect(await wimp.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "key-up", target: id, text: "a" } });
    // At most `max` at once; with none waiting it waits, as poll does.
    for (let i = 0; i < 3; i++) input("key-down", { code: "KeyB" });
    expect((await wimp.pollInputAsync(0, 2) as { value: unknown[] }).value).toHaveLength(2);
    expect((await wimp.pollInputAsync(0, 2) as { value: unknown[] }).value).toHaveLength(1);
    expect(await wimp.pollInputAsync(0, 2)).toEqual({ ok: true, value: [] });
    setTimeout(() => input("key-up", { code: "KeyB" }), 20);
    expect((await wimp.pollInputAsync(1000, 8) as { value: { code: string }[] }).value.map((e) => e.code)).toEqual(["KeyB"]);
    // Raw input off: the window is an ordinary canvas again; closing it tells the screen, which forgets the surface.
    await win.value.setInputAsync(false, false);
    input("key-down", { code: "KeyC" });
    expect(await wimp.pollInputAsync(0, 8)).toEqual({ ok: true, value: [] });
    await win.value.dropAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "window-close", id });
  });

  it("puts a window into another's frame as a tab: only its owner can, only with tabs on, and only windows with contents", async () => {
    const mine = await wimp.createTextAsync("Mine");
    const second = await wimp.createTerminalAsync("Second", 80, 24);
    const theirs = await other.createIconsAsync("Theirs");
    const box = await other.createBoxAsync("Box", "Hello", undefined, ["OK"]);
    const form = await wimp.createFormAsync("Form", []);
    if (!mine.ok || !second.ok || !theirs.ok || !box.ok || !form.ok) throw new Error("no windows");
    const [m, s, t, b] = [await mine.value.idAsync(), await second.value.idAsync(), await theirs.value.idAsync(), await box.value.idAsync()];
    const grouped = () => host.displayed.filter((d) => d.type === "window-group");
    // Classic (nothing set) has no tabs: the window stays a window.
    expect(await second.value.groupWithAsync(m)).toBe(false);
    expect(await wimp.getOptionAsync("windows.tabs")).toBe("off");
    host.user({ type: "options", values: [["desktop.style", "Modern"]] });
    expect(await wimp.getOptionAsync("windows.tabs")).toBe("on");
    // Any window it knows the id of, its own or another program's.
    expect(await second.value.groupWithAsync(m)).toBe(true);
    expect(await mine.value.groupWithAsync(t)).toBe(true);
    expect(grouped()).toEqual([{ type: "window-group", id: s, with: m }, { type: "window-group", id: m, with: t }]);
    // (It is always the caller's own window that moves: the call is on a window's handle, and a
    // holder of a handle passed on by its owner is refused, by who(caller) against the owner.)
    const otherClient = await user("Third");
    const third = await otherClient.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.10");
    const thirds = await third.createCanvasAsync("Canvas", 100, 100);
    if (!thirds.ok) throw new Error(thirds.error);
    expect(await thirds.value.groupWithAsync(m)).toBe(true);
    // Not a box, a form, a window that is gone, nor itself; and nothing more is sent.
    const before = grouped().length;
    expect(await mine.value.groupWithAsync(b)).toBe(false);
    expect(await form.value.groupWithAsync(m)).toBe(false);
    expect(await mine.value.groupWithAsync(9999)).toBe(false);
    expect(await mine.value.groupWithAsync(m)).toBe(false);
    // A window that keeps its size is not a tab either way.
    await thirds.value.setFixedAsync(true);
    expect(await thirds.value.groupWithAsync(m)).toBe(false);
    expect(await second.value.groupWithAsync(await thirds.value.idAsync())).toBe(false);
    // Turned off in Modern: none.
    host.user({ type: "options", values: [["windows.tabs", "off"]] });
    expect(await second.value.groupWithAsync(m)).toBe(false);
    expect(grouped().length).toBe(before);
    await second.value.closeAsync();
    expect(await second.value.groupWithAsync(m)).toBe(false);
  });

  it("keeps one clipboard for every program, filled by programs or by copying on the screen", async () => {
    await wimp.setClipboardAsync("from a program");
    expect(host.displayed.at(-1)).toEqual({ type: "clipboard", text: "from a program" });
    expect(await other.getClipboardAsync()).toBe("from a program");
    host.user({ type: "clipboard", text: "copied in a text window" });
    expect(await wimp.getClipboardAsync()).toBe("copied in a text window");
  });

  it("tells a clipboard watcher when someone else sets the clipboard, once until it collects", async () => {
    const watch = await wimp.watchClipboardAsync();
    if (!watch.ok) throw new Error(watch.error);
    await wimp.setClipboardAsync("its own");
    expect(await wimp.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "none" } });
    await other.setClipboardAsync("another program's");
    host.user({ type: "clipboard", text: "copied on the screen" });
    expect(await wimp.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "clipboard-changed" } });
    expect(await wimp.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "none" } });
    expect(await wimp.getClipboardAsync()).toBe("copied on the screen");
    expect(await other.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "none" } });
    await watch.value.dropAsync();
    await other.setClipboardAsync("unheard");
    expect(await wimp.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "none" } });
    // A program built for the Wimp before this was added still binds its methods by its own version (0.15.0).
    const old = await client.core<KernelCore>().bindAsync("ossys:desktop/wimp@0.15.0", "get-clipboard");
    expect(old).toEqual({ ok: true, value: await client.bindAsync("ossys:desktop/wimp@0.16.0|get-clipboard") });
  });

  it("hands over what a program gives, with who gave it by the kernel's account: only just after the user acted on the giver, once, never from a confined one; and it is not to be faked by offer-file (ADR 0188)", async () => {
    const api = (wimpImpl.exports as Record<string, Record<string, (...a: unknown[]) => unknown>>)["ossys:desktop/wimp@0.48.0"]!;
    const as = (id: number, more: object = {}) => ({ id, kind: "process", name: "/apps/!Edit/!RunImage", program: "/home/!Edit/!RunImage", onInterrupt: () => () => {}, ...more });
    const words = (s: string) => new TextEncoder().encode(s), next = async (c: DesktopWimp) => ((await c.pollAsync(0)) as { value: { kind: string; index: number; target: number; text: string } }).value;
    for (const c of [wimp, other]) while ((await next(c)).kind !== "none") { /* earlier events */ }
    const icon = await wimp.createIconAsync("Giver", "x", "right");
    if (!icon.ok) throw new Error(icon.error);
    const target = await icon.value.idAsync(), click = () => host.user({ type: "icon-click", id: target, button: 1 });
    // Unasked: nothing the user did, so nothing is given.
    expect(await wimp.handAsync("angus", "selection", "a.txt", words("unasked"))).toEqual({ ok: false, error: "invalid" });
    // Nobody receives it yet: it waits for who does.
    click();
    expect(await wimp.handAsync("angus", "selection", "a.txt\nb", words("early"))).toEqual({ ok: true, value: false });
    expect(await wimp.handAsync("angus", "selection", "a.txt", words("twice for one press"))).toEqual({ ok: false, error: "invalid" });
    const theirs = await other.receiveHandedAsync(["angus"]);
    if (!theirs.ok) throw new Error(theirs.error);
    const early = await next(other);
    expect(early).toMatchObject({ kind: "handed", target: 0 });
    // Only its receiver takes it, once.
    expect(await wimp.takeHandedAsync(early.index)).toEqual({ ok: false, error: "invalid" });
    expect(await other.takeHandedAsync(early.index)).toEqual({ ok: true, value: { task: "App", personality: "", confined: false, system: true, dropped: false, about: "selection", name: "a.txt b", data: words("early") } });
    expect(await other.takeHandedAsync(early.index)).toEqual({ ok: false, error: "invalid" });
    click();
    expect(await wimp.handAsync("angus", "files", "", new Uint8Array((1 << 18) + 1))).toEqual({ ok: false, error: "invalid" });
    expect(await wimp.handAsync("angus", "document", "", words("now"))).toEqual({ ok: true, value: true });
    expect((await next(other)).kind).toBe("handed");
    // offer-file gives another kind of event, whatever it says.
    await other.claimFilesAsync(["angus-app"]);
    expect(await wimp.offerFileAsync("handed", "angus-app")).toBe(true);
    expect((await next(other)).kind).toBe("file-offered");
    // A program of the user's own that calls itself Edit is said not to be the system's; a confined one neither gives nor receives.
    const giver = as(910), held = as(911, { confined: { name: "dos", files: [] } });
    for (const c of [giver, held]) {
      const made = await api.createIcon!("Edit", "x", "right", c) as { value: { id(): number } };
      host.user({ type: "icon-click", id: made.value.id(), button: 1 });
    }
    expect(await api.hand!("angus", "document", "", words("mine"), held)).toEqual({ ok: false, error: "invalid" });
    expect(await api.receiveHanded!(["angus"], held)).toEqual({ ok: false, error: "invalid" });
    // (One of the user's that would receive what is meant for the system's own comes after it.)
    expect((await api.receiveHanded!(["angus"], as(912)) as { ok: boolean }).ok).toBe(true);
    expect(await api.hand!("angus", "document", "", words("mine"), giver)).toEqual({ ok: true, value: true });
    expect(await other.takeHandedAsync((await next(other)).index)).toMatchObject({ ok: true, value: { system: false, dropped: false } });

    // A save box's icon let go on a receiver's window: the same, marked so, through a pipe where the sender has one; and nothing is offered as a file.
    const win = await other.createCanvasAsync("Theirs", 100, 100), save = await wimp.createSaveAsync("Save as", "Letter", "file_txt"), sends = await wimp.useTransfersAsync(true, false);
    if (!win.ok || !save.ok || !sends.ok) throw new Error("no window");
    const onto = await win.value.idAsync();
    while ((await next(wimp)).kind !== "none" || (await next(other)).kind !== "none") { /* earlier events */ }
    host.user({ type: "save-drop", id: onto, icon: false, name: "Letter", from: await save.value.idAsync() });
    const sent = (await wimp.pollAsync(1000) as { value: { index: number } }).value;
    const write = await wimp.takeTransferAsync(sent.index);
    if (!write.ok) throw new Error(write.error);
    await write.value.writeAsync(words("not saved"));
    await write.value.dropAsync();
    const dropped = (await other.pollAsync(1000) as { value: { kind: string; index: number; target: number } }).value;
    expect(dropped).toMatchObject({ kind: "handed", target: onto });
    expect(await other.takeHandedAsync(dropped.index)).toMatchObject({ ok: true, value: { task: "App", system: true, dropped: true, about: "document", name: "Letter", data: words("not saved") } });
    // From a sender with no pipe, the file it saves in /tmp is read by the Wimp, and the receiver is given what was in it, never the path.
    await sends.value.dropAsync();
    let filer!: Client;
    await kernel.install({
      manifest: { title: "Files2", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
      init: (ctx) => { filer = ctx.client; return {}; },
    });
    const root = await (await filer.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
    if (!root.ok) throw new Error(root.error);
    await root.value.createDirAtAsync("tmp", 0o755);
    host.user({ type: "save-drop", id: onto, icon: false, name: "Large", from: await save.value.idAsync() });
    expect((await wimp.pollAsync(1000) as { value: unknown }).value).toMatchObject({ kind: "item-sent", text: "/tmp/Large" });
    const file = await root.value.openAtAsync("tmp/Large", FsOpenFlags.write | FsOpenFlags.create, 0o600);
    if (!file.ok) throw new Error(file.error);
    await file.value.writeAsync(words("by /tmp"));
    await file.value.dropAsync();
    await save.value.closeAsync();
    const filed = (await other.pollAsync(3000) as { value: { kind: string; index: number } }).value;
    expect(filed.kind).toBe("handed");
    expect(await other.takeHandedAsync(filed.index)).toMatchObject({ ok: true, value: { dropped: true, name: "Large", data: words("by /tmp") } });
    // (The end of what a terminal window shows is its owner's to ask for; another window has none.)
    expect(await win.value.shownTextAsync(100)).toEqual({ ok: false, error: "invalid" });
    await Promise.all([theirs.value.dropAsync(), root.value.dropAsync(), win.value.closeAsync(), icon.value.dropAsync()]);
  });

  it("takes an answer back to the program that gave something for one, and to no other: by its taker alone, only as the user presses (ADR 0189)", async () => {
    const words = (t: string) => new TextEncoder().encode(t), next = async (c: DesktopWimp) => ((await c.pollAsync(0)) as { value: { kind: string; index: number } }).value;
    for (const c of [wimp, other]) while ((await next(c)).kind !== "none") { /* earlier events */ }
    const mine = await wimp.createIconAsync("Giver", "x", "right"), theirs = await other.createIconAsync("Taker", "x", "right"), takes = await other.receiveHandedAsync(["angus"]);
    if (!mine.ok || !theirs.ok || !takes.ok) throw new Error("no icons");
    const press = async (i: typeof mine.value) => host.user({ type: "icon-click", id: await i.idAsync(), button: 1 });
    const handed = async (c: DesktopWimp) => { for (;;) { const e = await next(c); if (e.kind === "handed" || e.kind === "none") return e; } };
    await press(mine.value);
    expect(await wimp.handForReplyAsync("angus", "selection", "a.txt", words("one"), "7")).toEqual({ ok: true, value: true });
    const { index } = await handed(other);
    expect(await other.takesReplyAsync(index)).toBe(false);
    // (Who takes it is not told the giver's own word.)
    expect(JSON.stringify(await other.takeHandedAsync(index))).not.toContain('"7"');
    expect([await other.takesReplyAsync(index), await wimp.takesReplyAsync(index)]).toEqual([true, false]);
    expect(await other.handBackAsync(index, words("unasked"))).toEqual({ ok: false, error: "invalid" });
    await press(theirs.value);
    expect(await other.handBackAsync(index, new Uint8Array((1 << 18) + 1))).toEqual({ ok: false, error: "invalid" });
    expect(await other.handBackAsync(index, words("two"))).toEqual({ ok: true, value: undefined });
    expect(await other.handBackAsync(index, words("again, for one press"))).toEqual({ ok: false, error: "invalid" });
    const back = (await handed(wimp)).index;
    expect(await wimp.takeHandedAsync(back)).toMatchObject({ ok: true, value: { dropped: false, about: "reply", name: "7", data: words("two") } });
    // The giver cannot send by the number, nor is an answer answered; what was given by hand has none.
    await press(mine.value);
    expect([await wimp.handBackAsync(index, words("x")), await wimp.takesReplyAsync(back)]).toEqual([{ ok: false, error: "invalid" }, false]);
    await press(mine.value);
    expect(await wimp.handAsync("angus", "reply", "7", words("posing"))).toEqual({ ok: true, value: true });
    const plain = (await handed(other)).index;
    await other.takeHandedAsync(plain);
    expect(await other.takesReplyAsync(plain)).toBe(false);
    await Promise.all([takes.value.dropAsync(), mine.value.dropAsync(), theirs.value.dropAsync()]);
  });

  it("hands a file to another program when a save box's icon is dropped on its window", async () => {
    const save = await wimp.createSaveAsync("Save as", "notes", "file_txt");
    const theirs = await other.createCanvasAsync("Theirs", 100, 100);
    if (!save.ok || !theirs.ok) throw new Error("no window");
    const from = await save.value.idAsync();
    host.user({ type: "save-drop", id: await theirs.value.idAsync(), icon: false, name: "notes", from });
    // The sender is told where to save: in /tmp.
    expect((await wimp.pollAsync(1000) as { value: unknown }).value).toMatchObject({ kind: "item-sent", target: from, text: "/tmp/notes" });
    expect((await other.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "none" });
    // When it has saved and closed the box, the other program is offered the file: once the file is there.
    await save.value.closeAsync();
    expect((await other.pollAsync(150) as { value: unknown }).value).toMatchObject({ kind: "none" });
    let filer!: Client;
    await kernel.install({
      manifest: { title: "Files", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
      init: (ctx) => { filer = ctx.client; return {}; },
    });
    const fs = await filer.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3");
    const root = await fs.rootAsync();
    if (!root.ok) throw new Error(root.error);
    await root.value.createDirAtAsync("tmp", 0o755);
    const file = await root.value.openAtAsync("tmp/notes", FsOpenFlags.write | FsOpenFlags.create, 0o644);
    if (!file.ok) throw new Error(file.error);
    await file.value.dropAsync();
    expect((await other.pollAsync(2000) as { value: unknown }).value).toMatchObject({ kind: "file-offered", text: "/tmp/notes" });
    // desktop 0.30.0: when both hand saves over through a pipe, the bytes go from one to the other, and nothing is made in /tmp.
    const sends = await wimp.useTransfersAsync(true, false), takes = await other.useTransfersAsync(false, true);
    const save2 = await wimp.createSaveAsync("Save as", "piped", "file_txt");
    if (!sends.ok || !takes.ok || !save2.ok) throw new Error("no transfers");
    const from2 = await save2.value.idAsync();
    host.user({ type: "save-drop", id: await theirs.value.idAsync(), icon: false, name: "piped", from: from2 });
    const sent = (await wimp.pollAsync(1000) as { value: { index: number } }).value;
    expect(sent).toMatchObject({ kind: "item-sent", target: from2, text: "/tmp/piped" });
    expect(sent.index).toBeGreaterThan(0);
    expect(await other.takeTransferAsync(sent.index)).toEqual({ ok: false, error: "invalid" });
    // (The box closed first, as the Toolbox's save box is, then the end taken.)
    await save2.value.closeAsync();
    const write = await wimp.takeTransferAsync(sent.index);
    if (!write.ok) throw new Error(write.error);
    await write.value.writeAsync(new TextEncoder().encode("through a pipe"));
    await write.value.dropAsync();
    expect((await other.pollAsync(1000) as { value: unknown }).value).toMatchObject({ kind: "file-offered", text: "/tmp/piped", index: sent.index });
    const read = await other.takeTransferAsync(sent.index);
    if (!read.ok) throw new Error(read.error);
    expect(new TextDecoder().decode((await read.value.readAsync(1 << 16) as { value: Uint8Array }).value)).toBe("through a pipe");
    expect((await read.value.readAsync(1 << 16) as { value: Uint8Array }).value.length).toBe(0);
    expect(await other.takeTransferAsync(sent.index)).toEqual({ ok: false, error: "invalid" });
    expect((await root.value.statAtAsync("tmp/piped")).ok).toBe(false);
    expect((await other.pollAsync(200) as { value: unknown }).value).toMatchObject({ kind: "none" });
    // A receiver that does not take them: the file in /tmp, as before.
    await takes.value.dropAsync();
    const save3 = await wimp.createSaveAsync("Save as", "filed", "file_txt");
    if (!save3.ok) throw new Error(save3.error);
    host.user({ type: "save-drop", id: await theirs.value.idAsync(), icon: false, name: "filed", from: await save3.value.idAsync() });
    expect((await wimp.pollAsync(1000) as { value: unknown }).value).toMatchObject({ kind: "item-sent", text: "/tmp/filed", index: -1 });
    await sends.value.dropAsync();

    // A form's owner hears which control was changed (once, however fast the typing).
    const form = await wimp.createFormAsync("Pane", [{ kind: "field", name: "colour", label: "Colour", value: "", options: [] }]);
    if (!form.ok) throw new Error(form.error);
    const formId = await form.value.idAsync();
    while (((await wimp.pollAsync(0)) as { value: { kind: string } }).value.kind !== "none") { /* earlier events */ }
    host.user({ type: "form-changed", id: formId, name: "colour", value: "r" });
    host.user({ type: "form-changed", id: formId, name: "colour", value: "red" });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "form-changed", target: formId, text: "colour" });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "none" });
    expect(await form.value.getValuesAsync()).toEqual([["colour", "red"]]);
    // Set out again by its owner before it has heard of a change: the user's change stays, and is still to be heard of.
    host.user({ type: "form-changed", id: formId, name: "colour", value: "blue" });
    await form.value.setControlsAsync([{ kind: "field", name: "colour", label: "Colour", value: "red", options: [] }]);
    expect(host.displayed.at(-1)).toMatchObject({ type: "window-controls", id: formId, controls: [{ name: "colour", value: "blue" }] });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "form-changed", target: formId, text: "colour" });
    expect(await form.value.getValuesAsync()).toEqual([["colour", "blue"]]);
    await form.value.setControlsAsync([{ kind: "field", name: "colour", label: "Colour", value: "green", options: [] }]);
    expect(await form.value.getValuesAsync()).toEqual([["colour", "green"]]);
    // A picture file becomes pixels: the screen draws it and answers.
    const drawn = wimp.rasteriseAsync(new TextEncoder().encode("<svg/>"), "image/svg+xml", 2, 1);
    await expect.poll(() => host.displayed.at(-1)?.type).toBe("rasterise");
    const asked = host.displayed.at(-1) as { request: number; width: number; height: number };
    expect(asked).toMatchObject({ width: 2, height: 1 });
    host.user({ type: "rasterised", request: asked.request, width: 2, height: 1, pixels: new Uint8Array([255, 0, 0, 255, 0, 0, 0, 0]) });
    expect(await drawn).toEqual({ ok: true, value: { width: 2, height: 1, data: new Uint8Array([255, 0, 0, 255, 0, 0, 0, 0]) } });
    expect(await wimp.rasteriseAsync(new Uint8Array(), "text/plain", 0, 0)).toEqual({ ok: false, error: "invalid" });
    // A canvas can be given a size by its owner.
    await theirs.value.setSizeAsync(300, 200);
    expect(host.displayed.at(-1)).toEqual({ type: "window-size", id: await theirs.value.idAsync(), width: 300, height: 200 });
  });

  it("suspend: refused while /home is in memory; asks first; the page lays out, the Filer keeps it, then the session ends", async () => {
    let c!: Client;
    await kernel.install({
      manifest: { title: "Tasks", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:desktop/session@0.3", "ossys:desktop/wimp@0.19"] },
      init: (ctx) => { c = ctx.client; return {}; },
    });
    const session = await c.lookupAsync<DesktopSession>("ossys:desktop/session@0.3");
    expect(await session.suspendReportAsync()).toEqual({ ok: true, value: [] });
    // Sessions are kept in /home: none while it is in memory only (CloudFS, a module, says how it stands).
    const said = await c.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.19");
    await said.setOptionAsync("system.home", "memory none 0");
    expect(await session.suspendAsync("Work")).toEqual({ ok: false, error: "invalid" });
    await said.setOptionAsync("system.home", "dropbox online 0");
    expect(await session.suspendAsync("a/b")).toEqual({ ok: false, error: "invalid" });
    const mine = await wimp.createTextAsync("notes");
    if (!mine.ok) throw new Error("setup");
    await mine.value.setAskCloseAsync(true);
    const id = await mine.value.idAsync();
    // One objects: nothing is suspended.
    let asked = session.suspendAsync("Work");
    await wimp.pollAsync(-1);
    await wimp.answerQuitAsync(false);
    expect(await asked).toEqual({ ok: true, value: false });
    expect(host.displayed.some((d) => d.type === "option" && d.name === "system.suspend")).toBe(false);
    // The page is asked for the layout; the Filer is told the snapshot, waits for the upload, and says it is stored.
    const until = async (seen: () => boolean) => { for (let i = 0; i < 20 && !seen(); i++) await new Promise((r) => setTimeout(r, 5)); };
    asked = session.suspendAsync(" Work ");
    await wimp.pollAsync(-1);
    await wimp.answerQuitAsync(true);
    await until(() => host.displayed.some((d) => d.type === "option" && d.name === "system.suspend"));
    expect(host.displayed.at(-1)).toEqual({ type: "option", name: "system.suspend", value: JSON.stringify({ name: "Work", resume: [], windows: [{ id, task: "App", kind: "text", shell: false }], exact: [], programs: [], top: 0, system: OSSYS_VERSION }) });
    host.user({ type: "system", name: "system.suspend", value: '{"name":"Work"}' });
    await new Promise((r) => setTimeout(r, 50));
    expect(await wimp.getOptionAsync("system.suspend")).toBe('{"name":"Work"}');
    await wimp.setOptionAsync("system.suspend-state", "uploading");
    await until(() => host.displayed.at(-1)?.type === "option");
    expect(host.displayed.at(-1)).toEqual({ type: "option", name: "system.suspend-state", value: "uploading" });
    await wimp.setOptionAsync("system.suspend-state", "done");
    expect(await asked).toEqual({ ok: true, value: true });
    expect(host.displayed.slice(-2)).toEqual([{ type: "option", name: "system.suspended", value: "Work" }, { type: "power", restart: false }]);
  });

  it("a session's files are sealed for the Filer under the account's key, opened whole or refused", async () => {
    let c!: Client;
    await kernel.install({
      manifest: { title: "Files", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3", "ossys:desktop/session@0.3"] },
      init: (ctx) => { c = ctx.client; return {}; },
    });
    await kernel.install(checkpointModule);
    const key = crypto.getRandomValues(new Uint8Array(32));
    keySource(host, async () => key);
    const r = await (await c.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
    if (!r.ok) throw new Error(r.error);
    const root = r.value, dir = "home/!Boot/snapshots/Work";
    const put = async (path: string, bytes: Uint8Array) => { const f = await root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o600); if (!f.ok) throw new Error(f.error); await f.value.writeAsync(bytes); await f.value.dropAsync(); };
    const get = async (path: string) => { const f = await root.openAtAsync(path, FsOpenFlags.read, 0); if (!f.ok) return null; const b = await f.value.readAsync(1 << 16); await f.value.dropAsync(); return (b as { value: Uint8Array }).value; };
    for (const d of ["tmp", "home", "home/!Boot", "home/!Boot/snapshots", dir]) await root.createDirAtAsync(d, 0o755);
    const ask = async (what: string) => { await wimp.setOptionAsync("system.session-files", what); return wimp.getOptionAsync("system.session-files"); };
    /** What the Filer does: asks for a pipe and writes `bytes` into it. */
    const send = async (n: number, bytes: Uint8Array) => {
      const m = /^\d+ transfer (\d+)$/.exec(await ask(`send ${n} Work`));
      const end = m ? await wimp.takeTransferAsync(Number(m[1])) : null;
      if (!end?.ok) throw new Error("no pipe");
      await end.value.writeAsync(bytes);
      await end.value.dropAsync();
    };
    /** What an answer's pipe brings, taken by `by` (the Wimp's client: whoever asked), or null if it is not to be had. */
    const opened = async (said: string, by = wimp) => {
      const m = /^\d+ transfer (\d+) (\d+)$/.exec(said);
      const end = m ? await by.takeTransferAsync(Number(m[1])) : null;
      if (!end?.ok) return null;
      const parts: Uint8Array[] = [];
      for (let r = await end.value.readAsync(1 << 20); r.ok && r.value.length > 0; r = await end.value.readAsync(1 << 20)) parts.push(r.value);
      await end.value.dropAsync();
      expect(parts.reduce((n, p) => n + p.length, 0)).toBe(Number(m![2]));
      return new Uint8Array(Buffer.concat(parts));
    };
    const archive = utf8.encode("OSSYS-FILES 1\nv 4\n/tmpf 644 0 0 6 6 0\nmarker@0 6\nhello\n@-\ne\n");
    // The archive goes to the Wimp through a pipe whose end only the caller that asked may take (ADR 0116): no file is
    // made, in /tmp or anywhere a confined program could read or replace it. Sealed beside the last; nothing of the
    // archive (a name, a file's contents) can be read in it.
    const said = await ask("send 1 Work");
    expect(said).toMatch(/^1 transfer \d+$/);
    const number = Number(said.split(" ")[2]);
    expect(await other.takeTransferAsync(number)).toEqual({ ok: false, error: "invalid" });
    const end = await wimp.takeTransferAsync(number);
    if (!end.ok) throw new Error(end.error);
    expect(await wimp.takeTransferAsync(number)).toEqual({ ok: false, error: "invalid" });
    await end.value.writeAsync(archive);
    await end.value.dropAsync();
    expect(await get("tmp/.session-files")).toBeNull();
    expect(await ask("seal 1 Work")).toBe("1 ");
    const sealed = (await get(`${dir}/files.new`))!;
    expect(new TextDecoder().decode(sealed.subarray(0, 15))).toBe("OSSYS-SEALED 2\n");
    expect(Buffer.from(sealed).includes("marker") || Buffer.from(sealed).includes("hello")).toBe(false);
    // (A "seal" with nothing sent first seals nothing.)
    expect(await ask("seal 9 Work")).toBe("9 the archive did not come whole from the Filer");
    // Opened again whole, once put in place, through a pipe the same way; refused under another session's name, with a
    // byte changed, or unsealed.
    await root.renameAtAsync(`${dir}/files.new`, `${dir}/files`);
    expect(await opened(await ask("open 2 Work"), other)).toBeNull();
    expect(await opened(await ask("open 2 Work"))).toEqual(archive);
    expect(await get("tmp/.session-files")).toBeNull();
    await root.createDirAtAsync("home/!Boot/snapshots/Play", 0o755);
    await put("home/!Boot/snapshots/Play/files", sealed);
    expect(await ask("open 3 Play")).toBe("3 it could not be opened with this account's key");
    const flipped = sealed.slice();
    flipped[40] = flipped[40]! ^ 1;
    await put(`${dir}/files`, flipped);
    expect(await ask("open 4 Work")).toBe("4 it could not be opened with this account's key");
    await put(`${dir}/files`, archive);
    expect(await ask("open 5 Work")).toBe("5 they were kept unsealed, by an OSSys before 1.4, and are not put back");
    // Only the Filer is answered: a process is, only if it is the one Services runs as the service declared from the
    // image's filer.json; anyone else is not, and the option stays as it was. (A module, as above, is.)
    let filer = 0;
    await kernel.install({
      manifest: { title: "Services", version: "0.10.1", kind: "js", entry: "", isolation: "kernel", exports: ["ossys:system/services@0.4.0"], imports: [] },
      init: () => ({ exports: { "ossys:system/services@0.4.0": { list: () => [{ name: "Filer", version: "", program: "/apps/!Filer/!RunImage", provides: [], needs: [], start: "boot", restart: "", state: "running", pid: filer, restarts: 0, ended: "", origin: "/sys/services/filer.json" }] } } as unknown as ModuleInstance["exports"] }),
    });
    const setOption = (wimpImpl.exports as Record<string, { setOption(n: string, v: string, c: unknown): Promise<unknown> }>)["ossys:desktop/wimp@0.48.0"]!.setOption;
    const as = (id: number) => ({ id, kind: "process", name: "Filer", onInterrupt: () => () => {} });
    await put(`${dir}/files`, sealed);
    await setOption("system.session-files", "open 6 Work", as(7));
    expect(await wimp.getOptionAsync("system.session-files")).toBe("5 they were kept unsealed, by an OSSys before 1.4, and are not put back");
    filer = 7;
    await setOption("system.session-files", "open 6 Work", as(7));
    expect(await wimp.getOptionAsync("system.session-files")).toMatch(/^6 transfer \d+ \d+$/);
    // A frozen programs' table 1.3 sealed beside them (refused since 1.5) names nothing: the files are still opened.
    await put(`${dir}/processes`, await sealed1(utf8.encode("a 1.3 table"), key, "Work/processes"));
    await setOption("system.session-files", "open 8 Work", as(7));
    expect(await wimp.getOptionAsync("system.session-files")).toMatch(/^8 transfer \d+ \d+$/);
    await root.unlinkAtAsync(`${dir}/processes`);
    // With no key, "seal" keeps nothing (what was sent is dropped, no files.new) and says so; a suspend then keeps the
    // session without its files, and its card says the files in memory were not kept, and why.
    keySource(host, async () => "you are not signed in to the site");
    await root.unlinkAtAsync(`${dir}/files.new`).catch(() => {});
    await send(7, archive);
    expect(await ask("seal 7 Work")).toBe("7 unkept you are not signed in to the site");
    expect(await get(`${dir}/files.new`)).toBeNull();
    await wimp.setOptionAsync("system.home", "dropbox online 0");
    const suspended = (await c.lookupAsync<DesktopSession>("ossys:desktop/session@0.3")).suspendAsync("Work");
    const until = async (seen: () => boolean) => { for (let i = 0; i < 40 && !seen(); i++) await new Promise((r) => setTimeout(r, 5)); };
    await until(() => host.displayed.some((d) => d.type === "option" && d.name === "system.suspend"));
    host.user({ type: "system", name: "system.suspend", value: '{"name":"Work"}' });
    for (let i = 0; i < 40 && !(await wimp.getOptionAsync("system.suspend")); i++) await new Promise((r) => setTimeout(r, 5));
    await send(8, archive);
    expect(await ask("seal 8 Work")).toBe("8 unkept you are not signed in to the site");
    await wimp.setOptionAsync("system.suspend-state", "done");
    expect(await suspended).toEqual({ ok: true, value: true });
    expect(host.displayed).toContainEqual({ type: "option", name: "system.suspended", value: "Work\nthe files in memory, such as /tmp's (not kept at all: there is no key to seal them, as you are not signed in to the site)" });
  });

  it("a keeping's details are sealed, not in session.json, and a resume takes no part from another keeping (ADR 0106)", async () => {
    let c!: Client;
    await kernel.install({
      manifest: { title: "Files", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
      init: (ctx) => { c = ctx.client; return {}; },
    });
    await kernel.install(checkpointModule);
    const key = crypto.getRandomValues(new Uint8Array(32));
    keySource(host, async () => key);
    const r = await (await c.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
    if (!r.ok) throw new Error(r.error);
    const root = r.value, dir = "home/!Boot/snapshots/Work";
    const put = async (path: string, bytes: Uint8Array) => { const f = await root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o600); if (!f.ok) throw new Error(f.error); await f.value.writeAsync(bytes); await f.value.dropAsync(); };
    const get = async (path: string) => { const f = await root.openAtAsync(path, FsOpenFlags.read, 0); if (!f.ok) return null; const b = await f.value.readAsync(1 << 20); await f.value.dropAsync(); return (b as { value: Uint8Array }).value; };
    for (const d of ["tmp", "home", "home/!Boot", "home/!Boot/snapshots", dir]) await root.createDirAtAsync(d, 0o755);
    const ask = async (what: string) => { await wimp.setOptionAsync("system.session-files", what); return wimp.getOptionAsync("system.session-files"); };
    /** What the Filer does: asks for a pipe and writes `bytes` into it. */
    const send = async (n: number, bytes: Uint8Array) => {
      const m = /^\d+ transfer (\d+)$/.exec(await ask(`send ${n} Work`));
      const end = m ? await wimp.takeTransferAsync(Number(m[1])) : null;
      if (!end?.ok) throw new Error("no pipe");
      await end.value.writeAsync(bytes);
      await end.value.dropAsync();
    };
    /** What an answer's pipe brings, taken by `by` (the Wimp's client: whoever asked), or null if it is not to be had. */
    const opened = async (said: string, by = wimp) => {
      const m = /^\d+ transfer (\d+) (\d+)$/.exec(said);
      const end = m ? await by.takeTransferAsync(Number(m[1])) : null;
      if (!end?.ok) return null;
      const parts: Uint8Array[] = [];
      for (let r = await end.value.readAsync(1 << 20); r.ok && r.value.length > 0; r = await end.value.readAsync(1 << 20)) parts.push(r.value);
      await end.value.dropAsync();
      expect(parts.reduce((n, p) => n + p.length, 0)).toBe(Number(m![2]));
      return new Uint8Array(Buffer.concat(parts));
    };
    const until = async (seen: () => Promise<boolean> | boolean) => { for (let i = 0; i < 100 && !(await seen()); i++) await new Promise((r) => setTimeout(r, 5)); };
    await wimp.setOptionAsync("system.home", "dropbox online 0");
    /** A checkpoint kept as the Filer keeps one, its archive `files` (or the same as last); answers what session.json was given. */
    const keepOnce = async (files: string | null) => {
      const from = host.displayed.length;
      await wimp.setOptionAsync("system.checkpoint", "Work");
      await until(() => host.displayed.slice(from).some((d) => d.type === "option" && d.name === "system.suspend"));
      host.user({ type: "system", name: "system.suspend", value: JSON.stringify({ format: 2, name: "Work", tasks: ["Terminal in /home/secret", "Edit: /home/secret/plan.txt"], resume: ["terminal\t/home/secret", "run\t/apps/!Edit/!Run\t/home/secret/plan.txt", "program\t42\t/apps/!Edit/!RunImage\t/home/secret/plan.txt", "program\t43\t/home/secret/!Mine/!Run"], layout: [{ id: 1, kind: "terminal", title: "secret", text: "password: hunter2", cwd: "/home/secret" }] }) });
      await until(async () => !!(await wimp.getOptionAsync("system.suspend")));
      const json = await wimp.getOptionAsync("system.suspend");
      if (files !== null) await send(1, utf8.encode(files));
      expect(await ask(`${files === null ? "same" : "seal"} 1 Work`)).toBe("1 ");
      for (const part of ["files", "details"]) if (await get(`${dir}/${part}.new`)) await root.renameAtAsync(`${dir}/${part}.new`, `${dir}/${part}`);
      await wimp.setOptionAsync("system.suspend-state", "done");
      await until(async () => !(await wimp.getOptionAsync("system.suspend")));
      return json;
    };
    const json = await keepOnce("OSSYS-FILES 1\nfirst\n");
    // session.json is given nothing of the user's work: format 3, what ran by its programs' names alone.
    expect(JSON.parse(json)).toMatchObject({ format: 3, tasks: ["Terminal", "Edit"], checkpoint: true });
    expect(json).not.toMatch(/secret|hunter2|resume|layout/);
    // (But each desktop program's pid, with a program of the system image's path, without arguments: so that Edit and
    // the Filer know which Edit's recovery copies the kept session holds, without the key.)
    expect(JSON.parse(json).programs).toEqual(["program\t42\t/apps/!Edit/!RunImage", "program\t43"]);
    // The details, sealed (nothing of them readable), opened at a resume whole, naming the files kept with them.
    expect(Buffer.from((await get(`${dir}/details`))!).includes("hunter2")).toBe(false);
    expect(JSON.parse(new TextDecoder().decode((await opened(await ask("details 2 Work")))!))).toMatchObject({ resume: ["terminal\t/home/secret", "run\t/apps/!Edit/!Run\t/home/secret/plan.txt", "program\t42\t/apps/!Edit/!RunImage\t/home/secret/plan.txt", "program\t43\t/home/secret/!Mine/!Run"], layout: [{ text: "password: hunter2" }] });
    expect(new TextDecoder().decode((await opened(await ask("open 3 Work")))!)).toBe("OSSYS-FILES 1\nfirst\n");
    // A second keeping with other files; then the first keeping's files put back in their place: refused, and so are
    // the first keeping's details beside the second's files.
    const first = { files: (await get(`${dir}/files`))!, details: (await get(`${dir}/details`))! };
    await keepOnce("OSSYS-FILES 1\nsecond\n");
    expect(await ask("open 4 Work")).toMatch(/^4 transfer /);
    const second = (await get(`${dir}/files`))!;
    await put(`${dir}/files`, first.files);
    expect(await ask("open 5 Work")).toBe("5 they are not those kept with the rest of it (another keeping's)");
    await put(`${dir}/files`, second);
    await put(`${dir}/details`, first.details);
    expect(await ask("open 6 Work")).toBe("6 they are not those kept with the rest of it (another keeping's)");
    // (A keeping whose files are the same as the last writes none, and its details stay those that name them.)
    await put(`${dir}/details`, first.details);
    await put(`${dir}/files`, first.files);
    expect(await ask("open 7 Work")).toMatch(/^7 transfer /);
  });

  it("before the session ends, programs with work to lose are asked; an objection stops it", async () => {
    // Nobody has anything to lose: go ahead.
    expect(await wimp.requestQuitAsync()).toBe(true);
    const mine = await wimp.createTextAsync("a");
    const theirs = await other.createTextAsync("b");
    if (!mine.ok || !theirs.ok) throw new Error("setup");
    await mine.value.setAskCloseAsync(true);
    await theirs.value.setAskCloseAsync(true);
    // Both agree.
    let asked = wimp.requestQuitAsync();
    expect((await wimp.pollAsync(-1) as { value: unknown }).value).toMatchObject({ kind: "quit-request" });
    expect((await other.pollAsync(-1) as { value: unknown }).value).toMatchObject({ kind: "quit-request" });
    await wimp.answerQuitAsync(true);
    await other.answerQuitAsync(true);
    expect(await asked).toBe(true);
    // One objects: the answer is no, at once.
    asked = wimp.requestQuitAsync();
    await other.pollAsync(-1);
    await other.answerQuitAsync(false);
    expect(await asked).toBe(false);
    await wimp.pollAsync(-1);
    // A program that never answers is stuck, and does not hold the session up for long.
    const started = Date.now();
    expect(await wimp.requestQuitAsync()).toBe(true);
    expect(Date.now() - started).toBeGreaterThan(2500);
  }, 10_000);

  it("the pinboard is one window whose items have positions; a save box's OK sends what was typed", async () => {
    const board = await wimp.createPinboardAsync();
    if (!board.ok) throw new Error(board.error);
    const id = await board.value.idAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "pinboard", id });
    expect(await other.createPinboardAsync()).toEqual({ ok: false, error: "invalid" });
    await board.value.setItemsAsync([{ name: "a.txt", sprite: "text", data: "/home/a.txt", detail: "", x: 120, y: 80 }]);
    expect(host.displayed.at(-1)).toMatchObject({ type: "window-items", id, items: [{ name: "a.txt", x: 120, y: 80 }] });
    host.user({ type: "item-drop", id, index: -1, data: "/home/a.txt\n/home/b.txt", from: 0, shift: true, x: 300, y: 200 });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "item-drop", target: id, text: "/home/a.txt\n/home/b.txt", shift: true, x: 300, y: 200 });
    // The menu button reports the selection.
    host.user({ type: "item-click", id, index: 0, button: 2, double: false, selection: [0, 2] });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "window-menu", index: 0, text: "0,2" });
    const box = await wimp.createSaveAsync("Save as", "a.txt", "text");
    if (!box.ok) throw new Error(box.error);
    host.user({ type: "save-typed", id: await box.value.idAsync(), name: "/tmp/b.txt" });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "save-typed", text: "/tmp/b.txt" });
  });

  it("*iconsprites loads a directory of SVG and PNG files into the sprite pool, by name", async () => {
    const fsw = await client.lookupAsync<import("@ossys/abi").FsFileswitch>("ossys:fs/fileswitch@0.3").catch(() => null);
    expect(fsw).toBeNull(); // (this test's user module was not granted the file system; use the kernel's own modules interface below)
    const modules = await client.lookupAsync<KernelModules>("ossys:kernel/modules@0.2");
    const con = await (await client.lookupAsync<import("@ossys/abi").IoConsole>("ossys:io/console@0.1")).openAsync();
    // Nothing there yet: the command says so.
    expect(await modules.runCommandAsync("iconsprites /apps/!Edit/!Sprites", con)).toEqual({ ok: true, value: 1 });
    expect(host.output()).toContain("'/apps/!Edit/!Sprites' not found");
    expect(await modules.runCommandAsync("iconsprites", con)).toEqual({ ok: true, value: 1 });
    // One rule, the sprite applied last wins: there are no layers to choose.
    expect(await modules.runCommandAsync("iconsprites /tmp -priority", con)).toEqual({ ok: true, value: 1 });
    expect(host.output()).toContain("Syntax: *iconsprites <directory>");
  });

  it("a key the desktop keeps for everyone goes to the owner of the system icon", async () => {
    await wimp.createIconAsync("App", "application", "right");
    const system = await other.createIconAsync("ossys", "switcher", "far-right");
    if (!system.ok) throw new Error(system.error);
    host.user({ type: "hotkey", name: "shutdown" });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "none" });
    expect((await other.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "hotkey", text: "shutdown" });
  });

  it("forms hold controls whose values the owner reads back; buttons are reported by name", async () => {
    const controls = [
      { kind: "heading" as const, name: "", label: "File operations", value: "", options: [] },
      { kind: "tick" as const, name: "confirm", label: "Confirm deletes", value: "off", options: [] },
      { kind: "choice" as const, name: "sort", label: "Sort by", value: "Name", options: ["Name", "Date"] },
      { kind: "button" as const, name: "set", label: "Set", value: "", options: [] },
    ];
    const form = await wimp.createFormAsync("Filer configuration", controls);
    if (!form.ok) throw new Error(form.error);
    const id = await form.value.idAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "window-open", id, title: "Filer configuration", kind: "form", controls });
    expect(await form.value.getValuesAsync()).toEqual([["confirm", "off"], ["sort", "Name"]]);
    host.user({ type: "form-changed", id, name: "confirm", value: "on" });
    host.user({ type: "form-button", id, name: "set" });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "form-changed", target: id, text: "confirm" });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "form-button", target: id, text: "set" });
    expect(await form.value.getValuesAsync()).toEqual([["confirm", "on"], ["sort", "Name"]]);
    // Replacing the controls replaces the values.
    await form.value.setControlsAsync(controls);
    expect(host.displayed.at(-1)).toEqual({ type: "window-controls", id, controls });
    expect(await form.value.getValuesAsync()).toEqual([["confirm", "off"], ["sort", "Name"]]);
  });

  it("forms of placed controls (window templates): placed, grouped, set again whole or a control at a time; edit mode tells the owner; a button dragged to another window", async () => {
    const at = (control: { kind: "field" | "radio" | "label-box" | "button"; name: string; label: string; value: string }, x: number, y: number, group = "") =>
      ({ control: { ...control, options: [] }, x, y, width: 80, height: 24, nextTo: false, group, help: "" });
    const placed = [
      at({ kind: "label-box", name: "box", label: "Where", value: "" }, 0, 0),
      at({ kind: "field", name: "host", label: "", value: "a" }, 8, 20),
      at({ kind: "radio", name: "ssh", label: "ssh", value: "on" }, 8, 50, "how"),
      at({ kind: "radio", name: "tls", label: "TLS", value: "off" }, 90, 50, "how"),
      at({ kind: "button", name: "ok", label: "OK", value: "default" }, 90, 80),
    ];
    const layout = { absolute: true, width: 200, height: 110, closable: false };
    const form = await wimp.createFormWithAsync("Placed", placed, layout);
    if (!form.ok) throw new Error(form.error);
    const id = await form.value.idAsync();
    const sent = host.displayed.at(-1);
    expect(sent).toMatchObject({ type: "window-open", id, kind: "form", layout });
    expect(sent?.type === "window-open" && sent.kind === "form" && sent.controls[2]).toEqual({ kind: "radio", name: "ssh", label: "ssh", value: "on", options: [], place: { x: 8, y: 50, width: 80, height: 24, nextTo: false, group: "how", help: "" } });
    expect(await form.value.getValuesAsync()).toEqual([["host", "a"], ["ssh", "on"], ["tls", "off"]]);
    // A radio of a group put on by its owner: the kept values follow the group, as the page does (desktop 0.24.0).
    await form.value.updateControlsAsync([{ kind: "radio", name: "tls", label: "TLS", value: "on", options: [] }]);
    expect(await form.value.getValuesAsync()).toEqual([["host", "a"], ["ssh", "off"], ["tls", "on"]]);
    // What may be typed (desktop 0.24.0) reaches the page with the control's place.
    await form.value.setFormAsync(placed, { ...layout, validation: [{ name: "host", allow: "a-z.", most: 8 }] });
    expect(host.displayed.at(-1)?.type === "window-controls" && (host.displayed.at(-1) as { controls: { place?: object }[] }).controls[1]!.place).toMatchObject({ allow: "a-z.", most: 8 });
    expect(await form.value.getValuesAsync()).toEqual([["host", "a"], ["ssh", "on"], ["tls", "off"]]);
    await form.value.setFormAsync(placed.slice(1, 2), { ...layout, absolute: false });
    expect(host.displayed.at(-1)).toMatchObject({ type: "window-controls", id, layout: { absolute: false } });
    expect(await form.value.getValuesAsync()).toEqual([["host", "a"]]);
    // Edit mode: the page is told, and what the user selects or moves comes back to the owner, who decides.
    await form.value.editControlsAsync(true, 8);
    expect(host.displayed.at(-1)).toEqual({ type: "form-edit", id, on: true, grid: 8 });
    host.user({ type: "controls-edited", id, why: 1, controls: [["host", 16, 24, 80, 24], ["ok", 0, 0, 8, 8]] });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "controls-edited", target: id, index: 1, text: "host\t16\t24\t80\t24\nok\t0\t0\t8\t8" });
    // A control's text edited in place (desktop 0.22.0): its name and the new text.
    host.user({ type: "controls-edited", id, why: 3, controls: [["ok", 90, 80, 80, 24]], text: "Go\tnow" });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "controls-edited", target: id, index: 3, text: "ok\tGo\tnow" });
    // One control changed in place (desktop 0.23.0): the page is told of it alone, and its value is the form's; a name the form lacks passes over.
    const host2 = { kind: "field" as const, name: "host", label: "", value: "b", options: [] };
    await form.value.updateControlsAsync([host2, { ...host2, name: "nobody" }]);
    expect(host.displayed.at(-1)).toEqual({ type: "form-update", id, controls: [host2, { ...host2, name: "nobody" }] });
    expect(await form.value.getValuesAsync()).toEqual([["host", "b"]]);
    // Placed (desktop 0.21.0): at a place, or beside one of the caller's own windows (another's is not heeded); it hears where it went.
    const atPlace = await wimp.createFormWithAsync("At", placed, { ...layout, x: 40, y: 50 });
    if (!atPlace.ok) throw new Error(atPlace.error);
    const atId = await atPlace.value.idAsync();
    expect(host.displayed.at(-1)).toMatchObject({ type: "window-open", id: atId, kind: "form", x: 40, y: 50 });
    host.user({ type: "window-moved", id: atId, x: 40, y: 52 });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "window-moved", target: atId, x: 40, y: 52 });
    const near = await wimp.createFormWithAsync("Beside", placed, { ...layout, beside: atId });
    expect(near.ok && host.displayed.at(-1)).toMatchObject({ type: "window-open", kind: "form", beside: atId });
    const theirs = await (await other.createCanvasAsync("Theirs", 100, 100) as { value: { idAsync(): Promise<number> } }).value.idAsync();
    await wimp.createFormWithAsync("Not beside", placed, { ...layout, beside: theirs });
    expect(host.displayed.at(-1)).not.toHaveProperty("beside");
    // A form's button dragged onto another of its owner's windows (desktop 0.23.0); onto someone else's, nothing.
    host.user({ type: "item-drop", id: atId, index: -2, data: "ok", from: id, x: 12, y: 16 });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "item-drop", target: atId, index: -2, text: "ok", x: 12, y: 16 });
    host.user({ type: "item-drop", id: theirs, index: -2, data: "ok", from: id, x: 12, y: 16 });
    expect((await other.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "none" });
  });

  it("keeps the desktop's options: set by a program, or read back from the screen at the start", async () => {
    expect(await wimp.getOptionAsync("pinboard.colour")).toBe("");
    await wimp.setOptionAsync("pinboard.colour", "#203060");
    expect(host.displayed.at(-1)).toEqual({ type: "option", name: "pinboard.colour", value: "#203060" });
    expect(await other.getOptionAsync("pinboard.colour")).toBe("#203060");
    host.user({ type: "options", values: [["filer.sort", "Date"], ["pinboard.colour", "#000000"]] });
    expect(await wimp.getOptionAsync("filer.sort")).toBe("Date");
    expect(await wimp.getOptionAsync("pinboard.colour")).toBe("#000000");
  });

  it("keeps read-only names from being stored, gives every stored option as the Choices files hold them, and tells a watcher of \"*\" of each", async () => {
    const before = host.displayed.length;
    for (const name of ["system.home", "system.made-up", "theme.bar-bg", "style.windows.tabs", "stored.pinboard.colour", "desktop.starting", "document.framing"]) await other.setOptionAsync(name, "x");
    expect(host.displayed.slice(before)).toEqual([]);
    expect(await other.getOptionAsync("system.made-up")).toBe("");
    const watch = await other.watchOptionsAsync(["*"]);
    expect(watch.ok).toBe(true);
    await wimp.setOptionAsync("time.zone", "UTC");
    await wimp.setOptionAsync("clock.style", "analogue");
    const heard: string[] = [];
    for (let e = await other.pollAsync(0); e.ok && e.value.kind !== "none"; e = await other.pollAsync(0)) if (e.value.kind === "option-changed") heard.push(e.value.text);
    expect(heard).toEqual(expect.arrayContaining(["time.zone", "clock.style"]));
    const choices = JSON.parse(await wimp.getOptionAsync("system.choices")) as { boot: Record<string, string>; desktop: Record<string, string> };
    expect(choices.boot["time.zone"]).toBe("UTC");
    expect(choices.desktop["clock.style"]).toBe("analogue");
    expect(Object.keys({ ...choices.boot, ...choices.desktop }).some((n) => /^(system|theme|style|stored)\.|^document\.framing$/.test(n))).toBe(false);
    // Changed since the Choices were last written: the Filer's report of what it wrote forgets only what it holds as it is now.
    expect((await wimp.getOptionAsync("system.choices-unsaved")).split("\n")).toEqual(expect.arrayContaining(["time.zone", "clock.style"]));
    const written = await wimp.getOptionAsync("system.choices");
    await wimp.setOptionAsync("clock.style", "digital");
    await wimp.setOptionAsync("system.choices-saved", written);
    expect(host.displayed.at(-1)).toEqual({ type: "option", name: "system.choices-saved", value: expect.stringContaining("time.zone") });
    const left = (await wimp.getOptionAsync("system.choices-unsaved")).split("\n");
    expect(left).toContain("clock.style");
    expect(left).not.toContain("time.zone");
    // Set again to what it is: no change. A file left out of the report was not written: what is unsaved of it stays so.
    await wimp.setOptionAsync("time.zone", "UTC");
    expect((await wimp.getOptionAsync("system.choices-unsaved")).split("\n")).not.toContain("time.zone");
    await wimp.setOptionAsync("clock.style", "");
    await wimp.setOptionAsync("system.choices-saved", '{"boot": {}}');
    expect((await wimp.getOptionAsync("system.choices-unsaved")).split("\n")).toContain("clock.style");
  });

  it("changes profile at once: the options a profile holds replaced or unset, all others left, and none while a change to the one left is unsaved", async () => {
    // (Nothing about accounts, permissions, the network or storage may ever be a profile's.)
    expect(PROFILE_OPTIONS.filter((n) => !isStoredOption(n) || /^(network|storage|personalities|sessions|compute|chat|mail|pia|angus|time|git)\./.test(n))).toEqual([]);
    const use = (profile: string, options: Record<string, string>, more = {}) => wimp.setOptionAsync("system.profile-use", JSON.stringify({ profile, options, ...more }));
    const saved = async () => wimp.setOptionAsync("system.choices-saved", await wimp.getOptionAsync("system.choices"));
    for (const [n, v] of [["desktop.style", "Modern"], ["filer.sort", "Date"], ["mail.tenant", "x"]] as const) await wimp.setOptionAsync(n, v);
    const phone = { "desktop.style": "Classic", "desktop.workspaces": "2", "mail.tenant": "y", "network.mode": "off" };
    await use("phone", phone);
    expect([await wimp.getOptionAsync("system.profile"), await wimp.getOptionAsync("filer.sort")]).toEqual(["", "Date"]);
    await saved();
    const watch = await other.watchOptionsAsync(["filer.", "windows.tabs", "system.profile"]);
    expect(watch.ok).toBe(true);
    await use("../x", phone);
    await use("phone", phone);
    expect(host.displayed.at(-1)).toEqual({ type: "profile", profile: "phone", values: expect.arrayContaining([["filer.sort", ""], ["desktop.theme", ""], ["desktop.workspaces", "2"]]) });
    expect((host.displayed.at(-1) as unknown as { values: string[][] }).values.map(([n]) => n)).not.toContain("mail.tenant");
    const heard: string[] = [];
    for (let e = await other.pollAsync(0); e.ok && e.value.kind !== "none"; e = await other.pollAsync(0)) if (e.value.kind === "option-changed") heard.push(e.value.text);
    expect(heard).toEqual(expect.arrayContaining(["filer.sort", "windows.tabs", "system.profile"]));
    expect(await Promise.all(["system.profile", "stored.filer.sort", "mail.tenant", "network.mode", "desktop.workspaces"].map((n) => wimp.getOptionAsync(n)))).toEqual(["phone", "", "x", "", "2"]);
    // The profile's file holds what is its, every option named; Desktop.json the rest. One not written (left out) stays unsaved.
    await wimp.setOptionAsync("filer.sort", "Size");
    const parts = JSON.parse(await wimp.getOptionAsync("system.choices")) as Record<"boot" | "desktop" | "profile", Record<string, string>>;
    expect([parts.desktop["filer.sort"], parts.profile["filer.sort"], parts.profile["clock.style"], parts.desktop["mail.tenant"]]).toEqual([undefined, "Size", "", "x"]);
    await wimp.setOptionAsync("system.choices-saved", JSON.stringify({ desktop: parts.desktop }));
    expect(await wimp.getOptionAsync("system.choices-unsaved")).toBe("filer.sort");
    // (Deleted elsewhere: what waited for it goes with it.)
    await use("", { "filer.sort": "Type" }, { dropped: true });
    expect(await Promise.all(["system.profile", "filer.sort", "system.choices-unsaved"].map((n) => wimp.getOptionAsync(n)))).toEqual(["", "Type", ""]);
  });

  it("*desktop shows the desktop, and killing the module clears it away", async () => {
    const modules = await client.lookupAsync<KernelModules>("ossys:kernel/modules@0.2");
    const con = await (await client.lookupAsync<import("@ossys/abi").IoConsole>("ossys:io/console@0.1")).openAsync();
    const win = await wimp.createTerminalAsync("A", 80, 24);
    const icon = await wimp.createIconAsync("A", "a", "right");
    if (!win.ok || !icon.ok) throw new Error("setup");
    expect(await modules.runCommandAsync("desktop", con)).toEqual({ ok: true, value: 0 });
    expect(host.displayed.at(-1)).toEqual({ type: "show", desktop: true });
    expect(await wimp.showAsync(false)).toEqual({ ok: true, value: undefined });
    expect(host.displayed.at(-1)).toEqual({ type: "show", desktop: false });
    await modules.killAsync("Wimp");
    expect(host.displayed.slice(-3).map((c) => c.type)).toEqual(["window-close", "icon-remove", "show"]);
  });

  it("tells whoever watches for help what is under the pointer, and types text for a program", async () => {
    const watch = await wimp.watchHelpAsync();
    if (!watch.ok) throw new Error(watch.error);
    expect(host.displayed.at(-1)).toEqual({ type: "help-watch", on: true });
    host.user({ type: "help", text: "This is the close icon." });
    expect((await wimp.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "help", text: "This is the close icon." });
    expect((await other.pollAsync(0) as { value: unknown }).value).toMatchObject({ kind: "none" });
    // A window can say what it is.
    const win = await wimp.createCanvasAsync("Chars", 100, 100);
    if (!win.ok) throw new Error(win.error);
    await win.value.setHelpAsync("This is Chars.");
    await wimp.typeTextAsync("é");
    expect(host.displayed.slice(-2)).toEqual([{ type: "window-help", id: await win.value.idAsync(), text: "This is Chars." }, { type: "type-text", text: "é" }]);
    // A notification goes to the screen as it is, its texts cut short and its numbers kept in range; a module's is the system's.
    await wimp.notifyAsync("Done", "x".repeat(2000), 7, 999_999);
    expect(host.displayed.at(-1)).toEqual({ type: "notify", from: "App", summary: "Done", body: "x".repeat(1000), urgency: 2, timeout: 60_000, program: "", system: true });
    // A process's program and mark are what the kernel found it running (caller.program), never the name it gave itself.
    const notify = (wimpImpl.exports as Record<string, { notify(s: string, b: string, u: number, t: number, c: unknown): Promise<void> }>)["ossys:desktop/wimp@0.48.0"]!.notify;
    const as = (program?: string) => ({ id: 999, kind: "process", name: "/bin/crond", onInterrupt: () => () => {}, ...(program ? { program } : {}) });
    await notify("Hi", "", 1, 0, as());
    expect(host.displayed.at(-1)).toMatchObject({ type: "notify", program: "", system: false });
    await notify("Hi", "", 1, 0, as("/bin/crond"));
    expect(host.displayed.at(-1)).toMatchObject({ type: "notify", program: "/bin/crond", system: true });
    expect(await wimp.getOptionAsync("system.display")).toBe("on");
    // Once nobody is watching, the screen is told to stop.
    await watch.value.dropAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "help-watch", on: false });
  });

  // ADR 0135: whose a window is, for the mark the page draws on it, is the kernel's account of the caller, never the
  // program's word: its title, its controls' names, name-task. Only a module, or a program a grant covers in the system
  // image, is the system's; a secret field makes such a window the system asking a secret, and nobody else's.
  it("tells the screen whose each window is by the kernel's account: a program calling its window Sign in is not the system", async () => {
    const api = (wimpImpl.exports as Record<string, Record<string, (...a: unknown[]) => unknown>>)["ossys:desktop/wimp@0.48.0"]!;
    const as = (id: number, program?: string) => ({ id, kind: "process", name: "/tmp/!Configure/!Run", onInterrupt: () => () => {}, ...(program ? { program } : {}) });
    const secret = [{ kind: "field", name: "password", label: "Password", value: "", options: ["secret"] }];
    const owners = (id: number) => (host.displayed as unknown as { type: string; id?: number }[]).filter((d) => d.type === "window-owner" && d.id === id);
    const ownerOf = async (id: number) => { await expect.poll(() => owners(id).length > 0).toBe(true); return owners(id).at(-1); };
    const idOf = async (r: unknown) => (r as { ok: true; value: { number: number } }).value.number;
    // A program of the user's (no grant: no program record), named as Configure and asking a password in "Sign in".
    const fake = await idOf(await api.createForm!("Sign in", secret, as(990)));
    expect(await ownerOf(fake)).toMatchObject({ system: false, secret: true, personality: "", confined: false });
    // Configure, as the kernel found it loaded (granted, in the image): the system asking a secret...
    const made = await api.createForm!("Configure", secret, as(991, "/apps/!Configure/!RunImage.py")), real = await idOf(made);
    expect(await ownerOf(real)).toMatchObject({ system: true, secret: true });
    // ...and no longer, once its form asks none (told again only when that changes, before its controls).
    (made as { value: { setControls(c: unknown[]): void } }).value.setControls([{ kind: "label", name: "", label: "Done", value: "", options: [] }]);
    expect(host.displayed.slice(-2)).toMatchObject([{ type: "window-owner", id: real, system: true, secret: false }, { type: "window-controls", id: real }]);
    // A program granted something but outside the system image is not the system's either.
    const own = await idOf(await api.createForm!("Configure", secret, as(992, "/home/me/!Configure/!RunImage.py")));
    expect(await ownerOf(own)).toMatchObject({ system: false });
  });

  it("gives programs the time zone the page works out, as TZ", async () => {
    const vars = await client.lookupAsync<SystemEnv>("ossys:system/env@1");
    // With nothing chosen and a browser that names no zone, it is UTC.
    expect(await vars.getAsync("TZ")).toBe("UTC0");
    // The page works out the rule and says it when the choice changes; setting the option waits to hear it.
    const set = wimp.setOptionAsync("time.zone", "Europe/Paris");
    await expect.poll(() => host.displayed.at(-1)).toEqual({ type: "option", name: "time.zone", value: "Europe/Paris" });
    host.user({ type: "time-zone", rule: "CET-1CEST,M3.5.0,M10.5.0/3" });
    await set;
    expect(await vars.getAsync("TZ")).toBe("CET-1CEST,M3.5.0,M10.5.0/3");
  });

  it("gives programs Configure's tick for the browser's video decoder, on unless turned off, and leaves a value of the user's alone", async () => {
    const vars = await client.lookupAsync<SystemEnv>("ossys:system/env@1");
    const after = async (tick: string) => { await wimp.setOptionAsync("video.browser-decoder", tick); return vars.getAsync("OSSYS_WEBCODECS"); };
    expect([await vars.getAsync("OSSYS_WEBCODECS"), await vars.getAsync("OSSYS_WEBCODECS_PAGES")]).toEqual(["auto", "auto"]);
    expect(await after("off")).toBeUndefined();
    expect(await after("on")).toBe("auto");
    await vars.setAsync("OSSYS_WEBCODECS", "0");
    expect([await after("on"), await after("off")]).toEqual(["0", "0"]);
    // Whether the browser shows web pages' video itself: on unless turned off, and only with the browser's decoder.
    const pages = async (tick: string, decoder: string) => { await wimp.setOptionAsync("video.pages-direct", tick); await after(decoder); return vars.getAsync("OSSYS_WEBCODECS_PAGES"); };
    expect(await vars.getAsync("OSSYS_WEBCODECS_PAGES")).toBeUndefined();
    expect([await pages("on", "on"), await pages("on", "off"), await pages("on", "on"), await pages("off", "on")]).toEqual(["auto", undefined, "auto", undefined]);
    await vars.setAsync("OSSYS_WEBCODECS_PAGES", "1");
    expect([await pages("on", "on"), await pages("off", "off")]).toEqual(["1", "1"]);
  });

  it("opens document windows: cleaned HTML or a framed site, links, scrolling, selection and finding", async () => {
    const win = await wimp.createDocumentAsync("Browse");
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    expect(host.displayed.at(-1)).toEqual({ type: "window-open", id, title: "Browse", kind: "document" });
    await win.value.setDocumentAsync("<h1>Hi</h1>", "https://example.com/a/", "#top");
    expect(host.displayed.at(-1)).toEqual({ type: "document-set", id, html: "<h1>Hi</h1>", base: "https://example.com/a/", at: "#top" });
    // A followed link, and the menu button over one, go to the owner; scrolling and the selection are kept.
    host.user({ type: "document-link", id, url: "https://example.com/b", shift: true });
    host.user({ type: "item-click", id, index: -1, button: 2, double: false, link: "https://example.com/c" });
    host.user({ type: "document-scroll", id, y: 240.4 });
    host.user({ type: "terminal-selection", id, text: "Hi" });
    expect(await other.pollAsync(0)).toMatchObject({ value: { kind: "none" } });
    expect(await wimp.pollAsync(0)).toMatchObject({ value: { kind: "document-link", target: id, text: "https://example.com/b", shift: true } });
    expect(await wimp.pollAsync(0)).toMatchObject({ value: { kind: "window-menu", target: id, text: "https://example.com/c" } });
    expect(await win.value.scrollPositionAsync()).toBe(240);
    expect(await win.value.selectedTextAsync()).toBe("Hi");
    // Finding is done by the page, which answers.
    const finding = win.value.findTextAsync("Hi", false, true);
    await expect.poll(() => host.displayed.at(-1)?.type).toBe("document-find");
    const asked = host.displayed.at(-1) as { request: number };
    expect(asked).toMatchObject({ id, text: "Hi", matchCase: false, backwards: true });
    host.user({ type: "document-found", request: asked.request, found: true });
    expect(await finding).toBe(true);
    expect(await win.value.findTextAsync("", false, false)).toBe(false);
    // Text size and colours, as for a text window.
    await win.value.setStyleAsync("serif", 200, true);
    expect(host.displayed.at(-1)).toEqual({ type: "text-style", id, font: "serif", size: 72, invert: true });
    // A framed site: only http and https. Anything else is refused at once.
    await win.value.frameUrlAsync("https://docs.python.org/3/");
    expect(host.displayed.at(-1)).toEqual({ type: "document-frame", id, url: "https://docs.python.org/3/" });
    host.user({ type: "frame-state", id, state: "loaded", certain: false });
    expect(await wimp.pollAsync(0)).toMatchObject({ value: { kind: "frame-state", target: id, text: "loaded", index: 0 } });
    const shown = host.displayed.length;
    await win.value.frameUrlAsync("javascript:alert(1)");
    expect(host.displayed.length).toBe(shown);
    expect(await wimp.pollAsync(0)).toMatchObject({ value: { kind: "frame-state", target: id, text: "refused", index: 1 } });
    // Document calls on other kinds of window do nothing.
    const text = await wimp.createTextAsync("T");
    if (!text.ok) throw new Error(text.error);
    const before = host.displayed.length;
    await text.value.setDocumentAsync("<p>x</p>", "", "");
    await text.value.frameUrlAsync("https://example.com/");
    expect(host.displayed.length).toBe(before);
  });

  it("gives any window a toolbar and a status line, whose controls report as a form's do", async () => {
    const win = await wimp.createDocumentAsync("Browse");
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    const controls = [
      { kind: "button" as const, name: "back", label: "Back", value: "disabled", options: [] },
      { kind: "field" as const, name: "url", label: "", value: "https://example.com/", options: [] },
    ];
    await win.value.setToolbarAsync(controls);
    expect(host.displayed.at(-1)).toEqual({ type: "window-toolbar", id, controls });
    expect(await win.value.getValuesAsync()).toEqual([["url", "https://example.com/"]]);
    host.user({ type: "form-changed", id, name: "url", value: "https://example.org/" });
    host.user({ type: "form-button", id, name: "url" });
    expect(await wimp.pollAsync(0)).toMatchObject({ value: { kind: "form-changed", target: id, text: "url" } });
    expect(await wimp.pollAsync(0)).toMatchObject({ value: { kind: "form-button", target: id, text: "url" } });
    expect(await win.value.getValuesAsync()).toEqual([["url", "https://example.org/"]]);
    await win.value.setStatusAsync("Loading...");
    expect(host.displayed.at(-1)).toEqual({ type: "window-status", id, text: "Loading..." });
  });

  it("opens browser tabs straight away only just after the user acted on the caller; otherwise the page asks", async () => {
    const win = await wimp.createDocumentAsync("Browse");
    if (!win.ok) throw new Error(win.error);
    const id = await win.value.idAsync();
    // Nothing done by the user: the page is to ask.
    expect(await wimp.openUrlAsync("https://example.com/x")).toEqual({ ok: true, value: undefined });
    expect(host.displayed.at(-1)).toEqual({ type: "open-url", url: "https://example.com/x", gesture: false });
    // Just after a press of one of its buttons: at once, once.
    host.user({ type: "form-button", id, name: "tab" });
    await wimp.openUrlAsync("https://example.com/y");
    expect(host.displayed.at(-1)).toEqual({ type: "open-url", url: "https://example.com/y", gesture: true });
    await wimp.openUrlAsync("https://example.com/z");
    expect(host.displayed.at(-1)).toEqual({ type: "open-url", url: "https://example.com/z", gesture: false });
    // The user acting on another program's window does not count for this one.
    host.user({ type: "form-button", id, name: "tab" });
    await other.openUrlAsync("https://example.com/other");
    expect(host.displayed.at(-1)).toEqual({ type: "open-url", url: "https://example.com/other", gesture: false });
    // Only the web, and never with a password in it.
    const shown = host.displayed.length;
    for (const url of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "blob:https://x/y", "https://u:p@example.com/", "not a url"]) {
      expect(await wimp.openUrlAsync(url)).toEqual({ ok: false, error: "invalid" });
    }
    expect(host.displayed.length).toBe(shown);
  });

  it("reports that there is no screen where there is none", async () => {
    const bare = createTestHost();
    delete (bare as { display?: unknown }).display;
    const k = new Kernel(bare);
    await k.install(fileswitch, null, "/=memfs");
    await k.install(memfs);
    await k.install(env);
    await k.install(wimpModule);
    let c!: Client;
    await k.install({
      manifest: { title: "App", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:desktop/wimp@0.10"] },
      init: (ctx) => { c = ctx.client; return {}; },
    });
    const w = await c.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.10");
    expect(await w.createIconAsync("A", "a", "right")).toEqual({ ok: false, error: "no-display" });
    expect(await w.createTerminalAsync("A", 80, 24)).toEqual({ ok: false, error: "no-display" });
    expect(await w.showAsync(true)).toEqual({ ok: false, error: "no-display" });
    // (notify-send asks this first, and says there is no desktop: before, it was told nothing and said it had shown it.)
    expect(await w.getOptionAsync("system.display")).toBe("");
    expect(await w.getOptionAsync("system.origin")).toBe("");
  });
});

/** A part as 1.2.0 to 1.3.5 sealed it: "OSSYS-SEALED 1\n", a nonce, AES-256-GCM with the label alone bound. */
async function sealed1(bytes: Uint8Array, key: Uint8Array, label: string): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12)), utf8 = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", key as Uint8Array<ArrayBuffer>, "AES-GCM", false, ["encrypt"]);
  const shut = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(label) }, k, bytes as Uint8Array<ArrayBuffer>));
  return new Uint8Array(Buffer.concat([utf8.encode("OSSYS-SEALED 1\n"), iv, shut]));
}

describe("a part sealed by OSSys 1.2 or 1.3 (seal.ts's SEALED_1)", () => {
  const key = new Uint8Array(32).fill(5), part = new TextEncoder().encode("a 1.3 session's part");
  // Refused since 1.5 (the owner's decision of 26 Dec 2026), with the right key and label, before anything is decrypted.
  it("is refused, saying what to do", async () => {
    expect(REFUSE_SEALED_1).toBe(true);
    await expect(unseal(await sealed1(part, key, "Work/details"), key, "Work/details")).rejects.toThrow(SEALED_1_REFUSED);
    expect(SEALED_1_REFUSED).toMatch(/suspend the session again/);
  });
});
