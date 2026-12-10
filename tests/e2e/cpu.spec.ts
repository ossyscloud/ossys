import { expect, test, type Locator, type Page } from "@playwright/test";
import { typeCommand } from "./shell";

// Processor time, uptime and the load average, as the shell's tools and the Task Manager show
// them. A process measures its own processor time (the time its worker is not waiting for the
// kernel) and the kernel measures its own; see packages/abi/src/ring.ts and the kernel.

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

/** Types a command in the window that has the keyboard and returns what it printed. */
const sh = (page: Page, win: Locator, line: string, timeout = 20_000) => typeCommand(page, textOf(win), line, timeout);

const taskList = (page: Page) => page.locator('.window[data-kind="table"]');
const taskRow = (page: Page, label: RegExp) => taskList(page).locator(".row").filter({ has: page.locator("span:first-child", { hasText: label }) });

test("uptime prints the time since OSSys started and three load averages", async ({ page }) => {
  test.setTimeout(90_000);
  const loading = Date.now();
  await boot(page);
  const booted = Date.now();
  const term = await openTerminal(page);
  const line = /^ \d\d:\d\d:\d\d {2}up +(\d+):(\d\d), {2}0 users, {2}load average: (\d+\.\d\d), (\d+\.\d\d), (\d+\.\d\d)\n$/;
  const first = line.exec(await sh(page, term, "uptime"));
  expect(first).not.toBeNull();
  expect(Number(first![1]) * 60 + Number(first![2])).toBeLessThanOrEqual(1);
  // The monotonic clock is the time since the system started, the same in every process: it
  // began between the page starting to load and the desktop appearing.
  const asked = Date.now();
  const up = Number(await sh(page, term, 'python -c "import time; print(time.monotonic())"'));
  const now = Date.now();
  expect(up).toBeGreaterThan((asked - booted) / 1000 - 0.2);
  expect(up).toBeLessThan((now - loading) / 1000 + 0.2);
  const boottime = Number(await sh(page, term, 'python -c "import time; print(time.clock_gettime(time.CLOCK_BOOTTIME))"'));
  expect(boottime).toBeGreaterThan(up);
  expect(boottime).toBeLessThan(up + 10);

  // With something computing for a while, the load is no longer nothing. (It is brought up
  // to date every five seconds.)
  await page.keyboard.type('python -c "while True: pass" &');
  await page.keyboard.press("Enter");
  await expect(async () => {
    const busy = line.exec(await sh(page, term, "sleep 2; uptime"));
    expect(busy).not.toBeNull();
    expect(Number(busy![3])).toBeGreaterThan(0.1);
    expect(Number(busy![3])).toBeLessThan(4);
    expect(Number(busy![3])).toBeGreaterThan(Number(busy![4]));
    expect(Number(busy![4])).toBeGreaterThan(Number(busy![5]));
  }).toPass({ timeout: 45_000 });
  // Python sees the same figures.
  expect(await sh(page, term, 'python -c "import os; print(os.getloadavg()[0] > 0.1)"')).toBe("True\n");
  await sh(page, term, "kill %1");
});

