import { expect, test, type Locator, type Page } from "@playwright/test";
import { listing, openTerminal, pickFrom, typeCommand } from "./shell";
import { toFront } from "@ossys/test-kit/e2e";
import { FakeDropbox } from "../../packages/modules/test/fake-dropbox.ts";

// OSSys boots to the desktop. The icon bar holds the Terminal app; each click on it
// opens a window with its own shell. Windows are moved, resized and closed by the desktop
// itself, whatever the programs in them are doing.

const windows = (page: Page) => page.locator(".window");
/** The text of the terminal in a window. */
const textOf = (win: Locator) => win.locator(".window-text");

async function boot(page: Page) {
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Terminal"]')).toBeVisible();
}


/** Types a command in the window that has the keyboard and returns what it printed. */
const sh = (page: Page, win: Locator, line: string, timeout = 20_000) => typeCommand(page, textOf(win), line, timeout);

test("boots to the desktop, with the Terminal app on the icon bar", async ({ page }) => {
  await boot(page);
  await expect(page.locator("#desktop")).toBeVisible();
  await expect(page.locator("#boot")).toBeHidden();
  await expect(windows(page)).toHaveCount(0);
  await expect(page.locator('#iconbar .icon[data-icon-name="OSSys"]')).toBeVisible();
  // The Supervisor started the desktop and is waiting at its prompt behind it.
  await expect(page.locator("#console-text")).toHaveText(/^OSSys v[0-9.]+(_\d+)? supervisor\n\n\*$/);
});

// ADR 0135: every window carries whose it is, drawn by the page from the kernel's account; a program that calls its
// window "Sign in" and asks a password is still shown as itself, never as the system asking a secret, which Configure's
// Network pane (its relay token) is; nothing the window draws covers its mark.
test("whose each window is: a program's window carries its own name, Sign in by a program is not the system's, a canvas does not cover the mark", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  const term = await openTerminal(page);
  const mark = (win: Locator) => win.locator("ossys-owner").first();
  await expect(mark(term)).toHaveAttribute("aria-label", "Window of OSSys: Terminal");
  const script = ["from ossys import wimp", "import time",
    "f = wimp.create_form('Sign in', [{'kind': 'field', 'name': 'pw', 'label': 'Password', 'options': ['secret']}])",
    "c = wimp.create_canvas('Cover', 300, 200)", "wimp.Picture().colour('black').rect(-50, -50, 400, 300).draw_on(c)", "time.sleep(600)", ""].join("\n");
  // (Typed, not waited on as a command: the line is long enough to wrap.)
  await page.keyboard.insertText(`echo ${Buffer.from(script).toString("base64")} | base64 -d > /tmp/signin.py && (python /tmp/signin.py &)`);
  await page.keyboard.press("Enter");
  const form = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: /^Sign in$/ }) });
  const cover = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(".title", { hasText: /^Cover$/ }) });
  await expect(mark(form)).toHaveAttribute("aria-label", "Window of signin.py, a program of yours", { timeout: 30_000 });
  await expect(form.locator("ossys-owner")).toHaveCount(1);
  // The canvas's own drawing, all of it black, is under its mark: the mark is what is at its middle.
  await expect(mark(cover)).toHaveAttribute("aria-label", "Window of signin.py, a program of yours");
  const atMark = await mark(cover).evaluate((host) => { const r = host.getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === host; });
  expect(atMark).toBe(true);
  // Configure's Network pane asks a token: the system asking a secret, held above the program's windows.
  await term.locator(".titlebar .title").click();
  await page.keyboard.insertText("'/apps/!Configure/!Run' Network &");
  await page.keyboard.press("Enter");
  const pane = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: /^Network configuration$/ }) });
  await expect(mark(pane)).toHaveAttribute("aria-label", "Window of OSSys: Configure", { timeout: 60_000 });
  await expect(pane.locator("ossys-owner")).toHaveCount(1);
  await pane.locator('input[data-name="network.token"]').click();
  expect(Number(await pane.evaluate((el) => el.style.zIndex))).toBeGreaterThan(Number(await cover.evaluate((el) => el.style.zIndex)));
  // The window switcher says whose each window is in the same words.
  await page.keyboard.down("Control");
  await page.keyboard.press("Backquote");
  await expect(page.locator("#switcher")).toContainText("signin.py, a program of yours");
  await page.keyboard.up("Control");
});

test("a click on Terminal opens a window with a shell; each window has its own", async ({ page }) => {
  await boot(page);
  const first = await openTerminal(page);
  await expect(first.locator(".title")).toHaveText("Terminal");
  await expect(first).toHaveClass(/focused/);
  expect(await sh(page, first, "echo $BASH_VERSION")).toMatch(/^5\.2\./);
  expect(await sh(page, first, "pwd; stty size")).toBe("/home\n24 80\n");
  expect(await sh(page, first, "ls / | grep sys")).toBe("sys\n");
  expect(await sh(page, first, "where=first")).toBe("");

  const second = await openTerminal(page);
  await expect(second).toHaveClass(/focused/);
  await expect(first).not.toHaveClass(/focused/);
  expect(await sh(page, second, 'echo "[$where]"')).toBe("[]\n");
  // A click on the first window brings it forward and gives it the keyboard.
  await first.locator(".titlebar .title").click();
  await expect(first).toHaveClass(/focused/);
  expect(await sh(page, first, 'echo "[$where]"')).toBe("[first]\n");
  // Both share the one file system.
  expect(await sh(page, first, "echo shared > /tmp/note")).toBe("");
  // (The second window opened down and right of the first: its corner shows from behind.)
  const box = (await second.locator(".content").boundingBox())!;
  await second.locator(".content").click({ position: { x: box.width - 60, y: box.height - 6 } });
  await expect(second).toHaveClass(/focused/);
  expect(await sh(page, second, "cat /tmp/note")).toBe("shared\n");
});

test("windows can be moved and resized, and the shell sees the new size", async ({ page }) => {
  await boot(page);
  const win = await openTerminal(page);
  const before = (await win.boundingBox())!;
  const title = (await win.locator(".titlebar .title").boundingBox())!;
  await page.mouse.move(title.x + 50, title.y + 10);
  await page.mouse.down();
  await page.mouse.move(title.x + 170, title.y + 70, { steps: 5 });
  await page.mouse.up();
  const moved = (await win.boundingBox())!;
  expect(Math.round(moved.x - before.x)).toBe(120);
  expect(Math.round(moved.y - before.y)).toBe(60);

  const grip = (await win.locator(".resize").boundingBox())!;
  await page.mouse.move(grip.x + 8, grip.y + 8);
  await page.mouse.down();
  await page.mouse.move(grip.x - 200, grip.y - 100, { steps: 5 });
  await page.mouse.up();
  const resized = (await win.boundingBox())!;
  expect(resized.width).toBeLessThan(moved.width - 150);
  expect(resized.height).toBeLessThan(moved.height - 60);
  const [rows, cols] = (await sh(page, win, "stty size")).trim().split(" ").map(Number);
  expect(rows).toBeGreaterThan(5);
  expect(rows).toBeLessThan(24);
  expect(cols).toBeGreaterThan(20);
  expect(cols).toBeLessThan(80);
});

test("a window closes when its shell exits, and closing a window ends what ran in it", async ({ page }) => {
  await boot(page);
  const first = await openTerminal(page);
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await expect(windows(page)).toHaveCount(0);
  void first;

  const busy = await openTerminal(page);
  await page.keyboard.type("echo running; sleep 1000");
  await page.keyboard.press("Enter");
  await expect(textOf(busy)).toHaveText(/running\n$/);
  await busy.locator(".close").click();
  await expect(windows(page)).toHaveCount(0);
  // The desktop carries on: another terminal opens and works.
  const next = await openTerminal(page);
  expect(await sh(page, next, "echo still here")).toBe("still here\n");
});

test("a busy program does not hold up the desktop", async ({ page }) => {
  await boot(page);
  const busy = await openTerminal(page);
  // A program that computes without ever calling the system.
  await page.keyboard.type("echo spinning; while :; do :; done");
  await page.keyboard.press("Enter");
  await expect(textOf(busy)).toHaveText(/spinning\n$/);
  // Its window still moves, and other programs still start and run.
  const before = (await busy.boundingBox())!;
  const title = (await busy.locator(".titlebar .title").boundingBox())!;
  await page.mouse.move(title.x + 30, title.y + 10);
  await page.mouse.down();
  await page.mouse.move(title.x + 130, title.y + 10, { steps: 4 });
  await page.mouse.up();
  expect(Math.round((await busy.boundingBox())!.x - before.x)).toBe(100);
  const other = await openTerminal(page);
  expect(await sh(page, other, "echo $((6 * 7))")).toBe("42\n");
  // Ctrl-C reaches the spinning shell, although it never calls the system.
  await busy.locator(".titlebar .title").click({ position: { x: 20, y: 10 } });
  await expect(busy).toHaveClass(/focused/);
  await page.keyboard.press("Control+c");
  await expect(textOf(busy)).toHaveText(/\^C\s*\n[^\n]*\$ $/);
  expect(await sh(page, busy, "echo back")).toBe("back\n");
  // So does it reach Python in a loop, as KeyboardInterrupt.
  await page.keyboard.type("python -c 'while True: pass'");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1500);
  await page.keyboard.press("Control+c");
  await expect(textOf(busy)).toHaveText(/KeyboardInterrupt\s*\n[^\n]*\$ $/, { timeout: 15_000 });
  // And closing a window ends whatever is in it, listening or not.
  await page.keyboard.type("while :; do :; done");
  await page.keyboard.press("Enter");
  await busy.locator(".titlebar .close").click();
  await expect(windows(page)).toHaveCount(1);
  await page.waitForTimeout(2000);
  await windows(page).first().locator(".content").click();
  expect(await sh(page, windows(page).first(), "echo fine")).toBe("fine\n");
});

test("F12 switches to the Supervisor's console and back; the Terminal, a service, is stopped there and started again by its icon", async ({ page }) => {
  await boot(page);
  const win = await openTerminal(page);
  expect(await sh(page, win, "kept=yes")).toBe("");
  await page.keyboard.press("F12");
  await expect(page.locator("body")).toHaveAttribute("data-view", "console");
  await expect(page.locator("#boot")).toBeVisible();
  const con = page.locator("#console-text");
  // (The Terminal is a program the system started for its icon, not a module.)
  await page.keyboard.type("services Terminal");
  await page.keyboard.press("Enter");
  await expect(con).toHaveText(/Terminal +0\.2\.0 +running +\d+ +0 +icon:left:terminal:Terminal\nProgram: \/apps\/!Terminal\/!Run\n[^]*\*$/);
  await page.keyboard.type("svstop Terminal");
  await page.keyboard.press("Enter");
  await expect(con).toHaveText(/svstop Terminal\n\*$/);
  // Stopping it takes its windows with it; the icon is the system's, and stays.
  await page.locator("#to-desktop").click();
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop");
  await expect(windows(page)).toHaveCount(0);
  await expect(page.locator("#iconbar-left .icon span")).toHaveText(["Files", "Apps", "Terminal"]);
  // The OSSys icon's menu leads to the console too; a click on the Terminal's icon starts it afresh.
  await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
  await page.locator('.menu .entry[data-text="Supervisor"]').click();
  await expect(page.locator("body")).toHaveAttribute("data-view", "console");
  await page.keyboard.press("F12");
  const again = await openTerminal(page);
  expect(await sh(page, again, "echo ok; echo kept=$kept")).toBe("ok\nkept=\n");
});

// ---- The Filer ---------------------------------------------------------------------

