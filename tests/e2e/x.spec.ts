import { expect, test, type Locator, type Page } from "@playwright/test";
import { typeCommand } from "./shell";
import { copyOutside } from "@ossys/test-kit/e2e";

// X on the desktop. Rootless: X programs started in a
// Terminal with no xstart (the X service starts on the first connection) are desktop windows of their own;
// keys typed into one reach it; its close tool asks it to close; moving one moves it in X. Rooted:
// xstart -rooted starts the X server Xossys in one window of
// the desktop, with twm and xterm in it; xclock joins them. The window's canvas shows the X screen (a pixel
// surface), keys typed into it reach the shell in xterm, twm moves a window by its title bar, and closing the
// window ends the server. Needs the X ports in the image (toolchains/ports/xossys).

const windows = (page: Page) => page.locator(".window");
const textOf = (win: Locator) => win.locator(".window-text");
const sh = (page: Page, win: Locator, line: string) => typeCommand(page, textOf(win), line, 30_000);

async function boot(page: Page) {
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Terminal"]')).toBeVisible();
}

async function openTerminal(page: Page): Promise<Locator> {
  const before = await windows(page).count();
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  await expect(windows(page)).toHaveCount(before + 1);
  const win = windows(page).nth(before);
  await expect(textOf(win)).toHaveText(/\$ $/, { timeout: 20_000 });
  return win;
}

/** Types into the X window as keys of a US keyboard, Shift held for capitals and the signs above digits
    (an X server reads keys, not characters: Playwright's type() sends ":" without Shift). */
async function typeKeys(page: Page, text: string) {
  const shifted: Record<string, string> = { ":": "Semicolon", "$": "Digit4", ">": "Period", "_": "Minus" };
  for (const ch of text) {
    const upper = /[A-Z]/.test(ch);
    if (upper || shifted[ch]) {
      await page.keyboard.down("Shift");
      await page.keyboard.press(upper ? `Key${ch}` : shifted[ch]!);
      await page.keyboard.up("Shift");
    } else await page.keyboard.press(ch === " " ? "Space" : ch === "\n" ? "Enter" : ch);
  }
}

/** Drags a window by its title bar. */
async function moveBy(page: Page, win: Locator, dx: number, dy: number) {
  const title = (await win.locator(".titlebar .title").boundingBox())!;
  await page.mouse.move(title.x + 30, title.y + 10);
  await page.mouse.down();
  await page.mouse.move(title.x + 30 + dx, title.y + 10 + dy, { steps: 4 });
  await page.mouse.up();
}

/** A client window's place on the X screen, from xwininfo. */
async function place(page: Page, term: Locator, name: string): Promise<{ x: number; y: number }> {
  const out = await sh(page, term, `xwininfo -name ${name} | grep Absolute`);
  const x = /upper-left X: *(-?\d+)/.exec(out), y = /upper-left Y: *(-?\d+)/.exec(out);
  if (!x || !y) throw new Error(`xwininfo said: ${out}`);
  return { x: Number(x[1]), y: Number(y[1]) };
}

