import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

// `ls / | grep sys` works; in bash, command substitution, pipelines, Ctrl-C and
// fg/bg all work. (/home is in memory: user files are not kept in the browser.)

// The screen is drawn by a terminal emulator; #console-text holds its text.
const consoleText = (page: Page) => page.locator("#console-text");
const PROMPT = "user@ossys:~$ ";

/** Boots into bash on the system console: the Supervisor starts it in place of the desktop. */
async function boot(page: Page) {
  // ?shell boots into bash on the system console, without the desktop.
  await page.goto("/?shell");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(consoleText(page)).toHaveText(/^OSSys v[0-9.]+(_\d+)? supervisor\n\nuser@ossys:~\$ $/, { timeout: 20_000 });
  await page.locator("#console").click();
}

/** Types a command at a bash prompt and returns what it printed before the next prompt. */
async function sh(page: Page, line: string, prompt = PROMPT): Promise<string> {
  const before = (await consoleText(page).textContent()) ?? "";
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
  await expect(async () => {
    const now = (await consoleText(page).textContent()) ?? "";
    expect(now.length).toBeGreaterThan(before.length + line.length);
    expect(now.endsWith(prompt)).toBe(true);
  }).toPass({ timeout: 20_000 });
  const now = (await consoleText(page).textContent()) ?? "";
  return now.slice(before.length + line.length + 1, -prompt.length);
}

/** A job that says so itself once it has the terminal and its program is loaded, when a keystroke can reach it. */
const JOB = "bash -c 'echo running; exec sleep 100'";
/** Starts `JOB` in the foreground and waits until it really is running. */
async function startSleep(page: Page) {
  await page.keyboard.type(JOB);
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/sleep 100'\nrunning\n$/);
}

test("boots through the Supervisor into bash, and back when bash exits", async ({ page }) => {
  await boot(page);
  expect(await sh(page, "echo $BASH_VERSION")).toMatch(/^5\.2\.\d+/);
  expect(await sh(page, "pwd; echo $HOME")).toBe("/home\n/home\n");
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/exit\nexit\n\nBack in the supervisor\. Type the name of a program to run it, or help\.\n\*$/);
  // The recovery console still works, and bash can be started again from it.
  await page.keyboard.type("mounts");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/\/home {14}ramfs {10}MemFS\n[^]*\*$/);
  await page.keyboard.type("bash");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/\$ $/);
  // Typing is echoed and commands run in a bash started by hand, too.
  await page.keyboard.type("echo typed in the second bash");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/\$ echo typed in the second bash\ntyped in the second bash\n[^\n]*\$ $/);
});

test("ls / | grep sys", async ({ page }) => {
  await boot(page);
  expect(await sh(page, "ls / | grep sys")).toBe("sys\n");
  expect(await sh(page, "ls /")).toBe("apps  bin  dev  etc  home  host  lib  proc  run  sys  tmp  usr  var\n");
  expect(await sh(page, "cat /sys/version")).toMatch(/^OSSys [0-9.]+(_\d+)?\n$/);
});

test("command substitution and pipelines work in bash", async ({ page }) => {
  // (What the process workers fetch of ptrace's part, ptrace.ts: nothing, until a program that traces is started. ADR 0150.)
  const fetched: string[] = [];
  page.on("request", (r) => { if (/\/ptrace[-.]/.test(r.url())) fetched.push(r.url()); });
  await boot(page);
  expect(await sh(page, 'echo "got: $(cat /etc/motd)"')).toBe("got: Welcome to OSSys.\n");
  expect(await sh(page, "seq 1 2000 | sort -rn | head -n 2 | tr '\\n' ,; echo")).toBe("2000,1999,\n");
  expect(await sh(page, "n=$(ls /bin | wc -l); test $n -gt 100 && echo plenty")).toBe("plenty\n");
  expect(await sh(page, "for f in a b c; do echo $f; done | tac | paste -sd,")).toBe("c,b,a\n");
  // (ptrace on the page, its part loaded for the tracer and for a program traced from its start, and by no program before.)
  expect(fetched).toEqual([]);
  expect(await sh(page, "trace -o /tmp/t true; grep -c '+++ exited with 0 +++' /tmp/t")).toBe("1\n");
  expect(fetched.length).toBeGreaterThan(0);
});

