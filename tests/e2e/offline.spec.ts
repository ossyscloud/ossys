import { expect, test, type Page } from "@playwright/test";
import { typeCommand } from "./shell.ts";

// A second visit boots offline from cache. Runs against the production build,
// which is the only one with a service worker.

// The screen is drawn by a terminal emulator; #console-text holds its text.
const consoleText = (page: Page) => page.locator("#console-text");

async function bootToBash(page: Page) {
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 20_000 });
  await expect(consoleText(page)).toHaveText(/^OSSys v1\.5\.0(_\d+)? supervisor\n\nuser@ossys:~\$ $/, { timeout: 20_000 });
  await page.locator("#console").click();
}

async function sh(page: Page, line: string): Promise<string> {
  const before = (await consoleText(page).textContent()) ?? "";
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
  await expect(async () => {
    const now = (await consoleText(page).textContent()) ?? "";
    expect(now.length).toBeGreaterThan(before.length + line.length);
    expect(now.endsWith("user@ossys:~$ ")).toBe(true);
  }).toPass({ timeout: 20_000 });
  return ((await consoleText(page).textContent()) ?? "").slice(before.length + line.length + 1, -"user@ossys:~$ ".length);
}

test("a second visit boots and runs with no network at all", async ({ page, context }) => {
  await page.goto("/?shell");
  await bootToBash(page);
  // The first visit installs the service worker and fetches what it uses.
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  expect(await sh(page, "ls / | grep sys")).toBe("sys\n");

  await context.setOffline(true);
  await page.reload();
  await bootToBash(page);
  expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);
  expect(await sh(page, "ls / | grep sys")).toBe("sys\n");
  // Home is in memory, so it works offline like everything else (and starts empty).
  expect(await sh(page, "echo written offline > note.txt && cat note.txt")).toBe("written offline\n");
  // A program never used while online is not in the cache, and says so rather than hanging.
  expect(await sh(page, "tac /etc/motd 2>&1 | head -n 1")).toMatch(/tac/);
});

// On a first visit over a slow network the service worker installs, and takes the page (clients.claim()), after
// processes are running. Here the registration is held back until bash waits at its prompt (its worker held in
// Atomics.wait), as a slow install would be. In Firefox a claim waited for in activation then never settled, the
// worker stayed "activating", and every fetch it controlled hung: the next process never started.
test("a first visit's service worker takes the page while processes run", async ({ page }) => {
  await page.addInitScript(() => {
    const register = ServiceWorkerContainer.prototype.register;
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    (window as unknown as { releaseServiceWorker: () => void }).releaseServiceWorker = release;
    ServiceWorkerContainer.prototype.register = function (...args: Parameters<typeof register>) { return held.then(() => register.apply(this, args)); };
  });
  await page.goto("/?shell");
  await bootToBash(page);
  await page.evaluate(() => (window as unknown as { releaseServiceWorker: () => void }).releaseServiceWorker());
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state ?? "none"), { timeout: 20_000 }).toBe("activated");
  // Processes made after the claim (workers and the parts they import, through the worker), and a fetch of the page's.
  expect(await sh(page, "for i in 1 2 3 4 5 6; do /bin/true; done; ls / | grep sys")).toBe("sys\n");
  expect(await page.evaluate(() => fetch("/").then((r) => r.status))).toBe(200);
});

/** The service worker as the page sees it: a version waiting, the generations of the app's caches (see the test below), and whether the active version controls the page. */
const workerState = (page: Page) => page.evaluate(async () => {
  const registration = await navigator.serviceWorker.getRegistration();
  const names = (await caches.keys()).filter((name) => name.startsWith("ossys-app-"));
  return {
    waiting: registration?.waiting?.state ?? null,
    caches: names.map((name) => name.split("-").pop()).sort(),
    controlled: !!navigator.serviceWorker.controller && navigator.serviceWorker.controller === registration?.active,
  };
});
/** Has the browser look for a new version of the service worker now, and waits until it is installed and waiting. */
async function newVersion(page: Page, generations: string[]) {
  await page.evaluate(() => navigator.serviceWorker.getRegistration().then((registration) => registration!.update()));
  await expect.poll(() => workerState(page), { timeout: 20_000 }).toEqual({ waiting: "installed", caches: generations, controlled: true });
}

