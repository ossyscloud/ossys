import { expect, test, type Locator, type Page } from "@playwright/test";
import { openTerminal, typeCommand } from "./shell";

// The Filer's view options, as the Modern style sets them: a toolbar and a status line, a
// directory that opens in the window it was opened from, thumbnails, hidden files, and what
// stays as it was (menus, drag and drop, applications). With no style set, everything is
// Classic. (Helpers are copied from desktop.spec.ts.)

// (Not the consoles, out of sight, of programs the Filer starts: Modern starts its applets so.)
const windows = (page: Page) => page.locator(".window:not([hidden])");
const textOf = (win: Locator) => win.locator(".window-text");
const views = (page: Page) => page.locator('.window[data-kind="icons"]');
/** A viewer by its directory (its title is the directory's name; the path is its help). */
const viewer = (page: Page, path: string) => views(page).and(page.locator(`[data-help="${path}"]`));
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name.replace(".", "\\.")}$`) }) });
const bar = (win: Locator, name: string) => win.locator(`.toolbar button[data-name="${name}"]`);

async function boot(page: Page, style?: "Modern") {
  if (style) await page.addInitScript((s) => { localStorage.setItem("ossys-options", JSON.stringify([["desktop.style", s]])); }, style);
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Terminal"]')).toBeVisible();
}


const sh = (page: Page, win: Locator, line: string) => typeCommand(page, textOf(win), line, 20_000);

/** Makes some files in /home from a Terminal, which is then closed. */
async function makeFiles(page: Page): Promise<void> {
  const term = await openTerminal(page);
  await sh(page, term, "mkdir /home/docs; echo a > /home/docs/inner.txt; echo x > /home/a.txt; echo h > /home/.h1; echo h > /home/.h2");
  await sh(page, term, `printf '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="red"/></svg>' > /home/pic.svg`);
  await term.locator(".close").click();
  await expect(windows(page)).toHaveCount(0);
}

async function openHome(page: Page): Promise<Locator> {
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  // (A click as soon as the desktop shows is answered once the Filer has started, which sets up every application first.)
  await expect(home).toHaveCount(1, { timeout: 20_000 });
  return home;
}

async function menu(page: Page, on: Locator, path: string[]) {
  await on.click({ button: "right" });
  let panel = page.locator(".menu");
  for (const [i, step] of path.entries()) {
    const entry = panel.locator(`:scope > .entry[data-text="${step}"]`);
    if (i < path.length - 1) { await entry.hover(); panel = entry.locator(":scope > .menu-panel"); await expect(panel).toBeVisible(); } else await entry.click();
  }
  await expect(page.locator(".menu")).toHaveCount(0);
}

test("Modern: the Filer has a toolbar of picture buttons, and a status line", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page, "Modern");
  await makeFiles(page);
  const home = await openHome(page);
  await expect(home.locator(".toolbar")).toBeVisible();
  await expect(home.locator(".toolbar button")).toHaveCount(9);
  for (const name of ["up", "home", "refresh", "larger", "smaller", "details", "sort", "hidden", "help"]) {
    await expect(bar(home, name).locator("img.sprite")).toHaveAttribute("src", /^blob:/);
    await expect(bar(home, name)).toHaveAttribute("title", /./);
  }
  // Large icons already: Larger is greyed.
  await expect(bar(home, "larger")).toBeDisabled();
  await expect(home.locator(".window-text")).toHaveText("docs\na.txt\npic.svg");
  await expect(home.locator(".status")).toHaveText("3 items (3 hidden)");
  // One item selected: the status line says so.
  await item(home, "a.txt").click();
  await expect(home.locator(".status")).toHaveText(/^1 item selected/);
  await home.locator(".content").click({ position: { x: 5, y: 220 } });
  await expect(home.locator(".status")).toHaveText("3 items (3 hidden)");
});

test("Modern: a directory opens in the same window; Up, Home and Refresh work", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page, "Modern");
  await makeFiles(page);
  const home = await openHome(page);
  await item(home, "docs").dblclick();
  // The same window, with the directory's name and contents.
  await expect(views(page)).toHaveCount(1);
  await expect(viewer(page, "/home/docs")).toHaveCount(1);
  await expect(textOf(views(page)).first()).toHaveText("inner.txt");
  await expect(views(page).locator(".status")).toHaveText("1 item");
  await bar(views(page), "up").click();
  await expect(viewer(page, "/home")).toHaveCount(1);
  await bar(views(page), "up").click();
  await expect(viewer(page, "/")).toHaveCount(1);
  await expect(bar(views(page), "up")).toBeDisabled();
  await bar(views(page), "home").click();
  await expect(viewer(page, "/home")).toHaveCount(1);
  await expect(views(page)).toHaveCount(1);
  // What a shell makes, and removes, shows by itself: the viewer watches its directory. Refresh still works.
  const term = await openTerminal(page);
  await sh(page, term, "echo y > /home/later.txt");
  await expect(textOf(views(page))).toContainText("later.txt");
  await sh(page, term, "mv /home/later.txt /home/renamed.txt");
  await expect(textOf(views(page))).toContainText("renamed.txt");
  await expect(textOf(views(page))).not.toContainText("later.txt");
  await term.locator(".close").click();
  await bar(views(page), "refresh").click();
  await expect(textOf(views(page))).toContainText("renamed.txt");
});

test("a viewer opens at the size the user last gave that folder's, no larger than the screen", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page, "Modern");
  await makeFiles(page);
  let home = await openHome(page);
  const size = () => home.locator(".content").evaluate((c) => { const now = getComputedStyle(c); return [Math.round(parseFloat(now.width)), Math.round(parseFloat(now.height))]; });
  const again = async (screen?: { width: number; height: number }) => {
    await home.locator(".close").click();
    await expect(views(page)).toHaveCount(0);
    if (screen) await page.setViewportSize(screen);
    home = await openHome(page);
    await expect(item(home, "a.txt")).toBeVisible();
  };
  await expect(item(home, "a.txt")).toBeVisible();
  const first = await size();
  // Toggled and put back, nothing is remembered.
  await home.locator(".titlebar .toggle").click();
  await home.locator(".titlebar .toggle").click();
  await again();
  expect(await size()).toEqual(first);
  const grip = (await home.locator(".resize").boundingBox())!;
  await page.mouse.move(grip.x + 8, grip.y + 8);
  await page.mouse.down();
  await page.mouse.move(grip.x + 128, grip.y + 78, { steps: 4 });
  await page.mouse.up();
  const given = await size();
  expect(given).toEqual([first[0]! + 120, first[1]! + 70]);
  await again();
  expect(await size()).toEqual(given);
  // Another folder in the same window leaves it as it is, and has no size of its own.
  await item(home, "docs").dblclick();
  home = viewer(page, "/home/docs");
  await expect(item(home, "inner.txt")).toBeVisible();
  expect(await size()).toEqual(given);
  expect(await page.evaluate(() => (JSON.parse(localStorage.getItem("ossys-viewer-sizes")!) as [string][]).map((k) => k[0]))).toEqual(["/home"]);
  // With filer.resize on it takes each folder's own size as it goes, and one without keeps what is there.
  await page.evaluate(() => { const k = "ossys-viewer-sizes", kept = JSON.parse(localStorage.getItem(k)!) as unknown[]; localStorage.setItem(k, JSON.stringify([...kept, ["/home/docs", 360, 210]])); });
  const term = await openTerminal(page);
  await sh(page, term, `python -c "from ossys import wimp; wimp.set_option('filer.resize', 'on')"`);
  await term.locator(".close").click();
  await bar(home, "up").click();
  home = viewer(page, "/home");
  await expect(item(home, "a.txt")).toBeVisible();
  await expect.poll(size).toEqual(given);
  await item(home, "docs").dblclick();
  home = viewer(page, "/home/docs");
  await expect.poll(size).toEqual([360, 210]);
  // A smaller screen: all of it is on it, and what is remembered stays.
  const screen = page.viewportSize()!;
  await again({ width: 520, height: 330 });
  const box = (await home.boundingBox())!, room = (await page.locator("#windows").boundingBox())!;
  expect([box.x >= room.x, box.y >= room.y, box.x + box.width <= room.x + room.width + 1, box.y + box.height <= room.y + room.height + 1]).toEqual([true, true, true, true]);
  await again(screen);
  expect(await size()).toEqual(given);
});

test("Modern: the item menu opens a directory in a new window; hidden files toggle; the layout buttons", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page, "Modern");
  await makeFiles(page);
  const home = await openHome(page);
  await menu(page, item(home, "docs"), ["Dir. 'docs'", "Open in new window"]);
  await expect(views(page)).toHaveCount(2);
  await expect(viewer(page, "/home/docs")).toHaveCount(1);
  await expect(viewer(page, "/home")).toHaveCount(1);
  await viewer(page, "/home/docs").locator(".close").click();
  // The tab entry is there too: a tab of the same frame (tests/e2e/tabs.spec.ts has the rest). Its own close icon closes it.
  await menu(page, item(home, "docs"), ["Dir. 'docs'", "Open in new tab"]);
  await expect(viewer(page, "/home/docs")).toHaveCount(1);
  await expect(page.locator(".tabstrip .tab")).toHaveCount(2);
  await page.locator(".tabstrip .tab").nth(1).locator(".tab-close").click();
  await expect(viewer(page, "/home/docs")).toHaveCount(0);
  await expect(page.locator(".tabstrip")).toHaveCount(0);
  // Hidden files.
  await bar(home, "hidden").click();
  await expect(home.locator(".window-text")).toHaveText("docs\n.bash_history\n.h1\n.h2\na.txt\npic.svg");
  await expect(home.locator(".status")).toHaveText("6 items");
  await bar(home, "hidden").click();
  await expect(home.locator(".status")).toHaveText("3 items (3 hidden)");
  // Layouts.
  await bar(home, "smaller").click();
  await expect(home.locator(".content")).toHaveAttribute("data-layout", "small");
  await bar(home, "details").click();
  await expect(home.locator(".content")).toHaveAttribute("data-layout", "full");
  await bar(home, "details").click();
  await expect(home.locator(".content")).toHaveAttribute("data-layout", "small");
  await bar(home, "larger").click();
  await expect(home.locator(".content")).toHaveAttribute("data-layout", "large");
});

test("Modern: a picture's icon is the picture", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page, "Modern");
  await makeFiles(page);
  const home = await openHome(page);
  const pic = item(home, "pic.svg");
  await expect(pic).toHaveAttribute("data-sprite", /^file_svg__[0-9a-f]{8}$/);
  await expect(home.locator(".title")).toHaveText("home (Thumbs)");
  // Once loaded, its sprite is the thumbnail: a picture that draws the file.
  await expect(async () => {
    const svg = await page.evaluate(async (src) => (await fetch(src)).text(), (await pic.locator("img").getAttribute("src"))!);
    expect(svg).toContain("<image");
  }).toPass({ timeout: 20_000 });
  const typeIcon = await item(home, "a.txt").locator("img").getAttribute("src");
  expect(await pic.locator("img").getAttribute("src")).not.toBe(typeIcon);
  // One too large to give the page whole (here noise, 480 KB) is made small by Images first, in the Filer's own place in /run (ADR 0178), and nothing is left there.
  const term = await openTerminal(page);
  await sh(page, term, `python -c "import os,zlib,struct; c=lambda t,d: struct.pack('>I',len(d))+t+d+struct.pack('>I',zlib.crc32(t+d)); open('/home/big.png','wb').write(bytes.fromhex('89504e470d0a1a0a')+c(b'IHDR',struct.pack('>IIBBBBB',400,400,8,2,0,0,0))+c(b'IDAT',zlib.compress(b''.join(bytes(1)+os.urandom(1200) for _ in range(400))))+c(b'IEND',b''))"`);
  await expect(async () => {
    const svg = await page.evaluate(async (src) => (await fetch(src)).text(), (await item(home, "big.png").locator("img").getAttribute("src"))!);
    expect(svg).toContain("data:image/jpeg");
  }).toPass({ timeout: 40_000 });
  expect(await sh(page, term, "ls -A /run/filer")).toBe("");
});

test("Modern: a directory shown in a viewer is drawn open where its icon is, shut when the viewer closes, and shut with the option off", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page, "Modern");
  await makeFiles(page);
  const home = await openHome(page);
  const docs = item(home, "docs");
  await expect(docs).toHaveAttribute("data-sprite", "directory");
  await docs.evaluate((el) => { (el as HTMLElement).dataset.mark = "kept"; });
  await menu(page, docs, ["Dir. 'docs'", "Open in new window"]);
  await expect(viewer(page, "/home/docs")).toHaveCount(1);
  await expect(docs).toHaveAttribute("data-sprite", "directory_open");
  await expect(docs.locator("img.sprite")).toHaveAttribute("data-sprite-name", "directory_open");
  // (Changed where it is: the same element, nothing listed again.)
  await expect(docs).toHaveAttribute("data-mark", "kept");
  await viewer(page, "/home/docs").locator(".close").click();
  await expect(docs).toHaveAttribute("data-sprite", "directory");
  // The option turned off (as Configure's Filer section stores it) draws it shut at once.
  await menu(page, docs, ["Dir. 'docs'", "Open in new window"]);
  await expect(docs).toHaveAttribute("data-sprite", "directory_open");
  const term = await openTerminal(page);
  await sh(page, term, `python -c "from ossys import wimp; wimp.set_option('filer.open-icons', 'off')"`);
  await expect(docs).toHaveAttribute("data-sprite", "directory");
  await term.locator(".close").click();
});

test("Modern: dragging a file to another viewer copies it; an application runs on a double-click, Shift opens it in place", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page, "Modern");
  await makeFiles(page);
  const home = await openHome(page);
  // Move it aside, then open /tmp from the icon bar.
  const title = (await home.locator(".titlebar .title").boundingBox())!;
  await page.mouse.move(title.x + 40, title.y + 10);
  await page.mouse.down();
  await page.mouse.move(title.x + 520, title.y + 250, { steps: 4 });
  await page.mouse.up();
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click({ button: "right" });
  await page.locator('.menu .entry[data-text="Open root"]').click();
  await item(viewer(page, "/"), "tmp").dblclick();
  const tmp = viewer(page, "/tmp");
  await expect(tmp).toHaveCount(1);
  await expect(views(page)).toHaveCount(2);
  const from = (await item(home, "a.txt").boundingBox())!;
  const to = (await tmp.locator(".content").boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 20, from.y + 40, { steps: 3 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(item(tmp, "a.txt")).toBeVisible();
  await expect(item(home, "a.txt")).toBeVisible();
  // Applications.
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  const apps = viewer(page, "/apps");
  await expect(apps).toHaveCount(1);
  await item(apps, "!Edit").dblclick({ modifiers: ["Shift"] });
  await expect(viewer(page, "/apps/!Edit")).toHaveCount(1);
  await expect(viewer(page, "/apps")).toHaveCount(0);
  await bar(views(page).filter({ has: page.locator(".title", { hasText: "!Edit" }) }), "up").click();
  await expect(viewer(page, "/apps")).toHaveCount(1);
  await item(viewer(page, "/apps"), "!Edit").dblclick();
  await expect(page.locator('.window[data-kind="text"]').locator(".title")).toHaveText("Untitled", { timeout: 60_000 });
  await expect(viewer(page, "/apps")).toHaveCount(1);
});

test("Modern: Configure's Filer section sets the view options, and a viewer follows when it is used again", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page, "Modern");
  const home = await openHome(page);
  await expect(home.locator(".toolbar")).toBeVisible();
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "!Configure").dblclick();
  const config = views(page).filter({ has: page.locator(".title", { hasText: /^Configuration/ }) });
  await item(config, "Filer").dblclick({ timeout: 60_000 });
  const pane = page.locator('.window[data-kind="form"]');
  // The options the Modern style brings, shown as it sets them.
  await expect(pane.locator('input[data-name="filer.open"][value="This window"]')).toBeChecked({ timeout: 30_000 });
  await expect(pane.locator('input[data-name="filer.toolbar"]')).toBeChecked();
  await expect(pane.locator('input[data-name="filer.thumbnails"]')).toBeChecked();
  await pane.locator('input[data-name="filer.toolbar"]').uncheck();
  await pane.locator('button[data-name="set"]').click();
  await expect(pane).toHaveCount(0);
  // The viewer takes the new setting when the user comes back to it.
  await home.locator(".titlebar .title").click();
  await expect(home.locator(".toolbar")).toBeHidden();
});

test("with no style set the Filer is Classic: no toolbar, a window for each directory", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  await makeFiles(page);
  const home = await openHome(page);
  await expect(home.locator(".toolbar")).toHaveCount(0);
  await expect(home.locator(".status")).toHaveCount(0);
  await expect(home.locator(".title")).toHaveText("home");
  await expect(home.locator(".window-text")).toHaveText("docs\na.txt\npic.svg");
  await item(home, "docs").dblclick();
  await expect(views(page)).toHaveCount(2);
  await expect(viewer(page, "/home/docs")).toHaveCount(1);
  await expect(viewer(page, "/home")).toHaveCount(1);
  // (Classic draws an open directory shut, unless filer.open-icons is turned on.)
  await expect(item(home, "docs")).toHaveAttribute("data-sprite", "directory");
  // No tab on the menu.
  await viewer(page, "/home/docs").locator(".close").click();
  await expect(item(home, "docs")).toBeVisible();
  await item(home, "docs").click({ button: "right" });
  await page.locator('.menu .entry[data-text="Dir. \'docs\'"]').hover();
  await expect(page.locator('.menu .entry[data-text="Dir. \'docs\'"] .entry[data-text="Copy"]')).toBeVisible();
  // Each submenu is on the right while there is room for it there, and on the left at the screen's edge.
  for (const [from, left] of [[500, false], [4, true]] as const) {
    await page.keyboard.press("Escape");
    await item(home, "docs").evaluate((el, from) => el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: innerWidth - from, clientY: 200 })), from);
    const entry = page.locator('.menu .entry[data-text="Dir. \'docs\'"]');
    await entry.hover();
    const [by, sub] = [(await entry.boundingBox())!, (await entry.locator(":scope > .menu-panel").boundingBox())!];
    expect([from, sub.x < by.x, sub.x >= 0 && sub.x + sub.width <= page.viewportSize()!.width]).toEqual([from, left, true]);
  }
  await expect(page.locator('.menu .entry[data-text="Open in new tab"]')).toHaveCount(0);
  await expect(page.locator('.menu .entry[data-text="Open in new window"]')).toHaveCount(0);
});
