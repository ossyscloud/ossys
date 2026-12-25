import { mkdirSync, writeFileSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";

// The browser half of the performance baseline: boot to the desktop in
// Classic and Modern (the release build, as a site serves it: the dev server hands out every source file on its
// own, so there boot grew with the count of files, which no user meets), a Terminal to its prompt, a key to its echo, a viewer of 1,000 files,
// dragging a window while a program computes, and a compute check. Several runs of each; the
// medians and spread go to .cache/bench/browser-<browser>.json.
//   pnpm bench browser          (both browsers, one after the other)
const RUNS = Number(process.env.BENCH_RUNS ?? 5);
/** Where the release build is served (scripts/bench.sh builds it; the configuration starts the server). */
const RELEASE = "http://localhost:4173";
const figures: { name: string; unit: string; values: number[]; note?: string }[] = [];
const add = (name: string, unit: string, values: number[], note?: string) => figures.push({ name, unit, values, note });

const windows = (page: Page) => page.locator(".window:not([hidden])");
const textOf = (win: Locator) => win.locator(".window-text");
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name}$`) }) });
const median = (v: number[]) => { const a = [...v].sort((x, y) => x - y); return a.length % 2 ? a[(a.length - 1) / 2]! : (a[a.length / 2 - 1]! + a[a.length / 2]!) / 2; };

/** Loads the page and returns when (ms since navigation began) the desktop and the Terminal icon were up. */
async function boot(page: Page, style?: "Modern"): Promise<{ desktop: number; ok: number }> {
  if (style) await page.addInitScript((s) => { localStorage.setItem("ossys-options", JSON.stringify([["desktop.style", s]])); }, style);
  await page.addInitScript(() => {
    const w = window as unknown as { __t: Record<string, number> };
    w.__t = {};
    new MutationObserver(() => {
      const b = document.body;
      if (!b) return;
      if (b.dataset.boot === "ok" && !w.__t.ok) w.__t.ok = performance.now();
      if (b.dataset.view === "desktop" && !w.__t.desktop && document.querySelector('#iconbar .icon[data-icon-name="Terminal"]')) w.__t.desktop = performance.now();
    }).observe(document, { subtree: true, attributes: true, childList: true });
  });
  // (A browser that has seen the Welcome window, as every start but a browser's first is: opening after a Terminal, it
  // took the keyboard from the commands typed here, and its start was in the boot figures.)
  // (And one that last ran as the dev server's user, as a browser does after its first start: account.ts.)
  await page.addInitScript(() => { localStorage.setItem("ossys-welcome", "seen"); localStorage.setItem("ossys-account", "user:1000"); });
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 120_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Terminal"]')).toBeVisible();
  await page.waitForFunction(() => (window as unknown as { __t: Record<string, number> }).__t.desktop > 0);
  return page.evaluate(() => (window as unknown as { __t: { desktop: number; ok: number } }).__t);
}

async function openTerminal(page: Page): Promise<{ win: Locator; ms: number }> {
  const before = await windows(page).count();
  const t0 = await page.evaluate(() => performance.now());
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  await expect(windows(page)).toHaveCount(before + 1);
  const win = windows(page).nth(before);
  await expect(textOf(win)).toHaveText(/\$ $/, { timeout: 60_000 });
  const t1 = await page.evaluate(() => performance.now());
  return { win, ms: t1 - t0 };
}

let marks = 0;
/**
 * Types a command and waits for the prompt after it; returns what was on the screen up to the end
 * of its output. (The screen is mirrored as text, which scrolls, so the end is found by a marker
 * the shell prints by arithmetic, so that it differs from what was typed, and that is new each time.)
 */
async function sh(page: Page, win: Locator, line: string, timeout = 240_000): Promise<string> {
  const k = ++marks;
  const mark = `\n__d${k + 1}__\n`;
  await page.keyboard.type(`${line}${line.trimEnd().endsWith("&") ? " " : "; "}echo __d$((1+${k}))__`);
  await page.keyboard.press("Enter");
  await expect(async () => {
    const text = (await textOf(win).textContent()) ?? "";
    const at = text.lastIndexOf(mark);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(text.slice(at + mark.length)).toMatch(/^[^\n]*\$ $/);
  }).toPass({ timeout }).catch(async (e: unknown) => {
    // (Says what the Terminal showed, so a command that never ended can be told from a screen misread.)
    throw new Error(`${String(e)}\nThe Terminal's last text: ${JSON.stringify(((await textOf(win).textContent()) ?? "").slice(-600))}`);
  });
  const now = (await textOf(win).textContent()) ?? "";
  return now.slice(0, now.lastIndexOf(mark) + 1);
}

