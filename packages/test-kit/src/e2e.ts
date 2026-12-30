// @ossys/test-kit/e2e: what the desktop's Playwright specs share, the base's (tests/e2e) and the components'
// (components/<name>/tests). Only @playwright/test is needed.
import { expect, type Locator, type Page } from "@playwright/test";

/** The base's checkout (its root directory), for files a spec reads or runs from it (e.g. tools/ossys-netd). */
export const repo = new URL("../../../", import.meta.url);

/** Every window on the desktop. */
export const windows = (page: Page): Locator => page.locator(".window");
/** A window's text mirror (a terminal's `.window-text`). */
export const textOf = (win: Locator): Locator => win.locator(".window-text");

/** Loads the page and waits for the desktop, with the Terminal on the icon bar. */
export async function boot(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Terminal"]')).toBeVisible();
}

/**
 * Opens a Terminal window from the icon bar and waits for its prompt. It is known by its number, as the one shown that was
 * not there before: other windows may open or close meanwhile, and a program running may have a console not shown.
 */
export async function openTerminal(page: Page): Promise<Locator> {
  const had = await page.locator('.window[data-kind="terminal"]').evaluateAll((all) => all.map((el) => el.getAttribute("data-window")));
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  const fresh = page.locator('.window[data-kind="terminal"]:not([hidden])' + had.map((id) => `:not([data-window="${id}"])`).join("")).first();
  await expect(fresh).toBeVisible({ timeout: 20_000 });
  const win = page.locator(`.window[data-window="${await fresh.getAttribute("data-window")}"]`);
  await expect(textOf(win)).toHaveText(/\$ $/, { timeout: 20_000 });
  return win;
}

/**
 * Brings a window to the front and gives it the keyboard, whatever lies over it: raised by a press, then its title clicked.
 * (Both again if another window opens over it in between: a click alone waits for that window to go, which it does not.)
 */
export async function toFront(win: Locator, timeout = 30_000): Promise<void> {
  await expect(async () => {
    await win.dispatchEvent("pointerdown", {}, { timeout: 2000 });
    await win.locator(".titlebar .title").click({ timeout: 2000 });
  }).toPass({ timeout });
}

/** A command typed into a Terminal window that has the keyboard, and what it printed. */
export const sh = (page: Page, win: Locator, line: string, timeout = 20_000): Promise<string> => typeCommand(page, textOf(win), line, timeout);

/** Copies text outside OSSys, as another program on the computer does: in another tab, which OSSys's page hears nothing of. */
export async function copyOutside(page: Page, text: string): Promise<void> {
  const other = await page.context().newPage();
  await other.setContent("<textarea></textarea>");
  const area = other.locator("textarea");
  await area.fill(text);
  await area.press("Control+a");
  await area.press("Control+c");
  await other.close();
  await page.bringToFront();
}

/** A Filer viewer of a directory, by its path (the window's help; its title is only the directory's name). */
export const viewer = (page: Page, path: string): Locator => page.locator(`.window[data-kind="icons"][data-help="${path}"]`);
/** An item of a viewer, by its name. */
export const item = (win: Locator, name: string): Locator =>
  win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name.replace(/[.$]/g, "\\$&")}$`) }) });

/**
 * Types a command into the terminal that has the keyboard and gives what it printed, once the
 * prompt is back. `text` is the terminal's text mirror (a window's `.window-text`).
 *
 * The shell draws its prompt again whenever the window's size changes (a resize, a zoom, a tab
 * joining a frame), so this waits for a whole prompt first and counts the command's appearances
 * rather than characters: a mirror caught half-way through a redraw is not mistaken for output.
 */
export async function typeCommand(page: Page, text: Locator, line: string, timeout = 20_000): Promise<string> {
  const typed = `$ ${line}\n`;
  // (Counted without white space: a long command is wrapped, and a fitted terminal drops trailing spaces.)
  const squash = (s: string) => s.replace(/\s+/g, "");
  const count = (s: string) => squash(s).split(`$${squash(line)}`).length - 1;
  // (A terminal that was fitted again may have lost the space after the prompt.)
  await expect(text).toHaveText(/\$ ?$/, { timeout });
  const was = (await text.textContent()) ?? "";
  const before = count(was);
  const head = was.trimEnd().slice(0, 40);
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
  let now = "";
  await expect(async () => {
    now = (await text.textContent()) ?? "";
    // (Unless the command has scrolled out of what the terminal keeps, with what was there before.)
    const scrolledAway = head !== "" && !now.startsWith(head);
    if (!scrolledAway) expect(count(now)).toBeGreaterThan(before);
    expect(now).toMatch(/\$ ?$/);
    // (A command that itself ends in "$", as `echo $$` does, is no prompt: it is only the echo of what was typed.)
    expect(squash(now).endsWith(`$${squash(line)}`)).toBe(false);
  }).toPass({ timeout });
  const at = now.lastIndexOf(typed);
  if (at >= 0) return now.slice(at + typed.length, now.lastIndexOf("\n") + 1);
  // (Not found as typed: a long command the terminal wrapped. What follows it, by length.)
  return now.startsWith(was) ? now.slice(was.length + line.length + 1, now.lastIndexOf("\n") + 1) : "";
}

/**
 * Answers the system's file chooser (ADR 0139, 0164) as the program `who` asks with it: a path typed in the field for a name
 * (saving) or for a path (opening), and Return. `before` is done with its window first (a type picked, a tick set).
 */
export async function chooseFile(page: Page, who: string, path: string, before?: (chooser: Locator) => Promise<void>): Promise<void> {
  const chooser = page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: new RegExp(`^${who} asks `, "i") }) });
  await expect(chooser).toBeVisible({ timeout: 60_000 });
  await before?.(chooser);
  const saving = await chooser.locator('.toolbar input[data-name="name"]').count();
  const field = chooser.locator(`.toolbar input[data-name="${saving ? "name" : "path"}"]`);
  await field.fill(path);
  await field.press("Enter");
  await expect(chooser).toHaveCount(0, { timeout: 30_000 });
}

/** Picks `text` from a choice field's pop-up menu, the desktop's own: opens it with a click, then clicks the entry,
    and puts the pointer back on the field (where the entry was, a link under it would show in a status line). */
export async function pickFrom(field: Locator, text: string): Promise<void> {
  await field.click();
  await field.page().locator(`.menu .entry[data-text="${text.replace(/"/g, '\\"')}"]`).click();
  await field.hover();
}

/**
 * A directory listing as a viewer shows it (its names, one a line), with the names of the optional components' applications
 * allowed but not required: the base's tests do not assume that any optional component is in the image.
 * `names` in the viewer's order; each name in `optional` may be there or not (but the first, which must be there).
 */
export function listing(names: string[], optional: string[]): RegExp {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${names.map((n, i) => (i === 0 ? esc(n) : optional.includes(n) ? `(?:\\n${esc(n)})?` : `\\n${esc(n)}`)).join("")}$`);
}
