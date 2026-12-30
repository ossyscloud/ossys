import { expect, test, type Locator, type Page } from "@playwright/test";
import { pickFrom, toFront } from "./shell";

// !Git: git gui and gitk as OSSys windows, driving the real git (packages/apps/Programming/!Git). Repositories are made in a
// Terminal, then looked at and changed through !Git; remotes are local bare repositories. The last part is a hostile
// repository: names and messages that would run code if they were ever taken for HTML.

test.use({ actionTimeout: 20_000 });

const SHOTS = process.env.GITAPP_SHOTS;
const textOf = (win: Locator) => win.locator(".window-text");
const titled = (page: Page, kind: string, title: RegExp) => page.locator(`.window[data-kind="${kind}"]`).filter({ has: page.locator(".title", { hasText: title }) });
const repoWindow = (page: Page, name = "proj") => titled(page, "document", new RegExp(`^${name} — Git$`));
const historyWindow = (page: Page, name = "proj") => titled(page, "document", new RegExp(`^History — ${name}$`));
const commitWindow = (page: Page) => titled(page, "document", /^Commit [0-9a-f]{7} — /);
const status = (win: Locator) => win.locator(":scope > .status");
const button = (win: Locator, name: string) => win.locator(`.toolbar button[data-name="${name}"]`);
const reader = (win: Locator) => win.frameLocator("iframe.reader");

async function boot(page: Page, options: [string, string][] = []) {
  if (options.length) await page.addInitScript((o) => { localStorage.setItem("ossys-options", JSON.stringify(o)); }, options);
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 20_000 });
}

/** Runs a command in a Terminal window (opened on first use), returning what it printed. */
async function sh(page: Page, line: string): Promise<string> {
  const terminals = () => page.locator('.window[data-kind="terminal"]').filter({ has: page.locator(".title", { hasText: /^Terminal$/ }) });
  let term = terminals().first();
  if ((await term.count()) === 0) {
    await page.locator('#iconbar .icon[data-icon-name="Terminal"]').click();
    term = terminals().first();
    await expect(textOf(term)).toHaveText(/\$ $/, { timeout: 20_000 });
  }
  await toFront(term);
  const mark = `@@${Math.floor(Math.random() * 1e6)}@@`;
  await page.keyboard.insertText(`printf '%s%s\\n' '${mark.slice(0, 3)}' '${mark.slice(3)}'; ${line}`);
  await page.keyboard.press("Enter");
  await expect(async () => {
    const now = (await textOf(term).textContent()) ?? "";
    expect(now).toContain(`${mark}\n`);
    expect(now).toMatch(/\$ $/);
  }).toPass({ timeout: 60_000 });
  const now = (await textOf(term).textContent()) ?? "";
  return now.slice(now.lastIndexOf(`${mark}\n`) + mark.length + 1, now.lastIndexOf("\n") + 1);
}

/** A repository /home/proj with two commits, an unstaged change in a.txt and an untracked file. No identity is configured
 * (the commits are made with -c): the first commit through !Git must ask for one. */
const MAKE = `cd /home && git init -q proj && cd proj && c() { git -c user.name=Tester -c user.email=t@example.com "$@"; }
&& printf 'one\\ntwo\\nthree\\n' > a.txt && printf 'b1\\n' > b.txt && git add -A && c commit -qm first
&& printf 'one\\nTWO\\nthree\\nfour\\n' > a.txt && c commit -qam second`.replace(/\n/g, " ");
const DIRTY = "printf 'one\\nTWO changed\\nthree\\nfour\\nfive\\n' > a.txt && printf 'new\\n' > new.txt";

async function makeRepo(page: Page, then = DIRTY) {
  expect(await sh(page, `${MAKE} && ${then} && echo made`)).toBe("made\n");
}

/** Opens /home/<name> in !Git with /bin/gitgui, from the Terminal. */
async function openGit(page: Page, name = "proj"): Promise<Locator> {
  await sh(page, `cd /home/${name} && gitgui &`);
  const win = repoWindow(page, name);
  await expect(win).toBeVisible({ timeout: 60_000 });
  await expect(status(win)).toContainText("On branch", { timeout: 30_000 });
  return win;
}

const front = (win: Locator) => win.dispatchEvent("pointerdown");
/** Presses a toolbar button (after bringing the window to the front: the Terminal may be over it). */
async function tool(win: Locator, name: string) {
  await front(win);
  await button(win, name).click();
}
/** Chooses from a window's menu (pressed on its toolbar), by the path of entries. */
async function choose(page: Page, win: Locator, ...path: string[]) {
  await front(win);
  await win.locator(".toolbar button").first().click({ button: "right" });
  await pick(page, path);
}
async function pick(page: Page, path: string[]) {
  // (Submenus of other entries hold entries with the same text, hidden: the visible one.)
  const entry = (text: string) => page.locator(`.menu .entry[data-text="${text}"]`).locator("visible=true").first();
  for (const step of path.slice(0, -1)) await entry(step).hover();
  await entry(path.at(-1)!).click();
}
const link = (win: Locator, text: string | RegExp) => reader(win).locator("a[data-href]", { hasText: text });
/** Presses the first link with this text, after bringing its window to the front. */
async function press(win: Locator, text: string | RegExp) {
  await front(win);
  await link(win, text).first().click();
}
const box = (page: Page, title: RegExp) => titled(page, "box", title);
const form = (page: Page, title: RegExp) => titled(page, "form", title);
const said = (page: Page) => box(page, /^Message from Git$/);
const headings = (win: Locator) => reader(win).locator("h3:not(#diff)");

/** Answers the "Who are you?" form. */
async function identify(page: Page) {
  const f = form(page, /^Who are you\?$/);
  await expect(f).toBeVisible();
  await f.locator('input[data-name="name"]').fill("Tester");
  await f.locator('input[data-name="email"]').fill("t@example.com");
  await f.locator('button[data-name="ok"]').click();
  await expect(f).toHaveCount(0);
}

