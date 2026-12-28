import { expect, test, type Locator, type Page } from "@playwright/test";
import { typeCommand, pickFrom } from "./shell";

// The applets: applet icons, the window list behind its grant, workspaces
// and where an iconised window goes, with the three programs on them: !TaskList and !Pager
// (started by the Modern style) and the refusal a program without the grant gets. Applets are
// canvases: what they draw in words is mirrored, where it is drawn, in `.applet-text` (the pager
// names each workspace and window there in words it does not show).

test.setTimeout(180_000);

const windows = (page: Page) => page.locator("#windows > .window:visible");
/** Terminal windows (not the consoles, out of sight, of the programs the Filer starts). */
const terminals = (page: Page) => page.locator('.window[data-kind="terminal"]:not([hidden])');
const viewerOf = (page: Page, path: string) => page.locator(`.window[data-kind="icons"][data-help^="${path}"]`);
const titled = (page: Page, title: RegExp) => page.locator(".window").filter({ has: page.locator(".titlebar .title", { hasText: title }) });
const textOf = (win: Locator) => win.locator(".window-text");
const applet = (page: Page, name: string) => page.locator(`#iconbar .applet[data-applet-name="${name}"]`);
const taskList = (page: Page) => applet(page, "the task list");
const pager = (page: Page) => applet(page, "the pager");
const volume = (page: Page) => applet(page, "the volume");
const clipboard = (page: Page) => applet(page, "the clipboard history");
/** The task list's buttons' labels, left to right. */
const buttons = (page: Page) => taskList(page).locator(".applet-text span");
const button = (page: Page, label: string) => buttons(page).filter({ hasText: new RegExp(`^${label.replace(/[[\]()*/]/g, "\\$&")}$`) });
const cell = (page: Page, n: number) => pager(page).locator(".applet-text span").filter({ hasText: new RegExp(`^Workspace ${n}( \\(shown\\))?$`) });
const shownWorkspace = (page: Page) => pager(page).locator(".applet-text span").filter({ hasText: /\(shown\)$/ });
const pinned = (page: Page) => page.locator("#windows > .item.iconised");

/** Where a mirrored word is drawn (asked again if the applet was drawing afresh just then). */
async function where(word: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  let box: { x: number; y: number; width: number; height: number } | null = null;
  await expect(async () => { box = await word.boundingBox({ timeout: 2000 }); expect(box).not.toBeNull(); }).toPass({ timeout: 30_000 });
  return box!;
}
/** Clicks where a mirrored word is drawn (the canvas is what takes the click). */
async function press(page: Page, word: Locator, mouse: "left" | "right" = "left") {
  const box = await where(word);
  await page.mouse.click(box.x + 3, box.y + 3, { button: mouse });
}

async function boot(page: Page, options: [string, string][] = [["desktop.style", "Modern"]]) {
  await page.addInitScript((o) => { if (!sessionStorage.getItem("set")) { localStorage.setItem("ossys-options", JSON.stringify(o)); sessionStorage.setItem("set", "1"); } }, options);
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 30_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Terminal"]')).toBeVisible();
}
async function bootModern(page: Page) {
  await boot(page);
  await expect(taskList(page)).toBeVisible({ timeout: 60_000 });
  await expect(cell(page, 4)).toHaveCount(1, { timeout: 60_000 });
}

/** Opens a Terminal window and waits for its shell's prompt. */
async function openTerminal(page: Page): Promise<Locator> {
  const ids = () => page.locator('.window[data-kind="terminal"]').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.window!));
  const before = await ids();
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  let id = "";
  await expect.poll(async () => (id = (await ids()).find((i) => !before.includes(i)) ?? "")).not.toBe("");
  // (By its id: other windows come and go, and the order of the rest with them.)
  const win = page.locator(`.window[data-window="${id}"]`);
  await expect(textOf(win)).toHaveText(/\$ $/, { timeout: 30_000 });
  return win;
}
/** Types a command in the window with the keyboard and waits for the prompt after its output. */
const sh = (page: Page, win: Locator, line: string) => typeCommand(page, textOf(win), line, 60_000);
async function openHome(page: Page): Promise<Locator> {
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const viewer = viewerOf(page, "/home");
  await expect(viewer).toBeVisible();
  return viewer;
}
/** Chooses from the menu that is up, following `path` (submenus by hovering). */
async function choose(page: Page, path: string[]) {
  let panel = page.locator(".menu");
  for (const [i, step] of path.entries()) {
    const entry = panel.locator(`:scope > .entry[data-text="${step}"]`);
    if (i < path.length - 1) { await entry.hover(); panel = entry.locator(":scope > .menu-panel"); await expect(panel).toBeVisible(); } else await entry.click();
  }
  await expect(page.locator(".menu")).toHaveCount(0);
}
const zOf = (win: Locator) => win.evaluate((el) => Number((el as HTMLElement).style.zIndex));

