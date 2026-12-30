import { expect, test, type Page } from "@playwright/test";
import { KERNEL_VERSION } from "../../packages/kernel/src/kernel.ts";
import consoleModule from "../../packages/modules/src/console.ts";
import devfs from "../../packages/modules/src/devfs.ts";
import fileswitch from "../../packages/modules/src/fileswitch.ts";
import httpfs from "../../packages/modules/src/httpfs.ts";
import memfs from "../../packages/modules/src/memfs.ts";

// A WASI "hello" and `cat` run through the WASI shim; *Modules lists the
// loaded modules; a module can be loaded and killed at run time.

// The screen is drawn by a terminal emulator; #console-text holds its text.
const consoleText = (page: Page) => page.locator("#console-text");

async function boot(page: Page) {
  // ?safe stops at the Supervisor's prompt instead of going on to start bash.
  await page.goto("/?safe");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(consoleText(page)).toHaveText(/^OSSys v1\.5\.2(_\d+)? supervisor\n\n\*$/);
  await page.locator("#console").click();
}

/** Types a command and waits for the prompt to come back. Returns what the command printed. */
async function run(page: Page, line: string): Promise<string> {
  const before = (await consoleText(page).textContent()) ?? "";
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
  await expect(async () => {
    const now = (await consoleText(page).textContent()) ?? "";
    expect(now.length).toBeGreaterThan(before.length + line.length + 1);
    expect(now.endsWith("\n*")).toBe(true);
  }).toPass({ timeout: 60_000 });
  const now = (await consoleText(page).textContent()) ?? "";
  return now.slice(before.length + line.length + 1, -1);
}

test("boots the core modules", async ({ page }) => {
  await boot(page);
  await expect(page.locator("body")).toHaveAttribute("data-modules", "Kernel,FileSwitch,HTTPFS,MemFS,Console,DevFS,ProcFS,Env,Sync,Personalities,Audio,Net,Wimp,Services,Supervisor");
});

test("runs a WASI hello through the WASI shim", async ({ page }) => {
  await boot(page);
  expect(await run(page, "hello")).toBe("Hello from OSSys!\n");
  expect(await run(page, 'hello ossys "two words"')).toBe("Hello from OSSys!\n  arg 1: ossys\n  arg 2: two words\n");
});

test("runs cat on a file and on standard input", async ({ page }) => {
  await boot(page);
  expect(await run(page, "/bin/cat /etc/motd")).toBe("Welcome to OSSys.\n");
  expect(await run(page, "write /tmp/notes.txt first second")).toBe("");
  expect(await run(page, "/bin/cat /tmp/notes.txt")).toBe("first\nsecond\n");
  // The image is read-only.
  expect(await run(page, "write /notes.txt nope")).toMatch(/Read-only file system\nReturn code 1\n$/);
  expect(await run(page, "/bin/cat missing.txt")).toBe("cat: missing.txt: No such file or directory\nReturn code 1\n");

  await page.keyboard.type("/bin/cat");
  await page.keyboard.press("Enter");
  await page.keyboard.type("echo me");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/\/bin\/cat\necho me\necho me\n$/);
  await page.keyboard.press("Control+d");
  await expect(consoleText(page)).toHaveText(/echo me\necho me\n\*$/);
});