/** A Filer viewer by its path (its help); Configure's own windows, which are not paths, by their title. */
const viewer = (page: Page, path: string) =>
  path.startsWith("/")
    ? page.locator(`.window[data-kind="icons"][data-help="${path}"]`)
    : page.locator(`.window[data-kind="icons"]`).filter({ has: page.locator(".title", { hasText: new RegExp(`^${path}( —.*)?$`) }) });
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name.replace(".", "\\.")}$`) }) });

/**
 * Presses the menu button on something and chooses from the menu by a path of entry texts
 * (["File 'a.txt'", "Delete"]). `typed` goes into the field of the submenu the path ends at.
 */
async function menu(page: Page, on: Locator, path: string | string[], typed?: string) {
  await on.click({ button: "right" });
  const steps = typeof path === "string" ? [path] : path;
  let panel = page.locator(".menu");
  for (const [i, step] of steps.entries()) {
    const entry = panel.locator(`:scope > .entry[data-text="${step}"]`);
    if (i < steps.length - 1 || typed !== undefined) {
      // An entry that leads to a submenu: go onto it, and the submenu opens beside it.
      await entry.hover();
      panel = entry.locator(":scope > .menu-panel");
      await expect(panel).toBeVisible();
    } else await entry.click();
  }
  if (typed !== undefined) {
    await panel.locator("input").fill(typed);
    await panel.locator("input").press("Enter");
  }
  await expect(page.locator(".menu")).toHaveCount(0);
}

/** Opens the root directory from the Files icon's menu. */
async function openRoot(page: Page) {
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click({ button: "right" });
  await page.locator('.menu .entry[data-text="Open root"]').click();
}

const box = (page: Page) => page.locator('.window[data-kind="box"]');

test("the Filer shows directories as windows of icons, opened by double-click", async ({ page }) => {
  await boot(page);
  const files = page.locator('#iconbar .icon[data-icon-name="Files"]');
  // A click opens the home directory, which starts empty; the icon's menu can open the root.
  await files.click();
  await expect(viewer(page, "/home")).toHaveCount(1);
  await expect(viewer(page, "/home").locator(".item")).toHaveCount(0);
  await openRoot(page);
  const root = viewer(page, "/");
  await expect(root.locator(".window-text")).toHaveText("apps\nbin\ndev\netc\nhome\nhost\nlib\nproc\nrun\nsys\ntmp\nusr\nvar");
  await expect(item(root, "etc")).toHaveAttribute("data-sprite", "directory");
  await item(root, "etc").dblclick();
  const etc = viewer(page, "/etc");
  await expect(item(etc, "motd")).toBeVisible();
  await expect(item(etc, "motd")).toHaveAttribute("data-sprite", "file_txt");
  // Filer windows move and close like any other.
  await etc.locator(".close").click();
  await expect(viewer(page, "/etc")).toHaveCount(0);
  // The menu button on the close icon closes the viewer and opens its parent, as on RISC OS; at the root it just closes.
  await item(root, "etc").dblclick();
  await viewer(page, "/etc").locator(".close").click({ button: "right" });
  await expect(viewer(page, "/etc")).toHaveCount(0);
  await expect(viewer(page, "/")).toHaveCount(2);
  await viewer(page, "/").first().locator(".close").click({ button: "right" });
  await expect(viewer(page, "/")).toHaveCount(1);
});

test("dragging a file to another directory's window copies it; the menu deletes and makes directories", async ({ page }) => {
  await boot(page);
  const files = page.locator('#iconbar .icon[data-icon-name="Files"]');
  await files.click();
  const home = viewer(page, "/home");
  await expect(home).toHaveCount(1);
  // Move the home viewer out of the way, then open /etc.
  const title = (await home.locator(".titlebar .title").boundingBox())!;
  await page.mouse.move(title.x + 40, title.y + 10);
  await page.mouse.down();
  await page.mouse.move(title.x + 560, title.y + 250, { steps: 4 });
  await page.mouse.up();
  await openRoot(page);
  await item(viewer(page, "/"), "etc").dblclick();
  const etc = viewer(page, "/etc");
  await expect(item(etc, "motd")).toBeVisible();

  // Drag motd from /etc and drop it in /home. (/etc holds more than its window shows: scroll motd into sight first.)
  await item(etc, "motd").scrollIntoViewIfNeeded();
  const from = (await item(etc, "motd").boundingBox())!;
  const to = (await home.locator(".content").boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 20, from.y + 40, { steps: 3 });
  await expect(page.locator(".item.dragging")).toHaveCount(1);
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator(".item.dragging")).toHaveCount(0);
  await expect(item(home, "motd")).toBeVisible();
  await expect(item(etc, "motd")).toBeVisible();

  // The copy is a real file: a shell sees it.
  const term = await openTerminal(page);
  expect(await sh(page, term, "cat motd | sum; cat /etc/motd | sum; ls")).toMatch(/^(\d+ +\d+)\n\1\nmotd\n$/);
  // A file made in the shell shows after Refresh; the menu deletes and makes directories.
  expect(await sh(page, term, "echo hi > made.txt")).toBe("");
  await term.locator(".close").click();
  await menu(page, home.locator(".content"), "Refresh");
  await expect(home.locator(".window-text")).toHaveText("made.txt\nmotd");
  await menu(page, item(home, "motd"), ["File 'motd'", "Delete"]);
  await expect(home.locator(".window-text")).toHaveText("made.txt");
  // A new directory is named in a box; so is a rename.
  // A new directory is named in the menu; so is a rename.
  await menu(page, home.locator(".content"), "New directory", "Work");
  await expect(home.locator(".window-text")).toHaveText("Work\nmade.txt");
  await menu(page, item(home, "made.txt"), ["File 'made.txt'", "Rename"], "kept.txt");
  await expect(home.locator(".window-text")).toHaveText("Work\nkept.txt");
  await item(home, "Work").dblclick();
  await expect(viewer(page, "/home/Work")).toHaveCount(1);
  await viewer(page, "/home/Work").locator(".close").click();
  // The image is read-only, and the Filer says so in a box rather than failing silently.
  await menu(page, etc.locator(".content"), "New directory", "Directory");
  await expect(box(page).locator("p")).toHaveText("Could not make 'Directory': the filing system is read-only.");
  await box(page).locator("button", { hasText: "OK" }).click();
  await expect(box(page)).toHaveCount(0);
});

// ADR 0139: the system's file chooser is the Filer's window, carrying the system's mark and naming the program that
// asks; the program hears only what the user opened there.
test("a program asks for a file: the system's chooser names it and gives it what is opened, by double-click or a typed path; Escape cancels", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  const term = await openTerminal(page);
  await sh(page, term, "mkdir -p /home/Docs && echo one > /home/Docs/a.txt && echo two > /home/Docs/b.md && echo three > /home/c.txt && echo four > /home/Docs/x.bin");
  const chooser = page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: /^choosetest asks for a file$/ }) });
  const ask = async (args: string) => {
    await term.locator(".title").click();
    await page.keyboard.insertText(`/bin/posix/choosetest ${args}`);
    await page.keyboard.press("Enter");
    await expect(chooser).toBeVisible({ timeout: 30_000 });
  };
  await ask("txt");
  await expect(chooser.locator("ossys-owner").first()).toHaveAttribute("aria-label", /^Window of OSSys/);
  // At home: directories, and only the files of the types asked for.
  await expect(item(chooser, "c.txt")).toBeVisible();
  await item(chooser, "Docs").dblclick();
  await expect(item(chooser, "a.txt")).toBeVisible();
  await expect(item(chooser, "b.md")).toHaveCount(0);
  await item(chooser, "a.txt").dblclick();
  await expect(chooser).toHaveCount(0);
  await expect(textOf(term)).toContainText("chosen 1 /home/Docs/a.txt", { timeout: 20_000 });
  // A path typed in its field (relative to the directory shown), and Return.
  await ask("- /home");
  const field = chooser.locator('.toolbar input[data-name="path"]');
  await expect(field).toHaveValue("/home");
  await field.fill("Docs/b.md");
  await field.press("Enter");
  await expect(chooser).toHaveCount(0);
  await expect(textOf(term)).toContainText("chosen 1 /home/Docs/b.md", { timeout: 20_000 });
  // Escape cancels: the program hears nothing was chosen.
  await ask("txt");
  await page.keyboard.press("Escape");
  await expect(chooser).toHaveCount(0);
  await expect(textOf(term)).toContainText("chosen 0", { timeout: 20_000 });
  // The keyboard is the program's window's again.
  await expect(term).toHaveClass(/\bfocused\b/);
  // Saving (ask-file, ADR 0164): a name, a new directory, a type, the program's questions and buttons, and a question before replacing.
  const saver = page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: /^choosetest asks where to save a file$/ }) });
  const askSave = async () => {
    await term.locator(".title").click();
    await page.keyboard.insertText("/bin/posix/choosetest save /home/Docs new.txt");
    await page.keyboard.press("Enter");
    await expect(saver).toBeVisible({ timeout: 30_000 });
  };
  await askSave();
  const name = saver.locator('.toolbar input[data-name="name"]');
  await expect(name).toHaveValue("new.txt");
  await expect(name).toBeFocused();
  await expect(item(saver, "x.bin")).toBeVisible();
  await pickFrom(saver.locator('.toolbar select[data-name="types"]'), "Notes");
  await expect(item(saver, "x.bin")).toHaveCount(0);
  await saver.locator(".toolbar label", { hasText: "Backup" }).locator("input").check();
  await pickFrom(saver.locator('.toolbar select[data-name="q1"]'), "Latin-1");
  await item(saver, "a.txt").click();
  await expect(name).toHaveValue("a.txt");
  await saver.locator(".toolbar button", { hasText: /^Save$/ }).click();
  await expect(box(page).locator("p")).toHaveText("'a.txt' already exists in /home/Docs. Replace it?");
  await box(page).locator("button", { hasText: "Cancel" }).click();
  await saver.locator(".toolbar button", { hasText: "New directory..." }).click();
  await box(page).locator("input").fill("Kept");
  await box(page).locator("button", { hasText: "Create" }).click();
  await expect(saver.locator('.toolbar input[data-name="path"]')).toHaveValue("/home/Docs/Kept");
  await saver.locator(".toolbar button", { hasText: "Save a copy" }).click();
  await expect(saver).toHaveCount(0);
  await expect(textOf(term)).toContainText("chosen 1 /home/Docs/Kept/a.txt", { timeout: 20_000 });
  await expect(textOf(term)).toContainText("button 1 filter 1 values on,Latin-1");
  await expect(textOf(term)).toContainText("written");
});

test("the chooser shows the picture selected, small, under the items; nothing for another file or a damaged picture", async ({ page }) => {
  await boot(page);
  const term = await openTerminal(page);
  // (A 2 by 2 PNG, all red, and one cut short.)
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==";
  await sh(page, term, `mkdir -p /home/Pics && cd /home/Pics && echo ${png} | base64 -d > a.png && cp a.png b.png && head -c 40 a.png > bad.png && echo no > c.txt && cd`);
  await page.keyboard.insertText("/bin/posix/choosetest - /home/Pics");
  await page.keyboard.press("Enter");
  const chooser = page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: /^choosetest asks for a file$/ }) });
  await expect(item(chooser, "a.png")).toBeVisible({ timeout: 30_000 });
  const preview = chooser.locator(".toolbar > img.sprite"), field = chooser.locator('.toolbar input[data-name="path"]');
  await field.fill("/hom");
  await item(chooser, "a.png").click();
  await expect(preview).toHaveAttribute("alt", "Preview of a.png");
  await expect(preview).toHaveAttribute("data-sprite-name", /^file_png__/);
  // What had been typed is still there; the picture is under the items and above the status line.
  await expect(field).toHaveValue("/hom");
  const [picture, items, line] = await Promise.all([preview, chooser.locator(".content"), chooser.locator(".status")].map(async (l) => (await l.boundingBox())!));
  expect(picture!.y).toBeGreaterThanOrEqual(items!.y + items!.height);
  expect(picture!.y + picture!.height).toBeLessThanOrEqual(line!.y);
  await item(chooser, "b.png").click();
  await expect(preview).toHaveAttribute("alt", "Preview of b.png");
  for (const other of ["bad.png", "a.png", "c.txt"]) {
    await item(chooser, other).click();
    await expect(preview).toHaveCount(other === "a.png" ? 1 : 0);
  }
  await item(chooser, "a.png").dblclick();
  await expect(chooser).toHaveCount(0);
  await expect(textOf(term)).toContainText("chosen 1 /home/Pics/a.png", { timeout: 20_000 });
});

// ---- Apps, !Edit and saving by dragging ---------------------------------------------

const editor = (page: Page) => page.locator('.window[data-kind="text"]');

/** Drags a window by its title bar. */
async function moveBy(page: Page, win: Locator, dx: number, dy: number) {
  const title = (await win.locator(".titlebar .title").boundingBox())!;
  await page.mouse.move(title.x + 30, title.y + 10);
  await page.mouse.down();
  await page.mouse.move(title.x + 30 + dx, title.y + 10 + dy, { steps: 4 });
  await page.mouse.up();
}

test("Apps opens the read-only /apps; !Edit runs once, sits on the icon bar, and asks before losing work", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  // What is always there is on the left of the icon bar; running tasks go on the right, before OSSys.
  await expect(page.locator("#iconbar-left .icon span")).toHaveText(["Files", "Apps", "Terminal"]);
  await expect(page.locator("#iconbar-right .icon")).toHaveCount(0);
  await expect(page.locator("#iconbar-system .icon span")).toHaveText(["OSSys"]);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  const apps = viewer(page, "/apps");
  await expect(item(apps, "!Edit")).toHaveAttribute("data-sprite", "!edit");
  // (Apps clicked as the desktop shows, before the Filer is up: only what was asked for opens.)
  await expect(page.locator('.window[data-kind="icons"]')).toHaveCount(1);
  await item(apps, "!Edit").dblclick();
  await expect(editor(page).locator(".title")).toHaveText("Untitled", { timeout: 60_000 });
  const icon = page.locator('#iconbar-right .icon[data-icon-name="Edit"]');
  await expect(icon).toBeVisible();
  // An unchanged document just closes; Edit stays on the icon bar, and a click on it starts another.
  await editor(page).locator(".close").click();
  await expect(editor(page)).toHaveCount(0);
  await icon.click();
  await expect(editor(page).locator(".title")).toHaveText("Untitled");
  // A changed one asks first.
  await editor(page).locator("textarea").fill("some words");
  await expect(editor(page).locator(".title")).toHaveText("* Untitled");
  await editor(page).locator(".close").click();
  await expect(box(page).locator("p")).toHaveText("'Untitled.txt' has changes that are not saved.");
  await box(page).locator("button", { hasText: "Cancel" }).click();
  await expect(editor(page)).toHaveCount(1);
  // A new document is saved as text unless told otherwise.
  await editor(page).locator("textarea").click({ button: "right" });
  await page.locator('.menu .entry[data-text="Save as"]').hover();
  await expect(page.locator(".menu-save:visible input")).toHaveValue("Untitled.txt");
  await page.keyboard.press("Escape");
  await expect(page.locator(".menu")).toHaveCount(0);
  await editor(page).locator(".close").click();
  await box(page).locator("button", { hasText: "Discard" }).click();
  await expect(editor(page)).toHaveCount(0);
  // With Shift, an application opens as a directory, and a file opens in the Edit already running.
  await item(apps, "!Edit").dblclick({ modifiers: ["Shift"] });
  const inside = viewer(page, "/apps/!Edit");
  await expect(inside.locator(".window-text")).toHaveText("!Boot\n!Run\n!RunImage\nRes");
  // (Shift opens a file as text: a plain double-click on !Boot would act on it.)
  await item(inside, "!Boot").dblclick({ modifiers: ["Shift"] });
  await expect(editor(page).locator(".title")).toHaveText("/apps/!Edit/!Boot");
  await expect(editor(page).locator("textarea")).toHaveValue(/^#!\/bin\/sh\n# !Boot for Edit/);
  await expect(page.locator("#iconbar-right .icon span")).toHaveText(["Edit"]);
  // Quit, from the icon's menu, takes Edit and its windows away.
  await icon.click({ button: "right" });
  await page.locator('.menu .entry[data-text="Quit"]').click();
  await expect(editor(page)).toHaveCount(0);
  await expect(icon).toHaveCount(0);
  // The apps directory cannot be changed.
  await inside.locator(".close").click();
  await menu(page, apps.locator(".content"), "New directory", "Directory");
  await expect(box(page).locator("p")).toHaveText("Could not make 'Directory': the filing system is read-only.");
});

test("a double-click on a Python program runs it; a console appears only if it prints", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  expect(await sh(page, term, "echo 'print(6 * 7)' > loud.py; echo 'open(\"made-by-quiet\", \"w\").close()' > quiet.py")).toBe("");
  await term.locator(".close").click();
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  const consoles = page.locator('.window[data-kind="terminal"]');
  // A program that prints nothing runs without a window.
  await item(home, "quiet.py").dblclick();
  await expect(async () => {
    await menu(page, home.locator(".content"), "Refresh");
    await expect(item(home, "made-by-quiet")).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 60_000 });
  await expect(consoles).toHaveCount(0);
  // One that prints gets a console, which stays when it has finished so the output can be read.
  await item(home, "loud.py").dblclick();
  const con = consoles.filter({ has: page.locator(".title", { hasText: "loud.py (finished)" }) });
  await expect(con).toBeVisible({ timeout: 60_000 });
  await expect(con.locator(".window-text")).toHaveText("42");
  await con.locator(".close").click();
  await expect(consoles).toHaveCount(0);
  // A JavaScript program is run by node the same way (in the sandbox).
  expect(await sh(page, await openTerminal(page), "echo 'console.log(6 * 7)' > loud.js")).toBe("");
  await page.locator('.window[data-kind="terminal"] .close').click();
  await item(home, "loud.js").dblclick();
  const jsCon = consoles.filter({ has: page.locator(".title", { hasText: "loud.js (finished)" }) });
  await expect(jsCon).toBeVisible({ timeout: 60_000 });
  await expect(jsCon.locator(".window-text")).toHaveText("42");
  await jsCon.locator(".close").click();
  // One slow to show its window has the busy dots under the pointer meanwhile (after a quarter of a second), until its window opens.
  expect(await sh(page, await openTerminal(page), "printf 'import time, ossys.wimp as w\\ntime.sleep(3)\\nwin = w.create_text(\"Slow\")\\ntime.sleep(60)\\n' > slow.py")).toBe("");
  await page.locator('.window[data-kind="terminal"] .close').click();
  const busy = page.locator("#busy");
  await item(home, "slow.py").dblclick();
  await expect(busy).toBeVisible({ timeout: 2500 });
  await expect(page.locator('.window[data-kind="text"]').filter({ has: page.locator(".title", { hasText: /^Slow$/ }) })).toBeVisible({ timeout: 60_000 });
  await expect(busy).toBeHidden();
  // They follow the pointer, also when it moved before they showed; a click while they show ends them.
  await item(home, "slow.py").dblclick();
  await page.mouse.move(700, 300);
  await expect(busy).toBeVisible({ timeout: 2500 });
  const under = async () => { const b = (await busy.boundingBox())!; return [Math.round(b.x), Math.round(b.y)]; };
  expect(await under()).toEqual([702, 322]);
  await page.mouse.move(760, 340);
  expect(await under()).toEqual([762, 362]);
  await page.mouse.click(760, 340);
  await expect(busy).toBeHidden({ timeout: 1000 });
});

test("the busy dots end when an X program's window appears, the X server having been running before it started", async ({ page }) => {
  test.setTimeout(300_000);
  await boot(page);
  const term = await openTerminal(page);
  // (An application of the test's own whose !Run starts xterm, an X program of the base's, as the Filer starts any.)
  await sh(page, term, "mkdir -p '/tmp/x/!XTerm' && printf '#!/bin/sh\\nexec xterm\\n' > '/tmp/x/!XTerm/!Run' && chmod +x '/tmp/x/!XTerm/!Run'");
  // (An X client started from the Terminal starts the X service; out of the way of the viewers.)
  await sh(page, term, "xclock -geometry +900+450 &");
  await expect(canvasOf(page, /^xclock$/)).toBeVisible({ timeout: 60_000 });
  // (The X client's window took the keyboard: the Terminal is given it back.)
  await term.locator(".title").click();
  await sh(page, term, "filer open /tmp/x");
  await item(viewer(page, "/tmp/x"), "!XTerm").dblclick();
  const busy = page.locator("#busy");
  await expect(canvasOf(page, /^xterm$/)).toBeVisible({ timeout: 180_000 });
  // (On a fast machine the window is there before the dots are due, and they never show: what is checked is that
  // none are showing a second after it, which a start still awaited would be, for its 30 seconds.)
  await page.waitForTimeout(1000);
  await expect(busy).toBeHidden({ timeout: 1 });
});

test("open a .py file from the Filer in !Edit, save it by dragging, run it from Terminal", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  expect(await sh(page, term, "echo 'print(6 * 7)' > hello.py")).toBe("");
  // Open the Filer on home and double-click the file: it opens in !Edit.
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  await expect(item(home, "hello.py")).toHaveAttribute("data-sprite", "file_py");
  // (A plain double-click would run it; Shift opens it as text.)
  await item(home, "hello.py").dblclick({ modifiers: ["Shift"] });
  const edit = editor(page);
  await expect(edit.locator(".title")).toHaveText("/home/hello.py", { timeout: 60_000 });
  await expect(edit.locator("textarea")).toHaveValue("print(6 * 7)\n");
  await moveBy(page, edit, 480, 200);

  // Change it: the title shows it is modified.
  await edit.locator("textarea").fill('print("edited in Edit")\n');
  await expect(edit.locator(".title")).toHaveText("* /home/hello.py");
  // Save as: a save box, whose icon is dragged to the directory window.
  await edit.locator("textarea").click({ button: "right" });
  await page.locator('.menu .entry[data-text="Save as"]').hover();
  const box = page.locator('.window[data-kind="save"], .menu-save:visible');
  // The box shows where the file lives; OK would save it back there.
  await expect(box.locator("input")).toHaveValue("/home/hello.py");
  await box.locator("input").fill("saved.py");
  const from = (await box.locator(".item").boundingBox())!;
  const to = (await home.locator(".content").boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 20, from.y + from.height / 2 + 20, { steps: 3 });
  await page.mouse.move(to.x + to.width - 30, to.y + to.height - 30, { steps: 5 });
  await page.mouse.up();
  // The box goes, the editor is now on the new file, and the Filer shows it.
  await expect(box).toHaveCount(0);
  await expect(edit.locator(".title")).toHaveText("/home/saved.py");
  await expect(item(home, "saved.py")).toBeVisible();

  // Save again: Save writes back to the same file, with no box.
  await edit.locator("textarea").fill('print("saved twice")\n');
  await expect(edit.locator(".title")).toHaveText("* /home/saved.py");
  await edit.locator("textarea").click({ button: "right" });
  await page.locator('.menu .entry[data-text="Save"]').click();
  await expect(edit.locator(".title")).toHaveText("/home/saved.py");
  // Misc leads to Info about the file.
  await edit.locator("textarea").click({ button: "right" });
  await page.locator('.menu > .entry[data-text="Misc"]').hover();
  await page.locator('.menu .entry[data-text="Info"]').hover();
  await expect(page.locator(".menu-info p")).toHaveText(["About this file", "Modified: NO", "Type: Text", "Name: /home/saved.py", "Size: 21 bytes", /^Date: \d\d:\d\d:\d\d /]);
  await edit.locator(".titlebar .title").click();
  // Ctrl-S saves at once, with no box, and what was just typed is in the file.
  await edit.locator("textarea").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("# typed last");
  await page.keyboard.press("Control+s");
  await expect(edit.locator(".title")).toHaveText("/home/saved.py");
  await expect(page.locator('.window[data-kind="save"], .menu-save:visible')).toHaveCount(0);

  // Run both from the Terminal: the original is untouched, the saved one is the edited text.
  await term.locator(".titlebar .title").click({ position: { x: 20, y: 10 } });
  await expect(term).toHaveClass(/focused/);
  expect(await sh(page, term, "python hello.py; python saved.py")).toBe("42\nsaved twice\n");
  expect(await sh(page, term, "grep -c typed saved.py")).toBe("1\n");
  // edit is also a command: the file goes to the Edit that is already running.
  expect(await sh(page, term, "edit hello.py")).toBe("");
  // In a task list Edit is Edit, not the Python that runs it. (The new document took the keyboard.)
  await term.locator(".titlebar .title").click({ position: { x: 20, y: 10 } });
  await expect(term).toHaveClass(/focused/);
  // So is the application's own !Run typed as a path: whoever runs it gives it APP.
  expect(await sh(page, term, "/apps/!Edit/!Run /etc/hostname")).toBe("");
  await expect(editor(page).filter({ has: page.locator(".title", { hasText: "/etc/hostname" }) })).toHaveCount(1);
  await term.locator(".titlebar .title").click({ position: { x: 20, y: 10 } });
  await expect(term).toHaveClass(/focused/);
  expect(await sh(page, term, "ps -e | grep -c ' Edit$'; ps -e | grep -c ' python$'")).toBe("1\n0\n");
  await expect(editor(page)).toHaveCount(3);
  await expect(page.locator('#iconbar-right .icon[data-icon-name="Edit"]')).toHaveCount(1);
});

// ---- The task manager -----------------------------------------------------------------------------

const taskList = (page: Page) => page.locator('.window[data-kind="table"]');
const taskRow = (page: Page, label: RegExp) => taskList(page).locator(".row").filter({ has: page.locator("span:first-child", { hasText: label }) });

test("the OSSys icon opens the task list: tasks with their memory, modules and system memory; a task can be killed", async ({ page }) => {
  await boot(page);
  const term = await openTerminal(page);
  expect(await sh(page, term, "head -c 300000 /dev/zero > big")).toBe("");
  await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click();
  const list = taskList(page);
  await expect(list.locator(".title")).toHaveText("Tasks");
  await moveBy(page, list, 660, 40);
  await expect(list.locator(".row.heading span:first-child")).toHaveText(["Application tasks", "Services", "Module tasks", "System memory allocation", "Processor"]);
  await expect(taskRow(page, /^Total$/).locator(".value")).toHaveText(/^\d+K|\d+\.\dM$/);
  // The shell is a task, with its memory and a bar; the home directory's file shows in ramfs.
  await expect(taskRow(page, /^bash$/).locator(".value")).toHaveText(/^\d+K|\d+\.\dM$/);
  await expect(taskRow(page, /^bash$/).locator(".bar i")).toHaveCount(1);
  await expect(taskRow(page, /^ramfs \(MemFS\)$/).locator(".value")).toHaveText(/^(29[3-9]|[3-9]\d\d)K$/);
  await expect(taskRow(page, /^Filer$/)).toHaveCount(1);
  // The list keeps itself up to date: a new program appears in it.
  await term.locator(".titlebar .title").click({ position: { x: 20, y: 10 } });
  await page.keyboard.type("sleep 1000");
  await page.keyboard.press("Enter");
  await expect(taskRow(page, /^sleep$/)).toHaveCount(1);
  // Kill, from the menu on a task's row.
  await taskRow(page, /^sleep$/).click({ button: "right" });
  await page.locator(`.menu > .entry[data-text="Task 'sleep'"]`).hover();
  await page.locator('.menu .entry[data-text="Kill"]').click();
  await expect(taskRow(page, /^sleep$/)).toHaveCount(0);
  await expect(textOf(term)).toHaveText(/Killed\s*\n[^\n]*\$ $/);
  await taskRow(page, /^bash$/).click({ button: "right" });
  await page.locator(`.menu > .entry[data-text="Task 'bash'"]`).hover();
  await page.locator('.menu .entry[data-text="Kill"]').click();
  await expect(windows(page)).toHaveCount(1);
  // What is left is the Filer, the task manager itself and the Terminal, all programs; none is a module.
  await expect.poll(async () => {
    const all = await taskList(page).locator(".row span:first-child").allTextContents();
    return all.slice(1, all.indexOf("Services")).sort();
  }).toEqual(["Filer", "Tasks", "Terminal"]);
  const labels = await taskList(page).locator(".row span:first-child").allTextContents();
  expect(labels.slice(labels.indexOf("Module tasks"))).not.toContain("Tasks");
  expect(labels.slice(labels.indexOf("Module tasks"))).not.toContain("Filer");
});

test("the task manager is a program started by its icon: not running until used, and back on the icon after it ends", async ({ page }) => {
  test.setTimeout(90_000);
  await boot(page);
  const term = await openTerminal(page);
  // At boot there is the icon and no program behind it.
  expect(await sh(page, term, "ps -A | grep -c ' Tasks'")).toBe("0\n");
  await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click();
  await expect(taskRow(page, /^Tasks$/)).toHaveCount(1);
  // Every service is listed with its state, one never started too (Fetch waits for its first use).
  await expect(taskRow(page, /^Fetch \(declared\)$/)).toHaveCount(1);
  // A module's Details: an interface it exports described in a window; RMKill leaves it listed, struck through; RMReinit brings it back.
  const sync = taskRow(page, /^Sync$/);
  await sync.click({ button: "right" });
  await page.locator('.menu > .entry[data-text="Details"]').hover();
  await page.locator('.menu .entry[data-text="Interfaces"]').hover();
  await page.locator('.menu .entry[data-text="ossys:sync/semaphores@0.8.0"]').click();
  const details = page.locator('.window[data-kind="document"]');
  await expect(details.frameLocator("iframe.reader").locator("pre")).toContainText("Methods:");
  await details.locator(".titlebar .close").click();
  await sync.click({ button: "right" });
  await page.locator('.menu > .entry[data-text="Details"]').hover();
  await page.locator('.menu .entry[data-text="RMKill"]').click();
  // It asks first; Cancel leaves the module alone.
  await expect(box(page).locator("p")).toHaveText(/^Are you sure you want to kill the module Sync\?/);
  await box(page).locator("button", { hasText: "Cancel" }).click();
  await expect(sync).not.toHaveClass(/struck/);
  await sync.click({ button: "right" });
  await page.locator('.menu > .entry[data-text="Details"]').hover();
  await page.locator('.menu .entry[data-text="RMKill"]').click();
  await box(page).locator("button", { hasText: "Kill" }).click();
  await expect(sync).toHaveClass(/struck/);
  await sync.click({ button: "right" });
  await page.locator('.menu > .entry[data-text="Details"]').hover();
  await page.locator('.menu .entry[data-text="RMReinit"]').click();
  await expect(sync).not.toHaveClass(/struck/);
  // Killed from its own list: the list goes, the icon stays, and the shutdown key starts it again.
  await taskRow(page, /^Tasks$/).click({ button: "right" });
  await page.locator(`.menu > .entry[data-text="Task 'Tasks'"]`).hover();
  await page.locator('.menu .entry[data-text="Kill"]').click();
  await expect(taskList(page)).toHaveCount(0);
  await expect(page.locator('#iconbar .icon[data-icon-name="OSSys"]')).toBeVisible();
  await page.keyboard.press("Shift+Control+F12");
  await expect(box(page).locator("p")).toHaveText("Are you sure you want to shut OSSys down?", { timeout: 20_000 });
  await box(page).locator("button", { hasText: "Cancel" }).click();
  await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click();
  await expect(taskRow(page, /^Tasks$/)).toHaveCount(1);
});

test("ps lists every task, and kill ends one by its pid", async ({ page }) => {
  test.setTimeout(90_000);
  await boot(page);
  const first = await openTerminal(page);
  await page.keyboard.type("sleep 1000");
  await page.keyboard.press("Enter");
  const second = await openTerminal(page);
  // (Not ending in "$$": the command as echoed would pass for the prompt coming back.)
  const out = await sh(page, second, "ps -A; tty; ps -o tty= -p $$; true");
  expect(out).toMatch(/^ +PID TTY +TIME CMD\n/);
  // Both shells, the other terminal's sleep, and ps itself.
  expect(out.match(/ bash\n/g)).toHaveLength(2);
  expect(out).toMatch(/ ps\n/);
  // Each Terminal window is a terminal of its own, /dev/ttyN, and ps names a process's by it.
  const [, tty, shown] = /\n\/dev\/(tty\d+)\n(\S+)\n$/.exec(out) ?? [];
  expect(shown).toBe(tty);
  expect(out).toMatch(new RegExp(`^ *\\d+ (?!${tty} )tty\\d+ +[\\d:]+ sleep$`, "m"));
  const pid = /^ *(\d+) .* sleep$/m.exec(out)?.[1];
  expect(pid).toBeDefined();
  expect(await sh(page, second, `kill ${pid}; sleep 0.5; ps -e | grep -c sleep`)).toBe("0\n");
  await expect(textOf(first)).toHaveText(/Terminated\s*\n[^\n]*\$ $/);
});

test("the OSSys menu: Info shows the version, Shutdown stops everything, Restart (asked first) starts afresh", async ({ page }) => {
  await boot(page);
  await openTerminal(page);
  const ossys = page.locator('#iconbar .icon[data-icon-name="OSSys"]');
  await ossys.click({ button: "right" });
  await expect(page.locator(".menu .entry")).toHaveText([/^Info/, /^System info/, "What's new...", "Check for updates", "Show log", /^New task/, "SupervisorF12", "Configure...", "Welcome...", "Notifications...", "Restart", "Suspend...", "Shutdown^⇑F12"]);
  // Info leads to a box, shown while the pointer is on it.
  await expect(page.locator('.menu .entry[data-text="Info"] .menu-info')).toBeHidden();
  await page.locator('.menu .entry[data-text="Info"]').hover();
  await expect(page.locator('.menu .entry[data-text="Info"] .menu-info')).toBeVisible();
  await expect(page.locator('.menu .entry[data-text="Info"] .menu-info p')).toHaveText(["About this program", "Name: OSSys", "Purpose: A lightweight operating system in the browser", "Licence: BSD-3-Clause", "Others' notices: /THIRD-PARTY-NOTICES.txt (the page), /usr/share/doc/LICENCES (programs)", /^Version: [0-9.]+(_\d+)?$/]);
  // Sessions are kept in /home: with /home in memory only, Suspend... says so instead of asking for a name.
  await page.locator('.menu .entry[data-text="Suspend..."]').click();
  await expect(box(page)).toContainText("while /home is in memory only");
  await box(page).locator("button", { hasText: "OK" }).click();
  await ossys.click({ button: "right" });
  await page.locator('.menu .entry[data-text="Shutdown"]').click();
  await box(page).locator("button", { hasText: "Shutdown" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-boot", "off");
  await expect(page.locator("#status")).toHaveText("OSSys has shut down.");
  await expect(page.locator("#desktop")).toBeHidden();
  // Restart, from the shut-down screen, boots again; so does Restart on the menu.
  await page.locator("#off").click();
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(windows(page)).toHaveCount(0);
  await openTerminal(page);
  await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
  await page.locator('.menu .entry[data-text="Restart"]').click();
  // (It asks first.)
  await box(page).locator("button", { hasText: "Restart" }).click();
  await expect(windows(page)).toHaveCount(0, { timeout: 20_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
});

// The Welcome window: the Filer starts !Welcome once, at a browser's first start (this test's browser is a new one: the
// others are told they have seen it, playwright.config.ts); never again unasked; Welcome... on the OSSys menu brings it.
test.describe("the Welcome window", () => {
  test.use({ storageState: { cookies: [], origins: [] } });
  test("shows once at the first start, not after a reload, and again from the OSSys menu", async ({ page }) => {
    test.setTimeout(120_000);
    const welcome = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "Welcome to OSSys" }) });
    await boot(page);
    await expect(welcome).toBeVisible({ timeout: 30_000 });
    await expect(welcome).toContainText("the menu button");
    await expect(welcome.locator("button[data-name]")).toHaveText(["Storage...", "OK"]);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("ossys-options") ?? "")).toContain('["welcome.seen","on"]');
    await welcome.locator('button[data-name="ok"]').click();
    await expect(welcome).toHaveCount(0);
    await page.reload();
    await boot(page);
    // (Once the Filer's set-up is done, which is when it would start it: its viewer is up.)
    await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
    await expect(page.locator('.window[data-kind="icons"][data-help="/apps"]')).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(2000);
    await expect(welcome).toHaveCount(0);
    await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
    await page.locator('.menu .entry[data-text="Welcome..."]').click();
    await expect(welcome).toBeVisible({ timeout: 30_000 });
  });

  // (A browser an OSSys before 1.4 left has no note of whose it was: the first account signed in must not inherit it.)
  test("what a browser kept with no note of whose it was is forgotten when an account signs in, and the note written", async ({ page }) => {
    await page.addInitScript(() => { if (!sessionStorage.getItem("set")) { localStorage.setItem("ossys-test-left", "1"); sessionStorage.setItem("set", "1"); } });
    await boot(page);
    expect(await page.evaluate(() => [localStorage.getItem("ossys-test-left"), localStorage.getItem("ossys-account")])).toEqual([null, "user:1000"]);
  });
});

test("notify-send puts up a box in the corner, as text, that leaves the keyboard where it was and goes by itself", async ({ page }) => {
  await boot(page);
  const term = await openTerminal(page);
  const notice = page.locator("#notices .notice");
  expect(await sh(page, term, "/bin/notify-send -t 1500 'Build <b>done</b>' 'All 3 passed' && echo ok")).toBe("ok\n");
  await expect(notice).toHaveCount(1);
  await expect(notice.locator("b")).toHaveText("Build <b>done</b>");
  await expect(notice.locator("p")).toHaveText("All 3 passed");
  // (Not marked as the system's, though notify-send is the image's: anyone may run it to say anything, and the mark is only
  // for a program the kernel found running under a grant, ADR 0115.)
  await expect(notice.locator("small")).toHaveText("notify-send");
  await expect(notice).not.toHaveClass(/system/);
  await page.evaluate(() => { (document.activeElement as HTMLElement).dataset.had = "keys"; });
  await notice.click();
  await expect(notice).toHaveCount(0);
  expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.had)).toBe("keys");
  expect(await sh(page, term, "notify-send -u low again; notify-send -u wrong x; echo $?")).toBe("notify-send: unknown urgency 'wrong' (low, normal or critical)\n2\n");
  await expect(notice).toHaveText(/again/);
  // (Found by PATH, its place is not known: named, not marked.)
  await expect(notice.locator("small")).toHaveText("notify-send");
  await expect(notice).not.toHaveClass(/system/);
  await expect(notice).toHaveCount(0, { timeout: 10_000 });
  // Both are in the session's list, newest first, from the OSSys menu.
  await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
  await page.locator('.menu .entry[data-text="Notifications..."]').click();
  await expect(page.locator("#notice-history .notice-row b")).toHaveText(["again", "Build <b>done</b>"]);
  await page.keyboard.press("Escape");
  await term.locator(".titlebar .title").click();
  // A program elsewhere that names itself after a system task is shown by that name, unmarked.
  expect(await sh(page, term, "mkdir -p '/tmp/!Storage' && cp /bin/notify-send '/tmp/!Storage/!Run' && '/tmp/!Storage/!Run' -t 1500 'Dropbox expired' && echo ok")).toBe("ok\n");
  await expect(notice.locator("small")).toHaveText("Storage");
  await expect(notice).not.toHaveClass(/system/);
  await expect(notice).toHaveCount(0, { timeout: 10_000 });
  // While the tab is hidden, the browser's notifications (allowed): one sender's tagged alike, and at most three a minute.
  await sh(page, term, `python -c "from ossys import wimp; wimp.set_option('desktop.notifications', 'on')"`);
  await page.evaluate(() => {
    const made: string[] = [];
    (window as unknown as { made: string[] }).made = made;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    (window as unknown as { Notification: unknown }).Notification = class { static permission = "granted"; onclick = null; constructor(_: string, o: { tag?: string }) { made.push(o.tag ?? ""); } close() {} };
  });
  expect(await sh(page, term, "for i in 1 2 3 4 5 6 7 8; do notify-send loop$i; done; echo ok")).toBe("ok\n");
  await expect.poll(() => page.evaluate(() => (window as unknown as { made: string[] }).made.length)).toBe(3);
  await page.waitForTimeout(500);
  const tags = await page.evaluate(() => (window as unknown as { made: string[] }).made);
  expect(tags).toHaveLength(3);
  expect(new Set(tags).size).toBe(1);
});

// Suspended sessions are kept in /home/!Boot/snapshots, so /home here is a stand-in for Dropbox served
// by the test (as storage.spec.ts's tests have it), which outlives a reload.
// A Terminal window's shell, and a script running in it waiting on `read`, are frozen and carry on exactly,
// as Edit does, with its unsaved text in two windows, and WinEd, a Python application, with its unsaved
// file, Paint with its picture, Scrapyard and X started in a Terminal, an X program the Filer started with the
// X service's server; a program with no windows is started again.
test("Suspend... keeps the session in /home/!Boot/snapshots; after a reload it is offered once /home is connected, and Resume puts back files, a module, windows and programs, a Terminal window's script carrying on as it was, renamed in between and kept after it", async ({ page }) => {
  test.setTimeout(300_000);
  const dropbox = new FakeDropbox();
  const server = await dropbox.listen();
  try {
    const at = dropbox.url;
    await page.addInitScript((at) => localStorage.setItem("ossys-storage-dev", JSON.stringify({ appKey: "test-key", authorize: `${at}/oauth2/authorize`, api: at, content: at, home: "dropbox" })), at);
    // (Tabs on, for a tab group that comes back as it was.)
    await page.addInitScript(() => { if (!localStorage.getItem("ossys-options")) localStorage.setItem("ossys-options", JSON.stringify([["windows.tabs", "on"]])); });
    // (Each value the suspend's and the resume's progress bars take, with the stage they name: they only rise, and are
    // full before the card goes.)
    type Seen = { value: number; text: string; at: number }[];
    await page.addInitScript(() => {
      const seen: { value: number; text: string; at: number }[] = (window as unknown as { bars: typeof seen }).bars = [];
      new MutationObserver(() => {
        const bar = document.querySelector('.card [role="progressbar"]');
        const text = bar?.getAttribute("aria-valuetext") ?? "";
        if (bar && seen.at(-1)?.text !== text) seen.push({ value: Number(bar.getAttribute("aria-valuenow")), text, at: Math.round(performance.now()) });
      }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-valuenow", "aria-valuetext"] });
    });
    const rose = async (stages: RegExp[]) => {
      const seen = await page.evaluate(() => (window as unknown as { bars: Seen }).bars);
      const values = seen.map((s) => s.value);
      expect(values).toEqual([...values].sort((a, b) => a - b));
      expect(values.at(-1)).toBe(100);
      for (const stage of stages) expect(seen.some((s) => stage.test(s.text))).toBe(true);
    };
    await boot(page);
    const connect = page.locator(".window.ask-open");
    await expect(connect).toContainText("Connect this browser to it?", { timeout: 30_000 });
    const popup = page.waitForEvent("popup");
    await connect.locator("button", { hasText: "Connect" }).click();
    await popup;
    // None kept: once /home/!Boot has been acted on (its Choices written), no chooser.
    await expect.poll(() => dropbox.text("/!Boot/Choices/Desktop.json") ?? null, { timeout: 30_000 }).toMatch(/^\{/);
    // (The chooser is the page's card.)
    const chooser = page.locator("#sessions.chooser");
    await expect(chooser).toHaveCount(0);
    const term = await openTerminal(page);
    expect(await sh(page, term, "mkdir -p /tmp/proj && cd /tmp/proj && echo kept-text > notes.txt && echo second > notes2.txt && ln -s notes.txt link && truncate -s 1T sparse && printf deep | dd of=sparse bs=1M seek=500000 conv=notrunc 2>/dev/null && echo marker-$((6*7))")).toBe("marker-42\n");
    expect(await sh(page, term, "mkdir '!Wait' && printf '#!/bin/sh\\necho ran >> /tmp/proj/ran\\nexec sleep 600\\n' > '!Wait/!Run' && chmod +x '!Wait/!Run'")).toBe("");
    expect(await sh(page, term, "echo run-kept > /run/kept")).toBe("");
    expect(await sh(page, term, "ln -s $'\\001\\002notes.txt' guest")).toBe("");
    await sh(page, term, "mkdir '/tmp/proj/!Hello' && printf '#!/bin/sh\\nexec xclock >/dev/null 2>&1\\n' > '/tmp/proj/!Hello/!Run' && chmod +x '/tmp/proj/!Hello/!Run'");
    // (A Python application that draws once in a canvas whose pointer has a picture of its own, then waits: what the page
    // kept of its window, the picture among it, makes it again at the resume.)
    await sh(page, term, String.raw`mkdir '/tmp/proj/!Pointer' && printf '%s\n' 'from ossys import wimp' 'win = wimp.create_canvas("Pointer", 60, 40)' 'win.set_pointer_image({"width": 2, "height": 2, "data": bytes([255, 0, 0, 255] * 4)}, 0, 0)' 'wimp.Picture().clear("blue").draw_on(win)' 'while True: wimp.poll()' > '/tmp/proj/!Pointer/!RunImage.py' && printf '#!/bin/sh\nexec python /tmp/proj/!Pointer/!RunImage.py\n' > '/tmp/proj/!Pointer/!Run' && chmod +x '/tmp/proj/!Pointer/!Run'`);
    await sh(page, term, `printf '%s' '${JSON.stringify({ format: "ossys-templates", version: 1, windows: { main: { title: "Main", layout: "absolute", width: 200, height: 80, gadgets: [] } } })}' > /tmp/proj/Templates`);
    // A module loaded in the session at the Supervisor's prompt (boot does not load OPFSFS): what a command there printed.
    const supervisor = async (win: Locator, line: string) => {
      // (Given the keyboard without a click: after the resume, other windows may cover its title bar.)
      await win.locator("textarea").focus();
      await page.keyboard.type("supervisor");
      await page.keyboard.press("Enter");
      await expect(textOf(win)).toHaveText(/\*$/, { timeout: 20_000 });
      await page.keyboard.type(line);
      await page.keyboard.press("Enter");
      await expect(textOf(win)).toHaveText(new RegExp(`\\*${line}\\n[^]*\\*$`), { timeout: 20_000 });
      const said = ((await textOf(win).textContent()) ?? "").split(`*${line}`).at(-1)!;
      await page.keyboard.type("exit");
      await page.keyboard.press("Enter");
      await expect(textOf(win)).toHaveText(/\$ $/, { timeout: 20_000 });
      return said;
    };
    expect(await supervisor(term, "rmload opfsfs")).toBe("\n*");
    expect(await sh(page, term, "filer open /tmp/proj")).toBe("");
    await item(viewer(page, "/tmp/proj"), "notes.txt").dblclick();
    const notes = editor(page).filter({ has: page.locator(".title", { hasText: "notes.txt" }) }), notes2 = editor(page).filter({ has: page.locator(".title", { hasText: "notes2.txt" }) });
    await expect(notes.locator("textarea")).toHaveValue("kept-text\n", { timeout: 20_000 });
    // (Each Edit window sent behind the viewer, which it covers.)
    await notes.locator(".titlebar .back").click();
    await item(viewer(page, "/tmp/proj"), "notes2.txt").dblclick();
    await expect(notes2.locator("textarea")).toHaveValue("second\n", { timeout: 20_000 });
    // A tab group: Edit's New tab beside the second, which is then put in front of the two.
    await menu(page, notes2.locator("textarea"), ["Misc", "New tab"]);
    const strip = page.locator(".tabstrip .tab");
    await expect(strip).toHaveCount(2);
    await strip.first().click();
    await expect(page.locator(".tabstrip .tab.active")).toContainText("notes2.txt");
    await notes2.locator(".titlebar .back").click();
    // A Python application with unsaved work: WinEd with a window duplicated in its file.
    await item(viewer(page, "/tmp/proj"), "Templates").dblclick();
    const wined = page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: "WinEd: /tmp/proj/Templates" }) });
    await item(wined, "main").click({ timeout: 60_000 });
    await wined.locator('.toolbar button[data-name="duplicate"]').click();
    await expect(wined.locator(".title")).toHaveText("* WinEd: /tmp/proj/Templates");
    await expect(wined.locator(".item")).toHaveCount(2);
    await wined.locator(".titlebar .back").click();
    // Paint, a Python application drawing in a pixel surface: a red line in a new picture.
    await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
    await item(viewer(page, "/apps"), "!Paint").dblclick();
    const create = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "Create new picture" }) });
    await create.locator('input[data-name="width"]').fill("16", { timeout: 60_000 });
    await create.locator('input[data-name="height"]').fill("48");
    await create.locator('button[data-name="ok"]').click();
    const paint = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(".title", { hasText: /^(\* )?Untitled$/ }) });
    const canvas = paint.locator("canvas");
    const pixelOf = (x: number, y: number) => canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });
    await canvas.click({ position: { x: 141, y: 83 } });
    const box = (await canvas.boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 100);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + 100, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => pixelOf(61, 101)).toBe("221,0,0");
    // Scrapyard, a game with threads, sound and a pixel surface: its title screen, animated.
    await paint.locator(".titlebar .back").click();
    await item(viewer(page, "/apps"), "Games").dblclick();
    await item(viewer(page, "/apps/Games"), "!Scrapyard").dblclick();
    const game = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(".title", { hasText: /^Scrapyard$/ }) });
    await expect(game).toBeVisible({ timeout: 120_000 });
    const scene = () => game.locator("canvas").evaluate((c) => { const el = c as HTMLCanvasElement, d = el.getContext("2d")!.getImageData(0, 0, el.width, el.height).data; let h = 0; for (let i = 0; i < d.length; i += 4 * 97) h = (h * 31 + d[i]! + d[i + 1]! * 7 + d[i + 2]! * 13) | 0; return h; });
    await viewer(page, "/apps/Games").locator(".close").click();
    await game.locator(".titlebar .back").click();
    await viewer(page, "/apps").locator(".close").click();
    await item(viewer(page, "/tmp/proj"), "!Wait").dblclick();
    // An X program the Filer started (xclock), connected to the X service: the service's server is frozen with it.
    await item(viewer(page, "/tmp/proj"), "!Hello").dblclick();
    const clock = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(".title", { hasText: /^xclock$/ }) });
    await expect(clock).toBeVisible({ timeout: 120_000 });
    await clock.locator(".titlebar .back").click();
    await item(viewer(page, "/tmp/proj"), "!Pointer").dblclick();
    const pointer = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(".title", { hasText: /^Pointer$/ }) });
    const blue = () => pointer.locator("canvas").evaluate((c) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(5, 5, 1, 1).data.slice(0, 3)].join(","));
    await expect.poll(blue, { timeout: 60_000 }).toBe("0,0,255");
    await expect(pointer.locator("canvas")).toHaveCSS("cursor", /^url\(/);
    await pointer.locator(".titlebar .back").click();
    await viewer(page, "/tmp/proj").locator(".close").click();
    await term.locator(".titlebar .back").click();
    // Unsaved text in the first, the caret after it.
    await notes.locator("textarea").click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.type("unsaved ");
    await expect(notes.locator(".title")).toHaveText("* /tmp/proj/notes.txt");
    // Edit's window moved somewhere of its own.
    const title = (await notes.locator(".titlebar .title").boundingBox())!;
    await page.mouse.move(title.x + 20, title.y + 5);
    await page.mouse.down();
    await page.mouse.move(title.x + 90, title.y + 65, { steps: 5 });
    await page.mouse.up();
    const placed = (await notes.boundingBox())!;
    // A script that counts, then waits on `read`: frozen there, it carries on after the resume, the same process.
    // (WinEd's window may cover its title bar.)
    await term.locator("textarea").focus();
    const editPid = await sh(page, term, "for f in /proc/[0-9]*/comm; do [ \"$(cat $f)\" = Edit ] && echo ${f%/comm}; done");
    expect(editPid).toMatch(/^\/proc\/\d+\n$/);
    const winedPid = await sh(page, term, "grep -lx WinEd /proc/[0-9]*/comm 2>/dev/null");
    expect(winedPid).toMatch(/^\/proc\/\d+\/comm\n$/);
    const paintPid = await sh(page, term, "grep -lx Paint /proc/[0-9]*/comm 2>/dev/null");
    expect(paintPid).toMatch(/^\/proc\/\d+\/comm\n$/);
    // X started in the Terminal: its server and an X program, frozen with the shell as one tree.
    await sh(page, term, "XSTART_DISPLAY=:1 xstart /usr/bin/xclock >/dev/null 2>&1 &");
    await expect(clock).toHaveCount(2, { timeout: 120_000 });
    await term.locator("textarea").focus();
    const xPids = await sh(page, term, "pgrep -x Xossys; pgrep -x xclock");
    expect(xPids).toMatch(/^\d+\n\d+\n\d+\n\d+\n$/);
    expect(await sh(page, term, "printf 'echo started-$$; for i in 1 2 3; do echo count-$i; done; read x; echo \"done-$x pid-$$\"\\n' > /tmp/count.sh")).toBe("");
    await page.keyboard.type("bash /tmp/count.sh");
    await page.keyboard.press("Enter");
    await expect(textOf(term)).toContainText("count-3", { timeout: 20_000 });
    const pid = /started-(\d+)/.exec((await textOf(term).textContent()) ?? "")![1]!;
    const termPlaced = (await term.boundingBox())!;
    // (The keyboard is left with Edit's first window, behind the Terminal's, as a click on it gives it without raising it
    // here: it has it again at the resume.)
    await notes.dispatchEvent("pointerdown");
    await notes.locator("textarea").focus();
    await expect(notes).toHaveClass(/\bfocused\b/);
    await page.keyboard.press("End");
    await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
    await page.locator('.menu .entry[data-text="Suspend..."]').click();
    const form = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "Suspend session" }) });
    await expect(form).toContainText("Edit: resumes as it is");
    await expect(form).toContainText("WinEd: resumes as it is");
    await expect(form).toContainText("Paint: resumes as it is");
    await expect(form).toContainText("Scrapyard: resumes as it is");
    await expect(form).toContainText("xclock: resumes as it is");
    await expect(form).toContainText("Pointer: resumes as it is");
    await expect(form).not.toContainText("connected to the X server");
    await expect(form).not.toContainText("xclock: started again");
    await expect(form).toContainText("sleep: started again (it has no windows)");
    await expect(form).toContainText("resumes as it is");
    await expect(form).toContainText("Kept in /home/!Boot/snapshots");
    await form.locator("input").first().fill("Test session");
    // (Each request to the stand-in for Dropbox a moment long, so that the upload is seen to go.)
    dropbox.latency = 150;
    await form.locator("button", { hasText: "Suspend" }).click();
    await expect(page.locator("#status")).toHaveText("Session 'Test session' suspended.", { timeout: 60_000 });
    dropbox.latency = 0;
    await rose([/^Freezing the programs/, /^Saving the programs to Dropbox/, /^Saving the files to Dropbox/]);
    await expect(page.locator("#sessions h1")).toHaveText("Session 'Test session' suspended");
    // Nothing was lost that the form did not say would start again (the program with no windows is not named).
    await expect(page.locator("#sessions .lost")).toHaveCount(0);
    expect(dropbox.text("/!Boot/snapshots/Test session/session.json")).toContain('"name":"Test session"');
    expect(dropbox.text("/!Boot/snapshots/Test session/session.json")).toMatch(/"modules": \["OPFSFS [\d.]+"\]/);
    // The memory volumes' files, sealed as the processes are: nothing of them can be read, but with the key and this name.
    expect(dropbox.text("/!Boot/snapshots/Test session/files")).toMatch(/^OSSYS-SEALED 2\n/);
    expect(dropbox.text("/!Boot/snapshots/Test session/files")).not.toContain("notes.txt");
    expect(new TextDecoder().decode((await openDev(dropbox.files.get("/!boot/snapshots/test session/files")!.data, "Test session/files")).subarray(0, 14))).toBe("OSSYS-FILES 1\n");
    // The frozen processes, sealed under the account's key (the development server's own here); the screens only there.
    expect(dropbox.text("/!Boot/snapshots/Test session/processes")).toMatch(/^OSSYS-SEALED 2\n/);
    expect(dropbox.text("/!Boot/snapshots/Test session/processes")).not.toContain("count-3");
    // (Compressed in the kernel's worker before it was sealed: opened with the development server's key, a table of
    // format 4, its pages in packs beside it, each sealed too.)
    const opened = await openDev(dropbox.files.get("/!boot/snapshots/test session/processes")!.data, "Test session/processes");
    expect(new TextDecoder().decode(opened.subarray(0, 17))).toBe("OSSYS-SNAPSHOT 4\n");
    const packs = [...dropbox.files.keys()].filter((k) => k.startsWith("/!boot/snapshots/test session/packs/"));
    expect(packs.length).toBeGreaterThan(0);
    for (const k of packs) expect(dropbox.text(k)).toMatch(/^OSSYS-SEALED 2\n/);
    // session.json has nothing of the user's work (a script's output, unsaved text, directories, what ran with what):
    // that is in the sealed details beside it, opened with the key and this name.
    for (const secret of ["count-3", "unsaved", "/tmp/proj"]) expect(dropbox.text("/!Boot/snapshots/Test session/session.json")).not.toContain(secret);
    // (But its programs by pid and path, without arguments, Edit the Filer started and the xclock started in the
    // Terminal's shell among them: by these Edit and the Filer know a kept session's Edits' recovery copies.)
    const programsKept = (JSON.parse(dropbox.text("/!Boot/snapshots/Test session/session.json")!) as { programs?: string[] }).programs ?? [];
    expect(programsKept.some((l) => l.startsWith(`program\t${/\d+/.exec(editPid)![0]}\t/apps/!Edit/`))).toBe(true);
    expect(programsKept.some((l) => xPids.trim().split("\n").slice(2).some((x) => l.startsWith(`program\t${x}\t/usr/bin/`)))).toBe(true);
    expect(new TextDecoder().decode(await openDev(dropbox.files.get("/!boot/snapshots/test session/details")!.data, "Test session/details"))).toMatch(/"Edit: \/tmp\/proj\/notes\.txt"[^]*Terminal in \/tmp\/proj/);
    // A session suspended by another build (a copy, older): offered as files and windows only.
    const older = dropbox.text("/!Boot/snapshots/Test session/session.json")!.replace(/"system":"[^"]*"/, '"system":"0.9.9_1"').replace(/"time":\d+/, '"time":1000');
    dropbox.touch("/!Boot/snapshots/Old build/session.json", older);
    dropbox.touch("/!Boot/snapshots/Old build/processes", "OSSYS-SEALED 1\n");
    // The next start offers it once /home is connected (the browser connects again by itself).
    // The card covers the desktop from the moment it would first be shown (this browser noted at Suspend that sessions
    // are kept), saying that it waits for /home, until the Filer lists what is kept.
    // (Home may be connected a moment later, so what the card says is noted as it changes.)
    await page.addInitScript(() => {
      const said: string[] = (window as unknown as { cardSaid: string[] }).cardSaid = [];
      new MutationObserver(() => {
        const now = document.querySelector("#sessions .details")?.textContent;
        if (now && now !== said.at(-1)) said.push(now);
      }).observe(document, { childList: true, subtree: true });
    });
    await page.reload();
    await expect.poll(() => page.evaluate(() => (window as unknown as { cardSaid: string[] }).cardSaid[0]), { timeout: 60_000 }).toContain("Waiting for your home to be connected");
    await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 60_000 });
    const listed = chooser.locator(".list li");
    await expect(listed).toHaveCount(2, { timeout: 60_000 });
    // (The desktop under it was never uncovered meanwhile: the card has been there since.)
    await expect(chooser).toBeVisible();
    const session = (name: string) => listed.filter({ has: page.locator(".name", { hasText: new RegExp(`^${name}$`) }) });
    await expect(session("Test session")).toContainText("Suspended ");
    // Its size is all that its directory keeps, the frozen programs among it (Configure's Checkpointing shows the same).
    await expect(session("Test session").locator(".about")).toHaveText(new RegExp(`, ${sizeText(keptBytes(dropbox, "Test session"))}\\.$`));
    // (Each entry its name and that line alone; what was running, by its programs' names, is in session.json, which Configure's Checkpointing shows.)
    expect(dropbox.text("/!Boot/snapshots/Test session/session.json")).toMatch(/"tasks":\[[^\]]*"Edit"[^\]]*"Terminal"/);
    // The newest first, marked so, and chosen; the arrow keys move the choice; Delete asks on the card first, and Delete there deletes it.
    await expect(session("Test session")).toHaveAttribute("aria-selected", "true");
    await expect(listed.locator(".recent-label")).toHaveCount(1);
    await expect(session("Test session").locator(".recent-label")).toHaveText("Most recent");
    await expect(chooser.locator(".buttons button")).toHaveText(["Delete", "New session", "Resume"]);
    await page.keyboard.press("ArrowDown");
    await expect(session("Old build")).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Delete");
    const question = chooser.locator(".question");
    await expect(question).toContainText("Delete the session 'Old build'?");
    await question.locator("button", { hasText: "Delete" }).click();
    await expect(listed).toHaveCount(1, { timeout: 20_000 });
    // (Deleted in Dropbox behind, a moment after it is gone from the list.)
    await expect.poll(() => dropbox.text("/!Boot/snapshots/Old build/session.json") ?? null, { timeout: 30_000 }).toBeNull();
    // New session: the desktop afresh, the session kept. Renamed there (as Configure's Checkpointing does, by the Filer),
    // its frozen programs sealed again for the new name; and kept after it is resumed (sessions.keep, Checkpointing's option).
    await chooser.locator('.buttons button[data-do="new"]').click();
    await expect(chooser).toHaveCount(0, { timeout: 20_000 });
    const fresh = await openTerminal(page);
    expect(await sh(page, fresh, "filer session rename 'Test session' Renamed && python -c \"from ossys import wimp; wimp.set_option('sessions.keep', 'on')\" && ls -1 '/home/!Boot/snapshots/Renamed'")).toBe("details\nfiles\npacks\nprocesses\nsession.json\n");
    expect(dropbox.text("/!Boot/snapshots/Renamed/session.json")).toContain('"name":"Renamed"');
    await expect.poll(() => `${dropbox.text("/!Boot/Choices/Boot.json")}${dropbox.text("/!Boot/Choices/Desktop.json")}`, { timeout: 30_000 }).toContain('"sessions.keep"');
    // Another browser's marker: the session is shown as taken, and Resume asks first.
    dropbox.touch("/!Boot/snapshots/Renamed/taken", `${Math.floor(Date.now() / 1000)} elsewhere\n`);
    await page.reload();
    await expect(listed).toHaveCount(1, { timeout: 60_000 });
    // A double-click resumes, as Resume does; one marked taken is asked about first (Cancel leaves the choice open).
    await session("Renamed").dblclick();
    await expect(question).toContainText(/marked as being resumed since \S+ \d+ \S+ \d\d:\d\d, in another browser[^]*Resume it here anyway\?/, { timeout: 10_000 });
    await question.locator("button", { hasText: "Cancel" }).click();
    await expect(question).toHaveCount(0);
    await chooser.locator('.buttons button[data-do="resume"]').click();
    await expect(question).toContainText("Resume it here anyway?", { timeout: 10_000 });
    dropbox.latency = 150;
    await question.locator("button", { hasText: "Resume" }).click();
    await expect(chooser).toContainText("Resuming session 'Renamed'", { timeout: 10_000 });
    await expect.poll(() => dropbox.text("/!Boot/snapshots/Renamed/taken") ?? "", { timeout: 20_000 }).toMatch(/^\d+ [0-9a-f]{32}\n$/);
    // The card stays until the session's windows are back.
    await expect(chooser).toHaveCount(0, { timeout: 90_000 });
    dropbox.latency = 0;
    await rose([/^Fetching the session/, /^Bringing back its programs/]);
    // The files are back; Edit is as it was, the same process, its two windows where they were with the unsaved text and
    // the caret, and it carries on (an undo is its own); the Terminal window is as it was, where it was, its script still
    // waiting on `read`: given a line, it finishes as the same process, and the shell it ran in carries on.
    await expect(notes.locator("textarea")).toHaveValue("unsaved kept-text\n", { timeout: 30_000 });
    await expect(notes2.locator("textarea")).toHaveValue("second\n");
    // (Its two tabs in one frame again, the second file's in front.)
    await expect(strip).toHaveCount(2, { timeout: 10_000 });
    await expect(page.locator(".tabstrip .tab.active")).toContainText("notes2.txt");
    // WinEd, a Python application, has its file still unsaved with the window it duplicated (once its windows are back,
    // the keyboard is left where the test puts it).
    await expect(wined.locator(".title")).toHaveText("* WinEd: /tmp/proj/Templates", { timeout: 30_000 });
    await expect(wined.locator(".item")).toHaveCount(2);
    await expect(notes.locator(".title")).toHaveText("* /tmp/proj/notes.txt");
    await expect.poll(async () => { const b = (await notes.boundingBox())!; return [Math.round(b.x), Math.round(b.y)]; }, { timeout: 10_000 }).toEqual([Math.round(placed.x), Math.round(placed.y)]);
    expect(await notes.locator("textarea").evaluate((a: HTMLTextAreaElement) => [a.selectionStart, a.selectionEnd])).toEqual([17, 17]);
    // Paint's picture is back with its line, the same process.
    await expect.poll(() => pixelOf(61, 101), { timeout: 30_000 }).toBe("221,0,0");
    // The Python application's window is made again whole, its pointer's picture and what it drew (which it does not draw again).
    await expect.poll(blue, { timeout: 30_000 }).toBe("0,0,255");
    await expect(pointer.locator("canvas")).toHaveCSS("cursor", /^url\(/);
    // The X servers and the X programs are back with their windows, the X service's server given back to Services.
    await expect(clock).toHaveCount(2, { timeout: 30_000 });
    // Scrapyard's title screen is back and goes on moving.
    await expect(game).toBeVisible({ timeout: 30_000 });
    const shown = await scene();
    await expect.poll(scene, { timeout: 30_000 }).not.toBe(shown);
    const again = page.locator('.window[data-kind="terminal"]').filter({ has: page.locator(".title", { hasText: /^Terminal$/ }) });
    await expect(textOf(again)).toContainText("count-3", { timeout: 30_000 });
    await expect(textOf(again)).toContainText("marker-42");
    // (Its size too: kept as its padding and border left out, which it once grew by at each resume, and its rows with it.)
    await expect.poll(async () => { const b = (await again.boundingBox())!; return [b.x, b.y, b.width, b.height].map(Math.round); }, { timeout: 10_000 }).toEqual([termPlaced.x, termPlaced.y, termPlaced.width, termPlaced.height].map(Math.round));
    // The keyboard is where it was, with Edit's first window, once the Terminal window is back too.
    await expect(notes).toHaveClass(/\bfocused\b/);
    await page.keyboard.type("!");
    await expect(notes.locator("textarea")).toHaveValue("unsaved kept-text!\n");
    await page.keyboard.press("F8");
    await expect(notes.locator("textarea")).toHaveValue("unsaved kept-text\n");
    // (Edit's windows, back where they were, may cover its title bar.)
    await again.locator("textarea").focus();
    await page.keyboard.type("go");
    await page.keyboard.press("Enter");
    await expect(textOf(again)).toContainText(`done-go pid-${pid}`, { timeout: 20_000 });
    await expect(textOf(again)).toHaveText(/\$ $/, { timeout: 20_000 });
    expect(await sh(page, again, "pwd; readlink link")).toBe("/tmp/proj\nnotes.txt\n");
    // (A link marked as a confined program's is one again: ADR 0180.)
    expect(await sh(page, again, "readlink guest; stat -c '%a %s' guest link")).toBe("notes.txt\n1777 9\n777 9\n");
    // (A terabyte's holes were kept by their sizes alone, not read through, and are holes again round the four bytes written.)
    expect(await sh(page, again, "stat -c '%s %b' sparse; dd if=sparse bs=1M skip=500000 count=1 2>/dev/null | head -c 4; echo")).toBe("1099511627776 128\ndeep\n");
    // /run's files are kept as /tmp's are.
    expect(await sh(page, again, "cat /run/kept")).toBe("run-kept\n");
    expect(await sh(page, again, "for f in /proc/[0-9]*/comm; do [ \"$(cat $f)\" = Edit ] && echo ${f%/comm}; done")).toBe(editPid);
    // WinEd too: the same process.
    expect(await sh(page, again, "grep -lx WinEd /proc/[0-9]*/comm 2>/dev/null")).toBe(winedPid);
    expect(await sh(page, again, "grep -lx Paint /proc/[0-9]*/comm 2>/dev/null")).toBe(paintPid);
    expect(await sh(page, again, "pgrep -x Xossys; pgrep -x xclock")).toBe(xPids);
    // The configuration too: the module loaded in the session is loaded again.
    expect(await supervisor(again, "modules")).toContain("OPFSFS");
    // The X service's server (the first X server, the Filer's X program having been started first) is the service's again.
    expect(await supervisor(again, "services X")).toMatch(new RegExp(`^X\\s+\\S+\\s+running\\s+${xPids.split("\n")[0]}\\s`, "m"));
    // What could not be frozen is started again through its application's !Run, not as the program that became.
    expect(await sh(page, again, "cat ran")).toBe("ran\nran\n");
    // Kept: ten seconds after the programs were started again only the resume's marker goes, and it may be resumed again.
    await expect.poll(() => dropbox.text("/!Boot/snapshots/Renamed/taken") ?? null, { timeout: 30_000 }).toBeNull();
    expect(dropbox.text("/!Boot/snapshots/Renamed/session.json")).toContain('"name":"Renamed"');
    // Suspend... offers the name of the session resumed.
    await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
    await page.locator('.menu .entry[data-text="Suspend..."]').click();
    await expect(form.locator("input").first()).toHaveValue("Renamed", { timeout: 20_000 });
    await form.locator("button", { hasText: "Cancel" }).click();
  } finally {
    server.close();
  }
});

// With no key for suspended sessions (no gate, offline, signed out; here the development page told to have none), a
// Suspend keeps the session without the files in memory, never them unsealed, and says so; a resume of it is whole.
test("with no key, Suspend keeps the session without its files in memory, saying so, the older session's files gone; Resume brings its windows back with no word of files", async ({ page }) => {
  test.setTimeout(180_000);
  const dropbox = new FakeDropbox();
  const server = await dropbox.listen();
  try {
    const at = dropbox.url;
    await page.addInitScript((at) => localStorage.setItem("ossys-storage-dev", JSON.stringify({ appKey: "test-key", authorize: `${at}/oauth2/authorize`, api: at, content: at, home: "dropbox", noSessionKey: true })), at);
    // An older session under the same name, with its files sealed (as with a key, in another start).
    dropbox.touch("/!Boot/snapshots/Keyless/session.json", JSON.stringify({ format: 2, name: "Keyless", time: Date.UTC(2026, 11, 14, 9, 30), tasks: [], resume: [] }));
    dropbox.touch("/!Boot/snapshots/Keyless/files", await sealDev("OSSYS-FILES 1\nv 4\n/tmpf 644 0 0 6 6 0\nmarker@0 6\nhello\n@-\ne\n", "Keyless/files"));
    await boot(page);
    const connect = page.locator(".window.ask-open");
    await expect(connect).toContainText("Connect this browser to it?", { timeout: 30_000 });
    const popup = page.waitForEvent("popup");
    await connect.locator("button", { hasText: "Connect" }).click();
    await popup;
    const chooser = page.locator("#sessions.chooser"), listed = chooser.locator(".list li");
    await expect(listed).toHaveCount(1, { timeout: 60_000 });
    await chooser.locator('.buttons button[data-do="new"]').click();
    await expect(chooser).toHaveCount(0, { timeout: 20_000 });
    const term = await openTerminal(page);
    expect(await sh(page, term, "cd /home && echo kept > /tmp/notes.txt && echo ready")).toBe("ready\n");
    await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
    await page.locator('.menu .entry[data-text="Suspend..."]').click();
    const form = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "Suspend session" }) });
    await form.locator("input").first().fill("Keyless", { timeout: 20_000 });
    await form.locator("button", { hasText: "Suspend" }).click();
    await expect(box(page)).toContainText("A session called 'Keyless' is already kept. Replace it?", { timeout: 20_000 });
    await box(page).locator(".buttons button", { hasText: "Replace" }).click();
    // Kept, and the card says the files in memory were not, and why.
    await expect(page.locator("#status")).toHaveText("Session 'Keyless' suspended.", { timeout: 60_000 });
    await expect(page.locator("#sessions .lost")).toContainText("the files in memory, such as /tmp's (not kept at all: there is no key to seal them, as this development page was given no key for suspended sessions)");
    // Nothing of them is stored, sealed or not, and the older session's sealed files have gone with it.
    expect(dropbox.text("/!Boot/snapshots/Keyless/files") ?? null).toBeNull();
    expect(dropbox.text("/!Boot/snapshots/Keyless/files.new") ?? null).toBeNull();
    expect([...dropbox.files.keys()].filter((path) => path.startsWith("/!boot/snapshots/keyless/")).sort()).toEqual(["/!boot/snapshots/keyless/session.json"]);
    expect(dropbox.text("/!Boot/snapshots/Keyless/session.json")).toContain('"name":"Keyless"');
    expect(dropbox.text("/!Boot/snapshots/Keyless/session.json")).toContain('"files": false');
    // Resumed after a reload: its Terminal window is back, in its directory, and nothing is said of files.
    await page.reload();
    await expect(listed).toHaveCount(1, { timeout: 60_000 });
    await chooser.locator('.buttons button[data-do="resume"]').click();
    await expect(chooser).toHaveCount(0, { timeout: 90_000 });
    const again = page.locator('.window[data-kind="terminal"]').filter({ has: page.locator(".title", { hasText: /^Terminal$/ }) });
    await expect(again).toHaveCount(1, { timeout: 30_000 });
    await expect(textOf(again)).toHaveText(/\$ $/, { timeout: 20_000 });
    await again.locator("textarea").focus();
    // (No plain archive left in /tmp, and nothing put back there.)
    expect(await sh(page, again, "pwd; ls -A /tmp | grep -c -e '^.session-files$' -e '^notes.txt$'")).toBe("/home\n0\n");
    await expect(page.locator('.window[data-kind="box"]').filter({ hasText: /files/ })).toHaveCount(0);
  } finally {
    server.close();
  }
});

// Programs promised to resume exactly that will not freeze even after the retries (freezetest run as an application's
// !RunImage, told to wait where its list names nothing), and a Terminal's shell in a busy loop: Suspend stops and asks,
// in one form naming them all.
test("Suspend stops and asks in one form when programs will not freeze: Cancel leaves them running, Try again lists those still busy, Suspend anyway has each asked first and started again at the resume, the rest exact", async ({ page }) => {
  test.setTimeout(240_000);
  const dropbox = new FakeDropbox();
  const server = await dropbox.listen();
  try {
    const at = dropbox.url;
    await page.addInitScript((at) => localStorage.setItem("ossys-storage-dev", JSON.stringify({ appKey: "test-key", authorize: `${at}/oauth2/authorize`, api: at, content: at, home: "dropbox" })), at);
    await boot(page);
    const connect = page.locator(".window.ask-open");
    await expect(connect).toContainText("Connect this browser to it?", { timeout: 30_000 });
    const popup = page.waitForEvent("popup");
    await connect.locator("button", { hasText: "Connect" }).click();
    await popup;
    await expect.poll(() => dropbox.text("/!Boot/Choices/Desktop.json") ?? null, { timeout: 30_000 }).toMatch(/^\{/);
    const term = await openTerminal(page);
    expect(await sh(page, term, "for a in A B; do d='/tmp/proj/!Busy'$a; mkdir -p $d && cp /bin/posix/freezetest $d/'!RunImage' && printf '#!/bin/sh\\nexec %s/!RunImage\\n' $d > $d/'!Run' && chmod +x $d/*; done; echo shell-$$")).toMatch(/^shell-\d+\n$/);
    const shell = /shell-(\d+)/.exec((await textOf(term).textContent()) ?? "")![1]!;
    const busy = (name: string) => page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: new RegExp(`^${name}$`) }) });
    for (const name of ["BusyA", "BusyB"]) {
      // (A viewer of its own each time, over the form the first opened.)
      await term.locator("textarea").focus();
      expect(await sh(page, term, "filer open /tmp/proj")).toBe("");
      await item(viewer(page, "/tmp/proj"), `!${name}`).dblclick();
      await busy(name).locator('input[data-name="text"]').fill(`text of ${name}`, { timeout: 30_000 });
      await viewer(page, "/tmp/proj").locator(".close").dispatchEvent("click");
      await expect(viewer(page, "/tmp/proj")).toHaveCount(0);
    }
    // A second Terminal, its shell in a loop that never comes to a wait.
    const loop = await openTerminal(page);
    await loop.locator("textarea").focus();
    await page.keyboard.type("echo loop-$$");
    await page.keyboard.press("Enter");
    await expect(textOf(loop)).toHaveText(/\nloop-\d+\n[^]*\$ $/, { timeout: 20_000 });
    const looping = /\nloop-(\d+)\n/.exec((await textOf(loop).textContent()) ?? "")![1]!;
    await page.keyboard.type("while :; do :; done");
    await page.keyboard.press("Enter");
    await term.locator("textarea").focus();
    const pids = await sh(page, term, "pgrep -x BusyA; pgrep -x BusyB");
    expect(pids).toMatch(/^\d+\n\d+\n$/);
    // Both wait where their list names nothing.
    // (Pressed where they are, under the windows that cover them.)
    for (const name of ["BusyA", "BusyB"]) await busy(name).locator('button[data-name="stall"]').dispatchEvent("click");
    await term.locator("textarea").focus();
    expect(await sh(page, term, "ls -1 /tmp/stall-*")).toBe("/tmp/stall-BusyA\n/tmp/stall-BusyB\n");
    const form = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "Suspend session" }) });
    const question = form.filter({ hasText: "could not be frozen just now" });
    const suspend = async () => {
      await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
      await page.locator('.menu .entry[data-text="Suspend..."]').click();
      await expect(form).toContainText("BusyA: resumes as it is", { timeout: 20_000 });
      await form.locator("input").first().fill("Busy");
      await form.locator("button", { hasText: "Suspend" }).click();
    };
    // One form names both, the desktop uncovered; Cancel: nothing suspended, both running with their text.
    await suspend();
    await expect(question).toContainText("BusyA: would be started again when the session is resumed, losing its unsaved work", { timeout: 30_000 });
    await expect(question).toContainText("BusyB: would be started again");
    await expect(question).toContainText("Terminal (bash): would be started again as a new shell in its directory, its screen kept, losing the command running in it");
    await expect(question).toHaveCount(1);
    await expect(page.locator("#suspend-wait")).toHaveCount(0);
    await question.locator("button", { hasText: "Cancel" }).click();
    await expect(question).toHaveCount(0);
    for (const name of ["BusyA", "BusyB"]) await expect(busy(name).locator('input[data-name="text"]')).toHaveValue(`text of ${name}`);
    await term.locator("textarea").focus();
    expect(await sh(page, term, "pgrep -x BusyA; pgrep -x BusyB")).toBe(pids);
    // (The loop still running: its shell there, no prompt after it.)
    expect(await sh(page, term, `kill -0 ${looping} && echo running`)).toBe("running\n");
    await expect(textOf(loop)).toHaveText(/while :; do :; done\s*$/);
    expect(dropbox.text("/!Boot/snapshots/Busy/session.json") ?? null).toBeNull();
    // Asked again; BusyA comes to rest meanwhile (its file removed in the Terminal, which still takes typing): Try again lists BusyB alone.
    await suspend();
    await expect(question).toContainText("BusyB", { timeout: 30_000 });
    await term.locator("textarea").focus();
    expect(await sh(page, term, "rm /tmp/stall-BusyA; sleep 1")).toBe("");
    await question.locator("button", { hasText: "Try again" }).click();
    // (The form goes while the freeze is tried again, the busy shell's tries a few seconds long, and comes back.)
    await expect(question).toHaveCount(0);
    await expect(question).toContainText("These programs could not be frozen just now:", { timeout: 30_000 });
    await expect(question).toContainText("BusyB: would be started again");
    await expect(question).toContainText("Terminal (bash): would be started again");
    await expect(question).not.toContainText("BusyA");
    // Suspend anyway: BusyB asks about its text in its own way (the shell has nothing to ask), and once answered the session is suspended.
    await question.locator("button", { hasText: "Suspend anyway" }).click();
    await expect(box(page)).toContainText("Discard the text typed here?", { timeout: 20_000 });
    await box(page).locator(".buttons button", { hasText: "Discard" }).click();
    await expect(page.locator("#status")).toHaveText("Session 'Busy' suspended.", { timeout: 60_000 });
    await expect(page.locator("#sessions .lost")).toContainText("BusyB (started again)");
    await expect(page.locator("#sessions .lost")).not.toContainText("BusyA");
    // Resumed: BusyA and the first Terminal's shell exactly (the same processes, BusyA's text kept), BusyB started afresh,
    // and the second Terminal with a new shell below its screen as it was.
    await page.reload();
    const chooser = page.locator("#sessions.chooser");
    await expect(chooser.locator(".list li")).toHaveCount(1, { timeout: 60_000 });
    await chooser.locator('.buttons button[data-do="resume"]').click();
    await expect(chooser).toHaveCount(0, { timeout: 90_000 });
    await expect(busy("BusyA").locator('input[data-name="text"]')).toHaveValue("text of BusyA", { timeout: 30_000 });
    await expect(busy("BusyB").locator('input[data-name="text"]')).toHaveValue("", { timeout: 30_000 });
    const terminals = page.locator('.window[data-kind="terminal"]').filter({ has: page.locator(".title", { hasText: /^Terminal$/ }) });
    await expect(terminals).toHaveCount(2, { timeout: 30_000 });
    const again = terminals.filter({ hasText: `shell-${shell}` }), fresh = terminals.filter({ hasText: `loop-${looping}` });
    await expect(textOf(again)).toContainText(`shell-${shell}`, { timeout: 30_000 });
    await again.locator("textarea").focus();
    const [a, b] = pids.trim().split("\n");
    expect(await sh(page, again, "echo $$; pgrep -x BusyA")).toBe(`${shell}\n${a}\n`);
    expect(await sh(page, again, "pgrep -x BusyB")).not.toBe(`${b}\n`);
    await expect(textOf(fresh)).toContainText("while :; do :; done", { timeout: 30_000 });
    await fresh.locator("textarea").focus();
    expect(await sh(page, fresh, "echo $$")).not.toBe(`${looping}\n`);
  } finally {
    server.close();
  }
});

/** The development server's key for suspended sessions (`DEV_KEY` in packages/desktop/src/sessions.ts), and a file sealed and opened with it as the Wimp seals a session's parts. */
const devKey = () => crypto.subtle.importKey("raw", Buffer.from("b3NzeXMtZGV2ZWxvcG1lbnQta2V5LW5vdC1zZWNyZXQ", "base64url"), "AES-GCM", false, ["encrypt", "decrypt"]);
const sealDev = async (text: string, label: string) => {
  // (As 1.4 and later seal it: a part sealed as 1.3 sealed it is refused since 1.5, seal.ts's REFUSE_SEALED_1.)
  const iv = crypto.getRandomValues(new Uint8Array(12)), id = crypto.getRandomValues(new Uint8Array(16)), hex = Buffer.from(id).toString("hex");
  const shut = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(`OSSYS-SEALED 2\n${label}\n${hex}`) }, await devKey(), new TextEncoder().encode(text)));
  return Buffer.concat([Buffer.from("OSSYS-SEALED 2\n"), id, iv, shut]);
};
/** A part sealed as OSSys 1.4 seals it ("OSSYS-SEALED 2\n", its 16-byte id, a nonce; bound to the label and the id), or as before (1). */
const openDev = async (sealed: Uint8Array, label: string) => {
  const two = new TextDecoder().decode(sealed.subarray(0, 15)) === "OSSYS-SEALED 2\n", at = two ? 31 : 15;
  const id = Buffer.from(sealed.subarray(15, 31)).toString("hex");
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.slice(at, at + 12), additionalData: new TextEncoder().encode(two ? `OSSYS-SEALED 2\n${label}\n${id}` : label) }, await devKey(), sealed.slice(at + 12)));
};

/** What a suspended session keeps in the stand-in for Dropbox: every file of its directory. */
const keptBytes = (dropbox: FakeDropbox, name: string) =>
  [...dropbox.files].filter(([path]) => path.startsWith(`/!boot/snapshots/${name.toLowerCase()}/`)).reduce((n, [, f]) => n + f.data.length, 0);
/** A size as the Filer says it. */
const sizeText = (n: number) => (n >= 10 << 20 ? `${(n / (1 << 20)).toFixed(1)}M` : `${Math.ceil(n / 1024)}K`);

// The session the start resumes (Configure's Checkpointing, the stored option sessions.start, kept in Boot.json so that
// any browser knows it before the desktop): resumed without the chooser being shown; one no longer kept falls back to it.
test("a session chosen as the start's is resumed without the chooser, kept afterwards; one gone falls back to the chooser, saying why", async ({ page }) => {
  test.setTimeout(180_000);
  const dropbox = new FakeDropbox();
  const server = await dropbox.listen();
  try {
    const at = dropbox.url;
    await page.addInitScript((at) => localStorage.setItem("ossys-storage-dev", JSON.stringify({ appKey: "test-key", authorize: `${at}/oauth2/authorize`, api: at, content: at, home: "dropbox" })), at);
    // (Whether the chooser's list was ever shown.)
    await page.addInitScript(() => new MutationObserver(() => { if (document.querySelector("#sessions .list")) (window as unknown as { listed: boolean }).listed = true; }).observe(document, { subtree: true, childList: true }));
    // A session kept (its files: /tmp/marker), and a browser's Choices that chose it.
    dropbox.touch("/!Boot/snapshots/Mine/session.json", JSON.stringify({ format: 2, name: "Mine", time: Date.UTC(2026, 11, 14, 9, 30), tasks: [], resume: [] }));
    dropbox.touch("/!Boot/snapshots/Mine/files", await sealDev("OSSYS-FILES 1\nv 4\n/tmpf 644 0 0 6 6 0\nmarker@0 6\nhello\n@-\ne\n", "Mine/files"));
    dropbox.touch("/!Boot/snapshots/Mine/processes", "x".repeat(40_000));
    dropbox.touch("/!Boot/Choices/Boot.json", JSON.stringify({ "sessions.start": "resume Mine" }));
    await boot(page);
    const connect = page.locator(".window.ask-open");
    await expect(connect).toContainText("Connect this browser to it?", { timeout: 30_000 });
    const popup = page.waitForEvent("popup");
    await connect.locator("button", { hasText: "Connect" }).click();
    await popup;
    await expect.poll(() => dropbox.text("/!Boot/snapshots/Mine/taken") ?? "", { timeout: 30_000 }).toMatch(/^\d+ [0-9a-f]{32}\n$/);
    const chooser = page.locator("#sessions.chooser");
    await expect(chooser).toHaveCount(0, { timeout: 60_000 });
    const term = await openTerminal(page);
    expect(await sh(page, term, "cat /tmp/marker; python -c \"from ossys import wimp; print(wimp.get_option('system.session-name'))\"")).toBe("hello\nMine\n");
    expect(await page.evaluate(() => (window as unknown as { listed?: boolean }).listed ?? false)).toBe(false);
    // Kept after it is resumed (only the resume's marker goes), though sessions.keep is off.
    await expect.poll(() => dropbox.text("/!Boot/snapshots/Mine/taken") ?? null, { timeout: 30_000 }).toBeNull();
    expect(dropbox.text("/!Boot/snapshots/Mine/session.json")).toContain('"name":"Mine"');
    // A checkpoint given no name brings the session resumed up to date, and makes no "Automatic".
    const rev = () => dropbox.files.get("/!boot/snapshots/mine/session.json")?.rev;
    const was = rev();
    await sh(page, term, "filer session checkpoint");
    await expect.poll(rev, { timeout: 60_000 }).not.toBe(was);
    expect([...dropbox.files.keys()].some((path) => path.startsWith("/!boot/snapshots/automatic/"))).toBe(false);
    // A start whose session has gone: the chooser, saying why, with the sessions kept, each its whole size.
    await sh(page, term, "python -c \"from ossys import wimp; wimp.set_option('sessions.start', 'resume Gone')\"");
    await expect.poll(() => dropbox.text("/!Boot/Choices/Boot.json") ?? "", { timeout: 30_000 }).toContain('"sessions.start": "resume Gone"');
    await page.reload();
    await expect(chooser.locator(".list li")).toHaveCount(1, { timeout: 60_000 });
    await expect(chooser.locator(".error")).toHaveText("The session 'Gone', which the start resumes, was not resumed: it is no longer kept.");
    await expect(chooser.locator(".list li .about")).toHaveText(new RegExp(`^Suspended \\S+ \\d+ \\w+ \\d\\d:\\d\\d, ${sizeText(keptBytes(dropbox, "Mine"))}\\.$`));
  } finally {
    server.close();
  }
});

// A checkpoint (asked for at the Supervisor's prompt, no part of the session) the same as the last under its name
// writes nothing to /home; one after a file is written in /tmp, or after the session was deleted, is written.
test("a checkpoint the same as the last writes nothing; one after a change in /tmp, or after the session was deleted, is written", async ({ page }) => {
  test.setTimeout(180_000);
  const dropbox = new FakeDropbox();
  const server = await dropbox.listen();
  try {
    const at = dropbox.url;
    await page.addInitScript((at) => localStorage.setItem("ossys-storage-dev", JSON.stringify({ appKey: "test-key", authorize: `${at}/oauth2/authorize`, api: at, content: at, home: "dropbox" })), at);
    await boot(page);
    const connect = page.locator(".window.ask-open");
    await expect(connect).toContainText("Connect this browser to it?", { timeout: 30_000 });
    const popup = page.waitForEvent("popup");
    await connect.locator("button", { hasText: "Connect" }).click();
    await popup;
    await expect.poll(() => dropbox.text("/!Boot/Choices/Desktop.json") ?? null, { timeout: 30_000 }).toMatch(/^\{/);
    const term = await openTerminal(page);
    await sh(page, term, "echo one > /tmp/one");
    const revs = () => ["processes", "files", "session.json"].map((f) => dropbox.files.get(`/!boot/snapshots/t/${f}`)?.rev ?? "");
    const con = page.locator("#console-text");
    const supervisor = async (line: string) => { await page.keyboard.type(line); await page.keyboard.press("Enter"); };
    // (Each asked for from the console, after a click on the backdrop: something done since the last.)
    const checkpoint = async () => {
      await page.mouse.click(760, 340);
      await page.keyboard.press("F12");
      await expect(page.locator("body")).toHaveAttribute("data-view", "console");
      await supervisor("filer session checkpoint T");
    };
    const desktop = async () => { await page.keyboard.press("F12"); await expect(page.locator("body")).toHaveAttribute("data-view", "desktop"); };
    await checkpoint();
    await expect.poll(() => revs().every(Boolean), { timeout: 60_000 }).toBe(true);
    const first = revs();
    await desktop();
    // (What a keeping stored in Dropbox: each file of the session written since, by its revision.)
    const kept = () => new Map([...dropbox.files].filter(([k]) => k.startsWith("/!boot/snapshots/t/")).map(([k, f]) => [k, f.rev]));
    const since = (was: Map<string, unknown>) => [...kept()].filter(([k, rev]) => was.get(k) !== rev).map(([k]) => k.slice("/!boot/snapshots/t/".length)).sort();
    const before = kept();
    await checkpoint();
    await expect(async () => { await supervisor("services Filer"); await expect(con).toContainText("the checkpoint 'T' is as it was last kept", { timeout: 1000 }); }).toPass({ timeout: 60_000 });
    expect(revs()).toEqual(first);
    // (Nothing stored at all.)
    expect(since(before)).toEqual([]);
    await desktop();
    await term.locator(".content").click();
    await sh(page, term, "echo two > /tmp/two");
    await checkpoint();
    await expect.poll(() => revs()[1], { timeout: 60_000 }).not.toBe(first[1]);
    await expect.poll(() => revs()[2], { timeout: 60_000 }).not.toBe(first[2]);
    // A file written and the shell's few pages changed: the files, the details naming them, the table naming both and
    // session.json stored, and no pack (the shell's changed pages are in the table's tail).
    await expect.poll(() => since(before), { timeout: 30_000 }).toEqual(["details", "files", "processes", "session.json"]);
    await supervisor("filer session delete T");
    await expect.poll(() => revs().some(Boolean), { timeout: 30_000 }).toBe(false);
    await desktop();
    await checkpoint();
    await expect.poll(() => revs().every(Boolean), { timeout: 60_000 }).toBe(true);
  } finally {
    server.close();
  }
});

// A checkpoint written over the last, the tab lost while its files upload: the last is still there, whole, to resume.
test("a tab lost while a checkpoint is written over the last leaves the last whole, and it is offered at the next start", async ({ page }) => {
  test.setTimeout(180_000);
  const dropbox = new FakeDropbox();
  const server = await dropbox.listen();
  try {
    const at = dropbox.url;
    await page.addInitScript((at) => localStorage.setItem("ossys-storage-dev", JSON.stringify({ appKey: "test-key", authorize: `${at}/oauth2/authorize`, api: at, content: at, home: "dropbox" })), at);
    await boot(page);
    const connect = page.locator(".window.ask-open");
    await expect(connect).toContainText("Connect this browser to it?", { timeout: 30_000 });
    const popup = page.waitForEvent("popup");
    await connect.locator("button", { hasText: "Connect" }).click();
    await popup;
    await expect.poll(() => dropbox.text("/!Boot/Choices/Desktop.json") ?? null, { timeout: 30_000 }).toMatch(/^\{/);
    const term = await openTerminal(page);
    await sh(page, term, "echo one > /tmp/one");
    const dir = "/!boot/snapshots/t";
    const revs = () => ["processes", "files", "session.json"].map((f) => dropbox.files.get(`${dir}/${f}`)?.rev ?? "");
    await sh(page, term, "filer session checkpoint T");
    await expect.poll(() => revs().every(Boolean), { timeout: 60_000 }).toBe(true);
    const first = revs();
    expect([...dropbox.files.keys()].filter((k) => k.endsWith(".new"))).toEqual([]);
    // The next, after a change, never gets its files to Dropbox: the tab is lost meanwhile.
    dropbox.hold.add(`${dir}/files`).add(`${dir}/files.new`);
    await sh(page, term, "echo two > /tmp/two");
    await sh(page, term, "filer session checkpoint T");
    await expect.poll(() => dropbox.holding, { timeout: 60_000 }).toBe(1);
    // (Time for whatever else it does at Dropbox meanwhile to get there.)
    await page.waitForTimeout(5000);
    expect(revs()).toEqual(first);
    expect(dropbox.text(`${dir}/files`)).not.toContain("two");
    // And one lost once all of it was stored, as its old session.json went: the new one is put in place and offered.
    dropbox.touch("/!Boot/snapshots/Mid/session.json.new", JSON.stringify({ format: 2, name: "Mid", time: Date.UTC(2026, 11, 14, 9, 30), tasks: [], resume: [] }));
    dropbox.touch("/!Boot/snapshots/Mid/files.new", "OSSYS-FILES 1\ne\n");
    // Or with its files moved already and the old session.json still there (Dropbox is sent a delete after the moves): alike.
    dropbox.touch("/!Boot/snapshots/Part/session.json", JSON.stringify({ format: 2, name: "Part", time: Date.UTC(2026, 11, 14, 9, 20), tasks: [], resume: [] }));
    dropbox.touch("/!Boot/snapshots/Part/session.json.new", JSON.stringify({ format: 2, name: "Part", time: Date.UTC(2026, 11, 14, 9, 40), tasks: [], resume: [] }));
    dropbox.touch("/!Boot/snapshots/Part/files", "OSSYS-FILES 1\ne\n");
    await page.reload();
    const chooser = page.locator("#sessions.chooser");
    await expect(chooser.locator(".list li")).toHaveCount(3, { timeout: 60_000 });
    await expect(chooser.locator(".list")).toContainText("T");
    await expect(chooser.locator(".list")).toContainText("Mid");
    await expect.poll(() => dropbox.text("/!Boot/snapshots/Mid/files") ?? null, { timeout: 30_000 }).toBe("OSSYS-FILES 1\ne\n");
    await expect.poll(() => dropbox.text("/!Boot/snapshots/Part/session.json") ?? "", { timeout: 30_000 }).toContain(String(Date.UTC(2026, 11, 14, 9, 40)));
  } finally {
    server.close();
  }
});

test("windows have RISC OS furniture: back sends a window behind, toggle size fills the desktop and restores", async ({ page }) => {
  await boot(page);
  const first = await openTerminal(page);
  const second = await openTerminal(page);
  await expect(second).toHaveClass(/focused/);
  // Back: the second window goes behind the first, which takes the keyboard.
  await second.locator(".titlebar .back").click();
  await expect(first).toHaveClass(/focused/);
  expect(await sh(page, first, "echo front")).toBe("front\n");
  // Toggle size: the window fills the desktop, the shell sees the larger size, and it goes back.
  const before = (await first.boundingBox())!;
  await first.locator(".titlebar .toggle").click();
  const full = (await first.boundingBox())!;
  expect(full.x).toBe(0);
  expect(full.width).toBeGreaterThan(before.width + 300);
  const [rows, cols] = (await sh(page, first, "stty size")).trim().split(" ").map(Number);
  expect(rows).toBeGreaterThan(24);
  expect(cols).toBeGreaterThan(80);
  await first.locator(".titlebar .toggle").click();
  const back = (await first.boundingBox())!;
  expect(Math.round(back.x)).toBe(Math.round(before.x));
  expect(Math.abs(back.width - before.width)).toBeLessThan(12);
});

// ---- Safe shutdown, canvas windows, the pinboard, selections, typed saves ---------------------------

/** Drags from the middle of one element to a point. */
async function dragTo(page: Page, from: Locator, x: number, y: number, modifiers: ("Shift")[] = []) {
  const box = (await from.boundingBox())!;
  for (const m of modifiers) await page.keyboard.down(m);
  await page.mouse.move(box.x + box.width / 2, box.y + 18);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 15, box.y + 33, { steps: 3 });
  await page.mouse.move(x, y, { steps: 5 });
  await page.mouse.up();
  for (const m of modifiers) await page.keyboard.up(m);
}

test("Shutdown asks a program with unsaved work first, and goes ahead once it is discarded", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "!Edit").dblclick();
  await expect(editor(page).locator(".title")).toHaveText("Untitled", { timeout: 60_000 });
  await editor(page).locator("textarea").fill("not saved yet");
  await expect(editor(page).locator(".title")).toHaveText("* Untitled");
  const ossys = page.locator('#iconbar .icon[data-icon-name="OSSys"]');
  await ossys.click({ button: "right" });
  await page.locator('.menu .entry[data-text="Shutdown"]').click();
  await box(page).locator("button", { hasText: "Shutdown" }).click();
  // Edit objects, and says why. The desktop is still there.
  await expect(box(page).locator("p")).toHaveText("1 file modified");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await box(page).locator("button", { hasText: "Cancel" }).click();
  await expect(editor(page)).toHaveCount(1);
  // Asked again, and told to discard: Edit quits, and now Shutdown goes ahead.
  await ossys.click({ button: "right" });
  await page.locator('.menu .entry[data-text="Shutdown"]').click();
  await box(page).locator("button", { hasText: "Shutdown" }).click();
  await box(page).locator("button", { hasText: "Discard" }).click();
  await expect(editor(page)).toHaveCount(0);
  await ossys.click({ button: "right" });
  await page.locator('.menu .entry[data-text="Shutdown"]').click();
  await box(page).locator("button", { hasText: "Shutdown" }).click();
  await expect(page.locator("#status")).toHaveText("OSSys has shut down.");
});

test("a program draws in its own window: !Scribble follows the mouse and the keys, and its picture is kept", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "!Scribble").dblclick();
  const win = page.locator('.window[data-kind="canvas"]');
  await expect(win.locator(".title")).toHaveText("Scribble (k)", { timeout: 60_000 });
  await expect(page.locator('#iconbar-right .icon[data-icon-name="Scribble"]')).toBeVisible();
  const canvas = win.locator("canvas");
  /** The colour of one pixel of the canvas, as "r,g,b". */
  const pixel = (x: number, y: number) => canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });
  expect(await pixel(200, 150)).toBe("255,255,255");
  // Draw a line with the mouse: it is black where the pointer went.
  const at = (await canvas.boundingBox())!;
  await page.mouse.move(at.x + 100, at.y + 150);
  await page.mouse.down();
  await page.mouse.move(at.x + 300, at.y + 150, { steps: 10 });
  await page.mouse.up();
  await expect.poll(() => pixel(200, 150)).toBe("0,0,0");
  // A key changes the colour for what is drawn next.
  await page.keyboard.press("r");
  await expect(win.locator(".title")).toHaveText("Scribble (r)");
  await page.mouse.move(at.x + 100, at.y + 200);
  await page.mouse.down();
  await page.mouse.move(at.x + 300, at.y + 200, { steps: 10 });
  await page.mouse.up();
  await expect.poll(() => pixel(200, 200)).toBe("208,0,0");
  // The desktop keeps the picture: moving and resizing the window loses nothing.
  await moveBy(page, win, 120, 60);
  const grip = (await win.locator(".resize").boundingBox())!;
  await page.mouse.move(grip.x + 8, grip.y + 8);
  await page.mouse.down();
  await page.mouse.move(grip.x + 80, grip.y + 60, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => canvas.evaluate((c) => (c as HTMLCanvasElement).width)).toBeGreaterThan(450);
  expect(await pixel(200, 150)).toBe("0,0,0");
  expect(await pixel(200, 200)).toBe("208,0,0");
  // c clears; closing the window ends the program and takes its icon off the bar.
  await canvas.click({ position: { x: 20, y: 280 } });
  await page.keyboard.press("c");
  await expect.poll(() => pixel(200, 150)).toBe("255,255,255");
  // A task that comes to the bar later goes to the left of those there, which stay where they were.
  const scribble = page.locator('#iconbar-right .icon[data-icon-name="Scribble"]');
  const was = (await scribble.boundingBox())!.x;
  await item(viewer(page, "/apps"), "!Edit").dblclick();
  await expect(page.locator("#iconbar-right .icon span")).toHaveText(["Edit", "Scribble"], { timeout: 30_000 });
  expect((await scribble.boundingBox())!.x).toBe(was);
  // (Edit's new document and Apps' viewer, which now cover Scribble's window, closed first.)
  await page.locator('.window:has(.title:text-is("Untitled")) .close').click();
  await viewer(page, "/apps").locator(".close").click();
  await win.locator(".close").click();
  await expect(scribble).toHaveCount(0);
});

test.describe("on a dense screen", () => {
  test.use({ deviceScaleFactor: 2 });
  test("a canvas drawn by commands, and an applet, have two pixels to each of the desktop's: drawn where they were, sharp", async ({ page }) => {
    test.setTimeout(120_000);
    await boot(page);
    // (Classic's bar has one applet, Volume.)
    const applet = () => page.evaluate(() => {
      const c = document.querySelector<HTMLCanvasElement>("#iconbar .applet canvas");
      return c ? [c.width, 2 * c.clientWidth, c.height, 2 * c.clientHeight].join() : "";
    });
    // (The applet is a program the desktop starts after it is shown: beside other tests its canvas may come seconds later.)
    await expect.poll(applet, { timeout: 30_000 }).toMatch(/^([1-9]\d*),\1,([1-9]\d*),\2$/);
    await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
    await item(viewer(page, "/apps"), "!Scribble").dblclick();
    const win = page.locator('.window[data-kind="canvas"]');
    await expect(win.locator(".title")).toHaveText("Scribble (k)", { timeout: 60_000 });
    const canvas = win.locator("canvas");
    const size = await canvas.evaluate((c) => [(c as HTMLCanvasElement).width, (c as HTMLCanvasElement).height, c.clientWidth, c.clientHeight]);
    expect([size[0], size[1]]).toEqual([2 * size[2]!, 2 * size[3]!]);
    // A line drawn along y = 150 (the desktop's pixels, 4 wide) is at 300 in the canvas's, 8 wide: black there, white 10 below.
    const pixel = (x: number, y: number) => canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });
    const at = (await canvas.boundingBox())!;
    await page.mouse.move(at.x + 100, at.y + 150);
    await page.mouse.down();
    await page.mouse.move(at.x + 300, at.y + 150, { steps: 10 });
    await page.mouse.up();
    await expect.poll(() => pixel(400, 300)).toBe("0,0,0");
    expect(await pixel(400, 303)).toBe("0,0,0");
    expect(await pixel(400, 310)).toBe("255,255,255");
    await win.locator(".close").click();
  });
});

test("a surface window scaled to fit keeps its size, shows the picture larger, and maps a click back", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  await sh(page, term, "FIT=1 /bin/posix/surfacetest > /tmp/fit.log 2>&1 &");
  const win = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator('.title:text-is("Surface")') });
  await expect(win).toBeVisible({ timeout: 30_000 });
  const canvas = win.locator("canvas");
  await expect(win).toHaveClass(/fit/);
  await expect(win.locator(".vbar")).toBeHidden();
  await expect(win.locator(".hbar")).toBeHidden();
  const grip = (await win.locator(".resize").boundingBox())!;
  await page.mouse.move(grip.x + 8, grip.y + 8);
  await page.mouse.down();
  await page.mouse.move(grip.x + 168, grip.y + 128, { steps: 4 });
  await page.mouse.up();
  // The canvas keeps its 160 by 120; it is shown wider (its shape kept, centred, the bars black).
  await expect.poll(() => canvas.evaluate((c) => c.clientWidth)).toBeGreaterThan(200);
  const sizes = await canvas.evaluate((c) => [(c as HTMLCanvasElement).width, (c as HTMLCanvasElement).height, c.clientWidth, c.clientHeight, getComputedStyle(c).imageRendering] as [number, number, number, number, string]);
  expect(sizes.slice(0, 2)).toEqual([160, 120]);
  expect(Math.abs(sizes[2] / sizes[3] - 4 / 3)).toBeLessThan(0.02);
  expect(sizes[4]).toBe("pixelated");
  // A click in the middle of the picture reaches the program at the middle of the surface.
  const at = (await canvas.boundingBox())!;
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  await page.mouse.click(at.x + at.width / 4, at.y + at.height / 4);
  await win.locator(".close").click();
  await term.locator(".titlebar .title").click();
  let log = "";
  await expect.poll(async () => (log = await sh(page, term, "cat /tmp/fit.log"))).toContain("raw window-closed");
  expect(log).not.toContain("raw resized");
  expect(log).toMatch(/raw pointer-down button=1 clicks=1 x=(79|80|81) y=(59|60|61) /);
  expect(log).toMatch(/raw pointer-down button=1 clicks=1 x=(39|40|41) y=(29|30|31) /);
  // Desktop 0.40.0: a picture of 320 by 200 shown 4 to 3, smoothed. Its new size leaves the window alone (160 by 120
  // still), and a click reaches the program in the picture's own pixels, across and down each by its own scale.
  await sh(page, term, "FIT=shape /bin/posix/surfacetest > /tmp/fit.log 2>&1 &");
  await expect(win).toHaveClass(/smooth/, { timeout: 30_000 });
  // (Where the picture should stand in the window's contents, and where it does.)
  const stands = () => canvas.evaluate((c) => {
    const room = c.parentElement!, k = Math.min(room.clientWidth / 4, room.clientHeight / 3), w = Math.round(4 * k), h = Math.round(3 * k);
    const box = c.getBoundingClientRect(), from = room.getBoundingClientRect();
    return { size: [(c as HTMLCanvasElement).width, (c as HTMLCanvasElement).height], room: [room.clientWidth, room.clientHeight], want: [Math.floor((room.clientWidth - w) / 2), Math.floor((room.clientHeight - h) / 2), w, h], got: [box.left - from.left, box.top - from.top, box.width, box.height], look: getComputedStyle(c).imageRendering };
  });
  await expect.poll(async () => (await stands()).size).toEqual([320, 200]);
  const before = await stands();
  expect([before.size, before.look, before.got]).toEqual([[320, 200], "auto", before.want]);
  const corner = (await win.locator(".resize").boundingBox())!;
  await page.mouse.move(corner.x + 8, corner.y + 8);
  await page.mouse.down();
  await page.mouse.move(corner.x + 408, corner.y + 188, { steps: 4 });
  await page.mouse.up();
  // (The window is wider than 4 to 3 now: the picture as tall as it, with a bar at each side.)
  await expect.poll(async () => (await stands()).room[0]).toBeGreaterThan(before.room[0]! + 300);
  const after = await stands();
  expect([after.size, after.got, after.got[0]! > 20, Math.abs(after.got[2]! / after.got[3]! - 4 / 3) < 0.01]).toEqual([[320, 200], after.want, true, true]);
  const now = (await canvas.boundingBox())!;
  await page.mouse.click(now.x + now.width / 2, now.y + now.height / 2);
  await page.mouse.click(now.x + now.width / 4, now.y + (now.height * 3) / 4);
  await page.mouse.click(now.x - 40, now.y + 10);
  await win.locator(".close").click();
  await term.locator(".titlebar .title").click();
  await expect.poll(async () => (log = await sh(page, term, "cat /tmp/fit.log"))).toContain("raw window-closed");
  expect(log).toContain("shape 1");
  expect(log).not.toContain("raw resized");
  expect(log.match(/raw pointer-down/g)).toHaveLength(2);
  expect(log).toMatch(/raw pointer-down button=1 clicks=1 x=(159|160|161) y=(99|100|101) /);
  expect(log).toMatch(/raw pointer-down button=1 clicks=1 x=(79|80|81) y=(149|150|151) /);
});

test("a program shows pixels in a window and takes raw input; an ordinary canvas hears what it always did", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  await sh(page, term, "/bin/posix/surfacetest > /tmp/surface.log 2>&1 &");
  const raw = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator('.title:text-is("Surface")') });
  const plain = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator('.title:text-is("Plain")') });
  await expect(raw).toBeVisible({ timeout: 30_000 });
  const canvas = raw.locator("canvas");
  const pixel = (x: number, y: number) => canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });
  // The picture the program presented (given blue first): red x, green y, blue 128.
  await expect.poll(() => pixel(10, 20)).toBe("10,20,128");
  expect(await pixel(150, 100)).toBe("150,100,128");
  expect(await pixel(100, 30)).toBe("100,30,128");
  // The user makes it bigger: the program makes a surface of the new size, and it is shown.
  const grip = (await raw.locator(".resize").boundingBox())!;
  await page.mouse.move(grip.x + 8, grip.y + 8);
  await page.mouse.down();
  await page.mouse.move(grip.x + 108, grip.y + 68, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => canvas.evaluate((c) => (c as HTMLCanvasElement).width)).toBeGreaterThan(220);
  await expect.poll(() => pixel(220, 140)).toBe("220,140,128");
  // Keys: real downs and ups with codes and modifiers, a modifier alone, text apart from keys.
  const at = (await canvas.boundingBox())!;
  await page.mouse.click(at.x + 30, at.y + 30);
  await page.keyboard.down("Shift");
  await page.keyboard.press("KeyA");
  await page.keyboard.up("Shift");
  await page.keyboard.press("Control");
  // The pointer: moving with no button, a right-button drag that leaves the window, the middle button, the wheel.
  await page.mouse.move(at.x + 40, at.y + 40);
  await page.mouse.move(at.x + 50, at.y + 45);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(at.x + at.width + 30, at.y + 50, { steps: 3 });
  await page.mouse.up({ button: "right" });
  await page.mouse.click(at.x + 60, at.y + 60, { button: "middle" });
  await page.mouse.move(at.x + 70, at.y + 70);
  await page.mouse.wheel(0, 100);
  // The plain canvas: today's events, and nothing more.
  const plainAt = (await plain.locator("canvas").boundingBox())!;
  await page.mouse.move(plainAt.x + 10, plainAt.y + 10);
  await page.mouse.move(plainAt.x + 20, plainAt.y + 12);
  await page.mouse.click(plainAt.x + 20, plainAt.y + 12);
  await page.keyboard.press("q");
  // Closing the window ends the program; what it heard is in its log.
  await raw.locator(".titlebar .title").click();
  await raw.locator(".close").click();
  await expect(raw).toHaveCount(0);
  await term.locator(".titlebar .title").click();
  let log = "";
  await expect.poll(async () => (log = await sh(page, term, "cat /tmp/surface.log"))).toContain("raw window-closed");
  const lines = log.split("\n");
  expect(lines[0]).toBe("surface 160x120 taken=1 state=3");
  expect(log).toMatch(/raw resized (\d+)x(\d+)\nsurface \1x\2 taken=1 state=3/);
  const after = (s: string) => lines.slice(lines.findIndex((l) => l.includes(s)));
  const keys = after("raw key-down code=ShiftLeft").filter((l) => /raw key-|raw text/.test(l));
  expect(keys.slice(0, 6)).toEqual([
    "raw key-down code=ShiftLeft key=Shift loc=1 mods=1 repeat=0",
    "raw key-down code=KeyA key=A loc=0 mods=1 repeat=0",
    "raw text-input text=A",
    "raw key-up code=KeyA key=A loc=0 mods=1 repeat=0",
    "raw key-up code=ShiftLeft key=Shift loc=1 mods=0 repeat=0",
    "raw key-down code=ControlLeft key=Control loc=1 mods=2 repeat=0",
  ]);
  // A move with no button, then the right button (3) down, moves outside the window while held (captured), and up.
  expect(log).toMatch(/raw pointer-move button=0 clicks=-1 x=50 y=45 buttons=0 /);
  expect(log).toMatch(/raw pointer-down button=3 clicks=1 x=50 y=45 buttons=4 mods=0\n(raw pointer-move .*buttons=4 .*\n)+raw pointer-up button=3 clicks=-1 x=\d{3} y=50 buttons=0/);
  expect(log).toMatch(/raw pointer-down button=2 clicks=1 x=60 y=60 buttons=2 mods=0\nraw pointer-up button=2/);
  expect(log).toMatch(/raw wheel x=70 y=70 dx=0\.00 dy=-1\.00/);
  // The plain canvas heard a press, a release and a key-press, as before: no movement without a button, no key-ups.
  // (Focus when it opened, and again when it was clicked.)
  expect(lines.filter((l) => l.startsWith("plain"))).toEqual([
    "plain window-focus",
    "plain window-focus",
    "plain pointer-down button=1 clicks=1 x=20 y=12 buttons=0 mods=0",
    "plain pointer-up button=1 clicks=-1 x=20 y=12 buttons=0 mods=0",
    "plain key-press text=q",
  ]);
});

test("OpenGL ES on WebGL 2 in the program's own worker: EGL and SDL draw, read back and resize", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const webgl2 = await page.evaluate(() => { try { return !!new OffscreenCanvas(1, 1).getContext("webgl2"); } catch { return false; } });
  test.skip(!webgl2, "no WebGL 2 in this browser here (headless Firefox finds Mesa's GL only through an X display, as scripts/setup-dev.sh says)");
  const term = await openTerminal(page);
  const windowOf = (title: string) => page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(`.title:text-is("${title}")`) });
  const pixelOf = (win: Locator) => (x: number, y: number) => win.locator("canvas").evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });
  // EGL and GL ES 2.0 by hand: a red triangle on dark blue, read back by the program and shown by the page.
  await sh(page, term, "/bin/posix/gltest > /tmp/gl.log 2>&1 &");
  const gl = windowOf("GL test");
  await expect(gl).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => pixelOf(gl)(100, 80)).toBe("255,0,0");
  expect(await pixelOf(gl)(3, 3)).toMatch(/^2[56],5[01],10[12]$/);
  await gl.locator(".close").click();
  await term.locator(".titlebar .title").click();
  expect(await sh(page, term, "cat /tmp/gl.log")).toMatch(/gl OpenGL ES 2\.0 OSSys \(WebGL 2\.0\) \| OpenGL ES GLSL ES 1\.00 \| OSSys\ngl center=255,0,0 corner=2[56],5[01],10[12] error=0x0/);
  // SDL_GL_*, with a client-side vertex array and indices: a yellow square on green; resized by the user, the drawing buffer follows.
  await sh(page, term, "/bin/posix/sdl2-gl > /tmp/sdlgl.log 2>&1 &");
  const sdl = windowOf("SDL GL");
  await expect(sdl).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => pixelOf(sdl)(80, 60)).toBe("255,255,0");
  expect(await pixelOf(sdl)(2, 2)).toBe("0,153,51");
  const grip = (await sdl.locator(".resize").boundingBox())!;
  await page.mouse.move(grip.x + 8, grip.y + 8);
  await page.mouse.down();
  await page.mouse.move(grip.x + 88, grip.y + 48, { steps: 4 });
  await page.mouse.up();
  const width = await sdl.locator("canvas").evaluate((c) => (c as HTMLCanvasElement).width);
  expect(width).toBeGreaterThan(200);
  // (The square's corner, a quarter of the way in, moves with the new size.)
  await expect.poll(() => pixelOf(sdl)(Math.floor(width / 4) + 3, 50)).toBe("255,255,0");
  await sdl.locator(".close").click();
  await expect(sdl).toHaveCount(0);
  await term.locator(".titlebar .title").click();
  const log = await sh(page, term, "cat /tmp/sdlgl.log");
  expect(log).toContain("sdlgl center=255,255,0 corner=0,153,51 error=0x0");
  expect(log).toMatch(/sdlgl resized (\d+)x(\d+) drawable \1x\2/);
});

// (In a Chromium of its own, whose flags give it a graphics card imitated in software, SwiftShader: headless it has none otherwise.)
test("WebGPU: a program computes on the graphics card and reads it back, where the user lets it", async ({ browserName, playwright, baseURL }, info) => {
  test.skip(browserName !== "chromium", "Playwright's Firefox has no graphics card here, and no flag for one in software");
  test.setTimeout(120_000);
  const browser = await playwright.chromium.launch({ channel: "chromium", args: ["--use-webgpu-adapter=swiftshader", "--enable-features=Vulkan", "--use-vulkan=swiftshader", "--enable-unsafe-webgpu"] });
  try {
    const page = await (await browser.newContext({ baseURL: baseURL!, storageState: info.project.use.storageState! })).newPage();
    await boot(page);
    const adapter = await page.evaluate(async () => !!(await (navigator as Partial<Navigator>).gpu?.requestAdapter()));
    test.skip(!adapter, "this Chromium has no WebGPU adapter even in software");
    const term = await openTerminal(page);
    // As shipped the tick is off, and the program is told so, in words.
    expect(await sh(page, term, "webgpuinfo")).toMatch(/^none: programs may not use the graphics card for computing: the tick/);
    await sh(page, term, `python -c "from ossys import wimp; wimp.set_option('compute.graphics-card', 'on')"`);
    // An imitation is refused but where a test asks for it.
    expect(await sh(page, term, "webgpuinfo")).toContain("only a graphics card imitated in software");
    const said = await sh(page, term, "OSSYS_WEBGPU_SOFTWARE=1 WEBGPUINFO_ERRORS=1 webgpuinfo --test 2>/dev/null", 60_000);
    expect(said).toMatch(/4096 bytes there and back: .* 0 wrong/);
    expect(said).toContain("two threads at once: 0 and 0 wrong");
    expect(said).toContain("more than it may have: refused");
    expect(said).toContain("after the device is destroyed: not read");
    expect(said).toMatch(/passed\s*$/);
  } finally { await browser.close(); }
});

test("an SDL program draws on the desktop through a pixel surface and hears real keys and buttons", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  await sh(page, term, "/bin/posix/sdl2-wimp > /tmp/sdl.log 2>&1 &");
  const win = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator('.title:text-is("SDL on the Wimp")') });
  await expect(win).toBeVisible({ timeout: 30_000 });
  const canvas = win.locator("canvas");
  const pixel = (x: number, y: number) => canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });
  // SDL's software renderer: navy, with an orange square at 5,5.
  await expect.poll(() => pixel(7, 7)).toBe("255,128,0");
  expect(await pixel(0, 0)).toBe("0,0,128");
  expect(await pixel(39, 29)).toBe("0,0,128");
  const at = (await canvas.boundingBox())!;
  await page.mouse.click(at.x + 3, at.y + 4);
  await page.keyboard.press("a");
  await page.keyboard.press("Control+s");
  await page.mouse.click(at.x + 6, at.y + 8, { button: "right" });
  // Relative mode (R in the program) is pointer lock, which the browser gives at the next press in the window: then
  // the movements themselves arrive. The browser's Escape (here exitPointerLock: a test's keys do not reach the
  // browser's own) lets the pointer go while the program stays relative; the press that locks it again is not passed
  // on. Leaving relative mode lets it go.
  const locked = () => page.evaluate(() => document.pointerLockElement?.tagName ?? "");
  await page.keyboard.press("r");
  await page.mouse.click(at.x + 20, at.y + 15);
  await expect.poll(locked).toBe("CANVAS");
  await page.mouse.move(at.x + 30, at.y + 20, { steps: 2 });
  await page.waitForTimeout(300);
  await page.evaluate(() => document.exitPointerLock());
  await expect.poll(locked).toBe("");
  await page.mouse.click(at.x + 20, at.y + 15, { button: "middle" });
  await expect.poll(locked).toBe("CANVAS");
  await page.keyboard.press("r");
  await expect.poll(locked).toBe("");
  await win.locator(".close").click();
  await term.locator(".titlebar .title").click();
  let log = "";
  await expect.poll(async () => (log = await sh(page, term, "cat /tmp/sdl.log"))).toContain("PASS");
  expect(log).toMatch(/relative on 0\n[^]*moved -?[1-9]\d*,-?[1-9]\d*\n[^]*relative off 0\n/);
  expect(log).not.toContain("press 2");
  const heard = log.split("\n").filter((l) => !l.startsWith("motion") && !l.startsWith("moved"));
  expect(heard).toEqual(expect.arrayContaining(["press 1 x1", "release 1 x1", "down A", "text a", "up A", "down Left Ctrl +ctrl", "down S +ctrl", "up S +ctrl", "up Left Ctrl", "press 3 x1", "release 3 x1", "close", "quit", "PASS"]));
  // In that order.
  const order = ["press 1 x1", "down A", "text a", "up A", "down Left Ctrl +ctrl", "down S +ctrl", "press 3 x1", "close", "quit"].map((l) => heard.indexOf(l));
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

test("Filer: select several, delete them, move with Shift, full info, Info, and the pinboard", async ({ page }) => {
  await boot(page);
  const term = await openTerminal(page);
  expect(await sh(page, term, "mkdir docs; for n in a b c; do echo $n > $n.txt; done")).toBe("");
  await term.locator(".close").click();
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  await expect(home.locator(".window-text")).toHaveText("docs\na.txt\nb.txt\nc.txt");
  // Shift-drag a file onto a directory: it moves there.
  const docs = (await item(home, "docs").boundingBox())!;
  await dragTo(page, item(home, "c.txt"), docs.x + docs.width / 2, docs.y + 20, ["Shift"]);
  await expect(home.locator(".window-text")).toHaveText("docs\na.txt\nb.txt");
  // Full info shows sizes; Info describes one file.
  await menu(page, home.locator(".content"), ["Display", "Full info"]);
  await expect(home.locator(".content")).toHaveAttribute("data-layout", "full");
  await expect(item(home, "a.txt").locator("small")).toHaveText(/^ +2B {2}\d{4}-\d\d-\d\d \d\d:\d\d$/);
  // The menu is the RISC OS Filer's: Info leads to a box about the file.
  await item(home, "a.txt").click({ button: "right" });
  await expect(page.locator(".menu > .entry")).toHaveText([/^Display/, /^File 'a\.txt'/, /^Select all/, /^Clear selection/, /^Copy/, /^Cut/, /^Paste/, /^Options/, /^Find/, /^New file/, /^New directory/, /^Upload/, "Mount...", "Open parent", /^Open terminal here/, /^Refresh/]);
  await page.locator(`.menu > .entry[data-text="File 'a.txt'"]`).hover();
  await page.locator('.menu .entry[data-text="Info"]').hover();
  await expect(page.locator(".menu-info p")).toHaveText(["About this object", "Name: a.txt", "Type: Text", "Size: 2 bytes", "Access: unprotected, public", "Permissions: rw-r--r-- (644)", "Owner: user", "Group: user", /^Changed: \d{4}-/]);
  await home.locator(".titlebar .title").click();
  await expect(page.locator(".menu")).toHaveCount(0);
  await menu(page, home.locator(".content"), ["Display", "Large icons"]);
  await expect(home.locator(".content")).toHaveAttribute("data-layout", "large");
  // Pin a file to the backdrop: it stays there, and a double-click opens what it stands for.
  const size = page.viewportSize()!;
  await dragTo(page, item(home, "docs"), size.width - 200, size.height - 220);
  const pinned = page.locator("#pinboard .item");
  await expect(pinned.locator("span")).toHaveText(["docs"]);
  await pinned.first().dblclick();
  await expect(viewer(page, "/home/docs").locator(".window-text")).toHaveText("c.txt");
  await viewer(page, "/home/docs").locator(".close").click();
  await pinned.first().click({ button: "right" });
  await page.locator('.menu .entry[data-text="Remove from pinboard"]').click();
  await expect(pinned).toHaveCount(0);
  // Ctrl-click adds to the selection; the menu then deletes all of it.
  await item(home, "a.txt").click();
  await item(home, "b.txt").click({ modifiers: ["Control"] });
  await expect(home.locator(".item.selected")).toHaveCount(2);
  await menu(page, item(home, "b.txt"), ["Selection", "Delete"]);
  await expect(home.locator(".window-text")).toHaveText("docs");
  // Select all, from the menu, selects everything in the viewer.
  await menu(page, home.locator(".content"), "Select all");
  await expect(home.locator(".item.selected")).toHaveCount(1);
});

test("a save box saves to a typed path with OK, without a directory window", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  await page.keyboard.type("edit &");
  await page.keyboard.press("Enter");
  await expect(editor(page).locator(".title")).toHaveText("Untitled", { timeout: 60_000 });
  await editor(page).locator("textarea").fill("typed path\n");
  await editor(page).locator("textarea").click({ button: "right" });
  await page.locator('.menu .entry[data-text="Save as"]').hover();
  const save = page.locator('.window[data-kind="save"], .menu-save:visible');
  // A bare name has nowhere to go for a new document.
  await save.locator("button", { hasText: "OK" }).click();
  await expect(box(page).locator("p")).toHaveText(/^To save, drag the icon to a directory window/);
  await box(page).locator("button", { hasText: "OK" }).click();
  await editor(page).locator("textarea").click({ button: "right" });
  await page.locator('.menu .entry[data-text="Save as"]').hover();
  await save.locator("input").fill("/home/typed.txt");
  await save.locator("input").press("Enter");
  await expect(save).toHaveCount(0);
  await expect(editor(page).locator(".title")).toHaveText("/home/typed.txt");
  // Once it has a home, a bare name is saved beside it.
  await editor(page).locator("textarea").click({ button: "right" });
  await page.locator('.menu .entry[data-text="Save as"]').hover();
  await save.locator("input").fill("copy.txt");
  await save.locator("button", { hasText: "OK" }).click();
  await expect(editor(page).locator(".title")).toHaveText("/home/copy.txt");
  await term.locator(".titlebar .title").click({ position: { x: 20, y: 10 } });
  await expect(term).toHaveClass(/focused/);
  expect(await sh(page, term, "cat typed.txt copy.txt")).toBe("typed path\ntyped path\n");
});

test("Shift-double-click opens any file in Edit; one it cannot open is explained, not ignored", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  await openRoot(page);
  await item(viewer(page, "/"), "bin").dblclick({ modifiers: ["Shift"] });
  const bin = viewer(page, "/bin");
  await expect(item(bin, "pysh")).toBeVisible();
  // A small script opens as text, starting Edit.
  await item(bin, "pysh").dblclick({ modifiers: ["Shift"] });
  await expect(editor(page).locator(".title")).toHaveText("/bin/pysh", { timeout: 60_000 });
  await expect(editor(page).locator("textarea")).toHaveValue(/^#!\/bin\/python/);
  // A large program does not fit in an editor window: Edit says so.
  await moveBy(page, editor(page), 500, 250);
  await item(bin, "bash").dblclick({ modifiers: ["Shift"] });
  await expect(box(page).locator("p")).toHaveText(/^Could not open '\/bin\/bash': it is too large to edit \(\d+K; the most is 512K\)\.$/);
  await box(page).locator("button", { hasText: "OK" }).click();
  await expect(editor(page)).toHaveCount(1);
});

test("supervisor in a Terminal window gives the * prompt in that window, not on the system console", async ({ page }) => {
  await boot(page);
  const term = await openTerminal(page);
  const before = (await page.locator("#console-text").textContent()) ?? "";
  await page.keyboard.type("supervisor");
  await page.keyboard.press("Enter");
  await expect(textOf(term)).toHaveText(/supervisor\nOSSys v[0-9.]+(_\d+)? supervisor\n\n\*$/);
  await page.keyboard.type("mounts");
  await page.keyboard.press("Enter");
  await expect(textOf(term)).toHaveText(/\/home {14}ramfs {10}MemFS\n[^]*\*$/);
  // A program run from that prompt uses the window too.
  await page.keyboard.type("hello");
  await page.keyboard.press("Enter");
  await expect(textOf(term)).toHaveText(/Hello from OSSys!\n\*$/);
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await expect(textOf(term)).toHaveText(/\*exit\n[^\n]*\$ $/);
  expect(await sh(page, term, "echo back in bash")).toBe("back in bash\n");
  // Nothing went to the system console.
  expect(await page.locator("#console-text").textContent()).toBe(before);
});

test("icons are sprites from files: the system's set, which has the bundled applications' icons, and a game's own, loaded by its !Boot", async ({ page }) => {
  await boot(page);
  /** Whether the picture for a sprite name came from the pool (a loaded file), and has loaded. */
  const drawn = (name: string) => page.locator(`img.sprite[data-sprite-name="${name}"]`).first().evaluate((img) => {
    const i = img as HTMLImageElement;
    return i.src.startsWith("blob:") && i.complete && i.naturalWidth > 0;
  });
  // The icon bar's sprites come from /sys/sprites.
  for (const name of ["harddisc", "apps", "terminal", "switcher"]) await expect.poll(() => drawn(name)).toBe(true);
  // An application's sprite is named after it: the bundled applications' are in the system's set.
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  const apps = viewer(page, "/apps");
  await expect(item(apps, "!Edit")).toHaveAttribute("data-sprite", "!edit");
  await expect.poll(() => drawn("!edit")).toBe(true);
  await expect.poll(() => drawn("!scribble")).toBe(true);
  const edit = await page.locator('img.sprite[data-sprite-name="!edit"]').first().getAttribute("src");
  const scribble = await page.locator('img.sprite[data-sprite-name="!scribble"]').first().getAttribute("src");
  expect(edit).not.toBe(scribble);
  // File types have sprites too; a type nobody drew falls back to the general file.
  await item(apps, "!Edit").dblclick({ modifiers: ["Shift"] });
  const inside = viewer(page, "/apps/!Edit");
  await expect(item(inside, "!RunImage")).toHaveAttribute("data-sprite", "file_binary");
  await expect.poll(() => drawn("file_binary")).toBe(true);
  await expect(item(inside, "!Run")).toHaveAttribute("data-sprite", "file_obey");
  await expect(item(inside, "!Boot")).toHaveAttribute("data-sprite", "file_obey");
  // A double-click on !Boot acts on it (plain filer lines: nothing is started); it is not opened as text.
  await item(inside, "!Boot").dblclick();
  await page.waitForTimeout(800);
  await expect(page.locator(".window .title", { hasText: "!Boot" })).toHaveCount(0);
  // A game brings its own (its !Boot's `filer sprites`), and its !Sprites has a picture of its own.
  await apps.locator(".titlebar .title").click();
  await item(apps, "Games").dblclick();
  const games = viewer(page, "/apps/Games");
  await expect(item(games, "!Patience")).toHaveAttribute("data-sprite", "!patience");
  await expect.poll(() => drawn("!patience")).toBe(true);
  await item(games, "!Patience").dblclick({ modifiers: ["Shift"] });
  await expect(item(viewer(page, "/apps/Games/!Patience"), "!Sprites")).toHaveAttribute("data-sprite", "directory_sprites");
});

// ---- Phase 1 conventions: furniture, menus, boxes, keys -------------------------------------------

test("iconise puts a window on the backdrop; a double-click on its icon brings it back", async ({ page }) => {
  await boot(page);
  const term = await openTerminal(page);
  expect(await sh(page, term, "kept=here")).toBe("");
  await term.locator(".titlebar .iconise").click();
  await expect(term).toBeHidden();
  const icon = page.locator("#windows .iconised");
  await expect(icon.locator("span")).toHaveText("Terminal");
  // The program in it carries on; the window comes back as it was.
  await icon.dblclick();
  await expect(icon).toHaveCount(0);
  await expect(term).toBeVisible();
  await expect(term).toHaveClass(/focused/);
  expect(await sh(page, term, "echo $kept")).toBe("here\n");
});

test("the window switcher: Ctrl-` swaps to the window before, held it lists windows by use, Shift goes back, Escape cancels; it restores; it lists the workspace shown alone; the task manager brings a task's windows to front", async ({ page }) => {
  test.setTimeout(90_000);
  await page.addInitScript(() => { if (!sessionStorage.getItem("set")) { localStorage.setItem("ossys-options", JSON.stringify([["desktop.workspaces", "2"]])); sessionStorage.setItem("set", "1"); } });
  await boot(page);
  const a = await openTerminal(page), b = await openTerminal(page), c = await openTerminal(page);
  const [ia, ib, ic] = await Promise.all([a, b, c].map((w) => w.getAttribute("data-window")));
  const switcher = page.locator("#switcher");
  const order = () => switcher.locator(".switch-row").evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.window));
  await expect(c).toHaveClass(/focused/);
  // A quick press and release swaps to the window used before, and back.
  const swap = async () => { await page.keyboard.down("Control"); await page.keyboard.press("Backquote"); await page.keyboard.up("Control"); };
  await swap();
  await expect(b).toHaveClass(/focused/);
  await swap();
  await expect(c).toHaveClass(/focused/);
  await expect(switcher).toHaveCount(0);
  // Held, it lists the windows most recently used first, the next one chosen; each press moves on, Shift back; Escape keeps where we were.
  await page.keyboard.down("Control");
  await page.keyboard.press("Backquote");
  await expect(switcher).toBeVisible();
  expect(await order()).toEqual([ic, ib, ia]);
  await expect(switcher.locator(".switch-row.chosen")).toHaveAttribute("data-window", ib!);
  await expect(switcher.locator(".switch-row").first().locator(".switch-task")).toHaveText("Terminal");
  await page.keyboard.press("Backquote");
  await expect(switcher.locator(".switch-row.chosen")).toHaveAttribute("data-window", ia!);
  await page.keyboard.press("Shift+Backquote");
  await expect(switcher.locator(".switch-row.chosen")).toHaveAttribute("data-window", ib!);
  await page.keyboard.press("Escape");
  await expect(switcher).toHaveCount(0);
  await page.keyboard.up("Control");
  await expect(c).toHaveClass(/focused/);
  // An iconised window goes last, and chosen comes back (with no window having the keyboard, the first press chooses the one used last).
  await a.locator(".titlebar .iconise").click();
  await expect(a).toBeHidden();
  await page.keyboard.down("Control");
  await page.keyboard.press("Backquote");
  await expect(switcher.locator(".switch-row.chosen")).toHaveAttribute("data-window", ic!);
  expect(await order()).toEqual([ic, ib, ia]);
  await page.keyboard.press("Backquote");
  await page.keyboard.press("Backquote");
  await expect(switcher.locator(".switch-row.chosen")).toHaveAttribute("data-window", ia!);
  await expect(switcher.locator(".switch-row.chosen .switch-task")).toHaveText("Terminal, iconised");
  await page.keyboard.up("Control");
  await expect(a).toBeVisible();
  await expect(a).toHaveClass(/focused/);
  // Only the workspace shown is listed: on another with no window, nothing; a window opened there is listed alone.
  await page.keyboard.press("Control+Alt+ArrowRight");
  await expect(a).toHaveClass(/off-workspace/);
  await page.keyboard.down("Control");
  await page.keyboard.press("Backquote");
  await page.waitForTimeout(400);
  await expect(switcher).toHaveCount(0);
  await page.keyboard.up("Control");
  const d = await openTerminal(page);
  const id = await d.getAttribute("data-window");
  await page.keyboard.down("Control");
  await page.keyboard.press("Backquote");
  await expect(switcher).toBeVisible();
  expect(await order()).toEqual([id]);
  await page.keyboard.up("Control");
  await expect(d).toHaveClass(/focused/);
  await expect(a).toHaveClass(/off-workspace/);
  await page.locator(`.window[data-window="${id}"] .titlebar .close`).click();
  await expect(page.locator(`.window[data-window="${id}"]`)).toHaveCount(0);
  // Back on the first, its own windows; the quick swap goes to the one used before there.
  await page.keyboard.press("Control+Alt+ArrowLeft");
  await expect(a).not.toHaveClass(/off-workspace/);
  await expect(a).toHaveClass(/focused/);
  await page.keyboard.down("Control");
  await page.keyboard.press("Backquote");
  await expect(switcher).toBeVisible();
  expect(await order()).toEqual([ia, ic, ib]);
  await page.keyboard.up("Control");
  await expect(c).toHaveClass(/focused/);
  await swap();
  await expect(a).toHaveClass(/focused/);
  // The task manager's Bring to front: every window of the task over the list, the frontmost with the keyboard.
  await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click();
  await expect(taskRow(page, /^Terminal$/)).toHaveCount(1);
  await taskList(page).locator(".titlebar .title").click();
  const z = (w: Locator) => w.evaluate((el) => Number((el as HTMLElement).style.zIndex));
  expect(await z(taskList(page))).toBeGreaterThan(await z(a));
  await taskRow(page, /^Terminal$/).click({ button: "right" });
  await page.locator('.menu > .entry[data-text="Bring to front"]').click();
  await expect(a).toHaveClass(/focused/);
  const list = await z(taskList(page));
  for (const w of [a, b, c]) expect(await z(w)).toBeGreaterThan(list);
});