test("Modern: the task list has a button for each window; a click focuses, iconises to the task list, and restores", async ({ page }) => {
  await bootModern(page);
  await expect(buttons(page)).toHaveCount(0);
  const term = await openTerminal(page);
  const viewer = await openHome(page);
  await expect(buttons(page)).toHaveText(["Terminal", /^home( \(Thumbs\))?$/]);
  // A click on a window's button brings it to the front with the keyboard.
  await expect(viewer).toHaveClass(/focused/);
  await press(page, button(page, "Terminal"));
  await expect(term).toHaveClass(/focused/);
  expect(await zOf(term)).toBeGreaterThan(await zOf(viewer));
  // On the window that has the keyboard: iconised, to the task list alone (no pinboard icon).
  await press(page, button(page, "Terminal"));
  await expect(term).toBeHidden();
  await expect(button(page, "[Terminal]")).toHaveCount(1);
  await expect(pinned(page)).toHaveCount(0);
  // And on an iconised one: back, with the keyboard.
  await press(page, button(page, "[Terminal]"));
  await expect(term).toBeVisible();
  await expect(term).toHaveClass(/focused/);
  await expect(button(page, "Terminal")).toHaveCount(1);
  // The window's own iconise tool does the same.
  await term.locator(".titlebar .iconise").click();
  await expect(button(page, "[Terminal]")).toHaveCount(1);
  await expect(pinned(page)).toHaveCount(0);
  await press(page, button(page, "[Terminal]"));
  await expect(term).toBeVisible();
  // A new window's button goes at the end, whatever program's it is.
  await openTerminal(page);
  await expect(buttons(page)).toHaveText(["Terminal", /^home/, "Terminal"]);
});

test("Modern: with the windows of an application combined, one button reaches each window", async ({ page }) => {
  await boot(page, [["desktop.style", "Modern"], ["tasklist.combine", "on"]]);
  await expect(taskList(page)).toBeVisible({ timeout: 60_000 });
  const first = await openTerminal(page);
  const second = await openTerminal(page);
  await expect(buttons(page)).toHaveText(["Terminal (2)"]);
  await expect(second).toHaveClass(/focused/);
  // A click lists the windows in a menu above the bar; the one chosen comes forward. The menu button's menu lists them first.
  await press(page, button(page, "Terminal (2)"));
  const entries = page.locator('.menu .entry[data-text="Terminal"]');
  await expect(entries).toHaveCount(2);
  const bar = (await taskList(page).boundingBox())!, menu = (await page.locator(".menu").boundingBox())!;
  expect(menu.y + menu.height).toBeLessThanOrEqual(bar.y);
  await entries.first().click();
  await expect(first).toHaveClass(/focused/);
  await press(page, button(page, "Terminal (2)"), "right");
  await expect(entries).toHaveCount(2);
  await page.keyboard.press("Escape");
});

test("Modern: a button's menu closes a window; a window with unsaved work asks first, and stays on Cancel; a frame of tabs is one button", async ({ page }) => {
  await bootModern(page);
  await openHome(page);
  await press(page, button(page, "home (Thumbs)"), "right");
  await choose(page, ["Close"]);
  await expect(viewerOf(page, "/home")).toHaveCount(0);
  await expect(buttons(page)).toHaveCount(0);
  // Edit, with text not saved: it is asked, and Cancel keeps it.
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  const apps = viewerOf(page, "/apps");
  await apps.locator(".item").filter({ has: page.locator("span", { hasText: /^!Edit$/ }) }).dblclick();
  const editor = page.locator('.window[data-kind="text"]');
  await expect(editor).toHaveCount(1, { timeout: 60_000 });
  await editor.locator("textarea").fill("unsaved work");
  await expect(button(page, "* Untitled")).toHaveCount(1);
  await press(page, button(page, "* Untitled"), "right");
  await choose(page, ["Close"]);
  const box = page.locator('.window[data-kind="box"]');
  await expect(box).toContainText("has changes that are not saved");
  await expect(box.locator(".title")).toHaveText("Message from Edit");
  await box.locator("button", { hasText: "Cancel" }).click();
  await expect(editor).toBeVisible();
  await expect(button(page, "* Untitled")).toHaveCount(1);
  // Two terminals in one frame: one button, saying how many tabs.
  await apps.locator(".titlebar .close").click();
  const term = await openTerminal(page);
  await term.locator(".content").click({ button: "right" });
  await choose(page, ["New tab"]);
  await expect(terminals(page)).toHaveCount(2);
  await expect(buttons(page)).toHaveText(["* Untitled", "Terminal (2)"]);
});

