import { expect, test, type Locator, type Page } from "@playwright/test";
import { openTerminal, typeCommand } from "./shell";

// SDL's helper libraries on the desktop (toolchains/ports/sdl2-libs): /bin/posix/sdl2-show draws,
// through SDL's ossys video driver (a pixel surface), a PNG loaded by SDL2_image,
// text drawn by SDL2_ttf over FreeType and a circle by SDL2_gfx. The libraries themselves are
// tested in Node (toolchains/ports/sdl2-libs/test/run.ts); this is the sanity run in each browser.

const textOf = (win: Locator) => win.locator(".window-text");

async function boot(page: Page) {
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
}


const sh = (page: Page, win: Locator, line: string) => typeCommand(page, textOf(win), line, 20_000);
const viewer = (page: Page, path: string) => page.locator(`.window[data-kind="icons"][data-help="${path}"]`);
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name}$`) }) });

test("SDL's helper libraries draw a picture, text and a circle in a window", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  await sh(page, term, "/bin/posix/sdl2-show > /tmp/show.log 2>&1 &");
  const win = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator('.title:text-is("SDL helpers")') });
  await expect(win).toBeVisible({ timeout: 30_000 });
  const canvas = win.locator("canvas");
  const rgb = (x: number, y: number) => canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });
  // The PNG's four quarters (SDL2_image), on navy; the circle (SDL2_gfx).
  await expect.poll(() => rgb(14, 14)).toBe("220,30,30");
  expect([await rgb(26, 14), await rgb(14, 26), await rgb(26, 26)]).toEqual(["30,200,30", "30,30,220", "240,220,20"]);
  expect(await rgb(2, 2)).toBe("0,0,128");
  expect(await rgb(130, 56)).toBe("0,200,0");
  // The text (SDL2_ttf): white strokes and their anti-aliased edges inside the box it reported.
  // (The window took the keyboard: the terminal is given it back to be typed in.)
  await term.locator(".titlebar .title").click();
  let log = "";
  await expect.poll(async () => (log = await sh(page, term, "cat /tmp/show.log"))).toContain("ready");
  const [w, h] = /text 44,8 (\d+)x(\d+)/.exec(log)!.slice(1).map(Number) as [number, number];
  expect(w).toBeGreaterThan(50);
  const inked = await canvas.evaluate((c, box) => {
    const d = (c as HTMLCanvasElement).getContext("2d")!.getImageData(44, 8, box.w, box.h).data;
    let white = 0, between = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i]! > 230 && d[i + 1]! > 230 && d[i + 2]! > 230) white++;
      else if (d[i]! > 40 && d[i]! < 200) between++;
    }
    return { white, between };
  }, { w, h });
  expect(inked.white).toBeGreaterThan(100);
  expect(inked.between).toBeGreaterThan(20);
  // (The terminal is in front of the window's close icon now.)
  await term.getByRole("button", { name: "Send to back" }).click();
  await win.locator(".close").click();
  await term.locator(".titlebar .title").click();
  await expect.poll(async () => sh(page, term, "cat /tmp/show.log")).toContain("PASS");
});

// Scrapyard (packages/apps/Games/!Scrapyard, built by toolchains/ports/scrapyard), OSSys's own arena game on SDL: a double-click
// opens its window (720 by 672) on the title screen; Space starts a round (the yard replaces the title); once the round's "Go!"
// has gone, Space drops a charge where the player stands, and its blast is seen 2.5 s later: the flames' white-hot core,
// (255, 250, 210), a colour nothing else in the game is drawn in. (Chromium only: the game is the same program in both.)
test("Scrapyard runs from /apps/Games: its title, a round, and a charge that goes off", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
  test.setTimeout(120_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "Games").dblclick();
  await item(viewer(page, "/apps/Games"), "!Scrapyard").dblclick();
  const win = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator('.title:text-is("Scrapyard")') });
  await expect(win).toBeVisible({ timeout: 30_000 });
  const canvas = win.locator("canvas");
  const print = () => canvas.evaluate((c) => {
    const el = c as HTMLCanvasElement;
    return [...el.getContext("2d")!.getImageData(0, el.height / 4, el.width, el.height / 2).data].reduce((s, v) => (s * 31 + v) | 0, 0);
  });
  const flames = () => canvas.evaluate((c) => {
    const el = c as HTMLCanvasElement, d = el.getContext("2d")!.getImageData(0, 0, el.width, el.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] === 255 && d[i + 1] === 250 && d[i + 2] === 210) n++;
    return n;
  });
  // The title: drawn (its rusty name is lit), with no flames.
  await expect.poll(() => canvas.evaluate((c) => {
    const el = c as HTMLCanvasElement, d = el.getContext("2d")!.getImageData(0, 0, el.width, 160).data;
    let lit = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i]! > 200 && d[i + 1]! > 120 && d[i + 2]! < 140) lit++;
    return lit;
  }), { timeout: 30_000 }).toBeGreaterThan(2000);
  expect(await flames()).toBe(0);
  const title = await print();
  await canvas.click({ position: { x: 360, y: 300 } });
  await page.keyboard.press("Space");
  await expect.poll(print, { timeout: 10_000 }).not.toBe(title);
  // Space again until the round lets it drop a charge (Space during "Ready" drops nothing), then the blast.
  await expect.poll(async () => {
    await page.keyboard.press("Space");
    return flames();
  }, { timeout: 20_000, intervals: [100] }).toBeGreaterThan(200);
});

// Mechanism (packages/apps/Games/!Mechanism, built by toolchains/ports/mechanism), OSSys's own puzzle of contraptions on
// Box2D: a double-click opens its window (960 by 640) on the first puzzle, "Down the slope". Its stored solution is one plank,
// dragged from the tray (its cell at 829, 114 in the window) to (9 m, 5.5 m) in the world, which the window's layout puts at
// (353, 387); Run (764, 23) lets the world go, and the title says "(solved!)" once the ball has stayed in the bucket. Every
// puzzle's solution is checked in Node (toolchains/ports/mechanism/test/run.ts). (Chromium only: the program is the same.)
test("Mechanism runs from /apps/Games: the first puzzle, its solution placed from the tray, and a run that solves it", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
  test.setTimeout(120_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "Games").dblclick();
  await item(viewer(page, "/apps/Games"), "!Mechanism").dblclick();
  const win = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(".title", { hasText: /^Mechanism/ }) });
  await expect(win.locator(".title")).toHaveText("Mechanism: 1. Down the slope", { timeout: 30_000 });
  const canvas = win.locator("canvas");
  // Drawn: the tray's cell is lit paper, not the grey of a window not yet drawn.
  const rgb = (x: number, y: number) => canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });
  await expect.poll(() => rgb(800, 140), { timeout: 30_000 }).toBe("232,220,196");
  const box = (await canvas.boundingBox())!;
  const at = (x: number, y: number) => [box.x + (x * box.width) / 960, box.y + (y * box.height) / 640] as const;
  await page.mouse.move(...at(829, 114));
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(...at(829 + ((353 - 829) * i) / 10, 114 + ((387 - 114) * i) / 10));
  await page.mouse.up();
  // Placed: the tray has none left ("x 0" is drawn greyed over the cell).
  await expect.poll(() => rgb(800, 140), { timeout: 5_000 }).not.toBe("232,220,196");
  await page.mouse.click(...at(764, 23));
  await expect(win.locator(".title")).toHaveText("Mechanism: 1. Down the slope (solved!)", { timeout: 30_000 });
});

// Full screen (ADR 0172): the window's contents over everything, by both of SDL's forms, and the window as it was afterwards;
// the user's ways out; the desktop back while another window has the keyboard. `confined`: the same program as the page would
// have it if the kernel confined it, which has the screen only for a press in its window.
for (const confined of [false, true]) test(`SDL 2: full screen${confined ? ", a confined program" : ""}`, async ({ page }) => {
  test.setTimeout(120_000);
  // (The Wimp's word on the owner, changed on its way to the page.)
  if (confined) await page.addInitScript(() => {
    const hears = Object.getOwnPropertyDescriptor(Worker.prototype, "onmessage")!;
    Object.defineProperty(Worker.prototype, "onmessage", { ...hears, set(this: Worker, f: (e: MessageEvent) => void) {
      hears.set!.call(this, f && ((e: MessageEvent) => { if (e.data?.command?.type === "window-owner" && e.data.command.task === "sdl2-show") e.data.command.confined = true; f(e); }));
    } });
  });
  await boot(page);
  const term = await openTerminal(page);
  await sh(page, term, "/bin/posix/sdl2-show -f > /tmp/full.log 2>&1 &");
  const win = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator('.title:text-is("SDL helpers")') }), canvas = win.locator("canvas");
  const mark = page.locator("#desktop > ossys-owner"), bar = page.locator("#iconbar");
  const size = () => canvas.evaluate((c) => `${(c as HTMLCanvasElement).width}x${(c as HTMLCanvasElement).height}`);
  // (The page's own size, asked for at the time: a browser that really fills the screen, as headless Firefox does, makes the page larger.)
  const room = () => page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const filled = () => expect.poll(async () => { const r = await room(); return (await size()) === `${r.width}x${r.height}`; }).toBe(true);
  // Started in full screen: at once, or for a confined program not.
  if (!confined) {
    await expect(win).toHaveClass(/full-screen/, { timeout: 30_000 });
    await filled();
    await page.keyboard.press("f");
  }
  await expect.poll(size, { timeout: 30_000 }).toBe("160x80");
  await expect(mark).toHaveCount(0);
  await expect(bar).toBeVisible();
  const was = await win.boundingBox();
  // At the screen's size, over the icon bar, the picture drawn at that size; out by the program.
  await page.keyboard.press("f");
  await filled();
  // (Asked for together until they agree: the browser may still be making the page larger.)
  await expect(async () => expect(await canvas.boundingBox()).toEqual({ x: 0, y: 0, ...await room() })).toPass({ timeout: 10_000 });
  await expect(bar).toBeHidden();
  await expect(mark).toHaveAttribute("aria-label", confined ? /^sdl2-show, confined, fills the screen\. Hold Esc/ : /^sdl2-show, a program of yours, fills the screen\. Hold Esc/);
  await expect.poll(() => canvas.evaluate((c) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(innerWidth - 5, innerHeight - 5, 1, 1).data.slice(0, 3)].join())).toBe("0,0,128");
  await page.keyboard.press("f");
  await expect.poll(size).toBe("160x80");
  expect(await win.boundingBox()).toEqual(was);
  // In a mode of 640 by 480: scaled to the screen, its shape kept. Out by Escape held, and not in again before a press.
  await page.keyboard.press("g");
  await expect.poll(size).toBe("640x480");
  await expect.poll(async () => Math.round((await canvas.boundingBox())!.width) - Math.round((await room()).height * 4 / 3)).toBe(0);
  // (Firefox keeps the first Escape, and says nothing of it to the page, to end its own full screen: held again, it is ours.)
  await expect(async () => {
    await page.keyboard.down("Escape");
    try { await expect(win).not.toHaveClass(/full-screen/, { timeout: 2500 }); } finally { await page.keyboard.up("Escape"); }
  }).toPass({ timeout: 10_000 });
  await expect.poll(size).toBe("160x80");
  expect(await win.boundingBox()).toEqual(was);
  // Another window with the keyboard: the desktop as ever, and the screen filled again after. Out by the mark.
  await page.keyboard.press("f");
  await expect(bar).toBeHidden();
  await page.keyboard.press("Control+Backquote");
  await expect(bar).toBeVisible();
  await expect(mark).toHaveCount(0);
  expect(await win.boundingBox()).toEqual(was);
  await expect.poll(size).toBe("160x80");
  await page.keyboard.press("Control+Backquote");
  await filled();
  await page.mouse.click(10, 10);
  await expect.poll(size).toBe("160x80");
  expect(await win.boundingBox()).toEqual(was);
  await win.locator(".close").click();
  await expect(win).toHaveCount(0);
  await term.locator(".titlebar .title").click();
  await expect.poll(() => sh(page, term, "tail -n 2 /tmp/full.log")).toContain("PASS");
});

// SDL 3 (toolchains/ports/sdl3): /bin/posix/sdl3-show (its test/show.c), entered by SDL's main callbacks, says each event it is
// given. By the software renderer: keys, text, the mouse and wheel, the clipboard, a pointer, the window's size by the program and by the
// user, full screen, relative mode, a tone; then by the OpenGL ES one, where the browser has WebGL 2. Closed, each leaves nothing running.
test("SDL 3: a window, both renderers, keys, text, the mouse, sizes, a tone, and a clean end", async ({ page }) => {
  test.setTimeout(180_000);
  await boot(page);
  const term = await openTerminal(page);
  const webgl2 = await page.evaluate(() => { try { return !!new OffscreenCanvas(1, 1).getContext("webgl2"); } catch { return false; } });
  for (const renderer of webgl2 ? ["software", "opengles2"] : ["software"]) {
    await sh(page, term, `/bin/posix/sdl3-show ${renderer} > /tmp/sdl3.log 2>&1 &`);
    const win = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(`.title:text-is("SDL 3 ${renderer}")`) });
    await expect(win).toBeVisible({ timeout: 30_000 });
    const canvas = win.locator("canvas");
    const rgb = (x: number, y: number) => canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });
    const size = () => canvas.evaluate((c) => `${(c as HTMLCanvasElement).width}x${(c as HTMLCanvasElement).height}`);
    const log = async () => {
      await term.locator(".titlebar .title").click();
      return sh(page, term, "cat /tmp/sdl3.log");
    };
    // The square, and the texture's four quarters.
    await expect.poll(() => rgb(15, 15)).toBe("255,128,0");
    expect([await rgb(2, 2), await rgb(105, 15), await rgb(135, 15), await rgb(105, 45), await rgb(135, 45)]).toEqual(["0,0,128", "255,0,0", "0,255,0", "0,0,255", "255,255,255"]);
    const at = (await canvas.boundingBox())!;
    await page.mouse.click(at.x + 30, at.y + 40);
    await page.keyboard.press("Shift+A");
    // What was typed is drawn (SDL's own small letters, white), each letter a frame: the last of a burst is shown too.
    await page.keyboard.type("bdeghijk");
    await expect.poll(() => canvas.evaluate((c) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(74, 100, 8, 8).data].filter((v) => v === 255).length), `${renderer}, the last letter`).toBeGreaterThan(64);
    if (renderer === "software") {
      await page.keyboard.press("Control+q");
      await page.mouse.click(at.x + 6, at.y + 8, { button: "right" });
      await page.mouse.wheel(0, 100);
      await page.keyboard.press("c");
      await page.keyboard.press("p");
      await expect.poll(() => canvas.evaluate((c) => getComputedStyle(c).cursor)).toBe("pointer");
      await page.keyboard.press("t");
      await page.waitForTimeout(1500);
      // Relative mode is pointer lock, given at the next press.
      const locked = () => page.evaluate(() => document.pointerLockElement?.tagName ?? "");
      await page.keyboard.press("r");
      await page.mouse.click(at.x + 20, at.y + 15);
      await expect.poll(locked).toBe("CANVAS");
      await page.mouse.move(at.x + 30, at.y + 20, { steps: 2 });
      await page.waitForTimeout(300);
      await page.keyboard.press("r");
      await expect.poll(locked).toBe("");
      await page.keyboard.press("f");
      await expect.poll(async () => (await size()) === (await page.evaluate(() => `${innerWidth}x${innerHeight}`))).toBe(true);
      await page.keyboard.press("f");
      await expect.poll(size).toBe("160x120");
      // A message box is one of the desktop's own.
      await page.keyboard.press("m");
      const box = page.locator(".window").filter({ hasText: "Which of the two?" });
      await box.locator('button:text-is("Seven")').click();
      await expect(box).toHaveCount(0);
      await win.locator(".titlebar .title").click();
    }
    await page.keyboard.press("s");
    await expect.poll(size).toBe("200x150");
    await expect.poll(() => rgb(190, 140), `${renderer}, drawn at the size it asked for`).toBe("0,0,128");
    // By the user, at the corner.
    const grip = (await win.locator(".resize").boundingBox())!;
    await page.mouse.move(grip.x + 8, grip.y + 8);
    await page.mouse.down();
    await page.mouse.move(grip.x + 68, grip.y + 48, { steps: 4 });
    await page.mouse.up();
    await expect.poll(size).toMatch(/^2[56]\dx1[89]\d$/);
    await expect.poll(() => rgb(240, 170), `${renderer}, drawn at the new size`).toBe("0,0,128");
    const now = await size();
    await win.locator(".close").click();
    await expect(win).toHaveCount(0);
    await expect.poll(log).toContain("PASS");
    const said = await log();
    expect(said).toContain("gpu no: SDL not built with GPU support");
    expect(said).toContain(`renderer ${renderer}\nread 255,128,0\n`);
    const heard = said.split("\n");
    const order = ["press 1 at 30,40", "release 1 at 30,40", "down Left Shift +shift", "down A +shift", "text A", "up A +shift",
      ...(renderer === "software" ? ["down Q +ctrl", "press 3 at 6,8", "wheel down", "clipboard from SDL 3", "pointer 1", "tone done", "relative 1", "fullscreen 1", "box 7"] : []),
      "size 1", "resized 200x150", `resized ${now}`, "close", "quit", "PASS"].map((l) => [l, heard.indexOf(l)] as const);
    expect(order.filter(([, i]) => i < 0)).toEqual([]);
    expect(order.map(([, i]) => i)).toEqual(order.map(([, i]) => i).sort((a, b) => a - b));
    if (renderer === "software") expect(said).toMatch(/\nmoved -?\d/);
    expect(await sh(page, term, "ps | grep -c '[s]dl3-show'")).toBe("0\n");
  }
});
