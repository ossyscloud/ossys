import { expect, test, type Locator, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { typeCommand, pickFrom } from "./shell";

// The Terminal's own furniture, after LXTerminal: its menu (on the menu button, where the
// browser would show one of its own), copy and paste with the clipboard every program
// shares, zoom, the preferences (Configure's Terminal section), and the window's scroll bar over the scrollback.

// (Not the consoles, out of sight, of programs the Filer starts: Modern starts its applets so.)
const windows = (page: Page) => page.locator(".window:not([hidden])");
const terminals = (page: Page) => page.locator('.window[data-kind="terminal"]:not([hidden])');
/** The text of the terminal in a window. */
const textOf = (win: Locator) => win.locator(".window-text");

async function boot(page: Page) {
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Terminal"]')).toBeVisible();
}

/** Opens a Terminal window and waits for its shell's prompt. */
async function openTerminal(page: Page): Promise<Locator> {
  const before = await windows(page).count();
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  await expect(windows(page)).toHaveCount(before + 1);
  const win = windows(page).nth(before);
  await expect(textOf(win)).toHaveText(/\$ $/, { timeout: 20_000 });
  return win;
}

/** Types a command in the window that has the keyboard and returns what it printed. */
const sh = (page: Page, win: Locator, line: string) => typeCommand(page, textOf(win), line, 20_000);

/** Presses the menu button in a terminal and waits for its menu. */
async function openMenu(page: Page, win: Locator): Promise<Locator> {
  await win.locator(".content").click({ button: "right", position: { x: 300, y: 200 } });
  const menu = page.locator(".menu");
  await expect(menu.locator(".menu-title").first()).toHaveText("Terminal");
  return menu;
}

/** Chooses an entry of a terminal's menu. With `typed`, the entry leads to a field: that is typed there. */
async function choose(page: Page, win: Locator, entry: string, typed?: string) {
  const menu = await openMenu(page, win);
  const el = menu.locator(`:scope > .entry[data-text="${entry}"]`);
  if (typed === undefined) await el.click();
  else {
    await el.hover();
    const field = el.locator(":scope > .menu-panel input");
    await expect(field).toBeVisible();
    await field.fill(typed);
    await field.press("Enter");
  }
  await expect(page.locator(".menu")).toHaveCount(0);
}

/** Drags over `count` characters of the terminal's screen, from column `col` of line `row` (both from 0). */
async function select(page: Page, win: Locator, row: number, col: number, count: number) {
  const [rows, cols] = (await sh(page, win, "stty size")).trim().split(" ").map(Number) as [number, number];
  const box = (await win.locator(".xterm-screen").boundingBox())!;
  const cell = { w: box.width / cols, h: box.height / rows };
  // (The command just run took two lines: where things are is counted without them.)
  const y = box.y + (row + 0.5) * cell.h;
  await page.mouse.move(box.x + col * cell.w + 1, y);
  await page.mouse.down();
  await page.mouse.move(box.x + (col + count / 2) * cell.w, y, { steps: 3 });
  await page.mouse.move(box.x + (col + count) * cell.w - 1, y, { steps: 3 });
  await page.mouse.up();
}

const stty = async (page: Page, win: Locator) => (await sh(page, win, "stty size")).trim();
const fontSize = (win: Locator) => win.locator(".xterm-rows");

test("/dev/tty is the window's own terminal, even with input redirected", async ({ page }) => {
  // (It once meant the system console: a program asking a question there, as ssh does for a
  // host key or a password, waited for an answer the user could not see to give.)
  await boot(page);
  const win = await openTerminal(page);
  const text = textOf(win);
  await page.keyboard.type("echo piped | bash -c 'read answer < /dev/tty; echo answer=$answer > /dev/tty'");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1500);
  // Nothing has been read yet: the question is waiting on this window, not on the pipe.
  expect(await text.textContent()).not.toMatch(/\nanswer=/);
  await page.keyboard.type("typed here");
  await page.keyboard.press("Enter");
  await expect(text).toHaveText(/answer=typed here\n[^\n]*\$ $/, { timeout: 20_000 });
  // The system console behind the desktop saw none of it.
  await expect(page.locator("#console-text")).not.toContainText("typed here");
});