test("Modern: the pager shows four workspaces; each keeps its windows, their stacking and the keyboard; the shortcut switches", async ({ page }) => {
  await bootModern(page);
  await expect(pager(page).locator(".applet-text span").filter({ hasText: /^Workspace/ })).toHaveText(["Workspace 1 (shown)", "Workspace 2", "Workspace 3", "Workspace 4"]);
  const viewer = await openHome(page);
  const term = await openTerminal(page);
  // A Terminal left running on the first counts, while the user is elsewhere.
  await page.keyboard.type("i=0; while true; do i=$((i+1)); echo $i > /tmp/count; sleep 0.2; done");
  await page.keyboard.press("Enter");
  await viewer.locator(".titlebar .title").click();
  await expect(viewer).toHaveClass(/focused/);
  const stacked = [await zOf(viewer), await zOf(term)];
  // Its windows on the pager.
  await expect(pager(page).locator(".applet-text span", { hasText: "Terminal" })).toHaveCount(1);
  await press(page, cell(page, 2));
  await expect(shownWorkspace(page)).toHaveText("Workspace 2 (shown)");
  await expect(windows(page)).toHaveCount(0);
  await expect(buttons(page)).toHaveCount(0);
  // A Terminal opened here is here only.
  const second = await openTerminal(page);
  await expect(windows(page)).toHaveCount(1);
  await expect(buttons(page)).toHaveText(["Terminal"]);
  const first = Number((await sh(page, second, "cat /tmp/count")).trim());
  await page.waitForTimeout(1500);
  const later = Number((await sh(page, second, "cat /tmp/count")).trim());
  expect(first).toBeGreaterThan(0);
  expect(later).toBeGreaterThan(first);
  // Back to the first: as it was left, the viewer in front with the keyboard.
  await press(page, cell(page, 1));
  await expect(windows(page)).toHaveCount(2);
  await expect(second).toBeHidden();
  await expect(viewer).toHaveClass(/focused/);
  expect([await zOf(viewer), await zOf(term)]).toEqual(stacked);
  // Ctrl-Alt-Right and Ctrl-Alt-Left go from one to the next.
  await page.keyboard.press("Control+Alt+ArrowRight");
  await expect(shownWorkspace(page)).toHaveText("Workspace 2 (shown)");
  await expect(second).toBeVisible();
  await expect(viewer).toBeHidden();
  await page.keyboard.press("Control+Alt+ArrowLeft");
  await expect(shownWorkspace(page)).toHaveText("Workspace 1 (shown)");
  await expect(viewer).toBeVisible();
});

test("Modern: a window moves to another workspace from its button's menu, and by dragging it on the pager", async ({ page }) => {
  await bootModern(page);
  const viewer = await openHome(page);
  const term = await openTerminal(page);
  await press(page, button(page, "Terminal"), "right");
  await choose(page, ["Move to workspace", "2"]);
  await expect(term).toBeHidden();
  await expect(buttons(page)).toHaveText([/^home/]);
  await press(page, cell(page, 2));
  await expect(term).toBeVisible();
  await expect(viewer).toBeHidden();
  // The viewer's outline, dragged from workspace 1 to workspace 3.
  const outline = await where(pager(page).locator(".applet-text span", { hasText: /^home/ }));
  const target = await where(cell(page, 3));
  await page.mouse.move(outline.x + 2, outline.y + 2);
  await page.mouse.down();
  await page.mouse.move(outline.x + 12, outline.y + 6, { steps: 3 });
  await page.mouse.move(target.x + 8, target.y + 8, { steps: 5 });
  await page.mouse.up();
  await press(page, cell(page, 3));
  await expect(viewer).toBeVisible();
  await expect(term).toBeHidden();
  await press(page, cell(page, 1));
  await expect(windows(page)).toHaveCount(0);
});

test("Modern: a task list that is killed leaves the bar, and the windows iconised to it come to the pinboard", async ({ page }) => {
  await bootModern(page);
  const viewer = await openHome(page);
  const term = await openTerminal(page);
  await viewer.locator(".titlebar .iconise").click();
  await expect(button(page, "[home (Thumbs)]")).toHaveCount(1);
  await expect(pinned(page)).toHaveCount(0);
  await term.locator(".content").click();
  await sh(page, term, 'for d in /proc/[0-9]*; do [ "$(cat $d/comm 2>/dev/null)" = TaskList ] && kill ${d#/proc/}; done; true');
  await expect(taskList(page)).toHaveCount(0);
  await expect(pinned(page)).toHaveCount(1);
  await pinned(page).dblclick();
  await expect(viewer).toBeVisible();
  // Iconising now goes to the pinboard: nothing can be lost.
  await term.locator(".titlebar .iconise").click();
  await expect(pinned(page)).toHaveCount(1);
  await expect(pager(page)).toBeVisible();
});

