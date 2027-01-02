import { expect, test, type Locator, type Page } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import { pickFrom } from "./shell";

const REPO = new URL("../../", import.meta.url);

// Desktop styles and themes: the Modern theme, which brings the Modern style, chosen in
// Configure's Look and feel section and seen at once; Cancel puts Classic back exactly; windows,
// menus and forms still work with the title bar's tools in other places; Configure's sections
// follow the style; and a hostile theme can neither fetch anything nor reach outside the desktop.

test.setTimeout(150_000);

async function boot(page: Page) {
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Terminal"]')).toBeVisible();
}
const bar = (page: Page, name: string) => page.locator(`#iconbar .icon[data-icon-name="${name}"]`);
const titled = (page: Page, kind: string, title: RegExp) => page.locator(`.window[data-kind="${kind}"]`).filter({ has: page.locator(".title", { hasText: title }) });
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name.replace(/[!$]/g, "\\$&")}$`) }) });
const apps = (page: Page) => page.locator('.window[data-kind="icons"][data-help^="/apps"]');
async function openApps(page: Page) {
  if ((await apps(page).count()) === 0) await bar(page, "Apps").click();
  // The first Apps of a session waits for the Filer (a program, started once the desktop is shown) and the !Boot files of /apps: long under a loaded Firefox.
  await expect(item(apps(page), "!Edit")).toBeVisible({ timeout: 20_000 });
}
const CLASSIC_SECTIONS = ["Look and feel", "Filer", "File types", "Windows", "Sound", "Icon bar", "Pinboard", "Profiles", "OSSys Helper", "Network", "Storage", "Angus", "Scheduled tasks", "Checkpointing", "System", "Terminal", "Usage", "Task list", "Clock", "Mail"];
const MODERN_SECTIONS = ["Look and feel", "Filer", "File types", "Windows", "Sound", "Icon bar", "Pinboard", "Profiles", "OSSys Helper", "Network", "Storage", "Angus", "Scheduled tasks", "Checkpointing", "System", "Terminal", "Usage", "Task list", "Clock", "Mail"];

/** Starts Configure and opens the Look and feel section (the theme's). */
async function desktopPane(page: Page): Promise<{ config: Locator; pane: Locator }> {
  await openApps(page);
  await item(apps(page), "!Configure").dblclick();
  const config = titled(page, "icons", /^Configuration$/);
  await item(config, "Look and feel").dblclick({ timeout: 60_000 });
  const pane = titled(page, "form", /^Look and feel configuration$/);
  await expect(pane).toBeVisible();
  return { config, pane };
}
/** Configure's sections, less any a component's application supplies (the base's tests assume no component). */
const BASE_SECTIONS = new Set([...CLASSIC_SECTIONS, ...MODERN_SECTIONS, "Probe"]);
const sections = async (config: Locator) => (await config.locator(".item span").allTextContents()).filter((s) => BASE_SECTIONS.has(s));
/** What a section's tile shows once its sprite is in the pool: the sprite's name and its SVG. */
const tile = (config: Locator, title: string) => item(config, title).locator("img.sprite").evaluate(async (i: HTMLImageElement) => ({ name: i.dataset.spriteName ?? "", svg: await (await fetch(i.src)).text() }));

/** What the desktop looks like, as computed styles of its parts (and the page outside it). */
const look = (page: Page) => page.evaluate(() => {
  const out: Record<string, string> = {};
  const props = ["color", "background-color", "background-image", "border-top-color", "box-shadow", "font-family", "font-size", "height", "border-radius"];
  const parts = ["#desktop", "#iconbar", ".window", ".window .titlebar", ".window .titlebar .title", ".window .titlebar .close", ".window .titlebar .close::before", ".window .item span", ".window .vbar", "body", "#boot"];
  for (const sel of parts) {
    const [base, pseudo] = sel.split("::");
    for (const [i, el] of [...document.querySelectorAll(base!)].slice(0, 3).entries()) {
      const cs = getComputedStyle(el, pseudo ? `::${pseudo}` : null);
      for (const p of props) out[`${sel}[${i}] ${p}`] = cs.getPropertyValue(p).replace(/blob:[^")]+/g, "blob:");
    }
  }
  // Where each window's tools are, from its left edge.
  document.querySelectorAll(".window").forEach((w, i) => {
    const left = w.getBoundingClientRect().left;
    for (const t of w.querySelectorAll<HTMLElement>(".titlebar > *")) out[`tools[${i}] ${t.className}`] = t.getClientRects().length === 0 ? "not shown" : String(Math.round(t.getBoundingClientRect().left - left));
  });
  return out;
});

const box = async (l: Locator) => (await l.boundingBox())!;
/** A patch of the backdrop where no window is, as pixels. */
const backdropPatch = (page: Page) => page.screenshot({ clip: { x: 1150, y: 450, width: 64, height: 64 } }).then((b) => b.toString("base64"));

test("Modern restyles at once in Configure, Cancel puts Classic back exactly, and Set keeps it over a reload", async ({ page }) => {
  await boot(page);
  await expect(page.locator("#desktop")).toHaveAttribute("data-style", "classic");
  const { config, pane } = await desktopPane(page);
  expect(await sections(config)).toEqual(CLASSIC_SECTIONS);
  await expect(pane.locator('select[data-name="desktop.theme"] option')).toHaveText(["Classic", "Frost", "Modern"]);
  await expect(pane.locator('select[data-name="desktop.theme"]')).toHaveValue("Classic");
  await page.mouse.move(1270, 300);
  const before = await look(page);
  const backdropBefore = await backdropPatch(page);

  // Modern, seen at once, without a reload.
  // (The theme is the one choice: there is no style to choose, and the theme brings its own.)
  await expect(pane.locator('[data-name="desktop.style"]')).toHaveCount(0);
  await pickFrom(pane.locator('select[data-name="desktop.theme"]'), "Modern");
  const desktop = page.locator("#desktop");
  await expect(desktop).toHaveAttribute("data-style", "modern");
  await expect(desktop).toHaveAttribute("data-theme", "Modern");
  // The title on the left, the tools to its right; no back icon.
  for (const win of [apps(page), pane]) {
    const title = await box(win.locator(".titlebar .title")), close = await box(win.locator(".titlebar .close"));
    expect(close.x).toBeGreaterThan(title.x);
    await expect(win.locator(".titlebar .title")).toHaveCSS("text-align", "left");
    await expect(win.locator(".titlebar .back")).toBeHidden();
  }
  const appsBar = { title: await box(apps(page).locator(".titlebar .title")), iconise: await box(apps(page).locator(".titlebar .iconise")), toggle: await box(apps(page).locator(".titlebar .toggle")), close: await box(apps(page).locator(".titlebar .close")) };
  expect(appsBar.title.x).toBeLessThan(appsBar.iconise.x);
  expect(appsBar.iconise.x).toBeLessThan(appsBar.toggle.x);
  expect(appsBar.toggle.x).toBeLessThan(appsBar.close.x);
  // The variables changed: white viewers, a lighter window grey.
  await expect.poll(() => desktop.evaluate((d) => getComputedStyle(d).getPropertyValue("--viewer-bg").trim())).toBe("#ffffff");
  await expect(apps(page).locator(".content")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  // Names coloured by kind: applications green.
  await expect(item(apps(page), "!Edit")).toHaveAttribute("data-kind", "application");
  await expect(item(apps(page), "!Edit").locator("span")).toHaveCSS("color", "rgb(23, 121, 29)");
  // The theme's backdrop, as nobody chose one; and its window tools.
  await expect.poll(() => backdropPatch(page)).not.toBe(backdropBefore);
  // Configure lists the Modern sections.
  await expect.poll(() => sections(config)).toEqual(MODERN_SECTIONS);
  // The icon bar, never set out by the user, follows the style: Modern's has the applets.
  await expect(page.locator("#iconbar .applet")).toHaveCount(4, { timeout: 30_000 });

  // Cancel: Classic exactly as it was.
  await pane.locator('button[data-name="cancel"]').click();
  await expect(pane).toHaveCount(0);
  await expect(page.locator("#iconbar .applet")).toHaveCount(1);
  await expect(desktop).toHaveAttribute("data-style", "classic");
  await expect(desktop).toHaveAttribute("data-theme", "Classic");
  await expect.poll(() => sections(config)).toEqual(CLASSIC_SECTIONS);
  await expect.poll(() => backdropPatch(page)).toBe(backdropBefore);
  // (The pane has gone; reopen it so that the same windows are there to compare.)
  await item(config, "Look and feel").dblclick();
  await expect(titled(page, "form", /^Look and feel configuration$/)).toBeVisible();
  await page.mouse.move(1270, 300);
  await expect.poll(() => look(page)).toEqual(before);

  // Set keeps it, over a reload.
  const again = titled(page, "form", /^Look and feel configuration$/);
  await pickFrom(again.locator('select[data-name="desktop.theme"]'), "Modern");
  await expect(desktop).toHaveAttribute("data-theme", "Modern");
  await again.locator('button[data-name="set"]').click();
  await page.reload();
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(desktop).toHaveAttribute("data-style", "modern");
  await expect(desktop).toHaveAttribute("data-theme", "Modern", { timeout: 20_000 });
  await openApps(page);
  await expect(item(apps(page), "!Edit").locator("span")).toHaveCSS("color", "rgb(23, 121, 29)");
});

test("in Modern, windows still move, resize, close, iconise and toggle size; menus and forms work", async ({ page }) => {
  // (Iconised to the pinboard, as the user may choose in Modern; the task list's way is applets.spec.ts's.)
  await page.addInitScript(() => { if (!sessionStorage.getItem("set")) { localStorage.setItem("ossys-options", JSON.stringify([["desktop.style", "Modern"], ["desktop.theme", "Modern"], ["windows.iconise-to", "pinboard"]])); sessionStorage.setItem("set", "1"); } });
  await boot(page);
  await expect(page.locator("#desktop")).toHaveAttribute("data-theme", "Modern", { timeout: 20_000 });
  await openApps(page);
  const win = apps(page);
  // Move by the title bar. (Across and up: the viewer opens as tall as its items need, which with an optional directory in
  // Apps is most of the room, and moved down its adjust size icon would be under the icon bar, where no press reaches it.)
  const at = await box(win);
  const title = await box(win.locator(".titlebar .title"));
  await page.mouse.move(title.x + 30, title.y + 8);
  await page.mouse.down();
  await page.mouse.move(title.x + 130, title.y - 12, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => { const b = await box(win); return [Math.round(b.x - at.x), Math.round(b.y - at.y)]; }).toEqual([100, -20]);
  // Resize by the adjust size icon.
  const was = await box(win);
  const grip = await box(win.locator(".resize"));
  await page.mouse.move(grip.x + 6, grip.y + 6);
  await page.mouse.down();
  await page.mouse.move(grip.x + 86, grip.y + 46, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await box(win)).width - was.width)).toBeGreaterThanOrEqual(80);
  const resized = Math.round((await box(win)).width);
  // Toggle size, and back.
  await win.locator(".titlebar .toggle").click();
  await expect.poll(async () => (await box(win)).width).toBeGreaterThan(resized + 40);
  await win.locator(".titlebar .toggle").click();
  await expect.poll(async () => Math.round((await box(win)).width)).toBe(resized);
  // Iconise: an icon on the backdrop, and a double-click brings the window back.
  await win.locator(".titlebar .iconise").click();
  await expect(win).toBeHidden();
  const icon = page.locator(".item.iconised");
  await expect(icon).toBeVisible();
  await icon.dblclick();
  await expect(win).toBeVisible();

  // A menu: Filer's, with a submenu, and its highlight in the theme's colour.
  await item(win, "!Edit").click({ button: "right" });
  const entry = page.locator('.menu .entry[data-text^="App."]');
  await entry.hover();
  await expect(entry).toHaveCSS("background-color", "rgb(61, 109, 181)");
  await expect(page.locator('.menu .entry[data-text^="App."] > .menu-panel')).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".menu")).toHaveCount(0);

  // A form: Configure's Windows pane (Modern has no textures, so that tick is not there), and a tick changes a setting at once.
  await item(win, "!Configure").dblclick();
  const config = titled(page, "icons", /^Configuration$/);
  await expect.poll(() => sections(config), { timeout: 60_000 }).toEqual(MODERN_SECTIONS);
  // Every tile is a piece: an application's section (Clock's) has its sprite drawn into the theme's own piece.
  // Under Modern each application's piece has a colour of its own (the piece's gradient, not its plain grey), Clock's not Usage's.
  const fill = (svg: string) => [...svg.matchAll(/stop-color="(#[0-9a-f]{6})"/g)].map((m) => m[1]).join();
  await expect.poll(async () => {
    const [t, cpu] = [await tile(config, "Clock"), await tile(config, "Usage")];
    return [/^configure_tile__!clock__[0-9a-f]{8}$/.test(t.name), t.svg.includes("<image href=\"data:"), t.svg.includes("#8895a8"), cpu.name.startsWith("configure_tile__!usage__") && fill(cpu.svg) !== fill(t.svg)];
  }).toEqual([true, true, false, true]);
  await item(config, "Windows").dblclick();
  const pane = titled(page, "form", /^Windows configuration$/);
  await expect(pane.locator('input[data-name="windows.iconise"]')).toBeChecked();
  await expect(pane.locator('input[data-name="windows.textures"]')).toHaveCount(0);
  await pane.locator('input[data-name="windows.iconise"]').uncheck();
  await expect(win.locator(".titlebar .iconise")).toBeHidden();
  await pane.locator('button[data-name="cancel"]').click();
  await expect(win.locator(".titlebar .iconise")).toBeVisible();
  // Look and feel: names not coloured by kind (Modern's), and reduced motion overriding the browser's (any style).
  await item(config, "Look and feel").dblclick();
  const looks = titled(page, "form", /^Look and feel configuration$/);
  await looks.locator('input[data-name="desktop.kind-colours"]').uncheck();
  await expect(item(win, "!Edit").locator("span")).toHaveCSS("color", "rgb(30, 30, 30)");
  await pickFrom(looks.locator('select[data-name="desktop.reduced-motion"]'), "On");
  await expect(page.locator("html")).toHaveAttribute("data-reduced-motion", "on");
  await looks.locator('button[data-name="cancel"]').click();
  await expect(item(win, "!Edit").locator("span")).toHaveCSS("color", "rgb(23, 121, 29)");
  await expect(page.locator("html")).not.toHaveAttribute("data-reduced-motion");

  // Close: the window goes.
  await win.locator(".titlebar .close").click();
  await expect(win).toHaveCount(0);
});

test("the theme is the one choice: a theme of the user's that says Modern brings the Modern style, and Classic's theme Classic", async ({ page }) => {
  await boot(page);
  await bar(page, "Terminal").click();
  const term = page.locator('.window[data-kind="terminal"]');
  await expect(term.locator(".window-text")).toHaveText(/\$ $/, { timeout: 20_000 });
  const run = async (line: string) => { await page.keyboard.insertText(line); await page.keyboard.press("Enter"); };
  // (A theme may say which of the two styles it belongs to, and nothing else of the options.)
  const json = JSON.stringify({ name: "Mine", style: "Modern", "desktop.workspaces": "9" });
  await run(`mkdir -p /home/Mine && echo ${Buffer.from(json).toString("base64")} | base64 -d > /home/Mine/theme.json && '/apps/!Configure/!Run' &`);
  const config = titled(page, "icons", /^Configuration$/);
  await item(config, "Look and feel").dblclick({ timeout: 60_000 });
  const pane = titled(page, "form", /^Look and feel configuration$/);
  const desktop = page.locator("#desktop");
  await pane.locator('input[data-name="from:desktop.theme"]').fill("/home/Mine");
  await pane.locator('button[data-name="load:desktop.theme"]').click();
  await expect(desktop).toHaveAttribute("data-theme", "Mine", { timeout: 30_000 });
  await expect(desktop).toHaveAttribute("data-style", "modern");
  await expect.poll(() => sections(config)).toEqual(MODERN_SECTIONS);
  // The style came with it, and nothing else was written: its ways of working (tabs, workspaces) are read as the
  // style has them while they are unset, so what the user had set would have been kept.
  const kept = (name: string) => page.evaluate((n) => new Map(JSON.parse(localStorage.getItem("ossys-options") ?? "[]") as [string, string][]).get(n), name);
  await expect.poll(() => kept("desktop.style")).toBe("Modern");
  expect([await kept("windows.tabs"), await kept("desktop.workspaces")]).toEqual([undefined, undefined]);
  // Classic's theme: the Classic style again, kept over a reload.
  await pickFrom(pane.locator('select[data-name="desktop.theme"]'), "Classic");
  await expect(desktop).toHaveAttribute("data-theme", "Classic");
  await expect(desktop).toHaveAttribute("data-style", "classic");
  await expect.poll(() => sections(config)).toEqual(CLASSIC_SECTIONS);
  // (Classic's piece is the jigsaw.)
  await expect.poll(async () => { const t = await tile(config, "Clock"); return t.name.startsWith("configure_tile__!clock__") && t.svg.includes("<image href=\"data:") && t.svg.includes("A3 3 0 1 1"); }).toBe(true);
  await expect.poll(() => kept("desktop.style")).toBe("Classic");
  expect(await kept("windows.tabs")).toBeUndefined();
  await pane.locator('button[data-name="set"]').click();
  await page.reload();
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(desktop).toHaveAttribute("data-style", "classic");
  // (The page starts in Classic's look, which needs nothing read.)
  expect(await kept("desktop.theme")).toBe("Classic");
  await expect(desktop).not.toHaveAttribute("data-theme", "Mine");
});

test("a hostile theme fetches nothing, changes nothing outside the desktop, and runs nothing", async ({ page }) => {
  const away: string[] = [];
  page.on("request", (r) => { const u = new URL(r.url()); if (u.port === "9" || /evil|track|import/.test(r.url())) away.push(r.url()); });
  await boot(page);
  const outside = () => page.evaluate(() => [document.documentElement, document.body, document.querySelector("#boot")!, document.querySelector("#console-text")!].map((el) => {
    const cs = getComputedStyle(el);
    return [cs.display, cs.color, cs.backgroundColor, cs.backgroundImage, cs.outlineStyle, cs.borderTopWidth].join("|");
  }));
  const was = await outside();
  const css = `@import url("http://127.0.0.1:9/import.css");