// eslint-disable-next-line no-empty-pattern
test.afterAll(async ({}, info) => {
  mkdirSync(".cache/bench", { recursive: true });
  const out = figures.map((f) => ({ ...f, median: median(f.values), min: Math.min(...f.values), max: Math.max(...f.values) }));
  writeFileSync(`.cache/bench/browser-${info.project.name}.json`, JSON.stringify({ date: new Date().toISOString(), runs: RUNS, figures: out }, null, 1));
  for (const f of out) console.log(`${f.name.padEnd(36)} median ${f.median.toFixed(1).padStart(8)} min ${f.min.toFixed(1).padStart(8)} max ${f.max.toFixed(1).padStart(8)} ${f.unit}`);
});

test("boot to the desktop, Classic and Modern", async ({ browser }) => {
  for (const style of [undefined, "Modern"] as const) {
    const desktop: number[] = [], ok: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const page = await (await browser.newContext({ baseURL: RELEASE })).newPage();
      const t = await boot(page, style);
      desktop.push(t.desktop); ok.push(t.ok);
      await page.context().close();
    }
    add(`boot.${style ?? "Classic"}.to-desktop`, "ms", desktop, "navigation to the icon bar showing; a fresh browser context each time (no page cache), against the release build served locally");
    add(`boot.${style ?? "Classic"}.to-boot-ok`, "ms", ok);
  }
});

/** How long after the desktop the Terminal figures begin: boot's tail and the warm-up (/sys/warm) are over by then. */
const SETTLE_MS = 5000;

test("a Terminal's first open in a session", async ({ browser }) => {
  const cold: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const page = await (await browser.newContext()).newPage();
    await boot(page);
    await page.waitForTimeout(SETTLE_MS);
    cold.push((await openTerminal(page)).ms);
    await page.context().close();
  }
  add("terminal.first-open-to-prompt", "ms", cold, "the first Terminal of a session (bash fetched and compiled), clicked 5 s after the desktop; a fresh browser context each time");
});

test("a Terminal, a key, and a viewer of 1,000 files", async ({ page }) => {
  await boot(page);
  // The figure is for a settled system: not the tail of boot, not the warm-up, and not the first
  // start of bash in the session, which is its own figure above.
  await page.waitForTimeout(SETTLE_MS);
  await (await openTerminal(page)).win.locator(".close").click();
  await page.waitForTimeout(1000);
  const opens: number[] = [];
  let win: Locator | null = null;
  for (let i = 0; i < RUNS; i++) {
    const r = await openTerminal(page);
    opens.push(r.ms);
    if (i < RUNS - 1) await r.win.locator(".close").click();
    else win = r.win;
  }
  add("terminal.open-to-prompt", "ms", opens, "icon clicked to the shell prompt on screen, on a settled system (from 6 s after the desktop, bash already run once)");
  await win!.locator(".content").click();

  // Keystroke to echo: from the keydown event to the mirror of the screen changing.
  await page.evaluate(() => {
    const w = window as unknown as { __key: number[]; __down: number };
    w.__key = [];
    document.addEventListener("keydown", () => { w.__down = performance.now(); }, true);
    new MutationObserver(() => { if (w.__down) { w.__key.push(performance.now() - w.__down); w.__down = 0; } }).observe(document.querySelector('.window[data-kind="terminal"]:not([hidden]) .window-text')!, { subtree: true, childList: true, characterData: true });
  });
  for (let i = 0; i < 30; i++) { await page.keyboard.type("x"); await page.waitForTimeout(80); }
  const keys = (await page.evaluate(() => (window as unknown as { __key: number[] }).__key)).slice(2);
  add("terminal.key-to-echo", "ms", keys, "keydown to the terminal's text mirror changing, 28 keys");
  await page.keyboard.press("Control+u");

  // A directory of 1,000 files, made in /home, shown by the Filer.
  await sh(page, win!, "mkdir /home/many; cd /home/many; for i in $(seq 1 1000); do : > file$i; done; cd /", 300_000);
  const viewer = page.locator('.window[data-kind="icons"]');
  const shows: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = await page.evaluate(() => performance.now());
    if (process.env.BENCH_DEBUG) console.log("filer run", i, "viewers open:", await viewer.count());
    await page.locator('#iconbar .icon[data-icon-name="Files"]').click({ button: "right" });
    await page.locator('.menu .entry[data-text="Open root"]').click();
    // A viewer is found by its path, the window's help (its title is only the directory's own name).
    const root = page.locator('.window[data-kind="icons"][data-help="/"]');
    await expect(root).toHaveCount(1, { timeout: 30_000 });
    await item(root, "home").dblclick();
    const home = page.locator('.window[data-kind="icons"][data-help="/home"]');
    await item(home, "many").dblclick({ timeout: 30_000 });
    const many = page.locator('.window[data-kind="icons"][data-help="/home/many"]');
    if (process.env.BENCH_DEBUG) console.log("  at many");
    await expect(many.locator(".item")).toHaveCount(1000, { timeout: 60_000 });
    shows.push((await page.evaluate(() => performance.now())) - t0);
    for (let n = await viewer.count(), guard = 0; n > 0 && guard < 20; n = await viewer.count(), guard++) await viewer.last().locator(".close").click({ timeout: 10_000 });
  }
  add("filer.open-1000-files", "ms", shows, "from opening the root to 1,000 icons in the window (two double-clicks included)");
});