test("Modern: the desktop is up before any applet is started, and the theme was applied before then (boot order, not timing)", async ({ page }) => {
  await bootModern(page);
  // The boot marks (packages/desktop/src/boot.ts): the kernel's, the Wimp's, the Services module's and the page's, on one timeline.
  const marks = await page.evaluate(async () => {
    await (window as unknown as { __ossysMarks(): Promise<void> }).__ossysMarks();
    return performance.getEntriesByType("mark").filter((m) => m.name.startsWith("ossys:")).map((m) => [m.name, m.startTime] as [string, number]);
  });
  const at = (name: string) => marks.find(([n]) => n === name)?.[1] ?? NaN;
  // The theme (style sheet, pictures, sprites) reached the page before the kernel reported itself up,
  // and the applets (each a Python process to compile, started as services) were started only after that.
  expect(at("ossys:page theme")).toBeLessThan(at("ossys:kernel-up"));
  // "After that" is the page's word, not the kernel's clock: the page says when it has painted the desktop.
  expect(at("ossys:kernel-up")).toBeLessThan(at("ossys:page shown"));
  expect(at("ossys:page shown")).toBeLessThan(at("ossys:services start"));
  expect(at("ossys:services start")).toBeLessThan(at("ossys:services started"));
  // The task list shows them under Services, apart from the user's tasks.
  await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click();
  const list = page.locator(".window").filter({ has: page.locator(".titlebar .title", { hasText: /^Tasks$/ }) });
  await expect(list.locator(".row.heading span:first-child")).toHaveText(["Application tasks", "Services", "Module tasks", "System memory allocation", "Processor"]);
  const row = (label: string) => list.locator(".row:not(.heading) span:first-child").filter({ hasText: new RegExp(`^${label}$`) });
  await expect(row("TaskList")).toHaveCount(1);
  await expect(row("Pager")).toHaveCount(1);
});

test("Classic: no applets but Volume, and one workspace; iconising goes to the pinboard as before", async ({ page }) => {
  await boot(page, []);
  const term = await openTerminal(page);
  // (Volume is started when the Filer has set up Apps and its Utilities, two steps of its set-up: a second or two in
  // Firefox on a first visit, as a test's is. Any other applet the bar lists would be started with it, or when the
  // other directories are set up, so the count is taken some seconds after it has come.)
  await expect(volume(page)).toHaveCount(1, { timeout: 60_000 });
  await page.waitForTimeout(3000);
  await expect(page.locator("#iconbar .applet")).toHaveCount(1);
  await page.keyboard.press("Control+Alt+ArrowRight");
  await expect(term).toBeVisible();
  await term.locator(".titlebar .iconise").click();
  await expect(term).toBeHidden();
  await expect(pinned(page)).toHaveCount(1);
  await expect(pinned(page).locator("span")).toHaveText("Terminal");
  await pinned(page).dblclick();
  await expect(term).toBeVisible();
});

test("the style switched at run time stops or starts the applets, and Classic gathers every workspace's windows", async ({ page }) => {
  await bootModern(page);
  const term = await openTerminal(page);
  await press(page, cell(page, 3));
  const other = await openTerminal(page);
  await expect(term).toBeHidden();
  await sh(page, other, `python -c "from ossys import wimp; wimp.set_option('desktop.style', 'Classic')"`);
  await expect(page.locator("#desktop")).toHaveAttribute("data-style", "classic");
  await expect(page.locator("#iconbar .applet")).toHaveCount(1, { timeout: 30_000 });
  await expect(volume(page)).toHaveCount(1);
  await expect(term).toBeVisible();
  await expect(other).toBeVisible();
  await other.locator(".content").click();
  await sh(page, other, `python -c "from ossys import wimp; wimp.set_option('desktop.style', 'Modern')"`);
  await expect(taskList(page)).toBeVisible({ timeout: 60_000 });
  await expect(pager(page)).toBeVisible({ timeout: 60_000 });
  await expect(buttons(page)).toHaveText(["Terminal", "Terminal"]);
});

test("a program without the grant is refused the window list, clearly, and cannot grant it to itself; the user can, at the Supervisor's prompt", async ({ page }) => {
  await bootModern(page);
  const term = await openTerminal(page);
  await sh(page, term, `printf 'from ossys import windows\\ntry:\\n    print("windows:", len(windows.list()))\\nexcept PermissionError as e:\\n    print("refused:", e)\\n' > /home/peek.py`);
  expect(await sh(page, term, "python /home/peek.py")).toMatch(/^refused: this program has not been granted ossys:desktop\/windows@0\.1/);
  // A program running *grant for itself is refused (a trusted command), through the interface or pysh.
  expect(await sh(page, term, `python -c "import ossys, sys; print(ossys.lookup('ossys:kernel/modules@0.2').run_command('grant /home/peek.py ossys:desktop/windows@0.1', ossys.handle_of(sys.stdout)))" 2>&1 | tail -1`)).toMatch(/denied/);
  expect(await sh(page, term, "echo '*grant /home/peek.py ossys:desktop/windows@0.1' | pysh")).toBe("*grant may only be used at the Supervisor's prompt (type supervisor, or press F12)\n");
  // Nor does an application outside /apps get it by its !Boot: the Filer honours `filer grant` only for the applications
  // of the image. Out here a !Boot's plain `filer` lines are acted on, by the Filer itself (no process is
  // started for them), before the directory is shown; anything else in it is not run: opening a directory runs no script.
  await sh(page, term, `mkdir '/home/!Sneak' && cp /home/peek.py '/home/!Sneak/!Run.py' && printf '#!/bin/sh\\nfiler grant ossys:desktop/windows@0.1\\nfiler type sneak "$APP/!Run.py" # plain\\ntouch /home/ran\\nfiler type snuck $(echo x)\\n' > '/home/!Sneak/!Boot'`);
  const started = () => sh(page, term, "cut -d' ' -f5 /proc/loadavg");
  // (The Log service is started by the first line logged; started here, it is not counted below.)
  await sh(page, term, "logger -t test ready");
  const before = Number(await started());
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = page.locator('.window[data-kind="icons"]');
  await expect(home.locator(".item")).toHaveCount(2);
  await home.locator(".close").click();
  await term.locator(".titlebar .title").click({ position: { x: 20, y: 10 } });
  expect(Number(await started()) - before).toBe(1);
  expect(await sh(page, term, "filer types | grep -e sneak -e snuck | tr '\\t' =; ls /home | cat")).toBe("sneak=/home/!Sneak/!Run.py\n!Sneak\npeek.py\n");
  expect(await sh(page, term, "python '/home/!Sneak/!Run.py'")).toMatch(/^refused:/);
  expect(await sh(page, term, "python /home/peek.py")).toMatch(/^refused:/);
  // The user's own decision: *grant at a Supervisor prompt.
  const text = textOf(term);
  await page.keyboard.type("supervisor");
  await page.keyboard.press("Enter");
  await expect(text).toHaveText(/supervisor\n\n\*$/);
  await page.keyboard.type("grant /home/peek.py ossys:desktop/windows@0.1");
  await page.keyboard.press("Enter");
  await expect(text).toHaveText(/windows@0\.1\n\*$/);
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  expect(await sh(page, term, "python /home/peek.py")).toBe("windows: 1\n");
});

