import { expect, test, type Page } from "@playwright/test";
import { FakeDropbox } from "../../packages/modules/test/fake-dropbox.ts";
import { boot, sh, textOf } from "../../packages/test-kit/src/e2e.ts";

// OSSys on a phone (ADR 0168), as Chromium makes believe: a phone's size, and touch as the main pointer. It has no
// on-screen keyboard (the page made shorter stands for one) and sends no contextmenu for a long press (made here).

const SIZE = { width: 360, height: 740 };
// (Playwright makes a phone of Chromium alone.)
test.skip(({ browserName }) => browserName !== "chromium");
test.use({ viewport: SIZE, hasTouch: true, isMobile: true });

type Place = [x: number, y: number];
/** One finger down at the first place, held there so long, through the others, and up. */
async function drag(page: Page, places: Place[], hold = 0) {
  const cdp = await page.context().newCDPSession(page);
  const at = ([x, y]: [number, number]) => [{ x, y }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(places[0]!) });
  if (hold) await page.waitForTimeout(hold);
  for (const place of places.slice(1)) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(place) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}
/** From one place to another in ten steps. */
const along = ([ax, ay]: Place, [bx, by]: Place): Place[] => Array.from({ length: 11 }, (_, i) => [ax + (bx - ax) * i / 10, ay + (by - ay) * i / 10]);
const HELD = 700;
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
  // The keys of a keyboard's second page come in the arrows' places, each wide enough for a finger, and go again.
  const swap = page.locator("#keyrow [data-swap]"), widths = () => page.locator("#keyrow button:visible").evaluateAll((keys) => keys.map((k) => k.getBoundingClientRect().width));
  expect(Math.min(...await widths())).toBeGreaterThanOrEqual(42);
  await expect(key("|")).toBeHidden();
  await swap.tap();
  await expect(key("ArrowUp")).toBeHidden();
  expect(await widths()).toHaveLength(7);
  for (const name of ["-", "/", "|"]) await key(name).tap();
  await expect(textOf(term)).toHaveText(/\$ -\/\|$/);
  await key("Control").tap();
  await compose(page, ["u"], false);
  await swap.tap();
  await expect(key("ArrowUp")).toBeVisible();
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

