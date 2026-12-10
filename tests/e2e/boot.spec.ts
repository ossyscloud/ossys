import { expect, test } from "@playwright/test";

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
