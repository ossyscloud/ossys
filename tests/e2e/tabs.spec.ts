import { expect, test, type Locator, type Page } from "@playwright/test";
import { typeCommand } from "./shell";

// Tabs: in the Modern style any windows can share one frame, shown as tabs on a
// strip under the title bar. Each tab is still its own window (its own `.window` element, hidden
// while another tab is in front), so these tests find a frame as the visible window, and its
// tabs on its strip. Classic has no tabs unless windows.tabs is turned on (a style only presets).

/** What is on the screen: a window, or the tab in front of a frame. */
const shown = (page: Page) => page.locator(".window:visible");
// (Not the consoles, out of sight, of programs the Filer starts: Modern starts its applets so.)
const terminals = (page: Page) => page.locator('.window[data-kind="terminal"]:not([hidden])');
const views = (page: Page) => page.locator('.window[data-kind="icons"]');
const editors = (page: Page) => page.locator('.window[data-kind="text"]');
const strips = (page: Page) => page.locator(".tabstrip");
const tabs = (frame: Locator) => frame.locator(".tabstrip .tab");
const textOf = (win: Locator) => win.locator(".window-text");
const titleOf = (win: Locator) => win.locator(".titlebar .title");
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name.replace(/[.!]/g, "\\$&")}$`) }) });
/** The window a tab stands for. */
const windowOf = async (page: Page, tab: Locator) => page.locator(`.window[data-window="${await tab.getAttribute("data-tab")}"]`);

async function boot(page: Page, style: "Modern" | "Classic" = "Modern", theme?: string) {
  // (Iconised frames go to the pinboard here, as the iconise test expects; Modern's own is the task list: applets.spec.ts.)
  if (style === "Modern") await page.addInitScript((t) => { localStorage.setItem("ossys-options", JSON.stringify([["desktop.style", "Modern"], ["windows.iconise-to", "pinboard"], ...(t ? [["desktop.theme", t]] : [])])); }, theme ?? "");
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Terminal"]')).toBeVisible();
  await expect(page.locator("#desktop")).toHaveAttribute("data-style", style.toLowerCase());
}

/** Opens a Terminal window and waits for its shell's prompt. */
async function openTerminal(page: Page): Promise<Locator> {
  const before = await terminals(page).count();
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  await expect(terminals(page)).toHaveCount(before + 1);
  const win = terminals(page).nth(before);
  await expect(textOf(win)).toHaveText(/\$ $/, { timeout: 20_000 });
  return win;
}

/** Types a command in the window that has the keyboard and returns what it printed. */
const sh = (page: Page, win: Locator, line: string) => typeCommand(page, textOf(win), line, 30_000);

/**
 * What a shell says `expr` is (`echo` in a terminal with the keyboard), found by its markers
 * rather than by where it is: a shell that has just heard of a new size redraws its line.
 */
async function say(page: Page, win: Locator, expr: string): Promise<string> {
  const marker = `=${Math.random().toString(36).slice(2, 7)}=`;
  // (Typed with "" inside the marker, which the shell takes out: so only what it prints has the marker whole.)
  const typed = `${marker.slice(0, 3)}""${marker.slice(3)}`;
  await page.keyboard.type(`echo ${typed}${expr}${typed}`);
  await page.keyboard.press("Enter");
  const found = new RegExp(`${marker}([^=\\n]*)${marker}\\n`);
  await expect(textOf(win)).toHaveText(found, { timeout: 30_000 });
  return found.exec((await textOf(win).textContent()) ?? "")![1]!;
}

/** Opens a menu with the menu button on `on` and follows `path` through it. */
async function menu(page: Page, on: Locator, path: string[]) {
  await on.click({ button: "right" });
  let panel = page.locator(".menu");
  for (const [i, step] of path.entries()) {
    const entry = panel.locator(`:scope > .entry[data-text="${step}"]`);
    if (i < path.length - 1) { await entry.hover(); panel = entry.locator(":scope > .menu-panel"); await expect(panel).toBeVisible(); } else await entry.click();
  }
  await expect(page.locator(".menu")).toHaveCount(0);
}

/** The texts of a menu's entries at the top (or under `under`), then puts it away. */
async function entries(page: Page, on: Locator, under?: string): Promise<string[]> {
  await on.click({ button: "right" });
  let panel = page.locator(".menu");
  // (The owner answers the menu button in its own time.)
  await expect(panel.locator(":scope > .entry").first()).toBeVisible();
  if (under) { const entry = panel.locator(":scope > .entry", { hasText: under }).first(); await entry.hover(); panel = entry.locator(":scope > .menu-panel"); await expect(panel).toBeVisible(); }
  const texts = await panel.locator(":scope > .entry").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.text ?? ""));
  // (Put away by a press on the backdrop, then the window is given the keyboard back: Escape would reach a terminal's program too.)
  await page.mouse.click(4, 4);
  await expect(page.locator(".menu")).toHaveCount(0);
  await on.click();
  return texts;
}

/** The Terminal menu, chosen from in a terminal window. */
const terminalMenu = (page: Page, win: Locator, entry: string) => menu(page, win.locator(".content"), [entry]);

async function openApps(page: Page): Promise<Locator> {
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  const apps = views(page).and(page.locator('[data-help="/apps"]'));
  // The first Apps of a session waits for the Filer to start and run the !Boot files of /apps: long under a loaded Firefox.
  await expect(apps).toHaveCount(1, { timeout: 20_000 });
  await expect(item(apps, "!Edit")).toBeVisible();
  return apps;
}

/** Drags with the pointer, from the middle of `from` to (x, y) on the page, a few steps at a time. */
async function dragTo(page: Page, from: Locator, x: number, y: number) {
  const box = (await from.boundingBox())!;
  await page.mouse.move(box.x + Math.min(30, box.width / 2), box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 40, box.y + 30, { steps: 4 });
  await page.mouse.move(x, y, { steps: 12 });
  await page.mouse.up();
}

/** Moves a window by its title bar, so that its title bar's left end is at (x, y). */
async function move(page: Page, win: Locator, x: number, y: number) {
  const bar = (await titleOf(win).boundingBox())!;
  await page.mouse.move(bar.x + 10, bar.y + bar.height / 2);
  await page.mouse.down();
  await page.mouse.move(x + 10, y, { steps: 6 });
  await page.mouse.up();
}

/**
 * Runs some Python in a terminal (as one line: newlines are written \n, in bash's $'...'), in the background with `bg`.
 * In the background it is only typed, and the caller waits for what the program prints: that follows the shell's prompt,
 * so the prompt `sh` knows a command's end by may never be the last thing in the terminal.
 */
async function python(page: Page, win: Locator, code: string, bg = false): Promise<string> {
  const line = `python -c $'${code.replace(/\n/g, "\\n")}'${bg ? " &" : ""}`;
  if (!bg) return sh(page, win, line);
  await expect(textOf(win)).toHaveText(/\$ ?$/, { timeout: 30_000 });
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
  return "";
}

test("Modern: Open in new tab puts a directory in the same frame; a tab comes to the front by a click or by the keyboard", async ({ page }) => {
  await boot(page);
  const apps = await openApps(page);
  const before = (await apps.boundingBox())!;
  await menu(page, item(apps, "!Edit"), ["App. '!Edit'", "Open in new tab"]);
  // Two viewers, one frame: one window on the screen, with a strip of two tabs.
  await expect(views(page)).toHaveCount(2);
  await expect(shown(page)).toHaveCount(1);
  await expect(strips(page)).toHaveCount(1);
  const frame = shown(page);
  await expect(tabs(frame)).toHaveText(["apps (Thumbs)", "!Edit (Thumbs)"]);
  // The new tab is in front, with the keyboard; the frame's title is its title; the frame has not moved.
  await expect(frame.locator(".tab.active")).toHaveText("!Edit (Thumbs)");
  await expect(titleOf(frame)).toHaveText("!Edit (Thumbs)");
  await expect(item(frame, "!RunImage")).toBeVisible();
  await expect(frame).toHaveClass(/focused/);
  const box = (await frame.boundingBox())!;
  expect(Math.abs(box.x - before.x) + Math.abs(box.y - before.y) + Math.abs(box.width - before.width) + Math.abs(box.height - before.height)).toBeLessThan(2);

  // A click on the other tab shows the other directory, in the same place and size.
  await tabs(frame).first().click();
  await expect(titleOf(shown(page))).toHaveText("apps (Thumbs)");
  await expect(item(shown(page), "!Edit")).toBeVisible();
  await expect(shown(page)).toHaveClass(/focused/);
  await expect(shown(page).locator(".tab.active")).toHaveText("apps (Thumbs)");
  const again = (await shown(page).boundingBox())!;
  expect(Math.abs(again.x - box.x) + Math.abs(again.y - box.y) + Math.abs(again.width - box.width) + Math.abs(again.height - box.height)).toBeLessThan(2);

  // Ctrl-PageDown and Ctrl-PageUp go from tab to tab, round from the last to the first.
  await page.keyboard.press("Control+PageDown");
  await expect(titleOf(shown(page))).toHaveText("!Edit (Thumbs)");
  await page.keyboard.press("Control+PageDown");
  await expect(titleOf(shown(page))).toHaveText("apps (Thumbs)");
  await page.keyboard.press("Control+PageUp");
  await expect(titleOf(shown(page))).toHaveText("!Edit (Thumbs)");
  // Ctrl-F2 closes the tab in front only; one left is a window like any other.
  await page.keyboard.press("Control+F2");
  await expect(views(page)).toHaveCount(1);
  await expect(strips(page)).toHaveCount(0);
  await expect(titleOf(shown(page))).toHaveText("apps (Thumbs)");
  await expect(shown(page)).not.toHaveClass(/tabbed/);

  // A tab's own close icon closes that tab.
  await menu(page, item(apps, "!Edit"), ["App. '!Edit'", "Open in new tab"]);
  await expect(tabs(shown(page))).toHaveCount(2);
  await tabs(shown(page)).nth(1).locator(".tab-close").click();
  await expect(views(page)).toHaveCount(1);
  await expect(strips(page)).toHaveCount(0);
});

test("Modern with the Classic theme: a dropped file goes to the tab in front; the frame's tools act on the whole frame", async ({ page }) => {
  test.setTimeout(120_000);
  // (The Classic theme has the back icon, which the Modern theme leaves out.)
  await boot(page, "Modern", "Classic");
  const term = await openTerminal(page);
  await sh(page, term, "mkdir /home/docs; echo a > /home/a.txt");
  await term.locator(".titlebar .close").click();
  await expect(terminals(page)).toHaveCount(0);
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  await expect(views(page)).toHaveCount(1);
  const home = views(page).first();
  await menu(page, item(home, "docs"), ["Dir. 'docs'", "Open in new tab"]);
  await expect(tabs(shown(page))).toHaveText([/^home( \(Thumbs\))?$/, /^docs( \(Thumbs\))?$/]);
  // Another viewer of /home, out of the frame's way; a file dragged from it onto the frame lands in /home/docs.
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  await expect(shown(page)).toHaveCount(2);
  const other = shown(page).filter({ hasNot: page.locator(".tabstrip") });
  // (Well clear of the frame: Modern's applets have consoles out of sight, which move where new windows open.)
  await move(page, other, 720, 120);
  const at = (await shown(page).filter({ has: page.locator(".tabstrip") }).locator(":scope > .content").boundingBox())!;
  await dragTo(page, item(other, "a.txt"), at.x + at.width / 2, at.y + at.height / 2);
  await expect(item(shown(page).filter({ has: page.locator(".tabstrip") }), "a.txt")).toBeVisible();
  await expect(titleOf(shown(page).filter({ has: page.locator(".tabstrip") }))).toHaveText(/^docs/);
  await expect(item(other, "a.txt")).toBeVisible();

  const grouped = () => shown(page).filter({ has: page.locator(".tabstrip") });
  // Toggle size makes the frame large, whichever tab is in front; again puts it back.
  const small = (await grouped().boundingBox())!;
  await grouped().locator(".titlebar .toggle").click();
  await expect.poll(async () => (await grouped().boundingBox())!.width).toBeGreaterThan(small.width + 100);
  const large = (await grouped().boundingBox())!;
  await tabs(grouped()).first().click();
  await expect(titleOf(grouped())).toHaveText(/^home( \(Thumbs\))?$/);
  const switched = (await grouped().boundingBox())!;
  // (As wide; as high, unless that is less than a window's least height: a viewer grows only as far as its icons need.)
  expect(Math.abs(switched.width - large.width)).toBeLessThan(2);
  expect(Math.abs(switched.height - large.height)).toBeLessThan(10);
  await grouped().locator(".titlebar .toggle").click();
  await expect.poll(async () => Math.round((await grouped().boundingBox())!.width)).toBe(Math.round(small.width));

  // Iconise puts the whole frame on the pinboard as one icon, named after the tab in front; a double-click brings it all back.
  await grouped().locator(".titlebar .iconise").click();
  await expect(shown(page)).toHaveCount(1);
  const icon = page.locator("#windows .iconised");
  await expect(icon).toHaveCount(1);
  await expect(icon.locator("span")).toHaveText(/^home( \(Thumbs\))?$/);
  await icon.dblclick();
  await expect(shown(page)).toHaveCount(2);
  await expect(tabs(grouped())).toHaveText([/^home( \(Thumbs\))?$/, /^docs/]);
  await expect(grouped()).toHaveClass(/focused/);

  // Back puts the frame behind: the other viewer has the keyboard.
  await grouped().locator(".titlebar .back").click();
  await expect(other).toHaveClass(/focused/);

  // The frame's close icon closes every tab.
  await grouped().locator(".titlebar .close").click();
  await expect(views(page)).toHaveCount(1);
  await expect(strips(page)).toHaveCount(0);
});

test("Modern: the Terminal's New tab is a second shell in the same frame; each keeps its own, and both fit the frame", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const first = await openTerminal(page);
  expect(await entries(page, first.locator(".content"))).toContain("New tab");
  await terminalMenu(page, first, "New tab");
  await expect(terminals(page)).toHaveCount(2);
  await expect(shown(page)).toHaveCount(1);
  const frame = shown(page);
  await expect(tabs(frame)).toHaveText(["Terminal", "Terminal"]);
  const second = await windowOf(page, tabs(frame).nth(1));
  await expect(textOf(second)).toHaveText(/\$ $/, { timeout: 20_000 });
  await expect(second).toBeVisible();
  // Each shell keeps its own state.
  await page.keyboard.type("X=second");
  await page.keyboard.press("Enter");
  expect(await say(page, second, "$X")).toBe("second");
  await tabs(frame).first().click();
  await expect(first).toBeVisible();
  await expect(second).toBeHidden();
  await page.keyboard.type("X=first");
  await page.keyboard.press("Enter");
  expect(await say(page, first, "$X")).toBe("first");
  await page.keyboard.press("Control+PageDown");
  await expect(second).toBeVisible();
  expect(await say(page, second, "$X")).toBe("second");
  const size = await say(page, second, "$(stty size)");
  await tabs(shown(page)).first().click();
  expect(await say(page, first, "$(stty size)")).toBe(size);

  // A larger frame: the shell in front is told, and the one behind is told when it comes to the front.
  const corner = (await first.locator(".resize").boundingBox())!;
  await page.mouse.move(corner.x + 8, corner.y + 8);
  await page.mouse.down();
  await page.mouse.move(corner.x + 128, corner.y + 88, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => say(page, first, "$(stty size)")).not.toBe(size);
  const now = await say(page, first, "$(stty size)");
  await tabs(shown(page)).nth(1).click();
  await expect(second).toBeVisible();
  await expect.poll(() => say(page, second, "$(stty size)")).toBe(now);
  expect(await say(page, second, "$X")).toBe("second");
});

// A page has Ctrl-T and Ctrl-Tab only in full screen, and only in Chromium (which then gives it the browser's own
// shortcuts first); Playwright delivers them to the page in any case. Firefox keeps them for itself.
test("Modern in full screen: Ctrl-T is New tab in the Filer and the Terminal, Ctrl-Tab the next tab; without tabs a terminal's program has ^T", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Firefox never gives a page Ctrl-T");
  test.setTimeout(120_000);
  await boot(page);
  await page.evaluate(() => document.documentElement.requestFullscreen());
  await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
  await openApps(page);
  await page.keyboard.press("Control+t");
  await expect(views(page)).toHaveCount(2);
  const filer = shown(page);
  await expect(tabs(filer)).toHaveText(["apps (Thumbs)", "apps (Thumbs)"]);
  await expect(tabs(filer).nth(1)).toHaveClass(/active/);
  await page.keyboard.press("Control+Tab");
  await expect(tabs(filer).first()).toHaveClass(/active/);
  // (The frame's close tool closes both, out of the Terminal's way.)
  await filer.locator(":scope > .titlebar .close").click();
  await expect(views(page)).toHaveCount(0);

  await openTerminal(page);
  await page.keyboard.press("Control+t");
  await expect(terminals(page)).toHaveCount(2);
  const frame = page.locator('.window[data-kind="terminal"]:visible');
  await expect(tabs(frame)).toHaveText(["Terminal", "Terminal"]);
  const second = await windowOf(page, tabs(frame).nth(1));
  await expect(textOf(second)).toHaveText(/\$ $/, { timeout: 20_000 });
  // Tabs turned off: each is a window again, and Ctrl-T is the program's (bash's transpose of two characters).
  await python(page, second, 'from ossys import wimp\nwimp.set_option("windows.tabs", "off")');
  await expect(strips(page)).toHaveCount(0);
  // (Each a window of its own again, a step apart: the keyboard given back to this one.)
  await titleOf(second).click();
  await page.keyboard.type("echo xab");
  await page.keyboard.press("Control+t");
  await page.keyboard.press("Enter");
  await expect(textOf(second)).toHaveText(/^xba$/m, { timeout: 20_000 });
  await expect(terminals(page)).toHaveCount(2);
});

test("Modern: Edit's New tab; a tab with unsaved work is asked about, and stays if the user cancels", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  const apps = await openApps(page);
  await item(apps, "!Edit").dblclick();
  await expect(editors(page)).toHaveCount(1, { timeout: 60_000 });
  const first = editors(page).first();
  await first.locator("textarea").fill("unsaved work");
  await expect(titleOf(first)).toHaveText("* Untitled");
  expect(await entries(page, first.locator("textarea"), "Misc")).toEqual(["Info", "Print", "New tab", "Wordwrap"]);
  await menu(page, first.locator("textarea"), ["Misc", "New tab"]);
  await expect(editors(page)).toHaveCount(2);
  const frame = shown(page).filter({ has: page.locator(".tabstrip") });
  await expect(tabs(frame)).toHaveText(["* Untitled", "Untitled"]);
  await expect(frame.locator(".tab.active")).toHaveText("Untitled");
  // The new document has the keyboard.
  await page.keyboard.type("second");
  await expect(editors(page).nth(1).locator("textarea")).toHaveValue("second");
  await expect(tabs(frame).nth(1)).toHaveText("* Untitled");

  // Closing the first tab asks (it has unsaved work); Cancel keeps it, and its frame.
  await tabs(frame).first().locator(".tab-close").click();
  const box = page.locator('.window[data-kind="box"]');
  await expect(box).toContainText("changes that are not saved");
  await expect(box.locator(".title")).toHaveText("Message from Edit");
  await box.locator("button", { hasText: "Cancel" }).click();
  await expect(box).toHaveCount(0);
  await expect(editors(page)).toHaveCount(2);
  await expect(tabs(frame)).toHaveCount(2);

  // Discard closes it: the other is a window of its own again.
  await tabs(frame).first().locator(".tab-close").click();
  await expect(box).toContainText("changes that are not saved");
  await box.locator("button", { hasText: "Discard" }).click();
  await expect(editors(page)).toHaveCount(1);
  await expect(strips(page)).toHaveCount(0);
  await expect(editors(page).first().locator("textarea")).toHaveValue("second");
});

test("Modern: tabs are dragged along the strip, onto another window to join it (any kind), and out to be windows of their own", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const apps = await openApps(page);
  await move(page, apps, 560, 60);
  const term = await openTerminal(page);
  await terminalMenu(page, term, "New tab");
  await expect(terminals(page)).toHaveCount(2);
  const termFrame = shown(page).filter({ has: page.locator('.tabstrip .tab[title="Terminal"]') }).first();
  await expect(tabs(termFrame)).toHaveCount(2);
  const moving = await windowOf(page, tabs(termFrame).nth(1));
  await expect(textOf(moving)).toHaveText(/\$ $/, { timeout: 20_000 });
  // Onto the Filer window's title bar: a frame of a viewer and a terminal. The terminal's frame is a plain window again.
  const bar = (await titleOf(apps).boundingBox())!;
  await dragTo(page, tabs(termFrame).nth(1), bar.x + bar.width - 40, bar.y + bar.height / 2);
  await expect(strips(page)).toHaveCount(1);
  const frame = shown(page).filter({ has: page.locator(".tabstrip") });
  await expect(tabs(frame)).toHaveText(["apps (Thumbs)", "Terminal"]);
  await expect(frame).toHaveAttribute("data-kind", "terminal");
  await expect(moving).toBeVisible();
  expect(await sh(page, moving, "echo joined")).toBe("joined\n");
  // Along the strip: the terminal's tab before the viewer's.
  const first = (await tabs(frame).first().boundingBox())!;
  await dragTo(page, tabs(frame).nth(1), first.x + 10, first.y + first.height / 2);
  await expect(tabs(frame)).toHaveText(["Terminal", "apps (Thumbs)"]);
  // The viewer's tab dragged out onto the backdrop: two windows, no tabs.
  await dragTo(page, tabs(frame).nth(1), 300, 520);
  await expect(strips(page)).toHaveCount(0);
  await expect(shown(page)).toHaveCount(3);
  const out = views(page).first();
  await expect(out).toBeVisible();
  const where = (await out.boundingBox())!;
  expect(Math.abs(where.y - 520)).toBeLessThan(40);
  await expect(item(out, "!Edit")).toBeVisible();
});

test("Modern: a fixed window and a dialogue box take no tabs", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  const apps = await openApps(page);
  await item(apps, "!SciCalc").dblclick();
  const calc = page.locator('.window[data-kind="canvas"]');
  await expect(calc).toHaveClass(/fixed/, { timeout: 60_000 });
  await move(page, calc, 640, 40);
  await apps.locator(".titlebar .close").click();
  const term = await openTerminal(page);
  await move(page, term, 40, 300);
  await terminalMenu(page, term, "New tab");
  const frame = shown(page).filter({ has: page.locator(".tabstrip") });
  await expect(tabs(frame)).toHaveCount(2);
  const second = await windowOf(page, tabs(frame).nth(1));
  await expect(textOf(second)).toHaveText(/\$ $/, { timeout: 20_000 });
  // Onto the calculator's title bar: nothing happens.
  let bar = (await titleOf(calc).boundingBox())!;
  await dragTo(page, tabs(frame).nth(1), bar.x + bar.width / 2, bar.y + bar.height / 2);
  await expect(tabs(frame)).toHaveCount(2);
  await expect(calc.locator(".tabstrip")).toHaveCount(0);
  await expect(calc).toBeVisible();
  // A box (from Python, in the shell in front): onto its title bar, nothing either.
  await tabs(frame).nth(1).click();
  // (Left running: it waits for the box's answer.)
  await page.keyboard.type(`python -c $'from ossys import wimp\\nb = wimp.create_box("A box", "Hello", None, ["OK"])\\nwhile wimp.poll()["kind"] != "box-choice": pass'`);
  await page.keyboard.press("Enter");
  const box = page.locator('.window[data-kind="box"]');
  await expect(box).toBeVisible({ timeout: 30_000 });
  bar = (await titleOf(box).boundingBox())!;
  await dragTo(page, tabs(frame).first(), bar.x + bar.width / 2, bar.y + bar.height / 2);
  await expect(tabs(frame)).toHaveCount(2);
  await expect(box.locator(".tabstrip")).toHaveCount(0);
  await box.locator("button", { hasText: "OK" }).click();
  await expect(box).toHaveCount(0);
});

test("Modern: the owner hears window-focus as tabs come to the front; a tab its owner closes leaves the frame", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  await move(page, term, 300, 330);
  const script = [
    "from ossys import wimp",
    "a = wimp.create_text(\"Alpha\")",
    "b = wimp.create_text(\"Beta\")",
    "print(\"grouped\", wimp.group_with(b, a.id()), flush=True)",
    "while True:",
    " e = wimp.poll()",
    " if e[\"kind\"] == \"window-focus\": print(\"focus\", \"Alpha\" if e[\"target\"] == a.id() else \"Beta\", flush=True)",
    " if e[\"kind\"] == \"window-closed\": b.close(); print(\"gone\", flush=True); break",
  ].join("\n");
  await python(page, term, script, true);
  await expect(textOf(term)).toContainText("grouped True", { timeout: 30_000 });
  const frame = shown(page).filter({ has: page.locator(".tabstrip") });
  await expect(tabs(frame)).toHaveText(["Alpha", "Beta"]);
  /** What the program has printed since `from`. */
  const since = async (from: number) => ((await textOf(term).textContent()) ?? "").slice(from);
  let from = ((await textOf(term).textContent()) ?? "").length;
  await tabs(frame).first().click();
  await expect(titleOf(frame)).toHaveText("Alpha");
  await expect.poll(() => since(from)).toContain("focus Alpha");
  from = ((await textOf(term).textContent()) ?? "").length;
  await tabs(frame).nth(1).click();
  await expect(titleOf(frame)).toHaveText("Beta");
  await expect.poll(() => since(from)).toContain("focus Beta");
  // Alpha closed by the user; its owner then closes Beta itself: nothing is left.
  await tabs(frame).first().locator(".tab-close").click();
  await expect(textOf(term)).toContainText("gone", { timeout: 20_000 });
  await expect(editors(page)).toHaveCount(0);
  await expect(strips(page)).toHaveCount(0);
});

test("switching the style to Classic makes every tab a window again, and Classic offers no tabs; back in Modern they stay apart", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  const apps = await openApps(page);
  await menu(page, item(apps, "!Edit"), ["App. '!Edit'", "Open in new tab"]);
  await expect(views(page)).toHaveCount(2);
  const term = await openTerminal(page);
  await move(page, term, 400, 300);
  await terminalMenu(page, term, "New tab");
  await expect(strips(page)).toHaveCount(2);
  const second = terminals(page).nth(1);
  await expect(textOf(second)).toHaveText(/\$ $/, { timeout: 20_000 });
  await python(page, second, "from ossys import wimp\nwimp.set_option(\"desktop.style\", \"Classic\")");
  await expect(page.locator("#desktop")).toHaveAttribute("data-style", "classic");
  await expect(strips(page)).toHaveCount(0);
  await expect(page.locator(".window.tabbed, .window.tab-hidden")).toHaveCount(0);
  await expect(shown(page)).toHaveCount(4);
  // Each a step down and right of the other: none on top of another.
  const boxes = await shown(page).evaluateAll((els) => els.map((e) => `${(e as HTMLElement).offsetLeft},${(e as HTMLElement).offsetTop}`));
  expect(new Set(boxes).size).toBe(4);
  // No tab entries anywhere.
  await titleOf(second).click();
  expect(await entries(page, second.locator(".content"))).not.toContain("New tab");
  const viewer = views(page).and(page.locator('[data-help="/apps"]'));
  await titleOf(viewer).click();
  expect(await entries(page, item(viewer, "!Edit"), "App.")).not.toContain("Open in new tab");
  // Back to Modern: the windows stay as they are.
  await titleOf(second).click();
  await python(page, second, "from ossys import wimp\nwimp.set_option(\"desktop.style\", \"Modern\")");
  await expect(page.locator("#desktop")).toHaveAttribute("data-style", "modern");
  await expect(strips(page)).toHaveCount(0);
  await expect(shown(page)).toHaveCount(4);
  expect(await entries(page, second.locator(".content"))).toContain("New tab");
});

test("Classic with tabs and the Filer's toolbar turned on has both: a style only presets", async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem("ossys-options", JSON.stringify([["windows.tabs", "on"], ["filer.toolbar", "on"]])); });
  await boot(page, "Classic");
  const apps = await openApps(page);
  await expect(apps.locator(".toolbar")).toBeVisible();
  await menu(page, item(apps, "!Edit"), ["App. '!Edit'", "Open in new tab"]);
  await expect(views(page)).toHaveCount(2);
  await expect(shown(page)).toHaveCount(1);
  await expect(tabs(shown(page))).toHaveText(["apps", "!Edit"]);
});

test("Classic from the start has no tab anywhere: no strip, no tab entries, and a program's request is refused", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page, "Classic");
  const term = await openTerminal(page);
  expect(await entries(page, term.locator(".content"))).not.toContain("New tab");
  expect(await python(page, term, "from ossys import wimp\na = wimp.create_text(\"A\")\nb = wimp.create_text(\"B\")\nprint(wimp.tabs_on(), wimp.group_with(b, a.id()))")).toContain("False False");
  await expect(strips(page)).toHaveCount(0);
  const apps = await openApps(page);
  expect(await entries(page, item(apps, "!Edit"), "App.")).not.toContain("Open in new tab");
  await item(apps, "!Edit").dblclick();
  const doc = editors(page).filter({ has: page.locator(".title", { hasText: /^Untitled$/ }) });
  await expect(doc).toHaveCount(1, { timeout: 60_000 });
  expect(await entries(page, doc.locator("textarea"), "Misc")).toEqual(["Info", "Print", "Wordwrap"]);
  await expect(strips(page)).toHaveCount(0);
  await expect(page.locator(".window.tabbed, .window.tab-hidden, .tab")).toHaveCount(0);
});