test("a finger's holds and drags: files moved, text selected, menus, and what a drawn window and an X window hear", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').tap();
  const term = page.locator('.window[data-kind="terminal"]:not([hidden])');
  await expect(textOf(term)).toHaveText(/\$ $/, { timeout: 20_000 });
  await term.locator(".content").tap();
  await sh(page, term, "mkdir -p ~/held/dir; cd ~/held; touch a; for i in $(seq 60); do echo > f$i; done; printf 'hello wide world\\nsecond line\\n' > words; echo ok");
  // (What Configure shows of the question before leaving, never set: it is asked, as a finger has pressed.)
  expect(await sh(page, term, "python3 -c 'import ossys.wimp as w; print(w.get_option(\"theme.ask-leaving\"))'")).toMatch(/^on\s*$/);
  await sh(page, term, "filer open ~/held; echo ok");
  const viewer = page.locator('.window[data-kind="icons"]'), content = viewer.locator(".content"), menu = page.locator(".menu");
  const item = (name: string) => viewer.locator(".item").filter({ has: page.locator(`span:text-is("${name}")`) });
  const middle = async (of: ReturnType<typeof item>): Promise<Place> => { const b = (await of.boundingBox())!; return [b.x + b.width / 2, b.y + b.height / 2]; };
  await expect(item("a")).toBeVisible();

  // A drag at once is the browser's: it scrolls, and leaves nothing chosen and nothing drawn.
  await drag(page, along([150, 480], [150, 220]));
  await expect.poll(() => content.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
  await expect(viewer.locator(".rubber-band, .item.selected")).toHaveCount(0);
  // (The browser's fling goes on for a while.)
  await expect.poll(() => content.evaluate(async (el) => { el.scrollTop = 0; await new Promise((r) => setTimeout(r, 200)); return el.scrollTop; })).toBe(0);
  // Held first, it moves a file into a directory; and held and lifted, it has the menu, which lifting does not choose from.
  await drag(page, along(await middle(item("a")), await middle(item("dir"))), HELD);
  await expect(item("a")).toHaveCount(0);
  await expect(menu).toHaveCount(0);
  await drag(page, [await middle(item("dir"))], HELD);
  await expect(menu).toBeVisible();
  await expect(item("dir")).toHaveClass(/selected/);
  await page.touchscreen.tap(SIZE.width - 4, 60);
  await expect(menu).toHaveCount(0);

  // Edit: the word held is selected, for the menu; dragged on, more is.
  await item("words").scrollIntoViewIfNeeded();
  await item("words").dblclick();
  const area = page.locator('.window[data-kind="text"] textarea').first();
  await expect(area).toHaveValue(/second line/);
  const text = (await area.boundingBox())!, chosen = () => area.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd));
  await drag(page, [[text.x + 60, text.y + 10]], HELD);
  await expect.poll(chosen).toBe("wide");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await drag(page, along([text.x + 60, text.y + 10], [text.x + 120, text.y + 10]), HELD);
  await expect.poll(chosen).toMatch(/^wide wor/);
  await expect(menu).toHaveCount(0);

  // An X window hears a mouse: a click as the finger lifts, the menu button for a hold, the wheel for a drag, and a drag for one
  // held first; two taps near each other are in one place; with Direct touch a drag is a drag.
  const toTerminal = async () => {
    await page.locator(".window.focused .titlebar .windows").tap();
    await page.locator("#switcher .switch-row", { hasText: "Terminal" }).tap();
    await term.locator(".content").tap();
  };
  await toTerminal();
  await page.keyboard.type("xev -event button -event mouse > ~/heard 2>&1 &");
  await page.keyboard.press("Enter");
  const x = page.locator('.window[data-kind="canvas"]').last();
  await expect(x).toBeVisible({ timeout: 60_000 });
  await expect(x).toHaveClass(/focused/);
  await drag(page, [[60, 100]]);
  await drag(page, [[60, 160]], HELD);
  await drag(page, along([100, 500], [100, 250]));
  await drag(page, along([100, 300], [150, 300]), HELD);
  await drag(page, [[100, 400]]);
  await drag(page, [[112, 408]]);
  await x.locator(".direct").tap();
  await drag(page, along([200, 300], [200, 500]));
  await toTerminal();
  expect((await sh(page, term, "grep -A2 ^ButtonPress ~/heard | grep -o 'button .' | cut -c8 | tr -d '\\n' | tr -s 5; echo")).trim()).toBe("1351111");
  // Direct touch is remembered by the program's name, for its next window; and so is its being turned off.
  const kept = () => page.evaluate(() => localStorage.getItem("ossys-direct-touch"));
  expect(await kept()).toBe('["xev"]');
  await sh(page, term, "kill %1; wait; echo ok");
  await page.keyboard.type("xev > /dev/null 2>&1 &");
  await page.keyboard.press("Enter");
  await expect(x.locator(".direct")).toHaveAttribute("aria-pressed", "true", { timeout: 60_000 });
  await x.locator(".direct").tap();
  expect(await kept()).toBeNull();
});

