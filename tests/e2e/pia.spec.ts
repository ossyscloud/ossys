import { spawn, type ChildProcess } from "node:child_process";
import { connect, createServer } from "node:net";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { openTerminal, pickFrom, repo, textOf, typeCommand } from "@ossys/test-kit/e2e";
import { FakePia, PASSWORD, USER } from "../../packages/personalities/test/fake-pia.ts";
import { keyPair } from "../../packages/personalities/test/wg-peer.ts";

// !PIA (packages/apps/Internet/!PIA, ADR 0162) against a stand-in of our own for Private Internet Access's service
// (packages/personalities/test/fake-pia.ts), through the real relay helper: signed in, a server refused whose certificate
// is another's (and the user's own tunnel put back), connected with that tunnel put aside, a port taken in, a server
// that forgot the key, a reload, and Disconnect. Nothing goes to the real service.

test.use({ actionTimeout: 20_000 });

const titled = (page: Page, kind: string, title: RegExp) => page.locator(`.window[data-kind="${kind}"]`).filter({ has: page.locator(".title", { hasText: title }) });
const body = (win: Locator) => win.frameLocator("iframe.reader").locator("body");
const button = (win: Locator, name: string) => win.locator(`.toolbar button[data-name="${name}"]`);

test("PIA signs in, connects, takes a port in, registers anew when the server forgets, and gives the user's own tunnel back", async ({ page }) => {
  test.setTimeout(420_000);
  const pia = new FakePia();
  let helper: ChildProcess | undefined;
  try {
    await pia.start();
    const free = createServer();
    await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
    const port = (free.address() as { port: number }).port;
    await new Promise((r) => free.close(r));
    helper = spawn("python3", [new URL("tools/ossys-netd/ossys-netd.py", repo).pathname, "--port", String(port)], { env: { ...process.env, OSSYS_NETD_TOKEN: "playwright-pia-token" }, stdio: "ignore" });
    await expect.poll(() => new Promise((r) => { const c = connect(port, "127.0.0.1", () => { c.destroy(); r(true); }); c.on("error", () => r(false)); })).toBe(true);
    await page.addInitScript((o) => { if (!localStorage.getItem("ossys-options")) localStorage.setItem("ossys-options", JSON.stringify(o)); }, [["network.mode", "Relay only"], ["network.relay", `ws://127.0.0.1:${port}/ossys-net/1`], ["network.token", "playwright-pia-token"]]);
    const start = async () => {
      await page.goto("/");
      await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 40_000 });
      const term = await openTerminal(page);
      const run = async (line: string, timeout = 40_000) => { await term.locator(".titlebar").click({ position: { x: 200, y: 4 } }); return typeCommand(page, textOf(term), line, timeout); };
      await run(`for f in setup.json ca.pem; do curl -sk ${pia.setup}/$f -o /tmp/pia-$f; done`);
      return run;
    };
    const open = async (run: Awaited<ReturnType<typeof start>>) => {
      await run("PIA_STAND_IN=/tmp/pia-setup.json '/apps/Internet/!PIA/!Run' 2>/tmp/pia.err &");
      const main = titled(page, "document", /^PIA \(a stand-in, not the real service\)$/);
      await expect(body(main)).toContainText("not made or endorsed by Private Internet Access", { timeout: 60_000 });
      return main;
    };
    let run = await start();
    // The user's own tunnel, imported and off.
    const b64 = (k: Uint8Array) => Buffer.from(k).toString("base64");
    await run(`printf '[Interface]\\nPrivateKey = ${b64(keyPair().privateKey)}\\nAddress = 10.66.0.2/32\\n[Peer]\\nPublicKey = ${b64(keyPair().publicKey)}\\nEndpoint = 192.0.2.1:51820\\nAllowedIPs = 10.66.0.0/24\\n' > /tmp/wg.conf; tunnel import /tmp/wg.conf`);
    let main = await open(run);
    const say = (text: string | RegExp) => expect(body(main)).toContainText(text, { timeout: 60_000 });
    const box = async (text: string, press: string) => { const b = page.locator('.window[data-kind="box"]', { hasText: text }); await b.locator("button", { hasText: press }).click({ timeout: 60_000 }); await expect(b).toHaveCount(0); };

    // Signed in: a wrong password first.
    const signIn = async (password: string) => {
      await button(main, "sign").click();
      const form = titled(page, "form", /^Sign in/);
      await expect(form.locator('input[data-name="password"]')).toHaveAttribute("type", "password");
      await form.locator('input[data-name="user"]').fill(USER);
      await form.locator('input[data-name="password"]').fill(password);
      await form.locator('button[data-name="go"]').click();
      await expect(form).toHaveCount(0);
    };
    await signIn("wrong");
    await box("PIA did not accept that user name and password.", "OK");
    await signIn(PASSWORD);
    await say("Signed in.");
    // (Its icon on the icon bar brings its window to the front, over the Terminal's.)
    const front = () => page.locator('#iconbar .icon[data-icon-name="PIA"]').click();
    const choose = async (name: string) => { await front(); await pickFrom(main.locator('.toolbar [data-name="region"]'), name); };

    // A server whose certificate is not its own: refused in a sentence, and the user's own tunnel as it was.
    await choose("Badland");
    await button(main, "connect").click();
    await box("You have a WireGuard tunnel of your own, to 192.0.2.1:51820", "Connect");
    await box("its certificate could not be checked, so nothing was sent to it", "OK");
    expect(await run("tunnel status")).toMatch(/^State: +off\nEndpoint: +192\.0\.2\.1:51820\n/);
    expect(pia.asked).toEqual(["token", "token", "list"]);

    // Connected, by a name that is only text on the page.
    await choose("Zedland");
    await button(main, "connect").click();
    await box("You have a WireGuard tunnel of your own", "Connect");
    await expect(body(main).locator("h2")).toHaveText("Connected", { timeout: 60_000 });
    await say("Zedland");
    await say(pia.address);
    await say(/Last handshake\s*\d+ s ago/);
    await say("Your own WireGuard tunnel (to 192.0.2.1:51820) is put aside.");
    expect(await run("ping -c 1 198.51.100.7")).toContain("1 received");

    // A port, taken in to a program that listens on every address.
    await front();
    await main.locator('.toolbar input[data-name="forward"]').check();
    await say(`${pia.port}: connections to it reach the program here`);
    expect(pia.asked.slice(-2)).toEqual(["getSignature", "bindPort"]);
    await run(`python -c "import socket; s = socket.create_server(('', ${pia.port})); c, a = s.accept(); c.sendall(('hello ' + a[0]).encode()); c.close()" &`);
    await expect(async () => {
      const d = pia.peer.dial("203.0.113.9", 40000 + Math.floor(Math.random() * 9000), pia.address, pia.port);
      await expect.poll(() => d.text, { timeout: 3000 }).toBe("hello 203.0.113.9");
    }).toPass({ timeout: 40_000 });

    // A reload: the tunnel is as it was; the server forgot the key meanwhile, so opening PIA registers a new one.
    const registered = pia.asked.filter((a) => a === "addKey").length;
    pia.peer.register(keyPair().publicKey);
    run = await start();
    main = await open(run);
    await expect.poll(() => pia.asked.filter((a) => a === "addKey").length, { timeout: 90_000 }).toBe(registered + 1);
    await expect(body(main).locator("h2")).toHaveText("Connected", { timeout: 60_000 });
    await say(`${pia.port}: connections to it reach the program here`); // (the same port, bound again without being asked for)
    expect(pia.asked.filter((a) => a === "getSignature").length).toBe(1);

    // Forgotten again, and the sign-in run out: refused still, never outside, until Disconnect.
    pia.expired = true;
    pia.peer.register(keyPair().publicKey);
    await run("tunnel down; tunnel up");
    await expect(body(main).locator("h2")).toHaveText("Not working: connections are refused, not sent outside the tunnel", { timeout: 90_000 });
    await say("The sign-in has run out");
    expect(await run("ping -c 1 198.51.100.7; echo status=$?")).toMatch(/status=[1-9]/);
    await front();
    await button(main, "disconnect").click();
    await expect(body(main).locator("h2")).toHaveText("Not connected", { timeout: 30_000 });
    expect(await run("tunnel status")).toMatch(/^State: +off\nEndpoint: +192\.0\.2\.1:51820\n/);

    // Nothing secret where it could be read, nothing run from the list, and the protocol kept to.
    expect(await run("cat /tmp/pia.err; dmesg | grep -c 'invented\\|pt='")).toBe("0\n");
    expect(await page.evaluate(() => (window as unknown as { CANARY?: number }).CANARY)).toBeUndefined();
    expect(pia.wrong).toEqual([]);
  } finally {
    helper?.kill();
    await pia.close();
  }
});
