import { expect, test, type Page } from "@playwright/test";
import { typeCommand } from "./shell";

// The scientific Python in the browser: sci-install fetches Pyodide's index and
// numpy from the CDN through ossys.net (the CDN allows cross-origin requests, so no helper), and
// /bin/python-sci loads numpy's libraries. The Net module keeps the downloads in the browser, so a
// second install after a reload (with /home empty again) is local. Needs the internet: the test
// says so in its name (left out of the everyday check) and skips when there is no way out.

const consoleText = (page: Page) => page.locator("#console-text");
const PROMPT = "user@ossys:~$ ";

async function boot(page: Page) {
  await page.goto("/?shell");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(consoleText(page)).toHaveText(/^OSSys v1\.5\.0(_\d+)? supervisor\n\nuser@ossys:~\$ $/, { timeout: 20_000 });
  await page.locator("#console").click();
}

/** Types a command at the bash prompt and returns what it printed before the next prompt. */
async function sh(page: Page, line: string, timeout = 180_000): Promise<string> {
  const before = (await consoleText(page).textContent()) ?? "";
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
  await expect(async () => {
    const now = (await consoleText(page).textContent()) ?? "";
    expect(now.length).toBeGreaterThan(before.length + line.length);
    expect(now.endsWith(PROMPT)).toBe(true);
  }).toPass({ timeout });
  const now = (await consoleText(page).textContent()) ?? "";
  return now.slice(before.length + line.length + 1, -PROMPT.length);
}

async function online(): Promise<boolean> {
  try {
    const r = await fetch("https://cdn.jsdelivr.net/pyodide/v314.0.2/full/pyodide-lock.json", { method: "HEAD", signal: AbortSignal.timeout(5000) });
    return r.ok;
  } catch {
    return false;
  }
}

const IMPORT = `python-sci -c "import time; t = time.time(); import numpy as np; d = time.time() - t; print(np.linalg.inv(np.array([[1., 2.], [3., 4.]])).tolist(), int(np.arange(10 ** 6, dtype=np.int64).sum())); print('import', round(d, 2))"`;

test("[internet] sci-install numpy from Pyodide's CDN, numpy computes, and a later install is local", async ({ page }, info) => {
  test.skip(!(await online()), "no way out to the internet from here");
  test.setTimeout(600_000);
  await boot(page);
  await sh(page, "sci-install --clear-cache");
  const first = await sh(page, "sci-install numpy");
  expect(first).toMatch(/numpy 2\.4\.3 \.\.\. \d+ KiB\n/);
  expect(first).toMatch(/sci-install: 1 installed\n$/);
  const cold = await sh(page, IMPORT);
  expect(cold).toMatch(/\[-1\.9999999999999998, 1\.0\], \[1\.4999999999999998, -0\.49999999999999994\]\] 499999500000\nimport [\d.]+\n$/);
  const warm = await sh(page, IMPORT);
  console.log(`${info.project.name}: import numpy, first ${/import ([\d.]+)/.exec(cold)![1]} s, then ${/import ([\d.]+)/.exec(warm)![1]} s`);

  // A new session: /home is empty again, the downloads are kept.
  await page.reload();
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(consoleText(page)).toHaveText(/user@ossys:~\$ $/, { timeout: 20_000 });
  await page.locator("#console").click();
  const again = await sh(page, "sci-install numpy");
  expect(again).toMatch(/numpy 2\.4\.3 \.\.\. \d+ KiB \(kept\)\n/);
  expect(await sh(page, "sci-install --clear-cache")).toMatch(/^sci-install: \d+ kept downloads forgotten\n$/);
});

