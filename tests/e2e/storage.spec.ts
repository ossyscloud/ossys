import { devices, expect, test, type Page } from "@playwright/test";
import { FakeDropbox } from "../../packages/modules/test/fake-dropbox.ts";
import { FakeGDrive, FakeOneDrive } from "../../packages/modules/test/fake-clouds.ts";
import { FakeS3 } from "../../packages/modules/test/fake-s3.ts";
import { item, toFront, viewer } from "../../packages/test-kit/src/e2e.ts";
import { pickFrom, typeCommand } from "./shell";

// The user's storage from Configure's Storage section, on the dev server, with no gate: Dropbox
// (a stand-in served here), a host folder, further folders, and a new browser told where its home is kept.

// (The S3 bucket's test, and the one of settings shared by two browsers, run in Firefox too.)
test.beforeEach(({ browserName }, info) => test.skip(browserName !== "chromium" && !/^(An S3-compatible bucket|Two browsers)/.test(info.title), "a host folder is Chromium's (showDirectoryPicker); the stand-ins are tried in one browser"));

/** The desktop, a Terminal, and Configure's Storage section (where /home is kept), on the dev server. */
async function storageDesk(page: Page) {
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 30_000 });
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  const term = page.locator('.window[data-kind="terminal"]').last();
  const text = term.locator(".window-text");
  await expect(text).toHaveText(/\$ $/, { timeout: 30_000 });
  const sh = async (line: string) => { await toFront(term); return typeCommand(page, text, line, 30_000); };
  const pane = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "Storage configuration" }) });
  const open = async () => {
    await sh("/apps/!Configure/!Run Storage >/dev/null 2>&1 &");
    await expect(pane).toBeVisible({ timeout: 60_000 });
  };
  return { sh, pane, open };
}

// The help pages (/apps/Docs): Help in the Home part opens the page of the kind chosen in Browse (Memory only, as
// nothing else is chosen), its links work, and Configure's pane stays open; the Add a folder part's opens the overview,
// and the S3-compatible bucket window's its own page, the window staying open.
test("Configure's Help opens its page in Browse, whose links work, and the pane stays open", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("http://localhost:5173/");
  const { pane, open } = await storageDesk(page);
  await open();
  const browse = page.locator('.window[data-kind="document"]');
  const titled = (title: string) => browse.filter({ has: page.locator(".title", { hasText: `${title} — Browse` }) });
  // (Browse's windows are closed after each, so that the pane is not under them.)
  const closeBrowse = async () => { while (await browse.count()) await browse.first().locator(".titlebar .close").click(); };
  await pane.locator('button[data-name="help"]').click();
  await expect(titled("Memory only")).toHaveCount(1, { timeout: 60_000 });
  await browse.frameLocator("iframe.reader").locator("a", { hasText: "All help pages" }).click();
  await expect(titled("OSSys help pages")).toHaveCount(1, { timeout: 30_000 });
  await expect(pane).toBeVisible();
  await closeBrowse();
  await pane.locator('button[data-name="folders-help"]').click();
  await expect(titled("Storage: your home folder and other folders")).toHaveCount(1, { timeout: 30_000 });
  await expect(pane).toBeVisible();
  await closeBrowse();
  // The S3-compatible bucket window's Help: S3.html, the window left open.
  await pickFrom(pane.locator('select[data-name="provider"]'), "S3-compatible bucket");
  await pane.locator('button[data-name="connect"]').click();
  const bucket = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "S3-compatible bucket" }) });
  await bucket.locator('button[data-name="help"]').click({ timeout: 20_000 });
  await expect(titled("An S3-compatible bucket")).toHaveCount(1, { timeout: 30_000 });
  await expect(bucket).toBeVisible();
});

