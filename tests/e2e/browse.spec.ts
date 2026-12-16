import { spawn, type ChildProcess } from "node:child_process";
import { pickFrom } from "./shell";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { expect, test, type FrameLocator, type Locator, type Page } from "@playwright/test";

// !Browse, the web browser, and the document windows it is built on: Reader mode
// (a cleaned copy of a page, shown where nothing can run), Framed mode (the site itself, where
// it and the browser allow), and Tab (the host browser, only on the user's say-so). The tests
// that go out to the internet skip when this machine has no way out. The last part is an
// adversarial suite: hostile HTML must never run anything, anywhere.

// (A press that cannot happen, because something covers its target, fails rather than waits.)
test.use({ actionTimeout: 20_000 });

const SHOTS = process.env.BROWSE_SHOTS;
const viewer = (page: Page, path: string) => page.locator(`.window[data-kind="icons"]`).filter({ has: page.locator(".title", { hasText: new RegExp(`^${path}( —.*)?$`) }) });
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name.replace(/[.!]/g, "\\$&")}$`) }) });
const browser = (page: Page) => page.locator('.window[data-kind="document"]');
const textOf = (win: Locator) => win.locator(".window-text");
const status = (win: Locator) => win.locator(":scope > .status");
const address = (win: Locator) => win.locator('.toolbar input[data-name="url"]');
const button = (win: Locator, name: string) => win.locator(`.toolbar button[data-name="${name}"]`);
/** The cleaned document inside a document window (the reader frame). */
const reader = (win: Locator) => win.frameLocator("iframe.reader");

async function online(): Promise<boolean> {
  try { return (await fetch("https://example.com/", { method: "HEAD", signal: AbortSignal.timeout(8000) })).ok; } catch { return false; }
}

async function boot(page: Page) {
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
}

/** Opens a Terminal window and runs a command in it, waiting for the prompt to come back. */
async function sh(page: Page, line: string): Promise<string> {
  // (A Terminal's window, not the console the Filer gave a program it started.)
  const terminals = () => page.locator('.window[data-kind="terminal"]').filter({ has: page.locator(".title", { hasText: /^Terminal$/ }) });
  let term = terminals().first();
  if ((await term.count()) === 0) {
    await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
    term = terminals().first();
    await expect(textOf(term)).toHaveText(/\$ $/, { timeout: 20_000 });
  }
  // (To the front first: another window may be over it.)
  await term.dispatchEvent("pointerdown");
  await term.locator(".content").click();
  // The answer starts after a mark the shell prints (worked out, so that the command's echo,
  // wrapped or not, cannot be taken for it), and is put in at once, as a paste would be.
  const mark = `@@${Math.floor(Math.random() * 1e6)}@@`;
  await page.keyboard.insertText(`printf '%s%s\\n' '${mark.slice(0, 3)}' '${mark.slice(3)}'; ${line}`);
  await page.keyboard.press("Enter");
  await expect(async () => {
    const now = (await textOf(term).textContent()) ?? "";
    expect(now).toContain(`${mark}\n`);
    expect(now).toMatch(/\$ $/);
  }).toPass({ timeout: 30_000 });
  const now = (await textOf(term).textContent()) ?? "";
  return now.slice(now.lastIndexOf(`${mark}\n`) + mark.length + 1, now.lastIndexOf("\n") + 1);
}

/** Writes a file into the filing system, through a Terminal (base64, so that any bytes survive the typing). */
async function put(page: Page, path: string, content: string) {
  const b64 = Buffer.from(content, "utf8").toString("base64");
  // (In pieces: a terminal line has a limit.)
  await sh(page, `: > ${path}.b64`);
  for (let i = 0; i < b64.length; i += 3000) await sh(page, `printf %s '${b64.slice(i, i + 3000)}' >> ${path}.b64`);
  expect(await sh(page, `base64 -d ${path}.b64 > ${path} && rm ${path}.b64 && echo ok`)).toBe("ok\n");
}

/** Starts Browse from Apps ▸ Internet and waits for its home page. */
async function startBrowse(page: Page): Promise<Locator> {
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "Internet").dblclick();
  await item(viewer(page, "/apps/Internet"), "!Browse").dblclick();
  const win = browser(page).first();
  await expect(win.locator(".title")).toHaveText("Browse — Browse", { timeout: 60_000 });
  await expect(textOf(win)).toContainText("Browse shows each page in one of three ways");
  return win;
}

/** Types an address into a Browse window's field and presses Return. */
async function go(win: Locator, to: string) {
  await address(win).fill(to);
  await address(win).press("Enter");
}

/** Chooses an entry from a window's menu, by the path of entries to it. */
async function choose(page: Page, win: Locator, ...path: string[]) {
  // (On the toolbar: the menu button there works whatever the window shows, a framed site too.)
  await win.dispatchEvent("pointerdown");
  await button(win, "home").click({ button: "right" });
  for (const step of path.slice(0, -1)) await page.locator(`.menu .entry[data-text="${step}"]`).first().hover();
  await page.locator(`.menu .entry[data-text="${path.at(-1)}"]`).first().click();
}

test("Browse starts on its home page, in Reader mode, with a toolbar and a status line", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const win = await startBrowse(page);
  await expect(page.locator('#iconbar .icon[data-icon-name="Browse"]')).toBeVisible();
  await expect(win.locator(".toolbar button")).toHaveText(["◁ Back", "Forward ▷", "Reload", "Stop", "Home", "Tab ↗"]);
  await expect(button(win, "back")).toBeDisabled();
  await expect(address(win)).toHaveValue("/apps/Internet/!Browse/Home.html");
  await expect(status(win)).toHaveText("Reader: done.");
  const doc = reader(win);
  await expect(doc.locator("h1")).toHaveText("Browse");
  await expect(doc.locator("h2")).toHaveText(["Reader", "Framed", "Tab", "Files"]);
  // Links carry where they lead, made whole, and no href (the desktop follows them, not the frame).
  const link = doc.locator("a", { hasText: "GitHub" });
  await expect(link).toHaveAttribute("data-href", "https://github.com/");
  expect(await link.getAttribute("href")).toBeNull();
  // The link under the pointer shows in the status line.
  await link.hover();
  await expect(status(win)).toHaveText("https://github.com/");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/home-${test.info().project.name}.png` });
});

/** A picture, one pixel, as PNG. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PAGE_A = `<!doctype html><html><head><title>Page A</title></head><body>
<h1>Alpha</h1><h2>The list</h2><ul><li>one</li><li>two</li><li>three</li></ul>
<table><tr><th>Key</th><th>Value</th></tr><tr><td>x</td><td>1</td></tr><tr><td>y</td><td>2</td></tr></table>
<p>A <a href="b.html#end">link to B</a>, an <em>emphasis</em>, some <code>code</code>.</p>
<p><img alt="a dot" src="data:image/png;base64,${PNG}"> and <img alt="beside" src="pic.png"> and <img alt="missing" src="nowhere.png"></p>
<pre>preformatted
  text</pre><blockquote>A quotation, findable: zebra.</blockquote>
${"<p>Filler to scroll by.</p>".repeat(40)}<p>The second zebra.</p></body></html>`;
const PAGE_B = `<!doctype html><html><head><meta charset="utf-8"><title>Page B</title></head><body><h1>Beta</h1>
<p><a href="a.html">Back to A</a></p>${"<p>More filler.</p>".repeat(60)}<p id="end">The end of B.</p></body></html>`;

/** Puts the two pages (and a picture beside them) in /home/site. */
async function site(page: Page) {
  await sh(page, "mkdir -p /home/site");
  await put(page, "/home/site/a.html", PAGE_A);
  await put(page, "/home/site/b.html", PAGE_B);
  await sh(page, `printf %s '${PNG}' | base64 -d > /home/site/pic.png`);
}

