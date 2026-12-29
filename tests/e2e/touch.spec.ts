import { expect, test, type Page } from "@playwright/test";
import { boot, sh, textOf } from "../../packages/test-kit/src/e2e.ts";

// OSSys on a phone (ADR 0168), as Chromium makes believe: a phone's size, and touch as the main pointer. It has no
// on-screen keyboard (the page made shorter stands for one) and sends no contextmenu for a long press (made here).

const SIZE = { width: 360, height: 740 };
// (Playwright makes a phone of Chromium alone.)
test.skip(({ browserName }) => browserName !== "chromium");
test.use({ viewport: SIZE, hasTouch: true, isMobile: true });

/** One finger down at the first place, through the others, and up. */
async function drag(page: Page, places: [x: number, y: number][]) {
  const cdp = await page.context().newCDPSession(page);
  const at = ([x, y]: [number, number]) => [{ x, y }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(places[0]!) });
  for (const place of places.slice(1)) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(place) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}
/** A word as a phone's keyboard composes it: each its letters so far; `end` puts it in place. */
async function compose(page: Page, words: string[], end = true) {
  const cdp = await page.context().newCDPSession(page);
  for (const text of words) {
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Unidentified", code: "", windowsVirtualKeyCode: 229 });
    await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
  }
  if (end) await cdp.send("Input.insertText", { text: words.at(-1)! });
  await cdp.detach();
}
/** A phone's keyboard comes up over the page: less of it is seen, and its own size stays. (0: it goes.) */
const covered = (page: Page, by: number) => page.evaluate((by) => {
  const view = visualViewport!;
  if (by) Object.defineProperty(view, "height", { configurable: true, value: document.documentElement.clientHeight - by });
  else delete (view as { height?: number }).height;
  view.dispatchEvent(new Event("resize"));
}, by);
const keyboardFor = (page: Page) => page.evaluate(() => { const a = document.activeElement; return !!a?.matches("textarea, input") && a.getAttribute("inputmode") !== "none"; });

