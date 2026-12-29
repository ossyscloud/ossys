import { expect, test, type Locator, type Page } from "@playwright/test";

// !Angus (packages/apps/Utilities/!Angus) and Configure's Angus section against a stand-in for OpenAI: the browser's own
// requests to api.openai.com are answered here, so nothing goes to a real provider. Off as shipped; a key given in
// Configure; a question, its answer shown as text with its links numbers; the conversation kept, found again and deleted;
// and the key in no window, no file and no kept record.

test.use({ actionTimeout: 20_000 });

const KEY = "sk-stand-in-0123456789";
const viewer = (page: Page, path: string) => page.locator(`.window[data-kind="icons"][data-help="${path}"]`);
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name.replace(/[.!]/g, "\\$&")}$`) }) });
const titled = (page: Page, kind: string, title: RegExp) => page.locator(`.window[data-kind="${kind}"]`).filter({ has: page.locator(".title", { hasText: title }) });
const reader = (win: Locator) => win.frameLocator("iframe.reader").locator("body");
const button = (win: Locator, name: string) => win.locator(`button[data-name="${name}"]`);

test("Angus is off until Configure is given a model and key, then answers, and keeps the conversation", async ({ page, context }) => {
  test.setTimeout(240_000);
  const asked: { url: string; key: string | undefined; body: string }[] = [];
  await context.route("https://api.openai.com/**", async (route) => {
    const q = route.request(), headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type" };
    if (q.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    asked.push({ url: q.url(), key: q.headers().authorization, body: q.postData() ?? "" });
    if (q.url().endsWith("/models")) return route.fulfill({ headers, json: { data: [{ id: "big-dog" }, { id: "small-dog" }] } });
    if (!q.postData()?.includes('"stream"')) return route.fulfill({ headers, json: { choices: [{ message: { content: "OK" } }] } });
    const say = (content: string, finish_reason: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason }] })}\n\n`;
    return route.fulfill({ headers: { ...headers, "content-type": "text/event-stream" }, body: `${say("A **Samoyed** is a dog. <img src=x onerror=\"parent.CANARY=1\"> ")}${say(`[more](https://dogs.example/) ${KEY}`, "stop")}data: {"choices":[],"usage":{"total_tokens":1234}}\n\ndata: [DONE]\n\n` });
  });

  // (Behind a gate, as the development page is told to be, for Log out at the end.)
  await page.addInitScript(() => {
    if (location.pathname === "/") localStorage.setItem("ossys-storage-dev", JSON.stringify({ account: { login: "ann", name: "Ann", email: "ann@example.invalid", role: "user", networking: false, expires: null, url: "/account" } }));
  });
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  await item(viewer(page, "/apps"), "Utilities").dblclick();
  await item(viewer(page, "/apps/Utilities"), "!Angus").dblclick();
  const main = titled(page, "document", /- Angus$/).first();
  await expect(reader(main)).toContainText("It is off until you choose the model", { timeout: 60_000 });
  await expect(page.locator('#iconbar .icon[data-icon-name="Angus"]')).toBeVisible();

  await reader(main).locator("a", { hasText: "Choose in Configure" }).click();
  const form = titled(page, "form", /^Angus configuration$/);
  await expect(form).toContainText("Nothing is sent anywhere", { timeout: 60_000 });
  await form.locator('select[data-name="provider"]').selectOption("OpenAI");
  await expect(form).toContainText("is sent to OpenAI (api.openai.com)");
  await expect(form.locator('input[data-name="key"]')).toHaveAttribute("type", "password");
  await form.locator('input[data-name="key"]').fill(KEY);
  await button(form, "list").click();
  await expect(form).toContainText("OpenAI has 2 models", { timeout: 30_000 });
  await form.locator('select[data-name="found"]').selectOption("small-dog");
  await expect(form.locator('input[data-name="model"]')).toHaveValue("small-dog");
  await button(form, "test").click();
  await expect(form).toContainText("It works: OpenAI answered.", { timeout: 30_000 });
  await expect(form.locator('input[data-name="key"]')).toHaveValue("");
  await expect(form).toContainText("one is kept");
  if (process.env.ANGUS_SHOTS) await page.screenshot({ path: `${process.env.ANGUS_SHOTS}/configure.png` });
  await form.locator(".close").first().click();

  const field = main.locator('.toolbar input[data-name="message"]');
  await field.click();
  await field.fill("What is a Samoyed?");
  await field.press("Enter");
  await expect(reader(main)).toContainText('A Samoyed is a dog. <img src=x onerror="parent.CANARY=1"> more (dogs.example) [key]', { timeout: 60_000 });
  await expect(main.locator(":scope > .status")).toContainText("is sent to OpenAI (small-dog). Used today: 1,234 of 200,000 tokens.");
  await expect(field).toHaveValue("");
  await expect(field).toBeFocused();
  for (const l of await reader(main).locator("a").evaluateAll((all) => all.map((a) => a.getAttribute("data-href") ?? ""))) expect(l).toMatch(/^\/angus\/\d+$/);
  await expect(reader(main).locator("img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { CANARY?: number }).CANARY)).toBeUndefined();
  if (process.env.ANGUS_SHOTS) await page.screenshot({ path: `${process.env.ANGUS_SHOTS}/angus.png` });
  expect(asked.map((q) => [q.url.slice(26), q.key])).toEqual([["models", `Bearer ${KEY}`], ["chat/completions", `Bearer ${KEY}`], ["chat/completions", `Bearer ${KEY}`]]);
  expect(asked.map((q) => q.body).join()).not.toContain(KEY);
  expect(asked[2]!.body).not.toContain('"tools"');

  // Kept: found in the list after New, gone on with, and deleted.
  await button(main, "new").click();
  await expect(reader(main)).toContainText("This is a conversation and nothing more");
  await button(main, "talks").click();
  const talks = titled(page, "document", /^Conversations - Angus$/);
  await reader(talks).locator("a", { hasText: "What is a Samoyed?" }).click();
  await expect(reader(main)).toContainText("A Samoyed is a dog.");

  // The key: in no file or process a program can read, nor in what the browser keeps as it can be read by the page.
  const kept = await page.evaluate(async (key) => {
    const found: string[] = Object.entries(localStorage).filter(([, v]) => v.includes(key)).map(([k]) => k);
    const names: string[] = [];
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((r, f) => { const o = indexedDB.open(name!); o.onsuccess = () => r(o.result); o.onerror = () => f(o.error as Error); });
      names.push(name!);
      for (const s of db.objectStoreNames) {
        const all = await new Promise<unknown[]>((r) => { const o = db.transaction(s).objectStore(s).getAll(); o.onsuccess = () => r(o.result as unknown[]); });
        const look = (v: unknown): boolean => typeof v === "string" ? v.includes(key)
          : v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? new TextDecoder("latin1").decode(v).includes(key)
          : !!v && typeof v === "object" && Object.values(v).some(look);
        if (all.some(look)) found.push(`${name}/${s}`);
      }
      db.close();
    }
    return { found, model: names.includes("ossys-model") };
  }, KEY);
  expect(kept).toEqual({ found: [], model: true });
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  const term = page.locator('.window[data-kind="terminal"]').last();
  await expect(term).toBeVisible({ timeout: 30_000 });
  await term.click();
  await page.keyboard.type("grep -rlF sk-stand'-'in-0123 /home /tmp /var/log /proc/[0-9]*/{cmdline,environ,status} 2>/dev/null; stat -c '%a %n' ~/.local/share/angus; echo looked=$?\n", { delay: 5 });
  await expect.poll(() => term.innerText(), { timeout: 60_000 }).toMatch(/700 \/home\/\.local\/share\/angus\s+looked=0/);
  expect(await term.innerText()).not.toMatch(/^\/(home|tmp|var|proc)\S*$/m);

  await page.locator('#iconbar .icon[data-icon-name="Angus"]').click();
  await button(main, "talks").click();
  await reader(talks).locator("a", { hasText: "Delete all" }).click();
  await page.locator(".window button", { hasText: /^Delete all$/ }).click();
  await expect(reader(talks)).toContainText("No conversations are kept.");

  // Log out forgets the key. (The development server has no gate: the test answers the form's POST itself, as net.spec.ts does.)
  await page.route("**/logout", (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Signed out</title>" }));
  await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
  await page.locator('.menu .entry[data-text="Log out"]').click();
  await page.locator('.window[data-kind="box"]', { hasText: "Are you sure you want to log out?" }).locator("button", { hasText: "Log out" }).click();
  await page.waitForURL(/\/logout$/, { timeout: 30_000 });
  expect(await page.evaluate(async () => (await indexedDB.databases()).some((d) => d.name === "ossys-model"))).toBe(false);
});
