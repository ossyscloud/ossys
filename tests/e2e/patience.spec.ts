import { expect, test, type Locator, type Page } from "@playwright/test";

// !Patience (Klondike) with a fixed deal. With PATIENCE_SEED=1 the first card off the stock is
// the eight of hearts, which goes on the nine of spades in the first pile.

const BAIZE = "32,112,64", EMPTY = "24,85,48", FACE = "255,255,255", BACK = "42,77,156";

async function boot(page: Page) {
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Terminal"]')).toBeVisible();
}
const canvasOf = (page: Page, title: RegExp) => page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(".title", { hasText: title }) });
const pixelOf = (canvas: Locator, x: number, y: number) =>
  canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });

async function choose(page: Page, on: Locator, text: string) {
  await on.click({ button: "right", position: { x: 180, y: 60 } });
  await page.locator(`.menu .entry[data-text="${text}"]`).click();
  await expect(page.locator(".menu")).toHaveCount(0);
}

test("!Patience deals, turns the stock, moves cards by dragging, undoes and starts again", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  const terminal = page.locator(".window").first();
  await expect(terminal.locator(".window-text")).toHaveText(/\$ $/, { timeout: 20_000 });
  await page.keyboard.type("PATIENCE_SEED=1 '/apps/Games/!Patience/!Run' &");
  await page.keyboard.press("Enter");

  const win = canvasOf(page, /^Patience/);
  const title = win.locator(".title");
  const canvas = win.locator("canvas");
  await expect(title).toHaveText("Patience: 0 moves", { timeout: 60_000 });
  // The table: baize between the waste and the foundations, the stock face down, an empty
  // waste, the first pile's one card face up and the second pile's first card face down.
  const pixel = (x: number, y: number) => pixelOf(canvas, x, y);
  await expect.poll(() => pixel(150, 15)).toBe(BAIZE);
  expect(await pixel(12, 12)).toBe(BACK);
  expect(await pixel(121, 18)).toBe(EMPTY);
  expect(await pixel(55, 110)).toBe(FACE);
  expect(await pixel(78, 104)).toBe(BACK);
  expect(await pixel(55, 195)).toBe(BAIZE);

  // A click on the stock turns a card onto the waste.
  await canvas.click({ position: { x: 30, y: 40 } });
  await expect(title).toHaveText("Patience: 1 move");
  await expect.poll(() => pixel(121, 18)).toBe(FACE);

  // Drag it (the eight of hearts) out over the table, then onto the nine of spades.
  const at = (await canvas.boundingBox())!;
  await page.mouse.move(at.x + 104, at.y + 50);
  await page.mouse.down();
  await page.mouse.move(at.x + 178, at.y + 290, { steps: 5 });   // its corner is now at (150, 250)
  await expect.poll(() => pixel(195, 258)).toBe(FACE);
  await expect.poll(() => pixel(121, 18)).toBe(EMPTY);
  await page.mouse.move(at.x + 40, at.y + 165, { steps: 5 });
  await page.mouse.up();
  await expect(title).toHaveText("Patience: 2 moves");
  await expect.poll(() => pixel(55, 195)).toBe(FACE);
  expect(await pixel(195, 258)).toBe(BAIZE);
  expect(await pixel(121, 18)).toBe(EMPTY);

  // A drop the rules do not allow goes back: the eight will not go on a foundation.
  await page.mouse.move(at.x + 40, at.y + 165);
  await page.mouse.down();
  await page.mouse.move(at.x + 240, at.y + 50, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => pixel(55, 195)).toBe(FACE);
  await expect(title).toHaveText("Patience: 2 moves");

  // The menu: Undo puts the card back on the waste; New game deals afresh.
  await choose(page, canvas, "Undo");
  await expect(title).toHaveText("Patience: 1 move");
  await expect.poll(() => pixel(121, 18)).toBe(FACE);
  expect(await pixel(55, 195)).toBe(BAIZE);
  await choose(page, canvas, "New game");
  await expect(title).toHaveText("Patience: 0 moves");
  await expect.poll(() => pixel(121, 18)).toBe(EMPTY);
  expect(await pixel(12, 12)).toBe(BACK);
});