test("the repository window lists changes, shows a diff, stages and unstages, whole files and hunks", async ({ page }) => {
  test.setTimeout(240_000);
  await boot(page);
  await makeRepo(page);
  const win = await openGit(page);
  await expect(page.locator('#iconbar .icon[data-icon-name="Git"]')).toBeVisible();
  await expect(win.locator(".toolbar button")).toHaveText(["Rescan", "Stage all", "Commit", "Fetch", "Pull", "Push", "History"]);
  await expect(win.locator('.toolbar select[data-name="branch"]')).toHaveValue("main");
  await expect(headings(win)).toHaveText(["Unstaged changes (1)", "Untracked files (1)"]);
  await press(win, "a.txt");
  await expect(reader(win).locator("h3#diff")).toHaveText("Diff of a.txt (unstaged)");
  // Added and removed lines are present and look different: green and red backgrounds, from the frame's own style sheet.
  const added = reader(win).locator("pre ins"), removed = reader(win).locator("pre del");
  await expect(added).toHaveText(["+TWO changed", "+five"]);
  await expect(removed).toHaveText(["-TWO"]);
  const colours = async (l: Locator) => l.first().evaluate((e) => { const c = getComputedStyle(e); return { bg: c.backgroundColor, display: c.display, decoration: c.textDecorationLine }; });
  const [plus, minus] = [await colours(added), await colours(removed)];
  expect(plus.bg).not.toBe(minus.bg);
  expect(plus).toMatchObject({ display: "block", decoration: "none" });
  expect(plus.bg).toBe("rgb(211, 241, 211)");
  expect(minus.bg).toBe("rgb(248, 212, 212)");
  await expect(reader(win).locator("pre mark")).toContainText("@@ -1,4 +1,5 @@");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/changes-${test.info().project.name}.png` });
  // Stage the file: it moves to Staged.
  await press(win, "[stage]");
  await expect(headings(win)).toHaveText(["Staged changes (1)", "Untracked files (1)"]);
  await expect(status(win)).toContainText("Staged 1 file");
  expect(await sh(page, "git status --short")).toBe("M  a.txt\n?? new.txt\n");
  await press(win, "[unstage]");
  await expect(headings(win)).toHaveText(["Unstaged changes (1)", "Untracked files (1)"]);
  expect(await sh(page, "git status --short")).toBe(" M a.txt\n?? new.txt\n");
  // An untracked file shows as an added file.
  await press(win, "new.txt");
  await expect(reader(win).locator("pre ins")).toHaveText(["+new"]);
  // Hunks: a file changed at both ends has two; the first is staged alone, then unstaged again.
  await sh(page, "seq 1 40 > /home/proj/h.txt && cd /home/proj && git add h.txt && c commit -qm nums && for i in $(seq 1 40); do case $i in 2) echo two;; 39) echo thirty-nine;; *) echo $i;; esac; done > h.txt");
  await tool(win, "rescan");
  await press(win, /^h\.txt$/);
  await expect(link(win, "[stage hunk]")).toHaveCount(2);
  await link(win, "[stage hunk]").first().click();
  await expect(status(win)).toContainText("Staged a hunk");
  expect(await sh(page, "git diff --cached | grep '^[+-][^+-]'; echo --; git diff -- h.txt | grep '^[+-][^+-]'")).toBe("-2\n+two\n--\n-39\n+thirty-nine\n");
  await expect(reader(win).locator("h3#diff")).toHaveText("Diff of h.txt (unstaged)");
  // (The file is now in both lists: the staged one is the last.)
  await front(win);
  await link(win, /^h\.txt$/).last().click();
  await expect(reader(win).locator("h3#diff")).toHaveText("Diff of h.txt (staged)");
  await expect(link(win, "[unstage hunk]")).toHaveCount(1);
  await link(win, "[unstage hunk]").click();
  await expect(status(win)).toContainText("Unstaged a hunk");
  expect(await sh(page, "git diff --cached --stat | wc -l")).toBe("0\n");
});

test("committing asks who you are once, then a message window commits, with sign-off and amend", async ({ page }) => {
  test.setTimeout(240_000);
  await boot(page);
  await makeRepo(page);
  const win = await openGit(page);
  // Nothing staged: a message says so.
  await tool(win, "commit");
  await expect(said(page).locator("p")).toContainText("Nothing is staged");
  await said(page).locator("button", { hasText: "OK" }).click();
  await tool(win, "stage-all");
  await expect(headings(win)).toHaveText(["Staged changes (2)"]);
  await tool(win, "commit");
  await identify(page);
  // (Seen first: opening, it would come over the Terminal as that is clicked.)
  const message = titled(page, "text", /^Commit message — proj$/);
  await expect(message).toBeVisible();
  expect(await sh(page, "git config --global user.name; git config --global user.email")).toBe("Tester\nt@example.com\n");
  await expect(message.locator(".toolbar button")).toHaveText(["Cancel", "Commit"]);
  // An empty message is refused.
  await tool(message, "commit");
  await expect(said(page).locator("p")).toContainText("Type a message");
  await said(page).locator("button", { hasText: "OK" }).click();
  await message.locator("textarea").fill("Third commit\n\nWith a body.");
  await message.locator('.toolbar input[data-name="signoff"]').check();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/commit-box-${test.info().project.name}.png` });
  await tool(message, "commit");
  await expect(message).toHaveCount(0);
  await expect(status(win)).toContainText("Committed");
  await expect(reader(win).locator("p").first()).toContainText("working tree is clean");
  expect(await sh(page, "git log -1 --format=%B")).toBe("Third commit\n\nWith a body.\n\nSigned-off-by: Tester <t@example.com>\n\n");
  // Amend: the last message is put in the window to change.
  await sh(page, "echo more >> /home/proj/b.txt");
  await tool(win, "rescan");
  await press(win, "[stage]");
  await choose(page, win, "Changes", "Amend last commit...");
  await expect(message).toBeVisible();
  await expect(message.locator("textarea")).toHaveValue(/^Third commit\n\nWith a body\./);
  await expect(message.locator('.toolbar input[data-name="amend"]')).toBeChecked();
  await message.locator("textarea").fill("Third commit, amended");
  await tool(message, "commit");
  await expect(message).toHaveCount(0);
  expect(await sh(page, "git log --format=%s | tr '\\n' ,; git show --stat --format= | tail -n 1")).toBe("Third commit, amended,second,first, 3 files changed, 4 insertions(+), 1 deletion(-)\n");
});