test("menus show ticks, shortcuts and separators; Ctrl-click chooses and keeps the menu open", async ({ page }) => {
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  await home.locator(".content").click({ button: "right" });
  await expect(page.locator('.menu > .entry[data-text="Refresh"] kbd')).toHaveText("F5");
  await expect(page.locator('.menu > .entry[data-text="Select all"] kbd')).toHaveText("^A");
  await expect(page.locator('.menu > .entry[data-text="Paste"]')).toHaveClass(/separator/);
  await page.locator('.menu > .entry[data-text="Display"]').hover();
  await expect(page.locator('.menu .entry[data-text="Large icons"]')).toHaveClass(/ticked/);
  // With Ctrl held the choice is made and the menu stays.
  await page.locator('.menu .entry[data-text="Full info"]').click({ modifiers: ["Control"] });
  await expect(home.locator(".content")).toHaveAttribute("data-layout", "full");
  await expect(page.locator(".menu")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.locator(".menu")).toHaveCount(0);
});

test("boxes follow the conventions: no close icon, Return does the default action, Escape cancels", async ({ page }) => {
  await boot(page);
  await openRoot(page);
  const root = viewer(page, "/");
  // The root is read-only: making a directory fails, with a message box.
  await menu(page, root.locator(".content"), "New directory", "Nope");
  await expect(box(page).locator(".title")).toHaveText("Message from Filer");
  await expect(box(page).locator(".titlebar .close")).toBeHidden();
  await expect(box(page).locator(".titlebar .back")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(box(page)).toHaveCount(0);
});

test("system keys: Ctrl-F2 closes the window with the keyboard, F3 saves in Edit, Shift-Ctrl-F12 shuts down", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  // (Disowned: closing a terminal hangs up the jobs its shell still owns, as on any Unix.)
  await page.keyboard.type("edit & disown");
  await page.keyboard.press("Enter");
  await expect(editor(page).locator(".title")).toHaveText("Untitled", { timeout: 60_000 });
  await editor(page).locator("textarea").click();
  await page.keyboard.press("F3");
  const save = page.locator('.window[data-kind="save"]');
  await expect(save.locator("input")).toHaveValue("Untitled.txt");
  await save.locator(".titlebar .close").click();
  // Ctrl-F2 closes whichever window has the keyboard.
  await term.locator(".titlebar .title").click({ position: { x: 60, y: 10 } });
  await expect(term).toHaveClass(/focused/);
  await page.keyboard.press("Control+F2");
  await expect(page.locator('.window[data-kind="terminal"]')).toHaveCount(0);
  await expect(editor(page)).toHaveCount(1);
  // Shutdown asks first; Return goes ahead.
  await page.keyboard.press("Control+Shift+F12");
  await expect(box(page).locator("p")).toHaveText("Are you sure you want to shut OSSys down?");
  await box(page).locator("button", { hasText: "Shutdown" }).click();
  await expect(page.locator("#status")).toHaveText("OSSys has shut down.");
});