test("rootless X: xclock and xterm typed in a Terminal are desktop windows; typing, moving, the close tool", async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await boot(page);
  const term = await openTerminal(page);
  const termAt = (await term.boundingBox())!;
  await moveBy(page, term, 10 - termAt.x, 60 - termAt.y);
  // No xstart: DISPLAY is :0 already, and the first connection starts the X service.
  await sh(page, term, "xclock -geometry 120x120+900+60 -update 1 >/tmp/xc 2>&1 &");
  const clock = windows(page).filter({ has: page.locator('.title:text-is("xclock")') });
  await expect(clock).toBeVisible({ timeout: 90_000 });
  // (A new window has the keyboard, as on the desktop any new window does: the Terminal takes it back.)
  await term.locator(".titlebar .title").click();
  await sh(page, term, "xterm -geometry 40x6+900+320 -title xt -e /bin/bash --norc >/tmp/xt 2>&1 &");
  const xt = windows(page).filter({ has: page.locator('.title:text-is("xt")') });
  await expect(xt).toBeVisible({ timeout: 60_000 });
  await term.locator(".titlebar .title").click();
  await expect(windows(page).filter({ has: page.locator('.title:text-matches("^X display")') })).toHaveCount(0);
  // Each is drawn into a canvas of its own size, where the client put it.
  const room = (await page.locator("#windows").boundingBox())!;
  const clockCanvas = clock.locator("canvas");
  await expect.poll(() => clockCanvas.evaluate((c) => (c as HTMLCanvasElement).width)).toBe(120);
  const at = (await clockCanvas.boundingBox())!;
  expect(Math.abs(at.x - room.x - 900)).toBeLessThan(2);
  expect(Math.abs(at.y - room.y - 60)).toBeLessThan(2);
  await expect.poll(() => clockCanvas.evaluate((c) => {
    const d = (c as HTMLCanvasElement).getContext("2d")!.getImageData(0, 0, 120, 120).data;
    // (Its face: dark marks on its white.)
    let dark = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i]! + d[i + 1]! + d[i + 2]! < 200) dark++;
    return dark;
  }), { timeout: 30_000 }).toBeGreaterThan(50);

  // Keys typed into xterm's window reach the shell in it.
  await expect.poll(() => sh(page, term, "xwininfo -name xt | grep -c IsViewable"), { timeout: 60_000 }).toBe("1\n");
  const xtCanvas = xt.locator("canvas");
  const box = (await xtCanvas.boundingBox())!;
  await page.mouse.click(box.x + 40, box.y + 30);
  // X's cursors are the desktop's pointers: xterm's I-beam is "text", and over xclock (the root's cursor) the desktop's own.
  const cursor = (c: typeof xtCanvas) => c.evaluate((e) => (e as HTMLElement).style.cursor);
  await expect.poll(() => cursor(xtCanvas), { timeout: 10_000 }).toBe("text");
  await page.mouse.move(at.x + 60, at.y + 60);
  await page.mouse.move(at.x + 62, at.y + 61);
  await expect.poll(() => cursor(clockCanvas), { timeout: 10_000 }).toBe("");
  await page.mouse.click(box.x + 40, box.y + 30);
  await typeKeys(page, "echo Rootless:$DISPLAY >/tmp/fromx\n");
  await term.locator(".titlebar .title").click();
  await expect.poll(() => sh(page, term, "cat /tmp/fromx 2>&1"), { timeout: 20_000 }).toBe("Rootless::0\n");

  // Moving xterm's desktop window moves the X window.
  const before = await place(page, term, "xt");
  await moveBy(page, xt, -200, 100);
  await term.locator(".titlebar .title").click();
  await expect.poll(async () => (await place(page, term, "xt")).x, { timeout: 20_000 }).toBeLessThan(before.x - 150);
  expect((await place(page, term, "xt")).y).toBeGreaterThan(before.y + 50);

  // The browser's window is resized: X's root is the desktop, and follows it.
  const dims = () => sh(page, term, "xdpyinfo | sed -n 's/^ *dimensions: *\\([0-9x]*\\) pixels.*/\\1/p'");
  expect(await dims()).toMatch(/^1600x\d+\n$/);
  await page.setViewportSize({ width: 1300, height: 900 });
  await expect.poll(dims, { timeout: 20_000 }).toMatch(/^1300x\d+\n$/);
  await page.setViewportSize({ width: 1600, height: 1000 });

  // xclock's close tool asks it to close (WM_DELETE_WINDOW): it goes, and the program ends.
  await clock.locator(".titlebar .close").click();
  await expect(clock).toHaveCount(0, { timeout: 20_000 });
  await term.locator(".titlebar .title").click();
  await expect.poll(() => sh(page, term, "jobs | grep -c xclock"), { timeout: 20_000 }).toBe("0\n");
  // nxproxy, for x2go, is in the image and found by name.
  expect(await sh(page, term, "nxproxy -v")).toBe("NXPROXY - Version 3.5.99.27\n");
});