test("the Volume applet sits last on the bar; a click on its loudspeaker mutes, on its upright level sets the volume, and the wheel turns it", async ({ page }) => {
  await boot(page, []);
  const words = volume(page).locator(".applet-text span");
  await expect(words).toHaveText("Volume 100%", { timeout: 60_000 });
  // Last of what the bar sets out, just before the OSSys icon.
  expect(await page.locator("#iconbar .icon, #iconbar .applet").evaluateAll((els) => {
    const shown = els.filter((e) => (e as HTMLElement).offsetWidth > 0).sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x);
    return shown.slice(-2).map((e) => (e as HTMLElement).dataset.appletName ?? (e as HTMLElement).dataset.iconName);
  })).toEqual(["the volume", "OSSys"]);
  const box = (await volume(page).locator("canvas").boundingBox())!;
  await page.mouse.click(box.x + 12, box.y + box.height / 2);
  await expect(words).toHaveText("Volume 100%, muted");
  // A quarter of the way up the level (upright, 6 pixels in from the bar's top and bottom): 25%, and no longer muted.
  await page.mouse.click(box.x + 29 + 4, box.y + box.height - 6 - (box.height - 12) / 4);
  await expect(words).toHaveText("Volume 25%");
  // (The stored options the Audio module reads.)
  await expect.poll(() => page.evaluate(() => localStorage.getItem("ossys-options") ?? "")).toContain('["sound.volume","25"]');
  await press(page, words, "right");
  await choose(page, ["Volume", "75%"]);
  await expect(words).toHaveText("Volume 75%");
  // The wheel over it: 5% a notch, up away from the user.
  await page.mouse.move(box.x + 10, box.y + box.height / 2);
  await page.mouse.wheel(0, -100);
  await expect(words).toHaveText("Volume 80%");
  await page.mouse.wheel(0, 200);
  await expect(words).toHaveText("Volume 70%");
});

test("the Clipboard applet keeps what was copied, newest first; one chosen from its menu is the clipboard again; Clear history empties it; nothing is recorded while paused", async ({ page }) => {
  await bootModern(page);
  const words = clipboard(page).locator(".applet-text span");
  await expect(words).toHaveText("Clipboard history: 0", { timeout: 60_000 });
  const term = await openTerminal(page);
  const copy = (text: string) => sh(page, term, `python -c "from ossys import wimp; wimp.set_clipboard('${text}')"`);
  const entries = () => page.locator(".menu > .entry").evaluateAll((els) => els.map((e) => ((e as HTMLElement).classList.contains("ticked") ? "*" : "") + (e as HTMLElement).dataset.text));
  await copy("echo first");
  await expect(words).toHaveText("Clipboard history: 1");
  await copy("echo   second\\n and more");
  await expect(words).toHaveText("Clipboard history: 2");
  // A click lists them above the bar, one line each, the clipboard's ticked; the older one chosen is the clipboard again, and pasted.
  await press(page, words);
  await expect.poll(entries).toEqual(["*echo second and more", "echo first", "Clear history", "Pause"]);
  await choose(page, ["echo first"]);
  await term.locator(".content").click();
  await page.keyboard.press("Control+Shift+V");
  await expect(textOf(term)).toHaveText(/\$ echo first$/);
  await page.keyboard.press("Control+U");
  // It went to the top (and what is copied again moves, not doubles); the menu button's menu has Info and Quit too.
  await copy("echo first");
  await press(page, words, "right");
  await expect.poll(entries).toEqual(["Info", "*echo first", "echo second and more", "Clear history", "Pause", "Quit"]);
  await choose(page, ["Clear history"]);
  await expect(words).toHaveText("Clipboard history: 0");
  // Paused, a copy is not recorded (it is the clipboard all the same); recording again, the next one is.
  await press(page, words);
  await expect.poll(entries).toEqual(["(Nothing copied yet)", "Clear history", "Pause"]);
  await choose(page, ["Pause"]);
  await expect(words).toHaveText("Clipboard history: 0, paused");
  await copy("unseen");
  await press(page, words);
  await choose(page, ["Pause"]);
  await expect(words).toHaveText("Clipboard history: 0");
  await copy("seen");
  await expect(words).toHaveText("Clipboard history: 1");
  await press(page, words);
  await expect.poll(entries).toEqual(["*seen", "Clear history", "Pause"]);
  await page.keyboard.press("Escape");
});

