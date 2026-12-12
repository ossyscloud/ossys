import { readFileSync } from "node:fs";
import { listing, pickFrom } from "./shell";
import { expect, test, type Locator, type Page } from "@playwright/test";

// !X2Go (packages/apps/Internet/!X2Go): connections made in its form, listed and saved; Connect with no relay helper says
// so plainly; then, with the x2go test's stand-ins for ssh and nxproxy (toolchains/ports/x11-clients/test, named by
// X2GO_SSH and X2GO_NXPROXY; the stand-in server keeps a list of sessions in /tmp/x2go-fake/sessions), Connect with
// no sessions starts one in a window of its own (the real Xossys, rooted), whose closing suspends it; with some, the
// chooser (one list, its buttons at the right greyed until a row is chosen) resumes, ends or starts one; closing the last
// window, or Quit, suspends and quits. The commands the stand-in server received are checked in order. No real server
// is contacted.

test.use({ actionTimeout: 20_000 });

const STANDINS = new URL("../../toolchains/ports/x11-clients/test/", import.meta.url);
const viewer = (page: Page, path: string) => page.locator(`.window[data-kind="icons"]`).filter({ has: page.locator(".title", { hasText: new RegExp(`^${path}( —.*)?$`) }) });
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name.replace(/[.!]/g, "\\$&")}$`) }) });
const titled = (page: Page, kind: string, title: RegExp) => page.locator(`.window[data-kind="${kind}"]`).filter({ has: page.locator(".title", { hasText: title }) });
const textOf = (win: Locator) => win.locator(".window-text");
const button = (win: Locator, name: string) => win.locator(`.toolbar button[data-name="${name}"]`);
const reader = (win: Locator) => win.frameLocator("iframe.reader");
const main = (page: Page) => titled(page, "document", /^X2Go connections$/);
const front = (win: Locator) => win.dispatchEvent("pointerdown");

async function boot(page: Page) {
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
}

/** Runs a command in a Terminal window (opened on first use), returning what it printed. */
async function sh(page: Page, line: string): Promise<string> {
  const terminals = () => page.locator('.window[data-kind="terminal"]').filter({ has: page.locator(".title", { hasText: /^Terminal$/ }) });
  let term = terminals().first();
  if ((await term.count()) === 0) {
    await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
    term = terminals().first();
    await expect(textOf(term)).toHaveText(/\$ $/, { timeout: 20_000 });
  }
  await front(term);
  await term.locator(".content").click();
  const mark = `@@${Math.floor(Math.random() * 1e6)}@@`;
  await page.keyboard.insertText(`printf '%s%s\\n' '${mark.slice(0, 3)}' '${mark.slice(3)}'; ${line}`);
  await page.keyboard.press("Enter");
  await expect(async () => {
    const now = (await textOf(term).textContent()) ?? "";
    expect(now).toContain(`${mark}\n`);
    expect(now).toMatch(/\$ $/);
  }).toPass({ timeout: 60_000 });
  const now = (await textOf(term).textContent()) ?? "";
  return now.slice(now.lastIndexOf(`${mark}\n`) + mark.length + 1, now.lastIndexOf("\n") + 1);
}

/** Writes a file through a Terminal (base64, so that any bytes survive the typing). */
async function put(page: Page, path: string, content: string) {
  const b64 = Buffer.from(content, "utf8").toString("base64");
  await sh(page, `: > ${path}.b64`);
  for (let i = 0; i < b64.length; i += 3000) await sh(page, `printf %s '${b64.slice(i, i + 3000)}' >> ${path}.b64`);
  expect(await sh(page, `base64 -d ${path}.b64 > ${path} && rm ${path}.b64 && chmod +x ${path} && echo ok`)).toBe("ok\n");
}

async function tool(win: Locator, name: string) {
  await front(win);
  await button(win, name).click();
}

test("X2Go keeps connections, says what is missing, and runs x2go on a terminal window of its own", async ({ page }) => {
  test.setTimeout(300_000);
  await boot(page);
  // From Apps ▸ Internet, beside the web browser.
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "Internet").dblclick();
  // (Claws Mail and HexChat are ossys-gtk-apps's, WebDog webdog's: there or not.)
  await expect(viewer(page, "/apps/Internet").locator(".window-text")).toHaveText(listing(["!Browse", "!Calendar", "!ClawsMail", "!HexChat", "!Mail", "!WebDog", "!X2Go"], ["!ClawsMail", "!HexChat", "!WebDog"]));
  await item(viewer(page, "/apps/Internet"), "!X2Go").dblclick();
  const win = main(page);
  await expect(win).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="X2Go"]')).toBeVisible();
  await expect(win.locator(".toolbar button")).toHaveText(["New...", "Edit...", "Delete", "Connect", "Sessions..."]);
  await expect(button(win, "connect")).toBeDisabled();
  await expect(reader(win).locator("p").first()).toContainText("There are no connections yet");

  // A connection, made in the form: a wrong one is refused, saying why; a right one is listed and saved.
  await tool(win, "new");
  const form = titled(page, "form", /^New connection$/);
  await expect(form).toBeVisible();
  await expect(form.locator('select[data-name="type"] option')).toHaveText(["Terminal (xterm)", "XFCE", "MATE", "LXDE", "KDE", "Custom command"]);
  await form.locator('input[data-name="name"]').fill("Test <b>one</b>");
  await form.locator('input[data-name="host"]').fill("-oProxyCommand=x");
  await form.locator('input[data-name="user"]').fill("user");
  await pickFrom(form.locator('select[data-name="type"]'), "XFCE");
  await form.locator('button[data-name="save"]').click();
  const said = titled(page, "box", /^Message from X2Go$/);
  await expect(said).toContainText("host name");
  await said.locator("button", { hasText: "OK" }).click();
  await form.locator('input[data-name="host"]').fill("x2go.example.org");
  await form.locator('button[data-name="save"]').click();
  await expect(form).toHaveCount(0);
  const row = reader(win).locator("tr", { hasText: "Test <b>one</b>" });
  await expect(row).toContainText("user@x2go.example.org");
  await expect(row).toContainText("XFCE");
  await expect(reader(win).locator("b", { hasText: "one" })).toHaveCount(0);
  await expect(button(win, "connect")).toBeEnabled();
  expect(await sh(page, "grep -c x2go.example.org /home/.x2go/connections.json; stat -c %a /home/.x2go/connections.json")).toBe("1\n600\n");

  // No relay helper here: Connect says so in a box, and runs nothing.
  await tool(win, "connect");
  const cannot = titled(page, "box", /^X2Go cannot reach Test <b>one<\/b>$/);
  await expect(cannot).toContainText("ossys-netd helper");
  await cannot.locator("button", { hasText: "OK" }).click();
  await expect(titled(page, "terminal", /^X2Go: /)).toHaveCount(0);

  // The stand-ins: X2Go is started again with x2go told to use them (the connection is still saved), the server with
  // no sessions, and nxproxy staying while a session is in use.
  await put(page, "/tmp/fake-ssh", readFileSync(new URL("x2go-fake-ssh", STANDINS), "utf8"));
  await put(page, "/tmp/fake-nxproxy", readFileSync(new URL("x2go-fake-nxproxy", STANDINS), "utf8"));
  await sh(page, "mkdir -p /tmp/x2go-fake && : > /tmp/x2go-fake/sessions");
  const icon = page.locator('#iconbar .icon[data-icon-name="X2Go"]');
  const quit = async () => {
    await icon.click({ button: "right" });
    await page.locator('.menu .entry[data-text="Quit"]').click();
    await expect(icon).toHaveCount(0, { timeout: 60_000 });
  };
  const start = async () => {
    await sh(page, "X2GO_SSH=/tmp/fake-ssh X2GO_NXPROXY=/tmp/fake-nxproxy FAKE_STAY=1 python '/apps/Internet/!X2Go/!RunImage.py' > /dev/null 2>&1 &");
    await expect(win).toBeVisible({ timeout: 60_000 });
  };
  await quit();
  await start();
  await expect(reader(win).locator("tr", { hasText: "Test <b>one</b>" })).toBeVisible();

  // Connect with no sessions: listed in the connection's terminal window, then a new one at once, in one window of its
  // own (a rooted X server x2go started); the terminal window closes once the session is up.
  // (Titled with the connection's name: x2go -N, Xossys's -title.)
  const session = page.locator('.window:not([data-kind="terminal"])').filter({ has: page.locator(".title", { hasText: /^X2Go: Test <b>one<\/b>$/ }) });
  // (The first line: bash may add a line saying X2Go, its job, is done.)
  const first = async (line: string) => (await sh(page, line)).split("\n")[0];
  const suspends = () => first("grep -c x2gosuspend-session /tmp/x2go-fake/calls || true");
  // (Waits until the stand-in server has been asked something n times: x2go may still be at work when a window shows.)
  const asked = (what: string, n: number) => expect.poll(() => first(`grep -c '${what}' /tmp/x2go-fake/calls || true`), { timeout: 60_000 }).toBe(String(n));
  await tool(win, "connect");
  await expect(session).toBeVisible({ timeout: 90_000 });
  await expect(titled(page, "terminal", /^X2Go: Test <b>one<\/b>$/)).toHaveCount(0, { timeout: 60_000 });
  await asked("x2goruncommand", 1);
  // Closing it suspends the session; X2Go stays, as its Connections window is open.
  await session.locator(".titlebar .close").click();
  await asked("x2gosuspend-session", 1);
  await asked("control stop", 1);
  await expect(session).toHaveCount(0);
  await expect(icon).toBeVisible();

  // Connect again, with a second session on the server (running elsewhere): the chooser lists both, a row each, with one
  // set of buttons at its right; those that act on a session are greyed until a row is chosen, by a click anywhere on it.
  await sh(page, "echo '4545|user-60-1764540000_stDLXDE_dp24|60|server|R|2026-12-08T09:30:00|00112233445566778899aabbccddeeff|10.1.2.3|30021|30022|2026-12-08T09:31:00|user|0|30023|-1|-1' >> /tmp/x2go-fake/sessions");
  await tool(win, "connect");
  const chooser = titled(page, "form", /^X2Go sessions: Test <b>one<\/b>$/);
  const gadget = (name: string) => chooser.locator(`.gadget[data-gadget="${name}"]`);
  const choice = (name: string) => chooser.locator(`button[data-name="${name}"]`);
  const radio = (i: number) => gadget(`row${i}`).locator("input");
  await expect(chooser).toBeVisible({ timeout: 90_000 });
  await expect(chooser.locator('input[type="radio"]')).toHaveCount(2);
  for (const [name, text] of [["row0", "XFCE desktop"], ["display0", "50"], ["state0", "Suspended"], ["started0", "2026-12-08 10:01"],
    ["row1", "LXDE desktop"], ["display1", "60"], ["state1", "Running"], ["started1", "2026-12-08 09:30"]]) await expect(gadget(name!)).toHaveText(text!);
  await expect(chooser.locator("button[data-name]")).toHaveText(["Resume", "Suspend", "Terminate", "New", "Cancel"]);
  for (const name of ["resume", "suspend", "terminate"]) await expect(choice(name)).toBeDisabled();
  for (const name of ["new", "cancel"]) await expect(choice(name)).toBeEnabled();
  await chooser.screenshot({ path: test.info().outputPath("chooser-none-chosen.png") });
  // The running one, by a click on its Status: all three work.
  await gadget("row1").click({ position: { x: 280, y: 12 } });
  await expect(radio(1)).toBeChecked();
  for (const name of ["resume", "suspend", "terminate"]) await expect(choice(name)).toBeEnabled();
  await chooser.screenshot({ path: test.info().outputPath("chooser-one-chosen.png") });
  // Up chooses the suspended one, which cannot be suspended; Return resumes it and shows it in a window again.
  await page.keyboard.press("ArrowUp");
  await expect(radio(0)).toBeChecked();
  await expect(choice("suspend")).toBeDisabled();
  await expect(choice("resume")).toBeEnabled();
  // (A double-click on a row is Return: here on the row already chosen.)
  await radio(0).dblclick();
  await expect(chooser).toHaveCount(0);
  await expect(session).toBeVisible({ timeout: 90_000 });
  await expect(titled(page, "terminal", /^X2Go: Test <b>one<\/b>$/)).toHaveCount(0, { timeout: 60_000 });
  // With no other window of X2Go's open, closing the session's window suspends it and X2Go quits.
  await main(page).locator(".titlebar .close").click();
  await expect(win).toHaveCount(0);
  await session.locator(".titlebar .close").click();
  await expect(icon).toHaveCount(0, { timeout: 60_000 });
  expect(await suspends()).toBe("2");
  await asked("control stop", 2);

  // Sessions... shows the chooser (Escape puts it away, changing nothing): Terminate asks once and ends the session chosen;
  // the one left starts chosen; New starts another; Quit suspends it.
  await start();
  await tool(win, "sessions");
  await expect(gadget("row0")).toHaveText("XFCE desktop", { timeout: 90_000 });
  await gadget("row0").click();
  await page.keyboard.press("Escape");
  await expect(chooser).toHaveCount(0);
  await tool(win, "sessions");
  await expect(gadget("row0")).toHaveText("XFCE desktop", { timeout: 90_000 });
  await expect(choice("terminate")).toBeDisabled();
  await gadget("row0").click();
  await choice("terminate").click();
  const ask = titled(page, "box", /^Terminate the session\?$/);
  await expect(ask).toContainText("Terminate this session? Programs running in it are ended.");
  await ask.locator("button", { hasText: "Terminate" }).click();
  await expect(gadget("note")).toContainText("1 session.", { timeout: 90_000 });
  await expect(gadget("row0")).toHaveText("LXDE desktop");
  await expect(radio(0)).toBeChecked();
  for (const name of ["resume", "suspend", "terminate"]) await expect(choice(name)).toBeEnabled();
  await choice("new").click();
  await expect(session).toBeVisible({ timeout: 90_000 });
  await asked("x2goruncommand", 2);
  await quit();
  await expect(session).toHaveCount(0);
  // What the stand-in server was asked, in order (x2go -r lists the sessions itself, to find the one it resumes; the
  // reads of the agent's log, "sh", for whether it is in its full-screen mode, made while a session is up, left out).
  // (One a line, as a Terminal window would wrap a long one; less any line of bash's about its jobs.)
  const order = (await sh(page, "sed -nE 's/^exec [^ ]+ (setsid )?([^ ]+).*/\\2/p; s/^control ([^ ]+).*/control \\1/p' /tmp/x2go-fake/calls"))
    .split("\n").filter((line) => line && line !== "sh" && !line.startsWith("["));
  expect(order.join(" ")).toBe(
    "x2golistsessions x2gostartagent x2goruncommand x2gosuspend-session control stop " +
    "x2golistsessions x2golistsessions x2goresume-session x2gosuspend-session control stop " +
    "x2golistsessions x2golistsessions x2goterminate-session x2golistsessions x2gostartagent x2goruncommand x2gosuspend-session control stop");
  // Every ssh shared one connection (one login).
  expect(await first("sort -u /tmp/x2go-fake/ssh-options | grep -c Control")).toBe("3");
});