test("bash starts in an empty home that lasts only until the page is reloaded", async ({ page }) => {
  // (Two boots: each may take up to its waits, 50 s, on a loaded machine.)
  test.setTimeout(90_000);
  await boot(page);
  expect(await sh(page, "pwd; ls -A | wc -l")).toMatch(/^\/home\n\s*0\n$/);
  expect(await sh(page, "mkdir -p notes && echo kept-for-now > notes/today.txt && cat notes/today.txt")).toBe("kept-for-now\n");
  await page.reload();
  await boot(page);
  expect(await sh(page, "ls -A | wc -l")).toMatch(/^\s*0\n$/);
  // After the reload a large program of the image still runs (in Chromium compiled with the code the browser kept for it:
  // ADR 0110), and a program changed in place under one name and date runs as what it now is, never as what it was.
  expect(await sh(page, "python3 -c 'print(6*7)'")).toBe("42\n");
  expect(await sh(page, "cp /bin/bash x; touch -d @1 x; ./x -c 'echo one'; cp /bin/python3 x; touch -d @1 x; ./x -c 'print(2)'; rm x")).toBe("one\n2\n");
});

test("Ctrl-C interrupts a running command and bash carries on", async ({ page }) => {
  await boot(page);
  await startSleep(page);
  await page.keyboard.press("Control+c");
  await expect(consoleText(page)).toHaveText(/running\n\^C\n\n?user@ossys:~\$ $/);
  expect(await sh(page, "echo still here; echo $?")).toBe("still here\n0\n");
  // Ctrl-C part-way through typing abandons the line and gives a new prompt.
  // (Once it is on the screen: Ctrl-C throws away typed keys the shell has not read yet, as POSIX's
  // terminals do, and under load bash may still be reading them.)
  await page.keyboard.type("half a line");
  await expect(consoleText(page)).toHaveText(/half a line$/);
  await page.keyboard.press("Control+c");
  await expect(consoleText(page)).toHaveText(/half a line\^C\n\n?user@ossys:~\$ $/);
  expect(await sh(page, "echo ok")).toBe("ok\n");
});

test("job control: Ctrl-Z, bg, fg and jobs", async ({ page }) => {
  await boot(page);
  await startSleep(page);
  await page.keyboard.press("Control+z");
  await expect(consoleText(page)).toHaveText(/\[1\]\+\s+Stopped\s+bash -c 'echo running; exec sleep 100'\nuser@ossys:~\$ $/);
  expect(await sh(page, "jobs")).toMatch(/^\[1\]\+\s+Stopped\s+bash -c 'echo running; exec sleep 100'\n$/);
  expect(await sh(page, "bg")).toMatch(/^\[1\]\+ bash -c 'echo running; exec sleep 100' &\n$/);
  expect(await sh(page, "jobs")).toMatch(/^\[1\]\+\s+Running\s+bash -c 'echo running; exec sleep 100' &\n$/);
  // Bring it to the foreground and end it with Ctrl-C.
  await page.keyboard.type("fg");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/fg\nbash -c 'echo running; exec sleep 100'\n$/);
  await page.keyboard.press("Control+c");
  await expect(consoleText(page)).toHaveText(/\^C\n\n?user@ossys:~\$ $/);
  expect(await sh(page, "jobs; echo none left")).toBe("none left\n");
  // A background job runs alongside the prompt.
  expect(await sh(page, "(sleep 0.3; echo finished > /tmp/bg.txt) & wait; cat /tmp/bg.txt")).toMatch(/^\[1\] \d+\n(\[1\]\+\s+Done[^\n]*\n)?finished\n$/);
});

test("a bash started from bash takes keyboard input and returns to the first on exit", async ({ page }) => {
  await boot(page);
  expect(await sh(page, "export LEVEL=outer")).toBe("");
  expect(await sh(page, "bash")).toBe("");
  expect(await sh(page, "echo in the inner shell: $LEVEL; LEVEL=inner")).toBe("in the inner shell: outer\n");
  expect(await sh(page, "exit")).toBe("exit\n");
  expect(await sh(page, "echo back in the $LEVEL shell")).toBe("back in the outer shell\n");
});

