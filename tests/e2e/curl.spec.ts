import { spawn, type ChildProcess } from "node:child_process";
import { typeCommand } from "./shell";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { expect, test, type Locator, type Page } from "@playwright/test";

// curl (toolchains/ports/curl, Mbed TLS) in a Terminal window, on the real internet: with the
// ossys-netd helper it fetches over TLS using the CA bundle in the image; in the browser alone
// (no helper) the Net module refuses a TLS hello on port 443 and curl must fail at once with an
// error, not hang. The test that goes out to the internet skips (not fails) when this machine
// has no way out.

const windows = (page: Page) => page.locator(".window");
const textOf = (win: Locator) => win.locator(".window-text");
const HELPER = new URL("../../tools/ossys-netd/ossys-netd.py", import.meta.url);
const token = "playwright-curl-token-0123456789";

async function online(): Promise<boolean> {
  try { return (await fetch("https://pypi.org/pypi/pip/json", { method: "HEAD", signal: AbortSignal.timeout(8000) })).ok; } catch { return false; }
}

/** Boots the desktop with these stored options and opens a Terminal window. */
async function terminal(page: Page, options: [string, string][]): Promise<Locator> {
  await page.addInitScript((o) => { localStorage.setItem("ossys-options", JSON.stringify(o)); }, options);
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  const win = windows(page).first();
  await expect(textOf(win)).toHaveText(/\$ $/, { timeout: 20_000 });
  return win;
}

/** Types a command in the window that has the keyboard and returns what it printed. */
const sh = (page: Page, win: Locator, line: string, timeout = 60_000) => typeCommand(page, textOf(win), line, timeout);

test.describe("with the ossys-netd helper", () => {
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

  test("[internet] curl -sS https://pypi.org/pypi/pip/json prints JSON, verified against the bundle in /etc/ssl", async ({ page }) => {
    test.skip(!(await online()), "no way out to the internet from here");
    const win = await terminal(page, [["network.mode", "Relay only"], ["network.relay", `ws://127.0.0.1:${port}/ossys-net/1`], ["network.token", token]]);
    const out = await sh(page, win, "curl -sS -o /tmp/pip.json https://pypi.org/pypi/pip/json; echo; head -c 120 /tmp/pip.json; echo");
    expect(out).toMatch(/^\n?\{"info":\{"/m);
    // The status of curl itself, with a body that is parsed whole.
    expect(await sh(page, win, `curl -sS https://pypi.org/pypi/pip/json | python -c "import json,sys; print(json.load(sys.stdin)['info']['name'])"`)).toBe("pip\n");
  });
});

test("without the helper (browser only) curl fails at once with an error saying what is needed", async ({ page }) => {
  const win = await terminal(page, [["network.mode", "Browser only"]]);
  const started = Date.now();
  const out = await sh(page, win, "curl -sS https://pypi.org/pypi/pip/json; echo status=$?");
  expect(Date.now() - started).toBeLessThan(30_000);
  // Whatever the exact words, it is an error from curl, ends the command with a failure status, and says the helper is needed.
  expect(out).toMatch(/^curl: \(\d+\) /);
  expect(out).toMatch(/ossys-netd/);
  expect(out).not.toContain("status=0");
  console.log(`[curl without the relay] ${JSON.stringify(out)}`);
});