// A new version is never taken under a running session (a process worker's script fetched while the active version is
// replaced is lost in Chromium), but at a page's start before it makes any worker, and so at Restart, when it is
// the only window. Each version here is the build's own worker with its cache named for a generation, as a new build's
// is: `vite preview` serves it so for the cookie set here (vite.config.ts, updatesForTests).
test("a new version waits while programs run, and is taken at the next start and at Restart", async ({ page, context, baseURL }) => {
  test.setTimeout(120_000);
  const generation = (n: number) => context.addCookies([{ name: "ossys-test-sw-generation", value: String(n), url: baseURL! }]);
  await generation(0);
  await page.goto("/?shell");
  await bootToBash(page);
  await expect.poll(() => workerState(page), { timeout: 20_000 }).toEqual({ waiting: null, caches: ["0"], controlled: true });

  await generation(1);
  await newVersion(page, ["0", "1"]);
  // Processes go on starting through the old version.
  expect(await sh(page, "for i in 1 2 3 4 5 6; do /bin/true; done; ls / | grep sys")).toBe("sys\n");
  // Another tab's start does not take it while this one runs.
  const other = await context.newPage();
  await other.goto("/?shell");
  await expect(other.locator("body")).toHaveAttribute("data-boot", "blocked", { timeout: 20_000 });
  await other.close();
  expect(await workerState(page)).toEqual({ waiting: "installed", caches: ["0", "1"], controlled: true });
  expect(await sh(page, "ls / | grep sys")).toBe("sys\n");

  // The next start takes it before making any worker, the old version's cache goes, and everything runs. (The page
  // loads once: it never waited in vain for the new version and loaded again.)
  // (A page of the sign-in gate left open in another tab, an admin page say, does not hold it back.)
  const gate = await context.newPage();
  await gate.goto("/admin").catch(() => {});
  let loads = 0;
  page.on("load", () => loads++);
  await page.reload();
  await bootToBash(page);
  expect(loads).toBe(1);
  await gate.close();
  expect(await workerState(page)).toEqual({ waiting: null, caches: ["1"], controlled: true });
  expect(await sh(page, "for i in 1 2 3 4 5 6; do /bin/true; done; ls / | grep sys")).toBe("sys\n");

  // A session looks for a new version when its tab is seen again (and hourly), and the task manager's menu then offers
  // Restart for it, which takes it.
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 30_000 });
  loads = 0;
  const osMenu = page.locator('#iconbar .icon[data-icon-name="OSSys"]');
  const notice = page.locator('.menu .entry[data-text="An update is ready: Restart to use it"]');
  await osMenu.click({ button: "right" });
  await expect(page.locator('.menu .entry[data-text="Restart"]')).toBeVisible({ timeout: 20_000 });
  await expect(notice).toHaveCount(0);
  // (Check for updates asks the service worker at once: nothing newer yet.)
  await page.locator('.menu .entry[data-text="Check for updates"]').click();
  const box = page.locator('.window[data-kind="box"]');
  await expect(box.locator("p")).toHaveText(/^OSSys 1\.5\.0(_\d+)? is up to date\.$/, { timeout: 20_000 });
  await box.locator("button", { hasText: "OK" }).click();
  await generation(2);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect.poll(() => workerState(page), { timeout: 20_000 }).toEqual({ waiting: "installed", caches: ["1", "2"], controlled: true });
  const terminal = page.locator('#iconbar .icon[data-icon-name="Terminal"]');
  await terminal.click();
  const text = page.locator(".window .window-text");
  await expect(text).toHaveText(/\$ $/, { timeout: 20_000 });
  expect(await typeCommand(page, text, "ls / | grep sys")).toBe("sys\n");
  await expect(async () => {
    await page.keyboard.press("Escape");
    await osMenu.click({ button: "right" });
    await expect(notice).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 20_000 });
  const reloaded = page.waitForEvent("load", { timeout: 20_000 });
  await notice.click();
  await reloaded;
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 30_000 });
  expect(loads).toBe(1);
  expect(await workerState(page)).toEqual({ waiting: null, caches: ["2"], controlled: true });
  await terminal.click();
  await expect(text).toHaveText(/\$ $/, { timeout: 20_000 });
  expect(await typeCommand(page, text, "ls / | grep sys")).toBe("sys\n");

  // Whatever the browser does: a version that says it takes over and never does leaves a start later, not failed.
  await context.addCookies([{ name: "ossys-test-sw-stuck", value: "1", url: baseURL! }]);
  await generation(3);
  await newVersion(page, ["2", "3"]);
  await page.reload();
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 30_000 });
});

// After a deploy, an online load fetches the newer image's manifest (and keeps it), and its service worker may never
// install (here its install fails: the manifest served is not the one it was built with). Offline, the page served is
// the old version's, and it must run the image it was built with, never the newer one, whose programs may need a newer
// kernel. The newer image here is the build's with one more file (vite.config.ts, updatesForTests).
test("offline, the page runs its own build's image, not a newer one fetched online", async ({ page, context, baseURL }) => {
  test.setTimeout(120_000);
  const cookie = (name: string, value: number) => context.addCookies([{ name, value: String(value), url: baseURL! }]);
  await cookie("ossys-test-sw-generation", 0);
  await page.goto("/?shell");
  await bootToBash(page);
  await expect.poll(() => workerState(page), { timeout: 20_000 }).toEqual({ waiting: null, caches: ["0"], controlled: true });
  expect(await sh(page, "ls /etc | grep -c ossys-test-image")).toBe("0\n");

  await cookie("ossys-test-sw-generation", 1);
  await cookie("ossys-test-image", 1);
  await page.reload();
  await bootToBash(page);
  expect(await sh(page, "ls /etc | grep ossys-test-image")).toBe("ossys-test-image-1\n");
  // (The new version's install failed, leaving nothing.)
  await page.evaluate(() => navigator.serviceWorker.getRegistration().then((registration) => registration!.update()).catch(() => {}));
  expect(await workerState(page)).toEqual({ waiting: null, caches: ["0"], controlled: true });

  await context.setOffline(true);
  await page.reload();
  await bootToBash(page);
  expect(await sh(page, "ls /etc | grep -c ossys-test-image; for i in 1 2 3; do /bin/true; done; ls / | grep sys")).toBe("0\nsys\n");
});
