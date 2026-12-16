import { deflateSync } from "node:zlib";
import { typeCommand } from "./shell";
import { expect, test, type Locator, type Page } from "@playwright/test";

// !Paint: pictures of any size up to 16384 either way and 33,554,432 pixels in all, drawn by Paint into a pixel
// surface, magnified or shrunk. A new one's size is asked for; the window takes the size that suits the picture at
// each zoom, with scroll bars where it does not all fit; the grid shows at 4:1 and above.

async function boot(page: Page) {
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Terminal"]')).toBeVisible();
}

const textOf = (win: Locator) => win.locator(".window-text");
const viewer = (page: Page, path: string) => page.locator(`.window[data-kind="icons"]`).filter({ has: page.locator(".title", { hasText: new RegExp(`^${path}( —.*)?$`) }) });
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name.replace(".", "\\.")}$`) }) });
const canvasOf = (page: Page, title: RegExp) => page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(".title", { hasText: title }) }).locator("canvas");
const pixelOf = (canvas: Locator, x: number, y: number) =>
  canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });
const sizeOf = (canvas: Locator) => canvas.evaluate((c) => `${(c as HTMLCanvasElement).width} by ${(c as HTMLCanvasElement).height}`);

/** Opens a Terminal window and waits for its shell's prompt. */
async function openTerminal(page: Page): Promise<Locator> {
  // (The new one: not one there already, nor the unseen console of a program that is running.)
  const had = await page.locator('.window[data-kind="terminal"]').evaluateAll((all) => all.map((el) => (el as HTMLElement).dataset.window));
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  const win = page.locator('.window[data-kind="terminal"]:not([hidden])' + had.map((id) => `:not([data-window="${id}"])`).join(""));
  await expect(textOf(win)).toHaveText(/\$ $/, { timeout: 20_000 });
  return win;
}

/** Types a command in the window that has the keyboard and returns what it printed. */
const sh = (page: Page, win: Locator, line: string) => typeCommand(page, textOf(win), line, 30_000);
// Pictures double-clicked are shown by Images: for these tests they are Paint's to open, as an SVG is.
const PAINT_OPENS = "for k in png gif; do filer type $k /apps/!Paint/!Run; done";

/** Starts Paint from the Apps directory and asks for a new picture of a size. */
async function newPicture(page: Page, width: number, height: number): Promise<Locator> {
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "!Paint").dblclick();
  const form = page.locator('.window[data-kind="form"]');
  await expect(form.locator(".title")).toHaveText("Create new picture", { timeout: 60_000 });
  await expect(form.locator('input[data-name="width"]')).toHaveValue("32");
  await expect(form.locator('input[data-name="height"]')).toHaveValue("32");
  await form.locator('input[data-name="width"]').fill(String(width));
  await form.locator('input[data-name="height"]').fill(String(height));
  await form.locator('button[data-name="ok"]').click();
  return form;
}

/** Presses the menu button on the picture and chooses an entry (through a submenu, if two are given). */
async function menu(page: Page, canvas: Locator, path: string[], leads = false) {
  await canvas.click({ button: "right", position: { x: 30, y: 200 } });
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

/** A PNG file: 8 bits to a channel, every line with the Paeth filter. `at` gives a pixel's bytes. */
function png(width: number, height: number, colourType: number, at: (x: number, y: number) => number[]): Buffer {
  const chunk = (kind: string, data: Buffer) => {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length, 0);
    out.write(kind, 4, "latin1");
    data.copy(out, 8);
    let crc = ~0;
    for (const byte of out.subarray(4, data.length + 8)) {
      crc ^= byte;
      for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
    out.writeUInt32BE(~crc >>> 0, data.length + 8);
    return out;
  };
  const n = at(0, 0).length, raw: number[] = [];
  let above: number[] = new Array<number>(width * n).fill(0);
  for (let y = 0; y < height; y++) {
    const line = Array.from({ length: width }, (_, x) => at(x, y)).flat();
    raw.push(4);
    for (let i = 0; i < line.length; i++) {
      const a = i >= n ? line[i - n]! : 0, b = above[i]!, c = i >= n ? above[i - n]! : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      raw.push((line[i]! - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255);
    }
    above = line;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, colourType, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.from(raw), { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

/** Puts a file in /home by typing it, in base 64, at a shell. */
async function putFile(page: Page, term: Locator, name: string, data: Buffer) {
  const text = data.toString("base64");
  await sh(page, term, `rm -f /tmp/b64`);
  for (let i = 0; i < text.length; i += 1200) await sh(page, term, `echo ${text.slice(i, i + 1200)} >> /tmp/b64`);
  expect(await sh(page, term, `base64 -d /tmp/b64 > /home/${name}; wc -c < /home/${name}`)).toBe(`${data.length}\n`);
}

const RED = "221,0,0", WHITE = "255,255,255", GRID = "153,153,153";

test("!Paint: a new picture of 16 by 48 is drawn in, zoomed, and saved as a PNG of that size", async ({ page }) => {
  test.setTimeout(240_000);
  await boot(page);
  // Sizes outside 1 to 16384 are refused, and so are more than 33,554,432 pixels in all; the box stays.
  const form = await newPicture(page, 16, 20000);
  const box = page.locator('.window[data-kind="box"]');
  await expect(box.locator(".title")).toHaveText("Message from Paint");
  await expect(box).toContainText("from 1 to 16384");
  await box.getByRole("button", { name: "OK" }).click();
  await form.locator('input[data-name="width"]').fill("10000");
  await form.locator('input[data-name="height"]').fill("10000");
  await form.locator('button[data-name="ok"]').click();
  await expect(box).toContainText("A picture of 10000 by 10000 is 100,000,000 pixels, and Paint's pictures have at most 33,554,432");
  await box.getByRole("button", { name: "OK" }).click();
  await form.locator('input[data-name="width"]').fill("16");
  // What may be typed is kept to as it is typed (the gadget's validation, desktop 0.24.0): digits, five at most.
  await form.locator('input[data-name="height"]').fill("4x8");
  await expect(form.locator('input[data-name="height"]')).toHaveValue("48");
  await form.locator('button[data-name="ok"]').click();
  await expect(form).toHaveCount(0);
  // It opens at 8:1 (the most at which it is no more than 400 pixels high), with the colours at the right.
  // (Once painted in, its title has a star in front until it is saved.)
  let canvas = canvasOf(page, /^(\* )?Untitled$/);
  await expect(canvas).toHaveCount(1);
  expect(await sizeOf(canvas)).toBe("198 by 384");
  // Info, from the icon's menu: the ProgInfo object of Paint's Res file, its box leading from the entry.
  await page.locator('#iconbar .icon[data-icon-name="Paint"]').click({ button: "right" });
  await page.locator('.menu .entry[data-text="Info"]').hover();
  await expect(page.locator('.menu .entry[data-text="Info"] .menu-info p')).toContainText(["About this program", "Name: Paint", /^Version: \d+\.\d+\.\d+$/]);
  await page.keyboard.press("Escape");
  await expect(page.locator(".menu")).toHaveCount(0);
  // Red is the fifth colour: third row, first column. A line across pixels 2 to 7 of row 12.
  await canvas.click({ position: { x: 141, y: 83 } });
  const at = (await canvas.boundingBox())!;
  await page.mouse.move(at.x + 20, at.y + 100);
  await page.mouse.down();
  await page.mouse.move(at.x + 60, at.y + 100, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => pixelOf(canvas, 61, 101)).toBe(RED);
  await expect(page.locator('.window[data-kind="canvas"] .title')).toHaveText("* Untitled");
  // The grid: a line along the top and left of each pixel. An empty pixel is white with a check in it.
  expect(await pixelOf(canvas, 16, 22)).toBe(GRID);
  expect(await pixelOf(canvas, 24, 100)).toBe(GRID);
  expect(await pixelOf(canvas, 18, 22)).toBe(WHITE);
  await menu(page, canvas, ["Grid"]);
  await expect.poll(() => pixelOf(canvas, 16, 22)).toBe(WHITE);
  expect(await pixelOf(canvas, 24, 100)).toBe(RED);

  // Zoom: 8:1 is ticked. At 4:1 the window is smaller (no lower than the colours need), the picture the same.
  await canvas.click({ button: "right", position: { x: 30, y: 200 } });
  await page.locator('.menu .entry[data-text="Zoom"]').hover();
  await expect(page.locator('.menu .entry.ticked')).toHaveText(["8:1"]);
  const frame = page.locator('.window[data-kind="canvas"]');
  const id = await frame.getAttribute("data-window");
  const was = (await frame.boundingBox())!;
  await page.locator('.menu .entry[data-text="4:1"]').click();
  await expect.poll(() => sizeOf(canvas)).toBe("134 by 250");
  // It is the same window, where it was: only its size has changed.
  await expect(frame).toHaveAttribute("data-window", id!);
  const now = (await frame.boundingBox())!;
  expect([now.x, now.y]).toEqual([was.x, was.y]);
  expect(now.width).toBeLessThan(was.width);
  await expect.poll(() => pixelOf(canvas, 10, 50)).toBe(RED);
  expect(await pixelOf(canvas, 6, 50)).not.toBe(RED);
  // At 1:1 a pixel is a pixel, and there is no grid to be had.
  await menu(page, canvas, ["Zoom", "1:1"]);
  await expect.poll(() => sizeOf(canvas)).toBe("86 by 250");
  await expect.poll(() => pixelOf(canvas, 7, 12)).toBe(RED);
  expect(await pixelOf(canvas, 8, 12)).not.toBe(RED);
  await canvas.click({ button: "right", position: { x: 30, y: 200 } });
  await expect(page.locator('.menu .entry[data-text="Grid"]')).toHaveClass(/disabled/);
  await page.keyboard.press("Escape");
  // (At 16:1 it does not all fit: a scroll bar, 14 wide, between the picture and the colours.)
  await menu(page, canvas, ["Zoom", "16:1"]);
  await expect.poll(() => sizeOf(canvas)).toBe("340 by 480");
  const large = (await frame.boundingBox())!;
  expect([large.x, large.y]).toEqual([was.x, was.y]);
  await expect.poll(() => pixelOf(canvas, 120, 200)).toBe(RED);
  // Only 30 of its 48 rows fit: the arrow keys move over it.
  await canvas.press("ArrowDown");
  await expect.poll(() => pixelOf(canvas, 120, 200 - 7 * 16)).toBe(RED);

  // F3 gives the save box; a typed path saves.
  await canvas.press("F3");
  const save = page.locator('.window[data-kind="save"], .menu-save:visible');
  await save.locator("input").fill("/home/tall.png");
  await save.locator("input").press("Enter");
  canvas = canvasOf(page, /^\/home\/tall\.png$/);
  await expect(canvas).toHaveCount(1);
  // A change (undone, then done again), each time saved back to it at once by Ctrl-S, with no box. (The keyboard
  // came back to the picture when the save box closed.)
  for (const change of ["F8", "F9"]) {
    await page.keyboard.press(change);
    await expect(canvasOf(page, /^\* \/home\/tall\.png$/)).toHaveCount(1);
    await page.keyboard.press("Control+s");
    await expect(canvas).toHaveCount(1);
    await expect(save).toHaveCount(0);
  }
  await page.locator('.window[data-kind="canvas"] .close').click();
  await expect(page.locator('.window[data-kind="canvas"]')).toHaveCount(0);

  // The file is a 16 by 48 PNG with red at pixels 2 to 7 of row 12 and nothing anywhere else.
  const term = await openTerminal(page);
  await sh(page, term, PAINT_OPENS);
  const read = "import zlib,struct;d=open('/home/tall.png','rb').read();r=zlib.decompress(d[41:-16]);red=bytes.fromhex('dd0000ff');"
    + "print(d[12:16],struct.unpack('>IIBB',d[16:26]),len(r),r.count(red),r[12*65+9:12*65+33]==red*6,r.count(0))";
  expect(await sh(page, term, `python -c "${read}"`)).toBe("b'IHDR' (16, 48, 8, 6) 3120 6 True 3108\n");

  // A double-click opens it in Paint, at the zoom that suits it.
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  await item(viewer(page, "/home"), "tall.png").dblclick();
  await expect(canvas).toHaveCount(1, { timeout: 60_000 });
  expect(await sizeOf(canvas)).toBe("198 by 384");
  await expect.poll(() => pixelOf(canvas, 61, 101)).toBe(RED);
  expect(await pixelOf(canvas, 61, 109)).not.toBe(RED);
});

test("!Paint opens PNGs of other sizes and kinds, a 256 by 256 one in good time; too large a one is refused", async ({ page }) => {
  test.setTimeout(300_000);
  await boot(page);
  const term = await openTerminal(page);
  await sh(page, term, PAINT_OPENS);
  // A picture with no two neighbours alike, as a photograph has; a grey one with alpha; one too wide.
  const photo = (x: number, y: number) => [(x + y) >> 1, (x * 3 + y) & 255, x ^ y];
  await putFile(page, term, "photo.png", png(256, 256, 2, photo));
  await putFile(page, term, "grey.png", png(40, 20, 4, (x, y) => [x * 6, y < 10 ? 255 : 0]));
  await putFile(page, term, "wide.png", png(20000, 1, 0, () => [0]));
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");

  // (A first run, so that the time taken below is not the time to compile Python.)
  await item(home, "grey.png").dblclick();
  const grey = canvasOf(page, /^\/home\/grey\.png$/);
  await expect(grey).toHaveCount(1, { timeout: 60_000 });
  // 40 by 20 opens at 8:1; pixel (5, 2) is grey 30, and the lower half is clear.
  expect(await sizeOf(grey)).toBe("390 by 250");
  await expect.poll(() => pixelOf(grey, 44, 20)).toBe("30,30,30");
  expect(await pixelOf(grey, 46, 82)).toBe(WHITE);
  await page.locator('.window[data-kind="canvas"] .close').click();
  await expect(page.locator('.window[data-kind="canvas"]')).toHaveCount(0);

  const started = Date.now();
  await item(home, "photo.png").dblclick();
  const canvas = canvasOf(page, /^(\* )?\/home\/photo\.png$/);
  await expect(canvas).toHaveCount(1, { timeout: 60_000 });
  // It opens at 1:1, and every pixel is there.
  expect(await sizeOf(canvas)).toBe("326 by 256");
  await expect.poll(() => pixelOf(canvas, 255, 255), { timeout: 60_000 }).toBe(photo(255, 255).join(","));
  const took = Date.now() - started;
  console.log(`256 by 256 photograph: opened and drawn in ${took} ms`);
  expect(took).toBeLessThan(15_000);
  for (const [x, y] of [[0, 0], [1, 0], [100, 37], [201, 254]] as const) expect(await pixelOf(canvas, x, y)).toBe(photo(x, y).join(","));
  // Painting at 2:1 changes just the pixel under the pointer.
  await menu(page, canvas, ["Zoom", "2:1"]);
  await expect.poll(() => sizeOf(canvas)).toBe("596 by 480");
  await expect.poll(() => pixelOf(canvas, 401, 75)).toBe(photo(200, 37).join(","));
  await canvas.click({ position: { x: 401, y: 75 } });
  await expect.poll(() => pixelOf(canvas, 401, 75)).toBe("0,0,0");
  expect(await pixelOf(canvas, 403, 75)).toBe(photo(201, 37).join(","));
  // Changed, it says so, and closing it asks first (the Toolbox's DCS): Discard closes it.
  await expect(page.locator('.window[data-kind="canvas"] .title')).toHaveText("* /home/photo.png");
  // Undo (the menu's, greyed with nothing to redo) is back to the opened state, so no star; Redo (F9) brings both back.
  await canvas.click({ button: "right", position: { x: 30, y: 200 } });
  await expect(page.locator('.menu .entry[data-text="Redo"]')).toHaveClass(/disabled/);
  await page.locator('.menu .entry[data-text="Undo"]').click();
  await expect(page.locator('.window[data-kind="canvas"] .title')).toHaveText("/home/photo.png");
  await expect.poll(() => pixelOf(canvas, 401, 75)).toBe(photo(200, 37).join(","));
  await canvas.press("F9");
  await expect(page.locator('.window[data-kind="canvas"] .title')).toHaveText("* /home/photo.png");
  await expect.poll(() => pixelOf(canvas, 401, 75)).toBe("0,0,0");
  await page.locator('.window[data-kind="canvas"] .close').click();
  const asked = page.locator('.window[data-kind="box"]');
  await expect(asked.locator(".title")).toHaveText("Message from Paint");
  await expect(asked.locator("p")).toHaveText("'photo.png' has changes that are not saved.");
  await asked.getByRole("button", { name: "Cancel" }).click();
  await expect(asked).toHaveCount(0);
  // Create new picture asks too, saying so (the DCS shown by the program with its own message): Cancel keeps the
  // picture; Discard makes the new one in its place.
  const create = async () => {
    await page.locator('#iconbar .icon[data-icon-name="Paint"]').click();
    const form = page.locator('.window[data-kind="form"]');
    await expect(form.locator(".title")).toHaveText("Create new picture");
    await form.locator('button[data-name="ok"]').click();
    await expect(asked.locator("p")).toHaveText("'photo.png' has changes that are not saved. Discard them and make a new picture?");
    await expect(asked.locator(".title")).toHaveText("Message from Paint");
  };
  await create();
  await asked.getByRole("button", { name: "Cancel" }).click();
  await expect(asked).toHaveCount(0);
  await expect(page.locator('.window[data-kind="canvas"] .title')).toHaveText("* /home/photo.png");
  expect(await pixelOf(canvas, 401, 75)).toBe("0,0,0");
  await create();
  await asked.getByRole("button", { name: "Discard" }).click();
  await expect(page.locator('.window[data-kind="canvas"] .title')).toHaveText("Untitled");
  // Nothing changed in the new one: it closes without asking.
  await page.locator('.window[data-kind="canvas"] .close').click();
  await expect(page.locator('.window[data-kind="canvas"]')).toHaveCount(0);

  await item(home, "wide.png").dblclick();
  const box = page.locator('.window[data-kind="box"]');
  await expect(box.locator(".title")).toHaveText("Message from Paint", { timeout: 60_000 });
  await expect(box).toContainText("Could not open '/home/wide.png': it is 20000 by 1, and Paint's pictures are at most 16384 pixels either way and 33,554,432 pixels in all.");
});

test("!Paint opens SVGs as pixels (a large one drawn smaller), saves SVG that gives the same pixels back, and opens a GIF", async ({ page }) => {
  test.setTimeout(300_000);
  await boot(page);
  const first = await openTerminal(page);
  const big = '<svg xmlns="http://www.w3.org/2000/svg" width="2048" height="1536"><rect width="1024" height="1536" fill="#0044dd"/></svg>';
  // The files are made with the shell's own commands, so that no other program runs before Paint.
  // (At present a program whose process number is 8 or 9 here never hears from the desktop.)
  // The GIF is one pixel, of colour 5, 4, 4.
  const gif = [...Buffer.from("R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=", "base64")].map((b) => "\\x" + b.toString(16).padStart(2, "0")).join("");
  await sh(page, first, `read -r -d '' x < /sys/sprites/directory.svg; echo "$x" > /home/directory.svg; echo '${big}' > /home/big.svg`);
  expect(await sh(page, first, `printf '${gif}' > /home/dot.gif; echo /home/*`)).toContain("/home/directory.svg /home/dot.gif\n");
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  const frames = page.locator('.window[data-kind="canvas"]');
  const save = page.locator('.window[data-kind="save"], .menu-save:visible');
  const closePaint = async () => {
    await frames.locator(".close").click();
    await expect(frames).toHaveCount(0);
  };
  /** The middle of a pixel of the picture, on the canvas, at a zoom. */
  const mid = (x: number, y: number, zoom: number) => ({ x: x * zoom + zoom / 2 + 2, y: y * zoom + zoom / 2 + 2 });

  // A sprite: 34 by 34, shown at 8:1. The folder is there, and the corners are empty.
  await expect(item(home, "directory.svg")).toHaveAttribute("data-sprite", "file_svg");
  await item(home, "directory.svg").dblclick();
  let canvas = canvasOf(page, /^\/home\/directory\.svg$/);
  await expect(canvas).toHaveCount(1, { timeout: 60_000 });
  expect(await sizeOf(canvas)).toBe("342 by 272");
  // (In Paint, not as text in Edit.)
  await expect(page.locator('.window[data-kind="text"]')).toHaveCount(0);
  await expect(page.locator('#iconbar-right .icon[data-icon-name="Paint"]')).toHaveCount(1);
  await expect.poll(() => pixelOf(canvas, mid(16, 20, 8).x, mid(16, 20, 8).y)).toBe("163,190,211");
  expect(await pixelOf(canvas, 5, 2)).toBe(WHITE);
  expect(await pixelOf(canvas, 2, 2)).toBe("221,221,221");
  expect(await pixelOf(canvas, 33 * 8 + 5, 33 * 8 + 2)).toBe(WHITE);
  // It would be saved as an SVG again.
  await canvas.press("F3");
  await expect(save.locator("input")).toHaveValue("/home/directory.svg");
  await save.locator(".close").click();
  await closePaint();

  // One larger than the screen draws for Paint in one call is drawn smaller, and Paint says so. (547 by 410: shown at 1:1.)
  await item(home, "big.svg").dblclick();
  const box = page.locator('.window[data-kind="box"]');
  await expect(box).toContainText("'/home/big.svg' is 2048 by 1536: it has been drawn smaller, 547 by 410, the largest the screen draws for Paint at once.", { timeout: 60_000 });
  await box.getByRole("button", { name: "OK" }).click();
  canvas = canvasOf(page, /^\/home\/big\.svg$/);
  expect(await sizeOf(canvas)).toBe("617 by 410");
  await expect.poll(() => pixelOf(canvas, 100, 100)).toBe("0,68,221");
  expect(await pixelOf(canvas, 270, 400)).toBe("0,68,221");
  expect(await pixelOf(canvas, 277, 100)).not.toBe("0,68,221");
  await closePaint();

  // A GIF is drawn by the screen; it would be saved as a PNG. (Paint is made its opener only now: see above.)
  const late = await openTerminal(page);
  await sh(page, late, PAINT_OPENS);
  await late.locator(".close").click();
  await expect(item(home, "dot.gif")).toHaveAttribute("data-sprite", "file_gif");
  await item(home, "dot.gif").dblclick();
  canvas = canvasOf(page, /^\/home\/dot\.gif$/);
  await expect(canvas).toHaveCount(1, { timeout: 60_000 });
  expect(await sizeOf(canvas)).toBe("86 by 250");
  await expect.poll(() => pixelOf(canvas, 8, 8)).toBe("5,4,4");
  await canvas.press("F3");
  await expect(save.locator("input")).toHaveValue("/home/dot.png");
  await save.locator(".close").click();
  await closePaint();
  await home.locator(".close").click();

  // A new picture, 6 by 5 at 16:1: a red block of three by two, and one black pixel.
  const form = await newPicture(page, 6, 5);
  await expect(form).toHaveCount(0);
  canvas = canvasOf(page, /^(\* )?Untitled$/);
  await expect(canvas).toHaveCount(1);
  expect(await sizeOf(canvas)).toBe("166 by 250");
  await canvas.click({ position: { x: 96 + 23, y: 83 } });
  for (const [x, y] of [[1, 1], [2, 1], [3, 1], [1, 2], [2, 2], [3, 2]] as const) await canvas.click({ position: mid(x, y, 16) });
  await canvas.click({ position: { x: 96 + 23, y: 23 } });
  await canvas.click({ position: mid(5, 4, 16) });
  await expect.poll(() => pixelOf(canvas, mid(5, 4, 16).x, mid(5, 4, 16).y)).toBe("0,0,0");
  // Save has both kinds: as a PNG, then as an SVG.
  await menu(page, canvas, ["Save", "PNG"], true);
  await expect(save.locator("input")).toHaveValue("Picture.png");
  await save.locator("input").fill("/home/tiny.png");
  await save.locator("input").press("Enter");
  canvas = canvasOf(page, /^\/home\/tiny\.png$/);
  await expect(canvas).toHaveCount(1);
  await menu(page, canvas, ["Save", "SVG"], true);
  await expect(save.locator("input")).toHaveValue("/home/tiny.svg");
  await save.locator("input").press("Enter");
  await expect(canvasOf(page, /^\/home\/tiny\.svg$/)).toHaveCount(1);
  await closePaint();

  // The SVG opens with the same pixels; saved as a PNG, it is the same file as the first PNG.
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  await item(home, "tiny.svg").dblclick();
  canvas = canvasOf(page, /^\/home\/tiny\.svg$/);
  await expect(canvas).toHaveCount(1, { timeout: 60_000 });
  expect(await sizeOf(canvas)).toBe("166 by 250");
  await expect.poll(() => pixelOf(canvas, mid(3, 2, 16).x, mid(3, 2, 16).y)).toBe(RED);
  expect(await pixelOf(canvas, mid(5, 4, 16).x, mid(5, 4, 16).y)).toBe("0,0,0");
  // (An empty pixel: the check in its lower right quarter.)
  expect(await pixelOf(canvas, mid(4, 2, 16).x, mid(4, 2, 16).y)).toBe("221,221,221");
  await menu(page, canvas, ["Save", "PNG"], true);
  await expect(save.locator("input")).toHaveValue("/home/tiny.png");
  await save.locator("input").fill("/home/back.png");
  await save.locator("input").press("Enter");
  await expect(canvasOf(page, /^\/home\/back\.png$/)).toHaveCount(1);
  await closePaint();

  // The SVG itself: a rectangle for each block of one colour, and nothing for the empty pixels.
  const term = await openTerminal(page);
  expect(await sh(page, term, "md5sum tiny.png back.png | cut -c1-32 | uniq | wc -l")).toBe("1\n");
  expect(await sh(page, term, `grep -c '<svg xmlns.* viewBox="0 0 6 5" width="6"' tiny.svg`)).toBe("1\n");
  expect(await sh(page, term, `grep -c 'height="5" shape-rendering="crispEdges">' tiny.svg`)).toBe("1\n");
  expect(await sh(page, term, "grep -v svg tiny.svg; wc -c < tiny.svg"))
    .toBe('<rect x="1" y="1" width="3" height="2" fill="#dd0000"/>\n<rect x="5" y="4" width="1" height="1" fill="#000000"/>\n228\n');

  // With Shift an SVG opens as text in Edit, as any file does, and not in Paint.
  await term.locator(".close").click();
  await item(home, "big.svg").dblclick({ modifiers: ["Shift"] });
  await expect(page.locator('.window[data-kind="text"] textarea')).toHaveValue(/^<svg xmlns.*width="2048" height="1536"/, { timeout: 60_000 });
  await expect(frames).toHaveCount(0);
});