// The user's storage, against a stand-in for Dropbox served here, on the dev server (where a test may
// name Dropbox's stand-in): connected from Configure's Storage section (Dropbox's page opens in a window and sends it
// back to /oauth/callback.html), /home is the app folder; a file written there is in Dropbox, and after a reload the
// browser connects again by itself and the file is there.
test("Dropbox connected from Configure's Storage section is /home, and is there again after a reload", async ({ page }) => {
  test.setTimeout(150_000);
  const dropbox = new FakeDropbox();
  const server = await dropbox.listen();
  try {
    const at = dropbox.url;
    await page.addInitScript((at) => localStorage.setItem("ossys-storage-dev", JSON.stringify({ appKey: "test-key", authorize: `${at}/oauth2/authorize`, api: at, content: at })), at);
    await page.goto("http://localhost:5173/");
    let { sh, pane, open } = await storageDesk(page);
    await open();
    // (Dropbox is offered once CloudFS, loaded after the first screen, has said what may be.)
    await expect(pane.locator('select[data-name="provider"] option', { hasText: "Dropbox" })).toHaveCount(1, { timeout: 30_000 });
    await expect(pane).toContainText("Now: in memory");
    await pickFrom(pane.locator('select[data-name="provider"]'), "Dropbox");
    await expect(pane.locator('button[data-name="connect"]')).toBeEnabled();
    const popup = page.waitForEvent("popup");
    await pane.locator('button[data-name="connect"]').click();
    await popup;
    await expect(pane).toContainText(/Now: Dropbox.*connected/, { timeout: 30_000 });
    await sh("echo kept in dropbox > /home/note.txt");
    await expect.poll(() => dropbox.text("/note.txt"), { timeout: 20_000 }).toBe("kept in dropbox\n");
    // (A program other than Configure may not disconnect it, nor connect another: before, any could.)
    expect(await sh(`python -c 'import ossys; c = ossys.lookup("ossys:fs/cloud@0.4"); print(c.disconnect(), c.connect("gdrive", True), c.connect_folders("gdrive"))'`)).toBe("False False False\n");
    await expect(pane).toContainText(/Now: Dropbox.*connected/);
    // Its space is Dropbox's own figures (users/get_space_usage: the stand-in's 2 GiB), in df and in the Filer's Free space.
    expect(await sh("df -k --output=size /home | tail -1")).toMatch(/^ *2097152\n$/);
    await page.locator('#iconbar .icon[data-icon-name="Files"]').click({ button: "right" });
    await page.locator('.menu .entry[data-text="Free..."]').click();
    const free = page.locator('.window[data-kind="table"]').filter({ has: page.locator(".title", { hasText: /^Free space$/ }) });
    await expect(free.locator(".window-text")).toHaveText(/Home \(Dropbox\)\nFree {2}2048\.0M\nUsed {2}\d+K\nSize {2}2048\.0M\n/, { timeout: 20_000 });
    await free.locator(".close").click();
    // A large file copied within /home is copied by Dropbox itself, nothing sent from here: by cp, and by the Filer
    // (pasted beside it).
    await sh("head -c 2000000 /dev/urandom > /home/big");
    await expect.poll(() => dropbox.files.get("/big")?.data.length ?? 0, { timeout: 20_000 }).toBe(2_000_000);
    dropbox.calls.length = 0;
    expect(await sh("cp /home/big /home/big2 && cmp /home/big /home/big2 && echo same")).toBe("same\n");
    await page.locator('#iconbar .icon[data-icon-name="Files"]').click();
    const home = viewer(page, "/home");
    await item(home, "big").click();
    await page.keyboard.press("Control+c");
    await page.keyboard.press("Control+v");
    await expect(home.locator(".window-text")).toContainText("big (copy)", { timeout: 20_000 });
    await home.locator(".close").click();
    await expect.poll(() => dropbox.files.get("/big (copy)")?.data.length ?? 0, { timeout: 20_000 }).toBe(2_000_000);
    expect(dropbox.text("/big2") === dropbox.text("/big")).toBe(true);
    expect(dropbox.calls.filter((c) => /copy|upload|download/.test(c))).toEqual(["files/copy_v2", "files/copy_v2"]);
    // (The Choices went up too, made from this browser's: the Filer writes them in /home/!Boot.)
    await expect.poll(() => dropbox.text("/!Boot/Choices/Desktop.json") ?? null, { timeout: 20_000 }).toMatch(/^\{/);
    await expect.poll(() => dropbox.text("/!Boot/!Boot") ?? "", { timeout: 20_000 }).toContain('export CHOICES="$APP/Choices"');
    await page.reload();
    ({ sh, pane, open } = await storageDesk(page));
    await open();
    await expect(pane).toContainText(/Now: Dropbox.*connected/, { timeout: 30_000 });
    expect(await sh("cat /home/note.txt")).toBe("kept in dropbox\n");
  } finally {
    server.close();
  }
});

// Google Drive and OneDrive, as Dropbox above, against stand-ins served here: connected from Configure's Storage section
// (the provider's page in a window, back to /oauth/callback.html), /home is its folder (made at the first use); a file
// written there is there, the space is the provider's quota, and after a reload the browser connects again by itself.
for (const [provider, name, fake, settings] of [
  ["gdrive", "Google Drive", () => new FakeGDrive(), (at: string) => ({ clientId: "test-client", authorize: `${at}/auth`, api: at, token: `${at}/token` })],
  ["onedrive", "OneDrive", () => new FakeOneDrive(), (at: string) => ({ clientId: "test-client", authorize: `${at}/{tenant}/oauth2/v2.0/authorize`, api: `${at}/v1.0`, token: `${at}/{tenant}/oauth2/v2.0/token` })],
] as const) {
  test(`${name} connected from Configure's Storage section is /home, and is there again after a reload`, async ({ page }) => {
    test.setTimeout(150_000);
    const cloud = fake();
    const server = await cloud.listen();
    try {
      const at = cloud.url;
      await page.addInitScript(([p, s]) => localStorage.setItem("ossys-storage-dev", JSON.stringify({ [p]: s })), [provider, settings(at)] as const);
      await page.goto("http://localhost:5173/");
      let { sh, pane, open } = await storageDesk(page);
      await open();
      await expect(pane.locator('select[data-name="provider"] option', { hasText: name })).toHaveCount(1, { timeout: 30_000 });
      await pickFrom(pane.locator('select[data-name="provider"]'), name);
      const popup = page.waitForEvent("popup");
      await pane.locator('button[data-name="connect"]').click();
      await popup;
      await expect(pane).toContainText(new RegExp(`Now: ${name}.*connected`), { timeout: 30_000 });
      await sh(`echo kept in ${provider} > /home/note.txt`);
      await expect.poll(() => cloud.text("/note.txt"), { timeout: 20_000 }).toBe(`kept in ${provider}\n`);
      expect(await sh("df -k --output=size /home | tail -1")).toMatch(/^ *2097152\n$/);
      await page.reload();
      ({ sh, pane, open } = await storageDesk(page));
      await open();
      await expect(pane).toContainText(new RegExp(`Now: ${name}.*connected`), { timeout: 30_000 });
      expect(await sh("cat /home/note.txt")).toBe(`kept in ${provider}\n`);
    } finally {
      server.close();
    }
  });
}

// A folder in another provider than /home's: /home in Dropbox, and a Google Drive folder at /home/abc, each against a
// stand-in served here. The folder's provider, not yet connected in this browser, waits for its own Connect (Google's page
// in a window; /home stays as it is); then each file goes to its own provider, and after a reload both connect again by
// themselves.
test("a Google Drive folder at /home/abc while /home is in Dropbox: its own Connect, each file in its own provider, both again after a reload", async ({ page }) => {
  test.setTimeout(150_000);
  const dropbox = new FakeDropbox(), drive = new FakeGDrive();
  const servers = [await dropbox.listen(), await drive.listen()];
  try {
    const at = dropbox.url, gd = drive.url;
    await page.addInitScript(([at, gd]) => localStorage.setItem("ossys-storage-dev", JSON.stringify({
      appKey: "test-key", authorize: `${at}/oauth2/authorize`, api: at, content: at, gdrive: { clientId: "test-client", authorize: `${gd}/auth`, api: gd, token: `${gd}/token` },
    })), [at, gd] as const);
    await page.goto("http://localhost:5173/");
    let { sh, pane, open } = await storageDesk(page);
    await open();
    await expect(pane.locator('select[data-name="provider"] option', { hasText: "Dropbox" })).toHaveCount(1, { timeout: 30_000 });
    await pickFrom(pane.locator('select[data-name="provider"]'), "Dropbox");
    let popup = page.waitForEvent("popup");
    await pane.locator('button[data-name="connect"]').click();
    await popup;
    await expect(pane).toContainText(/Now: Dropbox.*connected/, { timeout: 30_000 });
    const adder = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "Add a folder" }) });
    await pane.locator('button[data-name="add"]').dispatchEvent("click");
    const before = (await adder.boundingBox())!;
    await pickFrom(adder.locator('select[data-name="kind"]'), "Google Drive folder");
    await expect(adder.locator('input[data-name="within"]')).toBeVisible();
    expect(await adder.boundingBox()).toMatchObject({ width: before.width, height: before.height });
    await adder.locator('input[data-name="within"]').fill("abc");
    await adder.locator('input[data-name="path"]').fill("/home/abc");
    await adder.locator('button[data-name="add"]').click();
    await expect(adder).toHaveCount(0);
    await expect(pane).toContainText(/\/home\/abc: the Google Drive folder \/abc \(.*\)\./, { timeout: 30_000 });
    expect(drive.calls).toEqual([]);
    popup = page.waitForEvent("popup");
    await pane.locator('button[data-name="folder-connect"]').dispatchEvent("click");
    await popup;
    await expect(pane).toContainText("/home/abc: the Google Drive folder /abc (connected).", { timeout: 30_000 });
    await expect(pane).toContainText(/Now: Dropbox.*connected/);
    await sh("echo in drive > /home/abc/x.txt && echo in dropbox > /home/y.txt");
    await expect.poll(() => drive.text("/abc/x.txt"), { timeout: 20_000 }).toBe("in drive\n");
    await expect.poll(() => dropbox.text("/y.txt"), { timeout: 20_000 }).toBe("in dropbox\n");
    expect(dropbox.text("/abc/x.txt")).toBeUndefined();
    // A program of over a mebibyte, more than one answer of a filing system in a worker holds, runs from there.
    expect(await sh("cp /bin/bash /home/abc/big && test $(stat -c %s /home/abc/big) -gt 1048576 && /home/abc/big -c 'echo ran'; rm /home/abc/big")).toBe("ran\n");
    await page.reload();
    ({ sh, pane, open } = await storageDesk(page));
    await open();
    await expect(pane).toContainText(/Now: Dropbox.*connected/, { timeout: 30_000 });
    await expect(pane).toContainText("/home/abc: the Google Drive folder /abc (connected).", { timeout: 30_000 });
    expect(await sh("cat /home/abc/x.txt /home/y.txt")).toBe("in drive\nin dropbox\n");
  } finally {
    for (const s of servers) s.close();
  }
});

// A host folder as /home (Chromium's showDirectoryPicker, read and write). Playwright cannot answer the
// browser's folder chooser, so a development build is told to give a folder of the page's own private storage (OPFS)
// in its place (`folder` in localStorage["ossys-storage-dev"]): a handle of the same kind, kept in IndexedDB the same
// way. What is written in /home is in that folder; after a reload /home is that folder again by itself, the Choices
// kept in it; Disconnect gives /home back to the memory volume.
test("a host folder chosen in Configure's Storage section is /home, again after a reload", async ({ page }) => {
  test.setTimeout(150_000);
  await page.addInitScript(() => localStorage.setItem("ossys-storage-dev", JSON.stringify({ folder: "home-folder" })));
  const inFolder = (path: string) => page.evaluate(async (path) => {
    try {
      let at = await (await navigator.storage.getDirectory()).getDirectoryHandle("home-folder");
      const parts = path.split("/");
      for (const p of parts.slice(0, -1)) at = await at.getDirectoryHandle(p);
      return await (await (await at.getFileHandle(parts.at(-1)!)).getFile()).text();
    } catch { return null; }
  }, path);
  await page.goto("http://localhost:5173/");
  let { sh, pane, open } = await storageDesk(page);
  await open();
  await expect(pane.locator('select[data-name="provider"] option', { hasText: "A host folder" })).toHaveCount(1, { timeout: 30_000 });
  await pickFrom(pane.locator('select[data-name="provider"]'), "A host folder");
  await pane.locator('button[data-name="connect"]').click();
  await expect(pane).toContainText("Now: the host folder 'home-folder': connected", { timeout: 30_000 });
  await sh("echo kept in the folder > /home/note.txt");
  expect(await inFolder("note.txt")).toBe("kept in the folder\n");
  await expect.poll(() => inFolder("!Boot/Choices/Desktop.json"), { timeout: 20_000 }).toMatch(/^\{/);
  // The user's own /home/!Boot, made on connecting: its !Boot sets $CHOICES; an export added there
  // reaches the programs started once it has run, and an option stored lands in $CHOICES/Desktop.json.
  expect(await inFolder("!Boot/!Boot")).toContain('export CHOICES="$APP/Choices"');
  expect(await inFolder("!Boot/!Run")).toMatch(/^#!\/bin\/sh\n(#.*\n)+$/);
  await sh(`echo 'export GREETING="hello from boot"' >> '/home/!Boot/!Boot'`);
  await sh("filer backdrop --none");
  await expect.poll(() => inFolder("!Boot/Choices/Desktop.json"), { timeout: 20_000 }).toContain('"pinboard.backdrop": "None"');
  // Configure's System section opens it.
  await sh("/apps/!Configure/!Run System >/dev/null 2>&1 &");
  const system = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "System configuration" }) });
  await expect(system).toContainText("Yours: /home/!Boot. Its !Boot runs when /home connects", { timeout: 60_000 });
  await expect(system.locator('[data-name="boot.run"]')).toHaveCount(0);
  await system.locator('button[data-name="open-boot"]').click();
  await expect(page.locator('.window[data-kind="icons"] .title', { hasText: "!Boot" }).first()).toBeVisible({ timeout: 20_000 });
  // A browser whose own copy of the options is not the user's (here: none at all): after the reload the Choices are
  // applied once /home has connected, and a Terminal opened then has what !Boot exported.
  await page.evaluate(() => localStorage.removeItem("ossys-options"));
  await page.reload();
  ({ sh, pane, open } = await storageDesk(page));
  await open();
  await expect(pane).toContainText("Now: the host folder 'home-folder': connected", { timeout: 30_000 });
  expect(await sh("cat /home/note.txt")).toBe("kept in the folder\n");
  await expect.poll(() => sh("filer backdrop"), { timeout: 20_000 }).toBe("none\n");
  expect(await page.evaluate(() => localStorage.getItem("ossys-options"))).toContain('"pinboard.backdrop","None"');
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  await expect(page.locator('.window[data-kind="terminal"]')).toHaveCount(2, { timeout: 20_000 });
  expect(await sh('echo "$GREETING|$CHOICES"')).toBe("hello from boot|/home/!Boot/Choices\n");
  // An option changed and the page reloaded at once, before the Filer's write 1.5 s later: the page kept its name as
  // unsaved, so at the next connection the Filer keeps the stored value, newer than Desktop.json's, and writes it there.
  await sh("filer backdrop --texture Slate");
  await page.reload();
  ({ sh, pane, open } = await storageDesk(page));
  await open();
  await expect(pane).toContainText("Now: the host folder 'home-folder': connected", { timeout: 30_000 });
  await expect.poll(() => inFolder("!Boot/Choices/Desktop.json"), { timeout: 20_000 }).toContain('"pinboard.backdrop": "Slate"');
  expect(await sh("filer backdrop")).toBe("texture Slate\n");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("ossys-choices-unsaved")), { timeout: 20_000 }).not.toContain("pinboard.backdrop");
  // Disconnect: /home is the memory volume again; the folder keeps its files. (A Terminal is over the pane now: its button is pressed where it is.)
  await pane.locator('button[data-name="disconnect"]').dispatchEvent("click");
  await expect(pane).toContainText("Now: in memory", { timeout: 30_000 });
  expect(await sh("test -e /home/note.txt && echo there || echo gone")).toBe("gone\n");
  expect(await inFolder("note.txt")).toBe("kept in the folder\n");
});