test("bash has line editing: cursor keys, history and completion", async ({ page }) => {
  await boot(page);
  // Edit in the middle of the line: type "echo wrld", go back three, insert the missing letter.
  await page.keyboard.type("echo wrld");
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("o");
  await expect(consoleText(page)).toHaveText(/user@ossys:~\$ echo world$/);
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/user@ossys:~\$ echo world\nworld\nuser@ossys:~\$ $/);

  // Home and End, and deleting backwards and forwards.
  await page.keyboard.type("cho abcX");
  await page.keyboard.press("Home");
  await page.keyboard.type("e");
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+e");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/user@ossys:~\$ echo abc\nabc\nuser@ossys:~\$ $/);

  // History: up twice brings back the first command; down returns to the second.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(consoleText(page)).toHaveText(/user@ossys:~\$ echo world$/);
  await page.keyboard.press("ArrowDown");
  await expect(consoleText(page)).toHaveText(/user@ossys:~\$ echo abc$/);
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/user@ossys:~\$ echo abc\nabc\nuser@ossys:~\$ $/);

  // Completion: a command name, then a file name.
  expect(await sh(page, "touch /tmp/a-rather-long-file-name.txt")).toBe("");
  await page.keyboard.type("ls /tmp/a-rath");
  await page.keyboard.press("Tab");
  await expect(consoleText(page)).toHaveText(/user@ossys:~\$ ls \/tmp\/a-rather-long-file-name\.txt $/);
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/\n\/tmp\/a-rather-long-file-name\.txt\nuser@ossys:~\$ $/);
  await page.keyboard.type("hell"); // "hel" alone could also be the help builtin
  await page.keyboard.press("Tab");
  await expect(consoleText(page)).toHaveText(/user@ossys:~\$ hello $/);
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/Hello from OSSys!\nuser@ossys:~\$ $/);

  // Ctrl-L clears the screen, leaving the prompt; Ctrl-D on an empty line exits.
  await page.keyboard.press("Control+l");
  await expect(consoleText(page)).toHaveText(/^user@ossys:~\$ $/);
  await page.keyboard.press("Control+d");
  await expect(consoleText(page)).toHaveText(/exit\n\nBack in the supervisor/);
});

test("the prompt is user@host:dir$, and a line longer than the terminal edits cleanly", async ({ page }) => {
  await boot(page);
  expect(await sh(page, "echo $HOSTNAME; uname -n; id -un")).toBe("ossys\nossys\nuser\n");
  expect(await sh(page, "mkdir -p /tmp/project && cd /tmp/project", "user@ossys:/tmp/project$ ")).toBe("");
  // bash prints its own colour escapes to the terminal; the text mirror holds only the text.
  await expect(consoleText(page)).toHaveText(/\nuser@ossys:\/tmp\/project\$ $/);
  // Longer than the terminal's width, edited with the cursor keys: the \[ \] markers in PS1
  // keep readline's idea of the cursor right, so the edit lands where it should.
  const long = "a".repeat(150);
  await page.keyboard.type(`echo ${long}b`);
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("Z");
  await page.keyboard.press("Home");
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Delete");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  // The screen wraps the line at the terminal's width; take the wraps out and compare.
  const edited = `${"a".repeat(147)}Zab`;
  await expect.poll(async () => ((await consoleText(page).textContent()) ?? "").replace(/\n(?!user@)/g, "")).toContain(`$ echo ${edited}${edited}\nuser@ossys:/tmp/project$ `);
});

test("sh (dash) shows a plain prompt: it does not understand bash's escapes", async ({ page }) => {
  await boot(page);
  expect(await sh(page, "sh", "$ ")).toBe("");
  expect(await sh(page, "echo hi", "$ ")).toBe("hi\n");
  await page.keyboard.press("Control+d");
  await expect(consoleText(page)).toHaveText(/\n\$\s*\nuser@ossys:~\$ $/);
});

