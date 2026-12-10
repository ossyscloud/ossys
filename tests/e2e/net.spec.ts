import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { expect, test, type Page } from "@playwright/test";
import { startWsServer, type WsServer } from "../../packages/modules/src/node/ws-server.ts";

// Networking in the browser: the Net module in a worker of its own, sockets in the
// POSIX layer, and the tools in the image.
//   - The browser alone: names over DNS over HTTPS, https: through ossys.net, ping timing
//     HTTPS, and everything else refused at once saying the helper is needed. The tests that
//     go out to the internet skip (not fail) when the machine has no way out.
//   - With the real helper (tools/ossys-netd), started here on loopback: nc to a loopback echo
//     server, and ping 127.0.0.1 with real ICMP where the system allows unprivileged ICMP.
//     This is also what shows that a worker of a page from http://localhost may open
//     ws://127.0.0.1 in each browser.
//   - Programs' WebSockets, with /bin/wscat against a WebSocket server of our own on
//     loopback: in the browser alone (the page's Origin goes with it), and through the helper (headers of
//     the program's own).

const consoleText = (page: Page) => page.locator("#console-text");
const PROMPT = "user@ossys:~$ ";

/** Boots into bash on the system console, with these stored options. */
async function boot(page: Page, options: [string, string][]) {
  await page.addInitScript((o) => { localStorage.setItem("ossys-options", JSON.stringify(o)); }, options);
  await page.goto("/?shell");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(consoleText(page)).toHaveText(/^OSSys v1\.2\.0(_\d+)? supervisor\n\nuser@ossys:~\$ $/, { timeout: 20_000 });
  await page.locator("#console").click();
}

/** Types a command at the bash prompt and returns what it printed before the next prompt. */
async function sh(page: Page, line: string, timeout = 60_000): Promise<string> {
  const before = (await consoleText(page).textContent()) ?? "";
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
  await expect(async () => {
    const now = (await consoleText(page).textContent()) ?? "";
    expect(now.length).toBeGreaterThan(before.length + line.length);
    expect(now.endsWith(PROMPT)).toBe(true);
  }).toPass({ timeout });
  const now = (await consoleText(page).textContent()) ?? "";
  return now.slice(before.length + line.length + 1, -PROMPT.length);
}

/** Whether this machine can reach the internet (DNS over HTTPS and PyPI). */
async function online(): Promise<boolean> {
  try {
    const r = await fetch("https://cloudflare-dns.com/dns-query?name=pypi.org&type=A", { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(5000) });
    return r.ok;
  } catch {
    return false;
  }
}

