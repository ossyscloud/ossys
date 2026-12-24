import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BAR_LAYOUTS, STYLES, type Client, type DesktopWimp } from "@ossys/abi";
import { Kernel } from "@ossys/kernel";
import { createTestHost } from "@ossys/kernel/testing";
import { backdropNames, CLASSIC_THEME, filesIn, iconsetDir, MAX_CSS, pack, parseTheme, readIconset, readTheme, themeDir, unpack } from "../../desktop/src/look.ts";
import envModule from "../src/env.ts";
import fileswitch from "../src/fileswitch.ts";
import memfs from "../src/memfs.ts";
import wimpModule from "../src/wimp.ts";
import { here } from "./fixtures/here.ts";

/** (Env has a worker of its own: installed here, in the kernel's.) */
const env = here(envModule);

// Themes and desktop styles: the look is the page's, which reads a theme's
// files itself (look.ts, tried here on the real themes); the Wimp module keeps only the presets.
const ROOT = new URL("../../image/root/", import.meta.url);
const real = (path: string) => readFileSync(new URL(path, ROOT));

describe("theme.json", () => {
  it("keeps what is understood and safe, and takes the rest from Classic", () => {
    expect(parseTheme(real("usr/themes/Classic/theme.json").toString(), "x")).toEqual(CLASSIC_THEME);
    expect(parseTheme(real("usr/themes/Modern/theme.json").toString(), "x")).toEqual({
      name: "Modern", titlebar: ["title", "iconise", "toggle", "close"], titleAlign: "left", backdrop: "Lagoon", kindColours: true, style: "Modern",
    });
    // A theme says which of the two styles it belongs to, and nothing else of the options: anything but "Modern" is Classic.
    for (const style of ["modern", "Other", 4, ["Modern"]]) expect(parseTheme(JSON.stringify({ style, "desktop.workspaces": "9" }), "x")).toEqual({ ...CLASSIC_THEME, name: "x" });
    // (The system's own are the themes the styles preset.)
    for (const name of ["Classic", "Modern"]) expect(STYLES[parseTheme(real(`usr/themes/${name}/theme.json`).toString(), "x").style]!["desktop.theme"]).toBe(name);
    expect(parseTheme("not json", "Mine")).toEqual({ ...CLASSIC_THEME, name: "Mine" });
    expect(parseTheme(null, "Mine").name).toBe("Mine");
    // A title bar must hold the title, known parts only, each once.
    for (const bar of [["close", "back"], ["title", "script"], ["title", "close", "close"], "title"]) {
      expect(parseTheme(JSON.stringify({ "title-bar": bar }), "x").titlebar).toEqual(CLASSIC_THEME.titlebar);
    }
    expect(parseTheme(JSON.stringify({ "title-align": "right", backdrop: "../../etc/passwd", "kind-colours": "yes" }), "x")).toMatchObject({ titleAlign: "centre", backdrop: "Stone", kindColours: false });
  });

  it("names a theme in /usr/themes, or a directory by its whole path, and nothing else", () => {
    expect(themeDir("Modern")).toBe("usr/themes/Modern");
    expect(themeDir("/home/My theme/")).toBe("home/My theme");
    for (const bad of ["../etc", "a/../b", "/home/../etc", "/", "", ".hidden"]) expect(themeDir(bad)).toBeNull();
  });

  it("Classic's style sheet sets exactly the variables the page starts with, to the same values", () => {
    const page = readFileSync(new URL("../../desktop/src/page.css", import.meta.url), "utf8");
    const vars = (css: string) => Object.fromEntries([...css.matchAll(/^\s*(--[\w-]+):\s*(.+?);\s*$/gm)].map((m) => [m[1], m[2]]));
    const block = /#desktop \{\n((?:\s+--.*\n)+)\s*\}/.exec(page)![1]!;
    const classic = vars(real("usr/themes/Classic/theme.css").toString());
    expect(Object.keys(classic).length).toBeGreaterThan(50);
    expect(classic).toEqual(vars(block));
    // Every variable a theme sets is one the page knows (the Modern theme also sets the grain, --texture).
    const modern = vars(real("usr/themes/Modern/theme.css").toString());
    expect(Object.keys(modern).filter((v) => !(v in classic))).toEqual(["--texture"]);
  });
});

