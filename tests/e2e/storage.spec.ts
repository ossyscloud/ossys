import { expect, test, type Page } from "@playwright/test";
import { FakeDropbox } from "../../packages/modules/test/fake-dropbox.ts";
import { FakeGDrive, FakeOneDrive } from "../../packages/modules/test/fake-clouds.ts";
import { item, viewer } from "../../packages/test-kit/src/e2e.ts";
import { pickFrom, typeCommand } from "./shell";

// The user's storage from Configure's Storage section, on the dev server, with no gate: Dropbox
// (a stand-in served here), a host folder, further folders, and a new browser told where its home is kept.

test.skip(({ browserName }) => browserName !== "chromium", "a host folder is Chromium's (showDirectoryPicker); one browser for the stand-ins' ports");

/** The desktop, a Terminal, and Configure's Storage section (where /home is kept), on the dev server. */
async function storageDesk(page: Page) {
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 30_000 });
  await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
  const term = page.locator('.window[data-kind="terminal"]').last();
  const text = term.locator(".window-text");
  await expect(text).toHaveText(/\$ $/, { timeout: 30_000 });
  const sh = async (line: string) => { await term.locator(".titlebar .title").click(); return typeCommand(page, text, line, 30_000); };
  const pane = page.locator('.window[data-kind="form"]').filter({ has: page.locator(".title", { hasText: "Storage configuration" }) });
  const open = async () => {
    await sh("/apps/!Configure/!Run Storage >/dev/null 2>&1 &");
    await expect(pane).toBeVisible({ timeout: 60_000 });
  };
  return { sh, pane, open };
}

// The user's storage, against a stand-in for Dropbox served here, on the dev server (where a test may
// name Dropbox's stand-in): connected from Configure's Storage section (Dropbox's page opens in a window and sends it
// back to /oauth/callback.html), /home is the app folder; a file written there is in Dropbox, and after a reload the
// browser connects again by itself and the file is there.
test("Dropbox connected from Configure's Storage section is /home, and is there again after a reload", async ({ page }) => {
  test.setTimeout(150_000);
  const dropbox = new FakeDropbox();
  const server = await dropbox.listen(4190);
  try {
    const at = "http://localhost:4190";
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
    expect(dropbox.text("/!Boot/!Boot")).toContain('export CHOICES="$APP/Choices"');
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
for (const [provider, name, port, fake, settings] of [
  ["gdrive", "Google Drive", 4192, () => new FakeGDrive(), (at: string) => ({ clientId: "test-client", authorize: `${at}/auth`, api: at, token: `${at}/token` })],
  ["onedrive", "OneDrive", 4193, () => new FakeOneDrive(), (at: string) => ({ clientId: "test-client", authorize: `${at}/{tenant}/oauth2/v2.0/authorize`, api: `${at}/v1.0`, token: `${at}/{tenant}/oauth2/v2.0/token` })],
] as const) {
  test(`${name} connected from Configure's Storage section is /home, and is there again after a reload`, async ({ page }) => {
    test.setTimeout(150_000);
    const cloud = fake();
    const server = await cloud.listen(port);
    try {
      const at = `http://localhost:${port}`;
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
  const servers = [await dropbox.listen(4194), await drive.listen(4195)];
  try {
    const at = "http://localhost:4194", gd = "http://localhost:4195";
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
    await pickFrom(adder.locator('select[data-name="kind"]'), "Google Drive folder");
    await adder.locator('input[data-name="within"]').fill("abc");
    await adder.locator('input[data-name="path"]').fill("/home/abc");
    await adder.locator('button[data-name="add"]').click();
    await expect(adder).toHaveCount(0);
    await expect(pane).toContainText(/\/home\/abc: the Google Drive folder \/abc \(.*\)\./, { timeout: 30_000 });
    expect(drive.calls).toEqual([]);
    popup = page.waitForEvent("popup");
    await pane.locator('button[data-name="connect-gdrive"]').dispatchEvent("click");
    await popup;
    await expect(pane).toContainText("/home/abc: the Google Drive folder /abc (mounted).", { timeout: 30_000 });
    await expect(pane).toContainText(/Now: Dropbox.*connected/);
    await sh("echo in drive > /home/abc/x.txt && echo in dropbox > /home/y.txt");
    await expect.poll(() => drive.text("/abc/x.txt"), { timeout: 20_000 }).toBe("in drive\n");
    await expect.poll(() => dropbox.text("/y.txt"), { timeout: 20_000 }).toBe("in dropbox\n");
    expect(dropbox.text("/abc/x.txt")).toBeUndefined();
    await page.reload();
    ({ sh, pane, open } = await storageDesk(page));
    await open();
    await expect(pane).toContainText(/Now: Dropbox.*connected/, { timeout: 30_000 });
    await expect(pane).toContainText("/home/abc: the Google Drive folder /abc (mounted).", { timeout: 30_000 });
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
  await expect(adder).toContainText("Chosen: 'mapped'", { timeout: 30_000 });
  await expect(adder.locator('input[data-name="path"]')).toHaveValue("/home/mapped");
  await adder.locator('input[data-name="path"]').fill("/data/work");
  await adder.locator('button[data-name="add"]').click();
  await expect(adder).toHaveCount(0);
  await expect(pane).toContainText("/data/work: the host folder 'mapped' (mounted).", { timeout: 30_000 });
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
  await expect(pane).toContainText("/home/scratch: a memory volume of 256m (mounted).", { timeout: 30_000 });
  await expect(scratch).toHaveAttribute("data-sprite", "directory_mount", { timeout: 30_000 });
  await expect(scratch).toHaveAttribute("data-mount", "memory");
  expect(await sh("echo kept > /home/scratch/a && cat /home/scratch/a && stat -f -c %T /home/scratch")).toBe("kept\ntmpfs\n");
  // After a reload both are there again by themselves: the host folder with its file, the memory volume empty.
  await page.reload();
  ({ sh, pane, open } = await storageDesk(page));
  await open();
  await expect(pane).toContainText("/data/work: the host folder 'mapped' (mounted).", { timeout: 30_000 });
  await expect(pane).toContainText("/home/scratch: a memory volume of 256m (mounted).");
  expect(await sh("cat /data/work/note.txt; ls -A /home/scratch | wc -l")).toBe("in the host folder\n0\n");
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
test("a new browser asks to connect the home the gate names, then runs /home/!Boot and applies its Choices", async ({ page }) => {
  test.setTimeout(150_000);
  const dropbox = new FakeDropbox();
  const server = await dropbox.listen(4191);
  try {
    const at = "http://localhost:4191";
    dropbox.touch("/!Boot/!Boot", '#!/bin/sh\nexport CHOICES="$APP/Choices"\nexport GREETING="hello from boot"\n');
    dropbox.touch("/!Boot/!Run", "#!/bin/sh\nexport FROM_RUN=yes\n");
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
  } finally {
    server.close();
  }
});