test("the CPU load applet, once on the bar, draws the load; a busy program raises it; a click opens the graph; the span is chosen from the menu and the wheel, on the bar or in the window; Configure... sets its colours", async ({ page }) => {
  // On the bar by the stored layout, as Configure's Icon bar section (or a drop on the bar while it is edited) leaves it.
  // (Stored in the form of before 5 Dec 2026, when CPU was at the top of /apps: read as /apps/Utilities/!CPU.)
  await boot(page, [["iconbar.layout", "/apps/!Filer:Files\n/apps/!Filer:Apps\n/apps/!Terminal\n|\n/apps/!CPU"]]);
  const cpu = applet(page, "the CPU load");
  const load = cpu.locator(".applet-text span");
  await expect(load).toHaveText(/^Load \d+\.\d\d of \d+ CPUs?$/, { timeout: 60_000 });
  const term = await openTerminal(page);
  await sh(page, term, "sh -c 'while :; do :; done' >/dev/null 2>&1 &");
  await expect.poll(async () => Number(/Load (\S+)/.exec(await load.textContent() ?? "")?.[1]), { timeout: 30_000 }).toBeGreaterThan(0.6);
  await sh(page, term, "kill %1");
  // Run again by hand (as a double-click does) while it runs on the bar: the running one opens its window.
  await sh(page, term, "'/apps/Utilities/!CPU/!RunImage'");
  const graph = titled(page, /^CPU load: the last 30 s$/);
  await expect(graph).toBeVisible();
  expect(await page.locator("#iconbar .applet").count()).toBe(1);
  await graph.locator(".close").click();
  await press(page, load);
  await expect(graph).toBeVisible();
  await press(page, load, "right");
  await choose(page, ["Time span", "1 minute"]);
  await expect(titled(page, /^CPU load: the last 1 min$/)).toBeVisible();
  // The tabs down the window's left: Per task lists each busy task; kept as cpumon.view.
  const tabs = titled(page, /^CPU load: the last 1 min$/).locator("canvas");
  const at = (await tabs.boundingBox())!;
  await page.mouse.click(at.x + 40, at.y + 58);
  const byTask = titled(page, /^CPU load by task: the last 1 min$/);
  await expect(byTask).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("ossys-options") ?? "")).toContain('["cpumon.view","tasks"]');
  await byTask.screenshot({ path: "test-results/cpu-by-task.png" });
  await page.mouse.click(at.x + 40, at.y + 24);
  await expect(titled(page, /^CPU load: the last 1 min$/)).toBeVisible();
  // The wheel over the applet steps through the spans: away from the user longer, towards shorter.
  const bar = await where(load);
  await page.mouse.move(bar.x + 3, bar.y + 3);
  await page.mouse.wheel(0, -100);
  await expect(titled(page, /^CPU load: the last 5 min$/)).toBeVisible();
  await page.mouse.wheel(0, 200);
  await expect(titled(page, /^CPU load: the last 30 s$/)).toBeVisible();
  // And over the window.
  const plot = (await titled(page, /^CPU load: the last 30 s$/).locator("canvas").boundingBox())!;
  await page.mouse.move(plot.x + plot.width / 2, plot.y + plot.height / 2);
  await page.mouse.wheel(0, 100);
  await expect(titled(page, /^CPU load: the last 10 s$/)).toBeVisible();
  // Configure... opens Configure's CPU load section alone; its colours are seen as they are chosen.
  /** Pixels inside the bar's well that are exactly this colour. */
  const count = (rgb: number[]) => cpu.locator("canvas").evaluate((c: HTMLCanvasElement, rgb) => {
    const gh = Math.min(c.height - 12, 40), gy = Math.floor((c.height - gh) / 2);
    const d = c.getContext("2d")!.getImageData(6, gy + 3, c.width - 12, gh - 6).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] === rgb[0] && d[i + 1] === rgb[1] && d[i + 2] === rgb[2]) n++;
    return n;
  }, rgb);
  await expect.poll(() => count([0, 0, 0])).toBeGreaterThan(0);
  await press(page, load, "right");
  await choose(page, ["Configure..."]);
  const pane = titled(page, /^CPU load configuration$/);
  await expect(pane).toBeVisible({ timeout: 30_000 });
  await pickFrom(pane.locator('select[data-name="cpumon.background"]'), "White");
  await expect.poll(() => count([255, 255, 255]), { timeout: 10_000 }).toBeGreaterThan(0);
  expect(await count([0, 0, 0])).toBe(0);
});