test("the Task Manager and ps show a computing task using a processor and a sleeping one using none", async ({ page }) => {
  test.setTimeout(120_000);
  await boot(page);
  const term = await openTerminal(page);
  await page.keyboard.type('python -c "while True: pass" &');
  await page.keyboard.press("Enter");
  await page.keyboard.type("sleep 1000 &");
  await page.keyboard.press("Enter");
  await expect(textOf(term)).toHaveText(/\[2\] \d+\s*\n[^\n]*\$ $/);

  await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click();
  const list = taskList(page);
  await expect(list.locator(".title")).toHaveText("Tasks");
  await expect(list.locator(".row.heading span:first-child")).toHaveText(["Application tasks", "Services", "Module tasks", "System memory allocation", "Processor"]);
  // The column before the memory has each task's share over the last second.
  await expect(taskRow(page, /^Application tasks$/).locator(".extra")).toHaveText("CPU");
  // (A task manager that starts quickly may show the warm-up's own python too, before or after its first list: /sys/warm.)
  await expect(async () => {
    await expect(taskRow(page, /^python$/)).toHaveCount(1, { timeout: 1000 });
    await expect(taskRow(page, /^python$/).locator(".extra")).toHaveText(/^(9\d|100)%$/, { timeout: 1000 });
  }).toPass({ timeout: 30_000 });
  await expect(taskRow(page, /^sleep$/).locator(".extra")).toHaveText("0%");
  await expect(taskRow(page, /^bash$/).locator(".extra")).toHaveText(/^\d%$/);
  // Memory is still where it was, with its bar.
  await expect(taskRow(page, /^python$/).locator(".value")).toHaveText(/^\d+K|\d+\.\dM$/);
  await expect(taskRow(page, /^python$/).locator(".bar i")).toHaveCount(1);
  // The kernel's own share is on its line among the modules; other modules have none.
  await expect(taskRow(page, /^Kernel$/).locator(".extra")).toHaveText(/^\d{1,2}%$/);
  await expect(taskRow(page, /^MemFS$/).locator(".extra")).toHaveText("");
  await expect(taskRow(page, /^Up$/).locator(".value")).toHaveText(/^0:0\d:\d\d$/);
  await expect(taskRow(page, /^Load averages$/).locator(".value")).toHaveText(/^\d\.\d\d \d\.\d\d \d\.\d\d$/);
  // The text mirror has the share between the name and the memory.
  await expect(textOf(list)).toHaveText(/^python {2}(9\d|100)% {2}\S+[KM]$/m);
  // Nothing spills out of the window.
  const box = (await list.boundingBox())!;
  for (const label of [/^python$/, /^Load averages$/]) {
    const value = (await taskRow(page, label).locator(".value").boundingBox())!;
    expect(value.x).toBeGreaterThan(box.x);
    expect(value.x + value.width).toBeLessThan(box.x + box.width);
  }

  // ps: the share of its life each task has spent computing, and the time it has used.
  await term.locator(".titlebar .title").click({ position: { x: 20, y: 10 } });
  await sh(page, term, "sleep 3");
  const out = await sh(page, term, "ps -o pid,ppid,pcpu,time,comm", 60_000);
  expect(out).toMatch(/^ +PID +PPID +%CPU +TIME +COMMAND\n/);
  const row = (name: string) => new RegExp(`^ *\\d+ +\\d+ +(\\d+\\.\\d) +(\\d\\d):(\\d\\d):(\\d\\d) +${name}$`, "m").exec(out);
  const python = row("python"), sleeper = row("sleep");
  expect(python).not.toBeNull();
  expect(sleeper).not.toBeNull();
  // (procps' share is of the task's life in whole seconds: a few seconds' life reads low by up to a second's worth.)
  expect(Number(python![1])).toBeGreaterThan(50);
  expect(Number(python![2]) * 3600 + Number(python![3]) * 60 + Number(python![4])).toBeGreaterThanOrEqual(3);
  expect(Number(sleeper![1])).toBeLessThan(10);
  expect(Number(sleeper![2]) * 3600 + Number(sleeper![3]) * 60 + Number(sleeper![4])).toBe(0);

  // When the tasks are killed they leave the list.
  await sh(page, term, "kill %1 %2");
  await expect(taskRow(page, /^python$/)).toHaveCount(0);
  await expect(taskRow(page, /^bash$/).locator(".extra")).toHaveText(/^\d%$/);
});

test("time, times and Python's process_time tell computing from waiting", async ({ page }) => {
  test.setTimeout(90_000);
  await boot(page);
  const term = await openTerminal(page);
  const times = (out: string) => {
    const found = /real\s+(\d+)m([\d.]+)s\s+user\s+(\d+)m([\d.]+)s\s+sys\s+(\d+)m([\d.]+)s/.exec(out);
    expect(found, out).not.toBeNull();
    const at = (i: number) => Number(found![i]) * 60 + Number(found![i + 1]);
    return { real: at(1), user: at(3), sys: at(5) };
  };
  // A loop in the shell itself is all computing.
  const looped = times(await sh(page, term, "i=0; time while [ $i -lt 100000 ]; do i=$((i+1)); done", 60_000));
  expect(looped.real).toBeGreaterThan(0.05);
  expect(looped.user).toBeGreaterThan(looped.real * 0.8);
  expect(looped.user).toBeLessThan(looped.real + 0.02);
  // A sleep is all waiting. (The little it uses is starting the program.)
  const slept = times(await sh(page, term, "time sleep 1"));
  expect(slept.real).toBeGreaterThan(0.99);
  expect(slept.real).toBeLessThan(3);
  expect(slept.user).toBeLessThan(0.3);
  expect(slept.sys).toBeLessThan(0.3);
  // And so is a child's, which the shell hears of when it has waited for it.
  const child = times(await sh(page, term, 'time python -c "sum(range(3000000))"', 60_000));
  // (Not all of it: Python starts by reading its library, which is waiting for the kernel.)
  expect(child.user).toBeGreaterThan(slept.user + 0.05);
  expect(child.user).toBeLessThan(child.real + 0.02);
  // The shell's own account, from times(): its time and its children's.
  expect(await sh(page, term, "times")).toMatch(/^\d+m[\d.]+s \d+m[\d.]+s\n\d+m[\d.]+s \d+m[\d.]+s\n$/);

  const python = 'python -c "import time as t; a = t.process_time(); t.sleep(0.6); b = t.process_time(); sum(range(5000000)); c = t.process_time(); print(round(b - a, 3), round(c - b, 3), round(t.perf_counter(), 1) > 0)"';
  const [asleep, working] = (await sh(page, term, python, 60_000)).split(" ").map(Number);
  expect(asleep).toBeLessThan(0.1);
  expect(working).toBeGreaterThan(0.02);
});