// One /home, two browsers: this one is new to it, and "the other" writes to the storage itself (a host folder's stand-in
// in Chromium, Dropbox's in Firefox). What the other keeps in $CHOICES/Desktop.json is shown once /home connects, joined
// with what was pinned here before; a change here leaves the other's in the file; a pin whose file cannot be found stays
// in the list, with /home disconnected too; and a file that cannot be read as settings is never written over.
test("Two browsers with one /home keep each other's settings, pins and icon bar; a damaged settings file is left alone", async ({ page, browserName }) => {
  test.setTimeout(200_000);
  const folder = browserName === "chromium", dropbox = new FakeDropbox(), server = await dropbox.listen(), at = dropbox.url;
  const DESKTOP = "!Boot/Choices/Desktop.json";
  const write = async (path: string, text: string) => {
    if (!folder) return dropbox.touch(`/${path}`, text);
    await page.evaluate(async ([path, text]) => {
      let dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("shared", { create: true });
      const parts = path!.split("/");
      for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
      const out = await (await dir.getFileHandle(parts.at(-1)!, { create: true })).createWritable();
      await out.write(text!);
      await out.close();
    }, [path, text]);
  };
  const read = async () => !folder ? dropbox.text(`/${DESKTOP}`) ?? "" : page.evaluate(async (path) => {
    let dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("shared");
    const parts = path.split("/");
    for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p);
    return (await (await dir.getFileHandle(parts.at(-1)!)).getFile()).text();
  }, DESKTOP);
  const kept = async () => JSON.parse(await read()) as Record<string, string>;
  const paths = async () => (JSON.parse((await kept())["pinboard.pins"]!) as { path: string }[]).map((p) => p.path).sort();
  const pin = (path: string, x: number, directory = false) => ({ path, directory, x, y: 300 });
  const pinned = page.locator("#pinboard .item");
  try {
    await page.addInitScript(([folder, at]) => localStorage.setItem("ossys-storage-dev", JSON.stringify(folder ? { folder: "shared" } : { appKey: "test-key", authorize: `${at}/oauth2/authorize`, api: at, content: at })), [folder, at] as const);
    await page.goto("http://localhost:5173/");
    await write("a.txt", "a");
    await write("look/theme.json", '{"name": "Mine", "backdrop": "Slate"}');
    await write("look/theme.css", "#desktop { --bar-bg: #123456; }");
    const bar = "/apps/!Filer:Files\n/apps/!Terminal\n/apps/!Edit";
    await write(DESKTOP, JSON.stringify({ "a.number": 5, "desktop.theme": "/home/look", "iconbar.layout": bar, "pinboard.pins": JSON.stringify([pin("/home/a.txt", 300), pin("/home/away.txt", 400), pin("/apps", 500, true)]), "sound.volume": "37" }));
    await write("!Boot/Choices/Boot.json", JSON.stringify({ "personalities.confined": "node,linux", "personalities.off": "riscos" }));
    let { sh, pane, open } = await storageDesk(page);
    const connect = async () => {
      await open();
      await expect(pane.locator('select[data-name="provider"] option', { hasText: folder ? "A host folder" : "Dropbox" })).toHaveCount(1, { timeout: 30_000 });
      await pickFrom(pane.locator('select[data-name="provider"]'), folder ? "A host folder" : "Dropbox");
      const popup = folder ? null : page.waitForEvent("popup");
      await pane.locator('button[data-name="connect"]').click();
      await popup;
      await expect(pane).toContainText(/Now: (the host folder|Dropbox).*connected/, { timeout: 30_000 });
    };
    // Before /home is connected: a pin, and an icon put on the bar.
    await sh("filer pin /tmp 600 300");
    await sh(`python3 -c "from ossys import wimp; wimp.set_option('iconbar.layout', '/apps/!Filer:Files\\n/apps/!Terminal\\n/apps/!Clock')"`);
    // (And a personality confined.)
    await sh(`python3 -c "from ossys import wimp; wimp.set_option('personalities.confined', 'bbc,node')"`);
    await connect();
    await expect(pinned).toHaveText(["a.txt", "apps", "tmp"], { timeout: 30_000 });
    await expect.poll(paths, { timeout: 20_000 }).toEqual(["/apps", "/home/a.txt", "/home/away.txt", "/tmp"]);
    expect(await sh("filer pins | grep away | tr '\\t' ,")).toBe("400,300,/home/away.txt,(not found now)\n");
    expect(await kept()).toMatchObject({ "a.number": 5, "iconbar.layout": bar, "sound.volume": "37" });
    // (What was confined or turned off stays so, here and in the file.)
    await expect.poll(() => sh("cat /home/!Boot/Choices/Boot.json"), { timeout: 20_000 }).toMatch(/"personalities.confined": ?"node,linux,bbc"/);
    expect(await sh(`python3 -c "from ossys import wimp; print(wimp.get_option('personalities.confined'), wimp.get_option('personalities.off'))"`)).toBe("node,linux,bbc riscos\n");
    // (The user's own theme, which only a program can hand to the page.)
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.querySelector("#iconbar")!).getPropertyValue("--bar-bg").trim()), { timeout: 20_000 }).toBe("#123456");
    // The other browser changes a setting and pins something; this one another setting, then a pin, and takes one off.
    const now = await kept();
    await write(DESKTOP, JSON.stringify({ ...now, "sound.volume": "12", "pinboard.pins": JSON.stringify([...JSON.parse(now["pinboard.pins"]!) as object[], pin("/usr", 700, true)]) }));
    await expect.poll(() => sh(`grep -c '"12"' '/home/${DESKTOP}'`), { timeout: 30_000 }).toBe("1\n");
    await sh("filer backdrop --none");
    await expect.poll(kept, { timeout: 20_000 }).toMatchObject({ "a.number": 5, "pinboard.backdrop": "None", "sound.volume": "12" });
    await sh("filer pin /bin 800 300; filer unpin /tmp");
    await expect.poll(paths, { timeout: 20_000 }).toEqual(["/apps", "/bin", "/home/a.txt", "/home/away.txt", "/usr"]);
    // A file cut short is left as it is, and the user told; once it is gone, all is written again.
    await write(DESKTOP, '{"sound.volume": "12"');
    await expect.poll(() => sh(`grep -c backdrop '/home/${DESKTOP}'`), { timeout: 30_000 }).toBe("0\n");
    await sh("filer backdrop --texture Slate");
    const told = page.locator(".window", { hasText: "cannot be read as settings" });
    await expect(told).toBeVisible({ timeout: 20_000 });
    expect(await read()).toBe('{"sound.volume": "12"');
    await told.locator("button", { hasText: "OK" }).click();
    await sh(`rm '/home/${DESKTOP}'; filer backdrop --texture Moss`);
    await expect.poll(async () => { try { return (await kept())["pinboard.backdrop"]; } catch { return ""; } }, { timeout: 20_000 }).toBe("Moss");
    expect(await paths()).toEqual(["/apps", "/bin", "/home/a.txt", "/home/away.txt", "/usr"]);
    // /home connected late: its pins are not shown until then, and are not forgotten.
    await pane.locator('button[data-name="disconnect"]').dispatchEvent("click");
    await expect(pinned).toHaveText(["apps", "usr", "bin"], { timeout: 30_000 });
    await page.reload();
    ({ sh, pane, open } = await storageDesk(page));
    await sh("filer pin /etc 100 400");
    await expect(pinned).toHaveText(["apps", "usr", "bin", "etc"]);
    await connect();
    await expect(pinned).toHaveText(["a.txt", "apps", "usr", "bin", "etc"], { timeout: 30_000 });
    await expect.poll(paths, { timeout: 20_000 }).toEqual(["/apps", "/bin", "/etc", "/home/a.txt", "/home/away.txt", "/usr"]);
  } finally {
    server.close();
  }
});