test("history shows the graph and a commit's diff; the commit menu tags and resets, saying what a hard reset loses", async ({ page }) => {
  test.setTimeout(240_000);
  await boot(page);
  await makeRepo(page);
  const win = await openGit(page);
  await tool(win, "history");
  const history = historyWindow(page);
  await expect(history).toBeVisible();
  await expect(reader(history).locator("h2")).toHaveText("History: 2 commits");
  await expect(reader(history).locator("pre")).toContainText("[HEAD -> main]");
  await expect(reader(history).locator("pre")).toContainText("Tester, ");
  await expect(link(history, /^[0-9a-f]{7}$/)).toHaveCount(2);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/history-${test.info().project.name}.png` });
  // A commit shows its message, files and diff, in a window of its own.
  await front(history);
  await reader(history).locator("pre a").first().click();
  const commit = commitWindow(page);
  await expect(commit).toBeVisible();
  await expect(reader(commit).locator("pre").first()).toHaveText("second");
  await expect(reader(commit).locator("h3")).toHaveText(["Files changed", "Changes"]);
  await expect(reader(commit).locator("pre ins")).toHaveText(["+TWO", "+four"]);
  await expect(reader(commit).locator("pre del")).toHaveText(["-two"]);
  await expect(commit.locator(".toolbar button")).toHaveText(["Check out", "Branch...", "Tag...", "Cherry-pick", "Revert"]);
  // Filtering by message, and Find.
  await front(history);
  await history.locator('.toolbar input[data-name="filter"]').fill("first");
  await history.locator('.toolbar input[data-name="filter"]').press("Enter");
  await expect(reader(history).locator("h2")).toHaveText("History: 1 commit matching 'first'");
  await history.locator('.toolbar input[data-name="filter"]').fill("");
  await tool(history, "refresh");
  await expect(reader(history).locator("h2")).toHaveText("History: 2 commits");
  await choose(page, history, "Find...");
  const find = form(page, /^Find$/);
  await expect(find).toBeVisible();
  await find.locator('input[data-name="text"]').fill("zzzz");
  await find.locator('button[data-name="next"]').click();
  await expect(said(page).locator("p")).toHaveText("'zzzz' was not found.");
  await said(page).locator("button", { hasText: "OK" }).click();
  await find.locator("button", { hasText: "" }).first().waitFor();
  await find.locator(".titlebar .close, [data-action=close]").first().click().catch(() => {});
  // The menu button on a commit: Tag...
  const old = reader(history).locator("pre a").nth(1);
  await front(history);
  await old.click({ button: "right" });
  await page.locator('.menu .entry[data-text="Tag..."]').click();
  const tag = box(page, /^Tag [0-9a-f]{7}$/);
  await tag.locator("input").fill("v0");
  await tag.locator("button", { hasText: "Tag" }).last().click();
  await expect(status(win)).toContainText("Tagged");
  expect(await sh(page, "git tag; git rev-parse v0 | cut -c1-7; git rev-parse HEAD~1 | cut -c1-7")).toMatch(/^v0\n([0-9a-f]{7})\n\1\n$/);
  // A hard reset to the first commit says what it will lose; Cancel loses nothing.
  await front(history);
  await old.click({ button: "right" });
  await pick(page, ["Reset current branch to here", "Hard (discards changes to files)"]);
  const sure = box(page, /^Hard reset to [0-9a-f]{7}\?$/);
  await expect(sure.locator("p")).toContainText("1 uncommitted change (a.txt)");
  await expect(sure.locator("p")).toContainText("1 commit that is no longer on the branch");
  await expect(sure.locator("p")).toContainText("Untracked files are kept");
  await expect(sure.locator(".buttons button")).toHaveText(["Cancel", "Reset hard"]);
  await sure.locator("button", { hasText: "Cancel" }).click();
  expect(await sh(page, "git log --oneline | wc -l; git status --short")).toBe("2\n M a.txt\n?? new.txt\n");
  await front(history);
  await old.click({ button: "right" });
  await pick(page, ["Reset current branch to here", "Hard (discards changes to files)"]);
  await box(page, /^Hard reset to/).locator("button", { hasText: "Reset hard" }).click();
  await expect(status(win)).toContainText("Reset (hard)");
  expect(await sh(page, "git log --oneline | wc -l; git status --short; cat a.txt | wc -l")).toBe("1\n?? new.txt\n3\n");
});

/** Leaves the repository as MAKE made it: clean, so that branches can be switched. */
const CLEAN = "true";

test("branches: create, switch from the toolbar, rename, delete (warning when unmerged); merging a conflict, editing it, marking it resolved, committing", async ({ page }) => {
  test.setTimeout(300_000);
  await boot(page);
  await makeRepo(page, CLEAN);
  const win = await openGit(page);
  const branches = win.locator('.toolbar select[data-name="branch"]');
  await choose(page, win, "Branch", "New branch...");
  const create = box(page, /^New branch$/);
  await create.locator("input").fill("feature");
  await create.locator("button", { hasText: "Create" }).click();
  await expect(branches).toHaveValue("feature");
  await expect(status(win)).toContainText("On branch feature");
  expect(await sh(page, "git branch --show-current")).toBe("feature\n");
  // A conflicting change on each branch, then back on main from the toolbar.
  await sh(page, "cd /home/proj && printf 'one\\nFEATURE\\nthree\\nfour\\n' > a.txt && c commit -qam feat && git branch wip && c switch -q wip && echo w > w.txt && git add w.txt && c commit -qm wip-work && c switch -q main && printf 'one\\nMAIN\\nthree\\nfour\\n' > a.txt && c commit -qam mainside");
  await front(win);
  await tool(win, "rescan");
  await expect(branches).toHaveValue("main");
  await pickFrom(branches, "feature");
  await expect(status(win)).toContainText("On branch feature");
  await pickFrom(branches, "main");
  await expect(status(win)).toContainText("On branch main");
  // Merge feature into main: identity is asked first, then the merge runs and stops on the conflict.
  await choose(page, win, "Branch", "Merge", "feature");
  await identify(page);
  await expect(headings(win)).toHaveText(["Conflicts (1)"], { timeout: 30_000 });
  await expect(status(win)).toContainText("stopped: 1 file in conflict");
  await expect(status(win)).toContainText("merging");
  await expect(reader(win).locator("p").first()).toContainText("A merge is in progress");
  // Committing is refused until the file is resolved.
  await tool(win, "commit");
  await expect(said(page).locator("p")).toContainText("still in conflict");
  await said(page).locator("button", { hasText: "OK" }).click();
  // The conflicted file's diff, and Edit opens it in !Edit.
  await press(win, /^a\.txt$/);
  await expect(reader(win).locator("pre")).toContainText("<<<<<<<");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/conflict-${test.info().project.name}.png` });
  await press(win, "[edit]");
  const editor = titled(page, "text", /a\.txt/);
  await expect(editor).toBeVisible({ timeout: 60_000 });
  await expect(editor.locator("textarea")).toHaveValue(/<<<<<<< HEAD\nMAIN\n=======\nFEATURE\n>>>>>>> feature/);
  // Resolved from the Terminal, then Mark resolved stages it.
  await sh(page, "printf 'one\\nBOTH\\nthree\\nfour\\n' > /home/proj/a.txt");
  await press(win, "[mark resolved]");
  await expect(headings(win)).toHaveText(["Staged changes (1)"]);
  await tool(win, "commit");
  const message = titled(page, "text", /^Commit message — proj$/);
  await expect(message.locator("textarea")).toHaveValue(/^Merge branch 'feature'/);
  await tool(message, "commit");
  await expect(message).toHaveCount(0);
  expect(await sh(page, "git log -1 --format=%s; git rev-list --parents -1 HEAD | wc -w; cat a.txt | tr '\\n' ,; echo")).toBe("Merge branch 'feature'\n3\none,BOTH,three,four,\n");
  // Delete: a merged branch goes at once; an unmerged one asks first, naming the problem.
  await choose(page, win, "Branch", "Delete", "feature");
  await expect(status(win)).toContainText("Deleted feature");
  await choose(page, win, "Branch", "Delete", "wip");
  const warn = box(page, /^Delete wip\?$/);
  await expect(warn.locator("p")).toContainText("not merged");
  await expect(warn.locator(".buttons button")).toHaveText(["Cancel", "Delete anyway"]);
  await warn.locator("button", { hasText: "Cancel" }).click();
  expect(await sh(page, "git branch | tr -d ' \\n'; echo")).toBe("*mainwip\n");
  await choose(page, win, "Branch", "Delete", "wip");
  await box(page, /^Delete wip\?$/).locator("button", { hasText: "Delete anyway" }).click();
  await expect(status(win)).toContainText("Deleted wip");
  // Rename the current branch.
  await choose(page, win, "Branch", "Rename branch...");
  const rename = box(page, /^Rename branch$/);
  await expect(rename.locator("input")).toHaveValue("main");
  await rename.locator("input").fill("trunk");
  await rename.locator("button", { hasText: "Rename" }).click();
  await expect(branches).toHaveValue("trunk");
  expect(await sh(page, "git branch --show-current")).toBe("trunk\n");
});