test("Escape abandons a drag", async ({ page }) => {
  await boot(page);
  await openRoot(page);
  const root = viewer(page, "/");
  const from = (await item(root, "etc").boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(from.x + 300, from.y + 300, { steps: 4 });
  await expect(page.locator(".item.dragging")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.locator(".item.dragging")).toHaveCount(0);
  await page.mouse.up();
  await expect(page.locator("#pinboard .item")).toHaveCount(0);
});

// ---- Phase 2: Configure -----------------------------------------------------------------------------

test("!Configure sets the desktop up: panes with Default, Cancel and Set; settings apply at once and are kept", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "!Configure").dblclick();
  const config = viewer(page, "Configuration");
  // (A personality's own section, which a component in the image may bring, comes after System: none is assumed.)
  await expect(config.locator(".window-text")).toHaveText(/^Look and feel\nFiler\nFile types\nWindows\nSound\nIcon bar\nPinboard\nProfiles\nOSSys Helper\nNetwork\nStorage\nAngus\nScheduled tasks\nCheckpointing\nSystem\n(?:[^\n]+\n)*?Terminal\nUsage\nTask list\nClock\nMail$/, { timeout: 60_000 });
  const pane = page.locator('.window[data-kind="form"]');
  const backdrop = () => page.locator("#desktop").evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(await backdrop()).toBe("rgb(138, 138, 138)");

  // Pinboard: choose a colour. Cancel changes nothing; Set changes the backdrop at once.
  await item(config, "Pinboard").dblclick();
  await expect(pane.locator(".title")).toHaveText("Pinboard configuration");
  await expect(pane.locator(".titlebar .close")).toBeVisible();
  await pickFrom(pane.locator('select[data-name="pinboard.colour"]'), "Navy");
  await pane.locator('button[data-name="cancel"]').click();
  await expect(pane).toHaveCount(0);
  expect(await backdrop()).toBe("rgb(138, 138, 138)");
  await item(config, "Pinboard").dblclick();
  await expect(pane.locator('select[data-name="pinboard.colour"]')).toHaveValue("Grey");
  await pickFrom(pane.locator('select[data-name="pinboard.colour"]'), "Navy");
  await pane.locator('button[data-name="set"]').click();
  await expect(pane).toHaveCount(0);
  await expect.poll(backdrop).toBe("rgb(32, 48, 96)");

  // Windows: take the iconise tool away; Default puts the pane back to how OSSys starts.
  await item(config, "Windows").dblclick();
  await expect(pane.locator('input[data-name="windows.iconise"]')).toBeChecked();
  await pane.locator('input[data-name="windows.iconise"]').uncheck();
  await pane.locator('button[data-name="default"]').click();
  await expect(pane.locator('input[data-name="windows.iconise"]')).toBeChecked();
  await pane.locator('input[data-name="windows.iconise"]').uncheck();
  await pane.locator('button[data-name="set"]').click();
  await expect(config.locator(".titlebar .iconise")).toBeHidden();

  // Filer: new viewers open in full info, and deletes ask first.
  await item(config, "Filer").dblclick();
  await pane.locator('input[data-name="filer.display"][value="Full info"]').check();
  await pane.locator('input[data-name="filer.confirm-deletes"]').check();
  await page.keyboard.press("Enter");
  await expect(pane).toHaveCount(0);
  await config.locator(".titlebar .close").click();
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  await expect(viewer(page, "/home").locator(".content")).toHaveAttribute("data-layout", "full");

  // The settings are still there after a restart, and Configure shows them.
  await page.reload();
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  expect(await backdrop()).toBe("rgb(32, 48, 96)");
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  await expect(home.locator(".content")).toHaveAttribute("data-layout", "full");
  await expect(home.locator(".titlebar .iconise")).toBeHidden();
  await menu(page, home.locator(".content"), "New directory", "Gone");
  await menu(page, item(home, "Gone"), ["Dir. 'Gone'", "Delete"]);
  await expect(box(page).locator("p")).toHaveText("Delete 'Gone'?");
  await page.keyboard.press("Escape");
  await expect(box(page)).toHaveCount(0);
  await expect(item(home, "Gone")).toBeVisible();
  // The Delete key asks the same of what is selected, and a yes deletes it.
  await item(home, "Gone").click();
  await page.keyboard.press("Delete");
  await expect(box(page).locator("p")).toHaveText("Delete 'Gone'?");
  await box(page).getByRole("button", { name: "Delete" }).click();
  await expect(item(home, "Gone")).toHaveCount(0);
});

