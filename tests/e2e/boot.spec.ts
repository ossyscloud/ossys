import { expect, test, type Locator } from "@playwright/test";
import { boot, openTerminal, sh } from "../../packages/test-kit/src/e2e.ts";

test("boots to 'kernel up' with a kernel worker that can share memory", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#status")).toContainText("kernel up");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);

  // The call transport depends on all three.
  const caps = await page.locator("body").getAttribute("data-kernel-caps");
  expect(JSON.parse(caps ?? "{}")).toEqual({
    crossOriginIsolated: true,
    sharedArrayBuffer: true,
    nestedWorkers: true,
  });
});

test("only one tab runs OSSys; a second tab can take over", async ({ context }) => {
  const first = await context.newPage();
  await first.goto("/");
  await expect(first.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });

  const second = await context.newPage();
  await second.goto("/");
  await expect(second.locator("body")).toHaveAttribute("data-boot", "blocked");
  await expect(second.locator("#status")).toContainText("already running in another tab");
  await expect(first.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });

  await second.getByRole("button", { name: "Use OSSys in this tab instead" }).click();
  await expect(second.locator("#status")).toContainText("kernel up");
  await expect(second.locator("#take-over")).toBeHidden();
  await expect(first.locator("body")).toHaveAttribute("data-boot", "superseded");
  await expect(first.locator("#status")).toContainText("moved to another tab");

  // Closing the running tab frees the instance for the next one.
  await second.close();
  await first.reload();
  await expect(first.locator("#status")).toContainText("kernel up");
});

test("fails loudly when the isolation headers are missing", async ({ page }) => {
  await page.route("**/*", async (route) => {
    const response = await route.fetch();
    const headers = { ...response.headers() };
    delete headers["cross-origin-opener-policy"];
    delete headers["cross-origin-embedder-policy"];
    await route.fulfill({ response, headers });
  });
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "failed");
  await expect(page.locator("#status")).toContainText("not cross-origin isolated");
});