/** The desktop in this page with the stand-in for Dropbox connected as /home, by Configure. */
async function dropboxDesk(page: Page, dropbox: FakeDropbox) {
  await page.addInitScript((url) => localStorage.setItem("ossys-storage-dev", JSON.stringify({ appKey: "test-key", authorize: `${url}/oauth2/authorize`, api: url, content: url })), dropbox.url);
  await page.goto("http://localhost:5173/");
  const { sh, pane, open } = await storageDesk(page);
  await open();
  await expect(pane.locator('select[data-name="provider"] option', { hasText: "Dropbox" })).toHaveCount(1, { timeout: 30_000 });
  await pickFrom(pane.locator('select[data-name="provider"]'), "Dropbox");
  const popup = page.waitForEvent("popup");
  await pane.locator('button[data-name="connect"]').click();
  await popup;
  await expect(pane).toContainText(/Now: Dropbox.*connected/, { timeout: 30_000 });
  await pane.locator(".close").click();
  const set = (name: string, value: string) => sh(`python3 -c "from ossys import wimp; wimp.set_option('${name}', '${value}')"`);
  const get = async (name: string) => (await sh(`python3 -c "from ossys import wimp; print(wimp.get_option('stored.${name}'))"`)).trim();
  const colour = () => page.evaluate(() => (document.querySelector("#desktop") as HTMLElement).style.getPropertyValue("--backdrop"));
  return { sh, set, get, colour };
}

// Profiles (ADR 0182), against the stand-in for Dropbox: made and chosen in Configure; two browsers on one /home in different
// ones, then in the same one; a change of profile is live and clears what the other had; one deleted on another device.
test("Two browsers on one /home use a profile each, or the same one, and a change of profile is live", async ({ page, browser, baseURL }, info) => {
  test.setTimeout(240_000);
  const dropbox = new FakeDropbox(), server = await dropbox.listen(), PHONE = "/!Boot/Profiles/phone/Profile.json";
  const main = () => JSON.parse(dropbox.text("/!Boot/Choices/Desktop.json") ?? "{}") as Record<string, string>;
  const phone = () => (JSON.parse(dropbox.text(PHONE) ?? '{"options": {}}') as { options: Record<string, string> }).options;
  const at = (page: Page) => dropboxDesk(page, dropbox);
  try {
    const a = await at(page);
    await a.set("pinboard.colour", "#203060");
    await expect.poll(main, { timeout: 30_000 }).toMatchObject({ "pinboard.colour": "#203060" });
    // With none made, there is nothing of them on the disc.
    expect([...dropbox.folders.keys()].filter((f) => /profiles/i.test(f))).toEqual([]);
    await a.sh("/apps/!Configure/!Run Profiles >/dev/null 2>&1 &");
    const pane = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "Profiles configuration" }) });
    await expect(pane).toContainText("Main (in use here)", { timeout: 60_000 });
    await pane.locator('button[data-name="new"]').click();
    const box = page.locator('.window[data-kind="box"]');
    await box.locator("input").fill("Phone");
    await box.locator("button", { hasText: "Make" }).click();
    await expect(pane).toContainText("Phone, made on a computer (in use here)", { timeout: 30_000 });
    expect(await a.colour()).toBe("#203060");
    await a.set("pinboard.colour", "#2f7f7f");
    await a.set("edit.syntax", "off");
    await expect.poll(phone, { timeout: 30_000 }).toMatchObject({ "pinboard.colour": "#2f7f7f", "filer.sort": "" });
    await expect.poll(main, { timeout: 30_000 }).toMatchObject({ "pinboard.colour": "#203060", "edit.syntax": "off" });
    expect(phone()["edit.syntax"]).toBeUndefined();

    // The other browser is in Main: what it changes there does not reach the first, nor its file.
    const other = await (await browser.newContext({ baseURL: baseURL!, storageState: info.project.use.storageState! })).newPage();
    const b = await at(other);
    await expect.poll(b.colour, { timeout: 30_000 }).toBe("#203060");
    await b.set("pinboard.colour", "#000000");
    await b.set("windows.iconise", "off");
    await expect.poll(main, { timeout: 30_000 }).toMatchObject({ "pinboard.colour": "#000000", "windows.iconise": "off", "edit.syntax": "off" });
    expect(phone()).toMatchObject({ "pinboard.colour": "#2f7f7f", "windows.iconise": "" });
    // It goes to Phone: at once, what Main had and Phone has not cleared. Each keeps the other's changes there.
    expect(await b.sh("filer profile use Phone; filer profile list | tr '\\t' ,")).toBe("main,Main,,,\nphone,Phone,computer,used,\n");
    await expect.poll(b.colour).toBe("#2f7f7f");
    expect([await b.get("windows.iconise"), await b.get("edit.syntax")]).toEqual(["", "off"]);
    await b.set("filer.sort", "Date");
    await expect.poll(phone, { timeout: 30_000 }).toMatchObject({ "filer.sort": "Date" });
    await expect.poll(() => a.sh(`grep -c Date '/home${PHONE}'`), { timeout: 30_000 }).toBe("1\n");
    await a.set("filer.reverse", "on");
    await expect.poll(phone, { timeout: 30_000 }).toMatchObject({ "filer.sort": "Date", "filer.reverse": "on", "pinboard.colour": "#2f7f7f" });
    // It is remembered, and there from the first screen.
    await other.reload();
    await expect(other.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 30_000 });
    expect(await b.colour()).toBe("#2f7f7f");
    const { sh } = await storageDesk(other);
    await expect.poll(() => sh("filer profile use Main && echo went"), { timeout: 30_000 }).toBe("went\n");
    await expect.poll(b.colour).toBe("#000000");
    expect(main()["filer.sort"] ?? "").toBe("");

    // Deleted there while the first uses it: it is not made again, and the first goes to Main.
    await sh("filer profile rename phone 'My phone'");
    expect(await sh("filer profile delete 'my phone'; filer profile delete Main 2>&1")).toContain("Main cannot be deleted");
    await expect.poll(() => a.sh(`ls '/home${PHONE}' 2>&1 | grep -c 'No such'`), { timeout: 30_000 }).toBe("1\n");
    await a.set("pinboard.colour", "#6f7f8f");
    await expect(page.locator(".window", { hasText: "This browser uses Main now" })).toBeVisible({ timeout: 30_000 });
    await expect.poll(a.colour).toBe("#000000");
    await expect(pane).toContainText("Main (in use here)");
    await page.waitForTimeout(2000);
    expect([dropbox.text(PHONE), main()["pinboard.colour"]]).toEqual([undefined, "#000000"]);
  } finally {
    server.close();
  }
});