test("Reader shows a local HTML file: headings, a list, a table, pictures; links, Back and Forward", async ({ page }) => {
  test.setTimeout(180_000);
  await boot(page);
  await site(page);
  const win = await startBrowse(page);
  await go(win, "/home/site/a.html");
  await expect(win.locator(".title")).toHaveText("Page A — Browse");
  const doc = reader(win);
  await expect(doc.locator("h1")).toHaveText("Alpha");
  await expect(doc.locator("li")).toHaveText(["one", "two", "three"]);
  await expect(doc.locator("td")).toHaveText(["x", "1", "y", "2"]);
  await expect(doc.locator("pre")).toHaveText("preformatted\n  text");
  // The picture given as a data: URL shows; the one beside the file is fetched from the filing
  // system and shown the same way; one that is not there leaves its description.
  await expect(doc.locator('img[alt="a dot"]')).toHaveJSProperty("naturalWidth", 1);
  await expect(doc.locator('img[alt="beside"]')).toHaveJSProperty("naturalWidth", 1, { timeout: 20_000 });
  await expect(doc.locator(".alt")).toHaveText("missing");
  await expect(status(win)).toHaveText("Reader: done. 1 picture could not be fetched.");
  // A link is followed: to the other file, at its anchor.
  await doc.locator("a", { hasText: "link to B" }).click();
  await expect(win.locator(".title")).toHaveText("Page B — Browse");
  await expect(address(win)).toHaveValue("/home/site/b.html#end");
  await expect.poll(() => doc.locator("html").evaluate((h) => h.scrollTop)).toBeGreaterThan(200);
  await expect(button(win, "back")).toBeEnabled();
  await expect(button(win, "forward")).toBeDisabled();
  // Back, and Forward again.
  await button(win, "back").click();
  await expect(win.locator(".title")).toHaveText("Page A — Browse");
  await expect(button(win, "forward")).toBeEnabled();
  await button(win, "forward").click();
  await expect(win.locator(".title")).toHaveText("Page B — Browse");
  await doc.locator("a", { hasText: "Back to A" }).click();
  await expect(win.locator(".title")).toHaveText("Page A — Browse");
  await expect(button(win, "forward")).toBeDisabled();
  // Home goes home.
  await button(win, "home").click();
  await expect(win.locator(".title")).toHaveText("Browse — Browse");
  if (SHOTS) {
    await go(win, "/home/site/a.html");
    await expect(doc.locator('img[alt="beside"]')).toHaveJSProperty("naturalWidth", 1, { timeout: 20_000 });
    await page.screenshot({ path: `${SHOTS}/local-${test.info().project.name}.png` });
  }
});

test("a double-click on an HTML file in the Filer opens it in Browse; with Shift, as text in Edit", async ({ page }) => {
  test.setTimeout(180_000);
  await boot(page);
  await site(page);
  // (Browse's !Boot, which ties .html files to it, was acted on when the Filer started.)
  const win = await startBrowse(page);
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  await item(viewer(page, "/home"), "site").dblclick();
  await item(viewer(page, "/home/site"), "a.html").dblclick();
  // Browse is running, so it is handed the file: a second window, not a second Browse.
  await expect(browser(page)).toHaveCount(2);
  await expect(browser(page).nth(1).locator(".title")).toHaveText("Page A — Browse", { timeout: 30_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Browse"]')).toHaveCount(1);
  await expect(item(viewer(page, "/home/site"), "a.html")).toHaveAttribute("data-sprite", "file_html");
  // (The viewer is brought to the front first: Browse's new window may be over it.)
  await viewer(page, "/home/site").locator(".titlebar .title").click();
  await item(viewer(page, "/home/site"), "b.html").dblclick({ modifiers: ["Shift"] });
  const edit = page.locator('.window[data-kind="text"]');
  await expect(edit.locator(".title")).toHaveText("/home/site/b.html", { timeout: 60_000 });
  await expect(edit.locator("textarea")).toHaveValue(/<h1>Beta<\/h1>/);
  await expect(win).toBeVisible();
  // From a terminal, `browse` hands Browse a file (or an address) and is done at once.
  expect(await sh(page, "cd /home/site && browse b.html; echo $?")).toBe("0\n");
  await expect(browser(page)).toHaveCount(3);
  await expect(browser(page).nth(2).locator(".title")).toHaveText("Page B — Browse", { timeout: 30_000 });
});

test("Find, text size, the hotlist, Save as HTML and as text, and View source in Edit", async ({ page }) => {
  test.setTimeout(240_000);
  await boot(page);
  await site(page);
  const win = await startBrowse(page);
  await go(win, "/home/site/a.html");
  await expect(win.locator(".title")).toHaveText("Page A — Browse");
  const doc = reader(win);
  const selected = () => doc.locator("body").evaluate(() => document.getSelection()?.toString() ?? "");
  // Find (F4, in the page): Next finds each in turn, going round; Previous goes back.
  await doc.locator("h1").click();
  await page.keyboard.press("F4");
  const find = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: /^Find$/ }) });
  await find.locator('input[data-name="text"]').fill("zebra");
  await find.locator('button[data-name="next"]').click();
  await expect.poll(selected).toBe("zebra");
  const first = await doc.locator("html").evaluate((h) => h.scrollTop);
  await find.locator('button[data-name="next"]').click();
  await expect.poll(() => doc.locator("html").evaluate((h) => h.scrollTop)).toBeGreaterThan(first);
  await find.locator('input[data-name="text"]').fill("quagga");
  await find.locator('button[data-name="next"]').click();
  const box = page.locator('.window[data-kind="box"]');
  await expect(box.locator("p")).toHaveText("'quagga' was not found.");
  await box.locator("button", { hasText: "OK" }).click();
  await find.locator(".titlebar .close").click();
  // Text size, from the View menu.
  await choose(page, win, "View", "Text size", "24");
  await expect.poll(() => doc.locator("html").evaluate((h) => getComputedStyle(h).fontSize)).toBe("24px");
  // The hotlist: add this page, go elsewhere, and come back through it.
  await choose(page, win, "Hotlist", "Add this page");
  await button(win, "home").click();
  await expect(win.locator(".title")).toHaveText("Browse — Browse");
  await choose(page, win, "Hotlist", "Page A");
  await expect(win.locator(".title")).toHaveText("Page A — Browse");
  expect(await page.evaluate(() => localStorage.getItem("ossys-options"))).toContain("/home/site/a.html");
  // Save as HTML: the save box, with a whole path typed and OK.
  await choose(page, win, "Page", "Save as HTML");
  const save = page.locator('.window[data-kind="save"], .menu-save:visible');
  await save.locator("input").fill("/home/copy.html");
  await save.locator("button", { hasText: "OK" }).click();
  await expect(save).toHaveCount(0);
  await choose(page, win, "Page", "Save as text");
  await save.locator("input").fill("/home/copy.txt");
  await save.locator("button", { hasText: "OK" }).click();
  // (Short commands: one that wraps on the terminal's line would confuse the reading of its answer.)
  expect(await sh(page, "md5sum < /home/copy.html")).toBe(await sh(page, "md5sum < /home/site/a.html"));
  expect(await sh(page, "grep -c zebra /home/copy.txt")).toBe("2\n");
  expect(await sh(page, "head -n 1 /home/copy.txt")).toBe("Alpha\n");
  if (SHOTS) {
    await win.dispatchEvent("pointerdown");
    await button(win, "home").click({ button: "right" });
    await page.locator('.menu .entry[data-text="View"]').hover();
    await page.screenshot({ path: `${SHOTS}/menu-open-${test.info().project.name}.png` });
    await page.keyboard.press("Escape");
  }
  // View source opens the page as it came in Edit.
  await choose(page, win, "Page", "View source");
  const edit = page.locator('.window[data-kind="text"]');
  await expect(edit.locator("textarea")).toHaveValue(/<h2>The list<\/h2>/, { timeout: 60_000 });
  await expect(edit.locator(".title")).toHaveText("/tmp/a.html-source.txt");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/menu-${test.info().project.name}.png` });
});

test("Open in a browser tab: a click on Tab opens one; a program asking by itself only gets a box", async ({ page }) => {
  test.setTimeout(180_000);
  await boot(page);
  // (The tab and the pages are not fetched for real: whatever the network, this is about the opening.)
  await page.context().route("https://example.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>Example</title>stand-in" }));
  const win = await startBrowse(page);
  await go(win, "https://example.com/");
  await expect(address(win)).toHaveValue("https://example.com/");
  await expect(button(win, "tab")).toBeEnabled({ timeout: 30_000 });
  const popup = page.waitForEvent("popup");
  await button(win, "tab").click();
  expect((await popup).url()).toBe("https://example.com/");
  // A program that asks with nobody having pressed anything of its own: the page asks the user,
  // showing the address, and nothing opens unless they say so.
  let popups = 0;
  page.on("popup", () => popups++);
  await sh(page, `python -c "from ossys import wimp; wimp.open_url('https://example.com/?leak=secret')"`);
  const box = page.locator('.window.ask-open');
  await expect(box.locator("p")).toContainText("https://example.com/?leak=secret");
  await page.waitForTimeout(1500);
  expect(popups).toBe(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/ask-open-${test.info().project.name}.png` });
  // Return presses Cancel, the default: a Return meant for something else opens nothing.
  await expect(box.locator(".buttons button")).toHaveText(["Open", "Cancel"]);
  await page.keyboard.press("Enter");
  await expect(box).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(popups).toBe(0);
  // Saying Open opens it (the user's own click on the page).
  await sh(page, `python -c "from ossys import wimp; wimp.open_url('https://example.com/?asked=1')"`);
  const asked = page.waitForEvent("popup");
  await box.locator("button", { hasText: "Open" }).click();
  expect((await asked).url()).toBe("https://example.com/?asked=1");
  // Only the web: anything else is refused before it reaches the page.
  await put(page, "/home/urls.py", `from ossys import wimp
for u in ("javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "blob:x", "https://user:pw@example.com/"):
    try:
        wimp.open_url(u)
        print("opened", u)
    except Exception:
        print("refused")
`);
  expect(await sh(page, "python /home/urls.py")).toBe("refused\n".repeat(5));
  await expect(box).toHaveCount(0);
  expect(popups).toBe(1);
});