test("a choice field opens the desktop's own menu: value ticked, keys move and choose, Escape closes", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "!Configure").dblclick();
  await item(viewer(page, "Configuration"), "Pinboard").dblclick();
  const field = page.locator('.window[data-kind="form"] select[data-name="pinboard.colour"]');
  await expect(field).toHaveValue("Grey");
  await field.click();
  await expect(page.locator(".menu .entry.ticked")).toHaveAttribute("data-text", "Grey");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.locator(".menu")).toHaveCount(0);
  await expect(field).not.toHaveValue("Grey");
  await field.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".menu .entry.ticked")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.locator(".menu")).toHaveCount(0);
});


test("the icon bar is the user's to set out: its list in Configure and, meanwhile, the bar itself; removed, added by a drop, reordered, and kept", async ({ page }) => {
  test.setTimeout(150_000);
  // (The bar as Classic sets it out, stored: the user's from then on.)
  await page.addInitScript(() => { if (!sessionStorage.getItem("set")) { localStorage.setItem("ossys-options", JSON.stringify([["iconbar.layout", "/apps/!Filer:Files\n/apps/!Apps\n/apps/!Terminal\n|"]])); sessionStorage.setItem("set", "1"); } });
  await boot(page);
  const bar = page.locator("#iconbar");
  const onBar = () => bar.locator(".icon:visible").evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.iconName));
  // (The list is filled afresh whenever the layout or the services change, sometimes twice for one change: a row
  // may be between two fillings when it is asked for, and then it has no place. It is asked again.)
  const middle = async (of: Locator) => {
    let box: { x: number; y: number; width: number; height: number } | null = null;
    await expect.poll(async () => (box = await of.boundingBox()) !== null).toBe(true);
    return { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
  };
  const drag = async (from: Locator, to: { x: number; y: number }) => {
    const at = await middle(from);
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 5 });
    await page.mouse.up();
  };
  expect(await onBar()).toEqual(["Files", "Apps", "Terminal", "OSSys"]);

  // The menu button on the bar itself leads to Configure's Icon bar section: the list, in the bar's order.
  await bar.click({ button: "right", position: { x: 640, y: 30 } });
  await page.locator('.menu .entry[data-text="Settings..."]').click();
  const list = viewer(page, "Icon bar configuration");
  const rows = list.locator(".window-text");
  await expect(rows).toHaveText("Files\nApps\nTerminal\nRight side of the bar\nNot on the bar\nStorage\nClock\nClipboard history\nPager\nTask list\nUsage\nVolume", { timeout: 60_000 });
  await expect(page.locator("#desktop")).toHaveClass(/bar-editing/);
  // Remove, from a row's menu: it leaves the bar at once, and is offered again under "Not on the bar".
  await menu(page, item(list, "Terminal"), "Remove");
  await expect(rows).toHaveText("Files\nApps\nRight side of the bar\nNot on the bar\nStorage\nTerminal\nClock\nClipboard history\nPager\nTask list\nUsage\nVolume");
  await expect.poll(onBar).toEqual(["Files", "Apps", "OSSys"]);
  // Add, for what is not on the bar: an applet is an application like any other, started while it is listed.
  await menu(page, item(list, "Pager"), "Add to the right");
  await expect(bar.locator('#iconbar-right .applet[data-applet-name="the pager"]')).toBeVisible({ timeout: 30_000 });
  await menu(page, item(list, "Pager"), "Remove");
  await expect(bar.locator(".applet")).toHaveCount(0);
  // A row dragged onto another goes before it; one dragged onto the second divider goes to the right side.
  await drag(item(list, "Apps"), await middle(item(list, "Files")));
  await expect.poll(onBar).toEqual(["Apps", "Files", "OSSys"]);
  await drag(item(list, "Terminal"), await middle(item(list, "Not on the bar")));
  await expect(rows).toHaveText("Apps\nFiles\nRight side of the bar\nTerminal\nNot on the bar\nStorage\nClock\nClipboard history\nPager\nTask list\nUsage\nVolume");
  await expect.poll(onBar).toEqual(["Apps", "Files", "Terminal", "OSSys"]);
  expect(await bar.locator('#iconbar-right .icon[data-icon-name="Terminal"]').count()).toBe(1);
  // An application dropped on the list from a viewer is added: with no service of its own, as a launcher.
  await moveBy(page, list, 500, 0);
  await bar.locator('.icon[data-icon-name="Apps"]').click();
  const apps = viewer(page, "/apps");
  await drag(item(apps, "!SciCalc"), await middle(item(list, "Right side of the bar")));
  await expect(rows).toHaveText("Apps\nFiles\nSciCalc\nRight side of the bar\nTerminal\nNot on the bar\nStorage\nClock\nClipboard history\nPager\nTask list\nUsage\nVolume");
  await expect.poll(onBar).toEqual(["Apps", "Files", "SciCalc", "Terminal", "OSSys"]);

  // While that window is open the bar itself is edited the same ways: an icon dragged along it,
  await drag(bar.locator('.icon[data-icon-name="SciCalc"]'), { x: 12, y: (await middle(bar)).y });
  await expect.poll(onBar).toEqual(["SciCalc", "Apps", "Files", "Terminal", "OSSys"]);
  // an application dropped on it from a viewer,
  await drag(item(apps, "!Edit"), await middle(bar.locator('.icon[data-icon-name="Files"]')).then((at) => ({ x: at.x - 30, y: at.y })));
  await expect.poll(onBar).toEqual(["SciCalc", "Apps", "Edit", "Files", "Terminal", "OSSys"]);
  await expect(rows).toHaveText("SciCalc\nApps\nEdit\nFiles\nRight side of the bar\nTerminal\nNot on the bar\nStorage\nClock\nClipboard history\nPager\nTask list\nUsage\nVolume");
  // and Remove in an icon's own menu.
  await menu(page, bar.locator('.icon[data-icon-name="Files"]'), "Remove from icon bar");
  await expect.poll(onBar).toEqual(["SciCalc", "Apps", "Edit", "Terminal", "OSSys"]);
  // A launcher runs its application, whose own icon then stands in its place.
  await bar.locator('.icon[data-icon-name="Edit"]').click();
  await expect(bar.locator('.icon[data-task="Edit"]')).toBeVisible({ timeout: 30_000 });
  expect(await onBar()).toEqual(["SciCalc", "Apps", "Edit", "Terminal", "OSSys"]);

  // Set keeps it. With the window closed the bar is as it ever was: nothing drags, no Remove.
  // (The list's toolbar wraps at its size, and Edit's new document, in front, would cover its second row.)
  await page.locator('.window[data-kind="text"]').locator(".titlebar .close").click();
  await list.locator('button[data-name="set"]').click();
  await expect(list).toHaveCount(0);
  await expect(page.locator("#desktop")).not.toHaveClass(/bar-editing/);
  await drag(bar.locator('.icon[data-icon-name="SciCalc"]'), { x: 400, y: (await middle(bar)).y });
  await bar.locator('.icon[data-icon-name="Apps"]').click({ button: "right" });
  await expect(page.locator('.menu .entry[data-text="Open Apps"]')).toBeVisible();
  await expect(page.locator('.menu .entry[data-text="Remove from icon bar"]')).toHaveCount(0);
  await page.keyboard.press("Escape");
  expect(await onBar()).toEqual(["SciCalc", "Apps", "Edit", "Terminal", "OSSys"]);
  // The next session starts with the same bar, from the first screen (Terminal's and Apps' icons are the system's).
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect.poll(onBar).toEqual(["SciCalc", "Apps", "Edit", "Terminal", "OSSys"]);
  await expect(bar.locator('.icon[data-icon-name="Files"]')).toBeHidden();
  // A bar the user has set out is kept when the style changes: Modern brings its own only to a bar never edited.
  await bar.locator('.icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "!Configure").dblclick({ timeout: 30_000 });
  await item(viewer(page, "Configuration"), "Look and feel").dblclick({ timeout: 60_000 });
  const pane = page.locator('.window[data-kind="form"]');
  await pickFrom(pane.locator('select[data-name="desktop.theme"]'), "Modern");
  await expect(page.locator("#desktop")).toHaveAttribute("data-style", "modern");
  await expect(page.locator("#desktop")).toHaveAttribute("data-theme", "Modern");
  expect(await onBar()).toEqual(["SciCalc", "Apps", "Edit", "Terminal", "OSSys"]);
  await expect(bar.locator(".applet")).toHaveCount(0);
  await pane.locator('button[data-name="cancel"]').click();
  await expect(page.locator("#desktop")).toHaveAttribute("data-style", "classic");
});