test("side by side: a changed line beside its change with the changed part marked, added lines one-sided, hostile text and names as text, and back to one column", async ({ page }) => {
  test.setTimeout(240_000);
  const seen = watch(page);
  await boot(page);
  seen.url = page.url();
  const NAME = "<img src=x onerror=alert(1)>.txt";
  await makeRepo(page, `printf 'one\\nTWO changed\\nthree\\nfour\\nfive\\n<img src=x onerror=top.pwned=1>\\n' > a.txt && printf 'x\\n' > '${NAME}'`);
  const win = await openGit(page);
  await press(win, "a.txt");
  await expect(reader(win).locator("pre ins")).toHaveText(["+TWO changed", "+five", "+<img src=x onerror=top.pwned=1>"]);
  await press(win, "[side by side]");
  const cell = (n: number) => reader(win).locator(`table td:nth-child(${n}) pre`);
  await expect(reader(win).locator("table th")).toHaveText(["a/a.txt", "b/a.txt"]);
  // Old on the left and new on the right, each line with its number; the changed part of the pair is marked.
  await expect(cell(1).locator("del")).toHaveText(["  2  TWO"]);
  await expect(cell(2).locator("ins")).toHaveText(["  2  TWO changed", "  5  five", "  6  <img src=x onerror=top.pwned=1>"]);
  await expect(cell(2).locator("ins b")).toHaveText([" changed"]);
  await expect(cell(1).locator("mark")).toHaveText("@@ -1,4 @@");
  // The two sides have the same lines, so a line sits beside its change; the added lines have nothing on the left.
  const top = (l: Locator) => l.evaluate((e) => Math.round(e.getBoundingClientRect().top));
  expect(await top(cell(1).locator("del"))).toBe(await top(cell(2).locator("ins").first()));
  await expect(cell(1).locator("del")).toHaveCount(1);
  // The sides are of one width, each scrolling by itself, and the changed part has a colour of its own (document.ts).
  const width = (l: Locator) => l.evaluate((e) => Math.round(e.getBoundingClientRect().width));
  expect(Math.abs(await width(cell(1)) - await width(cell(2)))).toBeLessThan(2);
  await expect(cell(2).locator("ins u")).toHaveCSS("background-color", "rgb(150, 221, 150)");
  const height = (l: Locator) => l.evaluate((e) => e.getBoundingClientRect().height);
  expect(await top(cell(1))).toBe(await top(cell(2)));
  expect(await height(cell(1))).toBe(await height(cell(2)));
  // (Seven lines each: the hunk's header, four lines of the old file and six of the new, with two blank on the left.)
  expect(Math.round((await height(cell(2)) - 16) / await height(cell(2).locator("ins").first()))).toBe(7);
  expect(await reader(win).locator("body").evaluate((b) => b.querySelectorAll("img, script, [onerror], [style], [class]").length)).toBe(0);
  // An untracked file has one column, and its name is text.
  await press(win, NAME);
  await expect(reader(win).locator("table th")).toHaveText([`b/${NAME}`]);
  await expect(reader(win).locator("table pre ins")).toHaveText(["  1  x"]);
  expect(await reader(win).locator("body").evaluate((b) => b.querySelectorAll("img, script").length)).toBe(0);
  // A commit is shown the same way (the choice is the application's, and is kept: the stored option).
  await tool(win, "history");
  await front(historyWindow(page));
  await reader(historyWindow(page)).locator("pre a").first().click();
  const commit = commitWindow(page);
  await expect(reader(commit).locator("table td:nth-child(1) pre del")).toHaveText(["  2  two"]);
  await expect(reader(commit).locator("table td:nth-child(2) pre ins")).toHaveText(["  2  TWO", "  4  four"]);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("ossys-options") ?? "")).toContain('"git.diff","side"');
  // More context is asked of git; then back to one column, in both windows.
  await press(win, "[more context]");
  await expect(link(win, "[more context]")).toHaveCount(1);
  await expect(reader(win).locator("table pre ins")).toHaveText(["  1  x"]);
  await press(win, "[one column]");
  await expect(reader(win).locator("table")).toHaveCount(0);
  await expect(reader(win).locator("pre ins")).toHaveText(["+x"]);
  await expect(reader(commit).locator("pre ins")).toHaveText(["+TWO", "+four"]);
  await expect(link(win, "[side by side]")).toHaveCount(1);
  await nothingRan(page, seen);
});