test("a flick in a drawn window goes on after the finger, until it slows, a touch stops it, or the page is hidden", async ({ page }) => {
  test.setTimeout(90_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').tap();
  const term = page.locator('.window[data-kind="terminal"]:not([hidden])');
  await expect(textOf(term)).toHaveText(/\$ $/, { timeout: 20_000 });
  await term.locator(".content").tap();
  // (Its title: how far the wheel has gone, in notches, how many presses came, and where the pointer was at the last of the wheel. It draws a tenth of a second for each piece.)
  const program = `import time, ossys.wimp as w
win = w.create_canvas("0 0 0", 300, 300)
win.set_input(True, True)
s = w.Surface(win, 300, 300)
far = presses = at = y = 0
while True:
    seen = w.poll_input()
    for e in seen:
        if e["kind"] == "pointer-move": at = e["y"]
        if e["kind"] == "wheel": y = at
    far -= sum(e["dy"] for e in seen if e["kind"] == "wheel")
    presses += sum(e["kind"] == "pointer-down" for e in seen)
    if any(e["kind"] == "wheel" for e in seen):
        time.sleep(0.1)
        s.fill((int(far * 9) % 255, 90, 90))
        s.present()
    win.set_title(f"{far:.2f} {presses} {y}")
`;
  await sh(page, term, `echo ${Buffer.from(program).toString("base64")} | base64 -d > ~/private.py; echo ok`);
  await page.keyboard.type("python3 ~/private.py &");
  await page.keyboard.press("Enter");
  const win = page.locator('.window[data-kind="canvas"]');
  await expect(win.locator(".direct")).toBeVisible({ timeout: 60_000 });
  // (No scroll bar of the desktop's, as it has nothing to scroll: the picture has the whole width.)
  await expect(win.locator(".vbar")).toBeHidden();
  expect(await win.locator("canvas").evaluate((c: HTMLElement) => c.offsetWidth)).toBeGreaterThan(await win.evaluate((w) => w.clientWidth) - 4);
  const said = async () => (await win.locator(".titlebar .title").textContent())!.split(" ").map(Number) as [far: number, presses: number, y: number];
  /** What it says once it has said the same for a while. */
  const rest = async () => { for (let was = await said(); ;) { await page.waitForTimeout(500); const now = await said(); if (`${now}` === `${was}`) return now; was = now; } };
  /** Five hundred pixels up, more than one a millisecond, and the finger lifted after a rest. */
  const flick = async (rests = 0) => {
    const cdp = await page.context().newCDPSession(page), at = (y: number) => [{ x: 150, y }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(620) });
    for (let y = 570; y >= 120; y -= 50) { await page.waitForTimeout(10); await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(y) }); }
    if (rests) await page.waitForTimeout(rests);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
  };
  // Rested before it lifts, the finger has moved it so far and no further.
  await flick(200);
  const [still, , y] = await rest();
  expect(still).toBeCloseTo(5, 1);
  // (The pointer is where the finger was set down: WebDog scrolls what is under it.)
  expect(y).toBeGreaterThan(500);
  await flick();
  const [far] = await rest();
  expect(far - still).toBeGreaterThanOrEqual(6);
  // A touch stops it, and is no click; the next is one.
  await flick();
  await page.touchscreen.tap(150, 300);
  const [stopped, none] = await rest();
  expect(none).toBe(0);
  expect(stopped - far).toBeLessThan(far - still);
  await page.touchscreen.tap(150, 300);
  await expect.poll(async () => (await said())[1]).toBe(1);
  // So does the page's being hidden.
  await flick();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  expect((await rest())[0] - stopped).toBeLessThan(far - still);
  // A script of the user's own is not remembered by its name.
  await win.locator(".direct").tap();
  await expect(win.locator(".direct")).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => localStorage.getItem("ossys-direct-touch"))).toBeNull();
});

test("typing in drawn windows: an address in WebDog as it is composed, keys and chords from the row, and an X window's by its button", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').tap();
  const term = page.locator('.window[data-kind="terminal"]:not([hidden])'), win = page.locator('.window[data-kind="canvas"]').last();
  await expect(textOf(term)).toHaveText(/\$ $/, { timeout: 20_000 });
  await term.locator(".content").tap();
  const key = (name: string) => page.locator(`#keyrow [data-key="${name}"]`), button = win.locator(".titlebar .keyboard");
  const run = async (line: string) => { await page.keyboard.type(line); await page.keyboard.press("Enter"); await expect(button).toBeVisible({ timeout: 60_000 }); };

  // An X window: a tap brings no keyboard, the button does, and keeps it at a tap. (What came is read from xev at the end.)
  await run("xev -event keyboard > ~/keys 2>&1 &");
  await page.touchscreen.tap(150, 400);
  expect(await keyboardFor(page)).toBe(false);
  await button.tap();
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await page.touchscreen.tap(150, 400);
  expect(await keyboardFor(page)).toBe(true);
  await compose(page, ["H", "Hx", "H", "Hé", "Hé?"]);
  await key("Tab").tap();
  await key("Control").tap();
  await compose(page, ["c"], false);
  // (An arrow held repeats.)
  const arrow = (await key("ArrowLeft").boundingBox())!;
  await drag(page, [[arrow.x + 20, arrow.y + 20]], 1500);
  await button.tap();
  await expect(page.locator("#keyrow")).toBeHidden();
  expect(await keyboardFor(page)).toBe(false);
  // (A keyboard of real keys types as ever, with nothing beside.)
  await page.keyboard.press("Shift+KeyZ");
  await page.keyboard.type("z");
  await page.locator(".window.focused .titlebar .windows").tap();
  await page.locator("#switcher .switch-row", { hasText: "Terminal" }).tap();
  await term.locator(".content").tap();
  expect((await sh(page, term, "echo; grep -A3 ^KeyPress ~/keys | grep -o 'keysym [^)]*' | cut -d' ' -f3 | tr '\\n' ' '; echo")).trim())
    .toMatch(/^Shift_L H x BackSpace Shift_L question Tab Control_L c (Left ){3,}Shift_L Z z$/);

  // WebDog, where there is one: tapped, its address bar has the keyboard; what is written there, mended, is an address.
  if ((await sh(page, term, "test -d '/apps/Internet/!WebDog' && echo yes; echo")).trim() !== "yes") return;
  await sh(page, term, "echo '<title>First</title><p>one' > ~/a.html; echo '<title>Second</title><p>two' > ~/b.html; echo ok");
  await run("'/apps/Internet/!WebDog/!Run' file:///home/a.html 2> /dev/null &");
  const title = win.locator(".titlebar .title");
  await expect(title).toHaveText(/First/, { timeout: 60_000 });
  const box = (await win.locator("canvas").first().boundingBox())!;
  await page.touchscreen.tap(box.x + 230, box.y + 15);
  await expect.poll(() => keyboardFor(page)).toBe(true);
  // (Ctrl-A, and all of it gone at a Backspace.)
  await key("Control").tap();
  await compose(page, ["a"], false);
  await page.evaluate(() => document.execCommand("delete"));
  await page.keyboard.insertText("file:///home/");
  await compose(page, ["x", "xé", "x", "b", "bé", "b", "b.html"]);
  await page.keyboard.press("Enter");
  await expect(title).toHaveText(/Second/);
  // Put away by the button, it stays away at a tap.
  await button.tap();
  await page.touchscreen.tap(box.x + 230, box.y + 15);
  expect(await keyboardFor(page)).toBe(false);
});

