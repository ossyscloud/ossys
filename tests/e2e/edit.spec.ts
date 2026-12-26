import { expect, test, type Locator, type Page } from "@playwright/test";
import { boot, openTerminal, pickFrom, sh } from "../../packages/test-kit/src/e2e.ts";

// !Edit's Find and replace: the Find text window (F4, or Edit > Find on the menu) and the Text
// found window it leads to; its display, printing, BBC BASIC programs kept tokenised, and files that are
// not UTF-8 or whose lines end in CR LF. The rest
// of Edit is tested in desktop.spec.ts.

const viewer = (page: Page, path: string) => page.locator(`.window[data-kind="icons"][data-help="${path}"]`);
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name}$`) }) });
const editor = (page: Page) => page.locator('.window[data-kind="text"]');
const box = (page: Page) => page.locator('.window[data-kind="box"]');
/** The Find text or Text found window. */
const form = (page: Page, title: string) => page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: new RegExp(`^${title}$`) }) });
const press = (page: Page, title: string, button: string) => form(page, title).locator(`button[data-name="${button}"]`).click();

/** Boots, starts !Edit from Apps and gives its new document some text, with the caret at the top. */
async function edit(page: Page, text: string): Promise<Locator> {
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "!Edit").dblclick();
  await expect(editor(page).locator(".title")).toHaveText("Untitled", { timeout: 60_000 });
  const area = editor(page).locator("textarea");
  await area.fill(text);
  await page.keyboard.press("Control+Home");
  return area;
}

/**
 * Puts the caret at the top of the text. By way of the end: the page tells the Wimp where the
 * caret is only when it has moved from where the page last said it was, and a selection made
 * by Edit does not always count, so a caret that goes straight back there can go unreported.
 */
async function top(page: Page, area: Locator) {
  await area.focus();
  await page.keyboard.press("Control+End");
  await page.keyboard.press("Control+Home");
  await expect.poll(() => area.evaluate((a) => (a as HTMLTextAreaElement).selectionEnd)).toBe(0);
}

interface Search { find: string; replace?: string; sensitive?: boolean; magic?: boolean }

/** Opens Find text with F4 (unless it is open), fills it in and presses one of its buttons. */
async function find(page: Page, area: Locator, search: Search, button = "go") {
  const window = form(page, "Find text");
  if ((await window.count()) === 0) {
    await area.focus();
    await page.keyboard.press("F4");
  }
  await window.locator('input[data-name="find"]').fill(search.find);
  await window.locator('input[data-name="replace"]').fill(search.replace ?? "");
  await window.locator('input[data-name="case"]').setChecked(search.sensitive === true);
  await window.locator('input[data-name="magic"]').setChecked(search.magic === true);
  await press(page, "Find text", button);
}

const selected = (area: Locator) => area.evaluate((a) => { const t = a as HTMLTextAreaElement; return t.value.slice(t.selectionStart, t.selectionEnd); });
const caret = (area: Locator) => area.evaluate((a) => (a as HTMLTextAreaElement).selectionStart);

/** Reads a "Message from Edit" box and dismisses it. */
async function told(page: Page, message: string) {
  await expect(box(page).locator(".title")).toHaveText("Message from Edit");
  await expect(box(page).locator("p")).toHaveText(message);
  await box(page).locator("button", { hasText: "OK" }).click();
  await expect(box(page)).toHaveCount(0);
}

test("Find text: Go and Continue step through the matches to the end; Count, Previous and Case sensitive", async ({ page }) => {
  test.setTimeout(120_000);
  const area = await edit(page, "One two three\nfour TWO six\nseven two nine\n" + "\n".repeat(60) + "last two\n");
  // Go selects the first match after the caret and opens Text found in place of Find text.
  await find(page, area, { find: "two" });
  await expect(form(page, "Text found").locator("button[data-name]")).toHaveText(["Stop", "Replace", "Last replace", "End of file replace", "Continue"]);
  await expect(form(page, "Find text")).toHaveCount(0);
  await expect.poll(() => caret(area)).toBe(4);
  expect(await selected(area)).toBe("two");
  // Continue goes to the next, whatever its case, and scrolls to one that is out of sight.
  await press(page, "Text found", "continue");
  await expect.poll(() => caret(area)).toBe(19);
  expect(await selected(area)).toBe("TWO");
  await press(page, "Text found", "continue");
  await expect.poll(() => caret(area)).toBe(33);
  expect(await area.evaluate((a) => a.scrollTop)).toBe(0);
  await press(page, "Text found", "continue");
  await expect.poll(() => caret(area)).toBe(107);
  expect(await area.evaluate((a) => a.scrollTop)).toBeGreaterThan(0);
  // After the last there are no more: the search does not go round to the top.
  await press(page, "Text found", "continue");
  await told(page, "'two' was not found.");
  await expect(form(page, "Text found")).toHaveCount(0);
  expect(await caret(area)).toBe(107);
  // Stop leaves the match selected.
  await top(page, area);
  await find(page, area, { find: "three" });
  await expect.poll(() => selected(area)).toBe("three");
  await press(page, "Text found", "stop");
  await expect(form(page, "Text found")).toHaveCount(0);
  expect(await selected(area)).toBe("three");
  // Count says how many lie after the caret, and leaves Find text open. Case sensitive narrows it.
  await top(page, area);
  await find(page, area, { find: "two" }, "count");
  await told(page, "'two' was found 4 times.");
  await form(page, "Find text").locator('input[data-name="case"]').check();
  await press(page, "Find text", "count");
  await told(page, "'two' was found 3 times.");
  await form(page, "Find text").locator('input[data-name="find"]').fill("TWO");
  await press(page, "Find text", "go");
  await expect.poll(() => selected(area)).toBe("TWO");
  expect(await caret(area)).toBe(19);
  // That was the only one. Nothing found from Find text leaves it open, to try something else.
  await press(page, "Text found", "continue");
  await told(page, "'TWO' was not found.");
  await find(page, area, { find: "absent" });
  await told(page, "'absent' was not found.");
  await expect(form(page, "Find text")).toHaveCount(1);
  // Find on the menu opens the window too, empty; Previous puts the last search back.
  await form(page, "Find text").locator(".titlebar .close").click();
  await expect(form(page, "Find text")).toHaveCount(0);
  await area.click({ button: "right", position: { x: 300, y: 200 } });
  await page.locator('.menu .entry[data-text="Edit"]').hover();
  await page.locator('.menu .entry[data-text="Find"]').click();
  await expect(form(page, "Find text").locator('input[data-name="find"]')).toHaveValue("");
  await form(page, "Find text").locator('input[data-name="find"]').fill("TWO");
  await form(page, "Find text").locator('input[data-name="case"]').check();
  await press(page, "Find text", "count");
  await told(page, "'TWO' was found 0 times.");
  await area.focus();
  await page.keyboard.press("F4");
  await expect(form(page, "Find text").locator('input[data-name="find"]')).toHaveValue("");
  await press(page, "Find text", "previous");
  await expect(form(page, "Find text").locator('input[data-name="find"]')).toHaveValue("TWO");
  await expect(form(page, "Find text").locator('input[data-name="case"]')).toBeChecked();
  // The window belongs to its document: it goes when the document does. (It is first dragged
  // off the document's close icon.)
  const title = (await form(page, "Find text").locator(".titlebar .title").boundingBox())!;
  await page.mouse.move(title.x + 30, title.y + 10);
  await page.mouse.down();
  await page.mouse.move(title.x + 330, title.y + 260, { steps: 4 });
  await page.mouse.up();
  await editor(page).locator(".titlebar .close").click();
  await box(page).locator("button", { hasText: "Discard" }).click();
  await expect(editor(page)).toHaveCount(0);
  await expect(form(page, "Find text")).toHaveCount(0);
});

test("Unsaved changes: a star in front of the title, gone when undone back to what was saved; closing asks, Discard closes", async ({ page }) => {
  test.setTimeout(120_000);
  const area = await edit(page, "");
  const title = editor(page).locator(".title");
  await expect(title).toHaveText("Untitled");
  await area.focus();
  await page.keyboard.type("x");
  await expect(title).toHaveText("* Untitled");
  // Undone back to the new, empty document: nothing to save. Redone: changed again.
  await page.keyboard.press("F8");
  await expect(area).toHaveValue("");
  await expect(title).toHaveText("Untitled");
  await page.keyboard.press("F9");
  await expect(area).toHaveValue("x");
  await expect(title).toHaveText("* Untitled");
  await editor(page).locator(".close").click();
  await expect(box(page).locator("p")).toHaveText("'Untitled.txt' has changes that are not saved.");
  await expect(box(page).locator(".title")).toHaveText("Message from Edit");
  await box(page).locator("button", { hasText: "Discard" }).click();
  await expect(editor(page)).toHaveCount(0);
  // The icon's menu (the Res file's): Info about Edit, Open... (the system's file chooser, ADR 0139: Escape cancels it),
  // and Quit, which with nothing unsaved ends it.
  const icon = page.locator('#iconbar .icon[data-icon-name="Edit"]');
  await icon.click({ button: "right" });
  await expect.poll(() => page.locator(".menu > .entry").evaluateAll((es) => es.map((e) => e.getAttribute("data-text")))).toEqual(["Info", "New document", "Open...", "Quit"]);
  await page.locator('.menu .entry[data-text="Open..."]').click();
  const chooser = page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: /^Edit asks for files$/ }) });
  await expect(chooser).toBeVisible({ timeout: 20_000 });
  await page.keyboard.press("Escape");
  await expect(chooser).toHaveCount(0);
  await icon.click({ button: "right" });
  await page.locator('.menu .entry[data-text="Info"]').hover();
  await expect(page.locator(".menu-info p").first()).toHaveText("About this program");
  await expect(page.locator(".menu-info p", { hasText: "Name:" })).toHaveText("Name: Edit");
  await page.locator('.menu .entry[data-text="Quit"]').click();
  await expect(icon).toHaveCount(0);
});

test("Text found: Replace, Last replace and End of file replace, each undone by F8", async ({ page }) => {
  test.setTimeout(120_000);
  const text = "cat dog cat\nCat bird cat\ncat\n";
  const area = await edit(page, text);
  await expect(editor(page).locator(".title")).toHaveText("* Untitled");
  // Replace replaces this match and goes on to the next.
  await find(page, area, { find: "cat", replace: "horse" });
  await expect.poll(() => caret(area)).toBe(0);
  await press(page, "Text found", "replace");
  await expect(area).toHaveValue("horse dog cat\nCat bird cat\ncat\n");
  await expect.poll(() => selected(area)).toBe("cat");
  expect(await caret(area)).toBe(10);
  // Continue passes one by; Last replace replaces one and stops.
  await press(page, "Text found", "continue");
  await expect.poll(() => selected(area)).toBe("Cat");
  await press(page, "Text found", "last");
  await expect(area).toHaveValue("horse dog cat\nhorse bird cat\ncat\n");
  await expect(form(page, "Text found")).toHaveCount(0);
  // F8 undoes the replacements one at a time.
  await area.focus();
  await page.keyboard.press("F8");
  await expect(area).toHaveValue("horse dog cat\nCat bird cat\ncat\n");
  await page.keyboard.press("F8");
  await expect(area).toHaveValue(text);
  // End of file replace does this match and all after it, not those before, and says how many.
  await top(page, area);
  await find(page, area, { find: "cat", replace: "ox" });
  await expect.poll(() => caret(area)).toBe(0);
  await press(page, "Text found", "continue");
  await expect.poll(() => caret(area)).toBe(8);
  await press(page, "Text found", "all");
  await told(page, "4 replaced.");
  await expect(area).toHaveValue("cat dog ox\nox bird ox\nox\n");
  await expect(form(page, "Text found")).toHaveCount(0);
  // It is one step to undo, and can be put back with F9.
  await area.focus();
  await page.keyboard.press("F8");
  await expect(area).toHaveValue(text);
  await page.keyboard.press("F9");
  await expect(area).toHaveValue("cat dog ox\nox bird ox\nox\n");
  await page.keyboard.press("F8");
  await expect(area).toHaveValue(text);
  // Case sensitive, and replacing with nothing.
  await top(page, area);
  await find(page, area, { find: "Cat ", sensitive: true });
  await expect.poll(() => caret(area)).toBe(12);
  await press(page, "Text found", "all");
  await told(page, "1 replaced.");
  await expect(area).toHaveValue("cat dog cat\nbird cat\ncat\n");
});

test("Magic characters: patterns in Find, and the found text in Replace with", async ({ page }) => {
  test.setTimeout(120_000);
  const text = "x=1\ty=22\nname: Ann.\nname: Bob?\nend\n";
  const area = await edit(page, text);
  // Without the tick, a backslash is a backslash.
  await find(page, area, { find: "\\d" });
  await told(page, "'\\d' was not found.");
  // \d is a digit, \a a letter or digit, \. any character, \n and \t newline and tab.
  await find(page, area, { find: "\\d\\d", magic: true });
  await expect.poll(() => selected(area)).toBe("22");
  await press(page, "Text found", "stop");
  await expect(form(page, "Text found")).toHaveCount(0);
  await top(page, area);
  await find(page, area, { find: "\\d\\t\\a", magic: true });
  await expect.poll(() => selected(area)).toBe("1\ty");
  await press(page, "Text found", "stop");
  await expect(form(page, "Text found")).toHaveCount(0);
  await top(page, area);
  await find(page, area, { find: "n\\.\\nn", magic: true });
  await expect.poll(() => selected(area)).toBe("n.\nn");
  await press(page, "Text found", "stop");
  await expect(form(page, "Text found")).toHaveCount(0);
  // A plain dot is only a dot, and \* is any string, as short as will do, within the line.
  await top(page, area);
  await find(page, area, { find: ".", magic: true }, "count");
  await told(page, "'.' was found once.");
  await find(page, area, { find: "name: \\*\\a\\n", magic: true }, "count");
  await told(page, "'name: \\*\\a\\n' was found 0 times.");
  await find(page, area, { find: "name: \\*\\.\\n", replace: "[\\&]\\x21\\\\", magic: true });
  await expect.poll(() => selected(area)).toBe("name: Ann.\n");
  // In Replace with, \& is what was found; \xXX is a character by its code; \\ is a backslash.
  await press(page, "Text found", "all");
  await told(page, "2 replaced.");
  await expect(area).toHaveValue("x=1\ty=22\n[name: Ann.\n]!\\[name: Bob?\n]!\\end\n");
  await area.focus();
  await page.keyboard.press("F8");
  await expect(area).toHaveValue(text);
});

test("Display: line numbers, and syntax colouring by the file's name, as the text is typed and undone", async ({ page }) => {
  test.setTimeout(120_000);
  const area = await edit(page, "int main(void) {\n  return 0; /* done */\n}\n");
  const win = editor(page);
  const choose = async (...path: string[]) => {
    await area.click({ button: "right", position: { x: 300, y: 200 } });
    for (const step of path.slice(0, -1)) await page.locator(`.menu .entry[data-text="${step}"]`).hover();
    return page.locator(`.menu .entry[data-text="${path.at(-1)}"]`);
  };
  // An untitled document is in no language, and lines are not numbered: the text area is as it always was.
  await expect(win.locator(".text-layer")).toHaveCount(0);
  await expect(await choose("Display", "Language", "Auto (None)")).toHaveClass(/ticked/);
  await page.keyboard.press("Escape");
  // Line numbers: a block a line in the layer behind the text, numbered in a gutter the text starts after.
  await (await choose("Display", "Line numbers")).click();
  await expect(win.locator(".content")).toHaveClass(/numbered/);
  await expect(win.locator(".text-layer .line")).toHaveCount(4);
  await expect(win.locator(".text-layer .line").nth(3)).toHaveAttribute("data-n", "4");
  expect(await win.locator(".text-layer .line").first().evaluate((l) => getComputedStyle(l, "::before").content)).toBe(`"1"`);
  expect(await area.evaluate((a) => parseFloat(getComputedStyle(a).paddingLeft))).toBeGreaterThan(20);
  await expect(win.locator(".text-layer .sx-keyword")).toHaveCount(0);
  // Saved as a C file, it is coloured as C.
  await area.click({ button: "right" });
  await page.locator('.menu .entry[data-text="Save as"]').hover();
  const save = page.locator('.window[data-kind="save"], .menu-save:visible');
  await save.locator("input").fill("/tmp/colour.c");
  await save.locator("input").press("Enter");
  await expect(win.locator(".title")).toHaveText("/tmp/colour.c");
  await expect(win.locator(".text-layer .sx-keyword")).toHaveText(["return"]);
  await expect(win.locator(".text-layer .sx-type")).toHaveText(["int", "void"]);
  await expect(win.locator(".text-layer .sx-comment")).toHaveText(["/* done */"]);
  // The text area's own text is not drawn: the layer's is what shows.
  expect(await area.evaluate((a) => getComputedStyle(a).color)).toBe("rgba(0, 0, 0, 0)");
  // Typing is coloured at once; a comment opened runs on to the next line's end of a comment, and undoing it puts them back.
  await area.focus();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("while (1) {}\n");
  await expect(win.locator(".text-layer .sx-keyword")).toHaveText(["return", "while"]);
  await page.keyboard.press("Control+Home");
  await page.keyboard.insertText("/*");
  await expect(win.locator(".text-layer .sx-keyword")).toHaveText(["while"]);
  await expect(win.locator(".text-layer .sx-type")).toHaveCount(0);
  await page.keyboard.press("F8");
  await expect(area).toHaveValue("int main(void) {\n  return 0; /* done */\n}\nwhile (1) {}\n");
  await expect(win.locator(".text-layer .sx-keyword")).toHaveText(["return", "while"]);
  await expect(win.locator(".text-layer .line")).toHaveCount(5);
  // Undo takes back the typing too, and the colouring follows.
  await page.keyboard.press("F8");
  await expect(area).toHaveValue("int main(void) {\n  return 0; /* done */\n}\n");
  await expect(win.locator(".text-layer .sx-keyword")).toHaveText(["return"]);
  // Without line numbers the colouring stays; without colouring too, the layer goes.
  await (await choose("Display", "Line numbers")).click();
  await expect(win.locator(".content")).not.toHaveClass(/numbered/);
  await expect(win.locator(".text-layer .sx-keyword")).toHaveText(["return"]);
  await (await choose("Display", "Syntax colouring")).click();
  await expect(win.locator(".text-layer")).toHaveCount(0);
  expect(await area.evaluate((a) => getComputedStyle(a).color)).not.toBe("rgba(0, 0, 0, 0)");
});

test("Misc ▸ Print hands the text to lpr, and the page prints it at once (the menu was the user's act on Edit)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium prints from a frame; Firefox from a tab");
  // (A hook stands in for the browser's print dialog, which no test can answer.)
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __printed: string[] }).__printed = seen;
    (window as unknown as { __ossysPrint: (frame: HTMLIFrameElement, name: string) => void }).__ossysPrint = (frame, name) => {
      void fetch(frame.src).then((r) => r.arrayBuffer()).then((b) => seen.push(`${name} ${new TextDecoder().decode(b.slice(0, 5))}`));
    };
  });
  const area = await edit(page, "Printed from Edit\n");
  await area.click({ button: "right", position: { x: 300, y: 200 } });
  await page.locator('.menu .entry[data-text="Misc"]').hover();
  await page.locator('.menu .entry[data-text="Print"]').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __printed: string[] }).__printed), { timeout: 30_000 }).toEqual(["Untitled.txt.pdf %PDF-"]);
  await expect(page.locator(".window.ask-open")).toHaveCount(0);
});

test("Scroll bars only when needed: a text wider than its window, given by Edit, has a bar to the adjust size icon", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  await openTerminal(page);
  // (By its kind: the test kit's locator is by position among the windows, which Edit's change.)
  const term = page.locator('.window[data-kind="terminal"]');
  await sh(page, term, `python -c "from ossys import wimp; wimp.set_option('windows.auto-scrollbars', 'on')"`);
  await sh(page, term, `printf '%0200d\\nshort\\n' 0 > /tmp/wide.txt && /bin/edit /tmp/wide.txt & echo started`);
  const win = editor(page);
  await expect(win.locator(".title")).toHaveText("/tmp/wide.txt", { timeout: 60_000 });
  // No vertical bar: the horizontal one runs to the adjust size icon, which ends where the window does (the contents
  // spanning both columns once shared their width between them, leaving the bar short and blank beyond the icon).
  await expect(win).toHaveClass(/no-vbar/);
  await expect(win).not.toHaveClass(/no-hbar/);
  const box = async (sel: string) => (await win.locator(sel).boundingBox())!;
  const [bar, icon, content] = [await box(".hbar"), await box(".resize"), await box(".content")];
  expect(Math.abs(bar.x + bar.width - icon.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(icon.x + icon.width - (content.x + content.width))).toBeLessThanOrEqual(1);
  // The slider was measured with its bar showing (and with the text Edit set): shorter than its trough, not the least size.
  const [slider, trough] = [await box(".hbar .slider"), await box(".hbar .trough")];
  expect(slider.width).toBeGreaterThan(14);
  expect(slider.width).toBeLessThan(trough.width);
});

// BBC BASIC programs kept tokenised (basic.c). The bytes are programs of our own, set out as BASIC V saves them.
const program = (...lines: [number, string][]) =>
  Buffer.concat([...lines.map(([n, hex]) => { const body = Buffer.from(hex.replace(/ /g, ""), "hex"); return Buffer.concat([Buffer.from([13, n >> 8, n & 255, body.length + 4]), body]); }), Buffer.from([13, 255])]);

test("BBC BASIC: a tokenised program is listed, saved unchanged byte for byte, and edited lines tokenised as BASIC does", async ({ page }) => {
  test.setTimeout(180_000);
  await boot(page);
  await openTerminal(page);
  // (By its kind: the test kit's locator is by position among the windows, which Edit's change. Moved to the right,
  // off where Edit's windows open.)
  const term = page.locator('.window[data-kind="terminal"]');
  const title = (await term.locator(".title").boundingBox())!;
  await page.mouse.move(title.x + 20, title.y + 8);
  await page.mouse.down();
  await page.mouse.move(title.x + 700, title.y + 300, { steps: 4 });
  await page.mouse.up();
  // A line run together as a cruncher leaves it (which BASIC would not tokenise so again), an empty line, a line out of
  // order, Latin-1 in a string, and a line BASIC typed in would make.
  const original = program([10, "dd f2 6c 61 f2 46 75"], [20, ""], [15, "20 f1 20 22 a9 22"], [30, "20 e0"]);
  const listing = `   10DEFPROClaPROCFu\n   20\n   15 PRINT "©"\n   30 END\n`;
  const bytes = async (path: string) => Buffer.from((await sh(page, term, `base64 -w0 ${path}; echo`)).trim(), "base64").toString("hex");
  await sh(page, term, `echo ${original.toString("base64")} | base64 -d > /tmp/prog,ffb && /bin/edit /tmp/prog,ffb & echo started`);
  const win = editor(page).filter({ hasText: "/tmp/prog,ffb" });
  await expect(win.locator(".title")).toHaveText("/tmp/prog,ffb", { timeout: 60_000 });
  const area = win.locator("textarea");
  await expect(area).toHaveValue(listing);
  await expect(win.locator(".text-layer .sx-keyword")).toHaveText(["DEF", "PRINT", "END"]);
  await expect(win.locator(".text-layer .sx-function")).toHaveText(["PROClaPROCFu"]);
  const save = async () => {
    await area.click({ button: "right", position: { x: 300, y: 200 } });
    await page.locator('.menu > .entry[data-text="Save"]').click();
  };
  // Saved unchanged: the same bytes.
  await save();
  await term.locator(".title").click();
  expect(await bytes("/tmp/prog,ffb")).toBe(original.toString("hex"));
  // One line changed and one added: only they are tokenised (TIMER a name, TOTAL as TO and TAL, TIME after = the
  // function, 10 after GOTO a line number), the rest keep their bytes.
  const end = listing.indexOf("END");
  await area.evaluate((a, at) => { const t = a as HTMLTextAreaElement; t.focus(); t.setSelectionRange(at, at + 3); }, end);
  await page.keyboard.insertText("TIMER=TIME:TOTAL=1:END");
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("   40 GOTO 10\n");
  await save();
  await expect(win.locator(".title")).toHaveText("/tmp/prog,ffb");
  await term.locator(".title").click();
  const edited = program([10, "dd f2 6c 61 f2 46 75"], [20, ""], [15, "20 f1 20 22 a9 22"], [30, "20 54 49 4d 45 52 3d 91 3a b8 54 41 4c 3d 31 3a e0"], [40, "20 e5 20 8d 54 4a 40"]);
  expect(await bytes("/tmp/prog,ffb")).toBe(edited.toString("hex"));
  // A line with no number among numbered ones cannot be saved: Edit says which, and writes nothing.
  await area.focus();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("PRINT\n");
  await save();
  await told(page, "Could not save '/tmp/prog,ffb': line 6 of the text has no line number (some lines have one, so every line needs one).");
  await term.locator(".title").click();
  expect(await bytes("/tmp/prog,ffb")).toBe(edited.toString("hex"));
  // A new file of the type, its lines unnumbered: numbered from 10 as TEXTLOAD numbers them.
  await sh(page, term, "/bin/edit /tmp/new,ffb & echo started");
  const fresh = editor(page).filter({ hasText: "/tmp/new,ffb" });
  await expect(fresh.locator(".title")).toHaveText("/tmp/new,ffb", { timeout: 30_000 });
  await fresh.locator("textarea").fill('PRINT "Hi"\nGOTO 10\n');
  await fresh.locator("textarea").click({ button: "right", position: { x: 300, y: 200 } });
  await page.locator('.menu > .entry[data-text="Save"]').click();
  await expect(fresh.locator(".title")).toHaveText("/tmp/new,ffb");
  await term.locator(".title").click();
  expect(await bytes("/tmp/new,ffb")).toBe(program([10, "f1 20 22 48 69 22"], [11, "e5 20 8d 54 4a 40"]).toString("hex"));
});

test("Latin-1 and CR LF: a file that is not UTF-8 is read a byte a character and saved so, its lines keeping their ends", async ({ page }) => {
  test.setTimeout(180_000);
  await boot(page);
  await openTerminal(page);
  const term = page.locator('.window[data-kind="terminal"]');
  const title = (await term.locator(".title").boundingBox())!;
  await page.mouse.move(title.x + 20, title.y + 8);
  await page.mouse.down();
  await page.mouse.move(title.x + 700, title.y + 300, { steps: 4 });
  await page.mouse.up();
  // (Marked: the shell may say a job is done in the same output.)
  const bytes = async (path: string) => Buffer.from(/B64:(\S*)/.exec(await sh(page, term, `echo B64:$(base64 -w0 ${path})`))?.[1] ?? "", "base64").toString("latin1");
  const open = async (path: string, content: string) => {
    await sh(page, term, `echo ${Buffer.from(content, "latin1").toString("base64")} | base64 -d > ${path} && /bin/edit ${path} & echo started`);
    const win = editor(page).filter({ hasText: path });
    await expect(win.locator(".title")).toHaveText(path, { timeout: 60_000 });
    const area = win.locator("textarea");
    const save = async () => {
      await area.click({ button: "right", position: { x: 300, y: 200 } });
      await page.locator('.menu > .entry[data-text="Save"]').click();
    };
    // (Replaces the first `old` in the text with `typed`, as typed.)
    const change = async (old: string, typed: string) => {
      const at = (await area.inputValue()).indexOf(old);
      await area.evaluate((a, range) => { const t = a as HTMLTextAreaElement; t.focus(); t.setSelectionRange(range.from, range.to); }, { from: at, to: at + old.length });
      await page.keyboard.insertText(typed);
    };
    return { win, area, save, change };
  };
  // Latin-1 (&80 is the euro, as Windows-1252 has it): saved unchanged, the same bytes; another line changed, only it.
  const latin = "Caf\xe9 \xa9 2026\nprice \x80 5\nlast\n";
  const a = await open("/tmp/latin.txt", latin);
  await expect(a.area).toHaveValue("Café © 2026\nprice € 5\nlast\n");
  await a.save();
  await term.locator(".title").click();
  expect(await bytes("/tmp/latin.txt")).toBe(latin);
  await a.change("last", "über");
  await a.save();
  await expect(a.win.locator(".title")).toHaveText("/tmp/latin.txt");
  await term.locator(".title").click();
  expect(await bytes("/tmp/latin.txt")).toBe("Caf\xe9 \xa9 2026\nprice \x80 5\n\xfcber\n");
  // A character Latin-1 has none for: Edit says where, and writes nothing.
  await a.change("über", "→");
  await a.save();
  await told(page, `Could not save '/tmp/latin.txt': line 3 has "→" (U+2192), which Latin-1 cannot hold.`);
  await term.locator(".title").click();
  expect(await bytes("/tmp/latin.txt")).toBe("Caf\xe9 \xa9 2026\nprice \x80 5\n\xfcber\n");
  // Lines ending in CR LF keep them.
  const c = await open("/tmp/crlf.txt", "one\r\ntwo\r\nthree\r\n");
  await expect(c.area).toHaveValue("one\ntwo\nthree\n");
  await c.change("two", "2");
  await c.save();
  await expect(c.win.locator(".title")).toHaveText("/tmp/crlf.txt");
  await term.locator(".title").click();
  expect(await bytes("/tmp/crlf.txt")).toBe("one\r\n2\r\nthree\r\n");
});

// Recovery copies (recover.c): while a document has unsaved changes, Edit keeps a copy in /home/!Boot/Recovery (here /home is
// a host folder, which a development build stands in for with a folder of OPFS: storage.spec.ts), gone once it is saved or
// discarded; an untitled document's sealed. After a reload the Filer says once that there are some; Open Edit offers each, one box at a time: Recover opens
// it unsaved under its name (saying the file has changed since, so that Save asks where), Discard deletes the copy.
test("Recovery copies: kept while changes are unsaved, gone when discarded; after a reload offered, and Recover or Discard", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "a host folder as /home is Chromium's");
  test.setTimeout(240_000);
  await page.addInitScript(() => localStorage.setItem("ossys-storage-dev", JSON.stringify({ folder: "edit-home" })));
  const copies = () => page.evaluate(async () => {
    try {
      let at = await (await navigator.storage.getDirectory()).getDirectoryHandle("edit-home");
      for (const name of ["!Boot", "Recovery"]) at = await at.getDirectoryHandle(name);
      const names: string[] = [];
      for await (const name of (at as unknown as { keys(): AsyncIterable<string> }).keys()) if (!name.startsWith(".")) names.push(name);
      return names.length;
    } catch { return 0; }
  });
  await boot(page);
  const term = await openTerminal(page);
  const run = async (line: string) => { await term.locator(".titlebar .title").click(); return sh(page, term, line); };
  await run("/apps/!Configure/!Run Storage >/dev/null 2>&1 &");
  const pane = form(page, "Storage configuration");
  await expect(pane.locator('select[data-name="provider"] option', { hasText: "A host folder" })).toHaveCount(1, { timeout: 60_000 });
  await pickFrom(pane.locator('select[data-name="provider"]'), "A host folder");
  await pane.locator('button[data-name="connect"]').click();
  await expect(pane).toContainText("connected", { timeout: 30_000 });
  await pane.locator(".titlebar .close").click();
  // Edit (its copies due 0.3 s after a pause) with a file and an untitled document, each changed.
  await run("printf 'first\\n' > /home/a.txt; printf 'b\\n' > /home/b.txt; EDIT_RECOVERY_MS=300 /apps/!Edit/!Run /home/a.txt >/dev/null 2>&1 &");
  const doc = (title: string) => editor(page).filter({ has: page.locator(".title", { hasText: title }) });
  await expect(doc("/home/a.txt")).toBeVisible({ timeout: 60_000 });
  await doc("/home/a.txt").locator("textarea").fill("first\nchanged here\n");
  await run("/apps/!Edit/!Run; /apps/!Edit/!Run /home/b.txt");
  await doc("Untitled").locator("textarea").fill("never saved");
  await doc("/home/b.txt").locator("textarea").fill("b, changed");
  await expect.poll(copies, { timeout: 30_000 }).toBe(3);
  // The untitled document's copy is sealed (with the account's key: here the development one): no plain text of it.
  const texts = () => page.evaluate(async () => {
    let at = await (await navigator.storage.getDirectory()).getDirectoryHandle("edit-home");
    for (const name of ["!Boot", "Recovery"]) at = await at.getDirectoryHandle(name);
    const out: string[] = [];
    for await (const [name, h] of (at as unknown as { entries(): AsyncIterable<[string, FileSystemFileHandle]> }).entries()) if (!name.startsWith(".")) out.push(await (await h.getFile()).text());
    return out;
  });
  const sealedCopies = (await texts()).filter((t) => t.startsWith("OSSYS-SEALED 2\n"));
  expect(sealedCopies.length).toBe(1);
  expect((await texts()).some((t) => t.includes("never saved"))).toBe(false);
  // Discarded: its copy goes at once.
  await doc("/home/b.txt").locator(".close").click();
  await box(page).locator("button", { hasText: "Discard" }).click();
  await expect.poll(copies, { timeout: 10_000 }).toBe(2);
  // Copies of another Edit still running (the same /home in another browser: its mark renewed a moment ago) are not
  // offered; nor, once its mark is stale, those of one a kept suspended session holds (by its pid); then they are.
  const offer = box(page).filter({ has: page.locator(".title", { hasText: "Message from Edit" }) });
  const R = "/home/!Boot/Recovery";
  const live = (alive: string) => `printf 'OSSys Edit live 1\\npid 4242\\nalive %s\\nevery 60000\\n' ${alive} > '${R}/.e1234abc.live'`;
  await run(`printf 'OSSys Edit recovery 1\\npath \\nmtime 0.0\\nwritten 0\\n\\nfrom elsewhere' > '${R}/e1234abc-1'; ${live("$(($(date +%s)*1000))")}`);
  for (const step of ["", `mkdir -p '/home/!Boot/snapshots/kept' && printf '{"resume":["program\\\\t4242\\\\t/apps/!Edit/!RunImage"]}' > '/home/!Boot/snapshots/kept/session.json'; ${live("1000")}`,
    // (A session whose details are sealed: its desktop programs by pid and path alone, as the Wimp keeps them in session.json.)
    `printf '{"format":3,"tasks":["Edit"],"programs":["program\\\\t4242\\\\t/apps/!Edit/!RunImage"]}' > '/home/!Boot/snapshots/kept/session.json'`]) {
    if (step) await run(step);
    await run("/apps/!Edit/!Run --recover");
    await expect(offer).toContainText("There are no documents to recover");
    await offer.locator("button", { hasText: "OK" }).click();
    await expect(offer).toHaveCount(0);
  }
  await run("rm -r '/home/!Boot/snapshots/kept'; /apps/!Edit/!Run --recover");
  await expect(offer).toContainText("An untitled document had changes that were not saved");
  await offer.locator("button", { hasText: "Discard" }).click();
  await expect.poll(copies, { timeout: 10_000 }).toBe(2);
  // (Its owner's mark goes with its last copy, at the next offer.)
  await run("/apps/!Edit/!Run --recover");
  await expect(offer).toContainText("There are no documents to recover");
  await offer.locator("button", { hasText: "OK" }).click();
  expect(await run(`ls -a '${R}' | grep -c e1234abc`)).toBe("0\n");
  // A copy of a document outside /home (here /tmp) is never made: its text stays where the user put it.
  await run("printf 'scratch\\n' > /tmp/s.txt; /apps/!Edit/!Run /tmp/s.txt");
  await doc("/tmp/s.txt").locator("textarea").fill("scratch, changed");
  await page.waitForTimeout(2000);
  expect(await copies()).toBe(2);
  await doc("/tmp/s.txt").locator(".close").click();
  await box(page).locator("button", { hasText: "Discard" }).click();
  // The file changed elsewhere since the copy was made; then the tab is gone, as by a crash (and kept so a moment, so
  // that this Edit's mark, renewed every 0.6 s here, is stale when OSSys starts again: five renewals, but never under 5 s).
  await run("sleep 1; echo elsewhere > /home/a.txt");
  await page.goto("about:blank");
  await page.waitForTimeout(6000);
  await boot(page);
  const filer = box(page).filter({ has: page.locator(".title", { hasText: "Message from Filer" }) });
  await expect(filer).toContainText("Edit kept copies of 2 documents", { timeout: 60_000 });
  await filer.locator("button", { hasText: "Open Edit" }).click();
  // (One box at a time: the next comes as the one before is answered.)
  for (let i = 0, was = ""; i < 2; i++) {
    await expect.poll(async () => (await offer.count()) === 1 && (await offer.locator("p").innerText()) !== was, { timeout: 60_000 }).toBe(true);
    was = await offer.locator("p").innerText();
    if (/untitled document/.test(was)) await offer.locator("button", { hasText: "Recover" }).click();
    else {
      expect(was).toContain("'a.txt' (/home/a.txt) had changes that were not saved");
      expect(was).toContain("The file has changed since the copy was made");
      await offer.locator("button", { hasText: "Recover" }).click();
    }
  }
  await expect(offer).toHaveCount(0);
  await expect(doc("/home/a.txt").locator(".title")).toHaveText("* /home/a.txt (changed since)");
  await expect(doc("/home/a.txt").locator("textarea")).toHaveValue("first\nchanged here\n");
  // (The untitled document opened again from its sealed copy, which carries on as its own, still sealed.)
  await expect(doc("Untitled").locator("textarea")).toHaveValue("never saved");
  expect(await copies()).toBe(2);
  expect((await texts()).filter((t) => t.startsWith("OSSYS-SEALED 2\n")).length).toBe(1);
  // Changed again and copied again, it still holds the file's time from before it changed elsewhere, so that another
  // crash before a save still says so (before: the file's new time, and no warning).
  const copyText = () => page.evaluate(async () => {
    let at = await (await navigator.storage.getDirectory()).getDirectoryHandle("edit-home");
    for (const name of ["!Boot", "Recovery"]) at = await at.getDirectoryHandle(name);
    for await (const [name, h] of (at as unknown as { entries(): AsyncIterable<[string, FileSystemFileHandle]> }).entries()) if (!name.startsWith(".")) { const t = await (await h.getFile()).text(); if (t.includes("path /home/a.txt")) return t; }
    return "";
  });
  const before = /^mtime .*$/m.exec(await copyText())?.[0];
  await doc("/home/a.txt").locator("textarea").fill("first\nchanged here\nand again\n");
  // (This Edit, started by the Filer, has the usual pause: 30 s.)
  await expect.poll(copyText, { timeout: 45_000 }).toContain("and again");
  expect(/^mtime .*$/m.exec(await copyText())?.[0]).toBe(before);
  // Save does not write over the file changed elsewhere: it asks where.
  await doc("/home/a.txt").locator("textarea").focus();
  await page.keyboard.press("Control+s");
  await expect(page.locator('.window[data-kind="save"]')).toBeVisible();
});