test("*modules lists modules, and one can be loaded and killed at run time", async ({ page }) => {
  await boot(page);
  const listing = await run(page, "*modules");
  expect(listing).toMatch(/No\. Title\s+Version\s+Runs in\s+Exports/);
  // (Each version as the module's own manifest has it: written out here, they failed at every bump that forgot this file.)
  const version = Object.fromEntries([fileswitch, httpfs, memfs, consoleModule, devfs].map(({ manifest }) => [manifest.title, manifest.version.replace(/\./g, "\\.")]));
  const row = (number: number, title: string, exports: string) => new RegExp(`${number} ${title}\\s+${version[title]}\\s+kernel\\s+${exports}`);
  expect(listing).toMatch(new RegExp(`1 Kernel\\s+${KERNEL_VERSION.replace(/\./g, "\\.")}\\s+kernel\\s+ossys:kernel/core@0\\.7\\.0`));
  expect(listing).toMatch(row(2, "FileSwitch", "ossys:fs/fileswitch@0\\.11\\.0"));
  expect(listing).toMatch(row(3, "HTTPFS", "ossys:fs/filesystem@0\\.11\\.0"));
  expect(listing).toMatch(row(4, "MemFS", "ossys:fs/filesystem@0\\.11\\.0"));
  expect(listing).toMatch(row(5, "Console", "ossys:io/console@0\\.2\\.0, ossys:io/terminals@0\\.2\\.0"));
  expect(listing).toMatch(new RegExp(`6 DevFS\\s+${version.DevFS}`));
  // Those with a worker of their own say so.
  expect(listing).toMatch(/\d ProcFS\s+[\d.]+\s+worker\s/);
  expect(listing).toMatch(/\d Net\s+[\d.]+\s+worker\s+ossys:net\/network/);

  // Kill a module while the system runs: what it provided goes away, and nothing else does.
  expect(await run(page, "cat /dev")).toMatch(/^Dir\. \/dev\nconsole\s+0\ndsp\s+0\nfull\s+0\nlog\s+0\nnull\s+0\n/);
  expect(await run(page, "*rmkill DevFS")).toBe("");
  expect(await run(page, "*modules")).toMatch(new RegExp(`DevFS\\s+${version.DevFS}\\s+Unplugged`));
  expect(await run(page, "cat /dev")).toBe("'/dev' not found\n");
  expect(await run(page, "*rmkill DevFS")).toBe("Module 'DevFS' is not loaded\n");
  expect(await run(page, "cat /etc")).toMatch(/^Dir\. \/etc\n/);
  // Load it again and it is back, last in the list.
  expect(await run(page, "*rmload devfs")).toBe("");
  expect(await run(page, "*modules")).toMatch(new RegExp(`1[78] DevFS\\s+${version.DevFS}`));
  expect(await run(page, "cat /dev")).toMatch(/^Dir\. \/dev\nconsole\s+0\n/);
  expect(await run(page, "*rmload devfs")).toBe("Module 'devfs' is already loaded\n");
  expect(await run(page, "help commands")).toBe("Kernel: modules, rmload, rmkill, rmreinit, rmensure, sessionpids, help\nFileSwitch: mounts, mount, unmount, dir, cat, type, up, info, cdir, copy, rename, delete\nEnv: set, unset, show\nPersonalities: personalities\nAudio: audio\nNet: net\nWimp: desktop, iconsprites\nServices: services, svload, svkill, svensure, svstart, svstop, svreinit, grant, ungrant, grants\nSupervisor: exit\nServedFS: servefs\n");
  // Programs still run after modules have come and gone.
  expect(await run(page, "hello")).toBe("Hello from OSSys!\n");
});

test("line editing works on the console", async ({ page }) => {
  await boot(page);
  await page.keyboard.type("hellx");
  await page.keyboard.press("Backspace");
  await expect(consoleText(page)).toHaveText(/\*hell$/);
  expect(await run(page, "o")).toBe("Hello from OSSys!\n");
});

test("mounts show the image at / and memory at /tmp", async ({ page }) => {
  await boot(page);
  // (HostFS may still be loading at the first prompt.)
  await expect.poll(() => run(page, "mounts")).toBe("Path               Filing system  Module\n/                  httpfs         HTTPFS        read-only\n/home              ramfs          MemFS\n/tmp               tmpfs          MemFS\n/var/tmp           tmpfs          MemFS\n/run               run            MemFS\n/dev               devfs          DevFS\n/proc              procfs         ProcFS\n/host              hostfs         HostFS\n/var/cache/models  opfsfs         (not loaded)\n");
});

test("a second visit boots from the cached image with the image server unreachable", async ({ page, context }) => {
  await boot(page);
  expect(await run(page, "hello")).toBe("Hello from OSSys!\n");
  // The cache is written behind the read: wait until the program is in it.
  await expect.poll(() => page.evaluate(async () => {
    const manifest = await (await fetch("/img/manifest.json")).json() as { files: Record<string, { hash: string }> };
    const hash = (manifest.files["bin/hello"] ?? manifest.files["/bin/hello"])!.hash;
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("ossys-image");
    return (await (await dir.getFileHandle(hash)).getFile()).size > 0;
  }).catch(() => false), { timeout: 20_000 }).toBe(true);
  // Cut off the image server only: the page itself still loads.
  await context.route("**/img/**", (route) => route.abort());
  await page.reload();
  await boot(page);
  expect(await run(page, "hello")).toBe("Hello from OSSys!\n");
  // cat was never fetched, so it is not in the cache.
  expect(await run(page, "/bin/cat /etc/motd")).toBe("Could not read '/bin/cat' (io)\n");
});