test("debug, the line debugger (programs/system/debug.c): a breakpoint is hit in a Terminal, a line is stepped, a variable printed and the program runs to its end", async ({ page }) => {
  // (The image need not hold a compiler: a small program is built here with its debugging information and typed in, packed.)
  const dir = mkdtempSync(join(tmpdir(), "debug-"));
  writeFileSync(join(dir, "tw.c"), "static int twice(int n) {\n  int r = n * 2;\n  return r;\n}\nint main(void) {\n  return twice(21);\n}\n");
  const built = spawnSync(fileURLToPath(new URL("../../toolchains/musl/ossys-cc", import.meta.url)), ["-ossys-debug", "tw.c", "-o", "tw"], { cwd: dir, encoding: "utf8", env: { ...process.env, OSSYS_CC_NOASYNCIFY: "1" } });
  const packed = built.status === 0 ? gzipSync(readFileSync(join(dir, "tw")), { level: 9 }).toString("base64") : "";
  rmSync(dir, { recursive: true, force: true });
  expect(built.stderr).toBe("");
  await boot(page);
  const text = textOf(await openTerminal(page));
  expect(await typeCommand(page, text, `printf %s '${packed}' | base64 -d | gunzip > tw && chmod +x tw && echo ok`)).toBe("ok\n");
  const say = async (line: string, then: RegExp) => {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
    await expect(text).toHaveText(then, { timeout: 30_000 });
  };
  await say("debug ./tw", /Reading symbols from \/home\/tw: \d+ functions, \d+ statements\.\n\(debug\) $/);
  await say("break twice", /Breakpoint 1: twice at tw\.c:2\.\n\(debug\) $/);
  await say("run", /\nBreakpoint 1, twice \(n=21\) at tw\.c:2\n\(debug\) $/);
  await say("next", /\ntwice \(n=21\) at tw\.c:3\n\(debug\) $/);
  await say("print r", /\$1 = 42\n\(debug\) $/);
  await say("backtrace", /#0 {2}twice \(n=21\) at tw\.c:3\n#1 {2}main \(\) at tw\.c:6\n\(debug\) $/);
  await say("continue", /\[Program exited with status 42\]\n\(debug\) $/);
  await say("quit", /\$ $/);
});

test("the menu button gives the Terminal menu, never the browser's", async ({ page }) => {
  await boot(page);
  const win = await openTerminal(page);
  // Note whether each press of the menu button was left for the browser to answer.
  await page.evaluate(() => {
    const seen: boolean[] = ((window as unknown as { menus: boolean[] }).menus = []);
    window.addEventListener("contextmenu", (event) => { setTimeout(() => seen.push(event.defaultPrevented)); }, true);
  });
  const seen = () => page.evaluate(() => (window as unknown as { menus: boolean[] }).menus);

  const menu = await openMenu(page, win);
  await expect.poll(seen).toEqual([true]);
  expect(await menu.locator(":scope > .entry").evaluateAll((entries) => entries.map((e) => (e as HTMLElement).dataset.text))).toEqual([
    "New window", "Name window", "Copy", "Paste", "Select all", "Clear scrollback", "Zoom in", "Zoom out", "Zoom reset", "Preferences...", "Close window",
  ]);
  await expect(menu.locator(':scope > .entry[data-text="Copy"] kbd')).toHaveText("^⇑C");
  await expect(menu.locator(':scope > .entry[data-text="Paste"] kbd')).toHaveText("^⇑V");
  // Nothing is selected: there is nothing to copy.
  await expect(menu.locator(':scope > .entry[data-text="Copy"]')).toHaveClass(/disabled/);
  await expect(menu.locator(':scope > .entry[data-text="Paste"]')).not.toHaveClass(/disabled/);
  await page.keyboard.press("Escape");
  await expect(page.locator(".menu")).toHaveCount(0);

  // On the title bar and the scroll bar there is no menu at all: not ours, not the browser's.
  await win.locator(".titlebar .title").click({ button: "right" });
  await win.locator(".vbar .trough").click({ button: "right" });
  await expect.poll(seen).toEqual([true, true, true]);
  await expect(page.locator(".menu")).toHaveCount(0);
  // The middle button is the menu button too.
  await win.locator(".content").click({ button: "middle", position: { x: 200, y: 150 } });
  await expect(page.locator(".menu .menu-title").first()).toHaveText("Terminal");
  await page.keyboard.press("Escape");
  // The keyboard is the terminal's again afterwards.
  expect(await sh(page, win, "echo still here")).toBe("still here\n");
});

test("text selected with the mouse is copied from the menu, and Paste types it at the prompt", async ({ page }) => {
  await boot(page);
  const win = await openTerminal(page);
  expect(await sh(page, win, "echo echo copied-ok")).toBe("echo copied-ok\n");
  // The screen: the command on line 0, what it printed on line 1.
  await select(page, win, 1, 0, "echo copied-ok".length);
  const menu = await openMenu(page, win);
  // (Pressing the menu button left the selection alone.)
  await expect(menu.locator(':scope > .entry[data-text="Copy"]')).not.toHaveClass(/disabled/);
  await menu.locator(':scope > .entry[data-text="Copy"]').click();
  await choose(page, win, "Paste");
  await expect(textOf(win)).toHaveText(/\$ echo copied-ok$/);
  // It went in as typing: Return runs it.
  const before = (await textOf(win).textContent()) ?? "";
  await page.keyboard.press("Enter");
  await expect(textOf(win)).toHaveText(/\$ echo copied-ok\ncopied-ok\n[^\n]*\$ $/);
  expect(((await textOf(win).textContent()) ?? "").length).toBeGreaterThan(before.length);
  // Another program sees what was copied: the clipboard is the desktop's.
  expect(await sh(page, win, `python -c "from ossys import wimp; print(wimp.get_clipboard())"`)).toBe("echo copied-ok\n");
  // Select all takes in everything, scrollback and all.
  await choose(page, win, "Select all");
  await choose(page, win, "Copy");
  expect(await sh(page, win, `python -c "from ossys import wimp; print(len(wimp.get_clipboard().split()) > 8)"`)).toBe("True\n");
});

test("Ctrl-Shift-C copies and Ctrl-Shift-V and Shift-Insert paste, and the shell never sees the keys", async ({ page }) => {
  await boot(page);
  const win = await openTerminal(page);
  // What another program put on the clipboard is pasted as typing.
  await sh(page, win, `python -c "from ossys import wimp; wimp.set_clipboard('echo pasted')"`);
  await page.keyboard.press("Control+Shift+V");
  await expect(textOf(win)).toHaveText(/\$ echo pasted$/);
  await page.keyboard.press("Enter");
  await expect(textOf(win)).toHaveText(/\$ echo pasted\npasted\n[^\n]*\$ $/);
  await page.keyboard.press("Shift+Insert");
  await expect(textOf(win)).toHaveText(/\$ echo pasted$/);
  await page.keyboard.press("Control+U");
  await expect(textOf(win)).toHaveText(/\$ $/);

  // Copy with the keys: select what a command printed, and paste it back.
  await choose(page, win, "Clear scrollback");
  await expect(textOf(win)).toHaveText(/^[^\n]*\$ $/);
  expect(await sh(page, win, "echo echo by-keys")).toBe("echo by-keys\n");
  await select(page, win, 1, 0, "echo by-keys".length);
  await page.keyboard.press("Control+Shift+C");
  await page.keyboard.press("Control+Shift+V");
  await expect(textOf(win)).toHaveText(/\$ echo by-keys$/);
  await page.keyboard.press("Enter");
  await expect(textOf(win)).toHaveText(/\$ echo by-keys\nby-keys\n[^\n]*\$ $/);
  // Ctrl-C would have shown as ^C and a new prompt; Ctrl-V would have quoted the next key.
  expect(await textOf(win).textContent()).not.toContain("^C");
  // A program that asks for pastes to be marked gets them marked (and bash's readline does ask).
  expect(await sh(page, win, `python -c "from ossys import wimp; wimp.set_clipboard('echo one; echo two')"`)).toBe("");
  await page.keyboard.press("Control+Shift+V");
  await page.keyboard.press("Enter");
  await expect(textOf(win)).toHaveText(/\none\ntwo\n[^\n]*\$ $/);
});

test("the window's scroll bar moves over the scrollback, and Clear scrollback forgets it", async ({ page }) => {
  await boot(page);
  const win = await openTerminal(page);
  const slider = win.locator(".vbar .slider");
  const place = async () => {
    const [s, t] = [(await slider.boundingBox())!, (await win.locator(".vbar .trough").boundingBox())!];
    return { top: Math.round(s.y - t.y), height: Math.round(s.height), room: Math.round(t.height) };
  };
  // A terminal scrolls one way only, and the emulator's own bar is not shown.
  await expect(win.locator(".vbar")).toBeVisible();
  await expect(win.locator(".hbar")).toBeHidden();
  await expect(win.locator(".xterm-scrollable-element > .scrollbar").first()).toBeHidden();
  // With nothing scrolled off, the slider fills its trough.
  expect((await place()).height).toBe((await place()).room);

  await sh(page, win, "seq 1 200");
  await expect(textOf(win)).toHaveText(/\n1\n2\n3\n/);
  // Now it is short, and at the bottom: the view is on the last lines.
  await expect(async () => {
    const p = await place();
    expect(p.height).toBeLessThan(p.room / 3);
    expect(p.top + p.height).toBeGreaterThanOrEqual(p.room - 1);
  }).toPass();
  const visible = () => win.locator(".xterm-rows").innerText();
  expect(await visible()).not.toMatch(/^1$/m);
  // A press in the trough above the slider goes back a windowful; the arrows a line at a time.
  const bottom = (await place()).top;
  await win.locator(".vbar .trough").click({ position: { x: 8, y: 4 } });
  await expect.poll(async () => (await place()).top).toBeLessThan(bottom);
  const paged = (await place()).top;
  await expect.poll(visible).toMatch(/^170$/m);
  for (let i = 0; i < 12; i++) await win.locator(".vbar .arrow.up").click();
  await expect.poll(async () => (await place()).top).toBeLessThan(paged);
  // Dragging the slider to the top shows the first lines.
  const s = (await slider.boundingBox())!;
  await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2);
  await page.mouse.down();
  await page.mouse.move(s.x + s.width / 2, 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await place()).top).toBe(0);
  await expect.poll(visible).toMatch(/^1$/m);
  // The wheel moves the view too, and the slider follows.
  await win.locator(".content").hover();
  await page.mouse.wheel(0, 400);
  await expect.poll(async () => (await place()).top).toBeGreaterThan(0);
  // Typing goes to the bottom again.
  expect(await sh(page, win, "echo back")).toBe("back\n");
  await expect.poll(async () => { const p = await place(); return p.room - p.top - p.height; }).toBeLessThanOrEqual(1);

  await choose(page, win, "Clear scrollback");
  await expect(textOf(win)).toHaveText(/^[^\n]*\$ $/);
  await expect.poll(async () => { const p = await place(); return p.room - p.height; }).toBe(0);
  expect(await sh(page, win, "echo cleared")).toBe("cleared\n");
});