test("a phone that ended OSSys: the next start says so, and the page can go on the home screen", async ({ page }) => {
  test.setTimeout(90_000);
  const note = () => page.evaluate(() => JSON.parse(localStorage.getItem("ossys-running") ?? "null") as { away: boolean } | null);
  // (As a session put away and never heard of again leaves it.)
  await page.addInitScript(() => {
    if (sessionStorage.getItem("once")) return;
    sessionStorage.setItem("once", "1");
    localStorage.setItem("ossys-running", JSON.stringify({ id: "other", at: Date.now() - 60_000, away: true, home: "" }));
  });
  await boot(page);
  const said = page.locator(".notice", { hasText: "Your phone ended OSSys" });
  await expect(said).toContainText("in memory");
  await page.waitForTimeout(1000);
  await said.tap();
  await expect(said).toHaveCount(0);
  expect(await page.evaluate(async () => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]')!, answer = await fetch(link.href);
    return [answer.headers.get("content-type"), ((await answer.json()) as { display: string }).display];
  })).toEqual(["application/manifest+json", "standalone"]);
  expect(await note()).toMatchObject({ away: false });
  // A reload is no such end: nothing is said after it.
  await boot(page);
  await expect(page.locator("#iconbar .icon").first()).toBeVisible();
  await expect(said).toHaveCount(0);
});