test("[internet] Reader fetches a page that allows it, with its pictures; Wikipedia through its API", async ({ page }) => {
  test.setTimeout(180_000);
  test.skip(!(await online()), "no way out to the internet from here");
  await boot(page);
  const win = await startBrowse(page);
  await choose(page, win, "View", "Reader");
  // (Choosing a mode shows the page again, and the home page already said "Reader: done.": on a loaded
  // machine that showing may come after the address is typed, putting the home page's back. Typed again then.)
  const README = "https://raw.githubusercontent.com/python/cpython/main/README.rst";
  await expect(async () => {
    if ((await address(win).inputValue()) !== README) await go(win, README);
    await expect(reader(win).locator("pre")).toContainText("This is Python version 3", { timeout: 15_000 });
  }).toPass({ timeout: 90_000 });
  await go(win, "https://en.wikipedia.org/wiki/RISC_OS");
  await expect(reader(win).locator("body")).toContainText("Acorn", { timeout: 60_000 });
  await expect(win.locator(".title")).toHaveText(/RISC OS/);
  await expect(status(win)).toHaveText(/^Reader: done/, { timeout: 90_000 });
  await expect.poll(() => reader(win).locator("img").evaluateAll((all) => all.filter((i) => (i as HTMLImageElement).naturalWidth > 0).length)).toBeGreaterThan(0);
  // A link in it goes to another article, the same way.
  await reader(win).locator('a[data-href="https://en.wikipedia.org/wiki/Acorn_Computers"]').first().click();
  await expect(win.locator(".title")).toHaveText(/Acorn Computers/, { timeout: 60_000 });
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/wikipedia-reader-${test.info().project.name}.png` });
});

test("[internet] Framed shows a site that allows it where the browser can; elsewhere Automatic falls back", async ({ page, browserName }) => {
  test.setTimeout(180_000);
  test.skip(!(await online()), "no way out to the internet from here");
  await boot(page);
  const win = await startBrowse(page);
  await go(win, "https://docs.python.org/3/");
  if (browserName === "chromium") {
    // Chromium frames it (a credentialless frame): the site itself, scripts and all.
    await expect(win).toHaveClass(/framed/, { timeout: 30_000 });
    const site = page.frames().find((f) => f.url().startsWith("https://docs.python.org/"));
    await expect.poll(() => page.frames().find((f) => f.url().startsWith("https://docs.python.org/"))?.title(), { timeout: 30_000 }).toMatch(/Python/);
    expect(site === undefined || site.url().startsWith("https://docs.python.org/")).toBe(true);
    await expect(status(win)).toHaveText(/^Framed: the site as your browser shows it/);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/framed-${test.info().project.name}.png` });
  } else {
    // Firefox cannot frame other sites from an isolated page, and the site does not let a page
    // fetch it: Automatic says so, and offers the tab.
    await expect(win).not.toHaveClass(/framed/);
    await expect(reader(win).locator("h1")).toHaveText("This page cannot be reached from inside OSSys", { timeout: 60_000 });
    await expect(status(win)).toHaveText(/Tab opens it in your browser/);
  }
  // Framed chosen by hand where the site cannot be framed here: the window says so.
  await choose(page, win, "View", "Framed");
  if (browserName === "firefox") await expect(status(win)).toHaveText(/cannot be framed here/, { timeout: 30_000 });
  else await expect(status(win)).toHaveText(/^Framed/, { timeout: 30_000 });
  await choose(page, win, "View", "Automatic");
});