test("zoom makes one window's text larger or smaller: the window keeps its size, and has fewer or more characters", async ({ page }) => {
  await boot(page);
  const win = await openTerminal(page);
  const other = await openTerminal(page);
  await win.locator(".titlebar .title").click();
  await expect(fontSize(win)).toHaveCSS("font-size", "14px");
  expect(await stty(page, win)).toBe("24 80");
  const size = async () => { const b = (await win.boundingBox())!; return [Math.round(b.width), Math.round(b.height)]; };
  const was = await size();

  await choose(page, win, "Zoom in");
  await expect(fontSize(win)).toHaveCSS("font-size", "16px");
  const [rows, cols] = (await stty(page, win)).split(" ").map(Number) as [number, number];
  expect(rows).toBeLessThan(24);
  expect(cols).toBeLessThan(80);
  expect(await size()).toEqual(was);
  // The keys do the same (LXTerminal's: Ctrl-Shift with +, - and 0).
  await page.keyboard.press("Control+Shift+Minus");
  await page.keyboard.press("Control+Shift+Minus");
  await expect(fontSize(win)).toHaveCSS("font-size", "12px");
  const [moreRows, moreCols] = (await stty(page, win)).split(" ").map(Number) as [number, number];
  expect(moreRows).toBeGreaterThan(24);
  expect(moreCols).toBeGreaterThan(80);
  await page.keyboard.press("Control+Shift+Equal");
  await expect(fontSize(win)).toHaveCSS("font-size", "14px");
  await choose(page, win, "Zoom out");
  await expect(fontSize(win)).toHaveCSS("font-size", "12px");
  await choose(page, win, "Zoom reset");
  await expect(fontSize(win)).toHaveCSS("font-size", "14px");
  expect(await stty(page, win)).toBe("24 80");
  // None of the keys reached the shell, and the other window was left as it was.
  await expect(textOf(win)).toHaveText(/\$ $/);
  await expect(fontSize(other)).toHaveCSS("font-size", "14px");
});