// Which profile (ADR 0182, stage 3): a browser new to the /home is asked once and stays in Main unanswered; the OSSys icon's
// menu; a profile's own !Run, in place of the shared one, at a start and not at a change; a phone offered one of its own once.
test("Two browsers new to a /home: with profiles, one is asked which, once; a profile's own !Run; a phone is offered one of its own", async ({ page, browser, browserName }, info) => {
  test.setTimeout(240_000);
  const dropbox = new FakeDropbox(), server = await dropbox.listen(), DIR = "/!Boot/Profiles";
  const profile = (name: string, device: string, colour: string) => JSON.stringify({ name, device, options: { "pinboard.colour": colour } });
  const asked = (page: Page) => page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: /^Profile$/ }) });
  dropbox.touch("/!Boot/Choices/Desktop.json", JSON.stringify({ "pinboard.colour": "#203060", "welcome.seen": "on" }));
  dropbox.touch("/!Boot/!Run", "echo shared >> /tmp/ran\n");
  dropbox.touch(`${DIR}/desk/Profile.json`, profile("Desk", "computer", "#6f7f8f"));
  dropbox.touch(`${DIR}/phone/Profile.json`, profile("Phone", "phone", "#2f7f7f"));
  dropbox.touch(`${DIR}/phone/!Run`, 'echo "phone $APP" >> /tmp/ran\n');
  try {
    const a = await dropboxDesk(page, dropbox);
    await expect(asked(page).locator("label")).toHaveText(["Main, the settings this home folder began with", "Desk, made on a computer", "Phone, made on a phone"], { timeout: 30_000 });
    await expect(asked(page).locator("input:checked")).toHaveCount(1);
    expect(await asked(page).locator("label", { has: page.locator("input:checked") }).textContent()).toContain("Desk");
    // The desktop goes on beneath it, in Main; closed, it stays Main, and is not asked again.
    expect(await a.sh("cat /tmp/ran; filer profile list | grep used | cut -f1")).toMatch(/^shared\n[^]*main\n$/);
    await asked(page).locator(".close").dispatchEvent("click");
    await expect(asked(page)).toHaveCount(0);
    expect(await a.colour()).toBe("#203060");
    await page.waitForTimeout(2500);
    await page.reload();
    let { sh } = await storageDesk(page);
    await expect.poll(() => sh("cat /tmp/ran"), { timeout: 30_000 }).toBe("shared\n");
    // (Refused until the settings are read, a moment after !Run.)
    await expect.poll(() => sh("filer profile copy phone Other 2>&1"), { timeout: 30_000 }).toContain("The !Run of 'Phone' was not copied");
    expect(await sh("ls /home/!Boot/Profiles/other; cat /tmp/ran")).toBe("Profile.json\nshared\n");
    await expect(asked(page)).toHaveCount(0);
    // The menu, the one in use ticked. A change runs no !Run.
    await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
    const entry = (name: string) => page.locator(`.menu .entry[data-text="${name}"]`);
    await entry("Profile").hover();
    await expect(entry("Main")).toHaveClass(/ticked/);
    await entry("Phone").click();
    await expect.poll(a.colour, { timeout: 20_000 }).toBe("#2f7f7f");
    expect(await sh("cat /tmp/ran; filer profile list | grep used | cut -f1,5 | tr '\\t' ,")).toBe("shared\nphone,run\n");
    await page.reload();
    ({ sh } = await storageDesk(page));
    await expect.poll(() => sh("cat /tmp/ran"), { timeout: 30_000 }).toBe(`phone /home${DIR}/phone\n`);
    await sh("filer profile use Main; filer profile delete phone; filer profile delete desk; filer profile delete other");
    await expect.poll(() => [...dropbox.files.keys()].filter((f) => f.includes("profiles")), { timeout: 30_000 }).toEqual([]);

    // A phone new to it, now that there are none: offered one; declined, never again, there or on another. (Chromium's emulation.)
    if (browserName !== "chromium") return;
    const { viewport, screen, userAgent, deviceScaleFactor, isMobile, hasTouch } = devices["Pixel 7"] as typeof devices[string] & { screen: { width: number; height: number } };
    const other = await (await browser.newContext({ viewport, screen, userAgent, deviceScaleFactor, isMobile, hasTouch, storageState: info.project.use.storageState! })).newPage();
    const b = await dropboxDesk(other, dropbox);
    await expect(asked(other)).toContainText("Keep this phone's look apart", { timeout: 30_000 });
    await asked(other).locator("button", { hasText: "Same everywhere" }).dispatchEvent("click");
    await expect(asked(other)).toHaveCount(0);
    expect(await b.sh("filer profile list | cut -f1")).toMatch(/^main\n(\[|$)/);
    await expect.poll(() => dropbox.text("/!Boot/Choices/Desktop.json"), { timeout: 30_000 }).toContain('"profiles.offered": "on"');
    await other.reload();
    const again = await storageDesk(other);
    await expect.poll(() => again.sh("filer profile new Mine; filer profile list | grep used | cut -f1,3 | tr '\\t' ,"), { timeout: 30_000 }).toContain("mine,phone");
    await expect(asked(other)).toHaveCount(0);
  } finally {
    server.close();
  }
});

// A session begun before /home is connected (a Terminal opened at once, Edit started from it) and suspended comes back
// exactly in another browser where a Terminal was opened as early: the two take no numbers of each other's. First, one of its
// pids held on purpose there: the box names what did not come back, and the session is kept, to be resumed whole in the third.
test("Two browsers whose Terminals were opened before /home was connected: a session of one resumes in the other, and is kept if a program cannot come back", async ({ page, browser }, info) => {
  test.setTimeout(240_000);
  const dropbox = new FakeDropbox(), server = await dropbox.listen(), KEPT = "/!Boot/snapshots/Across";
  const early = async (page: Page) => {
    await page.addInitScript((url) => localStorage.setItem("ossys-storage-dev", JSON.stringify({ appKey: "test-key", authorize: `${url}/oauth2/authorize`, api: url, content: url })), dropbox.url);
    await page.goto("http://localhost:5173/");
    return storageDesk(page);
  };
  const connect = async (page: Page, { pane, open }: Awaited<ReturnType<typeof storageDesk>>) => {
    await open();
    await expect(pane.locator('select[data-name="provider"] option', { hasText: "Dropbox" })).toHaveCount(1, { timeout: 30_000 });
    await pickFrom(pane.locator('select[data-name="provider"]'), "Dropbox");
    const popup = page.waitForEvent("popup");
    await pane.locator('button[data-name="connect"]').click();
    await popup;
  };
  // (Numbers given from `pid` on, by the Supervisor's command in the Terminal.)
  const pidsFrom = async (page: Page, pid: string) => {
    const text = page.locator('.window[data-kind="terminal"] .window-text').last();
    for (const [line, prompt] of [["supervisor", /\*$/], [`sessionpids ${pid}`, /\d\n\*$/], ["exit", /\$ $/]] as const) {
      await page.keyboard.type(`${line}\n`);
      await expect(text).toHaveText(prompt, { timeout: 20_000 });
    }
  };
  const resumeIn = async (hold = "") => {
    const context = await browser.newContext({ storageState: info.project.use.storageState! }), other = await context.newPage();
    const desk = await early(other);
    if (hold) { await pidsFrom(other, hold); await desk.sh("for i in 1 2 3 4 5 6 7 8 9; do sleep 1000 & done"); }
    await connect(other, desk);
    await other.locator("#sessions button", { hasText: "Resume" }).click({ timeout: 30_000 });
    return { context, text: other.locator('textarea[aria-label="/tmp/words.txt"]'), box: other.locator(".window", { hasText: "not all of it could be put back" }) };
  };
  try {
    const a = await early(page);
    // (Edit's pid put where the second browser can take it, above any a run begins at.)
    await a.sh("echo words > /tmp/words.txt");
    await pidsFrom(page, "100010");
    await a.sh("/apps/!Edit/!Run /tmp/words.txt >/dev/null 2>&1 &");
    const text = page.locator('textarea[aria-label="/tmp/words.txt"]');
    await expect(text).toHaveValue("words\n", { timeout: 30_000 });
    const pid = /\/(1000\d\d)\//.exec(await a.sh("grep -l '!Edit' /proc/1000*/cmdline"))![1]!;
    await connect(page, a);
    await expect(a.pane).toContainText(/Now: Dropbox.*connected/, { timeout: 30_000 });
    await a.pane.locator(".close").click();
    await text.fill("words not saved\n");
    await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
    await page.locator('.menu .entry[data-text="Suspend..."]').click();
    const form = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "Suspend session" }) });
    await form.locator("input").first().fill("Across");
    await form.locator("button", { hasText: "Suspend" }).click();
    await expect(page.locator("#status")).toHaveText("Session 'Across' suspended.", { timeout: 60_000 });

    const held = await resumeIn(`${Number(pid) - 5}`);
    await expect(held.box).toContainText(new RegExp(`bash, .*Edit \\(not carried on as it was: pid \\d+ is in use\\)\\. The suspended session is kept`), { timeout: 60_000 });
    await expect.poll(() => dropbox.text(`${KEPT}/taken`) ?? "", { timeout: 20_000 }).toBe("");
    await held.context.close();

    const whole = await resumeIn();
    await expect(whole.text).toHaveValue("words not saved\n", { timeout: 60_000 });
    await expect(whole.box).toHaveCount(0);
    // (Used up now, as nothing of it is lost.)
    await expect.poll(() => dropbox.text(`${KEPT}/session.json`) ?? "", { timeout: 40_000 }).toBe("");
    await whole.context.close();
  } finally {
    server.close();
  }
});

