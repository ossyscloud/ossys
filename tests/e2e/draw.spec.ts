import { expect, test, type Locator, type Page } from "@playwright/test";

// !Draw: the vector drawing program. Objects are drawn with the tools down the left of its
// window, moved with the Select tool, and saved as a Draw file (JSON) or exported as SVG.

async function boot(page: Page) {
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Terminal"]')).toBeVisible();
}

const viewer = (page: Page, path: string) => page.locator(`.window[data-kind="icons"]`).filter({ has: page.locator(".title", { hasText: new RegExp(`^${path}( —.*)?$`) }) });
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name.replace(".", "\\.")}$`) }) });
const canvasOf = (page: Page, title: RegExp) => page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(".title", { hasText: title }) });
const pixelOf = (canvas: Locator, x: number, y: number) =>
  canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });

/** Presses the menu button on something and chooses from the menu by a path of entry texts. */
async function menu(page: Page, on: Locator, path: string[], leads = false) {
  await on.click({ button: "right" });
  let panel = page.locator(".menu");
  for (const [i, step] of path.entries()) {
    const entry = panel.locator(`:scope > .entry[data-text="${step}"]`);
    if (i < path.length - 1) {
      await entry.hover();
      panel = entry.locator(":scope > .menu-panel");
      await expect(panel).toBeVisible();
    } else if (leads) await entry.hover();
    else await entry.click();
  }
  // (An entry that leads to a save box is gone onto, not chosen: the box is then what is used.)
  if (!leads) await expect(page.locator(".menu")).toHaveCount(0);
}

/** Holds select and drags from one point of a canvas to another. */
async function drag(page: Page, canvas: Locator, from: [number, number], to: [number, number]) {
  const at = (await canvas.boundingBox())!;
  await page.mouse.move(at.x + from[0], at.y + from[1]);
  await page.mouse.down();
  await page.mouse.move(at.x + to[0], at.y + to[1], { steps: 6 });
  await page.mouse.up();
}

const RED = "221,0,0", BLACK = "0,0,0", WHITE = "255,255,255";

test("!Draw draws objects, moves them, saves a Draw file it opens again, and exports SVG", async ({ page }) => {
  test.setTimeout(240_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "!Draw").dblclick();
  await expect(canvasOf(page, /^Untitled$/)).toHaveCount(1, { timeout: 60_000 });
  // (Its title changes as the drawing does, so the window is found without it.)
  const draw = page.locator('.window[data-kind="canvas"]');
  const icon = page.locator('#iconbar-right .icon[data-icon-name="Draw"]');
  await expect(icon).toBeVisible();
  const canvas = draw.locator("canvas");
  // The tools are down the left edge, 40 pixels each; the one in use (Select) is shown white.
  await expect.poll(() => pixelOf(canvas, 6, 6)).toBe(WHITE);
  expect(await pixelOf(canvas, 6, 86)).toBe("221,221,221");

  // A rectangle, filled red: the fill from the Style menu, the tool from the strip.
  await menu(page, canvas, ["Style", "Fill colour", "Red"]);
  await canvas.click({ position: { x: 22, y: 100 } });
  await expect.poll(() => pixelOf(canvas, 6, 86)).toBe(WHITE);
  await drag(page, canvas, [100, 60], [200, 140]);
  await expect.poll(() => pixelOf(canvas, 150, 100)).toBe(RED);
  expect(await pixelOf(canvas, 100, 100)).toBe(BLACK);
  await expect(canvasOf(page, /^\* Untitled$/)).toHaveCount(1);

  // A line, 4 wide: the tool and the width from the menu. The menu ticks what is in use.
  await menu(page, canvas, ["Enter", "Line"]);
  await menu(page, canvas, ["Style", "Line width", "4"]);
  await canvas.click({ button: "right" });
  await page.locator('.menu > .entry[data-text="Enter"]').hover();
  await expect(page.locator('.menu .entry[data-text="Line"]')).toHaveClass(/ticked/);
  await expect(page.locator('.menu .entry[data-text="Ellipse"]')).not.toHaveClass(/ticked/);
  await page.keyboard.press("Escape");
  await expect(page.locator(".menu")).toHaveCount(0);
  await drag(page, canvas, [260, 300], [460, 300]);
  await expect.poll(() => pixelOf(canvas, 360, 300)).toBe(BLACK);
  expect(await pixelOf(canvas, 360, 290)).toBe(WHITE);

  // The Select tool: a drag on the rectangle moves it, and the line stays.
  await canvas.click({ position: { x: 22, y: 20 } });
  await drag(page, canvas, [150, 100], [370, 180]);
  await expect.poll(() => pixelOf(canvas, 150, 100)).toBe(WHITE);
  expect(await pixelOf(canvas, 370, 180)).toBe(RED);
  expect(await pixelOf(canvas, 360, 300)).toBe(BLACK);
  // It is selected: there is a red box round it, 3 pixels out.
  expect(await pixelOf(canvas, 370, 137)).toBe(RED);

  // F3 opens the save box; a typed path saves the Draw file there.
  await page.keyboard.press("F3");
  const save = page.locator('.window[data-kind="save"], .menu-save:visible');
  await expect(save.locator("input")).toHaveValue("Drawing.draw");
  await save.locator("input").fill("/home/pic.draw");
  await save.locator("input").press("Enter");
  const saved = canvasOf(page, /^\/home\/pic\.draw$/);
  await expect(saved).toHaveCount(1);
  // A change (undone, then done again), each time saved back to it at once by Ctrl-S, with no box. (The keyboard
  // came back to the picture when the save box closed.)
  for (const change of ["F8", "F9"]) {
    await page.keyboard.press(change);
    await expect(canvasOf(page, /^\* \/home\/pic\.draw$/)).toHaveCount(1);
    await page.keyboard.press("Control+s");
    await expect(saved).toHaveCount(1);
    await expect(save).toHaveCount(0);
  }
  // Save as SVG: a copy, beside it.
  await menu(page, canvas, ["Save", "SVG"], true);
  await expect(save.locator("input")).toHaveValue("/home/pic.svg");
  await save.locator("input").press("Enter");
  await expect(save).toHaveCount(0);
  await expect(saved).toHaveCount(1);
  // Nothing is unsaved, so the window closes without a question. Draw stays on the icon bar.
  await saved.locator(".close").click();
  await expect(page.locator('.window[data-kind="canvas"]')).toHaveCount(0);
  await expect(icon).toBeVisible();

  // The Filer knows the file as a drawing, and a double-click hands it to the Draw that is running.
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  await expect(item(home, "pic.draw")).toHaveAttribute("data-sprite", "file_draw");
  await expect(item(home, "pic.svg")).toBeVisible();
  await item(home, "pic.draw").dblclick();
  await expect(saved).toHaveCount(1, { timeout: 60_000 });
  await expect(icon).toHaveCount(1);
  const again = draw.locator("canvas");
  await expect.poll(() => pixelOf(again, 370, 180)).toBe(RED);
  expect(await pixelOf(again, 360, 300)).toBe(BLACK);
  expect(await pixelOf(again, 150, 100)).toBe(WHITE);

  // Select the line with a click and delete it with the key. Closing then asks first.
  await again.click({ position: { x: 300, y: 300 } });
  await page.keyboard.press("Delete");
  await expect.poll(() => pixelOf(again, 360, 300)).toBe(WHITE);
  expect(await pixelOf(again, 370, 180)).toBe(RED);
  const changed = canvasOf(page, /^\* \/home\/pic\.draw$/);
  await expect(changed).toHaveCount(1);
  await changed.locator(".close").click();
  const box = page.locator('.window[data-kind="box"]');
  await expect(box.locator("p")).toHaveText("'pic.draw' has changes that are not saved.");
  await expect(box.locator(".title")).toHaveText("Message from Draw");
  await box.locator("button", { hasText: "Discard" }).click();
  await expect(page.locator('.window[data-kind="canvas"]')).toHaveCount(0);
  // Quit, from the icon's menu.
  await icon.click({ button: "right" });
  await page.locator('.menu .entry[data-text="Quit"]').click();
  await expect(icon).toHaveCount(0);

  // The SVG file is a standalone picture holding the rectangle where it was moved to.
  const before = await page.locator(".window").count();
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  const term = page.locator(".window").nth(before).locator(".window-text");
  await expect(term).toHaveText(/\$ $/, { timeout: 20_000 });
  await page.keyboard.type(`grep -c '<svg xmlns' pic.svg; grep -o '<rect x="276" y="140" width="100" height="80" fill="#dd0000"' pic.svg; grep -c '<line' pic.svg`);
  await page.keyboard.press("Enter");
  await expect(term).toContainText('1\n<rect x="276" y="140" width="100" height="80" fill="#dd0000"\n1\n', { timeout: 20_000 });
});

test("!Draw undoes and redoes, resizes by the handle, groups and ungroups, and sets text sizes", async ({ page }) => {
  test.setTimeout(300_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "!Draw").dblclick();
  await expect(canvasOf(page, /^Untitled$/)).toHaveCount(1, { timeout: 60_000 });
  const draw = page.locator('.window[data-kind="canvas"]');
  const canvas = draw.locator("canvas");
  const box = page.locator('.window[data-kind="box"]');
  const save = page.locator('.window[data-kind="save"], .menu-save:visible');
  const GREEN = "0,170,0", BLUE = "0,68,221";
  const selectTool = () => canvas.click({ position: { x: 22, y: 20 } });
  const saveAs = async (path: string) => {
    await save.locator("input").fill(path);
    await save.locator("input").press("Enter");
    await expect(save).toHaveCount(0);
    await selectTool(); // (the keys go to the drawing again)
  };

  // A red rectangle. F8 takes it away and F9 brings it back; so do Undo and Redo on the menu.
  await menu(page, canvas, ["Style", "Fill colour", "Red"]);
  await canvas.click({ position: { x: 22, y: 100 } });
  await drag(page, canvas, [100, 60], [200, 140]);
  await expect.poll(() => pixelOf(canvas, 150, 100)).toBe(RED);
  await page.keyboard.press("F8");
  await expect.poll(() => pixelOf(canvas, 150, 100)).toBe(WHITE);
  await page.keyboard.press("F9");
  await expect.poll(() => pixelOf(canvas, 150, 100)).toBe(RED);
  await canvas.click({ button: "right" });
  await page.locator('.menu > .entry[data-text="Misc"]').hover();
  await expect(page.locator('.menu .entry[data-text="Undo"]')).toContainText("F8");
  await expect(page.locator('.menu .entry[data-text="Redo"]')).toHaveClass(/disabled/);
  await page.keyboard.press("Escape");
  await menu(page, canvas, ["Misc", "Undo"]);
  await expect.poll(() => pixelOf(canvas, 150, 100)).toBe(WHITE);
  await menu(page, canvas, ["Misc", "Redo"]);
  await expect.poll(() => pixelOf(canvas, 150, 100)).toBe(RED);

  // Selected, it has a handle at the bottom right. Dragging that doubles its size; F8 and F9 again.
  await selectTool();
  await canvas.click({ position: { x: 150, y: 100 } });
  await expect.poll(() => pixelOf(canvas, 205, 145)).toBe(RED);
  await drag(page, canvas, [203, 143], [303, 223]);
  await expect.poll(() => pixelOf(canvas, 280, 200)).toBe(RED);
  expect(await pixelOf(canvas, 305, 225)).toBe(RED);
  await page.keyboard.press("F8");
  await expect.poll(() => pixelOf(canvas, 280, 200)).toBe(WHITE);
  expect(await pixelOf(canvas, 150, 100)).toBe(RED);
  await page.keyboard.press("F9");
  await expect.poll(() => pixelOf(canvas, 280, 200)).toBe(RED);

  // A line beside it. A box dragged round both selects both: each has its handle.
  await menu(page, canvas, ["Enter", "Line"]);
  await menu(page, canvas, ["Style", "Line width", "4"]);
  await drag(page, canvas, [340, 300], [500, 300]);
  await expect.poll(() => pixelOf(canvas, 420, 300)).toBe(BLACK);
  await selectTool();
  await drag(page, canvas, [60, 40], [540, 340]);
  await expect.poll(() => pixelOf(canvas, 505, 305)).toBe(RED);
  expect(await pixelOf(canvas, 305, 225)).toBe(RED);
  // Grouped, they are one object with one handle, and a drag on the rectangle moves the line too.
  await menu(page, canvas, ["Select", "Group"]);
  await expect.poll(() => pixelOf(canvas, 305, 225)).toBe(WHITE);
  expect(await pixelOf(canvas, 505, 305)).toBe(RED);
  await drag(page, canvas, [150, 100], [170, 140]);
  await expect.poll(() => pixelOf(canvas, 440, 340)).toBe(BLACK);
  expect(await pixelOf(canvas, 345, 300)).toBe(WHITE);
  await page.keyboard.press("F8");
  await expect.poll(() => pixelOf(canvas, 345, 300)).toBe(BLACK);
  await page.keyboard.press("F9");
  await expect.poll(() => pixelOf(canvas, 440, 340)).toBe(BLACK);
  expect(await pixelOf(canvas, 345, 300)).toBe(WHITE);
  // A style goes to everything in the group, and the handle resizes it all: here, to half.
  await menu(page, canvas, ["Style", "Line colour", "Green"]);
  await menu(page, canvas, ["Style", "Fill colour", "Blue"]);
  await expect.poll(() => pixelOf(canvas, 200, 200)).toBe(BLUE);
  expect(await pixelOf(canvas, 440, 340)).toBe(GREEN);
  await drag(page, canvas, [523, 343], [323, 223]);
  await expect.poll(() => pixelOf(canvas, 280, 220)).toBe(GREEN);
  expect(await pixelOf(canvas, 440, 340)).toBe(WHITE);
  expect(await pixelOf(canvas, 170, 140)).toBe(BLUE);
  expect(await pixelOf(canvas, 280, 200)).toBe(WHITE);
  // The group is kept in the Draw file and in the SVG.
  await page.keyboard.press("F3");
  await saveAs("/home/a.draw");
  await menu(page, canvas, ["Save", "SVG"], true);
  await expect(save.locator("input")).toHaveValue("/home/a.svg");
  await saveAs("/home/a.svg");

  // Ungrouped, the rectangle moves alone.
  await canvas.click({ position: { x: 170, y: 140 } });
  await menu(page, canvas, ["Select", "Ungroup"]);
  await canvas.click({ position: { x: 540, y: 380 } });
  await drag(page, canvas, [170, 140], [150, 100]);
  await expect.poll(() => pixelOf(canvas, 110, 70)).toBe(BLUE);
  expect(await pixelOf(canvas, 215, 175)).toBe(WHITE);
  expect(await pixelOf(canvas, 280, 220)).toBe(GREEN);

  // Text, 36 high: the size is chosen from the Style menu, which ticks it.
  await menu(page, canvas, ["Enter", "Text"]);
  await menu(page, canvas, ["Style", "Text size", "36"]);
  await canvas.click({ button: "right" });
  await page.locator('.menu > .entry[data-text="Style"]').hover();
  await page.locator('.menu .entry[data-text="Text size"]').hover();
  await expect(page.locator('.menu .entry[data-text="Text size"] .entry[data-text="36"]')).toHaveClass(/ticked/);
  await expect(page.locator('.menu .entry[data-text="Text size"] .entry[data-text="18"]')).not.toHaveClass(/ticked/);
  await page.keyboard.press("Escape");
  await expect(page.locator(".menu")).toHaveCount(0);
  await canvas.click({ position: { x: 360, y: 100 } });
  await box.locator("input").fill("Hi");
  await box.locator("button", { hasText: "OK" }).click();
  await expect(box).toHaveCount(0);
  // Selected, it is given another size and other words, and its handle doubles its size.
  await selectTool();
  await canvas.click({ position: { x: 370, y: 90 } });
  await menu(page, canvas, ["Style", "Text size", "12"]);
  await menu(page, canvas, ["Select", "Edit text"]);
  await expect(box.locator("input")).toHaveValue("Hi");
  await box.locator("input").fill("Hello");
  await box.locator("button", { hasText: "OK" }).click();
  await expect(box).toHaveCount(0);
  // (Its handle is where the words end: they are at x 360 and y 100, 12 high.)
  const end = 360 + Math.round(await page.evaluate(() => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = "12px sans-serif";
    return ctx.measureText("Hello").width;
  })) + 3;
  await drag(page, canvas, [end, 107], [end, 123]);
  await page.keyboard.press("F3");
  await saveAs("/home/b.draw");
  // Three undos: the resize, the words and the size.
  for (let i = 0; i < 3; i++) await page.keyboard.press("F8");
  await page.keyboard.press("F3");
  await saveAs("/home/c.draw");

  // The grouped drawing opens again as it was saved, still a group.
  await canvasOf(page, /^\/home\/c\.draw$/).locator(".close").click();
  await expect(draw).toHaveCount(0);
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  await item(viewer(page, "/home"), "a.draw").dblclick();
  await expect(canvasOf(page, /^\/home\/a\.draw$/)).toHaveCount(1, { timeout: 60_000 });
  const again = draw.locator("canvas");
  await expect.poll(() => pixelOf(again, 280, 220)).toBe(GREEN);
  expect(await pixelOf(again, 170, 140)).toBe(BLUE);
  await drag(page, again, [170, 140], [190, 160]);
  await expect.poll(() => pixelOf(again, 300, 240)).toBe(GREEN);
  expect(await pixelOf(again, 250, 220)).toBe(WHITE);

  // What the files hold.
  const before = await page.locator(".window").count();
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  const term = page.locator(".window").nth(before).locator(".window-text");
  await expect(term).toHaveText(/\$ $/, { timeout: 20_000 });
  await page.keyboard.type(`grep -c '"kind": "group"' a.draw; grep -c '<g>' a.svg; grep -o '"text": "Hello", "size": 24' b.draw; grep -o '"text": "Hi", "size": 36' c.draw`);
  await page.keyboard.press("Enter");
  await expect(term).toContainText('1\n1\n"text": "Hello", "size": 24\n"text": "Hi", "size": 36\n', { timeout: 20_000 });
});

test("!Draw has Ctrl-click selection, Draw's Ctrl keys, Shift to constrain, measured text and a double-click to edit it", async ({ page }) => {
  test.setTimeout(240_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "!Draw").dblclick();
  await expect(canvasOf(page, /^Untitled$/)).toHaveCount(1, { timeout: 60_000 });
  const canvas = page.locator('.window[data-kind="canvas"] canvas');
  const box = page.locator('.window[data-kind="box"]');
  const at = (x: number, y: number) => ({ position: { x, y } });

  // Two red rectangles. Shift held while the second is drawn makes it square: 80 each way.
  await menu(page, canvas, ["Style", "Fill colour", "Red"]);
  await canvas.click(at(22, 100));
  await drag(page, canvas, [100, 60], [160, 120]);
  await page.keyboard.down("Shift");
  await drag(page, canvas, [240, 60], [320, 100]);
  await page.keyboard.up("Shift");
  await expect.poll(() => pixelOf(canvas, 300, 130)).toBe(RED);
  expect(await pixelOf(canvas, 300, 150)).toBe(WHITE);

  // A click selects one (its handle shows); a Ctrl-click adds the other, and another takes it out.
  await canvas.click(at(22, 20));
  await canvas.click(at(130, 90));
  await expect.poll(() => pixelOf(canvas, 165, 125)).toBe(RED);
  await canvas.click({ ...at(280, 100), modifiers: ["Control"] });
  await expect.poll(() => pixelOf(canvas, 325, 145)).toBe(RED);
  expect(await pixelOf(canvas, 165, 125)).toBe(RED);
  await canvas.click({ ...at(130, 90), modifiers: ["Control"] });
  await expect.poll(() => pixelOf(canvas, 165, 125)).toBe(WHITE);
  expect(await pixelOf(canvas, 325, 145)).toBe(RED);
  await canvas.click({ ...at(130, 90), modifiers: ["Control"] });
  await expect.poll(() => pixelOf(canvas, 165, 125)).toBe(RED);

  // Draw's keys, which the menu shows: Ctrl-G groups (one handle), Ctrl-U ungroups, Ctrl-Z
  // clears the selection, Ctrl-A selects everything and Ctrl-X deletes it.
  await canvas.click({ button: "right" });
  await page.locator('.menu > .entry[data-text="Select"]').hover();
  await expect(page.locator('.menu .entry[data-text="Group"]')).toContainText("^G");
  await expect(page.locator('.menu .entry[data-text="Select all"]')).toContainText("^A");
  await page.keyboard.press("Escape");
  await expect(page.locator(".menu")).toHaveCount(0);
  await page.keyboard.press("Control+g");
  await expect.poll(() => pixelOf(canvas, 165, 125)).toBe(WHITE);
  expect(await pixelOf(canvas, 325, 145)).toBe(RED);
  await page.keyboard.press("Control+u");
  await expect.poll(() => pixelOf(canvas, 165, 125)).toBe(RED);
  await page.keyboard.press("Control+z");
  await expect.poll(() => pixelOf(canvas, 325, 145)).toBe(WHITE);
  expect(await pixelOf(canvas, 165, 125)).toBe(WHITE);
  await page.keyboard.press("Control+a");
  await expect.poll(() => pixelOf(canvas, 325, 145)).toBe(RED);
  expect(await pixelOf(canvas, 165, 125)).toBe(RED);
  await page.keyboard.press("Control+x");
  await expect.poll(() => pixelOf(canvas, 130, 90)).toBe(WHITE);
  // Undone all the way back, the drawing is as it began, and its title says nothing is unsaved.
  await expect(canvasOf(page, /^\* Untitled$/)).toHaveCount(1);
  for (let i = 0; i < 5; i++) await page.keyboard.press("F8");
  await expect(canvasOf(page, /^Untitled$/)).toHaveCount(1);
  await page.keyboard.press("F9");
  await page.keyboard.press("F9");
  await expect(canvasOf(page, /^\* Untitled$/)).toHaveCount(1);
  await expect.poll(() => pixelOf(canvas, 300, 130)).toBe(RED);

  // Text: selected, its box is as wide as the words really are (the handle sits at its right
  // edge), which for these is far narrower than a guess from their number would be.
  const widthOf = (words: string) => page.evaluate((w) => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = "18px sans-serif";
    return ctx.measureText(w).width;
  }, words);
  /** The rightmost red pixel in a row of the canvas: where the handle ends. */
  const redEnd = (y: number) => canvas.evaluate((c, row) => {
    const el = c as HTMLCanvasElement, data = el.getContext("2d")!.getImageData(0, row, el.width, 1).data;
    for (let x = el.width - 1; x >= 0; x--) if (data[x * 4] === 221 && data[x * 4 + 1] === 0 && data[x * 4 + 2] === 0) return x;
    return -1;
  }, y);
  await menu(page, canvas, ["Enter", "Text"]);
  await canvas.click(at(100, 250));
  await box.locator("input").fill("iiiiiiiiiiii");
  await box.locator("button", { hasText: "OK" }).click();
  await expect(box).toHaveCount(0);
  await canvas.click(at(22, 20));
  await canvas.click(at(104, 244));
  // (The text is at x 100 and its handle 7 wide; row 260 crosses the handle alone.)
  const narrow = 100 + await widthOf("iiiiiiiiiiii") + 6;
  expect(narrow).toBeLessThan(180);
  await expect.poll(async () => Math.abs(await redEnd(260) - narrow)).toBeLessThanOrEqual(2);
  // A double-click on it opens its words to edit; the box follows the new ones.
  await canvas.dblclick(at(104, 244));
  await expect(box.locator("input")).toHaveValue("iiiiiiiiiiii");
  await box.locator("input").fill("WWWWWWWWWWWW");
  await box.locator("button", { hasText: "OK" }).click();
  await expect(box).toHaveCount(0);
  const wide = 100 + await widthOf("WWWWWWWWWWWW") + 6;
  expect(wide).toBeGreaterThan(260);
  await expect.poll(async () => Math.abs(await redEnd(260) - wide)).toBeLessThanOrEqual(2);
});

test("!Draw's page is larger than its window (a canvas's work area, desktop 0.25.0): the bar and the wheel scroll it, the tools stay put, the pointer is in page pixels", async ({ page }) => {
  test.setTimeout(180_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "!Draw").dblclick();
  const draw = page.locator('.window[data-kind="canvas"]');
  const canvas = draw.locator("canvas"), content = draw.locator(".content");
  // The work area is the strip and an A4 page; the window shows a part of it, and its slider says so.
  await expect.poll(() => canvas.evaluate((c: HTMLCanvasElement) => `${c.width} ${c.height}`), { timeout: 60_000 }).toBe("838 1123");
  await expect(draw).toHaveClass(/extent/);
  const seen = await content.evaluate((c) => c.clientHeight);
  expect(await draw.locator(".vbar .slider").evaluate((s: HTMLElement) => s.offsetHeight)).toBeLessThan(await draw.locator(".vbar .trough").evaluate((t) => t.clientHeight) - 20);
  const top = () => content.evaluate((c) => c.scrollTop);

  // A press in the trough below the slider moves down by a windowful; the tools are drawn again where they are seen.
  const trough = (await draw.locator(".vbar .trough").boundingBox())!;
  await page.mouse.click(trough.x + trough.width / 2, trough.y + trough.height - 6);
  await expect.poll(top).toBe(seen);
  await expect.poll(() => pixelOf(canvas, 6, seen + 86)).toBe("221,221,221");
  // The pointer is in the page's pixels: Rectangle from the strip as it is now, and a rectangle drawn where the window shows.
  const at = (await canvas.boundingBox())!;
  await page.mouse.click(at.x + 22, at.y + seen + 100);
  await drag(page, canvas, [100, seen + 60], [200, seen + 140]);
  await expect.poll(() => pixelOf(canvas, 100, seen + 100)).toBe(BLACK);
  expect(await pixelOf(canvas, 150, seen + 100)).toBe(WHITE);

  // The wheel scrolls it back up, and the tools follow.
  const box = (await content.boundingBox())!;
  await page.mouse.move(box.x + 300, box.y + 200);
  await page.mouse.wheel(0, -200);
  await expect.poll(top).toBeLessThan(seen);
  const now = Math.round(await top());
  // (Rectangle, the third tool, is the one in use now, and white: the second is looked at.)
  await expect.poll(() => pixelOf(canvas, 6, now + 46)).toBe("221,221,221");
});