test("rootless X: the clipboard is the desktop's: pasted in xterm, and xterm's selection copied out", async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await boot(page);
  const term = await openTerminal(page);
  const termAt = (await term.boundingBox())!;
  await moveBy(page, term, 10 - termAt.x, 60 - termAt.y);
  await sh(page, term, "xterm -geometry 40x6+900+320 -title xc -xrm 'XTerm*selectToClipboard: true' -e /bin/bash --norc >/tmp/xt 2>&1 &");
  const xt = windows(page).filter({ has: page.locator('.title:text-is("xc")') });
  await expect(xt).toBeVisible({ timeout: 90_000 });
  await term.locator(".titlebar .title").click();
  await expect.poll(() => sh(page, term, "xwininfo -name xc | grep -c IsViewable"), { timeout: 60_000 }).toBe("1\n");

  // Copied on the desktop (by another program here), then pasted in xterm with the middle button (PRIMARY) and
  // run with Enter. (The paste is a round trip through the server: tried again until it has come, and the text
  // ends with ";" so that pastes arriving together still make one command line.)
  await sh(page, term, `python -c "from ossys import wimp; wimp.set_clipboard('echo From-the-desktop >/tmp/pasted; ')"`);
  const canvas = xt.locator("canvas");
  const box = (await canvas.boundingBox())!;
  await expect.poll(async () => {
    // (The window is given the keyboard first: a press of the menu button on a window behind brings it forward.)
    await page.mouse.click(box.x + 40, box.y + 30);
    await page.waitForTimeout(300);
    await page.mouse.click(box.x + 40, box.y + 30, { button: "middle" });
    await page.waitForTimeout(1000);
    await typeKeys(page, "\n");
    await term.locator(".titlebar .title").click();
    return sh(page, term, "cat /tmp/pasted 2>&1");
  }, { timeout: 40_000 }).toBe("From-the-desktop\n");

  // Copied outside OSSys, and pasted by the key: the page hears of the text only then, and the X server's clipboard has
  // it before xterm has the key (once is enough).
  await copyOutside(page, "echo From-outside >/tmp/pasted; ");
  await page.mouse.click(box.x + 40, box.y + 30);
  await page.keyboard.press("Shift+Insert");
  await page.waitForTimeout(1000);
  await typeKeys(page, "\n");
  await term.locator(".titlebar .title").click();
  await expect.poll(() => sh(page, term, "cat /tmp/pasted 2>&1"), { timeout: 10_000 }).toBe("From-outside\n");

  // A word double-clicked in xterm (its selection, CLIPBOARD here) is on the desktop's clipboard. xterm's
  // font is 6 by 13 with a border of 2: after Ctrl-L the echoed word is the second line, from the left.
  await page.mouse.click(box.x + 40, box.y + 30);
  await page.keyboard.press("Control+l");
  await typeKeys(page, "echo XSAYSHI\n");
  await page.waitForTimeout(500);
  await page.mouse.dblclick(box.x + 2 + 6 * 3, box.y + 2 + 13 + 6);
  await term.locator(".titlebar .title").click();
  await expect.poll(() => sh(page, term, `python -c "from ossys import wimp; print(wimp.get_clipboard())"`), { timeout: 20_000 }).toBe("XSAYSHI\n");
});

