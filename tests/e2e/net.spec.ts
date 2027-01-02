import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { startWsServer, type WsServer } from "../../packages/modules/src/node/ws-server.ts";
import { keyPair, WgPeer } from "../../packages/personalities/test/wg-peer.ts";
import { openTerminal, toFront, typeCommand } from "@ossys/test-kit/e2e";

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
  await expect(consoleText(page)).toHaveText(/^OSSys v[0-9.]+(_\d+)? supervisor\n\nuser@ossys:~\$ $/, { timeout: 20_000 });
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

  test("a WireGuard tunnel from Configure's Network section: a file imported, on, up against a peer here; another typed in with a key made here, and chosen; kept across a reload, forgotten at Log out", async ({ page }) => {
    test.setTimeout(240_000);
    const own = keyPair();
    const peer = new WgPeer(own.publicKey, "10.9.0.1");
    peer.names.set("inside.test", "10.9.0.1");
    await peer.start();
    const second = new WgPeer(own.publicKey, "10.9.0.1");
    second.exit = true;
    await second.start();
    try {
      // (Behind a gate, as the development page is told to be, for Log out at the end.)
      await page.addInitScript((o) => {
        if (location.pathname !== "/") return;
        localStorage.setItem("ossys-options", JSON.stringify(o));
        localStorage.setItem("ossys-storage-dev", JSON.stringify({ account: { login: "ann", name: "Ann", email: "ann@example.invalid", role: "user", networking: false, expires: null, url: "/account" } }));
      }, relayOptions());
      await page.goto("http://localhost:5173/");
      const desk = async () => {
        await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 30_000 });
        await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
        const term = page.locator('.window[data-kind="terminal"]').last();
        await expect(term.locator(".window-text")).toHaveText(/\$ $/, { timeout: 30_000 });
        // (Configure's form lies over nearly all of it.)
        return async (line: string, timeout = 30_000) => { await toFront(term); return typeCommand(page, term.locator(".window-text"), line, timeout); };
      };
      let run = await desk();
      const secret = Buffer.from(own.privateKey).toString("base64");
      const conf = `[Interface]\nPrivateKey = ${secret}\nAddress = 10.9.0.2/32\nDNS = 10.9.0.1\n[Peer]\nPublicKey = ${Buffer.from(peer.keys.publicKey).toString("base64")}\nEndpoint = 127.0.0.1:${peer.port}\nAllowedIPs = 10.9.0.0/24\nPersistentKeepalive = 1\nColour = blue\n`;
      await run(`printf '${conf.replace(/\n/g, "\\n")}' > /tmp/wg.conf`);
      await run("/apps/!Configure/!Run Network >/dev/null 2>&1 &");
      const pane = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "Network configuration" }) });
      await expect(pane).toContainText("No tunnel is set", { timeout: 60_000 });
      await expect(pane).toContainText("Programs' web requests made through OSSys (npm, Mail, apt and the rest) to those addresses go through it too");
      await pane.locator('input[data-name="tunnel-file"]').fill("/tmp/wg.conf");
      await pane.locator('button[data-name="tunnel-import"]').click();
      await expect(pane).toContainText("Note: Colour (line 10) is not a key of [Peer] that OSSys knows: ignored", { timeout: 20_000 });
      await expect(pane).toContainText("Imported, off");
      await pane.locator('input[data-name="tunnel-on"]').check();
      await expect(async () => {
        await pane.locator('button[data-name="tunnel-refresh"]').click();
        await expect(pane).toContainText(/Up\. Endpoint 127\.0\.0\.1:\d+; AllowedIPs 10\.9\.0\.0\/24; DNS 10\.9\.0\.1\. Last handshake: \d+ s ago; sent \d+ bytes, received \d+\./, { timeout: 3000 });
      }).toPass({ timeout: 30_000 });
      await expect(pane.locator('input[data-name="tunnel-public"]')).toHaveValue(Buffer.from(own.publicKey).toString("base64"));
      // Through it: ping and a name; a program's WebSocket there is refused; the command prints no private key.
      expect(await run("ping -c 1 10.9.0.1")).toContain("1 packets transmitted, 1 received");
      expect(await run("python -c \"import socket; print(socket.gethostbyname('inside.test'))\"")).toBe("10.9.0.1\n");
      expect(await run("wscat -w 0 ws://10.9.0.1:7/ < /dev/null; echo status=$?")).toMatch(/status=[1-9]/);
      const status = await run("tunnel status");
      expect(status).toMatch(/^State: +up\n/);
      expect(status).not.toContain(secret);
      expect([peer.seen.handshakes, peer.seen.echoes, peer.seen.questions]).toEqual([1, 1, ["inside.test"]]);
      // Another, typed in: its key is made here, and nothing changes until it is chosen; then it is on, as the first was.
      await pane.locator('button[data-name="tunnel-type"]').click();
      const field = (name: string) => pane.locator(`input[data-name="tunnel-t-${name}"]`);
      for (const [name, value] of [["Name", "Second"], ["Address", "10.9.0.2/32"], ["PublicKey", Buffer.from(second.keys.publicKey).toString("base64")], ["Endpoint", "nonsense"], ["AllowedIPs", "0.0.0.0/0"]] as const) await field(name).fill(value);
      await pane.locator('button[data-name="tunnel-keep"]').click();
      await expect(pane).toContainText("Not done: the endpoint must be host:port", { timeout: 20_000 });
      await expect(field("Name")).toHaveValue("Second");
      await field("Endpoint").fill(`127.0.0.1:${second.port}`);
      await pane.locator('button[data-name="tunnel-keep"]').click();
      await expect(pane).toContainText("Second is kept. To use it, choose it as the tunnel in use.", { timeout: 20_000 });
      const made = pane.locator('input[data-name="tunnel-public"]');
      await expect(made).not.toHaveValue(Buffer.from(own.publicKey).toString("base64"));
      second.register(Buffer.from(await made.inputValue(), "base64"));
      if (process.env.TUNNEL_SHOTS) await pane.screenshot({ path: `${process.env.TUNNEL_SHOTS}/several-${test.info().project.name}.png` });
      await pane.locator('select[data-name="tunnel-use"]').selectOption("Second");
      await expect(pane).toContainText("Second is in use, and on. What was open through the one before has ended.", { timeout: 20_000 });
      const echoes = peer.seen.echoes;
      expect(await run("ping -c 1 192.0.2.77; ping -c 1 10.9.0.1")).toMatch(/1 received[^]*1 received/);
      expect([second.seen.echoes, peer.seen.echoes]).toEqual([2, echoes]);
      expect(await run("tunnel list; tunnel show second")).toMatch(/^ {2}wg {2}127\.0\.0\.1:\d+\n\* Second {2}127\.0\.0\.1:\d+\n\[Interface\]\nAddress = 10\.9\.0\.2\/32\n\n\[Peer\]\nPublicKey = /);
      expect(await run("tunnel use wg")).toMatch(/^State: +(connecting|up)\nTunnel: +wg\n/);
      // Kept across a reload, as it was (on), and used again at the first need.
      await page.reload();
      run = await desk();
      expect(await run("ping -c 1 10.9.0.1")).toContain("1 received");
      expect(await run("tunnel status")).toMatch(/^State: +up\nTunnel: +wg\n/);
      expect(await page.evaluate(async () => (await indexedDB.databases()).some((d) => d.name === "ossys-tunnel"))).toBe(true);
      // Log out forgets it.
      // (The development server has no gate, and answers the form's POST to /logout with an error: the test answers it
      // itself, so that what follows is a page of this origin whatever a browser makes of an error with nothing in it.
      // Chromium's headless shell shows it as a page at /logout; Chromium itself and its error page do not.)
      await page.route("**/logout", (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Signed out</title>" }));
      await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
      await page.locator('.menu .entry[data-text="Log out"]').click();
      await page.locator('.window[data-kind="box"]', { hasText: "Are you sure you want to log out?" }).locator("button", { hasText: "Log out" }).click();
      await page.waitForURL(/\/logout$/, { timeout: 30_000 });
      expect(await page.evaluate(async () => (await indexedDB.databases()).some((d) => d.name === "ossys-tunnel"))).toBe(false);
    } finally {
      peer.close();
      second.close();
    }
  });
});