test("a phone that leaves OSSys: the session is kept if the user has chosen it, and not otherwise", async ({ page }) => {
  test.setTimeout(120_000);
  const dropbox = new FakeDropbox();
  const server = await dropbox.listen();
  try {
    const at = dropbox.url;
    await page.addInitScript((at) => localStorage.setItem("ossys-storage-dev", JSON.stringify({ appKey: "test-key", authorize: `${at}/oauth2/authorize`, api: at, content: at, home: "dropbox" })), at);
    await boot(page);
    const connect = page.locator(".window.ask-open");
    await expect(connect).toContainText("Connect this browser to it?", { timeout: 30_000 });
    const popup = page.waitForEvent("popup");
    await connect.locator("button", { hasText: "Connect" }).tap();
    await popup;
    await expect.poll(() => dropbox.text("/!Boot/Choices/Desktop.json") ?? null, { timeout: 30_000 }).toMatch(/^\{/);
    await page.locator('#iconbar .icon[data-icon-name="Terminal"]').tap();
    const term = page.locator('.window[data-kind="terminal"]');
    await expect(textOf(term)).toHaveText(/\$ $/, { timeout: 20_000 });
    await term.locator(".content").tap();
    // (Out of sight, as the page is told of it; a phone's own freeze is not to be had here.)
    const seen = (state: string) => page.evaluate((state) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
    const option = (set: string) => sh(page, term, `python3 -c "from ossys import wimp; ${set}print(wimp.get_option('system.away'))"`);
    const kept = () => dropbox.text("/!Boot/snapshots/Automatic/session.json") ?? "";
    await seen("hidden");
    await expect.poll(() => option("")).toContain("on");
    await page.waitForTimeout(3000);
    expect(kept()).toBe("");
    await seen("visible");
    expect(await option("wimp.set_option('sessions.checkpoint', 'away'); ")).toContain("off");
    await seen("hidden");
    await expect.poll(kept, { timeout: 60_000 }).toContain('"name":"Automatic"');
  } finally {
    server.close();
  }
});

test.describe("a tablet", () => {
  test.use({ viewport: { width: 1180, height: 820 } });
  test("windows stay on the screen at a turn and over the keyboard, a finger scrolls a viewer, and larger title bars are a setting", async ({ page }) => {
    test.setTimeout(120_000);
    await boot(page);
    await page.locator('#iconbar .icon[data-icon-name="Apps"]').tap();
    const viewer = page.locator('.window[data-kind="icons"]').first(), term = page.locator('.window[data-kind="terminal"]').first(), edit = page.locator('.window[data-kind="text"]');
    await expect(viewer.locator(".item").first()).toBeVisible({ timeout: 20_000 });
    await page.locator('#iconbar .icon[data-icon-name="Terminal"]').tap();
    await expect(textOf(term)).toHaveText(/\$ $/, { timeout: 20_000 });
    // Large as the device has it; Off, the theme's own, though a finger still has more of a small button than is seen.
    const bar = () => viewer.locator(".titlebar").evaluate((el) => (el as HTMLElement).offsetHeight);
    const set = (value: string) => sh(page, term, `python3 -c "from ossys import wimp; wimp.set_option('desktop.large-furniture', '${value}')"`);
    expect(await bar()).toBeGreaterThanOrEqual(36);
    await set("off");
    await expect.poll(bar).toBeLessThan(30);
    await set("");
    await expect.poll(bar).toBeGreaterThanOrEqual(36);
    await sh(page, term, "/apps/!Edit/!Run /etc/passwd >/dev/null 2>&1 &");
    await expect(edit).toBeVisible({ timeout: 20_000 });
    // A finger set down on an icon scrolls; it moves the file only once it has held.
    await viewer.locator(".titlebar .title").tap();
    const at = await viewer.locator(".item").nth(5).boundingBox();
    const from: Place = [at!.x + 30, at!.y + 20];
    await viewer.locator(".content").evaluate((el) => { el.style.height = "150px"; });
    await drag(page, along(from, [from[0], from[1] - 60]));
    await expect.poll(() => viewer.locator(".content").evaluate((el) => el.scrollTop)).toBeGreaterThan(20);
    // (Every window all in the room.)
    const outside = () => page.evaluate(() => {
      const room = document.querySelector("#windows")!.getBoundingClientRect();
      return [...document.querySelectorAll("#windows > .window")].filter((w) => { const r = w.getBoundingClientRect(); return r.width > 0 && (r.left < 0 || r.top < 0 || r.right > room.right + 1 || r.bottom > room.bottom + 1); }).map((w) => w.getAttribute("aria-label"));
    });
    const place = () => term.evaluate((w) => { const el = w as HTMLElement; return [el.offsetLeft, el.offsetTop, el.offsetHeight]; });
    await term.locator(".titlebar .title").dispatchEvent("pointerdown");
    const title = (await term.locator(".titlebar .title").boundingBox())!;
    await drag(page, along([title.x + 40, title.y + 15], [title.x + 640, title.y + 415]));
    expect(await outside()).toEqual(["Terminal"]);
    const own = await place();
    await page.setViewportSize({ width: 820, height: 1180 });
    await expect.poll(outside).toEqual([]);
    // Turned back, it is again where the user had it; and there the keyboard would lie over it.
    await page.setViewportSize({ width: 1180, height: 820 });
    await expect.poll(place).toEqual(own);
    await expect(page.locator("#keyrow")).toBeInViewport({ ratio: 1 });
    await term.locator(".content").tap({ position: { x: 40, y: 20 } });
    await expect.poll(() => keyboardFor(page)).toBe(true);
    await covered(page, 400);
    await expect.poll(outside).not.toContain("Terminal");
    await expect.poll(async () => (await place())[2]).toBeLessThan(own[2]!);
    await covered(page, 0);
    await expect.poll(place).toEqual(own);
  });
});