// `python -c "import ossys; print(ossys.lookup('ossys:system/env@1').get('HOME'))"`
// works; a second Python process starts in under 300 ms.
test("Python runs, with the ossys package", async ({ page }) => {
  await boot(page);
  expect(await sh(page, `python -c "import ossys; print(ossys.lookup('ossys:system/env@1').get('HOME'))"`)).toBe("/home\n");
  expect(await sh(page, `python -c "import sys, json; print(json.dumps([sys.version_info[0], sys.platform]))"`)).toBe('[3, "linux"]\n');
  expect(await sh(page, `echo 'print(sum(range(101)))' > sum.py && python sum.py`)).toBe("5050\n");
  expect(await sh(page, `python -c "import subprocess; print(subprocess.run(['ls', '/'], capture_output=True, text=True).stdout.split())"`))
    .toBe("['apps', 'bin', 'dev', 'etc', 'home', 'host', 'lib', 'proc', 'run', 'sys', 'tmp', 'usr', 'var']\n");
  // Pipes work both ways between Python and the shell.
  expect(await sh(page, `seq 1 5 | python -c "import sys; print(sum(int(l) for l in sys.stdin))" | cat -n`)).toMatch(/^\s+1\s+15\n$/);

  // A second (here: fifth) start is fast, because the interpreter is already compiled.
  const before = (await consoleText(page).textContent()) ?? "";
  const started = Date.now();
  await page.keyboard.type(`python -c "print('quick')"`);
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/quick\nuser@ossys:~\$ $/);
  const elapsed = Date.now() - started;
  console.log(`python start to finish, including typing: ${elapsed} ms`);
  expect(before).not.toBe("");
  expect(elapsed).toBeLessThan(3000);
});

test("the interactive Python prompt works on the console", async ({ page }) => {
  await boot(page);
  await page.keyboard.type("python");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/Python 3\.14\.\d+ [^]*>>> $/, { timeout: 30_000 });
  await page.keyboard.type("x = 6 * 7");
  await page.keyboard.press("Enter");
  await page.keyboard.type("print('answer', x)");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/>>> print\('answer', x\)\nanswer 42\n>>> $/, { timeout: 20_000 });
  await page.keyboard.press("Control+d");
  await expect(consoleText(page)).toHaveText(/user@ossys:~\$ $/);
});

test("the Python shell mixes Python, *commands and programs", async ({ page }) => {
  await boot(page);
  await page.keyboard.type("pysh");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/OSSys Python shell \(Python 3\.14\)[^\n]*\n>>> $/, { timeout: 30_000 });
  const py = (line: string) => sh(page, line, ">>> ");
  expect(await py("x = 6 * 7")).toBe("");
  expect(await py("print('python', x)")).toBe("python 42\n");
  expect(await py("*show HOME")).toBe("HOME : /home\n");
  expect(await py("ls / | grep sys")).toBe("sys\n");
  expect(await py("!echo $((x + 1)) from bash")).toBe("1 from bash\n");
  expect(await py("cd /tmp")).toBe("");
  expect(await py("import os; os.getcwd()")).toBe("'/tmp'\n");
  expect(await py("ossys.lookup('ossys:system/env@1').get('USER')")).toBe("'user'\n");
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/>>> exit\nuser@ossys:~\$ $/);
});

test("supervisor gives a Supervisor prompt from bash, and exit returns to bash", async ({ page }) => {
  await boot(page);
  expect(await sh(page, "supervisor", "*")).toMatch(/^OSSys v[0-9.]+(_\d+)? supervisor\n\n$/);
  expect(await sh(page, "rmkill DevFS", "*")).toBe("");
  expect(await sh(page, "modules", "*")).toMatch(/DevFS +[\d.]+ +Unplugged/);
  expect(await sh(page, "rmload devfs", "*")).toBe("");
  // exit goes back to the bash that was running, which sees the change.
  expect(await sh(page, "exit")).toBe("");
  expect(await sh(page, "echo back > /dev/null; echo $?")).toBe("0\n");
  // Leaving bash lands at the first prompt, where exit starts the Supervisor afresh.
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/Back in the supervisor\.[^\n]*\n\*$/);
  expect(await sh(page, "exit", "*")).toMatch(/^\nOSSys v[0-9.]+(_\d+)? supervisor\n\n$/);
});