test("Name window sets the title, New window opens another terminal, Close window closes this one", async ({ page }) => {
  await boot(page);
  const win = await openTerminal(page);
  await expect(win.locator(".title")).toHaveText("Terminal");
  await choose(page, win, "Name window", "Build");
  await expect(win.locator(".title")).toHaveText("Build");
  expect(await sh(page, win, "echo named")).toBe("named\n");

  await choose(page, win, "New window");
  await expect(terminals(page)).toHaveCount(2);
  const second = terminals(page).nth(1);
  await expect(textOf(second)).toHaveText(/\$ $/, { timeout: 20_000 });
  await expect(second.locator(".title")).toHaveText("Terminal");
  // The new window has the keyboard.
  await expect(second).toHaveClass(/focused/);
  expect(await sh(page, second, "echo second")).toBe("second\n");

  await choose(page, second, "Close window");
  await expect(terminals(page)).toHaveCount(1);
  await expect(win.locator(".title")).toHaveText("Build");
});

test("a shell does not outlive the Terminal: when the Terminal is killed, a shell that ignores the hangup is ended too", async ({ page }) => {
  await boot(page);
  await openTerminal(page);
  // (The Terminal is the shell's parent. Its window goes with it; the shell ignores the hangup and never reads the terminal again.)
  await page.keyboard.type("trap '' HUP; kill -9 $PPID; while :; do sleep 1; done");
  await page.keyboard.press("Enter");
  await expect(terminals(page)).toHaveCount(0);
  const next = await openTerminal(page);
  await expect.poll(() => sh(page, next, "ps -e > /tmp/tasks; grep -c '[b]ash' /tmp/tasks"), { timeout: 20_000 }).toBe("1\n");
});