// (/tmp holds the X service's socket directory, .X11-unix, once Services has declared it.)
test("/home and /tmp are separate, and neither is kept in the browser", async ({ page }) => {
  await boot(page);
  expect(await run(page, "write /home/mine.txt in home")).toBe("");
  expect(await run(page, "write /tmp/scrap.txt in tmp")).toBe("");
  expect(await run(page, "cat /home")).toMatch(/^Dir\. \/home\nmine\.txt\s+\d+\n$/);
  expect((await run(page, "cat /tmp")).replace(".X11-unix/\n", "").replace(/\.cron-session\s+\d+\n/, "")).toMatch(/^Dir\. \/tmp\nscrap\.txt\s+\d+\n$/);

  // User files belong in the cloud, not in this browser: a reload starts with an empty home.
  await page.reload();
  await boot(page);
  expect(await run(page, "cat /home")).toBe("Dir. /home\n");
  expect((await run(page, "cat /tmp")).replace(".X11-unix/\n", "").replace(/\.cron-session\s+\d+\n/, "")).toBe("Dir. /tmp\n");
});

test("dir, cat and type work on files from the supervisor", async ({ page }) => {
  await boot(page);
  // (/host comes a moment after the first screen: HostFS is loaded only then. /lib, a link, is listed as a file is, with the size stat gives.)
  await expect.poll(() => run(page, "cat"), { timeout: 15_000 }).toBe(`Dir. /\napps/\nbin/\ndev/\netc/\nhome/\nhost/\n${"lib".padEnd(5)} ${"0".padStart(8)}\nproc/\nrun/\nsys/\ntmp/\nusr/\nvar/\n`);
  const bin = await run(page, "cat /bin");
  expect(bin).toMatch(/^Dir\. \/bin\n/);
  for (const name of ["bash", "cat", "grep", "hello", "ls", "posix/", "sh"]) expect(bin).toMatch(new RegExp(`\\n${name.replace("/", "\\/")}(\\s+\\d+)?\\n`));
  expect(await run(page, "type /etc/motd")).toBe("Welcome to OSSys.\n");
  expect(await run(page, "type etc/nothing")).toBe("'etc/nothing' not found\n");
  expect(await run(page, "type etc")).toBe("'etc' is a directory\n");
  expect(await run(page, "dir /nowhere")).toBe("'/nowhere' not found\n");
  expect(await run(page, "dir /etc/motd")).toBe("'/etc/motd' is not a directory\n");

  expect(await run(page, "dir /tmp")).toBe("");
  expect(await run(page, "write /tmp/here.txt relative")).toBe("");
  expect((await run(page, "cat")).replace(".X11-unix/\n", "").replace(/\.cron-session\s+\d+\n/, "")).toMatch(/^Dir\. \/tmp\nhere\.txt\s+9\n$/);
  expect(await run(page, "type here.txt")).toBe("relative\n");
  expect(await run(page, "dir ..")).toBe("");
  expect(await run(page, "type tmp/here.txt")).toBe("relative\n");
  expect(await run(page, "dir")).toBe("");
  expect(await run(page, "cat")).toMatch(/^Dir\. \/home\n/);
});

test("cdir, copy, rename, info, up and delete work from the supervisor", async ({ page }) => {
  await boot(page);
  expect(await run(page, "dir /tmp")).toBe("");
  expect(await run(page, "cdir work")).toBe("");
  expect(await run(page, "cdir work")).toBe("'work' already exists\n");
  expect(await run(page, "copy /etc/motd work")).toBe("");
  expect(await run(page, "copy /etc/motd work/second")).toBe("");
  expect(await run(page, "cat work")).toMatch(/^Dir\. \/tmp\/work\nmotd\s+18\nsecond\s+18\n$/);
  expect(await run(page, "rename work/second work/renamed")).toBe("");
  expect(await run(page, "type work/renamed")).toBe("Welcome to OSSys.\n");
  expect(await run(page, "info work/renamed")).toMatch(/^\/tmp\/work\/renamed {2}18 bytes {2}-rw-r--r-- {2}\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\n$/);
  expect(await run(page, "info work")).toMatch(/^\/tmp\/work {2}directory {2}drwxr-xr-x/);

  expect(await run(page, "dir work")).toBe("");
  expect(await run(page, "up")).toBe("");
  expect((await run(page, "cat")).replace(".X11-unix/\n", "").replace(/\.cron-session\s+\d+\n/, "")).toBe("Dir. /tmp\nwork/\n");

  expect(await run(page, "delete work")).toBe("Directory 'work' is not empty\n");
  expect(await run(page, "delete work/motd")).toBe("");
  expect(await run(page, "delete work/renamed")).toBe("");
  expect(await run(page, "delete work")).toBe("");
  expect(await run(page, "delete work")).toBe("'work' not found\n");

  // The image is read-only, renames stay within one filing system, and /home keeps files.
  expect(await run(page, "delete /etc/motd")).toBe("'/etc/motd' is on a read-only filing system\n");
  expect(await run(page, "copy /etc/motd /home/motd-copy")).toBe("");
  expect(await run(page, "rename /home/motd-copy /tmp/moved")).toBe("Cannot rename across filing systems: copy, then delete\n");
  expect(await run(page, "rename /home/motd-copy /home/motd-kept")).toBe("");
  expect(await run(page, "type /home/motd-kept")).toBe("Welcome to OSSys.\n");
  expect(await run(page, "delete /home/motd-kept")).toBe("");
  expect(await run(page, "copy")).toBe("Syntax: *copy <from> <to>\n");
});