test("a window made narrow keeps its controls inside: toolbar rows wrap, the work area gives up what they grew, and below the widest control the window narrows no further", async ({ page }) => {
  await page.addInitScript(() => { if (!sessionStorage.getItem("set")) { localStorage.setItem("ossys-options", JSON.stringify([["desktop.style", "Modern"]])); sessionStorage.setItem("set", "1"); } });
  await boot(page);
  /** What of a window's furniture and controls lies outside it, and how many rows its toolbar has. */
  const check = (win: Locator) => win.evaluate((el) => {
    const w = el.getBoundingClientRect();
    const outside = [...el.querySelectorAll<HTMLElement>(":scope > .titlebar > :not([hidden]), :scope > .toolbar > *, :scope > .toolbar .control > *, .buttons > *")]
      .filter((c) => c.offsetWidth > 0)
      .filter((c) => { const r = c.getBoundingClientRect(); return r.left < w.left - 0.5 || r.right > w.right + 0.5 || r.top < w.top - 0.5 || r.bottom > w.bottom + 0.5; })
      .map((c) => c.dataset.name ?? c.className ?? c.tagName);
    const rows = new Set([...el.querySelectorAll<HTMLElement>(":scope > .toolbar > *")].map((c) => Math.round(c.getBoundingClientRect().top))).size;
    return { outside, rows, width: w.width, height: w.height };
  });
  /** Drags the window's adjust size icon by dx, dy. */
  const narrow = async (win: Locator, dx: number, dy = 0) => {
    const grip = (await win.locator(".resize").boundingBox())!;
    await page.mouse.move(grip.x + 8, grip.y + 8);
    await page.mouse.down();
    // (Not past the page's edge: Firefox then gives the next press a stale position.)
    await page.mouse.move(Math.max(1, grip.x + 8 + dx), Math.max(1, grip.y + 8 + dy), { steps: 6 });
    await page.mouse.up();
  };
  // Configure's Icon bar section: a viewer whose toolbar holds its choices and buttons.
  await page.locator("#iconbar").click({ button: "right", position: { x: 640, y: 30 } });
  await page.locator('.menu .entry[data-text="Settings..."]').click();
  const pane = page.locator(".window").filter({ has: page.locator(".titlebar .title", { hasText: /^Icon bar configuration$/ }) });
  await expect(pane.locator('select[data-name="iconbar.background"]')).toBeVisible({ timeout: 60_000 });
  // (Its choices come after the window, which grows for them: measured once it has kept one height a while.)
  await expect(async () => { const was = (await check(pane)).height; await page.waitForTimeout(300); expect((await check(pane)).height).toBe(was); }).toPass({ timeout: 10_000 });
  const wide = await check(pane);
  expect(wide.outside).toEqual([]);
  await narrow(pane, -260);
  const some = await check(pane);
  expect(some.outside).toEqual([]);
  expect(some.rows).toBeGreaterThan(wide.rows);
  // (The window keeps the height it was dragged to: its work area gave up the rows the toolbar grew.)
  expect(Math.abs(some.height - wide.height)).toBeLessThan(2);
  await narrow(pane, -2000);
  const least = await check(pane);
  expect(least.outside).toEqual([]);
  // The widest control sets the least width: the window stops there, wider than a control alone.
  const widest = await pane.locator(".toolbar > *").evaluateAll((els) => Math.max(...els.map((e) => e.getBoundingClientRect().width)));
  expect(least.width).toBeGreaterThanOrEqual(widest);
  await narrow(pane, 300);
  expect((await check(pane)).rows).toBeLessThan(least.rows);
  await pane.locator('button[data-name="cancel"]').click();

  // A Filer viewer under Modern: its toolbar of sprite buttons and the path wraps too.
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = page.locator('.window[data-kind="icons"][data-help^="/home"]');
  await expect(home.locator(".toolbar")).toBeVisible({ timeout: 30_000 });
  await narrow(home, -2000);
  const filer = await check(home);
  expect(filer.outside).toEqual([]);
  expect(filer.rows).toBeGreaterThan(1);
});

test("an application dropped on the icon bar with no Configure open is put there, stored, and run: an applet draws on the bar, another keeps its launcher", async ({ page }) => {
  test.setTimeout(120_000);
  // (The bar as Classic sets it out, stored: the user's from then on.)
  await page.addInitScript(() => { if (!sessionStorage.getItem("set")) { localStorage.setItem("ossys-options", JSON.stringify([["iconbar.layout", "/apps/!Filer:Files\n/apps/!Apps\n/apps/!Terminal\n|"]])); sessionStorage.setItem("set", "1"); } });
  await boot(page);
  const bar = page.locator("#iconbar");
  const onBar = () => bar.locator(".icon:visible, .applet:visible").evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.iconName ?? (el as HTMLElement).dataset.appletName));
  const stored = () => page.evaluate(() => (JSON.parse(localStorage.getItem("ossys-options") ?? "[]") as [string, string][]).find(([name]) => name === "iconbar.layout")?.[1] ?? "");
  await bar.locator('.icon[data-icon-name="Apps"]').click();
  const apps = viewer(page, "/apps");
  // (Dropped just right of the icon named, in the gap before the next: a drop on an icon is that program's.)
  const dropAfter = async (name: string, after: Locator) => {
    const from = (await item(apps, name).boundingBox())!, to = (await after.boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width + 10, to.y + to.height / 2, { steps: 5 });
    await page.mouse.up();
  };
  await dropAfter("!Clock", bar.locator('.icon[data-icon-name="Terminal"]'));
  await expect(bar.locator('.applet[data-applet-name="the clock"] .applet-text span')).toHaveText(/^\d\d:\d\d$/, { timeout: 60_000 });
  await expect.poll(onBar).toEqual(["Files", "Apps", "Terminal", "the clock", "OSSys"]);
  // (The stored entry of Apps from before it moved to /apps/Utilities is written in the new form.)
  await expect.poll(stored).toBe("/apps/!Filer:Files\n/apps/Utilities/!Apps\n/apps/!Terminal\n/apps/!Clock\n|");
  await expect(bar.locator(".applet")).toHaveCount(1);
  // An application that is not an applet runs as a double-click would, and its launcher stays where it was dropped.
  await dropAfter("!Edit", bar.locator(".applet"));
  await expect(bar.locator('.icon[data-task="Edit"]')).toBeVisible({ timeout: 30_000 });
  await expect.poll(stored).toBe("/apps/!Filer:Files\n/apps/Utilities/!Apps\n/apps/!Terminal\n/apps/!Clock\n/apps/!Edit\n|");
  await expect.poll(onBar).toEqual(["Files", "Apps", "Terminal", "the clock", "Edit", "OSSys"]);
});

test("the Filer's and Task Manager's applications: run by hand they ask the running ones; on the bar, Tasks is refused and the Filer adds a Home icon whose directory is set from its menu", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await boot(page);
  const bar = page.locator("#iconbar");
  const onBar = () => bar.locator(".icon:visible").evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.iconName));
  await bar.locator('.icon[data-icon-name="Apps"]').click();
  const top = viewer(page, "/apps");
  // Apps' viewer opens as tall as its items need: nothing of it is scrolled away, and there is room on the desktop for a row
  // more (an optional component's directory, such as Graphics, may add one).
  await expect(item(top, "!Filer")).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => top.evaluate((el) => {
    const content = el.querySelector(".content")!, row = content.querySelector(".item")!.getBoundingClientRect().height + 2;
    return content.scrollHeight <= content.clientHeight && content.clientHeight > 260 && el.getBoundingClientRect().bottom + row <= el.parentElement!.clientHeight;
  })).toBe(true);
  // A double-click on !Filer shows /home; on !Tasks (in Utilities), the task list.
  await item(top, "!Filer").dblclick({ timeout: 30_000 });
  await expect(viewer(page, "/home")).toHaveCount(1, { timeout: 30_000 });
  await viewer(page, "/home").locator(".close").click();
  await item(top, "Utilities").dblclick();
  const utilities = viewer(page, "/apps/Utilities");
  await moveBy(page, utilities, 0, 260);
  await item(utilities, "!Tasks").dblclick({ timeout: 30_000 });
  await expect(taskList(page).locator(".title")).toHaveText("Tasks", { timeout: 30_000 });
  await taskList(page).locator(".close").click();
  // With the bar being edited, !Tasks dropped on it is refused (its icon is always there); !Filer adds Home.
  await bar.click({ button: "right", position: { x: 640, y: 30 } });
  await page.locator('.menu .entry[data-text="Settings..."]').click();
  const list = viewer(page, "Icon bar configuration");
  await expect(list.locator(".window-text")).toContainText("Files", { timeout: 60_000 });
  await moveBy(page, list, 500, 0);
  const dropOnBar = async (name: string) => {
    const from = (await item(name === "!Filer" ? top : utilities, name).boundingBox())!, to = (await bar.locator('.icon[data-icon-name="Terminal"]').boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width + 10, to.y + to.height / 2, { steps: 5 });
    await page.mouse.up();
  };
  await dropOnBar("!Tasks");
  await expect(box(page).locator("p")).toHaveText(/Tasks is already resident/);
  await box(page).locator("button").first().click();
  expect(await onBar()).toEqual(["Files", "Apps", "Terminal", "OSSys"]);
  await dropOnBar("!Filer");
  await expect.poll(onBar).toEqual(["Files", "Apps", "Terminal", "Home", "OSSys"]);
  await bar.locator('.icon[data-icon-name="Home"]').click();
  await expect(viewer(page, "/home")).toHaveCount(1);
  // Set directory... on its menu: the next click opens that, and the layout keeps it.
  await menu(page, bar.locator('.icon[data-icon-name="Home"]'), "Set directory...", "/tmp");
  await bar.locator('.icon[data-icon-name="Home"]').click();
  await expect(viewer(page, "/tmp")).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => Object.values(localStorage).join("\n"))).toContain("/apps/!Filer:Home=/tmp");
});

test("the Filer answers a click made as the desktop shows at once, while it sets up the applications, and its viewer shows their sprites once they are set up", async ({ page }) => {
  test.setTimeout(120_000);
  // Files opens /apps/Games, whose games bring their own sprites in their !Boot; it is clicked the moment the desktop shows.
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("set")) { localStorage.setItem("ossys-options", JSON.stringify([["iconbar.layout", "/apps/!Filer:Files=/apps/Games\n/apps/!Filer:Apps\n/apps/!Terminal\n|"]])); sessionStorage.setItem("set", "1"); }
    const w = window as unknown as { __early?: { srcs: string[] } };
    let clicked = false;
    new MutationObserver(() => {
      const icon = document.querySelector<HTMLElement>('#iconbar .icon[data-icon-name="Files"]');
      if (!clicked && document.body?.dataset.view === "desktop" && icon) { clicked = true; icon.click(); }
      const games = [...document.querySelectorAll<HTMLElement>('.window[data-kind="icons"] .item')].filter((el) => /^!(Mechanism|Patience|Puzzle|Scrapyard)$/.test(el.querySelector("span")?.textContent ?? ""));
      if (!w.__early && games.length === 4) w.__early = { srcs: games.map((el) => el.querySelector("img")!.src) };
    }).observe(document, { subtree: true, childList: true, attributes: true });
  });
  await page.goto("/");
  const games = viewer(page, "/apps/Games");
  await expect(games).toHaveCount(1, { timeout: 60_000 });
  const early = await (await page.waitForFunction(() => (window as unknown as { __early?: { srcs: string[] } }).__early)).jsonValue() as { srcs: string[] };
  // Shown before the Games directory was set up: each game still has the plain application sprite.
  expect(new Set(early.srcs).size).toBe(1);
  // Then the set-up reaches them, and the viewer shows each game's own.
  const now = () => games.locator(".item img").evaluateAll((els, names) => els.filter((el) => names.includes(el.parentElement?.querySelector("span")?.textContent ?? "")).map((el) => (el as HTMLImageElement).src), ["!Mechanism", "!Patience", "!Puzzle", "!Scrapyard"]);
  await expect.poll(async () => { const srcs = await now(); return srcs.length === 4 && srcs.every((src) => src !== early.srcs[0]) && new Set(srcs).size === 4; }, { timeout: 30_000 }).toBe(true);
});

test("Apps is an application of its own: a bar stored with the Filer's old Apps entry still shows it, a click opens /apps, and filer barname names an application on the bar", async ({ page }) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => { if (!sessionStorage.getItem("set")) { localStorage.setItem("ossys-options", JSON.stringify([["iconbar.layout", "/apps/!Filer:Files\n/apps/!Filer:Apps\n/apps/!Terminal\n|"]])); sessionStorage.setItem("set", "1"); } });
  await boot(page);
  const bar = page.locator("#iconbar");
  const onBar = () => bar.locator(".icon:visible").evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.iconName));
  expect(await onBar()).toEqual(["Files", "Apps", "Terminal", "OSSys"]);
  await expect(bar.locator('.icon[data-icon-name="Apps"] img')).toHaveAttribute("data-sprite-name", "apps");
  // A click runs !Apps, which asks the running Filer to show /apps and ends: quickly enough that no busy dots show.
  await bar.locator('.icon[data-icon-name="Apps"]').click();
  await expect(viewer(page, "/apps")).toHaveCount(1, { timeout: 30_000 });
  await expect(page.locator("#busy")).toBeHidden();
  // Its menu offers to open it, as before (no Set directory...: it is not one of the Filer's icons).
  await viewer(page, "/apps").locator(".close").click();
  await menu(page, bar.locator('.icon[data-icon-name="Apps"]'), "Open Apps");
  await expect(viewer(page, "/apps")).toHaveCount(1);
  // An application's !Boot names it on the bar.
  const term = await openTerminal(page);
  expect(await sh(page, term, "filer barnames | grep -c '^/apps/Utilities/!Apps.Apps$'")).toBe("1\n");
  await sh(page, term, "mkdir -p '/home/!Hi' && printf '#!/bin/sh\\nexec /bin/true\\n' > '/home/!Hi/!Run' && chmod +x '/home/!Hi/!Run' && printf 'filer barname \"Hello there\"\\n' > '/home/!Hi/!Boot'");
  await sh(page, term, "python -c \"from ossys import wimp; wimp.set_option('iconbar.layout', '/apps/!Apps\\n/home/!Hi\\n|')\"");
  await expect.poll(onBar, { timeout: 30_000 }).toEqual(["Apps", "Hello there", "OSSys"]);
});

// ---- Phase 3------------------------------------------------------------------------------------------

test("typing in a viewer selects the first name starting with what was typed; a pause starts afresh; Return opens it", async ({ page }) => {
  await boot(page);
  const term = await openTerminal(page);
  expect(await sh(page, term, "touch a s1 sam t && mkdir dir")).toBe("");
  await term.locator(".close").click();
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  await expect(home.locator(".item")).toHaveCount(5);
  const selected = home.locator(".item.selected span");
  // "S" finds s1 (in any case), "Sa" sam, and "Sax" nothing, so sam stays selected.
  await page.keyboard.press("Shift+S");
  await expect(selected).toHaveText(["s1"]);
  await page.keyboard.press("a");
  await expect(selected).toHaveText(["sam"]);
  await page.keyboard.press("x");
  await expect(selected).toHaveText(["sam"]);
  await page.waitForTimeout(1100);
  await page.keyboard.press("t");
  await expect(selected).toHaveText(["t"]);
  // Return opens the selected item, as a double-click would.
  await page.waitForTimeout(1100);
  await page.keyboard.press("d");
  await expect(selected).toHaveText(["dir"]);
  await page.keyboard.press("Enter");
  await expect(viewer(page, "/home/dir")).toBeVisible();
});

test("Filer: Ctrl-C, Ctrl-X and Ctrl-V copy, cut and paste files between viewers; the menu has them; a name taken is asked about; the paths are on the clipboard; files from the computer win a paste", async ({ page, browserName }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  expect(await sh(page, term, "mkdir one two && for n in a b c; do echo $n > one/$n.txt; done && truncate -s 1G one/b.txt && echo old > two/c.txt")).toBe("");
  await term.locator(".close").click();
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  await item(home, "one").dblclick();
  const one = viewer(page, "/home/one");
  await expect(one.locator(".window-text")).toHaveText("a.txt\nb.txt\nc.txt");
  await moveBy(page, one, 380, 0);
  await item(home, "two").dblclick();
  const two = viewer(page, "/home/two");
  await expect(two.locator(".window-text")).toHaveText("c.txt");
  await moveBy(page, two, 0, 260);
  await home.locator(".close").click();
  /** The viewer's menu over its background, read and put away. */
  const entries = async (win: Locator) => {
    // (Over the background, clear of the icons at the top.)
    const area = (await win.locator(".content").boundingBox())!;
    await win.locator(".content").click({ button: "right", position: { x: area.width / 2, y: area.height - 30 } });
    const at = (name: string) => page.locator(`.menu > .entry[data-text="${name}"]`);
    await expect(at("Paste").locator("kbd")).toHaveText("^V");
    const greyed = await Promise.all(["Copy", "Cut", "Paste"].map(async (n) => /disabled/.test((await at(n).getAttribute("class")) ?? "")));
    await page.keyboard.press("Escape");
    await expect(page.locator(".menu")).toHaveCount(0);
    return greyed;
  };
  // Nothing to paste yet: Paste is greyed; so are Copy and Cut with nothing chosen.
  expect(await entries(two)).toEqual([true, true, true]);
  // Two files copied in one viewer, pasted in the other (from its menu).
  await item(one, "a.txt").click();
  await item(one, "b.txt").click({ modifiers: ["Control"] });
  await page.keyboard.press("Control+c");
  await expect.poll(() => entries(two)).toEqual([true, true, false]);
  await menu(page, two.locator(".content"), "Paste");
  await expect(two.locator(".window-text")).toHaveText("a.txt\nb.txt\nc.txt");
  await expect(one.locator(".window-text")).toHaveText("a.txt\nb.txt\nc.txt");
  // Pasted where they came from: copies beside them, under names of their own.
  await one.locator(".titlebar .title").click();
  await page.keyboard.press("Control+v");
  await expect(one.locator(".window-text")).toHaveText("a (copy).txt\na.txt\nb (copy).txt\nb.txt\nc.txt");
  // Cut: dimmed until pasted; pasted back, moved (over the file there, once a box has asked: one item, so Cancel or
  // Replace), and the cut is used up: Paste greyed.
  await item(two, "a.txt").click();
  await page.keyboard.press("Control+x");
  await expect(item(two, "a.txt")).toHaveClass(/\bcut\b/);
  await item(one, "c.txt").click();
  await expect(item(two, "a.txt")).toHaveClass(/\bcut\b/);
  await page.keyboard.press("Control+v");
  await expect(box(page).locator("p")).toHaveText("'a.txt' already exists in /home/one. Replace it?");
  expect(await box(page).locator(".buttons button").allTextContents()).toEqual(["Cancel", "Replace"]);
  await box(page).locator(".buttons button", { hasText: "Replace" }).click();
  await expect(two.locator(".window-text")).toHaveText("b.txt\nc.txt");
  await expect(one.locator(".window-text")).toHaveText("a (copy).txt\na.txt\nb (copy).txt\nb.txt\nc.txt");
  await expect(one.locator(".item.cut")).toHaveCount(0);
  expect((await entries(one))[2]).toBe(true);
  // Escape drops a cut.
  await item(two, "b.txt").click();
  await page.keyboard.press("Control+x");
  await expect(item(two, "b.txt")).toHaveClass(/\bcut\b/);
  await page.keyboard.press("Escape");
  await expect(two.locator(".item.cut")).toHaveCount(0);
  // Two names taken, asked about one at a time: b.txt skipped, c.txt (two's own, "old") replaced.
  await item(one, "b.txt").click();
  await item(one, "c.txt").click({ modifiers: ["Control"] });
  await page.keyboard.press("Control+c");
  await two.locator(".titlebar .title").click();
  await page.keyboard.press("Control+v");
  await expect(box(page).locator("p")).toHaveText("'b.txt' already exists in /home/two. Replace it?");
  expect(await box(page).locator(".buttons button").allTextContents()).toEqual(["Cancel", "Skip", "Replace all", "Replace"]);
  await box(page).locator(".buttons button", { hasText: "Skip" }).click();
  await expect(box(page).locator("p")).toHaveText("'c.txt' already exists in /home/two. Replace it?");
  await box(page).locator(".buttons button", { hasText: /^Replace$/ }).click();
  await expect(box(page)).toHaveCount(0);
  await expect(two.locator(".window-text")).toHaveText("b.txt\nc.txt");
  // The Filer's list is on the desktop's clipboard as paths, a line each.
  await item(one, "c.txt").click();
  await page.keyboard.press("Control+c");
  // A paste that carries files from the computer is those files, not the Filer's list. (Only Chromium gives a paste
  // event made by a script the files it was made with.)
  if (browserName === "chromium") await page.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File(["from the computer"], "pasted.txt", { type: "text/plain" }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "v", code: "KeyV", ctrlKey: true, bubbles: true, cancelable: true }));
    window.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  if (browserName === "chromium") {
    await expect(item(one, "pasted.txt")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(500);
    await expect(item(one, "c (copy).txt")).toHaveCount(0);
  }
  const shell = await openTerminal(page);
  expect(await sh(page, shell, `python -c "from ossys import wimp; print(repr(wimp.get_clipboard()))"; ls -1 two; cat two/c.txt`)).toBe("'/home/one/c.txt'\nb.txt\nc.txt\nc\n");
  // (b.txt was a gigabyte with one part written: its hole was copied as one.)
  expect(await sh(page, shell, "stat -c '%s %b' one/b.txt two/b.txt; head -c 1 two/b.txt; echo")).toBe("1073741824 128\n1073741824 128\nb\n");
});

test("Filer and pinboard extras: a selection box, Find, pins that are kept, and tasks started and quit from the Task Manager", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  expect(await sh(page, term, "for n in one two three; do echo $n > $n.txt; done")).toBe("");
  await term.locator(".close").click();
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  await expect(home.locator(".item")).toHaveCount(3);
  // Drag a box from the empty part of the window over the icons: they are all selected.
  const area = (await home.locator(".content").boundingBox())!;
  await page.mouse.move(area.x + area.width - 20, area.y + area.height - 20);
  await page.mouse.down();
  await page.mouse.move(area.x + 5, area.y + 5, { steps: 6 });
  await expect(home.locator(".rubber-band")).toHaveCount(1);
  await page.mouse.up();
  await expect(home.locator(".rubber-band")).toHaveCount(0);
  await expect(home.locator(".item.selected")).toHaveCount(3);
  // Escape clears the selection; Ctrl-A makes it again.
  await page.keyboard.press("Escape");
  await expect(home.locator(".item.selected")).toHaveCount(0);
  await page.keyboard.press("Control+a");
  await expect(home.locator(".item.selected")).toHaveCount(3);
  // Find starts the application Find on the directory, looking for names with what is typed (find.spec.ts has the rest).
  await menu(page, home.locator(".content"), "Find", "tw");
  const found = page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: /^Find: \/home$/ }) });
  await expect(found.locator(".item span")).toHaveText(["two.txt"], { timeout: 60_000 });
  await found.locator(".close").click();
  // A pin survives a restart only if its file does: /home is memory, so pin something from the image.
  await openRoot(page);
  const size = page.viewportSize()!;
  await dragTo(page, item(viewer(page, "/"), "etc"), size.width - 150, size.height - 250);
  await expect(page.locator("#pinboard .item span")).toHaveText(["etc"]);
  await page.reload();
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(page.locator("#pinboard .item span")).toHaveText(["etc"]);
  await page.locator("#pinboard").click({ button: "right", position: { x: 300, y: 300 } });
  await page.locator('.menu .entry[data-text="Remove all"]').click();
  await expect(page.locator("#pinboard .item")).toHaveCount(0);
  // The Task Manager starts a task from a command line, opens Configure, and quits a task.
  const ossys = page.locator('#iconbar .icon[data-icon-name="OSSys"]');
  await ossys.click({ button: "right" });
  await page.locator('.menu > .entry[data-text="New task"]').hover();
  await page.locator(".menu .menu-panel input").fill("sleep 1000");
  await page.locator(".menu .menu-panel input").press("Enter");
  await ossys.click();
  await expect(taskRow(page, /^sleep$/)).toHaveCount(1);
  await taskRow(page, /^sleep$/).click({ button: "right" });
  await page.locator(`.menu > .entry[data-text="Task 'sleep'"]`).hover();
  await page.locator('.menu .entry[data-text="Quit"]').click();
  await expect(taskRow(page, /^sleep$/)).toHaveCount(0);
  await ossys.click({ button: "right" });
  await page.locator('.menu .entry[data-text="Configure..."]').click();
  await expect(viewer(page, "Configuration")).toHaveCount(1, { timeout: 60_000 });
});

// ---- Phase 4: applications ------------------------------------------------------------------------------

/** Starts an application from the Apps directory. */
async function runApp(page: Page, name: string) {
  if ((await viewer(page, "/apps").count()) === 0) await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), name).dblclick();
}
const canvasOf = (page: Page, title: RegExp) => page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(".title", { hasText: title }) });
const pixelOf = (canvas: Locator, x: number, y: number) =>
  canvas.evaluate((c, at) => [...(c as HTMLCanvasElement).getContext("2d")!.getImageData(at.x, at.y, 1, 1).data.slice(0, 3)].join(","), { x, y });

test("Apps holds the standard applications, each with its own sprite", async ({ page }) => {
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  // (The optional components' applications may be there or not: Player is ossys-lgpl's, and Graphics and Office hold only components'.)
  await expect(viewer(page, "/apps").locator(".window-text")).toHaveText(listing(["!Alarm", "!Chars", "!Clock", "!Configure", "!Draw", "!Edit", "!Filer", "!Help", "!Images", "!Paint", "!Player", "!SciCalc", "!Scribble", "!Terminal", "Docs", "Games", "Graphics", "Internet", "Office", "Programming", "Utilities"], ["!Player", "Graphics", "Office"]));
  for (const name of ["!alarm", "!chars", "!clock", "!configure", "!draw", "!edit", "!help", "!paint", "!scicalc", "!scribble"]) {
    await expect.poll(() => page.locator(`img.sprite[data-sprite-name="${name}"]`).first().evaluate((i) => (i as HTMLImageElement).src.startsWith("blob:"))).toBe(true);
  }
  // Utilities, a plain directory of Apps, holds the system's own: Apps, the task manager, the applets and Storage.
  await item(viewer(page, "/apps"), "Utilities").dblclick();
  // (A component may add its own beside them.)
  const own = ["!Apps", "!Archives", "!Pager", "!Storage", "!TaskList", "!Tasks", "!Usage", "!Volume"];
  await expect.poll(async () => ((await viewer(page, "/apps/Utilities").locator(".window-text").textContent()) ?? "").split("\n").filter((name) => own.includes(name))).toEqual(own);
  for (const name of ["!apps", "!pager", "!tasklist", "!tasks"]) {
    await expect.poll(() => page.locator(`img.sprite[data-sprite-name="${name}"]`).first().evaluate((i) => (i as HTMLImageElement).src.startsWith("blob:"))).toBe(true);
  }
  await viewer(page, "/apps/Utilities").locator(".close").click();
  // Internet, a plain directory of Apps, holds the web browsers, the mail programs and Mail's calendar, and X2Go.
  await item(viewer(page, "/apps"), "Internet").dblclick();
  // (Claws Mail and HexChat are ossys-gtk-apps's, WebDog webdog's: there or not.)
  await expect(viewer(page, "/apps/Internet").locator(".window-text")).toHaveText(listing(["!Browse", "!Calendar", "!Chat", "!ClawsMail", "!HexChat", "!Mail", "!PIA", "!WebDog", "!X2Go"], ["!ClawsMail", "!HexChat", "!WebDog"]));
  for (const name of ["!browse", "!x2go"]) {
    await expect.poll(() => page.locator(`img.sprite[data-sprite-name="${name}"]`).first().evaluate((i) => (i as HTMLImageElement).src.startsWith("blob:"))).toBe(true);
  }
});

test("!Edit has RISC OS's menus: Find, Goto, Copy and Paste, Wordwrap", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  await runApp(page, "!Edit");
  const area = editor(page).locator("textarea");
  await expect(editor(page).locator(".title")).toHaveText("Untitled", { timeout: 60_000 });
  await area.fill("one two three\nfour five six\nseven two nine\n");
  const selected = () => area.evaluate((a) => { const t = a as HTMLTextAreaElement; return t.value.slice(t.selectionStart, t.selectionEnd); });
  const caret = () => area.evaluate((a) => (a as HTMLTextAreaElement).selectionStart);
  const choose = async (...path: string[]) => {
    await area.click({ button: "right", position: { x: 300, y: 200 } });
    for (const step of path.slice(0, -1)) await page.locator(`.menu .entry[data-text="${step}"]`).hover();
    return page.locator(`.menu .entry[data-text="${path.at(-1)}"]`);
  };
  // The menu is laid out as RISC OS's was.
  await area.click({ button: "right", position: { x: 300, y: 200 } });
  await expect(page.locator(".menu > .entry")).toHaveText([/^Misc/, /^Save\^S$/, /^Save asF3/, /^Select/, /^Edit/, /^Display/]);
  await page.keyboard.press("Escape");
  // F4 opens Find text; Go selects the next match and Continue the one after. (More in edit.spec.ts.)
  await area.focus();
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("F4");
  const find = page.locator('.window[data-kind="form"]');
  await find.locator('input[data-name="find"]').fill("two");
  await find.locator('button[data-name="go"]').click();
  await expect.poll(selected).toBe("two");
  await expect.poll(caret).toBe(4);
  await find.locator('button[data-name="continue"]').click();
  await expect.poll(caret).toBe(34);
  await find.locator('button[data-name="stop"]').click();
  // Copy what is selected, go to line 2, and paste it there.
  await (await choose("Select", "Copy")).click();
  const goto = await choose("Edit", "Goto");
  await goto.hover();
  await goto.locator("input").fill("2");
  await goto.locator("input").press("Enter");
  await expect.poll(caret).toBe(14);
  await (await choose("Select", "Paste")).click();
  await expect(area).toHaveValue("one two three\ntwofour five six\nseven two nine\n");
  await expect(editor(page).locator(".title")).toHaveText("* Untitled");
  // The paste can be undone and redone, by key or from the menu.
  await area.focus();
  await page.keyboard.press("F8");
  await expect(area).toHaveValue("one two three\nfour five six\nseven two nine\n");
  await (await choose("Edit", "Redo")).click();
  await expect(area).toHaveValue("one two three\ntwofour five six\nseven two nine\n");
  // Display changes how the text looks.
  await (await choose("Display", "Font size", "18")).click();
  await expect.poll(() => area.evaluate((a) => getComputedStyle(a).fontSize)).toBe("18px");
  await (await choose("Display", "Invert")).click();
  await expect(area).toHaveClass(/inverted/);
  await expect(await choose("Display", "Font size", "18")).toHaveClass(/ticked/);
  await page.keyboard.press("Escape");
  // Wordwrap is ticked once it is on.
  await (await choose("Misc", "Wordwrap")).click();
  await expect.poll(() => area.evaluate((a) => getComputedStyle(a).whiteSpace)).toBe("pre-wrap");
  await expect(await choose("Misc", "Wordwrap")).toHaveClass(/ticked/);
  // Something not there is reported.
  await page.keyboard.press("Escape");
  await area.focus();
  await page.keyboard.press("F4");
  await find.locator('input[data-name="find"]').fill("zebra");
  await find.locator('button[data-name="go"]').click();
  await expect(box(page).locator("p")).toHaveText("'zebra' was not found.");
});