test("Configure has a Network pane: mode, relay, token, and what carries traffic now", async ({ page }) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => { localStorage.setItem("ossys-options", JSON.stringify([["network.mode", "Browser only"]])); });
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  const apps = page.locator('.window[data-kind="icons"][data-help="/apps"]');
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
  // (Its long labels wrap: a pane is as wide as the longest line that does not.)
  expect((await pane.boundingBox())!.width).toBeLessThan(600);
  // Test puts what the pane shows into effect and asks again.
  await pane.locator('input[data-name="network.mode"][value="Off"]').check();
  await pane.locator('button[data-name="test"]').click();
  await expect(pane).toContainText("Now: Networking is off.", { timeout: 20_000 });
  await pane.locator('button[data-name="set"]').click();
  await expect(pane).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("ossys-options"))).toContain('["network.mode","Off"]');
});

test("OSSys Helper is paired from its own section of Configure at the user's word in the app, carries programs' connections after a reload too, and is forgotten", async ({ page }) => {
  const program = new URL("../../.cache/helper/ossys-helper", import.meta.url).pathname;
  const HELPER_VERSION = readFileSync(new URL("../../tools/ossys-helper/version", import.meta.url), "utf8").trim();
  test.skip(!existsSync(program), "tools/ossys-helper/build.sh has not been run");
  test.setTimeout(180_000);
  // (Its usual port, where OSSys looks for it: one test at a time, over both browsers.)
  let said = "";
  let app: ReturnType<typeof spawn> | undefined;
  const folder = mkdtempSync(join(tmpdir(), "ossys-helper-"));
  const start = () => expect(async () => {
    app?.kill();
    said = "";
    app = spawn(program, ["--folder", folder], { stdio: ["pipe", "pipe", "ignore"] });
    app.stdout!.on("data", (d) => { said += String(d); });
    await expect.poll(() => said, { timeout: 1000 }).toContain("listens on");
  }).toPass({ timeout: 90_000 });
  await start();
  try {
    const desk = async () => {
      await page.goto("/");
      await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 30_000 });
      const term = await openTerminal(page);
      return async (line: string, timeout = 30_000) => { await toFront(term); return typeCommand(page, term.locator(".window-text"), line, timeout); };
    };
    let run = await desk();
    await run("/apps/!Configure/!Run 'OSSys Helper' >/dev/null 2>&1 &");
    const pane = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "OSSys Helper configuration" }) });
    await pane.locator('button[data-name="pair"]').click({ timeout: 60_000 });
    await expect(pane).toContainText(/shows the number \d{3} \d{3}\./, { timeout: 20_000 });
    const number = /shows the number (\d{3} \d{3})/.exec(await pane.innerText())![1]!;
    expect(said).toContain(`${new URL(page.url()).origin}, in `);
    expect(said).toContain(`It shows the number ${number}.`);
    await page.waitForTimeout(1600);
    app!.stdin!.write("yes\n");
    // Nothing is on in the app yet: turned on there, and found out at Refresh.
    await expect(pane).toContainText("Nothing is on.", { timeout: 20_000 });
    app!.stdin!.write('{"do":"turn","job":"network","on":true}\n');
    await pane.locator('button[data-name="refresh"]').click();
    await expect(pane).toContainText("Network: on (", { timeout: 20_000 });
    await run("/apps/!Configure/!Run Network >/dev/null 2>&1 &");
    const network = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "Network configuration" }) });
    await expect(network).toContainText("OSSys Helper provides this.", { timeout: 60_000 });
    await network.locator('button[data-name="test"]').click();
    await expect(network).toContainText(`Now: Using OSSys Helper ${HELPER_VERSION} on this computer.`, { timeout: 20_000 });
    // (What this browser keeps has no token to be read in it.)
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toMatch(/helper.{0,40}[\w-]{43}/i);
    run = await desk();
    expect(await run("netstatus")).toContain(`Using OSSys Helper ${HELPER_VERSION} on this computer.`);
    // This computer is not reached until it is ticked in the app.
    expect(await run("nc -w 3 127.0.0.1 9 </dev/null; echo status=$?")).toMatch(/status=[1-9]/);
    app!.stdin!.write('{"do":"state"}\n');
    await expect.poll(() => said).toContain('"refused":[{"to":"127.0.0.1:9"');
    // Its list of allowed addresses is on, and the app is closed: still nothing goes another way, after a reload too, until it is forgotten.
    app!.stdin!.write('{"do":"only","job":"network","on":true}\n');
    // (It may be folded at the Terminal's edge.)
    await expect.poll(async () => (await run("netstatus")).replace(/\s/g, "")).toContain("Itallowsonlytheaddressesonitslist.");
    app!.kill();
    run = await desk();
    expect(await run("netstatus")).toContain("OSSys Helper allows only the addresses on its list, and is not there");
    expect(await run("host example.com; echo status=$?")).toMatch(/status=[1-9]/);
    await start();
    await run("/apps/!Configure/!Run 'OSSys Helper' >/dev/null 2>&1 &");
    await expect(pane).toContainText("Forget lifts that", { timeout: 60_000 });
    await pane.locator('button[data-name="forget"]').click({ timeout: 60_000 });
    await expect(pane).toContainText("Forgotten, here and in OSSys Helper", { timeout: 20_000 });
    await expect.poll(() => { app!.stdin!.write('{"do":"state"}\n'); return said; }, { timeout: 10_000 }).toContain('"sites":[]');
  } finally {
    app?.kill();
    rmSync(folder, { recursive: true, force: true });
  }
});
