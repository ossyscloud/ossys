import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { openTerminal, typeCommand } from "./shell";

// Processor time, uptime and the load average, as the shell's tools and the Task Manager show
// them. A process measures its own processor time (the time its worker is not waiting for the
// kernel) and the kernel measures its own; see packages/abi/src/ring.ts and the kernel.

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

/**
 * A stand-in for OSSys Helper on its port, as no machine the tests run on is sure to have a card it can measure: it says yes to a pairing
 * after a moment, and then tells of a processor and a card whose use goes up and down (tools/ossys-helper/USAGE.md). `asked`: each ASK.
 */
async function standIn(asked: string[]): Promise<{ stop(): Promise<void>; start(): Promise<void> }> {
  const id = "0123456789abcdef", token = randomBytes(32).toString("base64url"), key = createHash("sha256").update(token).digest();
  const sockets = new Set<Socket>();
  let server: Server | undefined, seconds = 0;
  const connected = (path: string, socket: Socket) => {
    const send = (opcode: number, payload: Buffer) => { if (!socket.destroyed) socket.write(Buffer.concat([payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length]) : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 255]), payload])); };
    const say = (what: object) => send(1, Buffer.from(JSON.stringify(what)));
    const op = (code: number, payload: Buffer | object) => send(2, Buffer.concat([Buffer.from([code, 0, 0, 0, 0]), Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload))]));
    let ticking: ReturnType<typeof setInterval> | undefined, cards = false, held = Buffer.alloc(0);
    socket.on("close", () => { clearInterval(ticking); sockets.delete(socket); });
    const heard = (m: Buffer) => {
      if (path === "/ossys-helper") {
        const said = JSON.parse(m.toString()) as { type: string };
        if (said.type === "hello") say({ type: "hello", name: "OSSys Helper", version: "0.2.15", protocols: [1], jobs: { usage: { path: "/ossys-usage/1", protocols: [1] } }, nonce: "AAAA" });
        else if (said.type === "services") say({ type: "services", services: [{ name: "network", title: "Network", on: false }, { name: "usage", title: "Usage", on: true }] });
        else if (said.type === "pair") { say({ type: "number", number: "123 456", seconds: 120 }); setTimeout(() => say({ type: "paired", id, token }), 2500); }
      } else if (m[0] === 0x0c) op(0x8c, createHmac("sha256", key).update("OSSys Helper proof 1\0").update(m.subarray(5, 37)).digest());
      else if (m[0] === 0x01) op(m.subarray(6).toString() === token ? 0x81 : 0x8f, { version: 1, name: "OSSys Helper 0.2.3" });
      else if (m[0] === 0x10) {
        asked.push(m.subarray(5).toString());
        cards = (JSON.parse(m.subarray(5).toString()) as { cards: boolean }).cards;
        ticking ??= setInterval(() => {
          seconds++;
          op(0x90, { cpu: Math.round(45 + 30 * Math.sin(seconds / 2)), threads: 16, memory: 32 * 2 ** 30, used: 20 * 2 ** 30, cards: cards ? [{ name: "NVIDIA GeForce RTX 2070 SUPER", busy: Math.round(55 - 35 * Math.sin(seconds / 2 + 1)), memory: 8 * 2 ** 30, used: 3 * 2 ** 30 }] : [] });
        }, 1000);
      }
    };
    socket.on("data", (d: Buffer) => {
      held = Buffer.concat([held, d]);
      while (held.length >= 6) {
        const short = (held[1]! & 127) < 126, n = short ? held[1]! & 127 : held.readUInt16BE(2), at = short ? 2 : 4;
        if (held.length < at + 4 + n) return;
        const mask = held.subarray(at, at + 4), payload = Buffer.from(held.subarray(at + 4, at + 4 + n).map((b, i) => b ^ mask[i & 3]!)), code = held[0]! & 15;
        held = held.subarray(at + 4 + n);
        if (code === 8) { send(8, payload); socket.end(); } else if (code < 3) heard(payload);
      }
    });
  };
  const start = async () => {
    await expect(async () => {
      const s = createServer((_q, r) => { r.writeHead(404); r.end(); });
      s.on("upgrade", (q, socket: Socket) => {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash("sha1").update(`${q.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")}\r\n\r\n`);
        connected(q.url ?? "", socket);
      });
      // (Its usual port, where OSSys looks for it: one test at a time, over both browsers.)
      await new Promise<void>((done, fail) => { s.once("error", fail); s.listen(7678, "127.0.0.1", done); });
      server = s;
    }).toPass({ timeout: 90_000 });
  };
  const stop = async () => { const s = server; server = undefined; for (const c of sockets) c.destroy(); if (s) await new Promise((done) => s.close(done)); };
  await start();
  return { start, stop };
}