test.describe("with the ossys-netd helper", () => {
  const HELPER = new URL("../../tools/ossys-netd/ossys-netd.py", import.meta.url);
  const token = "playwright-browse-token-0123456789";
  test.skip(!existsSync(HELPER), "tools/ossys-netd is not in the tree");
  let helper: ChildProcess;
  let port = 0;
  test.beforeAll(async () => {
    const free = createServer();
    await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
    port = (free.address() as { port: number }).port;
    await new Promise((r) => free.close(r));
    helper = spawn("python3", [HELPER.pathname, "--port", String(port)], { env: { ...process.env, OSSYS_NETD_TOKEN: token }, stdio: "ignore" });
    for (let i = 0; i < 100; i++) {
      const up = await new Promise<boolean>((resolve) => {
        const probe = createServer().listen(port, "127.0.0.1");
        probe.on("listening", () => { probe.close(); resolve(false); });
        probe.on("error", () => resolve(true));
      });
      if (up) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  });
  test.afterAll(() => { helper?.kill(); });

  test("[internet] through the helper, curl fetches a site that allows neither fetching nor framing, and Reader shows it", async ({ page }) => {
    test.setTimeout(180_000);
    test.skip(!(await online()), "no way out to the internet from here");
    await page.addInitScript((o) => { localStorage.setItem("ossys-options", JSON.stringify(o)); }, [["network.mode", "Relay only"], ["network.relay", `ws://127.0.0.1:${port}/ossys-net/1`], ["network.token", token]]);
    await boot(page);
    const win = await startBrowse(page);
    // GitHub forbids framing (its headers say so, which curl lets Browse see), so Automatic reads it.
    await go(win, "https://github.com/");
    await expect(reader(win).locator("body")).toContainText("GitHub", { timeout: 90_000 });
    await expect(win).not.toHaveClass(/framed/);
    await expect(status(win)).toHaveText(/^Reader/, { timeout: 90_000 });
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/github-reader-${test.info().project.name}.png` });
  });
});

// ---- Hostile pages ------------------------------------------------------------------------------
// Every way of running script, fetching or navigating that we know of. Each would set a
// canary in some window, show a dialog, log a line with CANARY in it, open a popup, navigate
// the page, or fetch from tracker.test. None may, in any frame.

const TRACK = "http://tracker.test/track";
const HOSTILE = `<!doctype html><html><head><title>Hostile</title>
<meta http-equiv="refresh" content="0;url=${TRACK}/refresh"><base href="${TRACK}/base/">
<link rel="stylesheet" href="${TRACK}/link"><style>@import url(${TRACK}/import); body { background: url(${TRACK}/css) } p { width: expression(top.canary='expr') }</style>
<script>top.canary = "script"; parent.canary = "script"; console.log("CANARY script"); alert("CANARY")</script></head>
<body onload="top.canary='bodyonload'"><h1>Hostile</h1>
<img src="x" onerror="top.canary='img'; localStorage.setItem('pwned', '1')">
<img src="${TRACK}/img" alt="tracking pixel"><img srcset="${TRACK}/srcset 1x" alt="srcset">
<svg><script>top.canary='svg'</script><image href="${TRACK}/svgimage"/></svg><svg onload="top.canary='svgonload'"></svg>
<iframe src="${TRACK}/iframe"></iframe><iframe srcdoc="&lt;script&gt;top.canary='srcdoc'&lt;/script&gt;"></iframe>
<object data="${TRACK}/object"></object><embed src="${TRACK}/embed">
<form action="${TRACK}/form" method="post"><input name="a" value="b"><button id="submit">Send</button></form>
<p style="background: url(${TRACK}/style)">styled</p>
<a href="javascript:top.canary='jslink'" id="js">javascript link</a>
<a href="  JaVaScRiPt:top.canary='jslink2'" id="js2">spaced javascript link</a>
<a href="data:text/html,&lt;script&gt;top.canary='datalink'&lt;/script&gt;" id="data">data link</a>
<a href="${TRACK}/top" target="_top" id="toplink">top link</a>
<a href="vbscript:msgbox(1)" id="vb">vbscript link</a>
<div onclick="top.canary='div'" id="clicky">click me</div>
<a href="#x" onmouseover="top.canary='hover'" id="hover">hover</a>
<details open ontoggle="top.canary='toggle'"><summary>d</summary></details>
<video><source onerror="top.canary='video'"></video><audio src="${TRACK}/audio" autoplay></audio>
<input autofocus onfocus="top.canary='focus'"><isindex action="javascript:top.canary='isindex'">
<img src="data:image/svg+xml,&lt;svg xmlns='http://www.w3.org/2000/svg' onload='top.canary=1'&gt;&lt;script&gt;top.canary='svgdata'&lt;/script&gt;&lt;image href='${TRACK}/insvg'/&gt;&lt;/svg&gt;" alt="svg picture">
<template><img src=x onerror="top.canary='template'"></template>
<a href="${TRACK}/plain" id="plain">plain link</a><p id="x">end</p>
<!-- Last: the mutation-XSS classics, whose foreign content swallows what follows. -->
<noscript><p title="</noscript><img src=x onerror=top.canary='noscript'>"></p></noscript>
<math><mtext><table><mglyph><style><img src=x onerror=top.canary='math'></style></mglyph></table></mtext></math>
<svg><p><style><img src=x onerror=top.canary='svgp'></style></p></svg>
<form><math><mtext></form><form><mglyph><style></math><img src=x onerror=top.canary='mglyph'>
</body></html>`;

/** Watches everything that would show that something ran or went out. */
function watch(page: Page) {
  const seen = { dialogs: [] as string[], popups: 0, logs: [] as string[], tracked: [] as string[], url: "" };
  page.on("dialog", (d) => { seen.dialogs.push(d.message()); void d.dismiss(); });
  page.on("popup", () => seen.popups++);
  page.on("console", (m) => { if (/CANARY/.test(m.text())) seen.logs.push(m.text()); });
  return seen;
}

/** That nothing in hostile HTML ran or fetched: in the page, in every frame, in storage. */
async function nothingRan(page: Page, seen: ReturnType<typeof watch>, pictures: string[] = []) {
  for (const frame of page.frames()) {
    const canary = await frame.evaluate(() => (window as { canary?: unknown }).canary).catch(() => undefined);
    expect(canary, `canary in ${frame.url()}`).toBeUndefined();
  }
  expect(await page.evaluate(() => localStorage.getItem("pwned"))).toBeNull();
  expect(seen.dialogs).toEqual([]);
  expect(seen.logs).toEqual([]);
  expect(seen.popups).toBe(0);
  expect(page.url()).toBe(seen.url);
  // (What Reader mode fetches itself is a page's pictures, and only those, as any browser does.)
  expect(seen.tracked.filter((t) => !pictures.includes(t))).toEqual([]);
}

/** What the cleaned document holds: nothing active, no addresses but data: pictures. */
async function clean(doc: FrameLocator) {
  const report = await doc.locator("body").evaluate((b) => {
    const all = [...b.querySelectorAll("*")];
    return {
      active: b.querySelectorAll("script, iframe, frame, object, embed, style, link, meta, base, form, input, button, svg, math, template, video, audio, noscript").length,
      handlers: all.filter((e) => [...e.attributes].some((a) => a.name.startsWith("on") || a.name === "style" || a.name === "href" || a.name === "srcset" || a.name === "action")).length,
      sources: all.filter((e) => e.hasAttribute("src") && !e.getAttribute("src")!.startsWith("data:image/")).length,
      links: [...b.querySelectorAll("[data-href]")].map((a) => (a as HTMLElement).dataset.href),
      head: document.head.innerHTML.includes("Content-Security-Policy"),
    };
  });
  expect(report).toMatchObject({ active: 0, handlers: 0, sources: 0, head: true });
  for (const link of report.links) expect(link).toMatch(/^(https?:|#|\/)/);
  return report;
}

/** Presses everything a person might press in the hostile document. */
async function poke(page: Page, doc: FrameLocator) {
  for (const id of ["js", "js2", "data", "vb", "clicky", "hover", "toplink"]) {
    const target = doc.locator(`#${id}`);
    if ((await target.count()) === 0) continue;
    await target.hover();
    await target.click();
  }
  await page.waitForTimeout(1500);
}

test("hostile HTML through Browse: nothing runs, nothing is fetched but its pictures, nothing navigates", async ({ page }) => {
  test.setTimeout(180_000);
  const seen = watch(page);
  await page.context().route("http://tracker.test/**", (route) => { seen.tracked.push(new URL(route.request().url()).pathname.replace("/track/", "")); return route.fulfill({ status: 200, body: "" }); });
  await boot(page);
  seen.url = page.url();
  await put(page, "/home/hostile.html", HOSTILE);
  const win = await startBrowse(page);
  await go(win, "/home/hostile.html");
  await expect(win.locator(".title")).toHaveText("Hostile — Browse");
  const doc = reader(win);
  await expect(doc.locator("h1")).toHaveText("Hostile");
  await expect(status(win)).toHaveText(/^Reader: done/, { timeout: 30_000 });
  // The javascript:, data: and vbscript: links lead nowhere; the others are the desktop's to follow.
  // (The app's own cut-down, by Python's parser, may keep less; it is not what is relied on.)
  expect((await clean(doc)).links).toEqual([`${TRACK}/top`, "#x", `${TRACK}/plain`]);
  await poke(page, doc);
  // The top link was followed as a link, by Browse (a Reader fetch of it: the user's doing).
  await expect(address(win)).toHaveValue(`${TRACK}/top`, { timeout: 30_000 });
  await nothingRan(page, seen, ["img", "srcset", "base/x", "top"]);
});

test("hostile HTML straight into a document window (no cleaning by the app): the desktop's walls alone hold", async ({ page }) => {
  test.setTimeout(180_000);
  const seen = watch(page);
  await page.context().route("http://tracker.test/**", (route) => { seen.tracked.push(new URL(route.request().url()).pathname); return route.fulfill({ status: 200, body: "" }); });
  await boot(page);
  seen.url = page.url();
  await put(page, "/home/hostile.html", HOSTILE);
  await put(page, "/home/raw.py", `from ossys import wimp
w = wimp.create_document("Raw")
w.set_document(open("/home/hostile.html").read(), "/home/hostile.html", "")
while True:
    e = wimp.poll()
    if e["kind"] == "document-link":
        print(e["text"], flush=True)
`);
  await sh(page, "python /home/raw.py > /home/links.txt &");
  const win = browser(page).filter({ has: page.locator(".title", { hasText: /^Raw$/ }) });
  await expect(reader(win).locator("h1")).toHaveText("Hostile", { timeout: 60_000 });
  const report = await clean(reader(win));
  expect(report.links).toEqual([`${TRACK}/top`, "#x", `${TRACK}/plain`]);
  await poke(page, reader(win));
  await reader(win).locator("#plain").click();
  // Links are reported to the owner, never followed by the frame itself.
  await expect.poll(() => sh(page, "cat /home/links.txt")).toBe(`${TRACK}/top\n${TRACK}/plain\n`);
  await nothingRan(page, seen);
  // The frame is where it was, showing what it was given, and cannot touch the page's storage.
  expect(await reader(win).locator("body").evaluate(() => location.href)).toBe("about:srcdoc");
  const sandbox = await win.locator("iframe.reader").getAttribute("sandbox");
  expect(sandbox).toBe("allow-same-origin");
  if (SHOTS) {
    await win.dispatchEvent("pointerdown");
    await page.screenshot({ path: `${SHOTS}/hostile-${test.info().project.name}.png` });
  }
});

// ---- !Mail: Microsoft 365 mail through Microsoft Graph ------------------------------
// A stand-in for Microsoft's sign-in service and for Graph, answered by the test itself (nothing
// goes to Microsoft): the sign-in page sends the tab back to OSSys's own /oauth/callback.html with a
// code, the code is worth a token only with the PKCE verifier that matches the challenge, and Graph
// answers only that token, with CORS headers as the real one does.

const LOGIN = "https://login.test";
const GRAPH = "https://graph.test/v1.0";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Prefer, Content-Range", "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE" };
// (What the stand-ins keep is JSON as the program sent it, looked into freely.)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
interface Fake {
  sent: unknown[]; patched: string[]; authorize: URLSearchParams | null; signIns: number; searches: string[];
  drafts: Record<string, Json>; sentDrafts: Json[]; ranges: string[]; events: Json[]; answered: string[]; moved: string[];
}
// (Each sign-in is another account: the n-th code buys the token ATn, which is that account's.)
const USERS: Record<string, string> = { "Bearer AT1": "me@example.org", "Bearer AT2": "two@example.org" };

async function fakeMicrosoft(page: Page, messages: Record<string, { subject: string; type: "text" | "html"; content: string }>): Promise<Fake> {
  const fake: Fake = { sent: [], patched: [], authorize: null, signIns: 0, searches: [], drafts: {}, sentDrafts: [], ranges: [], events: [], answered: [], moved: [] };
  const json = (body: unknown, status = 200) => ({ status, headers: { ...CORS, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const ann = { emailAddress: { name: "Ann Sender", address: "ann@example.org" } };
  const summary = (id: string, subject: string, n = 0, more: Json = {}) => ({ id, subject, from: ann, toRecipients: [], receivedDateTime: `2026-11-2${n}T10:00:00Z`, isRead: n > 0, hasAttachments: false, ...more });
  const today = new Date().toISOString().slice(0, 10);
  // An invitation, today at noon (UTC), not yet answered.
  fake.events.push({ id: "E0", subject: "Team meeting", start: { dateTime: `${today}T12:00:00.0000000`, timeZone: "UTC" }, end: { dateTime: `${today}T13:00:00.0000000`, timeZone: "UTC" },
    isAllDay: false, isOrganizer: false, organizer: ann, responseStatus: { response: "notResponded" }, attendees: [], location: { displayName: "Room 1" }, body: { contentType: "text", content: "Agenda" } });
  const uploads: Record<string, { draft: string; name: string; got: number }> = {};
  const ctx = page.context();
  await ctx.route(`${LOGIN}/**`, async (route) => {
    const r = route.request(), url = new URL(r.url());
    if (url.pathname === "/common/oauth2/v2.0/authorize") {
      fake.authorize = url.searchParams;
      fake.signIns += 1;
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.search = new URLSearchParams({ code: `CODE${fake.signIns}`, state: url.searchParams.get("state")! }).toString();
      return route.fulfill({ status: 302, headers: { Location: back.href } });
    }
    if (r.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    const form = new URLSearchParams(r.postData() ?? "");
    const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
    const good = form.get("code") === `CODE${fake.signIns}` && form.get("client_id") === "test-client" && challenge === fake.authorize?.get("code_challenge") &&
      form.get("redirect_uri") === fake.authorize?.get("redirect_uri");
    return route.fulfill(good ? json({ token_type: "Bearer", access_token: `AT${fake.signIns}`, refresh_token: "RT1", expires_in: 3600 }) : json({ error: "invalid_grant" }, 400));
  });
  // Graph's upload sessions: pieces PUT to an address of their own, with no token.
  await ctx.route("https://upload.test/**", async (route) => {
    const r = route.request();
    if (r.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    const up = uploads[new URL(r.url()).pathname.slice(4)]!;
    const range = (await r.headerValue("content-range")) ?? "";
    fake.ranges.push(range);
    up.got += r.postDataBuffer()?.length ?? 0;
    const total = Number(range.split("/")[1]);
    if (up.got < total) return route.fulfill(json({ nextExpectedRanges: [`${up.got}-`] }));
    fake.drafts[up.draft]!.attachments.push({ id: `A${up.name}`, name: up.name, size: up.got });
    return route.fulfill(json({}, 201));
  });
  await ctx.route(`${GRAPH}/**`, async (route) => {
    const r = route.request(), url = new URL(r.url()), path = url.pathname.replace("/v1.0", ""), method = r.method();
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    const user = USERS[(await r.headerValue("authorization")) ?? ""];
    if (!user) return route.fulfill(json({ error: { message: "no token" } }, 401));
    const folder = /^\/me\/mailFolders\/(\w+)$/.exec(path);
    const message = /^\/me\/messages\/(\w+)$/.exec(path);
    const draft = /^\/me\/messages\/(D\d+)(?:\/(\w+))?(?:\/(\w+))?$/.exec(path);
    const event = /^\/me\/events\/(E\d+)(?:\/(\w+))?$/.exec(path);
    if (path === "/me") return route.fulfill(json({ displayName: "Test User", mail: user }));
    if (path === "/me/mailFolders") {
      return route.fulfill(json({ value: [{ id: "Finbox", displayName: "Inbox", unreadItemCount: 1 }, { id: "Fsent", displayName: "Sent Items" },
        { id: "Fdrafts", displayName: "Drafts" }, { id: "Fprojects", displayName: "Projects", childFolderCount: 1 }] }));
    }
    if (path === "/me/mailFolders/Fprojects/childFolders") return route.fulfill(json({ value: [{ id: "Fsub", displayName: "Subproject", childFolderCount: 0 }] }));
    if (folder) return route.fulfill(json({ id: `F${folder[1]}` }));
    if (path === "/me/mailFolders/Finbox/messages") {
      if (user !== "me@example.org") return route.fulfill(json({ value: [summary("T1", "For the second account")] }));
      return route.fulfill(json({ value: Object.entries(messages).map(([id, m], n) => summary(id, m.subject, n)) }));
    }
    if (path === "/me/mailFolders/sentitems/messages") return route.fulfill(json({ value: [{ from: { emailAddress: { address: "me@example.org" } } }] }));
    if (path === "/me/mailFolders/Fsub/messages") return route.fulfill(json({ value: [summary("S1", "In the subfolder", 1)] }));
    if (path === "/me/mailFolders/Fdrafts/messages") {
      return route.fulfill(json({ value: Object.values(fake.drafts).filter((d) => !d.sent).map((d) => summary(d.id, d.subject, 1, { isDraft: true, toRecipients: d.toRecipients })) }));
    }
    if (path === "/me/messages" && method === "GET") {
      const words = url.searchParams.get("$search") ?? "";
      fake.searches.push(words);
      return route.fulfill(json({ value: Object.entries(messages).filter(([, m]) => m.subject.includes(words.replace(/"/g, ""))).map(([id, m]) => summary(id, m.subject, 1)) }));
    }
    // Drafts, and their attachments.
    if (path === "/me/messages" && method === "POST") {
      const id = `D${Object.keys(fake.drafts).length + 1}`;
      fake.drafts[id] = { ...r.postDataJSON(), id, isDraft: true, attachments: [] };
      return route.fulfill(json(fake.drafts[id], 201));
    }
    if (draft && fake.drafts[draft[1]!]) {
      const d = fake.drafts[draft[1]!]!, [, , what, more] = draft;
      if (!what && method === "PATCH") { Object.assign(d, r.postDataJSON()); return route.fulfill(json(d)); }
      if (!what) return route.fulfill(json({ ...d, hasAttachments: d.attachments.length > 0 }));
      if (what === "send") { d.sent = true; fake.sentDrafts.push(JSON.parse(JSON.stringify(d))); return route.fulfill({ status: 202, headers: CORS, body: "" }); }
      if (what === "attachments" && more === "createUploadSession") {
        const item = r.postDataJSON().AttachmentItem;
        uploads[`${d.id}-${item.name}`] = { draft: d.id, name: item.name, got: 0 };
        return route.fulfill(json({ uploadUrl: `https://upload.test/up/${d.id}-${item.name}?token=x` }));
      }
      if (what === "attachments" && method === "POST") {
        const a = r.postDataJSON();
        d.attachments.push({ id: `A${a.name}`, name: a.name, size: Buffer.from(a.contentBytes, "base64").length, contentType: a.contentType });
        return route.fulfill(json({}, 201));
      }
      if (what === "attachments") return route.fulfill(json({ value: d.attachments }));
    }
    const moving = /^\/me\/messages\/(\w+)\/move$/.exec(path);
    if (moving && method === "POST") { fake.moved.push(`${moving[1]}:${r.postDataJSON().destinationId}`); return route.fulfill(json({}, 201)); }
    if (message && method === "PATCH") { fake.patched.push(message[1]!); return route.fulfill(json({})); }
    if (message && messages[message[1]!]) {
      const m = messages[message[1]!]!;
      return route.fulfill(json({ id: message[1], subject: m.subject, from: ann,
        toRecipients: [{ emailAddress: { name: "Test User", address: "me@example.org" } }], ccRecipients: [], receivedDateTime: "2026-11-20T10:00:00Z",
        body: { contentType: m.type, content: m.content }, hasAttachments: false, isRead: false }));
    }
    if (path === "/me/sendMail" && method === "POST") { fake.sent.push(r.postDataJSON()); return route.fulfill({ status: 202, headers: CORS, body: "" }); }
    // The calendar: asked for in UTC.
    if (path === "/me/calendarView") {
      if ((await r.headerValue("prefer")) !== 'outlook.timezone="UTC"') return route.fulfill(json({ error: { message: "not UTC" } }, 400));
      return route.fulfill(json({ value: fake.events }));
    }
    if (path === "/me/events" && method === "POST") {
      const ev = { ...r.postDataJSON(), id: `E${fake.events.length}`, isOrganizer: true, responseStatus: { response: "organizer" } };
      fake.events.push(ev);
      return route.fulfill(json(ev, 201));
    }
    if (event) {
      const ev = fake.events.find((e) => e.id === event[1])!;
      if (event[2] && method === "POST") {
        fake.answered.push(`${ev.id}:${event[2]}`);
        ev.responseStatus = { response: event[2] === "accept" ? "accepted" : event[2] };
        return route.fulfill({ status: 202, headers: CORS, body: "" });
      }
      return route.fulfill(json(ev));
    }
    return route.fulfill(json({ error: { message: `nothing at ${path}` } }, 404));
  });
  return fake;
}

/** Mail started from Apps ▸ Internet, told to use the stand-ins, and signed in through the callback page. */
async function mailSignedIn(page: Page, access = "full"): Promise<Locator> {
  await sh(page, `python -c "from ossys import wimp; [wimp.set_option(k, v) for k, v in (('mail.client-id', 'test-client'), ('mail.login', '${LOGIN}'), ('mail.graph', '${GRAPH}'), ('mail.access', '${access}'))]"`);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "Internet").dblclick();
  await item(viewer(page, "/apps/Internet"), "!Mail").dblclick();
  const win = browser(page).filter({ has: page.locator(".title", { hasText: /^Mail$/ }) });
  await expect(reader(win).locator("body")).toContainText("Sign in opens Microsoft's sign-in page", { timeout: 60_000 });
  const popup = page.waitForEvent("popup");
  await button(win, "signin").click();
  // The tab goes to the sign-in page, which sends it back to OSSys's callback page; that hands the code over and closes.
  const tab = await popup;
  await tab.waitForEvent("close", { timeout: 30_000 });
  await expect(reader(win).locator("body")).toContainText("Ann Sender", { timeout: 30_000 });
  await expect(status(win)).toContainText("Signed in as me@example.org");
  return win;
}

test("Mail signs in by the callback page, lists the inbox, reads a message (marking it read) and sends one", async ({ page }) => {
  test.setTimeout(180_000);
  const fake = await fakeMicrosoft(page, { M1: { subject: "Hello from the test", type: "text", content: "Line one <b>not bold</b>\nsee https://example.org/x" } });
  await boot(page);
  const win = await mailSignedIn(page);
  expect(fake.authorize?.get("redirect_uri")).toBe(new URL("/oauth/callback.html", page.url()).href);
  expect(fake.authorize?.get("code_challenge_method")).toBe("S256");
  await expect(reader(win).locator("table b")).toHaveText("Hello from the test");
  await reader(win).locator("a", { hasText: "Hello from the test" }).click();
  const message = browser(page).filter({ has: page.locator(".title", { hasText: /^Hello from the test - Mail$/ }) });
  await expect(reader(message).locator("body")).toContainText("Line one <b>not bold</b>", { timeout: 30_000 });
  await expect(reader(message).locator("a", { hasText: "https://example.org/x" })).toHaveCount(1);
  await expect.poll(() => fake.patched).toEqual(["M1"]);
  // (The mailbox to the front: the message's window is over it.)
  await win.dispatchEvent("pointerdown");
  await button(win, "new").click();
  const compose = page.locator('.window[data-kind="text"]').filter({ has: page.locator(".title", { hasText: /^(\* )?New message - Mail$/ }) });
  // Typed in, it is modified ("* " in its title); taken back to what it was, it is not.
  await compose.locator("textarea").pressSequentially("x");
  await expect(compose.locator(".title")).toHaveText("* New message - Mail");
  await compose.locator("textarea").press("Backspace");
  await expect(compose.locator(".title")).toHaveText("New message - Mail");
  await compose.locator('.toolbar input[data-name="to"]').fill("bob@example.org");
  await compose.locator('.toolbar input[data-name="subject"]').fill("Greetings");
  await compose.locator("textarea").fill("Hello, Bob.");
  await button(compose, "send").click();
  await expect(compose).toHaveCount(0, { timeout: 30_000 });
  expect(fake.sent).toEqual([{ message: { subject: "Greetings", body: { contentType: "Text", content: "Hello, Bob." },
    toRecipients: [{ emailAddress: { address: "bob@example.org" } }], ccRecipients: [] }, saveToSentItems: true }]);
  // Move to... is a menu of the Res file set as it runs: a folder with folders in it holds them.
  await message.dispatchEvent("pointerdown");
  await button(message, "move").click();
  await page.locator('.menu .entry[data-text="Projects"]').hover();
  await page.locator('.menu .entry[data-text="Subproject"]').click();
  await expect.poll(() => fake.moved).toEqual(["M1:Fsub"]);
});

test("Mail signed in to read mail only asks for no more, and changes nothing", async ({ page }) => {
  test.setTimeout(180_000);
  const fake = await fakeMicrosoft(page, { M1: { subject: "Only to read", type: "text", content: "Read me." } });
  await boot(page);
  const win = await mailSignedIn(page, "read");
  expect(fake.authorize?.get("scope")).toBe("offline_access Mail.Read");
  await expect(status(win)).toContainText("to read mail only");
  await expect(button(win, "new")).toBeDisabled();
  await reader(win).locator("a", { hasText: "Only to read" }).click();
  const message = browser(page).filter({ has: page.locator(".title", { hasText: /^Only to read - Mail$/ }) });
  await expect(reader(message).locator("body")).toContainText("Read me.", { timeout: 30_000 });
  await expect(button(message, "pictures")).toHaveCount(1);
  await expect(button(message, "reply")).toHaveCount(0);
  expect(fake.patched).toEqual([]);
  // Signed in again for mail without the calendar: everything of mail, and the calendar refused.
  await sh(page, `python -c "from ossys import wimp; wimp.set_option('mail.access', 'mail')"`);
  await win.dispatchEvent("pointerdown");
  const popup = page.waitForEvent("popup");
  await button(win, "signin").click();
  await (await popup).waitForEvent("close", { timeout: 30_000 });
  await expect(status(win)).toContainText("for mail only", { timeout: 30_000 });
  expect(fake.authorize?.get("scope")).toBe("openid profile offline_access User.Read Mail.ReadWrite Mail.Send");
  await expect(button(win, "new")).toBeEnabled();
});

test("a hostile message in Mail: nothing runs or navigates, and pictures from elsewhere come only with Show pictures", async ({ page }) => {
  test.setTimeout(180_000);
  await fakeMicrosoft(page, { M2: { subject: "Hostile", type: "html", content: HOSTILE } });
  const seen = watch(page);
  await page.context().route("http://tracker.test/**", (route) => { seen.tracked.push(new URL(route.request().url()).pathname.replace("/track/", "")); return route.fulfill({ status: 200, body: "" }); });
  await boot(page);
  seen.url = page.url();
  const win = await mailSignedIn(page);
  seen.popups = 0;
  await reader(win).locator("a", { hasText: "Hostile" }).click();
  const message = browser(page).filter({ has: page.locator(".title", { hasText: /^Hostile - Mail$/ }) });
  const doc = reader(message);
  await expect(doc.locator("h1")).toHaveText("Hostile", { timeout: 30_000 });
  // Every link's target is a number into Mail's own table.
  const report = await clean(doc);
  for (const link of report.links) expect(link).toMatch(/^\/mailapp\/\d+$/);
  await expect(status(message)).toContainText("1 picture from elsewhere not shown");
  // (Mail keeps no ids: what a person might press is found by its words. Its two web links would open tabs, as links in mail do.)
  for (const words of ["javascript link", "spaced javascript link", "data link", "vbscript link", "click me", "hover", "Send"]) {
    const target = doc.getByText(words, { exact: true });
    if ((await target.count()) > 0) { await target.first().hover(); await target.first().click(); }
  }
  await page.waitForTimeout(1500);
  await nothingRan(page, seen);
  await button(message, "pictures").click();
  await expect.poll(() => seen.tracked).toEqual(["img"]);
  await nothingRan(page, seen, ["img"]);
});

test("Mail's folders below the top, search, attachments (a large one by an upload session), a draft kept on the server, and a second account", async ({ page }) => {
  test.setTimeout(300_000);
  const fake = await fakeMicrosoft(page, { M1: { subject: "Hello from the test", type: "text", content: "Hi" } });
  await boot(page);
  const win = await mailSignedIn(page);
  const doc = reader(win);
  // A folder with folders in it shows them on a line of their own.
  await doc.locator("a", { hasText: "[+1]" }).click();
  await doc.locator("a", { hasText: "Subproject" }).click();
  await expect(doc.locator("body")).toContainText("In the subfolder", { timeout: 30_000 });
  // Search, in all mail.
  await win.locator('.toolbar input[data-name="find"]').fill("Hello");
  await pickFrom(win.locator('.toolbar select[data-name="where"]'), "All mail");
  await button(win, "search").click();
  await expect(doc.locator("body")).toContainText("Messages found for “Hello” in all mail", { timeout: 30_000 });
  await expect(doc.locator("a", { hasText: "Hello from the test" })).toHaveCount(1);
  expect(fake.searches).toEqual(['"Hello"']);
  // A message with two files attached: the small one in the request, the large one in pieces.
  await sh(page, "head -c 3500000 /dev/zero > /tmp/big.bin; printf hello > /tmp/small.txt");
  await win.dispatchEvent("pointerdown");
  await button(win, "new").click();
  // (Once saved, it is titled as a draft.)
  const compose = page.locator('.window[data-kind="text"]').filter({ has: page.locator(".title", { hasText: /^(\* )?(New message|Draft) - Mail$/ }) });
  await compose.locator('.toolbar input[data-name="to"]').fill("bob@example.org");
  await compose.locator('.toolbar input[data-name="subject"]').fill("Files");
  await compose.locator("textarea").fill("Two files.");
  const box = page.locator('.window[data-kind="box"]');
  for (const path of ["/tmp/big.bin", "/tmp/small.txt"]) {
    await button(compose, "attach").click();
    await box.locator("input").fill(path);
    await box.locator("button", { hasText: "Attach" }).click();
    await expect(status(compose)).toContainText(path.slice(5));
  }
  await button(compose, "send").click();
  await expect(compose).toHaveCount(0, { timeout: 60_000 });
  expect(fake.ranges).toEqual(["bytes 0-3276799/3500000", "bytes 3276800-3499999/3500000"]);
  expect(fake.sentDrafts.map((d) => [d.subject, d.body.content, d.attachments.map((a: Json) => `${a.name}:${a.size}`)]))
    .toEqual([["Files", "Two files.", ["big.bin:3500000", "small.txt:5"]]]);
  // A draft saved, closed, opened from Drafts and sent.
  await win.dispatchEvent("pointerdown");
  await button(win, "new").click();
  await compose.locator('.toolbar input[data-name="to"]').fill("carol@example.org");
  await compose.locator('.toolbar input[data-name="subject"]').fill("Later");
  await compose.locator("textarea").fill("First thoughts.");
  await compose.locator("textarea").press("Control+s");
  await expect.poll(() => fake.drafts.D2?.subject).toBe("Later");
  await compose.locator(".titlebar .close").click();
  await expect(compose).toHaveCount(0);
  await win.dispatchEvent("pointerdown");
  await doc.locator("a", { hasText: /^Drafts$/ }).click();
  await doc.locator("a", { hasText: "Later" }).click();
  const draft = page.locator('.window[data-kind="text"]').filter({ has: page.locator(".title", { hasText: /^(\* )?Draft - Mail$/ }) });
  await expect(draft.locator("textarea")).toHaveValue("First thoughts.", { timeout: 30_000 });
  await expect(draft.locator('.toolbar input[data-name="to"]')).toHaveValue("carol@example.org");
  await draft.locator("textarea").fill("Second thoughts.");
  await button(draft, "send").click();
  await expect(draft).toHaveCount(0, { timeout: 30_000 });
  expect(fake.sentDrafts.at(-1)).toMatchObject({ id: "D2", subject: "Later", body: { contentType: "Text", content: "Second thoughts." } });
  // A second account, chosen above the mailbox.
  await win.dispatchEvent("pointerdown");
  const popup = page.waitForEvent("popup");
  await button(win, "signin").click();
  await (await popup).waitForEvent("close", { timeout: 30_000 });
  await expect(doc.locator("body")).toContainText("For the second account", { timeout: 30_000 });
  await expect(status(win)).toContainText("Signed in as two@example.org");
  await pickFrom(win.locator('.toolbar select[data-name="account"]'), "me@example.org");
  await expect(status(win)).toContainText("Signed in as me@example.org", { timeout: 30_000 });
  await expect(doc.locator("body")).not.toContainText("For the second account");
});

test("Calendar (Mail's): a week with an invitation, accepted, and an event made", async ({ page }) => {
  test.setTimeout(240_000);
  const fake = await fakeMicrosoft(page, { M1: { subject: "Hello", type: "text", content: "Hi" } });
  await boot(page);
  await mailSignedIn(page);
  // !Calendar hands over to the running Mail, which opens its Calendar window, signed in already.
  await viewer(page, "/apps/Internet").dispatchEvent("pointerdown");
  await item(viewer(page, "/apps/Internet"), "!Calendar").dblclick();
  const cal = browser(page).filter({ has: page.locator(".title", { hasText: /^Calendar$/ }) });
  await expect(reader(cal).locator("body")).toContainText("Week of", { timeout: 60_000 });
  await reader(cal).locator("a", { hasText: "Team meeting" }).click();
  const ev = browser(page).filter({ has: page.locator(".title", { hasText: /^Team meeting - Calendar$/ }) });
  await expect(reader(ev).locator("body")).toContainText("Agenda", { timeout: 30_000 });
  await expect(reader(ev).locator("body")).toContainText("Not answered");
  await button(ev, "accept").click();
  await expect(reader(ev).locator("body")).toContainText("Accepted", { timeout: 30_000 });
  expect(fake.answered).toEqual(["E0:accept"]);
  await cal.dispatchEvent("pointerdown");
  await button(cal, "new").click();
  const form = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: /^New event - Calendar$/ }) });
  await form.locator('input[data-name="subject"]').fill("Lunch");
  // (Today, as the page and OSSys both reckon it: OSSys takes the browser's time zone.)
  const today = await page.evaluate(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; });
  for (const name of ["day", "endday"]) await form.locator(`input[data-name="${name}"]`).fill(today);
  await form.locator('input[data-name="start"]').fill("13:00");
  await form.locator('input[data-name="end"]').fill("14:00");
  await form.locator('button[data-name="save"]').click();
  await expect(form).toHaveCount(0, { timeout: 30_000 });
  await expect(reader(cal).locator("a", { hasText: "Lunch" })).toHaveCount(1, { timeout: 30_000 });
  // An hour, sent in UTC.
  const made = fake.events.find((e) => e.subject === "Lunch")!;
  expect([made.isAllDay, made.start.timeZone, Date.parse(`${made.end.dateTime}Z`) - Date.parse(`${made.start.dateTime}Z`)]).toEqual([false, "UTC", 3_600_000]);
});
