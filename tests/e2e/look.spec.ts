import { expect, test, type Locator, type Page } from "@playwright/test";
import { pickFrom } from "./shell";

// The desktop's look and feel: scroll bars the desktop draws itself, windows that keep
// their size, menus above the icon bar, the desktop's own buttons inside drawing windows, a
// magnified desktop, the Free space display, and a save box's icon dropped on another program.

async function boot(page: Page) {
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Terminal"]')).toBeVisible();
}
const bar = (page: Page, name: string) => page.locator(`#iconbar .icon[data-icon-name="${name}"]`);
const titled = (page: Page, kind: string, title: RegExp) => page.locator(`.window[data-kind="${kind}"]`).filter({ has: page.locator(".title", { hasText: title }) });
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name}$`) }) });
async function runApp(page: Page, name: string) {
  if ((await page.locator('.window[data-kind="icons"][data-help="/apps"]').count()) === 0) await bar(page, "Apps").click();
  await item(page.locator('.window[data-kind="icons"][data-help="/apps"]'), name).dblclick();
}
const pixelOf = (canvas: Locator, x: number, y: number) =>
  canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });

test("windows have scroll bars whose sliders show how much is in view, and the arrows scroll", async ({ page }) => {
  await boot(page);
  await bar(page, "Apps").click();
  const apps = page.locator('.window[data-kind="icons"][data-help="/apps"]');
  // (A click as soon as the desktop shows is answered once the Filer has started, which sets up every application first.)
  await expect(item(apps, "!Edit")).toBeVisible({ timeout: 20_000 });
  // (Toggle size: as large as it takes to show every application, which no longer fit its first size.)
  await apps.locator(".titlebar .toggle").click();
  // Everything is in view: each slider fills its trough.
  const filled = (win: Locator, which: string) => win.locator(`.${which}`).evaluate((b) => {
    const trough = b.querySelector<HTMLElement>(".trough")!, slider = b.querySelector<HTMLElement>(".slider")!;
    return b.classList.contains("vbar") ? slider.offsetHeight / trough.clientHeight : slider.offsetWidth / trough.clientWidth;
  });
  await expect.poll(() => filled(apps, "vbar")).toBe(1);
  await expect.poll(() => filled(apps, "hbar")).toBe(1);
  // The adjust size icon sits where the bars meet, clear of the contents.
  const corner = (await apps.locator(".resize").boundingBox())!, content = (await apps.locator(".content").boundingBox())!;
  expect(corner.x).toBeGreaterThanOrEqual(content.x + content.width - 1);
  expect(corner.y).toBeGreaterThanOrEqual(content.y + content.height - 1);

  // The task list is longer than its window: a shorter slider, and the arrow and the slider scroll it.
  await bar(page, "OSSys").click();
  const tasks = titled(page, "table", /^Tasks$/);
  // (The task manager is a service the click starts.)
  await expect(tasks.locator(".row").first()).toBeVisible({ timeout: 20_000 });
  await tasks.locator(".resize").hover();
  const grip = (await tasks.locator(".resize").boundingBox())!;
  await page.mouse.move(grip.x + 8, grip.y + 8);
  await page.mouse.down();
  await page.mouse.move(grip.x + 8, grip.y - 180, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => filled(tasks, "vbar")).toBeLessThan(0.9);
  const scrolled = () => tasks.locator(".content").evaluate((c) => c.scrollTop);
  expect(await scrolled()).toBe(0);
  await tasks.locator(".vbar .arrow.down").click();
  await expect.poll(scrolled).toBeGreaterThan(0);
  const slider = (await tasks.locator(".vbar .slider").boundingBox())!;
  await page.mouse.move(slider.x + 8, slider.y + 6);
  await page.mouse.down();
  await page.mouse.move(slider.x + 8, slider.y + 300, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => tasks.locator(".content").evaluate((c) => Math.ceil(c.scrollTop + c.clientHeight) >= c.scrollHeight)).toBe(true);
  // The bars in the list are still drawn (they are not the scroll bars).
  await expect(tasks.locator(".row .bar i").first()).toBeVisible();
});

test("a menu from the icon bar sits above it; a Task Manager message shows its sprite", async ({ page }) => {
  await boot(page);
  await bar(page, "OSSys").click({ button: "right" });
  const menu = (await page.locator(".menu").boundingBox())!, strip = (await page.locator("#iconbar").boundingBox())!;
  expect(menu.y + menu.height).toBeLessThanOrEqual(strip.y);
  // An info box stays on the screen, however long it is and however near the edge its entry.
  for (const name of ["Info", "System info"]) {
    await page.locator(`.menu .entry[data-text="${name}"]`).hover();
    const info = page.locator(`.menu .entry[data-text="${name}"] > .menu-info`);
    await expect(info).toBeVisible();
    await expect.poll(async () => { const b = (await info.boundingBox())!; return b.x >= 0 && b.y >= 0 && b.x + b.width <= 1280 && b.y + b.height <= 720; }).toBe(true);
  }
  // A submenu shows while the pointer is on its entry, and goes when the pointer moves to another
  // entry: even one with a field, which takes the caret when it opens.
  const sub = page.locator('.menu .entry[data-text="New task"] > .menu-panel');
  await page.locator('.menu .entry[data-text="New task"]').hover();
  await expect(sub).toBeVisible();
  await expect(sub.locator("input")).toBeFocused();
  await page.locator('.menu .entry[data-text="Restart"]').hover();
  await expect(sub).toBeHidden();
  await page.locator('.menu .entry[data-text="Shutdown"]').click();
  const box = page.locator('.window[data-kind="box"]');
  await expect(box.locator(".title")).toHaveText("Message from Task Manager");
  await expect.poll(() => box.locator("img.sprite").evaluate((i) => (i as HTMLImageElement).src.startsWith("blob:"))).toBe(true);
  await box.locator("button", { hasText: "Cancel" }).click();
});

test("drawing windows use the desktop's own buttons, and a panel of them keeps its size", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  // (The games are in the directory Games inside Apps.)
  if ((await page.locator('.window[data-kind="icons"][data-help="/apps"]').count()) === 0) await bar(page, "Apps").click();
  await item(page.locator('.window[data-kind="icons"][data-help="/apps"]'), "Games").dblclick();
  await item(page.locator('.window[data-kind="icons"][data-help="/apps/Games"]'), "!Puzzle").dblclick();
  const puzzle = titled(page, "canvas", /^Puzzle/);
  await expect(puzzle).toHaveCount(1, { timeout: 60_000 });
  const canvas = puzzle.locator("canvas");
  // A tile is a slabbed button: light along its top edge, dark along its bottom, grey between.
  const tile = async () => { for (let i = 0; i < 16; i++) if ((await pixelOf(canvas, (i % 4) * 60 + 8, Math.floor(i / 4) * 60 + 8)) !== "136,136,136") return { x: (i % 4) * 60, y: Math.floor(i / 4) * 60 }; throw new Error("no tiles"); };
  await expect.poll(async () => { const t = await tile(); return pixelOf(canvas, t.x + 8, t.y + 8); }).toBe("216,216,216");
  const t = await tile();
  expect(await pixelOf(canvas, t.x + 20, t.y + 3)).toBe("255,255,255");
  expect(await pixelOf(canvas, t.x + 20, t.y + 56)).toBe("119,119,119");
  // Fixed: no scroll bars, no adjust size or toggle size icons; the window is as wide as the board.
  await expect(puzzle.locator(".vbar, .hbar, .resize, .toggle")).toHaveCount(4);
  for (const part of [".vbar", ".hbar", ".resize", ".toggle"]) await expect(puzzle.locator(part)).toBeHidden();
  expect((await puzzle.boundingBox())!.width).toBeLessThanOrEqual(244);
});

test("Files has a Free space display; Configure's Zoom (Look and feel) magnifies the desktop, and dragging still follows the pointer", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  await bar(page, "Files").click({ button: "right" });
  await page.locator('.menu .entry[data-text="Free..."]').click();
  const free = titled(page, "table", /^Free space$/);
  // (Asked of the Filer as soon as the desktop is up, while it is still at its own start: on a quiet machine the
  // window is there in a tenth of a second, beside 24 busy threads and three other Firefoxes after 5.4 to 6.5 s.)
  await expect(free.locator(".window-text")).toHaveText(/RAM discs \(emptied by a reload\)\nramfs used {2}\d+K\ntmpfs used {2}\d+K/, { timeout: 30_000 });
  await free.locator(".close").click();

  await runApp(page, "!Configure");
  const config = titled(page, "icons", /^Configuration$/);
  await item(config, "Look and feel").dblclick({ timeout: 60_000 });
  const pane = page.locator('.window[data-kind="form"]');
  // What changes the look is seen as it is chosen: Cancel puts it back, Set keeps it.
  const zoom = () => page.locator("#desktop").evaluate((d) => d.style.zoom || "1");
  await pickFrom(pane.locator('select[data-name="display.scale"]'), "125%");
  await expect.poll(zoom).toBe("1.25");
  await pane.locator('button[data-name="cancel"]').click();
  await expect.poll(zoom).toBe("1");
  await expect(pane).toHaveCount(0);
  await item(config, "Look and feel").dblclick();
  await pickFrom(pane.locator('select[data-name="display.scale"]'), "150%");
  // (Seen as it is chosen, so before Set is pressed: the pane is moved to stay on the magnified screen, and a press
  // begun before that would miss the button. Set has been acted on when the pane has gone, some tens of milliseconds
  // after the press; until then the pane lies over the Configuration window's title bar, and a drag begun there would
  // be a press on the pane. The test once waited for the zoom after Set, which was there already, so for nothing.)
  await expect.poll(zoom).toBe("1.5");
  await pane.locator('button[data-name="set"]').click();
  await expect(pane).toHaveCount(0);
  expect(await zoom()).toBe("1.5");
  // A window dragged by its title bar moves as far as the pointer does.
  const before = (await config.boundingBox())!;
  const title = (await config.locator(".titlebar .title").boundingBox())!;
  await page.mouse.move(title.x + 20, title.y + 10);
  await page.mouse.down();
  await page.mouse.move(title.x + 140, title.y + 70, { steps: 4 });
  await page.mouse.up();
  const after = (await config.boundingBox())!;
  expect(Math.abs(after.x - before.x - 120)).toBeLessThan(3);
  expect(Math.abs(after.y - before.y - 60)).toBeLessThan(3);
  // Back to life size (the option is kept between sessions, so put it back).
  await item(config, "Look and feel").dblclick();
  await pane.locator('button[data-name="default"]').click();
  // (Default sets the pane out again and then shows its values at once: Set is pressed when that is done.)
  await expect.poll(zoom).toBe("1");
  await pane.locator('button[data-name="set"]').click();
  await expect(pane).toHaveCount(0);
  expect(await zoom()).toBe("1");
});

test("the backdrop is a texture, a picture or a plain colour, chosen in Configure's Pinboard pane", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  const desktop = page.locator("#desktop");
  const shown = () => desktop.evaluate((d) => ({ mode: d.dataset.backdrop, image: getComputedStyle(d).backgroundImage.slice(0, 9), size: getComputedStyle(d).backgroundSize }));
  // Stone, repeated, until something else is chosen.
  await expect.poll(shown).toEqual({ mode: "tiled", image: 'url("blob', size: "auto" });
  await runApp(page, "!Configure");
  const config = titled(page, "icons", /^Configuration$/);
  await item(config, "Pinboard").dblclick({ timeout: 60_000 });
  const pane = page.locator('.window[data-kind="form"]');
  const choice = pane.locator('select[data-name="pinboard.backdrop"]');
  await expect(choice).toHaveValue("Stone");
  await expect(choice.locator("option")).toHaveText(["None", "Brushed metal", "Canvas", "Clouds", "Dusk", "Granite", "Lagoon", "Marble", "Moss", "Paper", "Sand", "Slate", "Stone", "Water", "Picture file"]);
  // A choice is seen at once, before Set; Cancel puts back what was there.
  const picture = () => desktop.evaluate((d) => getComputedStyle(d).backgroundImage);
  const stone = await picture();
  await pickFrom(choice, "Water");
  await expect.poll(picture).not.toBe(stone);
  await pickFrom(choice, "None");
  await expect.poll(async () => (await shown()).mode).toBe("none");
  await pane.locator('button[data-name="cancel"]').click();
  await expect.poll(async () => (await shown()).mode).toBe("tiled");
  // (A single click on a section only selects it: it takes a double-click to open one.)
  await item(config, "Pinboard").click();
  await expect(pane).toHaveCount(0);
  await item(config, "Pinboard").dblclick();
  await expect(choice).toHaveValue("Stone");
  // A picture of the user's own, stretched over the screen (here, one of the system's sprites).
  await pickFrom(choice, "Picture file");
  await pane.locator('input[data-name="pinboard.picture"]').fill("/sys/sprites/harddisc.svg");
  await pane.locator('button[data-name="set"]').click();
  await expect.poll(shown).toEqual({ mode: "scaled", image: 'url("blob', size: "cover" });
  // The pointer is RISC OS's blue arrow unless the Windows pane asks for the system's own.
  const pointer = () => desktop.evaluate((d) => getComputedStyle(d).cursor);
  expect(await pointer()).toMatch(/^url\(/);
  await item(config, "Windows").dblclick();
  await pane.getByLabel("The system's own").check();
  await pane.locator('button[data-name="set"]').click();
  await expect.poll(pointer).toBe("default");
  await item(config, "Windows").dblclick();
  await pane.locator('button[data-name="default"]').click();
  await pane.locator('button[data-name="set"]').click();
  await expect.poll(pointer).toMatch(/^url\(/);
  // None: only the colour.
  await item(config, "Pinboard").dblclick();
  await pickFrom(choice, "None");
  await pane.locator('button[data-name="set"]').click();
  await expect.poll(async () => (await shown()).mode).toBe("none");
  // And back to how OSSys starts (options are kept between sessions).
  await item(config, "Pinboard").dblclick();
  await pane.locator('button[data-name="default"]').click();
  await pane.locator('button[data-name="set"]').click();
  await expect.poll(async () => (await shown()).mode).toBe("tiled");
});

test("what is in /bin shows as binaries, not text, and a double-click runs one", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  await bar(page, "Files").click({ button: "right" });
  await page.locator('.menu .entry[data-text="Open root"]').click();
  await item(page.locator('.window[data-kind="icons"][data-help="/"]'), "bin").dblclick();
  const bin = page.locator('.window[data-kind="icons"][data-help="/bin"]');
  // A file with no extension that may be executed is a binary (told by its permissions).
  await expect(item(bin, "ls")).toHaveAttribute("data-sprite", "file_binary");
  await expect(item(bin, "bash")).toHaveAttribute("data-sprite", "file_binary");
  // Its Info says so.
  await item(bin, "uname").click({ button: "right" });
  await page.locator(".menu .entry[data-text=\"File 'uname'\"]").hover();
  await page.locator('.menu .entry[data-text="Info"]').hover();
  await expect(page.locator(".menu-info p")).toContainText(["About this object", "Name: uname", "Type: Binary"]);
  await page.keyboard.press("Escape");
  // Run: its output comes up in a console of its own, instead of the file being opened as text.
  await item(bin, "uname").dblclick();
  const console = titled(page, "terminal", /^uname/);
  await expect(console.locator(".window-text")).toHaveText(/\S/, { timeout: 30_000 });
  await expect(page.locator('.window[data-kind="text"]')).toHaveCount(0);
});

test("every program hears its own events, whatever its process number", async ({ page }) => {
  // (Process numbers and module numbers overlap: a program must not share a module's events.)
  test.setTimeout(300_000);
  await boot(page);
  await bar(page, "Terminal").click();
  const terminal = titled(page, "terminal", /^Terminal$/);
  const text = terminal.locator(".window-text");
  await expect(text).toHaveText(/\$ $/, { timeout: 20_000 });
  // One calculator after another from the same shell, so that their process numbers run on
  // through those the modules have (a dozen or so).
  for (let round = 0; round < 12; round++) {
    await terminal.locator(".titlebar .title").click();
    await page.keyboard.type("python '/apps/!SciCalc/!RunImage.py' & echo started=$!");
    await page.keyboard.press("Enter");
    // (Counted, not matched by one pattern, which takes for ever over numbers of five digits.)
    await expect.poll(async () => (await text.textContent())?.match(/started=\d/g)?.length ?? 0, { timeout: 30_000 }).toBe(round + 1);
    const calc = titled(page, "canvas", /^SciCalc/);
    await expect(calc).toHaveCount(1, { timeout: 60_000 });
    await calc.locator("canvas").click({ position: { x: 30, y: 30 } });
    await page.keyboard.type(`${round}+1=`);
    await expect(calc.locator(".title"), `calculator ${round + 1}`).toHaveText(`SciCalc ${round + 1}`);
    await calc.locator(".close").click();
    await expect(calc).toHaveCount(0);
  }
  expect(Number(/started=(\d+)[^=]*$/.exec((await text.textContent()) ?? "")?.[1])).toBeGreaterThanOrEqual(13);
});

test("what is copied in one program can be pasted in another: the clipboard is shared", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  await runApp(page, "!Edit");
  const edit = page.locator('.window[data-kind="text"]');
  await expect(edit.locator(".title")).toHaveText("Untitled", { timeout: 60_000 });
  const area = edit.locator("textarea");
  await area.fill("shared words\n");
  // Copied with Edit's menu...
  await area.evaluate((a) => (a as HTMLTextAreaElement).setSelectionRange(0, 6));
  await area.dispatchEvent("select");
  await area.click({ button: "right", position: { x: 300, y: 200 } });
  await page.locator('.menu .entry[data-text="Select"]').hover();
  await page.locator('.menu .entry[data-text="Copy"]').click();
  // ...it is on the desktop's clipboard, where a Python program in a Terminal finds it.
  await bar(page, "Terminal").click();
  const terminal = titled(page, "terminal", /^Terminal$/);
  await expect(terminal.locator(".window-text")).toHaveText(/\$ $/, { timeout: 20_000 });
  await page.keyboard.type(`python -c "from ossys import wimp; print('clip=' + wimp.get_clipboard()); wimp.set_clipboard('from python')"`);
  await page.keyboard.press("Enter");
  await expect(terminal.locator(".window-text")).toHaveText(/\nclip=shared\n/, { timeout: 60_000 });
  // And what that program put there, Edit's Paste takes.
  await terminal.locator(".titlebar .back").click();
  await area.evaluate((a) => (a as HTMLTextAreaElement).setSelectionRange(0, 0));
  await area.dispatchEvent("select");
  await area.click({ button: "right", position: { x: 300, y: 200 } });
  await page.locator('.menu .entry[data-text="Select"]').hover();
  await page.locator('.menu .entry[data-text="Paste"]').click();
  await expect(area).toHaveValue("from pythonshared words\n");
});

test("a save box's icon dropped on another program's window hands the file over through /tmp", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  await bar(page, "Terminal").click();
  const terminal = titled(page, "terminal", /^Terminal$/);
  await expect(terminal.locator(".window-text")).toHaveText(/\$ $/, { timeout: 20_000 });
  await runApp(page, "!Edit");
  const edit = page.locator('.window[data-kind="text"]');
  await expect(edit.locator(".title")).toHaveText("Untitled", { timeout: 60_000 });
  await page.locator('.window[data-kind="icons"][data-help="/apps"]').locator(".close").click();
  // Out of the Terminal's way.
  const grab = (await edit.locator(".titlebar .title").boundingBox())!;
  await page.mouse.move(grab.x + 30, grab.y + 10);
  await page.mouse.down();
  await page.mouse.move(grab.x + 30 + 300, grab.y + 10 + 240, { steps: 4 });
  await page.mouse.up();
  await edit.locator("textarea").fill("handed over\n");
  await edit.locator("textarea").click({ button: "right" });
  await page.locator('.menu .entry[data-text="Save as"]').hover();
  const box = page.locator('.window[data-kind="save"], .menu-save:visible');
  await box.locator("input").fill("handed.txt");
  const from = (await box.locator(".item").boundingBox())!;
  const to = (await terminal.locator(".titlebar .title").boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 20, from.y + from.height / 2 + 20, { steps: 3 });
  await page.mouse.move(to.x + 40, to.y + 10, { steps: 5 });
  await page.mouse.up();
  // Edit saved it where it was told to, and put the box away.
  await expect(box).toHaveCount(0);
  await terminal.locator(".titlebar .title").click();
  await page.keyboard.type("cat /tmp/handed.txt");
  await page.keyboard.press("Enter");
  await expect(terminal.locator(".window-text")).toHaveText(/cat \/tmp\/handed\.txt\nhanded over\n/);
});
