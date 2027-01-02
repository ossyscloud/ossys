import { expect, test, type Locator, type Page } from "@playwright/test";
import { boot, item, openTerminal, sh, viewer } from "@ossys/test-kit/e2e";

// !Find (packages/apps/Utilities/!Find): files searched by name and by contents, from the Filer's menu and from Apps.

test.use({ actionTimeout: 20_000 });

/** A Find window, by its title ("Find", or "Find: <directory>" once it has searched). */
const finder = (page: Page, title: RegExp): Locator => page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: title }) });
const field = (win: Locator, name: string): Locator => win.locator(`.toolbar input[data-name="${name}"]`);
const go = (win: Locator): Locator => win.locator('.toolbar button[data-name="go"]');
const status = (win: Locator): Locator => win.locator(":scope > .status");

test("Find: by name with a wildcard from the Filer's menu, by contents with the line, a binary skipped, a result opened, Stop, a mounted folder, and from Apps", async ({ page }) => {
  test.setTimeout(240_000);
  await boot(page);
  const term = await openTerminal(page);
  expect(await sh(page, term, "mkdir -p work/sub; printf 'one\\nthe Needle is here\\nthree\\n' > work/notes.txt; echo x > work/sub/Report-1.md; printf 'a\\0needle' > work/blob.bin; echo x > /var/tmp/apart-1.txt")).toBe("");
  await term.locator(".close").click();

  // Find on a viewer's menu: what is typed is looked for by name, in that directory and below, in Find's window.
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  await item(viewer(page, "/home"), "work").dblclick();
  await viewer(page, "/home/work").locator(".content").click({ button: "right", position: { x: 300, y: 150 } });
  await page.locator('.menu > .entry[data-text="Find"]').hover();
  await page.locator('.menu input[aria-label="Find"]').fill("rep*.MD");
  await page.locator('.menu input[aria-label="Find"]').press("Enter");
  await expect(finder(page, /^Find: \/home\/work$/)).toHaveCount(1, { timeout: 60_000 });
  const find = finder(page, /^Find/);
  // (A pattern is the whole name's, whatever its case: the path is from the directory searched.)
  await expect(find.locator(".item span")).toHaveText(["sub/Report-1.md"]);
  await expect(status(find)).toHaveText("Finished: 1 found in 3 files.");
  await expect(field(find, "in")).toHaveValue("/home/work");

  // Names and contents: the line found, with its number; the file with a zero byte is skipped, and counted.
  await find.locator('.toolbar select[data-name="what"]').selectOption("Names and contents");
  await field(find, "text").fill("needle");
  await field(find, "text").press("Enter");
  await expect(find.locator(".item span")).toHaveText(["notes.txt"]);
  await expect(find.locator(".item small")).toHaveText(["line 2: the Needle is here"]);
  await expect(status(find)).toHaveText("Finished: 1 found in 3 files; 1 skipped: 1 binary.");

  // The menu button on what was found has Open and Open its directory; a double-click opens it, in Edit.
  await find.locator(".item").click({ button: "right" });
  await expect(page.locator(".menu > .entry")).toHaveText(["Open", "Open its directory", "Help"]);
  await page.keyboard.press("Escape");
  await find.locator(".item").dblclick();
  const edit = page.locator('.window[data-kind="text"]').filter({ has: page.locator(".title", { hasText: "notes.txt" }) });
  await expect(edit.locator("textarea")).toHaveValue(/the Needle is here/, { timeout: 60_000 });
  await edit.locator(".close").click();

  // Stop: a search of the whole image is stopped at once, and says how far it got.
  await field(find, "in").fill("/");
  await field(find, "text").fill("e");
  await find.locator('.toolbar select[data-name="what"]').selectOption("Names");
  await go(find).click();
  await expect(go(find)).toHaveText("Stop");
  await go(find).click();
  await expect(status(find)).toHaveText(/^Stopped: [\d,]+ found in [\d,]+ files?/);
  await expect(go(find)).toHaveText("Search");

  // Mounted folders (/var/tmp, and /var/cache/models of the language models) are not entered, and are offered: what is found there joins what is listed.
  await field(find, "in").fill("/var");
  await field(find, "text").fill("apart-");
  await go(find).click();
  await expect(status(find)).toHaveText(/^Finished: 0 found in \d+ files?; 2 mounted folders not entered\.$/);
  await find.locator('.toolbar button[data-name="more"]', { hasText: "Search 2 mounted folders too" }).click();
  await expect(find.locator(".item span")).toHaveText(["tmp/apart-1.txt"]);
  await expect(status(find)).toHaveText(/^Finished: 1 found in \d+ files?\.$/);
  await expect(find.locator('.toolbar button[data-name="more"]')).toHaveCount(0);
  await find.locator(".close").click();

  // And from Apps: Find is in Utilities, and opens on the home directory with nothing searched.
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "Utilities").dblclick();
  await item(viewer(page, "/apps/Utilities"), "!Find").dblclick();
  await expect(field(finder(page, /^Find$/), "in")).toHaveValue("/home", { timeout: 60_000 });
  await expect(page.locator('img.sprite[data-sprite-name="!find"]').first()).toHaveAttribute("src", /^blob:/);
});