test("Preferences (Configure's Terminal section) restyle open terminals and new ones, and are kept over a reload", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  const win = await openTerminal(page);
  const colours = async (w: Locator) => w.evaluate((el) => {
    const css = (selector: string, property: "backgroundColor" | "color") => getComputedStyle(el.querySelector(selector)!)[property];
    return { page: css(".xterm-scrollable-element", "backgroundColor"), edge: css(".content", "backgroundColor"), text: css(".xterm-rows", "color") };
  });
  expect(await colours(win)).toEqual({ page: "rgb(0, 0, 0)", edge: "rgb(0, 0, 0)", text: "rgb(229, 229, 229)" });

  await choose(page, win, "Preferences...");
  const form = page.locator('.window[data-kind="form"]');
  // (Configure's Terminal section: Configure is started for it, the first time.)
  await expect(form.locator(".title")).toHaveText("Terminal configuration", { timeout: 60_000 });
  await expect(form.locator('select[data-name="terminal.colours"] option')).toHaveText(["VGA", "xterm", "Tango", "Solarized dark", "Solarized light", "Custom"]);
  await expect(form.locator('select[data-name="terminal.colours"]')).toHaveValue("xterm");
  await expect(form.locator('input[data-name="terminal.font-size"]')).toHaveValue("14");
  await expect(form.locator('input[data-name="terminal.scrollback"]')).toHaveValue("5000");
  await expect(form.locator(".buttons button")).toHaveText(["Default", "Cancel", "Set"]);
  // Cancel changes nothing.
  await pickFrom(form.locator('select[data-name="terminal.colours"]'), "Tango");
  await form.locator('button[data-name="cancel"]').click();
  await expect(form).toHaveCount(0);
  expect((await colours(win)).text).toBe("rgb(229, 229, 229)");

  await choose(page, win, "Preferences...");
  await pickFrom(form.locator('select[data-name="terminal.colours"]'), "Solarized light");
  await form.locator('input[data-name="terminal.font-size"]').fill("18");
  await form.locator('input[data-name="terminal.scrollback"]').fill("50");
  await form.locator('input[data-name="terminal.cursor"][value="Bar"]').check();
  await form.locator('button[data-name="set"]').click();
  await expect(form).toHaveCount(0);
  const solarized = { page: "rgb(253, 246, 227)", edge: "rgb(253, 246, 227)", text: "rgb(101, 123, 131)" };
  // The open terminal changes at once: its window keeps its size, so it has fewer characters.
  await expect(fontSize(win)).toHaveCSS("font-size", "18px");
  await expect.poll(() => colours(win)).toEqual(solarized);
  await win.locator(".titlebar .title").click();
  const [rows, cols] = (await stty(page, win)).split(" ").map(Number) as [number, number];
  expect(rows).toBeLessThan(24);
  expect(cols).toBeLessThan(80);
  // Fifty lines of scrollback: the first of two hundred have gone.
  await sh(page, win, "seq 1 200");
  await expect(textOf(win)).not.toHaveText(/\n100\n/);
  await expect(textOf(win)).toHaveText(/\n190\n/);

  // A new terminal is 80 by 24 in the new size and colours.
  const second = await openTerminal(page);
  await expect(fontSize(second)).toHaveCSS("font-size", "18px");
  expect(await colours(second)).toEqual(solarized);
  expect(await stty(page, second)).toBe("24 80");

  // After a reload they are as they were left.
  await page.reload();
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  const again = await openTerminal(page);
  await expect(fontSize(again)).toHaveCSS("font-size", "18px");
  expect(await colours(again)).toEqual(solarized);
  expect(await stty(page, again)).toBe("24 80");
  await choose(page, again, "Preferences...");
  await expect(form.locator(".title")).toHaveText("Terminal configuration", { timeout: 60_000 });
  await expect(form.locator('select[data-name="terminal.colours"]')).toHaveValue("Solarized light");
  await expect(form.locator('input[data-name="terminal.cursor"][value="Bar"]')).toBeChecked();
  // A colour typed over the scheme's makes it Custom; Default, then Set, puts everything back.
  await form.locator('input[data-name="terminal.background"]').fill("#102030");
  await form.locator('button[data-name="set"]').click();
  await expect.poll(async () => (await colours(again)).page).toBe("rgb(16, 32, 48)");
  await choose(page, again, "Preferences...");
  await expect(form.locator('select[data-name="terminal.colours"]')).toHaveValue("Custom");
  await form.locator('button[data-name="default"]').click();
  await expect(form.locator('select[data-name="terminal.colours"]')).toHaveValue("xterm");
  await expect(form.locator('input[data-name="terminal.font-size"]')).toHaveValue("14");
  await form.locator('button[data-name="set"]').click();
  await expect(fontSize(again)).toHaveCSS("font-size", "14px");
  await expect.poll(() => colours(again)).toEqual({ page: "rgb(0, 0, 0)", edge: "rgb(0, 0, 0)", text: "rgb(229, 229, 229)" });
});