test("!Alarm puts a clock on the icon bar and goes off at the time set", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  await runApp(page, "!Alarm");
  const clock = page.locator("#iconbar-right .icon").filter({ has: page.locator('img[data-sprite-name="!alarm"]') });
  await expect(clock.locator("span")).toHaveText(/^\d\d:\d\d$/, { timeout: 60_000 });
  // A click sets an alarm. One set for this minute goes off straight away.
  await clock.click();
  const form = page.locator('.window[data-kind="form"]');
  await expect(form.locator(".title")).toHaveText("Set alarm");
  await form.locator('input[data-name="time"]').fill("nonsense");
  await form.locator('button[data-name="set"]').click();
  await expect(box(page).locator("p")).toHaveText("The time must be given as HH:MM, such as 07:30.");
  await box(page).locator("button", { hasText: "OK" }).click();
  // (Not at the very end of a minute: one set for a minute that has just gone is for tomorrow.)
  let now = (await clock.locator("span").textContent())!;
  if (new Date().getSeconds() > 40) await expect(clock.locator("span")).not.toHaveText(now, { timeout: 30_000 });
  now = (await clock.locator("span").textContent())!;
  await form.locator('input[data-name="time"]').fill(now);
  await form.locator('input[data-name="message"]').fill("Tea");
  await form.locator('button[data-name="set"]').click();
  await expect(box(page).locator("p")).toHaveText(new RegExp(`^(${now}|\\d\\d:\\d\\d)  Tea$`), { timeout: 70_000 });
});

test("!SciCalc, !Clock and !Puzzle draw in their windows and answer the mouse and keys", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  await runApp(page, "!SciCalc");
  const calc = canvasOf(page, /^SciCalc/);
  await expect(calc).toHaveCount(1, { timeout: 60_000 });
  // Typed sums, and the keys on screen: 6*7 then = (third key of the bottom row).
  await calc.locator("canvas").click({ position: { x: 30, y: 30 } });
  await page.keyboard.type("6*7");
  await page.keyboard.press("Enter");
  await expect(calc.locator(".title")).toHaveText("SciCalc 42");
  await page.keyboard.press("Escape");
  // (Keys are 52 by 34, in seven columns under the display.)
  const key = (row: number, column: number) => calc.locator("canvas").click({ position: { x: 29 + column * 52, y: 67 + row * 34 } });
  await key(4, 2); // the square root key
  await key(1, 5); // 9
  await key(5, 4); // )
  await key(5, 6); // =
  await expect(calc.locator(".title")).toHaveText("SciCalc 3");
  // It is scientific: powers, and trig in degrees until the Deg key says radians.
  await page.keyboard.press("Escape");
  await page.keyboard.type("2^10=");
  await expect(calc.locator(".title")).toHaveText("SciCalc 1024");
  await page.keyboard.type("s30)=");
  await expect(calc.locator(".title")).toHaveText("SciCalc 0.5");
  await key(0, 0); // Deg becomes Rad
  await page.keyboard.type("cp)=");
  await expect(calc.locator(".title")).toHaveText("SciCalc -1");
  // Memory: M+ keeps the answer, MR writes it into the next sum.
  await page.keyboard.type("6*7");
  await key(0, 3);
  await page.keyboard.type("1+");
  await key(0, 2);
  await page.keyboard.press("Enter");
  await expect(calc.locator(".title")).toHaveText("SciCalc 43");
  // It is a panel of keys, the size it was made: nothing to resize it with.
  await expect(calc.locator(".resize")).toBeHidden();
  await calc.locator(".close").click();

  await runApp(page, "!Clock");
  const clock = canvasOf(page, /^Clock/);
  await expect(clock.locator(".title")).toHaveText(/^Clock \d\d:\d\d:\d\d$/, { timeout: 60_000 });
  const first = await clock.locator(".title").textContent();
  await expect.poll(() => clock.locator(".title").textContent(), { timeout: 10_000 }).not.toBe(first);
  expect(await pixelOf(clock.locator("canvas"), 2, 2)).toBe("255,255,238");
  await clock.locator(".close").click();

  // (The games are in the directory Games inside Apps.)
  if ((await viewer(page, "/apps").count()) === 0) await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "Games").dblclick();
  await item(viewer(page, "/apps/Games"), "!Puzzle").dblclick();
  const puzzle = canvasOf(page, /^Puzzle/);
  await expect(puzzle).toHaveCount(1, { timeout: 60_000 });
  // Fifteen tiles and a gap: exactly one of the sixteen squares shows the board behind.
  const gaps = async () => {
    let n = 0;
    for (let i = 0; i < 16; i++) if ((await pixelOf(puzzle.locator("canvas"), (i % 4) * 60 + 8, Math.floor(i / 4) * 60 + 8)) === "136,136,136") n++;
    return n;
  };
  await expect.poll(gaps).toBe(1);
});

test("!Paint draws pixels and saves a PNG that it, and the Filer, know as a picture", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  await runApp(page, "!Paint");
  // It asks for the new picture's size: 32 by 32 unless told otherwise, shown at 8:1.
  await page.locator('.window[data-kind="form"] button[data-name="ok"]').click({ timeout: 60_000 });
  const paint = canvasOf(page, /^(\* )?Untitled$/);
  await expect(paint).toHaveCount(1, { timeout: 60_000 });
  const canvas = paint.locator("canvas");
  // Choose red (fifth in the palette: third row, first column), then draw a short line.
  await canvas.click({ position: { x: 279, y: 83 } });
  const at = (await canvas.boundingBox())!;
  await page.mouse.move(at.x + 55, at.y + 55);
  await page.mouse.down();
  await page.mouse.move(at.x + 85, at.y + 55, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => pixelOf(canvas, 57, 53)).toBe("221,0,0");
  // Save it by typing a path.
  await canvas.click({ button: "right", position: { x: 100, y: 200 } });
  await page.locator('.menu .entry[data-text="Save"]').hover();
  await page.locator('.menu .entry[data-text="PNG"]').hover();
  const save = page.locator('.window[data-kind="save"], .menu-save:visible');
  await save.locator("input").fill("/home/dot.png");
  await save.locator("input").press("Enter");
  await expect(canvasOf(page, /^\/home\/dot\.png$/)).toHaveCount(1);
  await canvasOf(page, /^\/home\/dot\.png$/).locator(".close").click();
  await expect(page.locator('.window[data-kind="canvas"]')).toHaveCount(0);
  // The Filer shows it as a picture, and a double-click shows it in Images: the whole picture as large as its
  // window allows (160 high: five times), the red line there, and the clear part on a chequered ground.
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  await expect(item(home, "dot.png")).toHaveAttribute("data-sprite", "file_png");
  await item(home, "dot.png").dblclick();
  const shown = page.locator('.window[data-kind="canvas"]').filter({ has: page.locator(".title", { hasText: /^dot\.png - 32 x 32 / }) });
  await expect(shown.locator(".title")).toHaveText("dot.png - 32 x 32 (500%)", { timeout: 60_000 });
  const count = (rgb: string) => shown.locator("canvas").evaluate((c, want) => {
    const d = (c as HTMLCanvasElement).getContext("2d")!.getImageData(0, 0, (c as HTMLCanvasElement).width, (c as HTMLCanvasElement).height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (`${d[i]},${d[i + 1]},${d[i + 2]}` === want) n++;
    return n;
  }, rgb);
  await expect.poll(() => count("221,0,0")).toBeGreaterThan(5);
  expect([await count("255,255,255"), await count("204,204,204")].every((n) => n > 1000)).toBe(true);
  // 1 is its actual size, and the wheel zooms in from there; F fits it again.
  await shown.locator("canvas").click({ position: { x: 120, y: 80 } });
  await page.keyboard.press("1");
  await expect(shown.locator(".title")).toHaveText("dot.png - 32 x 32 (100%)");
  await page.mouse.wheel(0, -100);
  await expect(shown.locator(".title")).toHaveText("dot.png - 32 x 32 (125%)");
  await page.keyboard.press("f");
  await expect(shown.locator(".title")).toHaveText("dot.png - 32 x 32 (500%)");
  // Edit in Paint, on its menu, opens it in Paint again.
  await shown.locator("canvas").click({ button: "right", position: { x: 120, y: 80 } });
  await page.locator('.menu .entry[data-text="Edit in Paint"]').click();
  const again = canvasOf(page, /^\/home\/dot\.png$/);
  await expect(again).toHaveCount(1, { timeout: 60_000 });
  await expect.poll(() => pixelOf(again.locator("canvas"), 57, 53)).toBe("221,0,0");
  expect(await pixelOf(again.locator("canvas"), 150, 150)).not.toBe("221,0,0");
});

// ---- Files and time ---------------------------------------------------------------------------------

test("Filer: Stamp, Set type and Access; a protected file cannot be written; Apps cannot be changed", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  await sh(page, term, "echo hello > /home/note.txt; touch -d '2001-02-03 04:05:06' /home/note.txt");
  // touch sets the date, and the Filer's full info shows it.
  expect(await sh(page, term, "date -r /home/note.txt +%Y-%m-%d")).toContain("2001-02-03");
  // The terminal goes down and to the right, so that the viewer and it do not cover each other's working parts.
  await moveBy(page, term, 520, 230);
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  await menu(page, home.locator(".content"), ["Display", "Full info"]);
  await expect(item(home, "note.txt")).toContainText("2001-02-03");
  const toTerminal = () => term.locator(".content").click({ position: { x: 500, y: 300 } });
  // Stamp brings it up to date.
  await menu(page, item(home, "note.txt"), ["File 'note.txt'", "Stamp"]);
  await expect(item(home, "note.txt")).toContainText(String(new Date().getFullYear()));
  // Protected: the shell cannot write to it until the protection is taken off again.
  await menu(page, item(home, "note.txt"), ["File 'note.txt'", "Access", "Protected"]);
  await toTerminal();
  // (The Filer hears the choice after the menu has gone, on a busy machine most of a second later: wait for it, five seconds at most.)
  const mode = (is: string) => `for i in $(seq 50); do [ $(stat -c %a /home/note.txt) = ${is} ] && break; sleep 0.1; done`;
  expect(await sh(page, term, `${mode("444")}; echo more >> /home/note.txt`)).toMatch(/Permission denied/);
  await menu(page, item(home, "note.txt"), ["File 'note.txt'", "Access", "Protected"]);
  await toTerminal();
  expect(await sh(page, term, `${mode("644")}; echo more >> /home/note.txt; cat /home/note.txt`)).toBe("hello\nmore\n");
  // chmod does the same from the shell.
  expect(await sh(page, term, "chmod a-w /home/note.txt; echo x >> /home/note.txt; chmod u+w /home/note.txt")).toMatch(/Permission denied/);
  // Set type changes the extension.
  await menu(page, item(home, "note.txt"), ["File 'note.txt'", "Set type"], "md");
  await expect(item(home, "note.md")).toBeVisible();
  await expect(item(home, "note.txt")).toHaveCount(0);
  // Nothing in Apps can be stamped: it is read-only.
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await menu(page, item(viewer(page, "/apps"), "!Edit"), ["App. '!Edit'", "Stamp"]);
  await expect(box(page).locator("p")).toHaveText("Could not stamp '!Edit': the filing system is read-only.");
});

test("file types are the Filer's: !Boot files, the filer command, Set run action and Configure; the tab open mode enables tabs", async ({ page }) => {
  test.setTimeout(180_000);
  await boot(page);
  const term = await openTerminal(page);
  const types = (grep: string) => sh(page, term, `filer types | tr '\\t' = | grep ${grep}`);
  // The applications' !Boot files (plain `filer` lines, acted on by the Filer itself) filled the table; nothing is in the system variables.
  await expect.poll(() => types("txt"), { timeout: 30_000 }).toBe("txt=/apps/!Edit/!Run\n");
  expect(await sh(page, term, "echo '*show' | pysh | grep -c -e RunType -e 'Dir '")).toBe("0\n");
  // From a shell: a type set, listed and taken away; the trusted commands are refused there.
  expect(await sh(page, term, "filer type .Note /bin/echo hello && filer types | tr '\\t' = | grep note")).toBe("note=/bin/echo hello\n");
  expect(await sh(page, term, "filer untype note; filer types | grep -c note")).toBe("0\n");
  // A second way to open a type (`filer openwith`, an entry of a file's menu): listed (one whose --if file is missing too, which a menu leaves out), taken away.
  expect(await sh(page, term, "filer openwith .Note 'Say it' /bin/echo hi && filer openwiths | tr '\\t' = | grep note")).toBe("note=Say it=/bin/echo hi\n");
  expect(await sh(page, term, "filer openwith note Nothing --if /usr/bin/none /bin/echo; filer openwiths | grep -c Nothing")).toBe("1\n");
  expect(await sh(page, term, "filer unopenwith note; filer openwiths | grep -c note")).toBe("0\n");
  expect(await sh(page, term, "filer grant ossys:desktop/windows@0.1")).toBe("filer: only the !Boot of an application in /apps may grant an interface\n");
  expect(await sh(page, term, "filer service /home/x.json")).toBe("filer: only the !Boot of an application in /apps may declare a service\n");
  // Set run action...: an application dropped on the box runs files of that type from then on.
  await sh(page, term, "echo hi > /home/a.zzz; mkdir /home/dir");
  await moveBy(page, term, 520, 300);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  const apps = viewer(page, "/apps");
  await expect(item(apps, "!Edit")).toBeVisible({ timeout: 30_000 });
  await moveBy(page, apps, 600, -40);
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  await menu(page, item(home, "a.zzz"), ["File 'a.zzz'", "Set run action..."]);
  const asking = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: /^Set run action$/ }) });
  await expect(asking).toContainText("Files of type 'zzz' are run by:");
  await moveBy(page, asking, 300, 330);
  const onto = (await asking.locator(".content").boundingBox())!;
  await dragTo(page, item(apps, "!Edit"), onto.x + onto.width / 2, onto.y + onto.height / 2);
  await expect(asking).toHaveCount(0);
  await item(home, "a.zzz").dblclick();
  await expect(editor(page).locator(".title")).toHaveText("/home/a.zzz", { timeout: 30_000 });
  await editor(page).locator(".close").click();
  const toTerminal = () => term.locator(".content").click({ position: { x: 300, y: 200 } });
  await toTerminal();
  expect(await types("zzz")).toBe("zzz=/apps/!Edit/!Run\n");
  // Configure's File types lists the table; Remove on a type's menu takes its action away.
  await sh(page, term, "'/apps/!Configure/!Run' 'File types' &");
  const list = viewer(page, "File types configuration");
  await expect(item(list, "zzz")).toContainText("/apps/!Edit/!Run", { timeout: 60_000 });
  await menu(page, item(list, "zzz"), "Remove");
  await expect(item(list, "zzz")).toHaveCount(0);
  await list.locator('button[data-name="set"]').click();
  // Classic has no tabs until they are enabled: choosing the tab open mode in Configure ticks "Tabs enabled" with it,
  // and a directory then opens as a tab in the frame it was opened from.
  await toTerminal();
  await sh(page, term, "'/apps/!Configure/!Run' Filer &");
  const pane = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: /^Filer configuration$/ }) });
  await expect(pane.locator('input[data-name="windows.tabs"]')).not.toBeChecked({ timeout: 60_000 });
  await pane.locator('input[data-name="filer.open"][value="A new tab"]').check();
  await expect(pane.locator('input[data-name="windows.tabs"]')).toBeChecked();
  await expect(pane.locator('input[data-name="filer.open"][value="A new tab"]')).toBeChecked();
  await pane.locator('button[data-name="set"]').click();
  await expect(pane).toHaveCount(0);
  await item(home, "dir").dblclick();
  await expect(page.locator(".window:has(.tabstrip) .tabstrip .tab")).toHaveCount(2);
  await expect(page.locator('.window[data-kind="icons"][data-help^="/home/dir"]:not(.tab-hidden)')).toBeVisible();
});

test("scheduled tasks: Configure's section and crontab keep one file, each showing what the other did", async ({ page }) => {
  test.setTimeout(180_000);
  await boot(page);
  const term = await openTerminal(page);
  const toTerminal = () => term.locator(".content").click({ position: { x: 300, y: 200 } });
  // The cron service is a boot service, running from the start.
  await expect.poll(() => sh(page, term, "pgrep -c crond"), { timeout: 30_000 }).toBe("1\n");
  // A task given to crontab is listed by the section, in words.
  await sh(page, term, "echo '*/5 * * * * echo five' | crontab -");
  await sh(page, term, "'/apps/!Configure/!Run' 'Scheduled tasks' &");
  const pane = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: /^Scheduled tasks configuration$/ }) });
  await expect(pane).toContainText("Every 5 minutes: echo five", { timeout: 60_000 });
  await moveBy(page, pane, 0, 260);
  const toPane = async () => {
    await toFront(pane);
    await expect(pane).toHaveClass(/\bfocused\b/);
  };
  // One added in the terminal while the pane is open shows at once.
  await toTerminal();
  await sh(page, term, "(crontab -l; echo '0 9 * * 1-5 echo nine') | crontab -");
  await expect(pane).toContainText("Weekdays at 09:00: echo nine");
  await toPane();
  // Removed in the pane, it is gone from the file; one added there is in it.
  await pickFrom(pane.locator('select[data-name="task"]'), "1. Every 5 minutes: echo five");
  await pane.locator('button[data-name="remove"]').click();
  await expect(pane).not.toContainText("echo five");
  await pane.locator('button[data-name="add"]').click();
  const task = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: /^New task$/ }) });
  await task.locator('input[data-name="time"]').fill("07:30");
  await task.locator('input[data-name="command"]').fill("echo seven >> /tmp/seven");
  await task.locator('input[data-name="missed"]').check();
  await task.locator('button[data-name="ok"]').click();
  await expect(task).toHaveCount(0);
  await expect(pane).toContainText("Every day at 07:30: echo seven >> /tmp/seven");
  await expect(pane).toContainText("Run if missed.");
  // Run now: the service runs it, and the pane shows how it ended.
  await pickFrom(pane.locator('select[data-name="task"]'), "2. Every day at 07:30: echo seven >> /tmp/seven");
  await pane.locator('button[data-name="run"]').click();
  await expect(pane).toContainText(/Every day at 07:30: echo seven >> \/tmp\/seven +\(Last run [^)]*: exit 0\. Run if missed\.\)/);
  await toTerminal();
  expect(await sh(page, term, "crontab -l; cat /tmp/seven")).toBe("0 9 * * 1-5 echo nine\n# run-if-missed\n30 7 * * * echo seven >> /tmp/seven\nseven\n");
});

test("filer backdrop shows a picture again when it is rewritten, from a shell and from cron; filer pin, unpin and pins; XPlanet's Set as background", async ({ page }) => {
  test.setTimeout(240_000);
  await boot(page);
  const term = await openTerminal(page);
  const toTerminal = () => term.locator(".content").click({ position: { x: 300, y: 200 } });
  /** The backdrop as the page shows it: its mode, and the picture's size and a hash of its bytes. */
  const shown = () => page.evaluate(async () => {
    const d = document.querySelector("#desktop") as HTMLElement;
    const url = /url\("(.*)"\)/.exec(d.style.getPropertyValue("--backdrop-picture"))?.[1];
    if (!url) return d.dataset.backdrop ?? "";
    const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
    let hash = 0;
    for (const b of bytes) hash = (hash * 31 + b) >>> 0;
    return `${d.dataset.backdrop} ${bytes.length} ${hash}`;
  });
  // Two pictures of the same size under one name, made by xplanet: noon, then midnight.
  const draw = (when: string) => `xplanet -num_times 1 -geometry 96x48 -projection rectangular -date 20260621.${when} -output /home/b.png`;
  expect(await sh(page, term, `${draw("120000")} && filer backdrop b.png --centred; echo $?; filer backdrop`)).toBe("0\npicture /home/b.png (Centred)\n");
  await expect.poll(shown, { timeout: 30_000 }).toMatch(/^centred \d+ \d+$/);
  const noon = await shown();
  // The same path set again after the file changed: the new picture, not a kept copy.
  expect(await sh(page, term, `${draw("000000")} && filer backdrop /home/b.png; echo $?`)).toBe("0\n");
  await expect.poll(shown, { timeout: 30_000 }).not.toBe(noon);
  expect(await shown()).toMatch(/^centred \d+ \d+$/);
  // What is not a picture is refused, and nothing changes; a texture, and none.
  expect(await sh(page, term, "echo hi > x.png; filer backdrop x.png; echo $?")).toBe("filer: '/home/x.png' is not a picture (PNG, JPEG, GIF, WebP or SVG)\n1\n");
  expect(await sh(page, term, "filer backdrop nothing.png 2>&1 | cut -d: -f1-2")).toBe("filer: '/home/nothing.png'\n");
  expect(await sh(page, term, "filer backdrop --texture velvet; echo $?")).toBe(
    "filer: there is no texture 'velvet' (there are: Brushed metal, Canvas, Clouds, Dusk, Granite, Lagoon, Marble, Moss, Paper, Sand, Slate, Stone, Water)\n1\n");
  expect(await sh(page, term, "filer backdrop --texture brushed-metal; filer backdrop; filer backdrop --none; filer backdrop")).toBe("texture Brushed metal\nnone\n");
  await expect.poll(shown).toBe("none");
  // From cron: a job (here run now through the service's socket, as Configure's Run now does), with no terminal.
  await sh(page, term, `${draw("120000")}; echo '0 0 1 1 * filer backdrop /home/b.png --scaled' | crontab -`);
  // (The job's key: the FNV-1a hash of its text, as cron.h has it.)
  let key = 2166136261;
  for (const c of Buffer.from("0 0 1 1 * filer backdrop /home/b.png --scaled")) key = Math.imul(key ^ c, 16777619) >>> 0;
  expect(await sh(page, term, `python3 -c "import socket; s = socket.socket(socket.AF_UNIX); s.connect('\\0ossys-cron'); s.sendall(b'run ${key.toString(16).padStart(8, "0")}\\n'); print(s.recv(99).decode().split()[0])"`)).toBe("ok\n");
  await expect.poll(shown, { timeout: 30_000 }).toBe(noon.replace("centred", "scaled"));
  expect(await sh(page, term, "crontab -r; filer backdrop")).toBe("picture /home/b.png (Scaled)\n");
  // Pins: where a drop would go, at a place given, listed, taken off; what does not exist is refused.
  await sh(page, term, "mkdir -p d; filer pin /home/b.png && filer pin d 300 200");
  expect(await sh(page, term, "filer pins | tr '\\t' ,")).toBe("16,16,/home/b.png\n300,200,/home/d\n");
  await expect(page.locator("#pinboard .item")).toHaveCount(2);
  expect(await sh(page, term, "filer pin c.png 2>&1 | cut -d: -f1-2")).toBe("filer: '/home/c.png'\n");
  expect(await sh(page, term, "filer pin b.png 40 x")).toBe("filer: a place on the pinboard is two whole numbers, x and y\n");
  expect(await sh(page, term, "filer unpin b.png; filer unpin b.png")).toBe("filer: '/home/b.png' is not pinned\n");
  expect(await sh(page, term, "filer pins | tr '\\t' ,")).toBe("300,200,/home/d\n");
  await expect(page.locator("#pinboard .item")).toHaveCount(1);
  await sh(page, term, "filer unpin /home/d");
  // XPlanet (Apps ▸ Games): the Earth in a window, and Set as background on its menu.
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "Games").dblclick();
  await item(viewer(page, "/apps/Games"), "!XPlanet").dblclick();
  const planet = canvasOf(page, /^XPlanet: Earth at \d\d:\d\d$/);
  await expect(planet).toBeVisible({ timeout: 60_000 });
  const canvas = planet.locator("canvas");
  // (Drawn: the middle of the globe is not black.)
  await expect.poll(() => canvas.evaluate((c) => { const k = c as HTMLCanvasElement; return [...k.getContext("2d")!.getImageData(k.width / 2 - 20, k.height / 2 - 20, 40, 40).data].some((v, i) => i % 4 < 3 && v > 40); }), { timeout: 30_000 }).toBe(true);
  await menu(page, canvas, "Set as background");
  await expect.poll(shown, { timeout: 60_000 }).not.toBe(noon.replace("centred", "scaled"));
  // (Closing its window ends it.)
  await planet.locator(".close").click();
  await expect(planet).toHaveCount(0);
  for (const dir of ["/apps/Games", "/apps"]) await viewer(page, dir).locator(".close").click();
  await toTerminal();
  expect(await sh(page, term, "filer backdrop")).toBe("picture /home/.cache/xplanet/earth.png (Scaled)\n");
  await expect.poll(() => sh(page, term, "pgrep -fc XPlanet"), { timeout: 10_000 }).toBe("0\n");
  // After a restart the picture is shown from what the page kept, though /home (here in memory) no longer has it.
  const earth = await shown();
  await boot(page);
  await expect.poll(shown, { timeout: 30_000 }).toBe(earth);
});

test.describe("in another time zone", () => {
  test.use({ timezoneId: "Europe/Paris" });
  test("programs follow the browser's time zone, and Configure chooses another", async ({ page }) => {
    test.setTimeout(150_000);
    await boot(page);
    const term = await openTerminal(page);
    expect(await sh(page, term, "echo $TZ")).toBe("CET-1CEST,M3.5.0,M10.5.0/3\n");
    expect(await sh(page, term, "date -d @1782907200 '+%H:%M %Z'")).toBe("14:00 CEST\n");
    expect(await sh(page, term, `python -c "import time; print(time.strftime('%H:%M %Z', time.localtime(1782907200)))"`)).toBe("14:00 CEST\n");
    // Configure's System pane chooses a zone; programs started afterwards use it.
    await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
    await item(viewer(page, "/apps"), "!Configure").dblclick();
    const config = viewer(page, "Configuration");
    await item(config, "System").dblclick({ timeout: 60_000 });
    const pane = page.locator('.window[data-kind="form"]');
    await expect(pane.locator('select[data-name="time.zone"]')).toHaveValue("Automatic");
    await pickFrom(pane.locator('select[data-name="time.zone"]'), "Asia/Tokyo");
    await pane.locator('button[data-name="set"]').click();
    await expect(pane).toHaveCount(0);
    const fresh = await openTerminal(page);
    expect(await sh(page, fresh, "date -d @1782907200 '+%H:%M %Z'")).toBe("21:00 JST\n");
  });
});

test("!Help says what is under the pointer; !Chars types into the window last typed in", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  // Apps goes to the bottom right, clear of the windows that will open.
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await moveBy(page, viewer(page, "/apps"), 760, 330);
  await runApp(page, "!Edit");
  const area = editor(page).locator("textarea");
  await expect(editor(page).locator(".title")).toHaveText("Untitled", { timeout: 60_000 });
  await area.fill("caf");
  await page.keyboard.press("End");
  // Chars: a click on a character types it where the typing last was.
  await runApp(page, "!Chars");
  const chars = page.locator('.window[aria-label="Chars"]');
  await expect(chars).toBeVisible({ timeout: 60_000 });
  // é is U+00E9: after the 94 ASCII characters come those from U+00A1, less the soft hyphen.
  const index = 94 + (0xe9 - 0xa1) - 1;
  await chars.locator("canvas").click({ position: { x: (index % 16) * 26 + 13, y: Math.floor(index / 16) * 26 + 13 } });
  await expect(area).toHaveValue("café");
  await expect(editor(page).locator(".title")).toHaveText("* Untitled");
  await chars.locator(".titlebar .close").click();
  // (Its console, which never showed, goes when the program has ended.)
  await expect(page.locator('.window[aria-label="Chars"], .window[aria-label="!Chars"]')).toHaveCount(0);
  // In a terminal too.
  const term = await openTerminal(page);
  await page.keyboard.type("echo ");
  await runApp(page, "!Chars");
  await expect(chars).toBeVisible({ timeout: 60_000 });
  await chars.locator("canvas").click({ position: { x: 3 * 26 + 13, y: 13 } });
  await expect(textOf(term)).toHaveText(/echo \$$/);
  await chars.locator(".titlebar .close").click();

  // Help: an icon on the bar, and a window that describes what the pointer is over.
  await runApp(page, "!Help");
  const help = page.locator('.window[aria-label="Help"]');
  await expect(help).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('#iconbar-right .icon[data-icon-name="Help"]')).toBeVisible();
  await moveBy(page, help, 640, 60);
  /** What the Help window shows is drawn, so the test listens to what the desktop says instead. */
  const said = async (over: Locator) => {
    await over.hover();
    await page.mouse.move(0, 0, { steps: 2 });
    await over.hover();
    return page.evaluate(() => new Promise<string>((done) => setTimeout(() => done((document.querySelector("#desktop") as HTMLElement).dataset.helpSaid ?? ""), 400)));
  };
  expect(await said(editor(page).locator(".titlebar .close"))).toBe("This is the close icon. Click to close the window.");
  expect(await said(page.locator('#iconbar .icon[data-icon-name="Files"]'))).toMatch(/^This is the Files icon\./);
  expect(await said(term.locator(".content"))).toBe("This is a terminal. Type commands at the prompt; drag to select text; press the menu button for the Terminal menu.");
  expect(await said(help.locator("canvas"))).toBe("This is the Help window. It says what the pointer is over.");
  // The words reach the window: its picture changes from the idle message.
  const ink = () => help.locator("canvas").evaluate((c) => { const d = (c as HTMLCanvasElement).getContext("2d")!.getImageData(0, 0, 380, 112).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i]! < 100) n++; return n; });
  const before = await ink();
  await said(editor(page).locator(".titlebar .iconise"));
  await expect.poll(ink).not.toBe(before);
  // Quit from the icon's menu.
  await page.locator('#iconbar-right .icon[data-icon-name="Help"]').click({ button: "right" });
  await page.locator('.menu .entry[data-text="Quit"]').click();
  await expect(help).toHaveCount(0);
  await expect(page.locator('#iconbar-right .icon[data-icon-name="Help"]')).toHaveCount(0);
});