test("the icon bar's colour, from Configure's Icon bar section: the bar and an applet's ink follow it as it is chosen, Cancel puts the theme's back, and Set keeps it from the first screen", async ({ page }) => {
  await boot(page, [["iconbar.layout", "/apps/!Filer:Files\n/apps/!Filer:Apps\n/apps/!Terminal\n|\n/apps/!Clock"]]);
  const bar = page.locator("#iconbar");
  const time = applet(page, "the clock").locator(".applet-text span");
  await expect(time).toHaveText(/^\d\d:\d\d$/, { timeout: 60_000 });
  const look = () => bar.evaluate((el) => { const s = getComputedStyle(el); return [s.backgroundColor, s.backgroundImage === "none"]; });
  const theirs = await look();
  expect(theirs[1]).toBe(false);
  /** Whether the clock's digits are drawn in near white (the bar's text colour, theme.bar-text, as the applet hears it). */
  const white = () => applet(page, "the clock").locator("canvas").evaluate((c: HTMLCanvasElement) => {
    const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i]! > 230 && d[i + 1]! > 230 && d[i + 2]! > 230 && d[i + 3]! > 200) n++;
    return n > 10;
  });
  expect(await white()).toBe(false);
  await bar.click({ button: "right", position: { x: 640, y: 30 } });
  await page.locator('.menu .entry[data-text="Settings..."]').click();
  const pane = titled(page, /^Icon bar configuration$/);
  await expect(pane).toBeVisible({ timeout: 60_000 });
  await pickFrom(pane.locator('select[data-name="iconbar.background"]'), "Navy");
  await expect.poll(look).toEqual(["rgb(32, 48, 96)", true]);
  await expect.poll(white, { timeout: 10_000 }).toBe(true);
  // Cancel puts the theme's back (its texture too), and the applet with it.
  await pane.locator('button[data-name="cancel"]').click();
  await expect.poll(look).toEqual(theirs);
  await expect.poll(white, { timeout: 10_000 }).toBe(false);
  // Set keeps it: the next session's first screen has it.
  await bar.click({ button: "right", position: { x: 640, y: 30 } });
  await page.locator('.menu .entry[data-text="Settings..."]').click();
  await pickFrom(pane.locator('select[data-name="iconbar.background"]'), "White");
  await pane.locator('button[data-name="set"]').click();
  await expect(pane).toHaveCount(0);
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 30_000 });
  expect(await look()).toEqual(["rgb(255, 255, 255)", true]);
});

test("the icon bar's icon size and height, from Configure's Icon bar section: the bar, an applet, the desktop's room and theme.bar-height follow; a height too small for the icons is raised; Cancel puts the theme's back", async ({ page }) => {
  await boot(page, [["iconbar.layout", "/apps/!Filer:Files\n/apps/!Filer:Apps\n/apps/!Terminal\n|\n/apps/!Clock"]]);
  const bar = page.locator("#iconbar");
  const clock = applet(page, "the clock");
  await expect(clock.locator(".applet-text span")).toHaveText(/^\d\d:\d\d$/, { timeout: 60_000 });
  /** The bar's height, a launcher's sprite's size, the clock's canvas height (the size it was told: the bar's less its top edge) and the room left for windows. */
  const sizes = () => page.evaluate(() => {
    const px = (sel: string) => document.querySelector<HTMLElement>(sel)!.getBoundingClientRect().height;
    return [px("#iconbar"), px('#iconbar .icon[data-icon-name="Terminal"] img'), document.querySelector<HTMLCanvasElement>('#iconbar .applet[data-applet-name="the clock"] canvas')!.height,
      innerHeight - px("#windows")];
  });
  const theirs = await sizes();
  expect(theirs).toEqual([64, 34, 63, 64]);
  await bar.click({ button: "right", position: { x: 640, y: 30 } });
  await page.locator('.menu .entry[data-text="Settings..."]').click();
  const pane = titled(page, /^Icon bar configuration$/);
  await expect(pane).toBeVisible({ timeout: 60_000 });
  // Icons of 56 pixels and their names do not fit Classic's 64: the bar grows to hold them.
  await pickFrom(pane.locator('select[data-name="iconbar.icon-size"]'), "56 pixels");
  await expect.poll(sizes).toEqual([86, 56, 85, 86]);
  // A height chosen; then one too small, raised to fit; then Fit the icons.
  await pickFrom(pane.locator('select[data-name="iconbar.height"]'), "112 pixels");
  await expect.poll(sizes).toEqual([112, 56, 111, 112]);
  await pickFrom(pane.locator('select[data-name="iconbar.height"]'), "48 pixels");
  await expect.poll(sizes).toEqual([86, 56, 85, 86]);
  await pickFrom(pane.locator('select[data-name="iconbar.icon-size"]'), "24 pixels");
  await pickFrom(pane.locator('select[data-name="iconbar.height"]'), "Fit the icons");
  await expect.poll(sizes).toEqual([54, 24, 53, 54]);
  // What applets and X hear: the bar's height and the desktop's room above it.
  await pickFrom(pane.locator('select[data-name="iconbar.height"]'), "96 pixels");
  await expect.poll(sizes).toEqual([96, 24, 95, 96]);
  const term = await openTerminal(page);
  const said = await sh(page, term, `python3 -c "from ossys import wimp; print('bar', wimp.get_option('theme.bar-height'), wimp.get_option('theme.desktop-height'))"`);
  expect(said).toContain(`bar 96 ${await page.evaluate(() => innerHeight - 96)}`);
  await page.keyboard.type("exit\n");
  await expect(term).toHaveCount(0);
  // Cancel puts the theme's back.
  await pane.locator('button[data-name="cancel"]').click();
  await expect.poll(sizes).toEqual(theirs);
});