test("F12, Ctrl-F2 and Shift-Ctrl-F12 are still the desktop's in a terminal", async ({ page }) => {
  await boot(page);
  const win = await openTerminal(page);
  await page.keyboard.press("F12");
  await expect(page.locator("body")).toHaveAttribute("data-view", "console");
  await page.keyboard.press("F12");
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop");
  expect(await sh(page, win, "echo typed")).toBe("typed\n");
  await page.keyboard.press("Control+Shift+F12");
  const ask = page.locator('.window[data-kind="box"]');
  await expect(ask).toContainText("Are you sure you want to shut OSSys down?");
  await ask.locator("button", { hasText: "Cancel" }).click();
  await win.locator(".titlebar .title").click();
  await page.keyboard.press("Control+F2");
  await expect(terminals(page)).toHaveCount(0);
});

// "Open terminal here" on the Filer's menu, and F4: the Terminal opens a window whose shell is
// in a directory (the one a viewer shows, or the one chosen; for a file, the one holding it).
// (The Terminal is /apps/!Terminal, a program.)
for (const style of ["Classic", "Modern"] as const) {
  test(`${style}: the Filer opens a Terminal in a directory, from its menu and with F4`, async ({ page }) => {
    test.setTimeout(150_000);
    if (style === "Modern") await page.addInitScript(() => { localStorage.setItem("ossys-options", JSON.stringify([["desktop.style", "Modern"]])); });
    await boot(page);

    const views = page.locator('.window[data-kind="icons"]');
    const viewer = (path: string) => views.and(page.locator(`[data-help="${path}"]`));
    const item = (win: Locator, name: string) => win.locator(".item").filter({ has: page.locator("span", { hasText: new RegExp(`^${name.replace(".", "\\.")}$`) }) });
    const pick = async (on: Locator, path: string[]) => {
      await on.click({ button: "right" });
      let panel = page.locator(".menu");
      for (const [i, step] of path.entries()) {
        const entry = panel.locator(`:scope > .entry[data-text="${step}"]`);
        if (i < path.length - 1) { await entry.hover(); panel = entry.locator(":scope > .menu-panel"); await expect(panel).toBeVisible(); } else await entry.click();
      }
    };
    /** The Terminal window just opened: its prompt shows the directory (with /home as ~), and pwd says it in full. */
    const opened = async (at: string): Promise<void> => {
      await expect(terminals(page)).toHaveCount(1);
      const win = terminals(page);
      await expect(textOf(win)).toHaveText(new RegExp(`user@ossys:${at.replace("/home", "~").replace(/\//g, "\\/")}\\$ $`), { timeout: 20_000 });
      expect(await sh(page, win, "pwd")).toBe(`${at}\n`);
      // (Closed again: it covers the viewer.)
      await win.locator(".close").click();
      await expect(terminals(page)).toHaveCount(0);
    };

    await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
    const home = viewer("/home");
    await expect(home).toHaveCount(1);
    // The Terminal is a program that waits for its icon to be used: asked for before that, the
    // Filer has it started with the directory, and it is the icon's program from then on.
    await pick(home.locator(".content"), ["Open terminal here"]);
    await expect(terminals(page)).toHaveCount(1);
    await expect(textOf(terminals(page))).toHaveText(/user@ossys:~\$ $/, { timeout: 20_000 });
    expect(await sh(page, terminals(page), "mkdir /home/sub; echo x > /home/sub/f.txt; ps -e -o comm= | grep -c '^Terminal$'")).toBe("1\n");
    await terminals(page).locator(".close").click();
    await expect(terminals(page)).toHaveCount(0);
    await (await openTerminal(page)).locator(".close").click();
    // On a directory, from its own menu.
    await pick(item(home, "sub"), ["Dir. 'sub'", "Open terminal here"]);
    await opened("/home/sub");
    // On the viewer's own menu, nothing selected: the directory it shows.
    await pick(home.locator(".content"), ["Open terminal here"]);
    await opened("/home");
    // Into /home/sub (a viewer of its own in Classic, the same one in Modern).
    await item(home, "sub").dblclick();
    const sub = viewer("/home/sub");
    await expect(sub).toHaveCount(1);
    // On a file: the directory that holds it.
    await pick(item(sub, "f.txt"), ["Open terminal here"]);
    await opened("/home/sub");
    // F4 in the viewer: the directory it shows.
    await sub.locator(".content").click({ position: { x: 5, y: 150 } });
    await page.keyboard.press("F4");
    await opened("/home/sub");
  });
}