test("the content security policy refuses nothing, and no string reaches a Trusted Types sink, through boot, a Terminal and a Node program, a viewer, a menu, Edit, Configure, Browse and What's new", async ({ page }) => {
  test.setTimeout(240_000);
  // (Trusted Types are sent as a policy that only reports, ADR 0142: what would be refused is heard as the rest is, by the
  // documents' listeners; and every report a browser posts, a worker's among them, is seen as a request.)
  const reported: string[] = [];
  page.on("request", (r) => { if (r.method() === "POST" && new URL(r.url()).pathname === "/gate/csp-report") reported.push(r.postData() ?? ""); });
  // (What the page and its frames refuse, as each hears it: the page's documents by a listener of their own, and a frame
  // that runs no script of its own, Browse's document, by one the page adds as it loads.)
  await page.addInitScript(() => {
    const seen: string[] = ((globalThis as { __refused?: string[] }).__refused = []);
    const hear = (d: Document) => d.addEventListener("securitypolicyviolation", (e) => {
      seen.push(`${e.disposition} ${e.effectiveDirective} ${e.blockedURI} at ${e.sourceFile}:${e.lineNumber} ${e.sample}`);
    });
    hear(document);
    document.addEventListener("load", (e) => {
      if (e.target instanceof HTMLIFrameElement) try { if (e.target.contentDocument) hear(e.target.contentDocument); } catch { /* another origin's */ }
    }, true);
  });
  const told: string[] = [];
  page.on("console", (m) => { if (/Content.Security.Policy/i.test(m.text())) told.push(m.text()); });
  await boot(page);
  const item = (win: Locator, name: string) => win.locator(".item").filter({ has: page.locator("span", { hasText: new RegExp(`^${name.replace(/[.!]/g, "\\$&")}$`) }) });
  const viewer = (path: string) => page.locator(`.window[data-kind="icons"][data-help="${path}"]`);

  // A Terminal: a cell of 24-bit colour (xterm.js colours it by a style attribute), and a Node program in the sandbox.
  const term = await openTerminal(page);
  expect(await sh(page, term, "printf '\\033[38;2;200;30;30mred\\033[48;2;0;90;0mgreen\\033[0m\\n'")).toBe("redgreen\n");
  await expect(term.locator(".xterm-rows span").filter({ hasText: /^red$/ }).first()).toHaveCSS("color", "rgb(200, 30, 30)");
  expect(await sh(page, term, `node -e 'console.log("node", 6 * 7)'`, 60_000)).toBe("node 42\n");

  // Edit, Configure (a section of it), and Browse's home page in its document frame, styled. (Each window is closed
  // once seen, so that the viewer is not covered.)
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  const close = (win: Locator) => win.getByRole("button", { name: "Close" }).click();
  // (A menu: every panel of it is built when it opens, its info boxes and their sprites with it.)
  await item(viewer("/apps"), "!Edit").click({ button: "right" });
  await expect(page.locator(".menu .menu-info img.sprite").first()).toBeAttached();
  await page.keyboard.press("Escape");
  await expect(page.locator(".menu")).toHaveCount(0);
  await item(viewer("/apps"), "!Edit").dblclick();
  const edit = page.locator('.window[data-kind="text"]');
  await expect(edit.locator(".title")).toHaveText("Untitled", { timeout: 60_000 });
  await close(edit);
  await item(viewer("/apps"), "!Configure").dblclick();
  const sections = page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: /^Configuration$/ }) });
  await item(sections, "Look and feel").dblclick({ timeout: 60_000 });
  const pane = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: /^Look and feel configuration$/ }) });
  await expect(pane).toBeVisible();
  await close(pane);
  await close(sections);
  await item(viewer("/apps"), "Internet").dblclick();
  await item(viewer("/apps/Internet"), "!Browse").dblclick();
  const browse = page.locator('.window[data-kind="document"]').first();
  await expect(browse.locator(".window-text")).toContainText("Browse shows each page in one of three ways", { timeout: 60_000 });
  // (Read from the page: the frame runs no script, its own or a test's.)
  await expect.poll(() => browse.locator("iframe.reader").evaluate((f: HTMLIFrameElement) => {
    const d = f.contentDocument;
    return d?.body ? d.defaultView!.getComputedStyle(d.body).paddingLeft : "";
  })).toBe("20px");

  const refused: string[] = [];
  for (const frame of page.frames()) refused.push(...await frame.evaluate(() => (globalThis as { __refused?: string[] }).__refused ?? []).catch(() => []));
  expect(refused).toEqual([]);
  expect(told).toEqual([]);
  expect(reported).toEqual([]);

  // What's new carries a policy of its own that allows its one inline style sheet, by its hash.
  const notes = await page.context().newPage();
  notes.on("console", (m) => { if (/Content.Security.Policy/i.test(m.text())) told.push(m.text()); });
  await notes.goto("/changelog.html");
  await expect(notes.locator("main")).toHaveCSS("padding-bottom", "48px");
  expect(told).toEqual([]);
});

test("what the policy refuses, the browser reports to the gate's path", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  // (A style element written into the page, as injected markup would: refused, and told to the path the policy names,
  // which the dev server answers as a gate does.)
  const told = page.waitForRequest((r) => r.method() === "POST" && new URL(r.url()).pathname === "/gate/csp-report");
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = "body { outline: 3px solid red }";
    document.head.append(style);
  });
  const request = await told;
  expect(request.headers()["content-type"]).toBe("application/csp-report");
  const report = (request.postDataJSON() as { "csp-report": Record<string, unknown> })["csp-report"];
  expect(report).toMatchObject({ "effective-directive": "style-src-elem", "blocked-uri": "inline", disposition: "enforce" });
  expect((await request.response())?.status()).toBe(204);
  await expect(page.locator("body")).toHaveCSS("outline-style", "none");
});