test.describe("the browser alone", () => {
  const options: [string, string][] = [["network.mode", "Browser only"]];

  test("a connection to any other port fails at once, saying the helper is needed", async ({ page }) => {
    await boot(page, options);
    const started = Date.now();
    const out = await sh(page, "nc 192.0.2.1 22; echo status=$?");
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(out).toContain("nc: connect to 192.0.2.1 port 22 (tcp) failed: Network unreachable");
    expect(out).toMatch(/needs the ossys-netd helper/);
    expect(out).toContain("status=1");
    expect(await sh(page, "netstatus")).toMatch(/^Transport: browser\nMode: +Browser only\n/);
  });

  test("a program's WebSocket: wscat sends lines and prints what comes back; the browser sends the page's Origin and no headers of the program's", async ({ page, baseURL }) => {
    const ws: WsServer = await startWsServer();
    try {
      await boot(page, options);
      expect(await sh(page, `printf 'hello\\nworld\\n' | wscat -q -w 1 -p chat ws://127.0.0.1:${ws.port}/echo; echo status=$?`)).toBe("hello\nworld\nstatus=0\n");
      const seen = JSON.parse((await sh(page, `wscat -q -w 0.5 ws://127.0.0.1:${ws.port}/headers < /dev/null`)).split("\n")[0]!) as Record<string, string>;
      expect(seen.origin).toBe(new URL(baseURL!).origin);
      expect(await sh(page, `wscat -H 'X-Token: t' ws://127.0.0.1:${ws.port}/echo < /dev/null; echo status=$?`)).toMatch(/headers of its own need the ossys-netd helper.*\nstatus=1\n$/s);
      expect(await sh(page, `wscat -w 0 'ws://127.0.0.1:${ws.port}/close?code=4009&reason=gone' < /dev/null`)).toMatch(/through the browser\nwscat: closed: 4009 gone\n$/);
    } finally {
      await ws.close();
    }
  });

  test("[internet] host resolves over DNS over HTTPS, ossys.net fetches from PyPI, ping times HTTPS", async ({ page }) => {
    test.skip(!(await online()), "no way out to the internet from here");
    await boot(page, options);
    expect(await sh(page, "host pypi.org")).toMatch(/^pypi\.org has address \d+\.\d+\.\d+\.\d+\n/);
    expect(await sh(page, `python -c "from ossys import net; r = net.urlopen('https://pypi.org/pypi/pip/json'); print(r.status, r.json()['info']['name'])"`)).toBe("200 pip\n");
    const ping = await sh(page, "ping -c 2 -i 0.5 pypi.org");
    expect(ping).toMatch(/ping: no ICMP here .*ICMP needs the ossys-netd helper/);
    expect(ping).toMatch(/Timing HTTPS round trips to pypi\.org \(\d+\.\d+\.\d+\.\d+\) instead\. These are not ICMP echoes\.\nHTTPS round trip to pypi\.org: seq=1 time=[\d.]+ ms\nHTTPS round trip to pypi\.org: seq=2 time=[\d.]+ ms\n/);
    expect(ping).not.toMatch(/icmp_seq|bytes from/);
    // Plain getaddrinfo, through musl and the DNS address in /etc/resolv.conf.
    expect(await sh(page, `python -c "import socket; print(socket.gethostbyname('pypi.org').count('.'))"`)).toBe("3\n");
  });
});

const HELPER = new URL("../../tools/ossys-netd/ossys-netd.py", import.meta.url);