describe("reading a theme", () => {
  /** A theme's files as the image holds them, by path within the theme. */
  const theme = (name: string, more: Record<string, Uint8Array> = {}) => {
    const files = new Map<string, Uint8Array>(Object.entries(more));
    for (const sub of ["", "!Sprites/", "pictures/"]) {
      try { for (const f of readdirSync(new URL(`usr/themes/${name}/${sub}`, ROOT), { withFileTypes: true })) if (f.isFile()) files.set(sub + f.name, new Uint8Array(real(`usr/themes/${name}/${sub}${f.name}`))); } catch { /* none */ }
    }
    return files;
  };
  const text = (s: string) => new TextEncoder().encode(s);

  it("gives the Modern theme its facts, style sheet, pictures and sprites; the same reading for files handed over, kept and brought back", async () => {
    const modern = (await readTheme(filesIn(theme("Modern", { "pictures/evil.html": text("<script>"), "sprites/notes.txt": text("x") })), "x"))!;
    expect(modern).toMatchObject({ name: "Modern", titlebar: ["title", "iconise", "toggle", "close"], titleAlign: "left", kindColours: true, backdrop: "Lagoon" });
    expect(modern.css).toBe(real("usr/themes/Modern/theme.css").toString());
    // (Only pictures are taken: not other files.)
    expect(modern.pictures.map((p) => [p.path, p.type])).toEqual([["pictures/popup.svg", "image/svg+xml"], ["pictures/radio.svg", "image/svg+xml"], ["pictures/tick.svg", "image/svg+xml"]]);
    const names = modern.sprites.map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["tool_back", "tool_close", "tool_iconise", "tool_resize", "tool_toggle", "directory", "file_txt", "!edit"]));
    expect(names.length).toBeGreaterThan(60);
    expect(await readTheme(filesIn(unpack(pack(theme("Modern")))!), "x")).toEqual(await readTheme(filesIn(theme("Modern")), "x"));
    expect(unpack(text("[[\"a\",9]]\nshort"))).toBeNull();
    // Classic has no pictures, and its icon set is the system's (read here only when asked for); a directory with no
    // theme.json is not a theme; a style sheet too large to be one is left out.
    expect(await readTheme(filesIn(theme("Classic")), "x", false)).toMatchObject({ name: "Classic", pictures: [], sprites: [] });
    expect((await readTheme(filesIn(theme("Classic")), "x"))!.sprites.map((s) => s.name)).toEqual(expect.arrayContaining(["directory", "harddisc", "tool_close"]));
    expect(await readTheme(filesIn(new Map([["theme.css", text("#desktop {}")]])), "x")).toBeNull();
    const big = text(`#desktop { --window-bg: red; }\n/*${"x".repeat(MAX_CSS)}*/`);
    expect(await readTheme(filesIn(new Map([["theme.json", text("{}")], ["theme.css", big]])), "Big")).toMatchObject({ name: "Big", css: "" });
    // A theme of the user's may still keep its sprites in sprites/, which !Sprites wins over.
    const older = (await readTheme(filesIn(new Map([["theme.json", text("{}")], ["sprites/a.svg", text("<svg/>")], ["sprites/b.svg", text("<svg/>")], ["!Sprites/b.svg", text("<svg id='new'/>")]])), "x"))!;
    expect(older.sprites.map((s) => [s.name, new TextDecoder().decode(s.bytes)])).toEqual([["a", "<svg/>"], ["b", "<svg id='new'/>"]]);
    // An icon set is the sprites at the top of its directory (nothing else, nothing below); desktop.iconset names it by its whole path.
    const set = await readIconset(filesIn(new Map([["directory.svg", text("<svg/>")], ["!Edit.PNG", text("png")], ["notes.txt", text("x")], ["sub/file_c.svg", text("<svg/>")]])));
    expect(set.map((s) => [s.name, s.type])).toEqual([["!edit", "image/png"], ["directory", "image/svg+xml"]]);
    expect(iconsetDir("/usr/iconsets/3D/!Sprites/")).toBe("usr/iconsets/3D/!Sprites");
    for (const bad of ["", "3D", "/", "/home/../etc"]) expect(iconsetDir(bad)).toBeNull();
    // Every backdrop a theme names is one of the textures, by the name it is chosen by.
    const textures = backdropNames(readdirSync(new URL("sys/backdrops", ROOT)));
    expect(textures.get("Brushed metal")).toBe("brushed-metal.svg");
    for (const name of ["Classic", "Modern"]) expect(textures.has(parseTheme(real(`usr/themes/${name}/theme.json`).toString(), "x").backdrop), name).toBe(true);
  });
});

