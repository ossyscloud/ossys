import { expect, test, type Locator, type Page } from "@playwright/test";
import { boot, item, openTerminal, sh, viewer } from "@ossys/test-kit/e2e";

// !Notebook (packages/apps/Programming/!Notebook): a Jupyter notebook opened from the Filer, its cells run by the built-in
// Python (IPython, toolchains/ports/ipython), and saved as a notebook again.

test.use({ actionTimeout: 20_000 });

const book = (page: Page, title: RegExp): Locator => page.locator('.window[data-kind="document"]').filter({ has: page.locator(".title", { hasText: title }) });
const shown = (win: Locator) => win.frameLocator("iframe.reader");
const button = (win: Locator, name: string): Locator => win.locator(`.toolbar button[data-name="${name}"]`);
/** A window's status line: what its owner set (`data-text`; the line itself shows a link's target while the pointer is on one). */
const status = (win: Locator): Locator => win.locator(":scope > .status");
/** The cell being edited: the window's editor, a text area in the cell's own place on the page. */
const cell = (win: Locator): Locator => shown(win).locator(".editor textarea");
/** A cell's Run or Edit, by the cell's place among the cells that have one. */
const link = (win: Locator, text: string, n: number): Locator => shown(win).locator("a[data-href]", { hasText: new RegExp(`^${text}$`) }).nth(n);

// A notebook from elsewhere: a text cell, a cell with a saved output that tries to run script, and cells not yet run.
const NOTEBOOK = {
  cells: [
    { cell_type: "markdown", id: "a1", metadata: {}, source: ["# Demo\n", "\n", "A *small* notebook, with $e^{i\\pi} + 1 = 0$ in it."] },
    {
      cell_type: "code", execution_count: 7, id: "a2", metadata: {}, source: ["x = 6 * 7\n", "print('hello', x)\n", "x"],
      outputs: [{ output_type: "stream", name: "stdout", text: ["saved long ago\n"] },
        { output_type: "display_data", metadata: {}, data: { "text/html": ["<script>window.top.pwned = 1</script><img src=x onerror=\"window.top.pwned = 2\"><b>saved table</b>"], "text/plain": ["t"] } }],
    },
    { cell_type: "code", execution_count: null, id: "a3", metadata: {}, outputs: [], source: ["import pandas as pd\n", "pd.DataFrame({'n': [1, 2], 'sq': [1, 4]})"] },
    { cell_type: "code", execution_count: null, id: "a4", metadata: {}, outputs: [], source: ["import matplotlib.pyplot as plt\n", "plt.plot([1, 2, 3], [1, 4, 9]);"] },
  ],
  metadata: { kernelspec: { display_name: "Python 3 (ipykernel)", language: "python", name: "python3" }, language_info: { name: "python" } },
  nbformat: 4, nbformat_minor: 5,
};

/** Brings a window to the front and gives it the keyboard. */
const front = (win: Locator) => win.dispatchEvent("pointerdown");
const focus = async (win: Locator) => { await front(win); await win.locator(".content").click({ position: { x: 20, y: 20 } }); };

/** Writes a file into /home through the Terminal (base64, in pieces: a terminal line has a limit). */
async function put(page: Page, term: Locator, name: string, content: string) {
  const b64 = Buffer.from(content, "utf8").toString("base64");
  await sh(page, term, `: > ${name}.b64`);
  for (let i = 0; i < b64.length; i += 3000) await sh(page, term, `printf %s '${b64.slice(i, i + 3000)}' >> ${name}.b64`);
  expect(await sh(page, term, `base64 -d ${name}.b64 > ${name} && rm ${name}.b64 && echo ok`)).toBe("ok\n");
}