test("df, stat -f and the mount table report the image, /home and /tmp as they are", async ({ page }) => {
  test.setTimeout(90_000);
  await boot(page);
  expect(await sh(page, "cat /etc/mtab")).toBe("image / httpfs ro,nosuid 0 0\nramfs /home memfs rw,nosuid 0 0\ntmpfs /tmp memfs rw,nosuid 0 0\ntmpfs /var/tmp memfs rw,nosuid 0 0\nrun /run memfs rw,nosuid 0 0\ndevfs /dev devfs rw,nosuid 0 0\nproc /proc proc rw,nosuid 0 0\nhost /host hostfs rw,nosuid 0 0\nopfsfs /var/cache/models opfsfs rw,nosuid 0 0\n");
  const table = await sh(page, "df -TP");
  const rows = new Map(table.trim().split("\n").slice(1).map((l) => [l.trim().split(/\s+/).at(-1)!, l.trim().split(/\s+/)]));
  // (/var/tmp is /tmp's volume again: df lists it once.)
  expect([...rows.keys()].sort()).toEqual(["/", "/home", "/run", "/tmp", "/var/cache/models"]);
  expect(rows.get("/")!.slice(0, 2)).toEqual(["image", "httpfs"]);
  // The image is all used, and has nothing free; the volumes are a gigabyte and 256 MiB.
  expect(rows.get("/")![4]).toBe("0");
  expect(Number(rows.get("/")![3])).toBe(Number(rows.get("/")![2]));
  expect(rows.get("/home")!.slice(2, 5)).toEqual(["1048576", "0", "1048576"]);
  expect(rows.get("/tmp")![2]).toBe("262144");
  expect(rows.get("/run")!.slice(0, 3)).toEqual(["run", "memfs", "16384"]);
  expect(await sh(page, "df -h /home /tmp /bin")).toMatch(/^Filesystem +Size +Used +Avail +Use% +Mounted on\nramfs +1\.0G +0 +1\.0G +0% \/home\ntmpfs +256M +[\d.]+K? +\S+ +\d+% \/tmp\nimage +\d+\S* +\d+\S* +0 +100% \/\n$/);
  expect(await sh(page, "stat -f -c '%T %S %l' /home /bin")).toBe("tmpfs 4096 255\nUNKNOWN (0x48544653) 4096 255\n");
  // The image's files are dated when it was built (manifest.json's `built`), its directories 1970 (ADR 0104).
  const built = ((await (await page.request.get("/img/manifest.json")).json()) as { built?: number }).built ?? 0;
  expect(await sh(page, "stat -c '%Y %F' /etc/motd /bin")).toBe(`${built} regular file\n0 directory\n`);
  expect(await sh(page, "head -c 3000000 /dev/zero > /home/z; df -P /home | tail -n 1 | tr -s ' ' | cut -d' ' -f3; rm /home/z")).toBe("2932\n");
  const devs = (await sh(page, "stat -c %d / /home /tmp /dev /run /var/tmp")).trim().split("\n");
  expect(new Set(devs).size).toBe(5);
  expect(devs[5]).toBe(devs[2]);
  expect(await sh(page, "/bin/python -c 'import os, shutil; print(shutil.disk_usage(\"/home\").total, os.statvfs(\"/bin\").f_flag & os.ST_RDONLY)' 2>&1 | tail -n 1")).toBe("1073741824 1\n");
});