test("POSIX programs fork, exec, wait, pipe and longjmp on our musl port", async ({ page }) => {
  // (Many processes: slow when the other tests are running beside it.)
  test.setTimeout(180_000);
  await boot(page);
  expect(await run(page, "/bin/posix/hello from musl")).toBe("Hello from OSSys!\n  arg 1: from\n  arg 2: musl\n");
  expect(await run(page, "cdir /tmp/scratch")).toBe("");
  expect(await run(page, "/bin/posix/fstest /tmp/scratch")).toMatch(/fstest: all passed\n$/);
  const out = await run(page, "/bin/posix/proctest /bin/posix/hello");
  expect(out.split("\n").filter((l) => !l.startsWith("ok "))).toEqual(["proctest: all passed", ""]);
  expect(await run(page, "/bin/posix/jmptest")).toMatch(/jmptest: all passed\n$/);
  // A POSIX program can exec a WASI one, and the file calls work in /home as in /tmp.
  expect(await run(page, "/bin/posix/proctest /bin/hello")).toMatch(/proctest: all passed\n$/);
  expect(await run(page, "cdir /home/scratch")).toMatch(/^('\/home\/scratch' already exists\n)?$/);
  expect(await run(page, "/bin/posix/fstest /home/scratch")).toMatch(/fstest: all passed\n$/);
  // Threads: workers on one shared memory, in this browser's engine.
  expect((await run(page, "/bin/posix/threadtest /tmp/scratch")).split("\n").filter((l) => !l.startsWith("ok ") && !l.startsWith("info "))).toEqual(["threadtest: all passed", ""]);
});

test("the console fills the page, and its rows and columns follow the browser window's size", async ({ page }) => {
  await boot(page);
  const size = async (): Promise<[number, number]> => { const [r, c] = (await run(page, "/bin/stty size")).trim().split(" ").map(Number); return [r!, c!]; };
  const [rows, cols] = await size();
  expect(cols).toBeGreaterThanOrEqual(100);
  expect(rows).toBeGreaterThanOrEqual(30);
  // (The Console module is told; a program on the console asks it.)
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: viewport.width + 400, height: viewport.height + 200 });
  await expect(async () => { const [r, c] = await size(); expect(c).toBeGreaterThan(cols + 30); expect(r).toBeGreaterThan(rows + 8); }).toPass({ timeout: 10_000 });
  await page.setViewportSize(viewport);
  await expect(async () => expect(await size()).toEqual([rows, cols])).toPass({ timeout: 10_000 });
  // Never less than 80 by 24: in a smaller window the console keeps that size and the page scrolls to all of it.
  await page.setViewportSize({ width: 480, height: 320 });
  await expect(async () => expect(await size()).toEqual([24, 80])).toPass({ timeout: 10_000 });
  const reach = await page.evaluate(() => {
    const el = document.scrollingElement!;
    const scrolls = el.scrollWidth > innerWidth && el.scrollHeight > innerHeight;
    scrollTo(el.scrollWidth, el.scrollHeight);
    const screen = document.querySelector("#console .xterm-screen")!.getBoundingClientRect();
    return { scrolls, right: screen.right <= innerWidth, bottom: screen.bottom <= innerHeight, left: screen.left < 0 };
  });
  expect(reach).toEqual({ scrolls: true, right: true, bottom: true, left: true });
  await page.setViewportSize(viewport);
  await expect(async () => expect(await size()).toEqual([rows, cols])).toPass({ timeout: 10_000 });
  expect(await page.evaluate(() => document.scrollingElement!.scrollWidth <= innerWidth && document.scrollingElement!.scrollHeight <= innerHeight)).toBe(true);
});