test("the Clock applet, once on the bar, shows the time: seconds, 12 hours and the analogue face from its menu; a click, or a double-click on !Clock, opens its clock window", async ({ page }) => {
  await boot(page, [["iconbar.layout", "/apps/!Filer:Files\n/apps/!Filer:Apps\n/apps/!Terminal\n|\n/apps/!Clock"]]);
  const clock = applet(page, "the clock");
  const time = clock.locator(".applet-text span");
  await expect(time).toHaveText(/^\d\d:\d\d$/, { timeout: 60_000 });
  await press(page, time, "right");
  await choose(page, ["Seconds"]);
  await expect(time).toHaveText(/^\d\d:\d\d:\d\d$/);
  const first = await time.textContent();
  await expect.poll(() => time.textContent(), { timeout: 5000 }).not.toBe(first);
  await press(page, time, "right");
  await choose(page, ["12-hour clock"]);
  await expect(time).toHaveText(/^\d{1,2}:\d\d:\d\d [ap]m$/);
  // Analogue: a face as wide as it is high, drawn in other colours than the bar's (the time stays, in words unseen).
  const width = (await clock.boundingBox())!.width;
  await press(page, time, "right");
  await choose(page, ["Style", "Analogue"]);
  await expect.poll(async () => (await clock.boundingBox())!.width).toBeLessThan(width);
  // (Near the top of the face, above where the digits were, and the face's area in all.)
  const marked = () => clock.locator("canvas").evaluate((c: HTMLCanvasElement) => {
    const g = c.getContext("2d")!, d = g.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i + 3]! > 0) n++;
    return [g.getImageData(c.width / 2, c.height / 2 - (c.width - 8) / 2 + 3, 1, 1).data[3]! > 0, n > 400];
  });
  await expect.poll(marked).toEqual([true, true]);
  await expect(time).toHaveText(/^\d{1,2}:\d\d:\d\d [ap]m$/);
  await clock.locator("canvas").click();
  const win = titled(page, /^Clock \d\d:\d\d:\d\d$/);
  await expect(win).toBeVisible({ timeout: 30_000 });
  // A double-click on !Clock while the applet runs hands the request to it ("clock-window"): its window
  // again, not a second clock; so Quit on the applet's menu takes the window with it.
  await win.locator(".close").click();
  await expect(win).toHaveCount(0);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await page.locator('.window[data-kind="icons"][data-help="/apps"]').locator(".item").filter({ has: page.locator("span", { hasText: /^!Clock$/ }) }).dblclick();
  await expect(win).toHaveCount(1, { timeout: 30_000 });
  await press(page, time, "right");
  await choose(page, ["Quit"]);
  await expect(win).toHaveCount(0, { timeout: 20_000 });
});

test("applications not kept resident: one with an icon ends with its last window, its icon never shown; one that watches the option stays", async ({ page }) => {
  await boot(page, [["desktop.style", "Modern"], ["apps.resident", "off"]]);
  await expect(taskList(page)).toBeVisible({ timeout: 60_000 });
  const term = await openTerminal(page);
  await typeCommand(page, term, "/apps/!Edit/!Run & /apps/!Alarm/!Run &");
  await expect(page.locator(".window .titlebar .title", { hasText: "Untitled" })).toBeVisible({ timeout: 60_000 });
  const icon = page.locator('#iconbar-right .icon[data-icon-name="Edit"]');
  await expect(icon).toHaveCount(1);
  await expect(icon).toBeHidden();
  await page.locator(".window:has(.titlebar .title:text('Untitled')) .titlebar .close").click();
  await expect(icon).toHaveCount(0, { timeout: 15_000 });
  await term.locator(".titlebar .title").click();
  const ps = await typeCommand(page, term, "ps");
  expect(ps).toMatch(/Alarm/);
  expect(ps).not.toMatch(/ Edit\n/);
});