test("[internet] matplotlib's figures open in desktop windows: pixels, the pointer, the toolbar, a resize, show() until closed", async ({ page }) => {
  test.skip(!(await online()), "no way out to the internet from here");
  test.setTimeout(600_000);
  page.setDefaultTimeout(30_000);
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 30_000 });
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  const term = page.locator('.window[data-kind="terminal"]').last();
  const text = term.locator(".window-text");
  await expect(text).toHaveText(/\$ $/, { timeout: 20_000 });
  expect(await typeCommand(page, text, "sci-install matplotlib | tail -1", 300_000)).toMatch(/sci-install: \d+ installed/);
  const script = [
    "import matplotlib.pyplot as plt",
    "plt.figure(); plt.plot([1, 2, 3])",
    "fig, ax = plt.subplots()",
    "ax.plot([0, 1], [0, 1], color='red', linewidth=8)",
    "fig.canvas.mpl_connect('button_press_event', lambda e: print('press', round(e.xdata, 1), round(e.ydata, 1), flush=True))",
    "plt.show()",
    "print('closed', flush=True)",
  ];
  await typeCommand(page, text, `printf '%s\\n' ${script.map((l) => `"${l}"`).join(" ")} > /tmp/fig.py; python-sci /tmp/fig.py > /tmp/fig.log 2>&1 &`);
  const figure = (n: number) => page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(`.title:text-is("Figure ${n}")`) });
  await expect(figure(1)).toBeVisible({ timeout: 120_000 });
  await expect(figure(2)).toBeVisible({ timeout: 30_000 });
  const canvas = figure(1).locator("canvas");
  const pixelOf = (n: number, x: number, y: number) => figure(n).locator("canvas").evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });
  const pixel = (x: number, y: number) => pixelOf(1, x, y);
  // 640 by 480: the second figure's line passes through the Axes' middle; the corner is the figure's white.
  await expect.poll(() => pixelOf(2, 328, 242), { timeout: 30_000 }).toBe("255,0,0");
  expect(await pixelOf(2, 2, 2)).toBe("255,255,255");
  // show() draws and raises each figure in turn, so the second covers the first only once it has been
  // drawn and raised: the press is made on the second, by a click that waits until that place is its own.
  await figure(2).locator("canvas").click({ position: { x: 328, y: 242 } });
  const log = async () => { await term.locator(".title").click(); return typeCommand(page, text, "cat /tmp/fig.log"); };
  await expect.poll(log).toMatch(/press 0\.5 0\.5/);
  // matplotlib's toolbar, with its own pictures: Zoom is pressed in when chosen.
  await term.getByRole("button", { name: "Send to back" }).click();
  // Each figure is a window of its own: the second (in front) closed, show() goes on for the first.
  await figure(2).locator(".close").click();
  await expect(figure(2)).toHaveCount(0);
  const zoom = figure(1).locator('.toolbar button[data-name="zoom"]');
  await zoom.click();
  await expect(zoom).toHaveClass(/\bon\b/);
  // Save asks by a save box; a typed path saves there, its extension choosing the format.
  await figure(1).locator('.toolbar button[data-name="save_figure"]').click();
  const save = page.locator('.window[data-kind="save"], .menu-save:visible');
  await expect(save.locator("input")).toHaveValue("Figure_1.png");
  await save.locator("input").fill("/tmp/saved.svg");
  await save.locator("input").press("Enter");
  await expect(save).toHaveCount(0);
  // Resized by the user, the figure is drawn again at the new size.
  const grip = (await figure(1).locator(".resize").boundingBox())!;
  await page.mouse.move(grip.x + 8, grip.y + 8);
  await page.mouse.down();
  await page.mouse.move(grip.x + 108, grip.y + 68, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => canvas.evaluate((c) => (c as HTMLCanvasElement).width), { timeout: 20_000 }).toBeGreaterThan(700);
  await expect.poll(() => pixel(2, 2)).toBe("255,255,255");
  // plt.show() returns once the last window is closed.
  await figure(1).locator(".close").click();
  await expect.poll(log, { timeout: 20_000 }).toMatch(/closed/);
  expect(await typeCommand(page, text, "head -c 5 /tmp/saved.svg; echo")).toMatch(/^<\?xml/);
});

test.describe("on a dense screen", () => {
  test.use({ deviceScaleFactor: 2 });
  test("[internet] a matplotlib figure's window is drawn at twice its dpi, its own size on the desktop; the pointer finds the data; savefig is as ever", async ({ page }) => {
    test.skip(!(await online()), "no way out to the internet from here");
    test.setTimeout(600_000);
    page.setDefaultTimeout(30_000);
    await page.goto("/");
    await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 30_000 });
    await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
    const term = page.locator('.window[data-kind="terminal"]').last();
    const text = term.locator(".window-text");
    await expect(text).toHaveText(/\$ $/, { timeout: 20_000 });
    expect(await typeCommand(page, text, "sci-install matplotlib | tail -1", 300_000)).toMatch(/sci-install: \d+ installed/);
    const script = [
      "import matplotlib.pyplot as plt, matplotlib.image as image",
      "fig, ax = plt.subplots()",
      "ax.plot([0, 1], [0, 1], color='red', linewidth=8)",
      "fig.canvas.mpl_connect('button_press_event', lambda e: print('press', round(e.xdata, 1), round(e.ydata, 1), flush=True))",
      "plt.pause(0.1)",
      "fig.savefig('/tmp/dense.png'); print('saved', image.imread('/tmp/dense.png').shape[:2], flush=True)",
      "plt.show()",
    ];
    await typeCommand(page, text, `printf '%s\\n' ${script.map((l) => `"${l}"`).join(" ")} > /tmp/fig.py; python-sci /tmp/fig.py > /tmp/fig.log 2>&1 &`);
    const figure = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator('.title:text-is("Figure 1")') });
    await expect(figure).toBeVisible({ timeout: 120_000 });
    const canvas = figure.locator("canvas");
    // 640 by 480 on the desktop, 1280 by 960 pixels: the line through the Axes' middle is red at twice its place.
    await expect.poll(() => canvas.evaluate((c) => [(c as HTMLCanvasElement).width, (c as HTMLCanvasElement).height, c.clientWidth, c.clientHeight].join()), { timeout: 30_000 }).toBe("1280,960,640,480");
    const pixel = (x: number, y: number) => canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });
    await expect.poll(() => pixel(656, 484), { timeout: 30_000 }).toBe("255,0,0");
    const at = (await canvas.boundingBox())!;
    await page.mouse.click(at.x + 328, at.y + 242);
    const log = async () => { await term.locator(".title").click(); return typeCommand(page, text, "cat /tmp/fig.log"); };
    await expect.poll(log).toMatch(/press 0\.5 0\.5/);
    // (The figure takes the click while plt.pause runs, before it is saved.)
    await expect.poll(log, { timeout: 30_000 }).toContain("saved (480, 640)");
    await term.getByRole("button", { name: "Send to back" }).click();
    await figure.locator(".close").click();
    await expect(figure).toHaveCount(0);
  });
});