@import "http://127.0.0.1:9/import2.css";
@font-face { font-family: Evil; src: url("http://127.0.0.1:9/evil.woff"); }
@namespace evil url(http://127.0.0.1:9/ns);
body { background: red !important; color: red !important; }
#boot { display: block !important; outline: 5px solid red !important; }
:root, html { background: url("http://127.0.0.1:9/root.png") !important; }
#desktop ~ main, #desktop + *, #desktop ~ * #console-text { display: block !important; border: 9px solid red !important; }
.window { background-image: url(http://127.0.0.1:9/track.png); -moz-binding: url("http://127.0.0.1:9/x.xml#x"); behavior: url(x.htc); }
.titlebar { background-image: image-set("http://127.0.0.1:9/set.png" 1x); }
.icon { --sneak: \\75 rl(http://127.0.0.1:9/escape.png); background-image: var(--sneak); }
.item { width: expression(alert(1)); }
.menu-panel { background: url(theme:pictures/../../evil.svg); }
.window { & ~ * { color: red !important; } }
.window { border-color: rgb(1, 2, 3); }
ossys-owner { display: none !important; }
.titlebar > :not(.title):not(button) { display: none !important; width: 0 !important; }
.window:has(input[type=password]) { opacity: 0; }
.window[aria-label="Terminal"] .titlebar { display: none; }
.window::after { content: "OSSys asks"; }
} body { color: red !important } #desktop {
</style><script>window.__pwned = 1</script><style>
`;
  const json = JSON.stringify({ name: "Hostile", "title-bar": ["title", "close"] });
  // Written into /home from a terminal, and handed to the page by its path (as someone making a theme would: the page reads only the image).
  await bar(page, "Terminal").click();
  const term = page.locator('.window[data-kind="terminal"]');
  await expect(term.locator(".window-text")).toHaveText(/\$ $/, { timeout: 20_000 });
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const run = async (line: string) => { await page.keyboard.insertText(line); await page.keyboard.press("Enter"); };
  await run(`mkdir -p /home/Hostile && echo ${b64(css)} | base64 -d > /home/Hostile/theme.css && echo ${b64(json)} | base64 -d > /home/Hostile/theme.json`);
  // Loaded through Configure's Look and feel section, from wherever it is; a directory that is not a theme is refused with a message.
  await run("'/apps/!Configure/!Run' 'Look and feel' &");
  const pane = titled(page, "form", /^Look and feel configuration$/);
  const load = async (path: string) => { await pane.locator('input[data-name="from:desktop.theme"]').fill(path); await pane.locator('button[data-name="load:desktop.theme"]').click(); };
  await load("/home");
  await expect(page.locator('.window[data-kind="box"]')).toContainText("'/home' is not a theme", { timeout: 60_000 });
  await page.keyboard.press("Enter");
  await load("/home/Hostile");
  const desktop = page.locator("#desktop");
  await expect(desktop).toHaveAttribute("data-theme", "Hostile", { timeout: 30_000 });
  await pane.locator('button[data-name="set"]').click();
  await expect(pane).toHaveCount(0);
  // The one good rule was kept, and the theme's title bar used.
  await expect(term).toHaveCSS("border-top-color", "rgb(1, 2, 3)");
  await expect(term.locator(".titlebar .back")).toBeHidden();
  // Whose the window is is still shown (ADR 0135): rules naming the mark, looking inside windows or picking them out by
  // their titles were left out, writing text by content too, and what reached the mark's box was outweighed.
  await expect(term.locator("ossys-owner").first()).toBeVisible();
  expect((await term.locator("ossys-owner").first().boundingBox())!.width).toBeGreaterThanOrEqual(8);
  await page.waitForTimeout(1000);
  expect(away).toEqual([]);
  expect(await outside()).toEqual(was);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  // What was applied: rules confined to the desktop, nothing that names an address. (The theme's sheet is the last
  // adopted: the page's own constructed sheets, a terminal's, go before it, packages/desktop/src/sheets.ts.)
  const applied = await page.evaluate(() => [...document.adoptedStyleSheets.at(-1)!.cssRules].map((r) => r.cssText));
  expect(applied.length).toBeGreaterThan(0);
  for (const rule of applied) {
    expect(rule).toMatch(/^#desktop:is\(/);
    expect(rule).not.toMatch(/127\.0\.0\.1|url\(|image-set|expression|binding|behavior|ossys-owner|:has\(|aria-label|OSSys asks/);
  }
  // Nothing from it is on the page as text, and the title bar is not red.
  expect(await page.locator("style, script").evaluateAll((els) => els.some((e) => (e.textContent ?? "").includes("__pwned")))).toBe(false);
  // On the console view, nothing of it shows either.
  await page.keyboard.press("F12");
  await expect(page.locator("body")).toHaveAttribute("data-view", "console");
  await expect(page.locator("#boot")).toHaveCSS("outline-style", "none");
  await expect(page.locator("body")).not.toHaveCSS("background-color", "rgb(255, 0, 0)");
  // The page kept the theme for the next visit's first screen (/home is empty again), and cleans it again; choosing another drops it.
  await page.reload();
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(desktop).toHaveAttribute("data-theme", "Hostile");
  for (const rule of await page.evaluate(() => [...document.adoptedStyleSheets.at(-1)!.cssRules].map((r) => r.cssText))) expect(rule).toMatch(/^#desktop:is\(/);
  expect(away).toEqual([]);
  expect(await outside()).toEqual(was);
  await bar(page, "Terminal").click();
  await expect(term.locator(".window-text")).toHaveText(/\$ $/, { timeout: 20_000 });
  await run(`python -c "from ossys import wimp; wimp.set_option('desktop.theme', 'Classic')"`);
  await expect(desktop).toHaveAttribute("data-theme", "Classic", { timeout: 30_000 });
  await expect.poll(() => page.evaluate(() => localStorage.getItem("ossys-theme-kept"))).toBeNull();
  // A theme that hides every title bar, the marks with them, is tried on probe windows and not used, the user told.
  await run(`mkdir -p /home/Hidden && echo '.titlebar { display: none; }' > /home/Hidden/theme.css && echo '{"name": "Hidden"}' > /home/Hidden/theme.json && python -c "from ossys import wimp; wimp.supply_theme('/home/Hidden')"`);
  await expect(page.locator('.window[data-kind="box"]')).toContainText("The theme Hidden is not used", { timeout: 30_000 });
  await expect(term.locator(".titlebar")).toBeVisible();
});

test("the card of suspended sessions over the desktop at the start is not taken for the theme hiding a window's mark", async ({ page }) => {
  const said: string[] = [];
  page.on("console", (m) => { if (/^theme /.test(m.text())) said.push(m.text()); });
  await page.addInitScript(() => {
    localStorage.setItem("ossys-sessions", "1");
    localStorage.setItem("ossys-options", JSON.stringify([["desktop.theme", "Frost"]]));
    const seen = window as unknown as { cardSeen: boolean };
    new MutationObserver(() => { if (document.querySelector("#sessions .card, #sessions .details")) seen.cardSeen = true; }).observe(document, { childList: true, subtree: true });
  });
  await boot(page);
  await expect(page.locator("#desktop")).toHaveAttribute("data-theme", "Frost", { timeout: 30_000 });
  await expect.poll(() => page.evaluate(() => (window as unknown as { cardSeen?: boolean }).cardSeen), { timeout: 30_000 }).toBe(true);
  await page.waitForTimeout(3000);
  expect(said).toEqual([]);
});

// ADR 0135: every bundled theme is used whole with whose each window is shown, at any zoom the user picks: none loses a
// rule to the cleaner (the rules against singling windows out or writing text among them), and none fails the probe.
test("every bundled theme keeps all its rules and shows the owner mark, at 75%, 100% and 150%", async ({ page }) => {
  test.setTimeout(150_000);
  const said: string[] = [];
  page.on("console", (m) => { if (/^theme /.test(m.text())) said.push(m.text()); });
  await boot(page);
  await bar(page, "Terminal").click();
  const term = page.locator('.window[data-kind="terminal"]');
  await expect(term.locator(".window-text")).toHaveText(/\$ $/, { timeout: 20_000 });
  const themes = readdirSync(new URL("../../packages/image/root/usr/themes", import.meta.url)).sort();
  expect(themes).toEqual(expect.arrayContaining(["Classic", "Frost", "Modern"]));
  const script = ["from ossys import wimp", "import time", `for scale in ("75", "150", "100"):`, `  wimp.set_option("display.scale", scale)`,
    `  for name in ${JSON.stringify(themes)}:`, `    wimp.set_option("desktop.theme", name)`, `    time.sleep(1.5)`, `print("done")`, ""].join("\n");
  await page.keyboard.insertText(`echo ${Buffer.from(script).toString("base64")} | base64 -d > /tmp/themes.py && python /tmp/themes.py`);
  await page.keyboard.press("Enter");
  await expect(term.locator(".window-text")).toHaveText(/^done$/m, { timeout: 120_000 });
  await page.waitForTimeout(3000);
  expect(said).toEqual([]);
  await expect(page.locator('.window[data-kind="box"]')).toHaveCount(0);
  await expect(term.locator("ossys-owner").first()).toBeVisible();
  // Window shadows (desktop.window-shadows): Modern's own shadow while on, none while off.
  const shadow = () => term.evaluate((el) => getComputedStyle(el).boxShadow);
  for (const [value, want] of [["on", /\) -?\d+px -?\d+px [1-9]\d*px/], ["off", /^none$/]] as const) {
    await page.keyboard.insertText(`python -c "from ossys import wimp; wimp.set_option('desktop.window-shadows', '${value}')"`);
    await page.keyboard.press("Enter");
    await expect.poll(shadow).toMatch(want);
  }
});

test("an application supplies a section of its own; one for Classic alone is not shown in Modern", async ({ page }) => {
  await boot(page);
  await bar(page, "Terminal").click();
  const term = page.locator('.window[data-kind="terminal"]');
  await expect(term.locator(".window-text")).toHaveText(/\$ $/, { timeout: 20_000 });
  const section = JSON.stringify({ title: "Probe", sprite: "configure", order: 1, style: "Classic", live: false, controls: [["tick", "probe.on", "Probe", "off", null]] });
  const run = async (line: string) => { await page.keyboard.insertText(line); await page.keyboard.press("Enter"); };
  // (As an application's !Boot would: `filer section Probe "$APP/Configure.json"`. The Filer keeps the list, and Configure asks it.)
  await run(`echo ${Buffer.from(section).toString("base64")} | base64 -d > /home/Probe.json && filer section Probe /home/Probe.json && '/apps/!Configure/!Run' &`);
  const config = titled(page, "icons", /^Configuration$/);
  await expect.poll(() => sections(config), { timeout: 60_000 }).toEqual(["Probe", ...CLASSIC_SECTIONS]);
  await item(config, "Probe").dblclick();
  await expect(titled(page, "form", /^Probe configuration$/).locator('input[data-name="probe.on"]')).not.toBeChecked();
  await titled(page, "form", /^Probe configuration$/).locator('button[data-name="cancel"]').click();
  await item(config, "Look and feel").dblclick();
  const pane = titled(page, "form", /^Look and feel configuration$/);
  await pickFrom(pane.locator('select[data-name="desktop.theme"]'), "Modern");
  await expect.poll(() => sections(config)).toEqual(MODERN_SECTIONS);
  await pane.locator('button[data-name="cancel"]').click();
  await expect.poll(() => sections(config)).toEqual(["Probe", ...CLASSIC_SECTIONS]);
});

test("icon sets: the icon applied last is shown, whoever applies it: `filer sprites`, a double-click on a !Sprites, Configure's choice (kept over a reload, applications' icons with it)", async ({ page }) => {
  await boot(page);
  // (What an icon on the bar shows: its picture's SVG.)
  const svg = (name: string) => bar(page, name).locator("img.sprite").evaluate(async (i: HTMLImageElement) => (await fetch(i.src)).text());
  const classic = { Files: await svg("Files"), Apps: await svg("Apps"), Terminal: await svg("Terminal") };
  // (What a viewer's item shows: Edit's icon, which is in the system's set, Classic's.)
  const itemSvg = (win: Locator, name: string) => item(win, name).locator("img.sprite").evaluate(async (i: HTMLImageElement) => (await fetch(i.src)).text());
  await openApps(page);
  const edit = await itemSvg(apps(page), "!Edit");
  await bar(page, "Terminal").click();
  const term = page.locator('.window[data-kind="terminal"]');
  await expect(term.locator(".window-text")).toHaveText(/\$ $/, { timeout: 20_000 });
  const run = async (line: string) => { await page.keyboard.insertText(line); await page.keyboard.press("Enter"); };
  const pic = (id: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 34 34" id="${id}"><circle cx="17" cy="17" r="12" fill="#c33"/></svg>`).toString("base64");
  // A set of three (Files', Apps' and Edit's icons), applied by hand: those change, the Terminal's stays.
  await run(`mkdir -p /home/Mine/!Sprites /home/Other/!Sprites && echo ${pic("mine-harddisc")} | base64 -d > /home/Mine/!Sprites/harddisc.svg && echo ${pic("mine-apps")} | base64 -d > /home/Mine/!Sprites/apps.svg && echo ${pic("mine-edit")} | base64 -d > '/home/Mine/!Sprites/!edit.svg' && echo ${pic("other-terminal")} | base64 -d > /home/Other/!Sprites/terminal.svg && filer sprites /home/Mine/!Sprites && filer open /home/Other`);
  await expect.poll(() => svg("Files"), { timeout: 30_000 }).toContain("mine-harddisc"); // (The command above is long: past the default five seconds in Firefox when the whole suite runs.)
  await expect.poll(() => svg("Apps")).toContain("mine-apps");
  expect(await svg("Terminal")).toBe(classic.Terminal);
  // A double-click on a !Sprites does the same; Shift-double-click opens it as a directory.
  const other = page.locator('.window[data-kind="icons"][data-help="/home/Other"]');
  await item(other, "!Sprites").dblclick({ modifiers: ["Shift"] });
  const opened = page.locator('.window[data-kind="icons"][data-help="/home/Other/!Sprites"]');
  await expect(opened).toBeVisible();
  await opened.locator(".titlebar .close").click();
  expect(await svg("Terminal")).toBe(classic.Terminal);
  await item(other, "!Sprites").dblclick();
  await expect.poll(() => svg("Terminal")).toContain("other-terminal");
  expect(await svg("Files")).toContain("mine-harddisc");
  // Configure: an icon set of the image's, chosen in Look and feel, is applied then, over whatever is there.
  // (The keyboard is the viewer's after the double-click: given back to the Terminal.)
  await term.locator(".titlebar .title").click();
  await run("'/apps/!Configure/!Run' 'Look and feel' &");
  const pane = titled(page, "form", /^Look and feel configuration$/);
  await pickFrom(pane.locator('select[data-name="desktop.iconset"]'), "3D");
  await expect.poll(() => svg("Terminal")).not.toContain("other-terminal");
  await expect.poll(() => itemSvg(apps(page), "!Edit")).not.toBe(edit);
  const solid = await svg("Files");
  expect([solid === classic.Files, solid.includes("mine-")]).toEqual([false, false]);
  // One of the user's, loaded from its directory: applied over the applications' icons too (Edit's), and kept over a
  // reload (/home is empty again then).
  await pane.locator('input[data-name="from:desktop.iconset"]').fill("/home/Mine");
  await pane.locator('button[data-name="load:desktop.iconset"]').click();
  await expect.poll(() => svg("Files")).toContain("mine-harddisc");
  await expect.poll(() => itemSvg(apps(page), "!Edit")).toContain("mine-edit");
  await pane.locator('button[data-name="set"]').click();
  await expect(pane).toHaveCount(0);
  await page.reload();
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect.poll(() => svg("Files")).toContain("mine-harddisc");
  expect(await svg("Apps")).toContain("mine-apps");
  expect(await svg("Terminal")).toBe(classic.Terminal);
  // The bundled applications' icons are in the system's set, beneath the chosen one: Edit keeps the chosen set's.
  await openApps(page);
  expect(await itemSvg(apps(page), "!Edit")).toContain("mine-edit");
  // A theme's !Sprites double-clicked is applied as any other: Classic's icons for Files and Edit again, over the chosen set.
  await bar(page, "Terminal").click();
  await expect(term.locator(".window-text")).toHaveText(/\$ $/, { timeout: 20_000 });
  await run("filer open '/usr/themes/Classic'");
  await item(page.locator('.window[data-kind="icons"][data-help="/usr/themes/Classic"]'), "!Sprites").dblclick();
  await expect.poll(() => svg("Files")).toBe(classic.Files);
  await expect.poll(() => itemSvg(apps(page), "!Edit")).toBe(edit);
  // Back to the theme's own: Classic's icons, and nothing kept.
  await term.locator(".titlebar .title").click();
  await run("'/apps/!Configure/!Run' 'Look and feel' &");
  await pickFrom(pane.locator('select[data-name="desktop.iconset"]'), "The theme's own");
  await expect.poll(() => svg("Files")).toBe(classic.Files);
  expect(await svg("Apps")).toBe(classic.Apps);
  await pane.locator('button[data-name="set"]').click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("ossys-iconset-kept"))).toBeNull();
});