describe("Wimp: styles", () => {
  it("choosing a style sets its presets, the theme among them, and tells the page; files for the page are passed on as they are", async () => {
    const host = createTestHost();
    const kernel = new Kernel(host);
    await kernel.install(fileswitch, null, "/=memfs");
    await kernel.install(memfs);
    await kernel.install(env);
    await kernel.install(wimpModule);
    let c!: Client;
    await kernel.install({
      manifest: { title: "Configure", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:desktop/wimp@0.12"] },
      init: (ctx) => { c = ctx.client; return {}; },
    });
    const wimp = await c.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.12");
    const options = () => host.displayed.filter((d) => d.type === "option").map((d) => [d.name, d.value]);
    await wimp.setOptionAsync("desktop.style", "Modern");
    expect(await wimp.getOptionAsync("desktop.theme")).toBe("Modern");
    // (A style sets its theme and nothing else: its presets, and the bar's layout, are what is read while they are unset.)
    expect(options()).toEqual([["desktop.theme", "Modern"], ["desktop.style", "Modern"]]);
    expect(await wimp.getOptionAsync("stored.windows.tabs")).toBe("");
    expect(await wimp.getOptionAsync("iconbar.layout")).toBe(BAR_LAYOUTS.Modern);
    expect(await wimp.getOptionAsync("stored.iconbar.layout")).toBe("");
    expect(await wimp.getOptionAsync("windows.tabs")).toBe("on");
    // The theme can then be changed alone; the style stays. The page's theme values are read-only options.
    await wimp.setOptionAsync("desktop.theme", "Classic");
    expect(await wimp.getOptionAsync("desktop.style")).toBe("Modern");
    host.user({ type: "theme-values", values: [["backdrop", "Lagoon"]] });
    expect(await wimp.getOptionAsync("theme.backdrop")).toBe("Lagoon");
    // Back to Classic: its presets (no tabs). A style only presets: tabs can be turned on in Classic too.
    await wimp.setOptionAsync("desktop.style", "Classic");
    expect(await wimp.getOptionAsync("desktop.theme")).toBe("Classic");
    expect(await wimp.getOptionAsync("windows.tabs")).toBe("off");
    expect(await wimp.getOptionAsync("style.filer.toolbar")).toBe("off");
    await wimp.setOptionAsync("windows.tabs", "on");
    expect(await wimp.getOptionAsync("windows.tabs")).toBe("on");
    // Nothing of the look is read or sent by the module; what a program hands over goes to the page untouched.
    expect(host.displayed.some((d) => (d.type as string) === "theme" || (d.type as string) === "backdrop" || (d.type === "sprites" && !d.system))).toBe(false);
    await wimp.supplyAsync("theme", "theme.css", new Uint8Array([1, 2]), true);
    await wimp.supplyAsync("theme", "theme.json", new Uint8Array([3]), false);
    expect(host.displayed.filter((d) => d.type === "supply")).toEqual([
      { type: "supply", what: "theme", path: "theme.css", bytes: new Uint8Array([1, 2]), more: true },
      { type: "supply", what: "theme", path: "theme.json", bytes: new Uint8Array([3]), more: false },
    ]);
  });
});