test("X on the desktop: xstart -rooted, twm, xterm and xclock in a window; typing, dragging, closing", async ({ page }, info) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await boot(page);
  const term = await openTerminal(page);
  await sh(page, term, "export DISPLAY=:1 XSTART_DISPLAY=:1 XOSSYS_STATS=1 XSTART_SERVER_ARGS='-screen 640x480'");
  await sh(page, term, "xstart -rooted xterm -geometry 50x8+10+40 -title term >/tmp/xs 2>&1 &");
  const x = windows(page).filter({ has: page.locator('.title:text-is("X display :1")') });
  await expect(x).toBeVisible({ timeout: 60_000 });
  const canvas = x.locator("canvas");
  await expect.poll(() => canvas.evaluate((c) => (c as HTMLCanvasElement).width)).toBe(640);
  // Side by side: the Terminal on the left, the X screen on the right. The X window has the keyboard
  // as it opens: the Terminal takes it back for typing commands.
  const xAt = (await x.boundingBox())!;
  await moveBy(page, x, 780 - xAt.x, 60 - xAt.y);
  const termAt = (await term.boundingBox())!;
  await moveBy(page, term, 10 - termAt.x, 60 - termAt.y);
  await term.locator(".titlebar .title").click();
  const pixel = (px: number, py: number) => canvas.evaluate((c, at) => {
    const d = (c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data;
    return (d[0]! << 16) | (d[1]! << 8) | d[2]!;
  }, { x: px, y: py });
  /** How many different colours a rectangle of the canvas has. */
  const colours = (px: number, py: number, w: number, h: number) => canvas.evaluate((c, r) => {
    const d = (c as HTMLCanvasElement).getContext("2d")!.getImageData(r.x, r.y, r.w, r.h).data;
    const seen = new Set<number>();
    for (let i = 0; i < d.length; i += 4) seen.add((d[i]! << 16) | (d[i + 1]! << 8) | d[i + 2]!);
    return seen.size;
  }, { x: px, y: py, w, h });

  // The server is up when its root has been painted and xterm is mapped.
  await expect.poll(() => sh(page, term, "xwininfo -name term | grep -c IsViewable"), { timeout: 60_000 }).toBe("1\n");
  await sh(page, term, "xsetroot -solid '#336699'");
  await sh(page, term, "xclock -geometry 120x120+480+40 -update 1 >/tmp/xc 2>&1 &");
  await expect.poll(() => pixel(630, 470), { timeout: 30_000 }).toBe(0x336699);
  await expect.poll(() => sh(page, term, "xwininfo -name xclock | grep -c IsViewable"), { timeout: 60_000 }).toBe("1\n");
  await expect.poll(() => colours(480, 40, 120, 120), { timeout: 30_000 }).toBeGreaterThan(2);
  const xterm = await place(page, term, "term");
  const clock = await place(page, term, "xclock");

  // Keys typed into the window reach the shell in xterm (focus follows the pointer under twm).
  await x.locator(".titlebar .title").click();
  const at = (await canvas.boundingBox())!;
  await page.mouse.move(at.x + xterm.x + 40, at.y + xterm.y + 30);
  await page.mouse.click(at.x + xterm.x + 40, at.y + xterm.y + 30);
  await typeKeys(page, "echo Typed:$DISPLAY >/tmp/fromx\n");

  // twm moves xclock by its title bar (just above the client window), as a hand does it: the button is let go once
  // twm's outline of the window is seen where it is going. twm follows the pointer only from when it has taken the
  // press and grabbed the pointer (X sends the movements before that to no one), several round trips after the
  // press and behind whatever it had still to handle; on a loaded machine that took from a tenth of a second to
  // more than two in Firefox, longer than a drag made at once lasts. Until the outline's left side (60 to the left
  // of the window's, on the plain root) shows, the pointer is moved again.
  const to = { x: at.x + clock.x - 30, y: at.y + clock.y + 32 };
  await page.mouse.move(at.x + clock.x + 30, at.y + clock.y - 8);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await expect.poll(async () => {
    await page.mouse.move(to.x + 1, to.y);
    await page.mouse.move(to.x, to.y);
    return colours(clock.x - 68, clock.y + 60, 16, 60);
  }, { timeout: 30_000 }).toBeGreaterThan(1);
  await page.mouse.up();

  await term.locator(".titlebar .title").click();
  await expect.poll(() => sh(page, term, "cat /tmp/fromx 2>&1"), { timeout: 20_000 }).toBe("Typed::1\n");
  await expect.poll(async () => (await place(page, term, "xclock")).x, { timeout: 20_000 }).toBeLessThan(clock.x - 40);
  const moved = await place(page, term, "xclock");
  expect(moved.y).toBeGreaterThan(clock.y + 25);

  // Figures, once: X round trips and full-window fills from a client, and what the page took.
  // (The server says every two seconds how many presents it made and the page took: during three seconds
  // of filling, one such line at least is all filling.)
  const perf = await sh(page, term, "/bin/posix/xperf 3; tail -n 3 /tmp/Xossys.1.log");
  console.log(`[${info.project.name}] ${perf.trim().split("\n").join(" | ")}`);
  expect(perf).toContain("xperf done");

  // Closing the window ends the server, and xstart with it (which takes away the lock it wrote).
  await sh(page, term, "server=$(tr -d ' ' < /tmp/.X1-lock)");
  await x.locator(".titlebar .title").click();
  await x.locator(".close").click();
  await expect(x).toHaveCount(0);
  await term.locator(".titlebar .title").click();
  await expect.poll(() => sh(page, term, "kill -0 $server 2>/dev/null && echo running || echo ended"), { timeout: 20_000 }).toBe("ended\n");
  await expect.poll(() => sh(page, term, "jobs | grep -c xstart"), { timeout: 20_000 }).toBe("0\n");
});
