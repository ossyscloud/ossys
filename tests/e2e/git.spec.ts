import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { typeCommand } from "./shell";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { createServer as createHttp, type Server as HttpServer } from "node:http";
import { createServer } from "node:net";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

// git (components/ossys-gnu/ports/git) in a Terminal window: local work, and a clone, a push and a
// fetch over ssh through the real relay helper (tools/ossys-netd) to a bare repository on this
// machine, served by the host-native Dropbear server the Node tests build
// (.cache/ports/native-dropbear; skipped if it is not built) running this machine's git.

const windows = (page: Page) => page.locator(".window");
const textOf = (win: Locator) => win.locator(".window-text");

async function boot(page: Page, options: [string, string][] = []) {
  if (options.length) await page.addInitScript((o) => { localStorage.setItem("ossys-options", JSON.stringify(o)); }, options);
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Terminal"]')).toBeVisible();
}

async function openTerminal(page: Page): Promise<Locator> {
  const before = await windows(page).count();
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  await expect(windows(page)).toHaveCount(before + 1);
  const win = windows(page).nth(before);
  await expect(textOf(win)).toHaveText(/\$ $/, { timeout: 20_000 });
  return win;
}

/** Types a command at the shell and returns what it printed. */
const sh = (page: Page, text: Locator, line: string, timeout = 60_000) => typeCommand(page, text, line, timeout);

test("init, add, commit, log and diff in a Terminal", async ({ page }) => {
  test.setTimeout(180_000);
  await boot(page);
  const text = textOf(await openTerminal(page));
  await page.locator(".window").first().click();
  expect(await sh(page, text, "git --version")).toBe("git version 2.56.1\n");
  await sh(page, text, "git config --global user.name Tester; git config --global user.email t@example.com");
  expect(await sh(page, text, "git init -q proj; cd proj; echo hello > a.txt; git add a.txt")).toBe("");
  expect(await sh(page, text, "git commit -qm first; echo more >> a.txt; git commit -qam second; echo ok")).toBe("ok\n");
  expect(await sh(page, text, "git log --oneline | cat")).toMatch(/^[0-9a-f]{7} second\n[0-9a-f]{7} first\n$/);
  expect(await sh(page, text, "echo x >> a.txt; git diff --stat; git status --short")).toMatch(/a\.txt \| 1 \+\n 1 file changed, 1 insertion\(\+\)\n M a\.txt\n$/);
  // Colour on the terminal, none in a pipe.
  expect(await sh(page, text, "git diff --stat | od -c | grep -c 033")).toBe("0\n");
});

test("without the helper, a clone over ssh or https fails at once and says the helper is needed", async ({ page }) => {
  test.setTimeout(180_000);
  await boot(page, [["network.mode", "Browser only"]]);
  const text = textOf(await openTerminal(page));
  const ssh = await sh(page, text, "git clone ssh://user@192.0.2.1/repo.git x");
  expect(ssh).toContain("git-ssh: could not connect. ssh needs the ossys-netd helper running on your computer (see Configure > Network, or run netstatus).");
  expect(ssh).toContain("fatal: Could not read from remote repository.");
  const https = await sh(page, text, "git clone https://192.0.2.1/repo.git y");
  expect(https).toContain("OSSys: this connection needs the ossys-netd helper; see Configure > Network, or run netstatus");
});