test("a file in conflict: ours beside theirs, a side chosen for each conflict, Save refused until all are chosen, then the file written and marked resolved", async ({ page }) => {
  test.setTimeout(240_000);
  await boot(page);
  await makeRepo(page, CLEAN);
  await sh(page, "cd /home/proj && seq 1 12 > m.txt && git add m.txt && c commit -qm nums && c switch -qc feature && sed -i 's/^2$/FEAT2/; s/^10$/FEAT10/' m.txt && c commit -qam feat"
    + " && c switch -q main && sed -i 's/^2$/MAIN2/; s/^10$/MAIN10/' m.txt && c commit -qam mainside; c merge feature; true");
  const win = await openGit(page);
  await expect(headings(win)).toHaveText(["Conflicts (1)"]);
  await press(win, "[resolve]");
  const merge = titled(page, "document", /^Conflicts in m\.txt — proj$/);
  await expect(merge.locator(".toolbar button")).toHaveText(["All ours", "All theirs", "Open in Edit", "Save"]);
  await expect(reader(merge).locator("table th")).toHaveText(["Ours: HEAD", "Theirs: feature"]);
  await expect(reader(merge).locator("td[id]")).toHaveText([/^Conflict 1 of 2: .*not chosen yet/, /^Conflict 2 of 2: .*not chosen yet/]);
  await expect(reader(merge).locator("td:not([colspan]):nth-child(1) pre mark")).toHaveText(["  2  MAIN2", " 10  MAIN10"]);
  await expect(reader(merge).locator("td:nth-child(2) pre mark")).toHaveText(["  2  FEAT2", " 10  FEAT10"]);
  await expect(reader(merge).locator("td[colspan] pre")).toHaveText(["  1   1  1\n", "  3   3  3\n  4   4  4\n  5   5  5\n  6   6  6\n  7   7  7\n  8   8  8\n  9   9  9\n", " 11  11  11\n 12  12  12\n"], { useInnerText: false });
  // Save with nothing chosen, and with one conflict chosen, is refused: the file is as git left it.
  await tool(merge, "save");
  await expect(said(page).locator("p")).toContainText("2 conflicts have no choice yet");
  await said(page).locator("button", { hasText: "OK" }).click();
  await press(merge, "[ours]");
  // (The status line's own text: while the pointer is over a link the line shows where the link leads.)
  await expect(status(merge)).toHaveAttribute("data-text", /^1 of 2 conflicts chosen/);
  await expect(reader(merge).locator("pre ins")).toHaveText(["  2  MAIN2"]);
  await expect(reader(merge).locator("pre del")).toHaveText(["  2  FEAT2"]);
  await tool(merge, "save");
  await expect(said(page).locator("p")).toContainText("1 conflict has no choice yet");
  await said(page).locator("button", { hasText: "OK" }).click();
  expect(await sh(page, "grep -c '^<<<<<<<' m.txt; git status --short")).toBe("2\nUU m.txt\n");
  // Both for the second, then Save: the file is exactly what was chosen, and is staged.
  await front(merge);
  await link(merge, "[both]").nth(1).click();
  await expect(status(merge)).toHaveAttribute("data-text", /^2 of 2 conflicts chosen/);
  await tool(merge, "save");
  await expect(merge).toHaveCount(0);
  await expect(headings(win)).toHaveText(["Staged changes (1)"]);
  await expect(status(win)).toContainText("Resolved m.txt");
  expect(await sh(page, "cat m.txt | tr '\\n' ,; echo; git status --short")).toBe("1,MAIN2,3,4,5,6,7,8,9,MAIN10,FEAT10,11,12,\nM  m.txt\n");
});

test("stash and pop from the Changes menu", async ({ page }) => {
  test.setTimeout(240_000);
  await boot(page);
  await makeRepo(page, "printf 'one\\nTWO changed\\nthree\\nfour\\n' > a.txt");
  const win = await openGit(page);
  await expect(headings(win)).toHaveText(["Unstaged changes (1)"]);
  await choose(page, win, "Changes", "Stash", "Stash changes");
  await identify(page);
  await expect(reader(win).locator("p").first()).toContainText("working tree is clean");
  expect(await sh(page, "git stash list | wc -l; cat a.txt | tr '\\n' ,; echo")).toBe("1\none,TWO,three,four,\n");
  await choose(page, win, "Changes", "Stash", "Pop latest (1)");
  await expect(headings(win)).toHaveText(["Unstaged changes (1)"]);
  expect(await sh(page, "git stash list | wc -l; cat a.txt | tr '\\n' ,; echo")).toBe("0\none,TWO changed,three,four,\n");
});

test("remotes: add a local bare remote, push (setting the upstream), fetch, pull fast-forward only, force push only when asked", async ({ page }) => {
  test.setTimeout(300_000);
  await boot(page);
  await makeRepo(page, CLEAN);
  await sh(page, "git init -q --bare /home/up.git && git clone -q /home/up.git /home/other 2>/dev/null; true");
  const win = await openGit(page);
  // With no remote, Push says so.
  await tool(win, "push");
  await expect(said(page).locator("p")).toContainText("no remote");
  await said(page).locator("button", { hasText: "OK" }).click();
  await choose(page, win, "Remote", "Add remote...");
  const add = form(page, /^Add remote$/);
  await add.locator('input[data-name="name"]').fill("origin");
  await add.locator('input[data-name="url"]').fill("/home/up.git");
  await add.locator('button[data-name="add"]').click();
  await expect(status(win)).toContainText("Added remote origin", { timeout: 30_000 });
  // Push: the first time it sets the upstream.
  await tool(win, "push");
  await expect(status(win)).toContainText("tracking origin/main: 0 ahead, 0 behind", { timeout: 60_000 });
  expect(await sh(page, "git -C /home/up.git log --format=%s main | tr '\\n' ,; echo")).toBe("second,first,\n");
  // Someone else pushes; Fetch shows it as behind, Pull brings it in.
  await sh(page, "cd /home/other && git fetch -q && git checkout -q main && echo x > x.txt && git add x.txt && git -c user.name=O -c user.email=o@e commit -qm other && git push -q origin main && cd /home/proj");
  await tool(win, "fetch");
  await expect(status(win)).toContainText("0 ahead, 1 behind", { timeout: 60_000 });
  await tool(win, "pull");
  await expect(status(win)).toContainText("0 ahead, 0 behind", { timeout: 60_000 });
  expect(await sh(page, "cat /home/proj/x.txt; git log -1 --format=%s")).toBe("x\nother\n");
  // Diverge: a local commit, and another push from the other clone. Pull is fast-forward only and says it refuses.
  await sh(page, "cd /home/proj && echo l > l.txt && git add l.txt && c commit -qm local && cd /home/other && echo y > y.txt && git add y.txt && git -c user.name=O -c user.email=o@e commit -qm other2 && git push -q origin main && cd /home/proj");
  await tool(win, "rescan");
  await tool(win, "pull");
  await expect(said(page).locator("p")).toContainText(/fast-forward/i, { timeout: 60_000 });
  await said(page).locator("button", { hasText: "OK" }).click();
  await expect(status(win)).toContainText("Pull (fast-forward only) failed");
  expect(await sh(page, "git log --format=%s | tr '\\n' ,; echo")).toBe("local,other,second,first,\n");
  // A plain Push is refused too; Force push asks, and Cancel does nothing.
  await tool(win, "push");
  await expect(said(page).locator("p")).toContainText(/rejected|non-fast-forward|fetch first/i, { timeout: 60_000 });
  await said(page).locator("button", { hasText: "OK" }).click();
  await choose(page, win, "Remote", "Force push...");
  const sure = box(page, /^Force push\?$/);
  await expect(sure.locator(".buttons button")).toHaveText(["Cancel", "Force push"]);
  await sure.locator("button", { hasText: "Cancel" }).click();
  expect(await sh(page, "git -C /home/up.git log -1 --format=%s main")).toBe("other2\n");
  await choose(page, win, "Remote", "Force push...");
  await box(page, /^Force push\?$/).locator("button", { hasText: "Force push" }).click();
  await expect(status(win)).toContainText("Force push", { timeout: 60_000 });
  // (The status line names the job as soon as it starts: the push itself may take longer than a poll's usual five seconds.)
  await expect.poll(() => sh(page, "git -C /home/up.git log -1 --format=%s main"), { timeout: 60_000 }).toBe("local\n");
});