// A Terminal window's screen as a suspended session keeps it (`TerminalView.screen`), put into a new terminal that has
// another number of rows by the time it takes it in (its window fitted meanwhile, as at a resume): the cursor is where it
// was, after the prompt, and what is typed next goes there, not over the line above.
test("a kept screen puts the cursor back after its prompt in a terminal that has grown by the time it takes it in", async ({ page }) => {
  await boot(page);
  const lines = await page.evaluate(async () => {
    const { TerminalView } = await import(/* @vite-ignore */ `${location.origin}/src/console.ts`) as typeof import("../../packages/desktop/src/console.ts");
    const make = (rows: number) => {
      const el = document.createElement("div"), mirror = document.createElement("div");
      Object.assign(el.style, { position: "fixed", left: "0", top: "0", zIndex: "99999" });
      document.body.append(el, mirror);
      return { el, view: new TerminalView(el, mirror, { cols: 40, rows, onInput: () => {} }) };
    };
    const a = make(24);
    a.view.write(new TextEncoder().encode(`${Array.from({ length: 40 }, (_, i) => i + 1).join("\r\n")}\r\n$ `));
    const kept = await a.view.screen();
    const cell = a.view.cell!;
    const b = make(24);
    b.view.write(new TextEncoder().encode(kept));
    // (Fitted to a room of 25 rows before it has taken the screen in.)
    Object.assign(b.el.style, { width: `${cell.w * 40 + 0.5}px`, height: `${cell.h * 25 + 0.5}px` });
    b.view.fit();
    b.view.write(new TextEncoder().encode("typed"));
    await b.view.screen();
    const out = [b.view.rows, ...b.view.text().split("\n").slice(-2)];
    a.view.dispose(); b.view.dispose(); a.el.remove(); b.el.remove();
    return out;
  });
  expect(lines).toEqual([25, "40", "$ typed"]);
});