test("the OSSys menu has System info; a message box shows whose message it is", async ({ page }) => {
  await boot(page);
  await page.locator('#iconbar-system .icon').click({ button: "right" });
  const entry = page.locator('.menu .entry[data-text="System info"]');
  await entry.hover();
  await expect(entry.locator(".menu-info")).toContainText("System information");
  await expect(entry.locator(".menu-info")).toContainText(/Browser: (Chrome|Firefox) \d+/);
  await expect(entry.locator(".menu-info")).toContainText(/Time zone: \S+/);
  // (Headless Chromium has SwiftShader; headless Firefox here has llvmpipe through the container's X display, or none.)
  await expect(entry.locator(".menu-info")).toContainText(/Graphics: (OpenGL ES 3\.0 on WebGL 2( \(.+\))?|software \(no OpenGL\))/);
  // What's new: a link beside the version, and an entry of the menu, each opening the release notes in a new tab at this
  // version's release (the development server's page shows what is not yet released too).
  await expect(entry.locator(".menu-info a").first()).toHaveAttribute("href", /\/changelog\.html#[0-9.]+$/);
  // And the Source code page and the page's notices of others' work (ADR 0111), links alike.
  await expect(entry.locator(".menu-info a").nth(1)).toHaveAttribute("href", /\/source\.html$/);
  await expect(entry.locator(".menu-info a").nth(2)).toHaveAttribute("href", /\/THIRD-PARTY-NOTICES\.txt$/);
  const tab = page.context().waitForEvent("page");
  await page.locator('.menu .entry[data-text="What\'s new..."]').click();
  const notes = await tab;
  await expect(notes).toHaveURL(/\/changelog\.html#[0-9.]+$/);
  await expect(notes.locator("h1")).toHaveText("What's new in OSSys");
  await expect(notes.locator("h2.unreleased")).toContainText("not yet released");
  await notes.close();
  await page.locator('#iconbar-system .icon').click({ button: "right" });
  // Check for updates: the dev server has no service worker, and the box says so plainly.
  await page.locator('.menu .entry[data-text="Check for updates"]').click();
  await expect(box(page).locator("p")).toHaveText("Could not check for updates: this page has no service worker to update (as under the development server).");
  await box(page).locator("button", { hasText: "OK" }).click();
  // A message from the Filer carries a sprite beside its words.
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await menu(page, viewer(page, "/apps").locator(".content"), "New directory", "Nope");
  await expect(box(page).locator("p")).toHaveText("Could not make 'Nope': the filing system is read-only.");
  await expect(box(page).locator('img.sprite[data-sprite-name="!filer"]')).toBeVisible();
});

test("Show log shows the kernel's messages and the programs' together", async ({ page }) => {
  await boot(page);
  const term = await openTerminal(page);
  // (And a line a few seconds later, while the window is open.)
  expect(await sh(page, term, "logger -t e2e hello from the browser; (sleep 4; logger -t e2e and again) & dmesg | grep -c 'loaded Wimp'")).toMatch(/(^|\n)1\n$/);
  await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
  await page.locator('.menu .entry[data-text="Show log"]').click();
  const log = page.locator('.window[data-kind="document"]').filter({ has: page.locator(".titlebar", { hasText: "System log" }) });
  const text = log.frameLocator("iframe.reader").locator("pre");
  await expect(text).toContainText(/program +e2e: hello from the browser/);
  await expect(text).toContainText(/kernel +Kernel: loaded Wimp/);
  // Brought up to date while it is open.
  await expect(text).toContainText(/program +e2e: and again/, { timeout: 10_000 });
});

test("the look: window tools are drawn from sprites, and Configure turns the textures off", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const desktop = page.locator("#desktop");
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  // Each tool's picture is a sprite from /sys/sprites, handed to the style sheet.
  await expect(desktop).toHaveClass(/tools/);
  for (const tool of ["close", "back", "iconise", "toggle"]) {
    await expect.poll(() => home.locator(`.titlebar .${tool}`).evaluate((b) => getComputedStyle(b, "::before").backgroundImage)).toMatch(/^url\("blob:/);
  }
  await expect.poll(() => home.locator(".resize").evaluate((b) => getComputedStyle(b, "::before").backgroundImage)).toMatch(/^url\("blob:/);
  // The greys are textured until Configure says otherwise.
  const texture = () => page.locator("#iconbar").evaluate((b) => getComputedStyle(b).backgroundImage);
  expect(await texture()).toMatch(/^url\("data:image\/svg/);
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "!Configure").dblclick();
  await item(viewer(page, "Configuration"), "Look and feel").dblclick({ timeout: 60_000 });
  const pane = page.locator('.window[data-kind="form"]');
  await pane.locator('input[data-name="windows.textures"]').uncheck();
  await pane.locator('button[data-name="set"]').click();
  await expect.poll(texture).toBe("none");
});


// A file dragged in from the computer and dropped on the desktop must not make the browser open it in the
// tab, which would end the session.
test("a file dropped on the desktop from the computer leaves OSSys running", async ({ page }) => {
  await boot(page);
  const dropped = await page.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File(["hello"], "note.txt", { type: "text/plain" }));
    const target = document.querySelector("#desktop") ?? document.body;
    target.dispatchEvent(new DragEvent("dragover", { dataTransfer: data, bubbles: true, cancelable: true }));
    return !target.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
  });
  expect(dropped).toBe(true);
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop");
});

// ---- Files in and out of the computer (HostFS) ---------------------------------------

/** Drops files from "the computer" at the middle of `on`, as the browser would hand them to the page. */
async function dropFiles(page: Page, on: Locator, files: [string, string][]) {
  const at = (await on.boundingBox())!;
  await page.evaluate(({ files, x, y }) => {
    const data = new DataTransfer();
    for (const [name, text] of files) data.items.add(new File([text], name, { type: "text/plain" }));
    const target = document.elementFromPoint(x, y)!;
    target.dispatchEvent(new DragEvent("dragover", { dataTransfer: data, bubbles: true, cancelable: true, clientX: x, clientY: y }));
    target.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true, clientX: x, clientY: y }));
  }, { files, x: at.x + at.width / 2, y: at.y + at.height / 2 });
}

test("files from the computer: dropped on a viewer they are copied in, on the backdrop into /home and pinned; Download makes a browser download", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  await expect(home).toHaveCount(1);
  await dropFiles(page, home.locator(".content"), [["dropped.txt", "from the computer"]]);
  await expect(item(home, "dropped.txt")).toBeVisible({ timeout: 30_000 });
  // On the backdrop: copied into /home, and the copy pinned.
  await home.locator(".close").click();
  await dropFiles(page, page.locator("#pinboard"), [["pinned.txt", "pin me"]]);
  await expect(page.locator("#pinboard .item span", { hasText: "pinned.txt" })).toBeVisible({ timeout: 30_000 });
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  await expect(item(viewer(page, "/home"), "pinned.txt")).toBeVisible();
  // Out: Download on the file's menu saves it in the browser's downloads, straight away (the menu was the user's act).
  const saved = page.waitForEvent("download");
  await menu(page, item(viewer(page, "/home"), "dropped.txt"), ["File 'dropped.txt'", "Download"]);
  const download = await saved;
  expect(download.suggestedFilename()).toBe("dropped.txt");
  expect(await (await download.createReadStream()).toArray().then((b) => Buffer.concat(b).toString())).toBe("from the computer");
});

/** Stands in for the browser's print dialog (which no test can answer): what the page asked to print, its frame and the PDF's first bytes. */
async function watchPrints(page: Page) {
  await page.addInitScript(() => {
    const seen: { name: string; head: string; size: number; inPage: boolean }[] = [];
    (window as unknown as { __printed: typeof seen }).__printed = seen;
    (window as unknown as { __ossysPrint: (frame: HTMLIFrameElement, name: string) => void }).__ossysPrint = (frame, name) => {
      void fetch(frame.src).then((r) => r.arrayBuffer()).then((b) => seen.push({ name, head: new TextDecoder().decode(b.slice(0, 5)), size: b.byteLength, inPage: frame.isConnected }));
    };
  });
}
const printed = (page: Page) => page.evaluate(() => (window as unknown as { __printed: { name: string; head: string; size: number; inPage: boolean }[] }).__printed);

test("lpr: a text file and a PDF reach the page, which asks first (no window of the program was acted on) and prints each from a frame", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium prints from a frame (Firefox: a tab); the dialog cannot be driven in either");
  test.setTimeout(120_000);
  await watchPrints(page);
  await boot(page);
  const term = await openTerminal(page);
  expect(await sh(page, term, "lpstat -d")).toBe("system default destination: Chrome\n");
  // (What is typed in a Terminal goes to the shell's terminal, not to a window of lpr's or its parents': a while after
  // the Terminal's icon was clicked, nothing the user did was to lpr or a program it came from.)
  expect(await sh(page, term, "printf 'Print me\\n' > /tmp/p.txt; sleep 3; lpr /tmp/p.txt; echo $?")).toBe("0\n");
  const ask = page.locator(".window.ask-open");
  await expect(ask).toContainText("A program asks to print:", { timeout: 15_000 });
  await expect(ask).toContainText("p.txt.pdf");
  await ask.locator("button", { hasText: "Print..." }).click();
  await expect.poll(() => printed(page)).toEqual([{ name: "p.txt.pdf", head: "%PDF-", size: expect.any(Number), inPage: true }]);
  await expect(page.locator('iframe[data-print="p.txt.pdf"]')).toHaveCount(1);
  // A PDF goes as it is: the same bytes.
  await term.locator(".titlebar .title").click();
  const made = await sh(page, term, "printf '%%!PS\\nshowpage\\n' | ps2pdf - /tmp/a.pdf; stat -c %s /tmp/a.pdf");
  expect(await sh(page, term, "sleep 3; lpr /tmp/a.pdf; echo $?")).toBe("0\n");
  await expect(ask).toContainText("a.pdf", { timeout: 15_000 });
  await ask.locator("button", { hasText: "Print..." }).click();
  await expect.poll(async () => (await printed(page)).map((p) => `${p.name} ${p.head} ${p.size}`)).toEqual([expect.stringMatching(/^p\.txt\.pdf /), `a.pdf %PDF- ${made.trim()}`]);
});

test("Upload on the Filer's menu opens the browser's chooser and copies what was chosen into the viewer's directory; /host lists nothing", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  await expect(home).toHaveCount(1);
  const chooser = page.waitForEvent("filechooser");
  await menu(page, home.locator(".content"), ["Upload", "Files..."]);
  await (await chooser).setFiles([{ name: "chosen.txt", mimeType: "text/plain", buffer: Buffer.from("chosen") }]);
  await expect(item(home, "chosen.txt")).toBeVisible({ timeout: 30_000 });
  // (What was brought in is reached by its path alone: /host shows nothing.)
  const term = await openTerminal(page);
  expect(await sh(page, term, "cat /home/chosen.txt; echo; ls -A /host | wc -l")).toBe("chosen\n0\n");
});

test("a file dragged out of a viewer carries Chromium's DownloadURL, a blob: URL of its bytes, and still lands within the desktop", async ({ page, browserName }) => {
  // (Offered on Windows and macOS, where Chromium acts on it; turned on here to test the mechanism. An OS-level drop cannot be made.)
  test.skip(browserName !== "chromium", "DownloadURL is Chromium's");
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    localStorage.setItem("ossys-drag-out", "on");
    window.addEventListener("dragstart", (e) => { (window as unknown as { __out: string }).__out = e.dataTransfer?.getData("DownloadURL") ?? ""; });
  });
  await boot(page);
  const term = await openTerminal(page);
  expect(await sh(page, term, "printf 'out to the computer' > out.txt")).toBe("");
  await term.locator(".close").click();
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  const home = viewer(page, "/home");
  const from = (await item(home, "out.txt").locator("img").boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  // (HostFS reads the file as the button goes down; the drag starts once it has.)
  await page.waitForTimeout(300);
  const size = page.viewportSize()!;
  await page.mouse.move(size.width - 150, size.height - 200, { steps: 8 });
  await page.mouse.up();
  // Dropped on the backdrop as any drag of an icon: pinned.
  await expect(page.locator("#pinboard .item span", { hasText: "out.txt" })).toBeVisible({ timeout: 10_000 });
  const url = await page.evaluate(() => (window as unknown as { __out: string }).__out);
  expect(url).toMatch(/^application\/octet-stream:out\.txt:blob:/);
  expect(await page.evaluate((u) => fetch(u.split(":").slice(2).join(":")).then((r) => r.text()), url)).toBe("out to the computer");
});

// ---- Window templates --------------------------------------------------------------------

test("window templates: a Templates file double-clicked opens in WinEd; a gadget dragged, its text edited in place, one dragged from the palette, undo and redo, the grid shown, and where it opens; a program makes the window by name and hears its button", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  const file = { format: "ossys-templates", version: 1, windows: { main: { title: "Main", layout: "absolute", width: 200, height: 80,
    gadgets: [{ type: "field", name: "host", x: 8, y: 8, width: 160, height: 26 }, { type: "button", name: "ok", text: "OK", x: 8, y: 40, width: 80, height: 26 }] } } };
  await sh(page, term, `printf '%s' '${JSON.stringify(file)}' > /home/Templates`);
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  await item(viewer(page, "/home"), "Templates").dblclick();
  const list = page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: "WinEd: /home/Templates" }) });
  await item(list, "main").dblclick({ timeout: 60_000 });
  const editing = page.locator('.window[data-kind="form"].editing');
  await expect(editing.locator(".title")).toHaveText("main (editing)");
  await expect(page.locator('.window[data-kind="form"] .title', { hasText: "Gadgets" })).toBeVisible();
  const form = (title: string) => page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: title }) });
  // Properties are shown only for what is selected, titled by it: nothing is yet; the window's own open from the palette.
  await expect(page.locator('.window[data-kind="form"] .title', { hasText: "- properties" })).toHaveCount(0);
  await form("Gadgets").locator('button[data-name="window"]').click();
  await expect(form("Window main - properties")).toBeVisible();
  // WinEd's windows are set out clear of one another (forms placed beside a window, desktop 0.21.0).
  const boxes = await Promise.all([list, editing, form("Gadgets"), form("Window main - properties")].map(async (w) => (await w.boundingBox())!));
  for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) {
    expect(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y, JSON.stringify([a, b])).toBe(true);
  }
  // Where the window opens (desktop 0.21.0's x and y) is a window property too.
  await form("Window main - properties").locator('input[data-name="wx"]').fill("300");
  await form("Window main - properties").locator('input[data-name="wy"]').fill("200");
  await form("Window main - properties").locator(".titlebar .close").click();
  await expect(form("Window main - properties")).toHaveCount(0);
  // Edit mode: the button does not work; dragged, it moves to the grid (4), and WinEd takes where it went.
  const ok = editing.locator('.gadget[data-gadget="ok"]');
  const at = (await ok.boundingBox())!;
  await page.mouse.move(at.x + 20, at.y + 10);
  await page.mouse.down();
  await page.mouse.move(at.x + 41, at.y + 31, { steps: 5 });
  await page.mouse.up();
  await expect(ok).toHaveClass(/selected/);
  // (The gadget's properties open, titled by its name.)
  const props = form("ok - properties");
  await expect(props.locator('input[data-name="name"]')).toHaveValue("ok");
  await expect(props.locator('input[data-name="x"]')).toHaveValue("28");
  await expect(list.locator(".title")).toHaveText("* WinEd: /home/Templates");
  // Double-clicked, its text is edited in place (desktop 0.22.0): Escape leaves it, Return keeps it.
  await ok.dblclick();
  const typing = ok.locator("input.text-edit");
  await expect(typing).toHaveValue("OK");
  await page.keyboard.type("Never");
  await page.keyboard.press("Escape");
  await expect(typing).toHaveCount(0);
  await ok.dblclick();
  await page.keyboard.type("Connect");
  await page.keyboard.press("Enter");
  await expect(ok.locator("button")).toHaveText("Connect");
  await expect(props.locator('input[data-name="text"]')).toHaveValue("Connect");
  // Undo and redo (F8, F9 in the window being edited) cover text edited in place too.
  await page.keyboard.press("F8");
  await expect(ok.locator("button")).toHaveText("OK");
  await page.keyboard.press("F9");
  await expect(ok.locator("button")).toHaveText("Connect");
  // The grid is shown while editing (desktop 0.23.0); a gadget dragged from the palette lands where it is let go, to the grid.
  expect(await editing.locator(".form-body.placed").evaluate((el) => getComputedStyle(el).backgroundImage)).toContain("radial-gradient");
  const add = (await form("Gadgets").locator('button[data-name="add-label"]').boundingBox())!;
  const body = (await editing.locator(".form-body").boundingBox())!;
  await page.mouse.move(add.x + 10, add.y + 10);
  await page.mouse.down();
  await page.mouse.move(body.x + 110, body.y + 30, { steps: 8 });
  await page.mouse.move(body.x + 110, body.y + 62, { steps: 4 });
  await page.mouse.up();
  const dropped = editing.locator('.gadget[data-gadget="label1"]');
  await expect(dropped).toHaveCSS("left", "100px");
  await expect(dropped).toHaveCSS("top", "52px");
  // The palette's Undo takes it away again (and Redo would put it back).
  await form("Gadgets").locator('button[data-name="undo"]').click();
  await expect(dropped).toHaveCount(0);
  await form("Gadgets").locator('button[data-name="redo"]').click();
  await expect(dropped).toHaveCount(1);
  await form("Gadgets").locator('button[data-name="undo"]').click();
  await expect(dropped).toHaveCount(0);
  // Nothing selected (a press on the form's background), the gadget's properties close.
  const back = (await editing.locator(".form-body").boundingBox())!;
  await page.mouse.click(back.x + back.width - 4, back.y + back.height - 4);
  await expect(props).toHaveCount(0);
  await list.dispatchEvent("pointerdown");
  await page.keyboard.press("Control+s");
  await expect(list.locator(".title")).toHaveText("WinEd: /home/Templates");
  // Undone, it is changed; redone back to as it was saved, unchanged.
  await item(list, "main").click({ button: "right" });
  await page.locator('.menu .entry[data-text="Undo"]').click();
  await expect(list.locator(".title")).toHaveText("* WinEd: /home/Templates");
  await item(list, "main").click({ button: "right" });
  await page.locator('.menu .entry[data-text="Redo"]').click();
  await expect(list.locator(".title")).toHaveText("WinEd: /home/Templates");
  await term.dispatchEvent("pointerdown");
  expect(await sh(page, term, "grep -c '\"text\": \"Connect\"\\|\"x\": 300' /home/Templates")).toBe("2\n");
  // A program loads the saved file, makes the window by name and hears its button by name.
  await term.dispatchEvent("pointerdown");
  await sh(page, term, "printf '%s\\n' 'from ossys import templates, wimp' 't = templates.load(\"/home/Templates\")' "
    + "'print(*[(g[\"x\"], g[\"y\"]) for g in t.body(\"main\")[\"gadgets\"] if g[\"name\"] == \"ok\"], flush=True)' 'w = t.create(\"main\", title=\"Loaded\")' "
    + "'while True:' '    e = templates.event(wimp.poll())' '    if e and e.kind == \"clicked\": print(\"clicked\", e.name, flush=True); break' > /tmp/t.py");
  await sh(page, term, "python /tmp/t.py > /tmp/out 2>&1 &");
  const loaded = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: /^Loaded$/ }) });
  await expect(loaded.locator('.gadget[data-gadget="ok"]')).toHaveCSS("left", "28px", { timeout: 30_000 });
  await loaded.locator('button[data-name="ok"]').click();
  await term.dispatchEvent("pointerdown");
  await expect.poll(() => sh(page, term, "cat /tmp/out"), { timeout: 20_000 }).toBe("(28, 60)\nclicked ok\n");
});

test("ResEd: a window that comes in through include is listed and edited, and saved into its Templates file; a copy to another file brings the objects it uses, renamed where the names clash", async ({ page }) => {
  test.setTimeout(150_000);
  await boot(page);
  const term = await openTerminal(page);
  const put = (path: string, data: object) => `printf '%s' '${JSON.stringify(data)}' > ${path}`;
  const win = (title: string, name: string, extra = {}) => ({ title, layout: "absolute", width: 200, height: 80, ...extra,
    gadgets: [{ type: "button", name, text: "OK", x: 8, y: 8, width: 80, height: 26 }] });
  await sh(page, term, "mkdir -p /home/a /home/b");
  await sh(page, term, put("/home/a/Templates", { format: "ossys-templates", version: 1, windows: { about: win("About", "ok") } }));
  await sh(page, term, put("/home/a/Res", { format: "ossys-res", version: 1, include: ["Templates"], objects: {
    main: { class: "Window", ...win("Main", "go"), menu: "menu" },
    lone: { class: "Window", ...win("Lone", "ok"), menu: "gone" },
    menu: { class: "Menu", entries: [{ name: "more", text: "More", submenu: "sub" }] },
    sub: { class: "Menu", entries: [{ name: "x", text: "X" }] } } }));
  await sh(page, term, put("/home/b/Res", { format: "ossys-res", version: 1, objects: { menu: { class: "Menu", entries: [] } } }));
  await sh(page, term, "/apps/Programming/!ResEd/!Run /home/a/Res &");
  const lists = (path: string) => page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: new RegExp(`^(\\* )?ResEd: ${path}$`) }) });
  const a = lists("/home/a/Res");
  const form = (title: string) => page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: title }) });
  await expect(item(a, "about")).toBeVisible({ timeout: 60_000 });
  await expect(item(a, "about")).toContainText("(Templates)");
  // The included window opens in the window editor; a change is one the Res file's history holds, and the star shows.
  await item(a, "about").dblclick();
  const editing = page.locator('.window[data-kind="form"].editing');
  await expect(editing.locator(".title")).toHaveText("about (editing)");
  await editing.locator('.gadget[data-gadget="ok"]').click();
  const props = form("ok - properties");
  await props.locator('input[data-name="text"]').fill("Fine");
  await expect(editing.locator('.gadget[data-gadget="ok"] button')).toHaveText("Fine");
  await expect(a.locator(".title")).toHaveText("* ResEd: /home/a/Res");
  await a.dispatchEvent("pointerdown");
  await a.locator('.toolbar button[data-name="save"]').click();
  await expect(a.locator(".title")).toHaveText("ResEd: /home/a/Res");
  // It went into Templates; the Res file, unchanged, was not written again (still the one line it was).
  await term.dispatchEvent("pointerdown");
  expect(await sh(page, term, "grep -c Fine /home/a/Templates; wc -l < /home/a/Res")).toBe("1\n0\n");
  // Another file: main dragged to it asks, and with Copy all brings its menu and that menu's submenu (menu is renamed menu2).
  // (Opened from a viewer, so the running ResEd has it.)
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  await item(viewer(page, "/home"), "b").dblclick();
  await item(viewer(page, "/home/b"), "Res").dblclick();
  const b = lists("/home/b/Res");
  await expect(item(b, "menu")).toBeVisible({ timeout: 60_000 });
  const at = (await b.boundingBox())!;
  await a.dispatchEvent("pointerdown");
  await dragTo(page, item(a, "main"), at.x + 60, at.y + 150);
  await expect(box(page).locator("p")).toContainText("Copy the 2 objects it uses too?");
  await box(page).locator("button", { hasText: "Copy all" }).click();
  await expect(b.locator(".title")).toHaveText("* ResEd: /home/b/Res");
  for (const n of ["main", "menu2", "sub"]) await expect(item(b, n)).toBeVisible();
  // An object copied with a reference to nothing in the other file is copied and the box names the reference; Delete of an included window is refused.
  await a.dispatchEvent("pointerdown");
  await dragTo(page, item(a, "lone"), at.x + 60, at.y + 150);
  await expect(box(page).locator("p")).toContainText("menu 'gone' of window 'lone' is not in this file");
  await box(page).locator("button", { hasText: "OK" }).click();
  await expect(item(b, "lone")).toBeVisible();
  await b.dispatchEvent("pointerdown");
  await b.locator('.toolbar button[data-name="save"]').click();
  await expect(b.locator(".title")).toHaveText("ResEd: /home/b/Res");
  await term.dispatchEvent("pointerdown");
  expect(await sh(page, term, "python -c \"import json; o = json.load(open('/home/b/Res'))['objects']; print(o['main']['menu'], o['menu2']['entries'][0]['submenu'], list(o))\"")).toBe("menu2 sub ['menu', 'main', 'menu2', 'sub', 'lone']\n");
  await a.dispatchEvent("pointerdown");
  await menu(page, item(a, "about"), "Delete");
  await expect(box(page).locator("p")).toContainText("belongs to the Templates file Templates");
  await box(page).locator("button", { hasText: "OK" }).click();
  await expect(item(a, "about")).toBeVisible();
  // Renaming an included window says where it belongs and renames it there; Undo takes it back, and the star goes with it.
  await a.dispatchEvent("pointerdown");
  await menu(page, item(a, "about"), "Rename...");
  await expect(box(page).locator("p")).toContainText("a window of Templates: it is renamed there");
  await box(page).locator("input").fill("info");
  await box(page).locator("button", { hasText: "OK" }).click();
  await expect(item(a, "info")).toBeVisible();
  await expect(a.locator(".title")).toHaveText("* ResEd: /home/a/Res");
  await menu(page, item(a, "info"), "Undo");
  await expect(item(a, "about")).toBeVisible();
  await expect(a.locator(".title")).toHaveText("ResEd: /home/a/Res");
});

test("ResEd: Paint's Res file opened, a Menu added with two entries and a window as a submenu, a gadget's validation set, properties shown as they are typed and undone as one, saved; a program loads it and hears the choice and the refusal by name", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  await sh(page, term, "cp '/apps/!Paint/Res' /home/Res");
  await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
  await item(viewer(page, "/home"), "Res").dblclick();
  const list = page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: "ResEd: /home/Res" }) });
  await expect(item(list, "icon-menu")).toBeVisible({ timeout: 60_000 });
  // New object ▸ Menu, named; its editor opens.
  await menu(page, item(list, "info"), ["New object", "Menu"]);
  await box(page).locator("input").fill("file-menu");
  await box(page).locator("button", { hasText: "OK" }).click();
  const form = (title: string) => page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: title }) });
  const ed = form("Menu file-menu - ResEd");
  await ed.locator('button[data-name="add"]').click();
  await ed.locator('input[data-name="text"]').fill("Open");
  await ed.locator('input[data-name="name"]').fill("open");
  // (Applied as typed: the entry's line in the list shows it, with no Apply.)
  await expect(ed.getByRole("radio", { name: "Open" })).toBeChecked();
  await ed.locator('button[data-name="add"]').click();
  await expect(ed.locator('input[data-name="name"]')).toHaveValue("entry2");
  await ed.locator('input[data-name="text"]').fill("New picture");
  await pickFrom(ed.locator('select[data-name="submenu"]'), "new");
  // (A window is opened by its entry, beside the window the menu was for: said so.)
  await expect(ed.locator('output[data-name="leads"]')).toContainText("opens beside the window the menu was for");
  await expect(list.locator(".title")).toHaveText("* ResEd: /home/Res");
  // The Window object in the window editor (WinEd's): the width's validation, at most 128 now.
  await item(list, "new").dblclick();
  const editing = page.locator('.window[data-kind="form"].editing');
  await expect(editing.locator(".title")).toHaveText("new (editing)");
  await editing.locator('.gadget[data-gadget="width"]').click();
  const props = form("width - properties");
  await expect(props.locator('input[data-name="vmax"]')).toHaveValue("16384");
  await props.locator('input[data-name="vmax"]').fill("128");
  // A property shows at once in the window being edited, as it is typed; the typing is one change to undo.
  await editing.locator('.gadget[data-gadget="ok"]').click();
  const okProps = form("ok - properties");
  await okProps.locator('input[data-name="text"]').clear();
  await okProps.locator('input[data-name="text"]').pressSequentially("Make");
  await expect(editing.locator('.gadget[data-gadget="ok"] button')).toHaveText("Make");
  // (One history for the file: the menu editor's Undo takes it back too.)
  await ed.locator('button[data-name="undo"]').click();
  await expect(editing.locator('.gadget[data-gadget="ok"] button')).toHaveText("OK");
  // A number that is not one is not applied, and the form says so along its bottom.
  await okProps.locator('input[data-name="x"]').fill("1a");
  await expect(okProps.locator(".status")).toHaveText("Not a number, so not applied: X");
  await expect(editing.locator('.gadget[data-gadget="ok"]')).toHaveCSS("left", "152px");
  await okProps.locator('input[data-name="x"]').fill("152");
  await expect(okProps.locator(".status")).toHaveText("");
  // Set out clear of one another.
  const boxes = await Promise.all([list, ed, editing, form("Gadgets")].map(async (w) => (await w.boundingBox())!));
  for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) {
    expect(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y, JSON.stringify([a, b])).toBe(true);
  }
  await list.dispatchEvent("pointerdown");
  await page.keyboard.press("Control+s");
  await expect(list.locator(".title")).toHaveText("ResEd: /home/Res");
  // A program loads it with the Toolbox runtime: 200 is refused now, and the menu's choice comes by name.
  await term.dispatchEvent("pointerdown");
  await sh(page, term, "printf '%s\\n' 'from ossys import toolbox' 'tb = toolbox.load(\"/home/Res\")' 'w = tb.create(\"new\")' "
    + "'print(w.check({\"width\": \"200\", \"height\": \"32\"})[0], w.check({\"width\": \"100\", \"height\": \"32\"}), flush=True)' "
    + "'tb.show_menu(\"file-menu\")' 'while True:' '    e = tb.poll()' '    if e.name: print(e.name, flush=True); break' > /tmp/r.py");
  await sh(page, term, "python /tmp/r.py > /tmp/out 2>&1 &");
  await page.locator('.menu .entry[data-text="Open"]').click({ timeout: 30_000 });
  await term.dispatchEvent("pointerdown");
  await expect.poll(() => sh(page, term, "cat /tmp/out"), { timeout: 20_000 }).toBe("width None\nfile-menu.open.chosen\n");
});

test("Configure ▸ System lists the personalities, POSIX always on; one turned off refuses new starts; one confined by its tick", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  await sh(page, term, "('/apps/!Configure/!Run' System &)");
  const pane = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: /^System configuration$/ }) });
  // Two lists: those enabled, with Disable greyed until a row that may be disabled is chosen (never POSIX's), and those disabled.
  const row = (list: string, text: RegExp) => pane.locator(`input[data-name="${list}"]`).and(pane.locator("label", { hasText: text }).locator("input"));
  const disable = pane.locator('button[data-name="pers-disable"]');
  await expect(row("pers-on", /^POSIX programs \([0-9.]+\): programs importing ossys \(always on\)$/)).toBeVisible({ timeout: 60_000 });
  await expect(pane.locator('input[data-name="pers-off"]')).toHaveCount(0);
  await expect(disable).toBeDisabled();
  // (The lists are one above the other, their rows wrapping: the pane is no wider than the other sections'.)
  expect((await pane.boundingBox())!.width).toBeLessThan(600);
  const enabled = pane.locator("fieldset.control.radio").first();
  // A row clicked is answered by the pane's owner, which sets the form's controls out again some tens of milliseconds
  // later: the lists are new elements then. `answered` waits for that, by a mark on the list that was there. Without
  // it the test went on before the answer to the click on POSIX's row (Disable is greyed before as after, so that
  // waited for nothing), and the answer arrived about when the list was scrolled: locator.evaluate finds its element,
  // then runs on it, in two steps, and scrolling a list that has just left the page does nothing (read back as 0).
  const answered = async (click: () => Promise<void>) => {
    await enabled.evaluate((el) => { el.dataset.before = "click"; });
    await click();
    await expect(pane.locator("fieldset.control.radio[data-before]")).toHaveCount(0);
  };
  // (The Terminal may lie over the pane: its controls are worked where they are.)
  await answered(() => row("pers-on", /^POSIX programs/).dispatchEvent("click"));
  await expect(row("pers-on", /^POSIX programs/)).toBeChecked();
  await expect(disable).toBeDisabled();
  // (A list scrolled down stays where it is when a row is clicked and the form's controls are made again.)
  // (As a constructed style sheet: the page's policy allows no inline <style>.)
  await page.evaluate((css) => { const sheet = new CSSStyleSheet(); sheet.replaceSync(css); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; },
    ".form-body .side-by-side > fieldset.control.radio { max-height: 2.5em !important; min-height: 0 !important; }");
  // (Laid out, and overflowing the small height, before it is scrolled.)
  await expect.poll(() => enabled.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(12);
  await enabled.evaluate((el) => { el.scrollTop = 12; });
  expect(await enabled.evaluate((el) => el.scrollTop)).toBe(12);
  await answered(() => row("pers-on", /^Node\.js programs/).dispatchEvent("click"));
  await expect(disable).toBeEnabled();
  expect(await enabled.evaluate((el) => el.scrollTop)).toBe(12);
  await disable.dispatchEvent("click");
  await expect(row("pers-off", /^Node\.js programs/)).toBeVisible();
  await expect(row("pers-on", /^Node\.js programs/)).toHaveCount(0);
  await expect(pane.locator('button[data-name="pers-enable"]')).toBeDisabled();
  // Below, a tick for each personality that can be confined (Linux's, the base's own, at least), off by default (ADR 0138).
  const confine = pane.locator('input[data-name="pers-confine-linux-x86_64"]');
  await expect(confine).not.toBeChecked();
  await expect(pane.getByText(/applies to programs started from now on/)).toBeVisible();
  await confine.dispatchEvent("click");
  await pane.locator('button[data-name="set"]').dispatchEvent("click");
  await expect(pane).toHaveCount(0);
  await term.locator(".content").click({ position: { x: 300, y: 200 } });
  expect(await sh(page, term, "node -e 'console.log(1)'; echo \"status $?\"")).toBe("node: Node.js programs are turned off (Configure ▸ System ▸ Personalities)\nstatus 126\n");
  expect(await sh(page, term, "python -c \"from ossys import wimp; print(wimp.get_option('personalities.off'), wimp.get_option('personalities.confined'))\"")).toBe("node linux-x86_64\n");
});