test("a long fetch runs in the background with Stop; progress shows on the status line", async ({ page }) => {
  test.setTimeout(240_000);
  await boot(page);
  await makeRepo(page, CLEAN);
  // The remote's upload-pack is slow (git looks for it in GIT_EXEC_PATH first).
  await sh(page, "git init -q --bare /home/slow.git && mkdir -p /home/slowbin && printf '#!/bin/sh\\nsleep 120\\n' > /home/slowbin/git-upload-pack && chmod +x /home/slowbin/git-upload-pack && git remote add origin /home/slow.git && echo ok");
  await sh(page, "cd /home/proj && GIT_EXEC_PATH=/home/slowbin gitgui &");
  const win = repoWindow(page);
  await expect(status(win)).toContainText("On branch", { timeout: 60_000 });
  await tool(win, "fetch");
  await expect(button(win, "stop")).toBeVisible({ timeout: 30_000 });
  await expect(win.locator(".toolbar")).toContainText("Fetch from origin");
  await expect(status(win)).toContainText("Fetch from origin...");
  // The desktop is not held up: a menu still opens meanwhile.
  await button(win, "stop").click({ button: "right" });
  await expect(page.locator(".menu .entry")).toHaveText(["Stop", "Help"]);
  await page.keyboard.press("Escape");
  await button(win, "stop").click();
  await expect(status(win)).toContainText("Fetch from origin stopped.", { timeout: 30_000 });
  await expect(button(win, "fetch")).toBeVisible();
});

const viewer = (page: Page, path: string) => page.locator(`.window[data-kind="icons"][data-help="${path}"]`);
const item = (win: Locator, name: string) => win.locator(".item").filter({ has: win.page().locator("span", { hasText: new RegExp(`^${name.replace(/[.!]/g, "\\$&")}$`) }) });
const bar = (page: Page, name: string) => page.locator(`#iconbar .icon[data-icon-name="${name}"]`);
/** Drags the middle of an item to a point, with the pointer held for a few moves (as the Filer's own tests do). */
async function dragTo(page: Page, from: Locator, x: number, y: number) {
  const b = (await from.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + 18);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 + 15, b.y + 33, { steps: 3 });
  await page.mouse.move(x, y, { steps: 5 });
  await page.mouse.up();
}

test("the Repositories chooser opens a repository by path and remembers it; a directory dropped on the icon or on a window opens that repository; Init here", async ({ page }) => {
  test.setTimeout(120_000);
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await boot(page);
  await makeRepo(page);
  await sh(page, "cd /home && git init -q second && cd second && echo s > s.txt && git init -q /home/third && mkdir /home/plain && echo ok");
  // Start !Git from Apps: its icon appears and the chooser opens.
  await bar(page, "Apps").click();
  await item(viewer(page, "/apps"), "Programming").dblclick();
  await item(viewer(page, "/apps/Programming"), "!Git").dblclick();
  const chooser = form(page, /^Repositories$/);
  await expect(chooser).toBeVisible({ timeout: 60_000 });
  await expect(bar(page, "Git")).toBeVisible();
  await expect(chooser.locator(".buttons button")).toHaveText(["Init here", "Clone...", "Open"]);
  await expect(chooser.locator('input[data-name="path"]')).toHaveValue("/home");
  // A path that is not a repository offers to make one; a relative path is refused.
  await chooser.locator('input[data-name="path"]').fill("proj");
  await chooser.locator('button[data-name="open"]').click();
  await expect(said(page).locator("p")).toContainText("full path");
  await said(page).locator("button", { hasText: "OK" }).click();
  await chooser.locator('input[data-name="path"]').fill("/home/proj");
  await chooser.locator('button[data-name="open"]').click();
  const proj = repoWindow(page);
  await expect(proj).toBeVisible({ timeout: 30_000 });
  await expect(chooser).toHaveCount(0);
  await expect(headings(proj)).toHaveText(["Unstaged changes (1)", "Untracked files (1)"]);
  // Opened again, it is only refreshed (one window to a repository).
  await bar(page, "Git").click();
  const again = form(page, /^Repositories$/);
  await expect(again.locator('select[data-name="recent"]')).toHaveValue("/home/proj");
  await again.locator('input[data-name="path"]').fill("/home/proj");
  await again.locator('button[data-name="open"]').click();
  await expect(said(page).locator("p")).toContainText("already open");
  await said(page).locator("button", { hasText: "OK" }).click();
  await expect(titled(page, "document", /^proj — Git$/)).toHaveCount(1);
  // A directory (from a Filer viewer) dropped on the icon-bar icon opens that repository.
  await bar(page, "Files").click();
  const home = viewer(page, "/home");
  await expect(item(home, "second")).toBeVisible();
  const iconBox = (await bar(page, "Git").boundingBox())!;
  await dragTo(page, item(home, "second"), iconBox.x + iconBox.width / 2, iconBox.y + iconBox.height / 2);
  await expect(repoWindow(page, "second")).toBeVisible({ timeout: 30_000 });
  await expect(reader(repoWindow(page, "second")).locator("h3:not(#diff)")).toHaveText(["Untracked files (1)"]);
  // ... and dropped on a Git window.
  // (Dropped on the right of the window, away from the viewer in front of its left.)
  const target = (await repoWindow(page, "second").boundingBox())!;
  await front(home);
  await dragTo(page, item(home, "third"), target.x + target.width - 60, target.y + target.height / 2);
  await expect(repoWindow(page, "third")).toBeVisible({ timeout: 30_000 });
  await expect(reader(repoWindow(page, "third")).locator("p").first()).toContainText("working tree is clean");
  // A plain directory dropped there offers to Init.
  await front(home);
  await dragTo(page, item(home, "plain"), iconBox.x + iconBox.width / 2, iconBox.y + iconBox.height / 2);
  const init = box(page, /^Not a repository$/);
  await expect(init.locator("p")).toContainText("/home/plain is not in a git repository");
  await expect(init.locator(".buttons button")).toHaveText(["Cancel", "Init"]);
  await init.locator("button", { hasText: "Init" }).click();
  await expect(repoWindow(page, "plain")).toBeVisible({ timeout: 30_000 });
  expect(await sh(page, "ls -d /home/plain/.git")).toBe("/home/plain/.git\n");
  // The icon's menu, and Help.
  await bar(page, "Git").click({ button: "right" });
  await expect(page.locator(".menu .entry")).toHaveText(["Repositories...", "Clone...", "SSH key...", "Help", "Quit"]);
  await page.locator('.menu .entry[data-text="Help"]').click();
  const help = titled(page, "document", /^Git help$/);
  await expect(reader(help).locator("h1")).toHaveText("Git");
  await expect(reader(help)).toBeDefined();
  await expect(reader(help).locator("body")).toContainText("ossys-netd helper");
  await expect(reader(help).locator("body")).toContainText("emptied whenever this page reloads");
});