test("/proc shows the system's own state: uptime, the process itself, the mounts, and df reads them", async ({ page }) => {
  test.setTimeout(90_000);
  await boot(page);
  expect(await sh(page, "cat /proc/uptime")).toMatch(/^\d+\.\d\d \d+\.\d\d\n$/);
  expect(await sh(page, "cat /proc/loadavg")).toMatch(/^\d+\.\d\d \d+\.\d\d \d+\.\d\d \d+\/\d+ \d+\n$/);
  const ls = await sh(page, "echo $$; ls /proc");
  const [shell, ...names] = ls.trim().split(/\s+/);
  expect(names).toEqual(expect.arrayContaining([shell, "self", "uptime", "meminfo", "stat"]));
  // cat's own stat: its name, and its parent (the shell). `readlink /proc/self` is the reader's pid.
  const stat = await sh(page, "cat /proc/self/stat");
  expect(stat).toMatch(new RegExp(`^\\d+ \\(cat\\) [RS] ${shell} `));
  expect(await sh(page, "wc -w < /proc/self/stat")).toBe("52\n");
  expect(await sh(page, "cat /proc/$$/cmdline | tr '\\0' ' '; echo")).toMatch(/^\/bin\/bash\s*\n$/);
  expect(await sh(page, "grep MemTotal /proc/meminfo")).toBe("MemTotal:       1048576 kB\n");
  // The mounts, with the device numbers stat gives; df takes its table from them.
  const info = (await sh(page, "cat /proc/self/mountinfo")).trim().split("\n").map((l) => l.split(" "));
  expect(info.map((l) => l[4])).toEqual(["/", "/home", "/tmp", "/var/tmp", "/run", "/dev", "/proc", "/host", "/var/cache/models"]);
  expect(info.map((l) => l.slice(7, 9).join(" "))).toEqual(["httpfs image", "memfs ramfs", "memfs tmpfs", "memfs tmpfs", "memfs run", "devfs devfs", "proc proc", "hostfs host", expect.stringMatching(/^opfsfs /)]);
  // (The last is loaded when something first looks in it, and has its number from then on.)
  const devs = (await sh(page, "stat -c %d / /home /tmp /var/tmp /run /dev /proc /host")).trim().split("\n");
  expect(info.slice(0, -1).map((l) => l[2]!.split(":")[1])).toEqual(devs);
  expect(await sh(page, "cat /proc/mounts")).toBe(await sh(page, "cat /etc/mtab"));
  const rows = (await sh(page, "df -TP")).trim().split("\n").slice(1).map((l) => l.trim().split(/\s+/));
  expect(rows.map((r) => r.at(-1)).sort()).toEqual(["/", "/home", "/run", "/tmp", "/var/cache/models"]);
  expect(await sh(page, "stat -f -c %T /proc")).toBe("proc\n");
  // Python and the C test see the same.
  expect(await sh(page, "/bin/python -c 'import os; print(os.cpu_count() >= 1, os.readlink(\"/proc/self/exe\"), sorted(os.listdir(\"/proc/self/fd\"))[:3])'")).toBe("True /bin/python ['0', '1', '2']\n");
  expect(await sh(page, "/bin/posix/procfstest")).toMatch(/procfstest: all passed\n$/);
});

test("a spare process worker is made once the page has been shown, and the next program runs in it", async ({ page }) => {
  await boot(page);
  // The boot marks, the kernel worker's among them, on the page's timeline.
  const marks = () => page.evaluate(async () => {
    await (window as unknown as { __ossysMarks(): Promise<void> }).__ossysMarks();
    return Object.fromEntries(performance.getEntriesByType("mark").map((m) => [m.name, m.startTime])) as Record<string, number>;
  });
  await expect.poll(async () => (await marks())["ossys:spare process worker"] ?? 0).toBeGreaterThan(0);
  // A fork, an exec, a pipe and an exit status, each in a worker that was made before it was wanted.
  expect(await sh(page, "echo $(echo ok | cat); sh -c 'exit 7'; echo $?")).toBe("ok\n7\n");
  const at = await marks();
  // Boot waited for none of it: the first was made after the page said it had shown its first screen.
  expect(at["ossys:page shown"]).toBeLessThan(at["ossys:spare process worker"]!);
  expect(at["ossys:spare process worker"]).toBeLessThan(at["ossys:spare process worker taken"]!);
});