test.describe("with the ossys-netd helper", () => {
  test.skip(!existsSync(HELPER), "tools/ossys-netd is not in the tree");
  let helper: ChildProcess;
  let port = 0;
  let echo: Server;
  let echoPort = 0;
  const token = "playwright-net-token";

  test.beforeAll(async () => {
    const free = createServer();
    await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
    port = (free.address() as { port: number }).port;
    await new Promise((r) => free.close(r));
    helper = spawn("python3", [HELPER.pathname, "--port", String(port)], { env: { ...process.env, OSSYS_NETD_TOKEN: token }, stdio: "ignore" });
    echo = createServer((c) => { c.on("error", () => {}); c.pipe(c); });
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    echoPort = (echo.address() as { port: number }).port;
    // Wait for the helper to listen.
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
  test.afterAll(async () => {
    helper?.kill();
    await new Promise((r) => echo?.close(r));
  });

  const relayOptions = (): [string, string][] => [["network.mode", "Relay only"], ["network.relay", `ws://127.0.0.1:${port}/ossys-net/1`], ["network.token", token]];

  test("Net's worker opens ws://127.0.0.1 to the helper; nc reaches a loopback echo server", async ({ page }) => {
    await boot(page, relayOptions());
    const status = await sh(page, "netstatus");
    expect(status).toMatch(/^Transport: relay\n/);
    expect(status).toMatch(/ossys-netd/);
    expect(status).not.toContain(token);
    expect(await sh(page, `echo hello through the helper | nc 127.0.0.1 ${echoPort}`)).toBe("hello through the helper\n");
    expect(await sh(page, "host localhost")).toBe("localhost has address 127.0.0.1\nlocalhost has IPv6 address ::1\n");
  });

  test("a program's WebSocket through the helper carries headers of its own", async ({ page }) => {
    const ws = await startWsServer();
    try {
      await boot(page, relayOptions());
      const seen = JSON.parse((await sh(page, `wscat -q -w 0.5 -p chat -H 'X-Token: t' -H 'Origin: https://example.test' ws://127.0.0.1:${ws.port}/headers < /dev/null`)).split("\n")[0]!) as Record<string, string>;
      expect([seen["x-token"], seen.origin, seen["sec-websocket-protocol"]]).toEqual(["t", "https://example.test", "chat"]);
      // (The line is long enough to wrap, which shifts what the console's text mirror gives back: the end is what is compared.)
      expect(await sh(page, `python -c "from ossys import net; w = net.websocket('ws://127.0.0.1:${ws.port}/echo'); w.send(b'x' * 300000); print('got', len(w.recv()) == 300000, w.carried_by); w.close(); print(w.recv(), w.close_code)"`)).toMatch(/True relay\nNone 1000\n$/);
    } finally {
      await ws.close();
    }
  });

  test("in Automatic mode the browser carries a WebSocket with no headers, the helper one with headers of its own", async ({ page }) => {
    const ws = await startWsServer();
    try {
      await boot(page, [["network.mode", "Automatic"], ["network.relay", `ws://127.0.0.1:${port}/ossys-net/1`], ["network.token", token]]);
      expect(await sh(page, `wscat -w 0 'ws://127.0.0.1:${ws.port}/close?code=4009&reason=gone' < /dev/null`)).toMatch(/through the browser\nwscat: closed: 4009 gone\n$/);
      expect(await sh(page, `wscat -H 'X-Token: t' -w 0 'ws://127.0.0.1:${ws.port}/close?code=4010&reason=away' < /dev/null`)).toMatch(/through the relay\nwscat: closed: 4010 away\n$/);
      expect(await sh(page, `printf 'one\\ntwo\\n' | wscat -q -w 1 ws://127.0.0.1:${ws.port}/echo; echo status=$?`)).toBe("one\ntwo\nstatus=0\n");
    } finally {
      await ws.close();
    }
  });

  test("ping 127.0.0.1 sends real ICMP through the helper", async ({ page }) => {
    const range = spawnSync("sysctl", ["-n", "net.ipv4.ping_group_range"], { encoding: "utf8" }).stdout.trim().split(/\s+/).map(Number);
    const gid = process.getgid?.() ?? 0;
    test.skip(range.length !== 2 || !(gid >= range[0]! && gid <= range[1]!), `unprivileged ICMP is not allowed here (net.ipv4.ping_group_range: ${range.join(" ")})`);
    await boot(page, relayOptions());
    const out = await sh(page, "ping -c 2 -i 0.3 127.0.0.1");
    expect(out).toMatch(/^PING 127\.0\.0\.1 \(127\.0\.0\.1\) 56\(84\) bytes of data\.\n64 bytes from 127\.0\.0\.1: icmp_seq=1 (ttl=\d+ )?time=[\d.]+ ms\n64 bytes from 127\.0\.0\.1: icmp_seq=2 (ttl=\d+ )?time=[\d.]+ ms\n/);
    expect(out).toContain("2 packets transmitted, 2 received, 0% packet loss");
  });
});

test("Configure has a Network pane: mode, relay, token, and what carries traffic now", async ({ page }) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => { localStorage.setItem("ossys-options", JSON.stringify([["network.mode", "Browser only"]])); });
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  const apps = page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: /^\/apps( —.*)?$/ }) });
  await apps.locator(".item").filter({ has: page.locator("span", { hasText: /^!Configure$/ }) }).dblclick();
  const config = page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: /^Configuration( —.*)?$/ }) });
  await config.locator(".item").filter({ has: page.locator("span", { hasText: /^Network$/ }) }).dblclick({ timeout: 60_000 });
  const pane = page.locator('.window[data-kind="form"]');
  // (The pane asks the network for its state before it opens: slow when the other tests are running beside it.)
  await expect(pane.locator(".title")).toHaveText("Network configuration", { timeout: 30_000 });
  await expect(pane.locator('input[data-name="network.mode"][value="Browser only"]')).toBeChecked();
  await expect(pane.locator('input[data-name="network.relay"]')).toHaveValue("ws://127.0.0.1:7677/ossys-net/1");
  await expect(pane.locator('input[data-name="network.token"]')).toHaveValue("");
  await expect(pane).toContainText("Now: Browser only: names by DNS over HTTPS");
  // Test puts what the pane shows into effect and asks again.
  await pane.locator('input[data-name="network.mode"][value="Off"]').check();
  await pane.locator('button[data-name="test"]').click();
  await expect(pane).toContainText("Now: Networking is off.", { timeout: 20_000 });
  await pane.locator('button[data-name="set"]').click();
  await expect(pane).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("ossys-options"))).toContain('["network.mode","Off"]');
});