test("a phone: one window at a time, the switcher, the Terminal with its row of keys, and a finger that scrolls", async ({ page }) => {
  test.setTimeout(90_000);
  await boot(page);
  const desktop = page.locator("#desktop"), room = page.locator("#windows");
  await expect(desktop).toHaveAttribute("data-small", "");
  // A viewer fills the room, with a title bar for a finger.
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').tap();
  const apps = page.locator('.window[data-kind="icons"]').first();
  await expect(apps.locator(".item").first()).toBeVisible();
  expect(await apps.boundingBox()).toEqual(await room.boundingBox());
  expect((await apps.locator(".titlebar").boundingBox())!.height).toBeGreaterThanOrEqual(36);
  await expect(page.locator("#keyrow")).toBeHidden();

  // A drag between its icons that the browser takes leaves nothing behind: no box, nothing chosen, now or at the next move.
  const box = (await apps.locator(".content").boundingBox())!;
  await apps.locator(".content").evaluate((el, at) => {
    const send = (target: EventTarget, type: string, x: number, y: number) => target.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: "touch", isPrimary: true, bubbles: true, clientX: x, clientY: y }));
    send(el, "pointerdown", at.x + 2, at.y + 2);
    send(window, "pointermove", at.x + 200, at.y + 200);
    (window as unknown as { banded: number }).banded = el.querySelectorAll(".rubber-band").length;
    send(window, "pointercancel", at.x + 200, at.y + 200);
    send(window, "pointermove", at.x + 250, at.y + 250);
  }, box);
  expect(await page.evaluate(() => (window as unknown as { banded: number }).banded)).toBe(1);
  await expect(apps.locator(".rubber-band, .item.selected")).toHaveCount(0);

  // The menu by a long press: entries for a finger, and what one leads to opened within it, all on the screen.
  await apps.locator(".item").first().dispatchEvent("contextmenu", { clientX: 300, clientY: 300, button: 2 });
  const menu = page.locator(".menu"), leads = menu.locator(":scope > .entry.leads").first();
  await expect(leads).toBeVisible();
  expect((await leads.boundingBox())!.height).toBeGreaterThanOrEqual(40);
  await leads.tap({ position: { x: 30, y: 15 } });
  await expect(leads.locator(":scope > .menu-panel, :scope > .menu-info")).toBeVisible();
  await expect.poll(async () => { const b = (await menu.boundingBox())!; return b.x >= 0 && b.y >= 0 && b.x + b.width <= SIZE.width && b.y + b.height <= SIZE.height; }).toBe(true);
  // (There is always somewhere beside it to tap it away.)
  await page.touchscreen.tap((await menu.boundingBox())!.x > 24 ? 12 : SIZE.width - 12, 20);
  await expect(menu).toHaveCount(0);

  // The Terminal: fitted to the room, its keyboard only at a tap on its text.
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').tap();
  const term = page.locator('.window[data-kind="terminal"]:not([hidden])');
  await expect(textOf(term)).toHaveText(/\$ $/, { timeout: 20_000 });
  await expect(page.locator("#keyrow")).toBeVisible();
  expect(await term.boundingBox()).toEqual(await room.boundingBox());
  expect(await keyboardFor(page)).toBe(false);
  await term.locator(".content").tap();
  await expect.poll(() => keyboardFor(page)).toBe(true);
  await expect.poll(async () => Number(await sh(page, term, "tput cols"))).toBeLessThan(60);
  // Ctrl-C from the row, the letter as an on-screen keyboard gives it; Up brings the line back.
  await page.keyboard.type("sleep 100");
  await page.keyboard.press("Enter");
  const key = (name: string) => page.locator(`#keyrow [data-key="${name}"]`);
  await key("Control").tap();
  await expect(key("Control")).toHaveAttribute("data-held", "once");
  await compose(page, ["c"], false);
  await expect(textOf(term)).toHaveText(/\^C[^]*\$ $/);
  await expect(key("Control")).toHaveAttribute("data-held", "");
  await key("ArrowUp").tap();
  await expect(textOf(term)).toHaveText(/\$ sleep 100$/);
  expect(await keyboardFor(page)).toBe(true);
  await key("Control").tap();
  await compose(page, ["u"], false);
  await expect(textOf(term)).toHaveText(/\$ $/);
  // Typed as a phone types, each letter is there before its word has ended; a shorter word is Backspaces, another its letters.
  await compose(page, ["e", "ec", "ech"], false);
  await expect(textOf(term)).toHaveText(/\$ ech$/);
  await compose(page, ["ec", "echo"]);
  await page.keyboard.insertText(" ");
  await compose(page, ["w", "wr", "wro", "wrong", "wr", "right"]);
  await expect(textOf(term)).toHaveText(/\$ echo right$/);
  await page.keyboard.press("Enter");
  await expect(textOf(term)).toHaveText(/\nright\n[^]*\$ $/);
  // After Tab the word is another: what is written next is only added.
  await compose(page, ["ech"], false);
  await key("Tab").tap();
  await expect(textOf(term)).toHaveText(/\$ echo $/);
  await compose(page, ["o", "ok"]);
  await expect(textOf(term)).toHaveText(/\$ echo ok$/);
  await page.evaluate(() => document.execCommand("delete"));
  await expect(textOf(term)).toHaveText(/\$ echo o$/);
  await key("Control").tap();
  await compose(page, ["u"], false);
  await expect(textOf(term)).toHaveText(/\$ $/);
  // A finger scrolls it, and what is typed brings it back.
  await sh(page, term, "seq 200");
  const slider = term.locator(".vbar .slider");
  const top = async () => (await slider.boundingBox())!.y;
  const end = await top();
  await drag(page, [[150, 200], [150, 260], [150, 330], [150, 420]]);
  await expect.poll(top).toBeLessThan(end);
  await expect(page.locator(".menu")).toHaveCount(0);

  // The on-screen keyboard up: the bar gives way and the window is fitted above it; put away, it stays away.
  await covered(page, 300);
  await expect(desktop).toHaveAttribute("data-keyboard", "");
  await expect(page.locator("#iconbar")).toBeHidden();
  await expect.poll(async () => { const w = (await term.boundingBox())!, k = (await page.locator("#keyrow").boundingBox())!; return [Math.round(w.y + w.height - k.y), Math.round(k.y + k.height)]; }).toEqual([0, 440]);
  await covered(page, 0);
  await expect(page.locator("#iconbar")).toBeVisible();
  await expect.poll(() => keyboardFor(page)).toBe(false);

  // The switcher by the title bar's tool: another window at a tap, and one closed from the list.
  await term.locator(".titlebar .windows").tap();
  const rows = page.locator("#switcher .switch-row");
  await expect(rows).toHaveCount(2);
  await rows.nth(1).tap();
  await expect(page.locator("#switcher")).toHaveCount(0);
  await expect(apps).toHaveClass(/focused/);
  await expect(page.locator("#keyrow")).toBeHidden();
  await apps.locator(".titlebar .windows").tap();
  await rows.nth(1).locator(".switch-close").tap();
  await expect(term).toHaveCount(0);
  await expect(rows).toHaveCount(1);
});