test("multiprocessing's Value and Array are shared, also with a process started before they were made and after the buffer grew", async ({ page }) => {
  await boot(page);
  // The buffer processes share comes in every process worker's start message: the forkserver started
  // before the large array was made (which grows the buffer) still reaches it, by its token, and so does a fork child.
  const lines = [
    "import multiprocessing as mp",
    "def f(v, a, big):",
    "    with v.get_lock(): v.value += 1",
    "    a[1] = 9",
    "    if big is not None: big[-1] += 7",
    "if __name__ == '__main__':",
    "    ctx = mp.get_context('forkserver'); v, a = ctx.Value('i', 0), ctx.Array('i', 3)",
    "    p = ctx.Process(target=f, args=(v, a, None)); p.start(); p.join()",
    "    big = ctx.RawArray('b', 300000)",
    "    p = ctx.Process(target=f, args=(v, a, big)); p.start(); p.join()",
    "    q = mp.get_context('fork').Process(target=f, args=(v, a, big)); q.start(); q.join()",
    "    print(v.value, a[:], big[-1])",
  ];
  // (A long line, which the screen wraps: what it printed is looked for at the end.)
  await page.keyboard.type(`printf '%s\\n' ${lines.map((l) => `"${l}"`).join(" ")} > mp.py && python mp.py`);
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/\n3 \[0, 9, 0\] 14\nuser@ossys:~\$ $/, { timeout: 30_000 });
});

test("a killed process does no more: one that was computing writes nothing to a shared region after the kill, and one asleep there is not woken", async ({ page }) => {
  await boot(page);
  // Chromium lets a worker that never returns to its event loop run on for two seconds after terminate(): the kernel
  // marks its call buffer, and the worker stops itself at its next wait or shared access (ring.ts, ENDED).
  const lines = [
    "import os, time",
    "from ossys.shared import Region",
    "r = Region(16)",
    "def child(asleep):",
    "    pid = os.fork()",
    "    if pid: return pid",
    "    while asleep and r.load(8) == 0: r.wait(8, 0)",
    "    while True: r.add(0 if asleep else 4, 1)",
    "pids = [child(True), child(False)]",
    "time.sleep(0.3)",
    "for p in pids: os.kill(p, 9); os.waitpid(p, 0)",
    "r.store(8, 1); r.wake(8); time.sleep(0.05); was = (r.load(0), r.load(4))",
    "time.sleep(0.5); print(was[0], was[1] > 0, (r.load(0), r.load(4)) == was)",
  ];
  await page.keyboard.type(`printf '%s\\n' ${lines.map((l) => `"${l}"`).join(" ")} > kill.py && python kill.py`);
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(/\n0 True True\nuser@ossys:~\$ $/, { timeout: 30_000 });
});

test("a C++ program with exceptions runs: thrown and caught across frames, destructors run, after a fork", async ({ page }) => {
  await boot(page);
  // The exceptions test of the C++ runtime (toolchains/ports/libcxx/test/except.cpp), as the
  // whole-stack tests run it in Node: here it is the browser's own engine that does the unwinding.
  expect(await sh(page, "/bin/posix/cxxtest")).toBe(readFileSync(new URL("../../toolchains/ports/libcxx/test/except.out", import.meta.url), "utf8"));
  // The limit: fork where a handler is open ends the program, which says why.
  // (A long line: compared without its spaces and line ends, wherever the screen wrapped it.)
  expect((await sh(page, "/bin/posix/cxxtest limit; echo status $?")).replace(/\s/g, "")).toMatch(/forkinahandler:.*forkwascalledwhereaC\+\+exceptionhandlerisopen.*notsupportedstatus134$/);
});

test("posix_spawn is the kernel's: system and popen from awk, and uname says the kernel's version", async ({ page }) => {
  // (A boot and three commands, one of them starting Python: more than the default on a loaded machine.)
  test.setTimeout(90_000);
  await boot(page);
  // awk's system() and its pipes are libc's system and popen, which stand on posix_spawn.
  expect(await sh(page, `awk 'BEGIN { system("echo from system"); "echo from a pipe" | getline x; print x; print "to a pipe" | "cat" }'`)).toBe("from system\nfrom a pipe\nto a pipe\n");
  expect(await sh(page, "/bin/python -c 'import os; print(os.system(\"exit 3\") >> 8, os.popen(\"echo popen\").read().strip())'")).toBe("3 popen\n");
  // `uname -r` is the Kernel module's version, as /proc/version has it.
  expect(await sh(page, "uname -r | grep -c \"^$(cut -d' ' -f3 /proc/version)$\"; uname -sm")).toBe("1\nossys wasm32\n");
});