test("gitgui opens the current directory's repository (and offers Init outside one); a second gitgui hands over to the running !Git", async ({ page }) => {
  test.setTimeout(240_000);
  await boot(page);
  await makeRepo(page);
  await sh(page, "mkdir -p /home/nowhere && cd /home/nowhere && gitgui &");
  const init = box(page, /^Not a repository$/);
  await expect(init).toBeVisible({ timeout: 60_000 });
  await init.locator("button", { hasText: "Cancel" }).click();
  await sh(page, "cd /home/proj && gitgui &");
  await expect(repoWindow(page)).toBeVisible({ timeout: 30_000 });
  // From a subdirectory it finds the repository's top; there is still one !Git (one icon), and one window.
  await sh(page, "mkdir -p /home/proj/sub && cd /home/proj/sub && gitgui && echo handed");
  await expect(said(page).locator("p")).toContainText("already open");
  await expect(titled(page, "document", /^proj — Git$/)).toHaveCount(1);
  await expect(bar(page, "Git")).toHaveCount(1);
});

test("Clone: refused with a clear message when the relay helper is needed and absent (Browser only); a local clone works with progress; the SSH key window", async ({ page }) => {
  test.setTimeout(300_000);
  await boot(page, [["network.mode", "Browser only"]]);
  await makeRepo(page);
  await sh(page, "git init -q --bare /home/up.git && git push -q /home/up.git main && cd /home && echo ok");
  const win = await openGit(page);
  await choose(page, win, "Repository", "Clone...");
  const clone = form(page, /^Clone$/);
  await expect(clone).toBeVisible();
  await front(clone);
  await expect(clone.locator(".buttons button")).toHaveText(["Cancel", "Clone"]);
  await clone.locator('input[data-name="url"]').fill("https://example.com/some/repo.git");
  await clone.locator('input[data-name="dir"]').fill("/home/viaweb");
  await clone.locator('button[data-name="clone"]').click();
  const refused = said(page);
  await expect(refused.locator("p")).toContainText("Cannot clone https://example.com/some/repo.git");
  await expect(refused.locator("p")).toContainText("needs the ossys-netd helper");
  await expect(refused.locator("p")).toContainText("Browser only");
  await expect(status(clone)).toContainText("Needs the ossys-netd helper");
  await refused.locator("button", { hasText: "OK" }).click();
  expect(await sh(page, "ls -d /home/viaweb 2>&1 | head -n 1")).toContain("No such file");
  // ssh and scp-style addresses too.
  await front(clone);
  await clone.locator('input[data-name="url"]').fill("git@github.com:a/b.git");
  await clone.locator('button[data-name="clone"]').click();
  await expect(said(page).locator("p")).toContainText("needs the ossys-netd helper");
  await said(page).locator("button", { hasText: "OK" }).click();
  // A local repository needs nothing: the clone runs and opens.
  await front(clone);
  await clone.locator('input[data-name="url"]').fill("/home/up.git");
  await clone.locator('input[data-name="dir"]').fill("/home/cloned");
  await clone.locator('button[data-name="clone"]').click();
  await expect(repoWindow(page, "cloned")).toBeVisible({ timeout: 60_000 });
  await expect(clone).toHaveCount(0);
  await expect(reader(repoWindow(page, "cloned")).locator("p").first()).toContainText("working tree is clean");
  await expect(status(repoWindow(page, "cloned"))).toContainText("tracking origin/main");
  expect(await sh(page, "git -C /home/cloned log --format=%s | head -n 1")).toBe("second\n");
  // The SSH key: made if there is none, shown to copy, with the session caveat.
  await choose(page, repoWindow(page, "cloned"), "Repository", "SSH key...");
  const key = titled(page, "document", /^SSH key$/);
  await expect(reader(key).locator("pre")).toContainText(/^ssh-ed25519 AAAA/, { timeout: 60_000 });
  await expect(reader(key).locator("body")).toContainText("/home is emptied when this page reloads");
  await expect(reader(key).locator("body")).toContainText("A new key was made");
  expect(await sh(page, "ls ~/.ssh/id_ed25519")).toMatch(/id_ed25519\n$/);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/clone-ssh-${test.info().project.name}.png` });
});

// ---- Hostile content ---------------------------------------------------------------------------------------

/** Watches for anything that would show that something ran or went out. */
function watch(page: Page) {
  const seen = { dialogs: [] as string[], popups: 0, logs: [] as string[], tracked: [] as string[], url: "" };
  page.on("dialog", (d) => { seen.dialogs.push(d.message()); void d.dismiss(); });
  page.on("popup", () => seen.popups++);
  page.on("console", (m) => { if (/CANARY/.test(m.text())) seen.logs.push(m.text()); });
  return seen;
}

/** That nothing ran: no canary in any frame, no dialog, no popup, the page where it was. */
async function nothingRan(page: Page, seen: ReturnType<typeof watch>) {
  for (const frame of page.frames()) {
    for (const name of ["pwned", "canary"]) {
      expect(await frame.evaluate((n) => (window as unknown as Record<string, unknown>)[n], name).catch(() => undefined), `${name} in ${frame.url()}`).toBeUndefined();
    }
  }
  expect(seen.dialogs).toEqual([]);
  expect(seen.logs).toEqual([]);
  expect(seen.popups).toBe(0);
  expect(page.url()).toBe(seen.url);
  expect(seen.tracked).toEqual([]);
}

test("a hostile repository: names and messages are text, nothing runs, a link stages only its own file, and the repository's own commands do not run", async ({ page }) => {
  test.setTimeout(300_000);
  const seen = watch(page);
  await page.context().route("http://tracker.test/**", (route) => { seen.tracked.push(route.request().url()); return route.fulfill({ status: 200, body: "" }); });
  await boot(page);
  seen.url = page.url();
  const NAME = "<img src=x onerror=alert(1)>.txt";
  const SUBJECT = "<script>window.pwned=1</script>";
  const setup = [
    "cd /home && git init -q evil && cd evil && c() { git -c user.name=Eve -c user.email=eve@e \"$@\"; }",
    "printf 'v1\\n' > victim.txt && git add victim.txt && c commit -qm 'ok'",
    `printf 'v2\\n' > victim.txt && printf 'x\\n' > '${NAME}' && printf '<script>window.pwned=1</script>\\n<img src=x onerror=top.pwned=1>\\n' > payload.txt && printf q > 'a"b'"'"'c.txt'`,
    `git add victim.txt && c commit -qm '${SUBJECT}' && git branch '<i>evil<u>' && printf 'v3\\n' > victim.txt`,
    // The repository's own configuration names programs: !Git must not run them.
    "printf '[core]\\n\\tfsmonitor = touch /home/pwned-fsmonitor; echo\\n' > .git/inc && git config include.path inc && git config filter.evil.clean 'touch /home/pwned-filter; cat' && printf '*.txt filter=evil\\n' > .gitattributes && echo made",
  ].join(" && ");
  expect(await sh(page, setup)).toBe("made\n");
  const win = await openGit(page, "evil");
  await expect(status(win)).toContainText("Ignoring commands the repository's configuration sets");
  // Names show as text: no element made from them.
  await expect(headings(win)).toHaveText(["Unstaged changes (1)", "Untracked files (4)"]);
  const hostile = link(win, NAME).first();
  await expect(hostile).toBeVisible();
  await expect(hostile).toHaveText(NAME);
  expect(await reader(win).locator("body").evaluate((b) => b.querySelectorAll("img, script, iframe, style, [onerror], [onclick], [style]").length)).toBe(0);
  await expect(reader(win).locator("body")).toContainText(NAME);
  await expect(win.locator('.toolbar select[data-name="branch"] option')).toHaveText(["<i>evil<u>", "main"]);
  // Clicking the name shows its diff, as text.
  await press(win, NAME);
  await expect(reader(win).locator("h3#diff")).toHaveText(`Diff of ${NAME} (untracked)`);
  await expect(reader(win).locator("pre ins")).toHaveText(["+x"]);
  // The payload file's content is shown as text too.
  await press(win, /^payload\.txt$/);
  await expect(reader(win).locator("pre ins").first()).toHaveText("+<script>window.pwned=1</script>");
  expect(await reader(win).locator("body").evaluate((b) => b.querySelectorAll("img, script").length)).toBe(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/hostile-${test.info().project.name}.png` });
  // [stage] beside the hostile name stages that file and nothing else.
  await front(win);
  const row = reader(win).locator("div").filter({ has: link(win, NAME) }).first();
  await row.locator("a[data-href]", { hasText: "[stage]" }).click();
  await expect(headings(win)).toHaveText(["Unstaged changes (1)", "Staged changes (1)", "Untracked files (3)"]);
  // (Plain git in the Terminal would run what was set with `git config`, and ask about the rest (ADR 0177): it is told to do neither.)
  const safe = "GIT_OSSYS_TRUST=quiet git -c core.fsmonitor=false -c filter.evil.clean=";
  const gone = async () => expect(await sh(page, "ls /home/pwned-fsmonitor /home/pwned-filter 2>&1")).not.toMatch(/^\/home\/pwned-\w+/m);
  await gone();
  expect(await sh(page, `${safe} diff --cached --name-only; ${safe} status --short | grep -c '^??'; ${safe} diff --name-only`)).toBe(`${NAME}\n3\nvictim.txt\n`);
  // The history shows the hostile message as text, and so does the commit window.
  await tool(win, "history");
  const history = historyWindow(page, "evil");
  await expect(reader(history).locator("pre")).toContainText(SUBJECT);
  await expect(reader(history).locator("pre")).toContainText("[<i>evil<u>]");
  expect(await reader(history).locator("body").evaluate((b) => b.querySelectorAll("script, img, u").length)).toBe(0);
  await front(history);
  await reader(history).locator("pre a").first().click();
  const commit = commitWindow(page);
  await expect(reader(commit).locator("pre").first()).toHaveText(SUBJECT);
  expect(await reader(commit).locator("body").evaluate((b) => b.querySelectorAll("script, img, u").length)).toBe(0);
  await page.waitForTimeout(1000);
  await nothingRan(page, seen);
  // None of the repository's own commands ran, whatever !Git did with the repository.
  await gone();
});