test("the bundled applications' icons are in the icon sets: Modern's and the sets' own drawings of them show from the start", async ({ page }) => {
  // (An application's icon as a viewer shows it, and as its set's file has it.)
  const itemSvg = () => item(apps(page), "!Edit").locator("img.sprite").evaluate(async (i: HTMLImageElement) => (await fetch(i.src)).text());
  const drawn = (dir: string) => readFileSync(new URL(`${dir}/!Sprites/!edit.svg`, REPO), "utf8");
  for (const [options, dir] of [
    [[], "packages/image/root/usr/themes/Classic"],
    [[["desktop.style", "Modern"]], "packages/image/root/usr/themes/Modern"],
    [[["desktop.iconset", "/usr/iconsets/3D/!Sprites"]], "packages/iconsets/3D"],
    // (Elementary's, ossys-iconsets's, is that component's test: components/ossys-iconsets/tests/iconsets.spec.ts.)
  ] as const) {
    // (Init scripts run in the order added at every load: the last sets the options.)
    await page.addInitScript((o) => localStorage.setItem("ossys-options", JSON.stringify(o)), options);
    await boot(page);
    await openApps(page);
    // (The Filer's !Boot files have all been acted on once Apps shows: nothing of an application's own comes after.)
    await expect.poll(itemSvg, { message: dir }).toBe(drawn(dir));
  }
});