// Further folders, from the same section: a host folder (OPFS's stand-in, as
// above) mounted at a path of the user's, and a memory volume; a system path refused; both mounted again after a reload
// (the host folder's files still there); Remove unmounts, and the host folder keeps its files.
test("further folders added in Configure's Storage section are mounted where the user says, again after a reload; Remove unmounts", async ({ page }) => {
  test.setTimeout(150_000);
  await page.addInitScript(() => localStorage.setItem("ossys-storage-dev", JSON.stringify({ folder: "mapped" })));
  const inFolder = (name: string) => page.evaluate(async (name) => {
    try { return await (await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle("mapped")).getFileHandle(name)).getFile()).text(); } catch { return null; }
  }, name);
  await page.goto("http://localhost:5173/");
  let { sh, pane, open } = await storageDesk(page);
  await open();
  await expect(pane).toContainText("None yet.", { timeout: 30_000 });
  const adder = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "Add a folder" }) });
  // A host folder, read and write, at /data/work.
  await pane.locator('button[data-name="add"]').click();
  await expect(adder.locator('select[data-name="kind"] option', { hasText: "Host folder, read and write" })).toHaveCount(1, { timeout: 30_000 });
  await pickFrom(adder.locator('select[data-name="kind"]'), "Host folder, read and write");
  await adder.locator('button[data-name="choose"]').click();
  await expect(adder.locator('[data-name="chosen"]')).toHaveText("mapped", { timeout: 30_000 });
  await expect(adder.locator('input[data-name="path"]')).toHaveValue("/home/mapped");
  await adder.locator('input[data-name="path"]').fill("/data/work");
  await adder.locator('button[data-name="add"]').click();
  await expect(adder).toHaveCount(0);
  await expect(pane).toContainText("/data/work: the host folder 'mapped' (connected).", { timeout: 30_000 });
  await sh("echo in the host folder > /data/work/note.txt");
  expect(await inFolder("note.txt")).toBe("in the host folder\n");
  // A memory volume at /home/scratch; and a system path, refused in the window. (The Terminal is over the pane now: its
  // button is pressed where it is.)
  // (A viewer of /home that holds the directory already draws it as a mount once it is one, and says so in its help.)
  await sh("mkdir -p /home/scratch && filer open /home");
  const scratch = page.locator('.window[data-kind="icons"] .item').filter({ hasText: "scratch" });
  await expect(scratch).toHaveAttribute("data-sprite", "directory", { timeout: 30_000 });
  // (Not over a directory that is there: refused in the window, and mounted once the name is free.)
  await pane.locator('button[data-name="add"]').dispatchEvent("click");
  await adder.locator('input[data-name="path"]').fill("/usr/mine");
  await adder.locator('button[data-name="add"]').click();
  await expect(adder).toContainText("Not added: /usr is the system's.");
  await adder.locator('input[data-name="path"]').fill("/home/scratch");
  await adder.locator('button[data-name="add"]').click();
  await expect(adder).toContainText("Not added: /home/scratch is there already: a folder is mounted at a name not yet used.");
  await sh("rmdir /home/scratch");
  // (Gone from the viewer first: the folder mounted at the new name must then appear in it by itself.)
  await expect(scratch).toHaveCount(0, { timeout: 30_000 });
  await adder.locator('button[data-name="add"]').dispatchEvent("click");
  await expect(pane).toContainText("/home/scratch: a memory volume of 256m (connected).", { timeout: 30_000 });
  await expect(scratch).toHaveAttribute("data-sprite", "directory_mount", { timeout: 30_000 });
  await expect(scratch).toHaveAttribute("data-mount", "memory");
  expect(await sh("echo kept > /home/scratch/a && cat /home/scratch/a && stat -f -c %T /home/scratch")).toBe("kept\ntmpfs\n");
  // After a reload both are there again by themselves: the host folder with its file, the memory volume empty.
  await page.reload();
  ({ sh, pane, open } = await storageDesk(page));
  await open();
  await expect(pane).toContainText("/data/work: the host folder 'mapped' (connected).", { timeout: 30_000 });
  await expect(pane).toContainText("/home/scratch: a memory volume of 256m (connected).");
  expect(await sh("cat /data/work/note.txt; ls -A /home/scratch | wc -l")).toBe("in the host folder\n0\n");
  // Disconnect, from the Filer's menu: gone from the viewer, still in the list, also after a reload, until Connect in the
  // section. A memory volume has its files still (in the session).
  await sh("echo still > /home/scratch/b; filer open /home");
  await expect(scratch).toHaveAttribute("data-sprite", "directory_mount", { timeout: 30_000 });
  await scratch.dispatchEvent("contextmenu");
  await page.locator('.menu .entry[data-text^="Dir. "]').hover();
  await page.locator('.menu .entry[data-text="Info"]').hover();
  await expect(page.locator(".menu-panel, .menu").filter({ hasText: "About this object" }).last()).toContainText(/Mount type:?\s*In memory/);
  await page.locator('.menu .entry[data-text="Disconnect"]').click();
  // (Asked first: nothing is done until the box's own Disconnect.)
  const sure = page.locator('.window[data-kind="box"]').filter({ hasText: "Are you sure you want to disconnect '/home/scratch'?" });
  await expect(sure).toBeVisible({ timeout: 30_000 });
  await expect(scratch).toHaveCount(1);
  await sure.locator("button", { hasText: "Disconnect" }).click();
  await expect(scratch).toHaveCount(0, { timeout: 30_000 });
  await expect(pane).toContainText("/home/scratch: a memory volume of 256m (disconnected).");
  expect(await sh("test -e /home/scratch && echo there || echo gone")).toBe("gone\n");
  await pane.locator('input[data-name="folder"][value^="/home/scratch:"]').dispatchEvent("click");
  await expect(pane).toContainText("Chosen: /home/scratch.");
  await pane.locator('button[data-name="folder-connect"]').dispatchEvent("click");
  await expect(pane).toContainText("/home/scratch: a memory volume of 256m (connected).", { timeout: 30_000 });
  expect(await sh("cat /home/scratch/b")).toBe("still\n");
  await pane.locator('input[data-name="folder"][value^="/data/work:"]').dispatchEvent("click");
  await pane.locator('button[data-name="folder-disconnect"]').dispatchEvent("click");
  await expect(pane).toContainText("/data/work: the host folder 'mapped' (disconnected).", { timeout: 30_000 });
  await page.reload();
  ({ sh, pane, open } = await storageDesk(page));
  await open();
  await expect(pane).toContainText("/data/work: the host folder 'mapped' (disconnected).", { timeout: 30_000 });
  await pane.locator('input[data-name="folder"][value^="/data/work:"]').dispatchEvent("click");
  await pane.locator('button[data-name="folder-connect"]').dispatchEvent("click");
  await expect(pane).toContainText("/data/work: the host folder 'mapped' (connected).", { timeout: 30_000 });
  expect(await sh("cat /data/work/note.txt")).toBe("in the host folder\n");
  // Mount... on the Filer's menu opens the Add window for the directory shown; its icon, dragged to a viewer, adds the
  // folder there under the icon's name.
  await sh("mkdir -p /home/in/abc && echo mine > /home/in/abc/mine && filer open /home/in");
  const inside = page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: /in$/ }) }).last();
  await inside.locator(".content").click({ button: "right", position: { x: 200, y: 150 } });
  await page.locator('.menu .entry[data-text="Mount..."]').click();
  await expect(adder.locator('input[data-name="path"]')).toHaveValue("/home/in/Memory", { timeout: 30_000 });
  // The window is the same size whatever the kind; the icon's name and the path's last are one, whichever is typed.
  const size = async () => { const b = (await adder.boundingBox())!; return [b.width, b.height]; };
  const asMemory = await size();
  for (const [kind, control] of [["Host folder, read and write", "chosen"], ["Memory", "size"]] as const) {
    await pickFrom(adder.locator('select[data-name="kind"]'), kind);
    await expect(adder.locator(`[data-name="${control}"]`)).toBeVisible();
    expect(await size()).toEqual(asMemory);
  }
  await adder.locator('input[data-name="path"]').fill("/home/in/xyz");
  await expect(adder.locator('input[data-name="leaf"]')).toHaveValue("xyz");
  await adder.locator('input[data-name="leaf"]').fill("abc");
  await expect(adder.locator('input[data-name="path"]')).toHaveValue("/home/in/abc");
  const icon = adder.locator(".control.drag .item");
  // (It opened over the viewer: moved aside.)
  const bar = (await adder.locator(".titlebar .title").boundingBox())!;
  await page.mouse.move(bar.x + 60, bar.y + 10);
  await page.mouse.down();
  await page.mouse.move(bar.x + 560, bar.y + 10, { steps: 5 });
  await page.mouse.up();
  await icon.hover();
  await page.mouse.down();
  const onto = (await inside.locator(".content").boundingBox())!;
  await page.mouse.move(onto.x + 200, onto.y + 150, { steps: 5 });
  await page.mouse.up();
  // (Where the name is taken it is refused, in a box, and nothing is mounted over what is there.)
  const refused = page.locator('.window[data-kind="box"]').filter({ hasText: "Not added: /home/in/abc is there already" });
  await expect(refused).toBeVisible({ timeout: 30_000 });
  expect(await sh("cat /home/in/abc/mine")).toBe("mine\n");
  await refused.locator("button", { hasText: "OK" }).click();
  await sh("rm -r /home/in/abc");
  await expect(inside.locator(".item")).toHaveCount(0, { timeout: 30_000 });
  await inside.locator(".titlebar .title").dispatchEvent("pointerdown", { button: 0 });
  await icon.hover();
  await page.mouse.down();
  await page.mouse.move(onto.x + 200, onto.y + 150, { steps: 5 });
  await page.mouse.up();
  await expect(adder).toHaveCount(0, { timeout: 30_000 });
  await expect(pane).toContainText("/home/in/abc: a memory volume of 256m (connected).", { timeout: 30_000 });
  await expect(inside.locator(".item").filter({ hasText: "abc" })).toHaveAttribute("data-sprite", "directory_mount", { timeout: 30_000 });
  // Remove: unmounted; the host folder keeps its files.
  await pane.locator('input[data-name="folder"][value^="/data/work:"]').dispatchEvent("click");
  await expect(pane).toContainText("Chosen: /data/work.");
  await pane.locator('button[data-name="remove"]').dispatchEvent("click");
  await expect(pane).not.toContainText("/data/work:", { timeout: 30_000 });
  expect(await sh("test -e /data/work/note.txt && echo there || echo gone")).toBe("gone\n");
  expect(await inFolder("note.txt")).toBe("in the host folder\n");
});