test("!Paint: a picture of 3000 by 2000 is made, drawn on at 1:8, cleared and back, scrolled at 1:1, saved and opened again", async ({ page }) => {
  test.setTimeout(300_000);
  await boot(page);
  const form = await newPicture(page, 3000, 2000);
  await expect(form).toHaveCount(0);
  // It fits the room it is given at 1:8: 375 by 250, and the colours.
  let canvas = canvasOf(page, /^(\* )?Untitled$/);
  await expect(canvas).toHaveCount(1, { timeout: 60_000 });
  expect(await sizeOf(canvas)).toBe("445 by 250");
  await canvas.click({ button: "right", position: { x: 30, y: 200 } });
  await page.locator('.menu .entry[data-text="Zoom"]').hover();
  await expect(page.locator('.menu .entry[data-text="Zoom"] .entry.ticked')).toHaveText(["1:8"]);
  await page.keyboard.press("Escape");
  await expect(page.locator(".menu")).toHaveCount(0);
  // Red, then a stroke along the middle: each point of the screen is a block of 8 by 8 pixels.
  await canvas.click({ position: { x: 375 + 13, y: 83 } });
  const at = (await canvas.boundingBox())!;
  await page.mouse.move(at.x + 50, at.y + 100);
  await page.mouse.down();
  await page.mouse.move(at.x + 300, at.y + 100, { steps: 10 });
  await page.mouse.up();
  await expect.poll(() => pixelOf(canvas, 200, 100)).toBe(RED);
  expect(await pixelOf(canvas, 200, 102)).not.toBe(RED);
  await expect(page.locator('.window[data-kind="canvas"] .title')).toHaveText("* Untitled");
  // Clear, and Undo brings the stroke back (the step held only the rows with something in them).
  await menu(page, canvas, ["Clear"]);
  await expect.poll(() => pixelOf(canvas, 200, 100)).not.toBe(RED);
  await canvas.press("F8");
  await expect.poll(() => pixelOf(canvas, 200, 100)).toBe(RED);

  // At 1:1 the window is the room's 640 by 480, with both scroll bars. End goes to the bottom right corner (2360, 1520),
  // and six quarters of the window up puts row 800, the stroke's top, at the top of the view. It ends at column 2407.
  await menu(page, canvas, ["Zoom", "1:1"]);
  await expect.poll(() => sizeOf(canvas)).toBe("724 by 494");
  await canvas.press("End");
  for (let i = 0; i < 6; i++) await canvas.press("ArrowUp");
  await expect.poll(() => pixelOf(canvas, 10, 3)).toBe(RED);
  expect(await pixelOf(canvas, 10, 9)).not.toBe(RED);
  expect(await pixelOf(canvas, 60, 3)).not.toBe(RED);
  // The wheel moves it down.
  await page.mouse.move(at.x + 300, at.y + 200);
  await page.mouse.wheel(0, -200);
  await expect.poll(() => pixelOf(canvas, 10, 3)).not.toBe(RED);

  // Saved, it is a PNG of that size with the stroke in it: 8 rows of some 2,000 red pixels.
  await canvas.press("F3");
  const save = page.locator('.window[data-kind="save"], .menu-save:visible');
  await save.locator("input").fill("/home/large.png");
  await save.locator("input").press("Enter");
  canvas = canvasOf(page, /^\/home\/large\.png$/);
  await expect(canvas).toHaveCount(1);
  await page.locator('.window[data-kind="canvas"] .close').click();
  await expect(page.locator('.window[data-kind="canvas"]')).toHaveCount(0);
  const term = await openTerminal(page);
  await sh(page, term, PAINT_OPENS);
  const read = "import zlib,struct;d=open('/home/large.png','rb').read();n=struct.unpack('>II',d[16:24]);"
    + "L=lambda i:[] if i>=len(d) else [(d[i+4:i+8],d[i+8:i+8+int.from_bytes(d[i:i+4],'big')])]+L(i+12+int.from_bytes(d[i:i+4],'big'));"
    + "r=zlib.decompress(b''.join(v for k,v in L(8) if k==b'IDAT'));"
    + "c=r.count(bytes.fromhex('dd0000ff'));print(n,len(r),c%8,2000<=c//8<=2016)";
  expect(await sh(page, term, `python -c "${read}"`)).toBe("(3000, 2000) 24002000 0 True\n");

  // Opened again, quickly, at 1:8 as it was made.
  await term.locator(".close").click();
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const started = Date.now();
  await item(viewer(page, "/home"), "large.png").dblclick();
  await expect(canvas).toHaveCount(1, { timeout: 60_000 });
  await expect.poll(() => pixelOf(canvas, 200, 100), { timeout: 60_000 }).toBe(RED);
  console.log(`3000 by 2000 picture: opened and drawn in ${Date.now() - started} ms`);
  expect(await sizeOf(canvas)).toBe("445 by 250");
});