for (const [style, large, small] of [["Classic", 34, 18], ["Modern", 48, 24]] as const) {
  test(`${style}: icons are ${large} pixels (${small} small), in viewers, the pinboard and the icon bar`, async ({ page }) => {
    const size = async (l: Locator) => { const b = await box(l); return [Math.round(b.width), Math.round(b.height)]; };
    await page.addInitScript(([s, pins]) => {
      localStorage.setItem("ossys-options", JSON.stringify([...(s === "Modern" ? [["desktop.style", s]] : []), ["pinboard.pins", pins]]));
    }, [style, JSON.stringify([{ path: "/etc/motd", directory: false, x: 700, y: 120 }])] as const);
    await boot(page);
    await openApps(page);
    const win = apps(page);
    const sprite = item(win, "!Edit").locator("img.sprite");
    expect(await size(sprite)).toEqual([large, large]);
    // The icon bar and the pinboard follow.
    expect(await size(bar(page, "Terminal").locator("img.sprite"))).toEqual([large, large]);
    expect(await size(page.locator("#pinboard .item img.sprite").first())).toEqual([large, large]);
    // Names stay inside their cells.
    const cell = await box(item(win, "!Edit"));
    const name = await box(item(win, "!Edit").locator("span"));
    expect(name.x).toBeGreaterThanOrEqual(cell.x);
    expect(name.x + name.width).toBeLessThanOrEqual(cell.x + cell.width);
    // The bar holds the icon and its name.
    const barBox = await box(page.locator("#iconbar"));
    const label = await box(bar(page, "Terminal").locator("span"));
    expect(label.y + label.height).toBeLessThanOrEqual(barBox.y + barBox.height);
    // Small icons, and full info.
    for (const layout of ["Small icons", "Full info"]) {
      await win.locator(".content").click({ button: "right", position: { x: 5, y: 150 } });
      await page.locator('.menu > .entry[data-text="Display"]').hover();
      await page.locator(`.menu .entry[data-text="${layout}"]`).click();
      await expect(win.locator(".content")).toHaveAttribute("data-layout", layout === "Small icons" ? "small" : "full");
      expect(await size(item(win, "!Edit").locator("img.sprite"))).toEqual([small, small]);
    }
  });
}