// A new browser: the base record (the gate's word; here its development stand-in) says /home is kept in
// Dropbox, which this browser has never connected. After the first screen the page asks, once; Connect is the click
// Dropbox's page needs, and once /home is connected the Filer goes on as for a returning browser: /home/!Boot's !Boot,
// then its !Run, and $CHOICES/Desktop.json applied.
// An SSH folder: sshfs started by CloudFS, with a stand-in for ssh (/bin/posix/sftpfake, an SFTP server of this system's
// own files) named by the system variable SSHFS_SSH; the host key's question is not asked of it, and a password only
// with SFTPFAKE_ASK.
test("an SSH folder added in Configure's Storage section is mounted by sshfs, says why it could not connect, Connect tries again, a dropped one connects again, and Cancel stops it", async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto("http://localhost:5173/");
  const { sh, pane, open } = await storageDesk(page);
  const env = (name: string, value: string) => sh(`python3 -c "import ossys; ossys.lookup('ossys:system/env@1').set('${name}', '${value}')"`);
  await env("SSHFS_SSH", "/bin/posix/sftpfake");
  await env("SFTPFAKE_FAIL", "1");
  await sh("mkdir -p /tmp/remote && echo far > /tmp/remote/far.txt");
  await open();
  const adder = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "Add a folder" }) });
  await pane.locator('button[data-name="add"]').click();
  await pickFrom(adder.locator('select[data-name="kind"]'), "SSH folder, read and write");
  await adder.locator('input[data-name="host"]').fill("box");
  await adder.locator('input[data-name="directory"]').fill("/tmp/remote");
  await expect(adder.locator('input[data-name="path"]')).toHaveValue("/home/remote");
  await adder.locator('input[data-name="path"]').fill("/data/remote");
  await adder.locator('button[data-name="add"]').click();
  await expect(pane).toContainText("/data/remote: the SSH folder box:/tmp/remote (not connected: ssh: connect to host stand-in port 22: Connection refused: Connect tries again).", { timeout: 30_000 });
  await env("SFTPFAKE_FAIL", "");
  await pane.locator('button[data-name="folder-connect"]').dispatchEvent("click");
  await expect(pane).toContainText("/data/remote: the SSH folder box:/tmp/remote (connected).", { timeout: 30_000 });
  expect(await sh("cat /data/remote/far.txt; echo near > /data/remote/near.txt; cat /tmp/remote/near.txt; filer open /data")).toBe("far\nnear\n");
  await expect(page.locator('.window[data-kind="icons"] .item').filter({ hasText: "remote" })).toHaveAttribute("data-mount", "ssh", { timeout: 30_000 });
  // Its connection ended (the stand-in for ssh ended): connected again by itself.
  const drop = () => sh("for p in /proc/[0-9]*; do grep -qs sftpfake $p/cmdline && kill ${p#/proc/}; done; true");
  await drop();
  await expect(pane).toContainText("/data/remote: the SSH folder box:/tmp/remote (reconnecting: the connection ended).", { timeout: 30_000 });
  await expect(pane).toContainText("/data/remote: the SSH folder box:/tmp/remote (connected).", { timeout: 30_000 });
  // Ended again, with a password to give: asked in a window saying which folder and why; Cancel stops the tries.
  await env("SFTPFAKE_ASK", "1");
  await drop();
  const asked = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "SSH folder" }) });
  await expect(asked).toContainText("The connection to box ended; OSSys is connecting the folder /data/remote again.", { timeout: 30_000 });
  await expect(asked).toContainText("box's password:");
  await expect(asked.locator(".with-sprite img")).toHaveAttribute("data-sprite-name", "padlock");
  await expect(asked.locator('input[data-name="secret"]')).toBeFocused();
  await asked.locator('button[data-name="cancel"]').click();
  await expect(pane).toContainText("/data/remote: the SSH folder box:/tmp/remote (not connected: no password given: Connect tries again).", { timeout: 30_000 });
  await page.waitForTimeout(3000);
  await expect(asked).toHaveCount(0);
  await env("SFTPFAKE_ASK", "");
  await pane.locator('button[data-name="folder-disconnect"]').dispatchEvent("click");
  await expect(pane).toContainText("/data/remote: the SSH folder box:/tmp/remote (disconnected).", { timeout: 30_000 });
  expect(await sh("test -e /data/remote/far.txt && echo there || echo gone")).toBe("gone\n");
  await pane.locator('button[data-name="remove"]').dispatchEvent("click");
  await expect(pane).toContainText("None yet.", { timeout: 30_000 });
  // What ssh asks when there is no terminal (sshfs's ssh-askpass): a box whose field shows nothing of what is typed,
  // given to standard output alone.
  await sh("(ssh-askpass 'Password for box:' > /tmp/pw &)");
  const ask = page.locator('.window[data-kind="form"]').filter({ hasText: "Password for box:" });
  await expect(ask.locator('input[data-name="secret"]')).toHaveAttribute("type", "password", { timeout: 30_000 });
  await ask.locator('input[data-name="secret"]').fill("a secret");
  await ask.locator('button[data-name="ok"]').click();
  await expect(ask).toHaveCount(0, { timeout: 30_000 });
  expect(await sh("cat /tmp/pw")).toBe("a secret\n");
});

test("a new browser asks to connect the home the gate names, then runs /home/!Boot and applies its Choices", async ({ page }) => {
  test.setTimeout(150_000);
  const dropbox = new FakeDropbox();
  const server = await dropbox.listen();
  try {
    const at = dropbox.url;
    dropbox.touch("/!Boot/!Boot", '#!/bin/sh\nexport CHOICES="$APP/Choices"\nexport GREETING="hello from boot"\n');
    // (Not of the plain form, so sh runs it and the Filer takes back its environment, by a file in /run: ADR 0178.)
    dropbox.touch("/!Boot/!Run", "#!/bin/sh\nif [ -d /home ]; then export FROM_RUN=yes; fi\n");
    dropbox.touch("/!Boot/Choices/Desktop.json", '{\n "pinboard.backdrop": "None"\n}\n');
    await page.addInitScript((at) => localStorage.setItem("ossys-storage-dev", JSON.stringify({ appKey: "test-key", authorize: `${at}/oauth2/authorize`, api: at, content: at, home: "dropbox" })), at);
    await page.goto("http://localhost:5173/");
    const { sh } = await storageDesk(page);
    const box = page.locator(".window.ask-open");
    await expect(box).toContainText("Your home is kept in Dropbox. Connect this browser to it?", { timeout: 30_000 });
    const popup = page.waitForEvent("popup");
    await box.locator("button", { hasText: "Connect" }).click();
    await popup;
    await expect.poll(() => sh("filer backdrop"), { timeout: 30_000 }).toBe("none\n");
    await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
    await expect(page.locator('.window[data-kind="terminal"]')).toHaveCount(2, { timeout: 20_000 });
    expect(await sh('echo "$GREETING|$FROM_RUN|$CHOICES"')).toBe("hello from boot|yes|/home/!Boot/Choices\n");
    expect(await sh("ls -A /run/filer")).toBe("");
  } finally {
    server.close();
  }
});