test("Usage shows the whole computer while OSSys Helper tells it, the card over the processor and each seen through the other, and OSSys's own load when the app goes", async ({ page }) => {
  test.setTimeout(240_000);
  const asked: string[] = [], helper = await standIn(asked);
  try {
    // (Named as it was until 1 Jan 2027, in a layout and a pin stored then.)
    await page.addInitScript(() => localStorage.setItem("ossys-options", JSON.stringify([["iconbar.layout", "/apps/!Filer:Files\n/apps/!Terminal\n|\n/apps/Utilities/!CPU"], ["pinboard.pins", '[{"path":"/apps/Utilities/!CPU","directory":true,"x":40,"y":40}]']])));
    await boot(page);
    const graph = page.locator('#iconbar .applet[data-applet-name="the usage graph"]'), said = graph.locator(".applet-text span");
    await expect(said).toHaveText(/^Load \d/, { timeout: 60_000 });
    await expect(page.locator("#pinboard .item", { hasText: "!Usage" })).toBeVisible({ timeout: 20_000 });
    const titled = (title: RegExp) => page.locator(".window").filter({ has: page.locator(".titlebar .title", { hasText: title }) });
    await graph.click({ button: "right" });
    await page.locator('.menu .entry[data-text="Configure..."]').click();
    const pane = titled(/^Usage configuration$/);
    // Paired in its own section, where what it provides is listed; the Usage section then has it, and System info its version.
    await pane.locator('button[data-name="usage-helper"]').click({ timeout: 60_000 });
    const own = titled(/^OSSys Helper configuration$/);
    await expect(own.locator('button[data-name="get"]')).toHaveText("Get the app...", { timeout: 60_000 });
    await own.locator('button[data-name="pair"]').click({ timeout: 60_000 });
    await expect(own).toContainText("shows the number 123 456.", { timeout: 20_000 });
    await expect(own).toContainText("Usage: on (", { timeout: 20_000 });
    await expect(own).toContainText("Network: off (");
    await own.screenshot({ path: "test-results/helper-configure.png" });
    await expect(own).toContainText("paired with OSSys Helper v0.2.15.");
    await expect(pane).toContainText("OSSys Helper provides this.", { timeout: 20_000 });
    // (System info names it as the menu is next made: once a second, or as it is opened.)
    await expect(async () => {
      await page.locator("#iconbar-system .icon").click({ button: "right" });
      const entry = page.locator('.menu .entry[data-text="System info"]');
      await entry.hover();
      await expect(entry.locator(".menu-info")).toContainText("OSSys Helper: 0.2.15, paired with this browser", { timeout: 1000 });
    }).toPass({ timeout: 20_000 });
    await page.keyboard.press("Escape");
    await expect(said).toHaveText(/^Processor \d+%, Graphics card \d+%$/, { timeout: 20_000 });
    expect(asked).toEqual(['{"cards":true}']);
    await pane.screenshot({ path: "test-results/usage-configure.png" });
    // The memory too, as soon as it is ticked; and not.
    const memory = pane.locator('input[data-name="cpumon.memory"]');
    await memory.click();
    await expect(said).toHaveText(/, Memory 6[23]%$/, { timeout: 10_000 });
    await memory.click();
    await expect(said).toHaveText(/^Processor \d+%, Graphics card \d+%$/, { timeout: 10_000 });
    await pane.locator('button[data-name="set"]').click();
    await graph.click();
    const win = titled(/^Usage: the last 30 s$/);
    await expect(win).toBeVisible();
    /** Pixels of a canvas within 3 of a colour. */
    const count = (of: Locator, rgb: number[]) => of.evaluate((c: HTMLCanvasElement, rgb) => {
      const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (rgb.every((v, k) => Math.abs(d[i + k]! - v) <= 3)) n++;
      return n;
    }, rgb);
    await page.waitForTimeout(12_000);
    // The processor's area, the card's, and where the two are one over the other (each 0.4 of its colour over black); and in the window, where they are wide enough, the lines.
    const areas = [[0, 77, 0], [90, 19, 19], [90, 65, 19]];
    for (const [canvas, colours] of [[graph.locator("canvas"), areas], [win.locator("canvas"), [...areas, [0, 192, 0], [224, 48, 48]]]] as [Locator, number[][]][]) {
      for (const colour of colours) await expect.poll(() => count(canvas, colour), { message: String(colour) }).toBeGreaterThan(3);
    }
    await win.screenshot({ path: "test-results/usage-window.png" });
    await page.locator("#iconbar").screenshot({ path: "test-results/usage-bar.png" });
    // The app goes, and comes back: the applet follows by itself.
    await helper.stop();
    await expect(said).toHaveText(/^Load \d/, { timeout: 10_000 });
    await win.screenshot({ path: "test-results/usage-away.png" });
    await helper.start();
    await expect(said).toHaveText(/^Processor \d+%/, { timeout: 40_000 });
    await page.waitForTimeout(3000);
    await win.screenshot({ path: "test-results/usage-back.png" });
  } finally { await helper.stop(); }
});
