import { expect, test, type Locator, type Page } from "@playwright/test";
import { typeCommand } from "./shell";

// Vim (toolchains/ports/vim) in a Terminal window and on the system console. The terminal's
// text is mirrored up to the line the cursor is on, so the whole of Vim's screen can be read
// while the cursor is on its bottom line: that is, while a `:` command is being typed.

const windows = (page: Page) => page.locator(".window");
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

/** Types a command at the shell and returns what it printed. `text` is the terminal's mirror. */
const sh = (page: Page, text: Locator, line: string) => typeCommand(page, text, line, 20_000);

/** Starts Vim from the shell and waits for its screen: empty, with the cursor at the top. */
async function startVim(page: Page, text: Locator, command: string) {
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  await expect(text).not.toHaveText(/\$ /, { timeout: 30_000 });
}

/** Types `:` and a command without pressing Return, and returns the lines of Vim's screen. */
async function colon(page: Page, text: Locator, command: string): Promise<string[]> {
  await page.keyboard.press("Escape");
  // (An earlier command line has gone: what is read below is not left over from it.)
  await expect(text).not.toHaveText(/\n:[^\n]*$/);
  await page.keyboard.type(`:${command}`);
  await expect(text).toHaveText(new RegExp(`\\n:${command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
  return ((await text.textContent()) ?? "").split("\n");
}

test("vim edits a file in a Terminal window", async ({ page }) => {
  await boot(page);
  const win = await openTerminal(page);
  const text = textOf(win);
  const shell = (await text.textContent()) ?? "";
  await startVim(page, text, "vim /home/note.txt");

  // Insert mode; the arrow keys move within the line.
  await page.keyboard.type("ihello from vm");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("i");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("a second line");
  await expect(text).toHaveText("hello from vim\na second line");

  // The whole screen: the text, a ~ for each line past its end, the status line (asked for
  // here; its ruler is from the system vimrc: line 2, column 13) and the command line.
  await colon(page, text, "set laststatus=2");
  await page.keyboard.press("Enter");
  let screen = await colon(page, text, "wq");
  expect(screen.length).toBe(24);
  expect(screen.slice(0, 3)).toEqual(["hello from vim", "a second line", "~"]);
  expect(screen.slice(2, 22).every((line) => line === "~")).toBe(true);
  expect(screen[22]).toMatch(/^note\.txt \[\+\]\s+2,13\s+All$/);
  await page.keyboard.press("Enter");

  // Back at the shell, on the screen as it was, and the terminal is in order: typing is echoed.
  await expect(text).toHaveText(/\$ $/);
  expect(await text.textContent()).toBe(`${shell}vim /home/note.txt\n${shell.slice(shell.lastIndexOf("\n") + 1)}`);
  expect(await sh(page, text, "cat /home/note.txt")).toBe("hello from vim\na second line\n");
  expect(await sh(page, text, "echo sane; stty size")).toBe("sane\n24 80\n");

  // vi is the same program. It comes back to the line it was left on (kept in ~/.viminfo).
  // Visual mode, delete and undo.
  await startVim(page, text, "vi /home/note.txt");
  await expect(text).toHaveText("hello from vim\na second line");
  await page.keyboard.type("ggVjd");
  await expect(text).toHaveText("");
  screen = await colon(page, text, "");
  expect(screen[0]).toBe("");
  expect(screen[1]).toBe("~");
  await page.keyboard.press("Escape");
  await page.keyboard.type("u");
  await expect(text).toHaveText("hello from vim");
  screen = await colon(page, text, "");
  expect(screen.slice(0, 3)).toEqual(["hello from vim", "a second line", "~"]);
  await page.keyboard.press("Escape");
  await page.keyboard.type("wcwgoodbye");
  await expect(text).toHaveText("hello goodbye vim");
  await colon(page, text, "x");
  await page.keyboard.press("Enter");
  await expect(text).toHaveText(/\$ $/);
  expect(await sh(page, text, "cat /home/note.txt; ls -A /home | cat")).toBe("hello goodbye vim\na second line\n.viminfo\nnote.txt\n");
});

test("vim colours by file type, follows the window's size, runs shell commands and can be suspended", async ({ page }) => {
  await boot(page);
  const win = await openTerminal(page);
  const text = textOf(win);
  expect(await sh(page, text, "printf 'import os\\n' > /home/a.py")).toBe("");
  await startVim(page, text, "vim /home/a.py");

  // The file's type is found, the terminal has its 256 colours, and the first word is coloured as Python.
  await colon(page, text, "put =&ft . &t_Co . synIDattr(synID(1, 1, 1), 'name') . &swapfile");
  await page.keyboard.press("Enter");
  await expect(text).toHaveText("import os\npython256pythonInclude1");

  // A smaller window is a smaller screen, at once.
  expect((await colon(page, text, "")).length).toBe(24);
  await page.keyboard.press("Escape");
  const grip = (await win.locator(".resize").boundingBox())!;
  await page.mouse.move(grip.x + 8, grip.y + 8);
  await page.mouse.down();
  await page.mouse.move(grip.x - 200, grip.y - 100, { steps: 5 });
  await page.mouse.up();
  await win.locator(".content").click();
  await colon(page, text, "put =&lines . ' by ' . &columns");
  await page.keyboard.press("Enter");
  await expect(text).toHaveText(/\n\d+ by \d+$/);
  const [rows, cols] = (await text.textContent())!.split("\n").at(-1)!.split(" by ").map(Number);
  expect(rows).toBeGreaterThan(5);
  expect(rows).toBeLessThan(24);
  expect(cols).toBeGreaterThan(20);
  expect(cols).toBeLessThan(80);
  expect((await colon(page, text, "")).length).toBe(rows);
  await page.keyboard.press("Escape");

  // :! runs a command with the shell, on the ordinary screen.
  await page.keyboard.type(":!echo shelled $((6 * 7)) times");
  await page.keyboard.press("Enter");
  await expect(text).toHaveText(/\nshelled 42 times\n\nPress ENTER or type command to continue$/);
  await page.keyboard.press("Enter");

  // Ctrl-Z stops Vim and gives the shell back; fg carries on where it was.
  await page.keyboard.press("Control+z");
  await expect(text).toHaveText(/Stopped +vim \/home\/a\.py\n.*\$ $/);
  expect(await sh(page, text, "echo in between")).toBe("in between\n");
  await page.keyboard.type("fg");
  await page.keyboard.press("Enter");
  await expect(text).not.toHaveText(/\$ $/);
  await colon(page, text, "wq");
  await page.keyboard.press("Enter");
  await expect(text).toHaveText(/\$ $/);
  expect(await sh(page, text, "cat /home/a.py; stty size")).toBe(`import os\npython256pythonInclude1\n${rows} by ${cols}\n${rows} ${cols}\n`);
});

test("vim runs on the system console", async ({ page }) => {
  await page.goto("/?shell");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  const text = page.locator("#console-text");
  await expect(text).toHaveText(/user@ossys:~\$ $/, { timeout: 20_000 });
  await page.locator("#console").click();
  await startVim(page, text, "vim /home/console.txt");
  await page.keyboard.type("ion the console");
  await expect(text).toHaveText("on the console");
  const screen = await colon(page, text, "wq");
  expect(screen[0]).toBe("on the console");
  expect(screen[1]).toBe("~");
  await page.keyboard.press("Enter");
  await expect(text).toHaveText(/\$ $/);
  expect(await sh(page, text, "cat /home/console.txt")).toBe("on the console\n");
});