// An S3-compatible bucket, against a stand-in served here that checks each request's signature and answers CORS
// preflights only as the CORS rule Configure shows allows (so that rule is the one tried): chosen in Configure's Storage
// section, its settings and key typed in its window, Test says it works and that writes may be conditional (the secret
// field emptied at once), Connect asks once on the page whether /home is to be kept in that bucket, and makes it /home
// (no other program may hand over keys); a file written is in the bucket, one changed in the bucket meanwhile
// is kept beside as a "(conflict ...)" copy, a reload connects again by itself from what this browser keeps, and a bucket
// over its cap keeps what waits in this browser, says why, keeps it over a reload, and Sync now sends it.
test("An S3-compatible bucket chosen in Configure's Storage section is /home: Test, a conflict kept beside, again after a reload, over its cap kept in this browser and sent by Sync now, Discard waiting changes, and Log out forgets it all", async ({ page }) => {
  test.setTimeout(180_000);
  const s3 = new FakeS3();
  const server = await s3.listen();
  try {
    // (Behind a gate, as the development page is told to be, for Log out at the end.)
    await page.addInitScript(() => { if (location.pathname === "/") localStorage.setItem("ossys-storage-dev", JSON.stringify({ account: { login: "ann", name: "Ann", email: "ann@example.invalid", role: "user", networking: false, expires: null, url: "/account" } })); });
    await page.goto("http://localhost:5173/");
    let { sh, pane, open } = await storageDesk(page);
    // (Any program but Configure is refused the keys.)
    expect(await sh(`python -c 'import ossys; print(ossys.lookup("ossys:fs/cloud@0.4").use_keys("s3", "{}"))'`)).toBe("Only Configure's Storage section may give a bucket's keys.\n");
    await open();
    await expect(pane.locator('select[data-name="provider"] option', { hasText: "S3-compatible bucket" })).toHaveCount(1, { timeout: 30_000 });
    await pickFrom(pane.locator('select[data-name="provider"]'), "S3-compatible bucket");
    await pane.locator('button[data-name="connect"]').click();
    const bucket = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "S3-compatible bucket" }) });
    await expect(bucket).toBeVisible({ timeout: 20_000 });
    await pickFrom(bucket.locator('select[data-name="preset"]'), "Other");
    await expect(bucket.locator('input[data-name="cors"]')).toHaveValue(/"AllowedOrigins": \["http:\/\/localhost:5173"\].*"AllowedHeaders": \["authorization", .*"ExposeHeaders": \["ETag", /);
    // (The stand-in now allows only what that rule allows.)
    s3.corsRule = JSON.parse(await bucket.locator('input[data-name="cors"]').inputValue())[0];
    await bucket.locator('input[data-name="endpoint"]').fill(s3.url);
    await bucket.locator('input[data-name="bucket"]').fill("ossys-test");
    await bucket.locator('input[data-name="keyId"]').fill("AKIDTEST");
    await expect(bucket.locator('input[data-name="secret"]')).toHaveAttribute("type", "password");
    await bucket.locator('input[data-name="secret"]').fill("secret/test+key");
    await bucket.locator('button[data-name="test"]').click();
    await expect(bucket).toContainText(/It works.*Conditional writes: yes, both If-Match and If-None-Match.*not kept: type it again/, { timeout: 30_000 });
    await expect(bucket.locator('input[data-name="secret"]')).toHaveValue("");
    await bucket.locator('input[data-name="secret"]').fill("secret/test+key");
    await bucket.locator('button[data-name="connect"]').click();
    await expect(bucket).toBeHidden({ timeout: 30_000 });
    const asked = page.locator(".window.ask-open", { hasText: `Keep your home folder in the bucket ossys-test at ${s3.url}?` });
    await expect(asked).toBeVisible({ timeout: 30_000 });
    await asked.locator("button", { hasText: "Connect" }).click();
    await expect(pane).toContainText(/Now: S3-compatible bucket.*connected/, { timeout: 30_000 });
    await sh("echo kept in the bucket > /home/note.txt");
    await expect.poll(() => s3.text("note.txt"), { timeout: 20_000 }).toBe("kept in the bucket\n");
    // Changed in the bucket meanwhile: what is written here is kept beside it.
    expect(await sh("cat /home/note.txt")).toBe("kept in the bucket\n");
    s3.touch("note.txt", "changed elsewhere\n");
    await sh("echo changed here > /home/note.txt");
    await expect.poll(() => [...s3.objects.keys()].find((k) => /^note \(conflict \d{4}-\d\d-\d\d\)\.txt$/.test(k)) ?? "", { timeout: 20_000 }).not.toBe("");
    expect(s3.text("note.txt")).toBe("changed elsewhere\n");
    // (The secret is in no option, and so in no Choices.)
    expect(await page.evaluate(() => localStorage.getItem("ossys-options") ?? "")).not.toContain("secret/test+key");
    await page.reload();
    ({ sh, pane, open } = await storageDesk(page));
    await open();
    await expect(pane).toContainText(/Now: S3-compatible bucket.*connected/, { timeout: 30_000 });
    expect(await sh("cat /home/note.txt")).toBe("changed elsewhere\n");
    // Over its cap: the file is kept in this browser (the notice says so, and why, once), read back after a reload
    // that nothing holds up, and sent by Sync now once the cap lifts.
    s3.capped = true;
    await sh("echo held here > /home/held.txt");
    await expect(page.locator("#saving")).toContainText(/1 change waiting for S3-compatible bucket's limit: kept in this browser/, { timeout: 30_000 });
    await expect(page.locator(".window", { hasText: "not yet saved to S3-compatible bucket" })).toContainText(/Transaction cap exceeded[\s\S]*only in this browser/, { timeout: 10_000 });
    expect(s3.objects.has("held.txt")).toBe(false);
    await page.locator('.window[data-kind="box"] button', { hasText: "OK" }).click();
    await page.reload();
    // (Still capped: said again, once, in this page.)
    const again = page.locator('.window[data-kind="box"]', { hasText: "only in this browser" });
    await expect(again).toBeVisible({ timeout: 30_000 });
    await again.locator("button", { hasText: "OK" }).click();
    ({ sh, pane, open } = await storageDesk(page));
    expect(await sh("cat /home/held.txt")).toBe("held here\n");
    await open();
    await expect(pane.locator('input[data-name="keep-s3"]')).toBeChecked({ timeout: 30_000 });
    s3.capped = false;
    await pane.locator('button[data-name="sync-s3"]').click();
    await expect(pane).toContainText(/Sent 1 change\. Nothing waits\. Brought up to date/, { timeout: 30_000 });
    expect(s3.text("held.txt")).toBe("held here\n");
    expect(s3.refusedPreflights).toEqual([]);
    // Discard waiting changes: asked first, naming how many; then nothing waits, and the file made here is gone.
    s3.capped = true;
    const keptBox = page.locator('.window[data-kind="box"]', { hasText: "only in this browser" });
    const waitingOne = async (line: string) => {
      await sh(line);
      await expect(page.locator("#saving")).toContainText(/1 change waiting for S3-compatible bucket/, { timeout: 30_000 });
      await keptBox.locator("button", { hasText: "OK" }).click();
    };
    await waitingOne("echo discard me > /home/gone.txt");
    await toFront(pane); // (the Terminal may lie over all of it)
    await pane.locator('button[data-name="discard-s3"]').click();
    const sure = page.locator('.window[data-kind="box"]', { hasText: "Discard the 1 change waiting for S3-compatible bucket? It is lost" });
    await sure.locator("button", { hasText: "Discard" }).click();
    await expect(pane).toContainText(/Discarded 1 change\./, { timeout: 30_000 });
    expect(await sh(`ls /home/gone.txt 2>/dev/null; python -c 'import ossys; print(repr(ossys.lookup("ossys:fs/cloud@0.5").waiting("s3")))'`)).toBe("''\n");
    await expect(page.locator("#saving")).toBeHidden();
    // Log out with a change waiting: the box says what this browser forgets and that the change is lost; Cancel keeps
    // everything; Log out leaves no connection, offline copy or waiting change in the browser's stores.
    await waitingOne("echo pending > /home/p.txt");
    expect(await sh("echo a model > /var/cache/models/m.gguf; cat /var/cache/models/m.gguf")).toBe("a model\n");
    const stores = () => page.evaluate(async () => {
      const root = await navigator.storage.getDirectory(), top: string[] = [], waiting: string[] = [];
      for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys()) top.push(name);
      if (top.includes("ossys-cloud")) {
        const cloud = await root.getDirectoryHandle("ossys-cloud");
        for await (const [name, h] of (cloud as unknown as { entries(): AsyncIterable<[string, FileSystemDirectoryHandle]> }).entries()) {
          try { for await (const n of (await h.getDirectoryHandle("waiting") as unknown as { keys(): AsyncIterable<string> }).keys()) waiting.push(`${name}/${n}`); } catch { /* none */ }
        }
      }
      return { cloud: top.includes("ossys-cloud"), models: top.includes("ossys-models"), waiting: waiting.length, tokens: (await indexedDB.databases()).some((d) => d.name === "ossys-storage"), options: localStorage.getItem("ossys-options") !== null,
        kept: (await caches.keys()).includes("ossys-net-kept user:1000") };
    });
    // (The Net module's kept downloads of the account, which may have been fetched with its Authorization header.)
    await page.evaluate(async () => { await (await caches.open("ossys-net-kept user:1000")).put("https://example.invalid/x", new Response("x")); });
    await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
    await page.locator('.menu .entry[data-text="Log out"]').click();
    const leave = page.locator('.window[data-kind="box"]', { hasText: "Are you sure you want to log out?" });
    await expect(leave).toContainText("forgets your storage: its connection to the S3-compatible bucket, the copy of your files kept here");
    await expect(leave).toContainText("1 change waiting for the S3-compatible bucket has not been sent and will be lost. Sync now tries to send them first.");
    await expect(leave.locator(".buttons button")).toHaveText(["Cancel", "Sync now", "Log out"]);
    await leave.locator("button", { hasText: "Cancel" }).click();
    expect(await stores()).toEqual({ cloud: true, models: true, waiting: 2, tokens: true, options: true, kept: true });
    // (The development server has no gate, and answers the form's POST to /logout with an error: the test answers it
    // itself, so that what follows is a page of this origin whatever a browser makes of an error with nothing in it.
    // Chromium's headless shell shows it as a page at /logout; Chromium itself and its error page do not.)
    await page.route("**/logout", (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Signed out</title>" }));
    await page.locator('#iconbar .icon[data-icon-name="OSSys"]').click({ button: "right" });
    await page.locator('.menu .entry[data-text="Log out"]').click();
    await leave.locator("button", { hasText: "Log out" }).click();
    await page.waitForURL(/\/logout$/, { timeout: 30_000 });
    expect(await stores()).toEqual({ cloud: false, models: false, waiting: 0, tokens: false, options: false, kept: false });
  } finally {
    server.close();
  }
});