const HELPER = new URL("../../tools/ossys-netd/ossys-netd.py", import.meta.url);
const NATIVE = join(new URL("../../.cache/ports/native-dropbear/src/", import.meta.url).pathname);
const hasGit = (() => { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();

test.describe("over ssh through the helper", () => {
  test.skip(!existsSync(HELPER) || !existsSync(join(NATIVE, "dropbear")) || !hasGit, "needs tools/ossys-netd, the native dropbear (built by the Node tests) and git");
  const token = "playwright-git-token";
  const SSH_PORT = 2297;
  let helper: ChildProcess, server: ChildProcess, keys: HttpServer;
  let port = 0, keyPort = 0, dir = "";
  const user = userInfo().username;

  test.beforeAll(async () => {
    const free = createServer();
    await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
    port = (free.address() as { port: number }).port;
    await new Promise((r) => free.close(r));
    helper = spawn("python3", [HELPER.pathname, "--port", String(port)], { env: { ...process.env, OSSYS_NETD_TOKEN: token }, stdio: "ignore" });
    // A client key (OpenSSH's, as git-ssh runs OpenSSH's ssh) made here with this machine's ssh-keygen,
    // served on loopback (the page fetches it with curl).
    dir = mkdtempSync(join(homedir(), ".ossys-git-e2e-"));
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "client")], { stdio: "ignore" });
    const pub = readFileSync(join(dir, "client.pub"), "utf8").trim().split(" ").slice(0, 2).join(" ");
    mkdirSync(join(dir, "auth"), { mode: 0o700 });
    writeFileSync(join(dir, "auth/authorized_keys"), pub + "\n", { mode: 0o600 });
    execFileSync(join(NATIVE, "dropbearkey"), ["-t", "ed25519", "-f", join(dir, "host")], { stdio: "ignore" });
    keys = createHttp((_req, res) => { res.end(readFileSync(join(dir, "client"))); });
    await new Promise<void>((r) => keys.listen(0, "127.0.0.1", r));
    keyPort = (keys.address() as { port: number }).port;
    // The bare repository, with a few commits.
    const bare = join(dir, "up.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    const seed = join(dir, "seed");
    execFileSync("git", ["clone", "-q", bare, seed], { stdio: "ignore" });
    for (let i = 1; i <= 3; i++) {
      writeFileSync(join(seed, `f${i}.txt`), `file ${i}\n`.repeat(500));
      execFileSync("git", ["-C", seed, "add", "."]);
      execFileSync("git", ["-C", seed, "-c", "user.name=U", "-c", "user.email=u@e", "commit", "-qm", `c${i}`]);
    }
    execFileSync("git", ["-C", seed, "push", "-q", "origin", "HEAD:main"], { stdio: "ignore" });
    server = spawn(join(NATIVE, "dropbear"), ["-F", "-E", "-s", "-m", "-r", join(dir, "host"), "-D", join(dir, "auth"), "-p", `127.0.0.1:${SSH_PORT}`, "-P", join(dir, "pid")], { stdio: "ignore" });
    for (let i = 0; i < 100; i++) {
      const up = await new Promise<boolean>((resolve) => { const p = createServer().listen(port, "127.0.0.1"); p.on("listening", () => { p.close(); resolve(false); }); p.on("error", () => resolve(true)); });
      if (up) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  });
  test.afterAll(async () => {
    helper?.kill();
    server?.kill();
    await new Promise((r) => keys?.close(r));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("git clone ssh://, push and fetch, with nothing but the URL and a key", async ({ page }) => {
    test.setTimeout(240_000);
    await boot(page, [["network.mode", "Relay only"], ["network.relay", `ws://127.0.0.1:${port}/ossys-net/1`], ["network.token", token]]);
    const text = textOf(await openTerminal(page));
    await sh(page, text, `mkdir -p ~/.ssh; curl -s http://127.0.0.1:${keyPort}/ > ~/.ssh/id_ed25519; chmod 600 ~/.ssh/id_ed25519; git config --global user.name Me; git config --global user.email me@e`);
    const url = `ssh://${user}@127.0.0.1:${SSH_PORT}${join(dir, "up.git")}`;
    const t = Date.now();
    const clone = await sh(page, text, `git clone ${url} w; cd w; git log --oneline | wc -l`, 120_000);
    console.log("clone in the browser:", Date.now() - t, "ms");
    expect(clone).toMatch(/into 'w'\.\.\.[\s\S]*\n3\n$/);
    expect(await sh(page, text, "echo mine > mine.txt; git add .; git commit -qm 'from the browser'; git push 2>&1 | tail -n 1", 120_000)).toMatch(/main -> main/);
    expect(execFileSync("git", ["-C", join(dir, "up.git"), "log", "-1", "--format=%s"], { encoding: "utf8" })).toBe("from the browser\n");
    const seed = join(dir, "seed");
    execFileSync("git", ["-C", seed, "pull", "-q", "origin", "main"], { stdio: "ignore" });
    writeFileSync(join(seed, "later.txt"), "later\n");
    execFileSync("git", ["-C", seed, "add", "."]);
    execFileSync("git", ["-C", seed, "-c", "user.name=U", "-c", "user.email=u@e", "commit", "-qm", "later"]);
    execFileSync("git", ["-C", seed, "push", "-q", "origin", "HEAD:main"], { stdio: "ignore" });
    expect(await sh(page, text, "git pull 2>&1 | tail -n 1; cat later.txt", 120_000)).toMatch(/later\n$/);
  });
});