test("Notebook: a notebook opened from the Filer runs nothing; a formula's picture, a cell run, a table, a figure, a cell edited in place, a completion, an interrupt, a save that is a valid notebook", async ({ page }) => {
  test.setTimeout(420_000);
  await boot(page);
  const term = await openTerminal(page);
  await put(page, term, "demo.ipynb", JSON.stringify(NOTEBOOK, null, 1));

  // A double-click in the Filer opens it: its text cell as text, its saved outputs as they are in the file, cleaned, and no Python.
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  let asked = Date.now();
  await item(viewer(page, "/home"), "demo.ipynb").dblclick();
  const win = book(page, /^demo\.ipynb( \*)?$/);
  await expect(shown(win).locator("h1")).toHaveText("Demo", { timeout: 90_000 });
  console.log(`info a notebook opened from the Filer, the application's first start: ${Date.now() - asked} ms`);
  await expect(shown(win).locator("em")).toHaveText("small");
  await expect(shown(win).locator("pre").nth(1)).toHaveText("saved long ago");
  await expect(shown(win).locator("b", { hasText: "saved table" })).toHaveCount(1);
  await expect(shown(win).locator('script, img:not([alt^="$"])')).toHaveCount(0);
  // The formula in the text cell is a picture, drawn by mathtext (in the application, with no Python started for the notebook).
  const formula = shown(win).locator('p img[alt^="$e^{i"]');
  await expect(formula).toHaveCount(1, { timeout: 120_000 });
  console.log(`info the first formula's picture on the page, from the double-click: ${Date.now() - asked} ms`);
  expect(await formula.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth >= img.width && img.width > 50 && img.height > 8)).toBe(true);
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
  await expect(status(win)).toHaveAttribute("data-text", "Python is not started: it starts when a cell is first run.");
  await expect(button(win, "interrupt")).toBeDisabled();
  await focus(term);
  expect(await sh(page, term, "ps -e | grep -c kernel.py; true")).toBe("0\n");
  await expect(win.locator(".title")).toHaveText("demo.ipynb");
  await front(win);

  // Run the first code cell: Python starts, and what it prints and returns replaces what was saved.
  const opened = Date.now();
  await link(win, "Run", 0).click();
  await expect(shown(win).locator("pre").nth(1)).toHaveText("hello 42", { timeout: 120_000 });
  await expect(shown(win).locator("pre").nth(2)).toHaveText("42");
  await expect(shown(win).locator("b", { hasText: /^In \[1\]:$/ })).toHaveCount(1);
  await expect(status(win)).toHaveAttribute("data-text", /^Python 3\.\d+\.\d+, IPython \d+\.\d+\.\d+: idle\.$/);
  await expect(shown(win).locator("b", { hasText: "saved table" })).toHaveCount(0);
  await expect(win.locator(".title")).toHaveText("demo.ipynb *");
  console.log(`info the first cell, Python's start included: ${Date.now() - opened} ms`);

  // A pandas table is a table, and a matplotlib figure a picture, under their cells.
  await link(win, "Run", 1).click();
  await expect(shown(win).locator("table tbody tr")).toHaveCount(2, { timeout: 120_000 });
  await expect(shown(win).locator("table thead th")).toHaveText(["", "n", "sq"]);
  await expect(shown(win).locator("table tbody td")).toHaveText(["1", "1", "2", "4"]);
  await link(win, "Run", 2).click();
  await expect(shown(win).locator('img[alt="picture"]')).toHaveCount(1, { timeout: 180_000 });
  expect(await shown(win).locator('img[alt="picture"]').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 200 && img.naturalHeight > 150)).toBe(true);

  // Edit: the cell is typed in where it is on the page, in no other window. What is typed is the cell's; Ctrl-Return runs it.
  await link(win, "Edit", 1).click();
  const ed = cell(win);
  await expect(ed).toHaveValue("x = 6 * 7\nprint('hello', x)\nx", { timeout: 30_000 });
  await expect(ed).toBeFocused();
  await expect(page.locator('.window[data-kind="text"]')).toHaveCount(0);
  const place = await ed.evaluate((area) => { const box = area.getBoundingClientRect(), label = [...area.ownerDocument.querySelectorAll("b")].find((b) => b.textContent === "In [1]:")!.getBoundingClientRect(); return [box.top > label.bottom, box.top - label.bottom < 40, box.height < 100]; });
  expect(place).toEqual([true, true, true]);
  await ed.press("Control+a");
  await page.keyboard.type("%timeit -n 3 -r 2 sum(range(10))\nx + 1");
  const before = Date.now();
  await ed.press("Control+Enter");
  await expect(shown(win).locator("pre", { hasText: /^43$/ })).toHaveCount(1, { timeout: 60_000 });
  console.log(`info a cell run in place to its output on the page: ${Date.now() - before} ms`);
  await expect(shown(win).locator("pre", { hasText: /per loop/ })).toHaveCount(1);
  // (The page was made again under it: the cell is still the place typed in, with what was typed.)
  await expect(ed).toHaveValue("%timeit -n 3 -r 2 sum(range(10))\nx + 1");
  await expect(ed).toBeFocused();

  // Tab after a name completes it, from Python (jedi, which IPython imports at this first completion).
  await ed.press("Control+a");
  await page.keyboard.type("x.bit_l");
  let tabbed = Date.now();
  await ed.press("Tab");
  await expect(ed).toHaveValue("x.bit_length", { timeout: 120_000 });
  console.log(`info the first completion (jedi's start): ${Date.now() - tabbed} ms`);
  await page.keyboard.type("().bit_l");
  tabbed = Date.now();
  await ed.press("Tab");
  await expect(ed).toHaveValue("x.bit_length().bit_length", { timeout: 60_000 });
  console.log(`info the second completion (of what a call returns: jedi reads its stubs): ${Date.now() - tabbed} ms`);
  await page.keyboard.type("().bit_l");
  tabbed = Date.now();
  await ed.press("Tab");
  await expect(ed).toHaveValue("x.bit_length().bit_length().bit_length", { timeout: 60_000 });
  console.log(`info a later completion: ${Date.now() - tabbed} ms`);
  // (Tab at the start of a line indents.)
  await ed.fill("");
  await ed.press("Tab");
  await expect(ed).toHaveValue("    ");

  // An error is shown under its cell; a cell that never ends is interrupted, and Python carries on.
  await ed.fill("import time\nwhile True: time.sleep(0.01)");
  await ed.press("Control+Enter");
  await expect(button(win, "interrupt")).toBeEnabled({ timeout: 30_000 });
  await expect(shown(win).locator("b", { hasText: /^In \[\*\]:$/ })).toHaveCount(1);
  await button(win, "interrupt").click();
  await expect(shown(win).locator("pre del", { hasText: "KeyboardInterrupt" }).first()).toBeVisible({ timeout: 60_000 });
  await expect(button(win, "interrupt")).toBeDisabled();
  await ed.fill("x * 2");
  await ed.press("Control+Enter");
  await expect(shown(win).locator("pre", { hasText: /^84$/ })).toHaveCount(1, { timeout: 60_000 });

  // Restart: Python's names are gone. Then Save: the file is a notebook, with the outputs as Jupyter would keep them.
  await button(win, "restart").click();
  await expect(status(win)).toHaveAttribute("data-text", "Python is not started: it starts when a cell is first run.");
  await ed.press("Control+Enter");
  await expect(shown(win).locator("pre del", { hasText: "NameError" }).first()).toBeVisible({ timeout: 120_000 });
  await ed.fill("6 * 7");
  await ed.press("Control+Enter");
  await expect(shown(win).locator("pre", { hasText: /^42$/ })).toHaveCount(1, { timeout: 60_000 });
  await button(win, "save").click();
  await expect(status(win)).toHaveAttribute("data-text", "Saved /home/demo.ipynb.");
  await expect(win.locator(".title")).toHaveText("demo.ipynb");
  await focus(term);
  const check = "import json,sys;sys.path.insert(0,'/apps/Programming/!Notebook');import nblib as n;t=open('demo.ipynb').read();b=n.load(t);c=b['cells'];"
    + "print(n.check(b),n.dump(b)==t,[x['id'] for x in c],c[1]['source'],c[1]['execution_count'],[o['output_type'] for x in c[1:] for o in x['outputs']],"
    + "sorted(c[2]['outputs'][0]['data']),sorted(c[3]['outputs'][-1]['data']),b['metadata']['language_info']['name'])";
  expect(await sh(page, term, `python -c "${check}"`, 60_000)).toBe(
    "[] True ['a1', 'a2', 'a3', 'a4'] ['6 * 7'] 2 ['execute_result', 'execute_result', 'display_data'] ['text/html', 'text/plain'] ['image/png', 'text/plain'] python\n");

  // The menu button on a cell's Run or Edit has the cell's menu: a cell inserted, typed in, and left with Shift-Return, which
  // moves on to the next cell; Escape leaves that one. The notebook then has changes, and closing it asks.
  await front(win);
  await link(win, "Edit", 2).click({ button: "right" });
  await expect(page.locator(".menu > .entry")).toHaveText(["Run", "Edit", "Insert code above", "Insert code below", "Insert text below", "Move up", "Move down", "Clear output", "Change to code", "Change to text", "Change to raw", "Delete"]);
  await page.locator('.menu > .entry[data-text="Insert text below"]').click();
  await expect(ed).toHaveValue("", { timeout: 30_000 });
  await expect(ed).toBeFocused();
  await page.keyboard.type("## Added\n\n- one\n- two");
  await ed.press("Shift+Enter");
  await expect(shown(win).locator("h2")).toHaveText("Added");
  await expect(shown(win).locator("li")).toHaveText(["one", "two"]);
  await expect(ed).toHaveValue("import matplotlib.pyplot as plt\nplt.plot([1, 2, 3], [1, 4, 9]);");
  await ed.press("Escape");
  await expect(ed).toHaveCount(0);
  await expect(shown(win).locator("pre", { hasText: "plt.plot([1, 2, 3], [1, 4, 9]);" })).toBeVisible();
  await expect(win.locator(".title")).toHaveText("demo.ipynb *");
  await win.locator(".close").click();
  const ask = page.locator(".window", { hasText: "'demo.ipynb' has changes that are not saved." });
  await expect(ask.locator("button", { hasText: /\S/ })).toHaveText(["Save", "Discard", "Cancel"]);
  await ask.locator("button", { hasText: "Save" }).click();

  // Closing the notebook ends its Python.
  await expect(win).toHaveCount(0, { timeout: 30_000 });
  await focus(term);
  await expect.poll(() => sh(page, term, "ps -e | grep -c kernel.py; true"), { timeout: 30_000 }).toBe("0\n");

  // Opened again (the application ended with its last notebook: this is a start with everything fetched): as it was saved.
  await front(viewer(page, "/home"));
  asked = Date.now();
  await item(viewer(page, "/home"), "demo.ipynb").dblclick();
  await expect(shown(win).locator("h2")).toHaveText("Added", { timeout: 90_000 });
  console.log(`info the notebook opened again: ${Date.now() - asked} ms`);
  await expect(shown(win).locator('img[alt="picture"]')).toHaveCount(1);
  await expect(formula).toHaveCount(1, { timeout: 30_000 });
  await expect(shown(win).locator("table tbody tr")).toHaveCount(2);
  await expect(status(win)).toHaveAttribute("data-text", "Python is not started: it starts when a cell is first run.");
  await win.locator(".close").click();
  await expect(win).toHaveCount(0, { timeout: 30_000 });
});