const put = async (page: Page, path: string, content: string) => {
  const b64 = Buffer.from(content, "utf8").toString("base64");
  await sh(page, `: > ${path}.b64`);
  for (let i = 0; i < b64.length; i += 3000) await sh(page, `printf %s '${b64.slice(i, i + 3000)}' >> ${path}.b64`);
  expect(await sh(page, `base64 -d ${path}.b64 > ${path} && rm ${path}.b64 && echo ok`)).toBe("ok\n");
};

test("the diff colours come from the frame's own style sheet: a page's style, class and handlers on ins, del and mark change nothing and run nothing", async ({ page }) => {
  test.setTimeout(180_000);
  const seen = watch(page);
  await page.context().route("http://tracker.test/**", (route) => { seen.tracked.push(route.request().url()); return route.fulfill({ status: 200, body: "" }); });
  await boot(page);
  seen.url = page.url();
  const HTML = `<pre id="p"><ins id="i1" style="display:none;background:url(http://tracker.test/track/bg)" class="evil" onclick="top.canary='ins'" onmouseover="top.canary='over'" data-x="1">+added</ins><del style="background:red;color:#00f" class="x" onclick="top.canary='del'">-removed</del><mark style="display:none" class="m">@@ hunk</mark>plain</pre>
<style>pre ins { display: none !important; background: url(http://tracker.test/track/css) }</style><link rel="stylesheet" href="http://tracker.test/track/link">
<p><ins style="color:red" class="evil" id="outside">outside a pre</ins></p>
<pre><ins style="expression(top.canary='expr')">second</ins></pre>`;
  await put(page, "/home/styled.html", HTML);
  await put(page, "/home/styled.py", `from ossys import wimp
w = wimp.create_document("Styled")
w.set_document(open("/home/styled.html").read(), "/home/styled.html", "")
while True:
    e = wimp.poll()
    if e["kind"] == "document-link":
        print(e["text"], flush=True)
`);
  await sh(page, "python /home/styled.py > /home/links.txt &");
  const win = titled(page, "document", /^Styled$/);
  await expect(reader(win).locator("pre ins").first()).toBeVisible({ timeout: 60_000 });
  const look = (sel: string) => reader(win).locator(sel).first().evaluate((e) => { const c = getComputedStyle(e); return { bg: c.backgroundColor, color: c.color, display: c.display, attrs: [...e.attributes].map((a) => a.name).sort() }; });
  expect(await look("pre ins")).toEqual({ bg: "rgb(211, 241, 211)", color: "rgb(11, 77, 11)", display: "block", attrs: ["id"] });
  expect(await look("pre del")).toEqual({ bg: "rgb(248, 212, 212)", color: "rgb(122, 16, 16)", display: "block", attrs: [] });
  expect(await look("pre mark")).toEqual({ bg: "rgb(219, 230, 250)", color: "rgb(26, 61, 128)", display: "block", attrs: [] });
  // Outside a pre they keep the browser's own look (the extension is scoped).
  expect(await look("#outside")).toMatchObject({ display: "inline", attrs: ["id"] });
  expect(await reader(win).locator("body").evaluate((b) => b.querySelectorAll("style, link, script").length)).toBe(0);
  await reader(win).locator("#i1").click();
  await reader(win).locator("#i1").hover();
  await reader(win).locator("pre del").click();
  await page.waitForTimeout(1000);
  await nothingRan(page, seen);
});
