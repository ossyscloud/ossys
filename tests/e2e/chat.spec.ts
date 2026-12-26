import { expect, test, type Locator, type Page } from "@playwright/test";
import { FakeMattermost } from "../../packages/personalities/test/fake-mattermost.ts";

// !Chat (packages/apps/Internet/!Chat) against a stand-in Mattermost of our own (packages/personalities/test/
// fake-mattermost.ts, HTTP and a WebSocket on loopback), whose administrator has allowed the dev page's address: so
// the browser carries it all, with the page's Origin, as it would for a real server so set. Signed in by a personal
// access token through Chat's form, a channel is opened and read, a post sent from its field, and posts written by
// someone else arrive by the WebSocket, a hostile one shown as text with its links numbers into Chat's own table.
// Nothing goes to a real Mattermost.

test.use({ actionTimeout: 20_000 });

const TOKEN = "anntokenanntokenanntoken01";
const viewer = (page: Page, path: string) => page.locator(`.window[data-kind="icons"][data-help="${path}"]`);
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name.replace(/[.!]/g, "\\$&")}$`) }) });
const titled = (page: Page, kind: string, title: RegExp) => page.locator(`.window[data-kind="${kind}"]`).filter({ has: page.locator(".title", { hasText: title }) });
const reader = (win: Locator) => win.frameLocator("iframe.reader");
const button = (win: Locator, name: string) => win.locator(`.toolbar button[data-name="${name}"]`);

test("Chat signs in by token, reads a channel, posts to it, and shows posts arriving by the WebSocket", async ({ page }) => {
  test.setTimeout(240_000);
  const fake = new FakeMattermost({ allowCorsFrom: "http://localhost:5173", corsExposedHeaders: "Token" });
  await fake.start();
  try {
    const ann = fake.addUser("ann", "ann-pass", { token: TOKEN });
    const bob = fake.addUser("bob");
    const team = fake.addTeam("staff", "Staff");
    const town = fake.addChannel(team.id, "town-square", "Town Square");
    fake.post(bob.id, town.id, "Welcome to **Town Square**");

    await page.goto("/");
    await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
    await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
    await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
    await item(viewer(page, "/apps"), "Internet").dblclick();
    await item(viewer(page, "/apps/Internet"), "!Chat").dblclick();
    const main = titled(page, "document", /^Chat$/);
    await expect(reader(main).locator("body")).toContainText("Chat talks to a Mattermost server", { timeout: 60_000 });

    // The sign-in form: the server, a personal access token (a field that shows nothing of it).
    await button(main, "signin").click();
    const form = titled(page, "form", /^Sign in - Chat$/);
    await form.locator('input[data-name="server"]').fill(fake.url);
    await expect(form.locator('input[data-name="token"]')).toHaveAttribute("type", "password");
    await form.locator('input[data-name="token"]').fill(TOKEN);
    await form.locator('button[data-name="go"]').click();
    await expect(form).toHaveCount(0, { timeout: 60_000 });
    await expect(reader(main).locator("h3")).toHaveText("Staff", { timeout: 30_000 });
    await expect(main.locator(":scope > .status")).toContainText("Signed in as ann on 127.0.0.1. Connected to 127.0.0.1 by the browser.");
    // Unread, with its count, and among the channels.
    await expect(reader(main).locator("body")).toContainText("Town Square (1)");

    await reader(main).locator("a", { hasText: "Town Square" }).first().click();
    const channel = titled(page, "document", /^Town Square - Chat$/);
    await expect(reader(channel).locator("strong")).toHaveText("Town Square", { timeout: 30_000 });
    await expect(reader(channel).locator("body")).toContainText("bob");
    // Opened, it is read: the server is told, and the count goes.
    await expect.poll(() => fake.members.get(town.id)!.get(ann.id)!.msg_count).toBe(1);

    // A post from the field along the top, sent with Return.
    await channel.locator('.toolbar input[data-name="message"]').fill("Hello from OSSys");
    await channel.locator('.toolbar input[data-name="message"]').press("Enter");
    await expect.poll(() => [...fake.posts.values()].filter((p) => p.user_id === ann.id).map((p) => p.message)).toEqual(["Hello from OSSys"]);
    await expect(reader(channel).locator("body")).toContainText("Hello from OSSys", { timeout: 30_000 });

    // Posts from someone else arrive by the WebSocket, which the browser opened with the page's Origin.
    await expect.poll(() => fake.sockets, { timeout: 30_000 }).toBe(1);
    expect(fake.origins).toEqual(["http://localhost:5173"]);
    fake.post(bob.id, town.id, "Live from Bob, @ann");
    await expect(reader(channel).locator("body")).toContainText("Live from Bob, @ann", { timeout: 30_000 });
    await expect(reader(channel).locator("mark")).toHaveText("@ann");
    fake.post(bob.id, town.id, '<img src=x onerror="parent.CANARY=1"> [click](javascript:parent.CANARY=2) [site](https://example.org/)');
    await expect(reader(channel).locator("body")).toContainText('<img src=x onerror="parent.CANARY=1">', { timeout: 30_000 });
    // Every link is a number into Chat's own table; nothing ran.
    const links = await reader(channel).locator("a").evaluateAll((all) => all.map((a) => a.getAttribute("data-href") ?? ""));
    expect(links.length).toBeGreaterThan(2);
    for (const l of links) expect(l).toMatch(/^\/chatapp\/\d+$/);
    await expect(reader(channel).locator("img")).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { CANARY?: number }).CANARY)).toBeUndefined();
  } finally {
    await fake.close();
  }
});