test("dragging a window while a program computes, and a compute check", async ({ page }) => {
  await boot(page);
  const { win } = await openTerminal(page);
  await win.locator(".content").click();

  // The compute check: sum(range(10**7)) in Python.
  const wall: number[] = [];
  await sh(page, win, "python -c pass");
  for (let i = 0; i < Math.min(RUNS, 3); i++) {
    const out = await sh(page, win, "TIMEFORMAT=%R; time python -c 'print(sum(range(10**7)))'");
    const seconds = [...out.matchAll(/^(\d+\.\d+)\s*$/gm)].pop()?.[1];
    if (!seconds) throw new Error(`no time in: ${out.slice(-300)}`);
    wall.push(Number(seconds) * 1000);
  }
  add("python.sum-range-1e7", "ms", wall, "`time python -c 'print(sum(range(10**7)))'` in a Terminal (bash's own timer)");

  // Frame times while dragging the Terminal's title bar, idle and then with a loop running.
  const drag = async () => {
    await page.evaluate(() => {
      const w = window as unknown as { __frames: number[]; __stop: boolean };
      w.__frames = []; w.__stop = false;
      let last = performance.now();
      const tick = (t: number) => { w.__frames.push(t - last); last = t; if (!w.__stop) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    });
    const bar = (await win.locator(".titlebar .title").boundingBox())!;
    await page.mouse.move(bar.x + 40, bar.y + 8);
    await page.mouse.down();
    for (let i = 0; i < 60; i++) { await page.mouse.move(bar.x + 40 + (i % 30) * 10, bar.y + 8 + (i % 20) * 6); await page.waitForTimeout(8); }
    await page.mouse.up();
    return page.evaluate(() => { const w = window as unknown as { __frames: number[]; __stop: boolean }; w.__stop = true; return w.__frames.slice(1); });
  };
  const pct = (v: number[], p: number) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * p))]!;
  for (const [label, setup] of [["idle", ""], ["computing", "python -c 'while 1: pass' &"]] as const) {
    if (setup) { await page.keyboard.type(setup); await page.keyboard.press("Enter"); await page.waitForTimeout(1500); }
    const med: number[] = [], p95: number[] = [], max: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const frames = await drag();
      med.push(pct(frames, 0.5)); p95.push(pct(frames, 0.95)); max.push(Math.max(...frames));
    }
    add(`drag.${label}.frame-median`, "ms", med, "requestAnimationFrame delta while a scripted drag runs (a display at 60 Hz gives 16.7)");
    add(`drag.${label}.frame-p95`, "ms", p95);
    add(`drag.${label}.frame-max`, "ms", max);
  }
  await page.keyboard.type("kill %1");
  await page.keyboard.press("Enter");
});
