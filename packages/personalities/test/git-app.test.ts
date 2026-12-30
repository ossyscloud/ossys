// !Git's helpers (packages/apps/Programming/!Git/gitlib.py): git's status, diff, log and name-status output parsed, and the
// safety of what comes out of a repository, run by Python on the whole stack in Node against the real git.
import { existsSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { gitFiles } from "./git-helpers.ts";
import { pythonBuilt, pythonFiles } from "./python-port.ts";
import { bootStack, type Stack } from "./stack.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const ready = existsSync(new URL("bin/git", out)) && pythonBuilt;

let s: Stack;

beforeAll(async () => {
  if (!ready) return;
  const files = gitFiles();
  pythonFiles(files);
  files["apps/Programming/!Git/gitlib.py"] = new URL("../../apps/Programming/!Git/gitlib.py", import.meta.url);
  s = await bootStack(files);
}, 120_000);

async function python(script: string, timeout = 120_000): Promise<string> {
  const f = await s.root.openAtAsync("tmp/script.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`import sys\nsys.path.insert(0, "/apps/Programming/!Git")\nimport gitlib as g\n${script}\n`));
  await f.value.dropAsync();
  return s.run("/bin/python /tmp/script.py", timeout);
}

describe.skipIf(!ready)("!Git's helpers, on real git", () => {
  it("parses porcelain v2 status with branch headers, renames, conflicts and awkward names", async () => {
    expect(await python(String.raw`
data = (b"# branch.oid abc123\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\0"
        b"1 .M N... 100644 100644 100644 aaa bbb a file with spaces.txt\0"
        b"1 A. N... 000000 100644 100644 000 bbb \"quoted\" 'name'.txt\0"
        b"2 R. N... 100644 100644 100644 aaa bbb R100 new name \xc3\xa9.txt\0old name.txt\0"
        b"u UU N... 100644 100644 100644 100644 a b c conflict.txt\0"
        b"? line\nbreak.txt\0? <img src=x onerror=alert(1)>.txt\0! ignored.o\0")
b, es = g.parse_status(data)
print(b)
for e in es: print(e.kind, e.x + e.y, repr(e.path), repr(e.orig), e.staged, e.unstaged)
print(g.parse_status(b"# branch.oid (initial)\0# branch.head (detached)\0")[0])
`)).toBe(`{'oid': 'abc123', 'head': 'main', 'upstream': 'origin/main', 'ahead': 2, 'behind': 1}
change .M 'a file with spaces.txt' '' False True
change A. '"quoted" \\'name\\'.txt' '' True False
rename R. 'new name é.txt' 'old name.txt' True False
unmerged UU 'conflict.txt' '' False False
untracked .. 'line\\nbreak.txt' '' False False
untracked .. '<img src=x onerror=alert(1)>.txt' '' False False
ignored .. 'ignored.o' '' False False
{'oid': '(initial)', 'head': '(detached)', 'upstream': '', 'ahead': None, 'behind': None}
`);
  }, 120_000);

  it("reads a real repository: spaces, quotes, non-ASCII, a rename, untracked files, a conflict", async () => {
    expect(await python(String.raw`
import os
r = "/home/real"
os.makedirs(r)
def git(*a, data=None):
    rc, o, e = g.run(r, list(a), data)
    assert rc == 0, (a, e)
    return g.text(o)
git("init", "-q")
git("config", "user.name", "T"); git("config", "user.email", "t@e")
names = ["a b.txt", "q'uote\".txt", "café.txt", "<b onclick=x>.txt", "-dash.txt"]
for n in names:
    open(os.path.join(r, n), "w").write("one\n")
git("add", "-A"); git("commit", "-qm", "first")
open(os.path.join(r, "a b.txt"), "w").write("two\n")           # unstaged
git("mv", "café.txt", "café renamed.txt")                      # staged rename
open(os.path.join(r, "new über.txt"), "w").write("x\n")        # untracked
os.makedirs(os.path.join(r, "dir")); open(os.path.join(r, "dir", "deep one.txt"), "w").write("x\n")
rc, o, e = g.run(r, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"])
b, es = g.parse_status(o)
print(b["head"], b["upstream"] == "", b["ahead"])
for e in sorted(es, key=lambda e: e.path): print(e.kind, e.x + e.y, e.path, "|", e.orig)
print([e.path for e in es if e.unstaged], [e.path for e in es if e.staged])
`)).toBe(`main True None
change .M a b.txt | 
rename R. café renamed.txt | café.txt
untracked .. dir/deep one.txt | 
untracked .. new über.txt | 
['a b.txt'] ['café renamed.txt']
`);
  }, 120_000);

  it("diffs: colour classes, escaping, hunks that apply one at a time", async () => {
    expect(await python(String.raw`
import os
r = "/home/hunks"
os.makedirs(r)
def git(*a, data=None):
    rc, o, e = g.run(r, list(a), data)
    assert rc == 0, (a, e)
    return o
git("init", "-q")
git("config", "user.name", "T"); git("config", "user.email", "t@e")
lines = [f"line {i}" for i in range(1, 31)]
open(r + "/f.txt", "w").write("\n".join(lines) + "\n")
git("add", "-A"); git("commit", "-qm", "base")
lines[1] = "changed <script>alert(1)</script> two"
lines[27] = "changed 28"
open(r + "/f.txt", "w").write("\n".join(lines) + "\n")
d = g.Diff(git("diff", "--no-ext-diff", "--", "f.txt"))
print(len(d.hunks), d.stageable(), d.binary)
h = g.render_diff(git("diff", "--no-ext-diff", "--", "f.txt"), lambda i: f"[hunk {i}]")
print(h.count("<ins>"), h.count("<del>"), h.count("<mark>"), "<script>" in h, "&lt;script&gt;" in h)
print(h.split("<mark>")[1][:30])
# Stage only the second hunk, then unstage it again.
rc, o, e = g.run(r, ["apply", "--cached", "--recount", "-"], d.patch(1))
print("apply", rc)
staged = g.Diff(git("diff", "--cached", "--no-ext-diff"))
print(len(staged.hunks), b"changed 28" in b"".join(staged.hunks[0]), b"script" in b"".join(staged.hunks[0]))
print(len(g.Diff(git("diff", "--no-ext-diff")).hunks))
rc, o, e = g.run(r, ["apply", "--cached", "--recount", "--reverse", "-"], staged.patch(0))
print("reverse", rc, git("diff", "--cached", "--name-only") == b"")
# New files and binary files are staged whole.
open(r + "/new.txt", "w").write("n\n"); git("add", "new.txt")
print(g.Diff(git("diff", "--cached", "--no-ext-diff")).stageable())
open(r + "/bin.dat", "wb").write(bytes(range(256)) * 4); git("add", "bin.dat")
print(g.Diff(git("diff", "--cached", "--no-ext-diff", "--", "bin.dat")).stageable())
`)).toBe(`2 True False
2 2 2 False True
@@ -1,5 +1,5 @@ [hunk 0]</mark
apply 0
1 True False
1
reverse 0 True
False
False
`);
  }, 120_000);

  it("side by side: a hunk's lines paired, the changed part of a pair found, a diff in two columns; a conflict's parts and what is chosen of them", async () => {
    expect(await python(String.raw`
import os
hunk = [b"@@ -3,6 +3,7 @@ def f():", b" same", b"-old one", b"-old two", b"-old three", b"+new one", b"+new two", b" mid", b"+added", b"\\ No newline at end of file"]
for row in g.pair(hunk): print(row)
print(g.pair([b"@@@ -1,2 -1,2 +1,4 @@@", b"  x"]))
print(g.changed_part("  call(a, b)", "  call(a, c, b)"), g.changed_part("  call(a)", "  other"), g.changed_part("same", "same"))
r = "/home/sides"
os.makedirs(r)
def git(*a):
    rc, o, e = g.run(r, list(a))
    assert rc == 0, (a, e)
    return o
git("init", "-q")
git("config", "user.name", "T"); git("config", "user.email", "t@e")
lines = [f"line {i}" for i in range(1, 31)]
open(r + "/f.txt", "w").write("\n".join(lines) + "\n")
open(r + "/gone.txt", "w").write("bye\n")
open(r + "/bin.dat", "wb").write(bytes(range(256)))
git("add", "-A"); git("commit", "-qm", "base")
lines[1] = "line <script>alert(1)</script> 2"
lines[27:28] = ["line 28", "extra"]
open(r + "/f.txt", "w").write("\n".join(lines) + "\n")
open(r + "/<b>new.txt", "w").write("n\n")
open(r + "/bin.dat", "wb").write(bytes(range(255, -1, -1)))
os.unlink(r + "/gone.txt")
git("add", "-A")
d = git("diff", "--cached", "--no-ext-diff", "--no-textconv")
files = g.split_files(d)
print(len(files), [g.render_side(f) is None for f in files])
h = g.render_sides(d, lambda i: f"[hunk {i}]")
print(h.count("<table "), h.count("<th>"), h.count("<ins>"), h.count("<del>"), h.count("<b><u>"), "<script>" in h, "<b>new" in h, "&lt;b&gt;new.txt" in h)
f = g.render_side(next(f for f in files if b"f.txt" in f))
left, right = f.split("</pre></td><td><pre>")
print(left.count("\n") + left.count("</del>") + left.count("</mark>") == right.count("\n") + right.count("</ins>") + right.count("</mark>"))
print(left[left.index("<del>"):left.index("</del>")], "|", right[right.index("<ins>"):right.index("</ins>")])
print(left[left.rindex("<mark>"):left.rindex("</mark>")])
old = g.SIDE_LINES
g.SIDE_LINES = 10
big = g.render_sides(d)
print(big.count("<table "), big[:60], g.too_big(b"x" * (g.SIDE_BYTES + 1))[:36])
g.SIDE_LINES = old
c = b"a\r\nb\n<<<<<<< HEAD\nours 1\nours 2\n=======\ntheirs 1\n>>>>>>> feature\nmid\n<<<<<<< HEAD\n||||||| base\nwas\n=======\nt\n>>>>>>> feature\nend"
parts = g.parse_conflicts(c)
print(parts)
print(g.resolve(parts, ["both", "ours"]), g.resolve(parts, ["theirs", "theirs"]), g.resolve(parts, ["ours", "both"]))
print(g.parse_conflicts(b"a\n<<<<<<< x\nb\n"), g.parse_conflicts(b"plain\n=======\n"), g.parse_conflicts(b"<<<<<<< a\n<<<<<<< b\n=======\n>>>>>>> c\n"))
`)).toBe(`(' ', 3, b'same', 3, b'same')
('~', 4, b'old one', 4, b'new one')
('~', 5, b'old two', 5, b'new two')
('-', 6, b'old three', None, None)
(' ', 7, b'mid', 6, b'mid')
('+', None, None, 7, b'added')
('+', None, None, None, b'\\\\ No newline at end of file')
None
(10, 10, 13) None (4, 4, 4)
4 [False, True, False, False]
3 4 3 2 1 False False True
True
<del>  2  line 2 | <ins>  2  line <b><u>&lt;script&gt;alert(1)&lt;/script&gt; </u></b>2
<mark>     @@ -26,5 @@  (20 unchanged lines not shown)
0 <p><i>Shown in one column: this diff has 35 lines, and side  Shown in one column: this diff is 1,
[b'a\\r\\nb\\n', ([b'ours 1\\n', b'ours 2\\n'], [b'theirs 1\\n'], b'HEAD', b'feature'), b'mid\\n', ([], [b't\\n'], b'HEAD', b'feature'), b'end']
b'a\\r\\nb\\nours 1\\nours 2\\ntheirs 1\\nmid\\nend' b'a\\r\\nb\\ntheirs 1\\nmid\\nt\\nend' b'a\\r\\nb\\nours 1\\nours 2\\nmid\\nt\\nend'
None None None
`);
  }, 120_000);

  it("text from a repository is made harmless: no controls, no direction overrides, HTML escaped", async () => {
    expect(await python(String.raw`
print(g.esc("<img src=x onerror=alert(1)> & \"q\" 'a'"))
print([hex(ord(c)) for c in g.show("a\x00b\x1b[31mred\x07\u202etxt.exe\u2066x") if not c.isalnum() and c != "["])
print(repr(g.esc(b"caf\xc3\xa9 \xff".decode("utf-8", "surrogateescape"))))
print(g.needs_relay("ssh://u@h/p"), g.needs_relay("https://h/p"), g.needs_relay("git@github.com:a/b.git"), g.needs_relay("/tmp/x.git"), g.needs_relay("file:///tmp/x.git"), g.needs_relay("../up"))
`)).toBe(`&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot; &#x27;a&#x27;
['0xfffd', '0xfffd', '0xfffd', '0xfffd', '0x2e', '0xfffd']
'café \ufffd'
True True True False False False
`);
  }, 120_000);

  it("the graph, with decorations, parsed; names and statuses of a commit's files, with renames", async () => {
    expect(await python(String.raw`
import os
r = "/home/graph"
os.makedirs(r)
def git(*a):
    rc, o, e = g.run(r, list(a))
    assert rc == 0, (a, e)
    return o
git("init", "-q", "-b", "main"); git("config", "user.name", 'Eve & "M" Mallory'); git("config", "user.email", "t@e")
open(r + "/a.txt", "w").write("1\n" * 20); git("add", "-A"); git("commit", "-qm", "first <script>window.pwned=1</script>")
git("switch", "-q", "-c", "side"); open(r + "/s.txt", "w").write("s\n"); git("add", "-A"); git("commit", "-qm", "side work")
git("switch", "-q", "main"); git("mv", "a.txt", "b c.txt"); git("commit", "-qam", "rename"); git("tag", "v1")
git("merge", "-q", "--no-edit", "side")
cs = g.parse_log(git("log", "--graph", "--date=short", "--format=" + g.LOG_FORMAT, "--all"))
for c in cs: print(repr(c.graph.strip()), bool(c.sha), c.author, c.refs, c.subject)
html = g.render_log(cs, lambda c, label: f'<a href="x">{label}</a>')
print("<script>" in html, "&lt;script&gt;window.pwned=1&lt;/script&gt;" in html, html.count("<a href"), "&amp; &quot;M&quot; Mallory" in html)
print(g.parse_name_status(git("diff", "-z", "--name-status", "-M", "HEAD~2", "HEAD~1")))
names, patch = g.commit_changes(r, git("rev-list", "--max-parents=0", "HEAD").decode().strip(), [])
print(g.parse_name_status(names), b"+1" in patch)
print(sorted(g.branch_names(r)[0]), g.remotes(r), g.identity(r))
`)).toBe(`'*' True Eve & "M" Mallory ['HEAD -> main'] Merge branch 'side'
'|\\\\' False  [] 
'| *' True Eve & "M" Mallory ['side'] side work
'* |' True Eve & "M" Mallory ['tag: v1'] rename
'|/' False  [] 
'*' True Eve & "M" Mallory [] first <script>window.pwned=1</script>
False True 4 True
[('R', 'b c.txt', 'a.txt')]
[('A', 'a.txt', '')] True
['main', 'side'] {} ('Eve & "M" Mallory', 't@e')
`);
  }, 120_000);

  it("a repository cannot make !Git run a program: fsmonitor, hooks and external diffs are off", async () => {
    expect(await python(String.raw`
import os
r = "/home/evil"
os.makedirs(r + "/.git-hooks")
def git(*a, use=g.run):
    return use(r, list(a))
rc = git("init", "-q")[0]
git("config", "user.name", "T"); git("config", "user.email", "t@e")
open(r + "/a.txt", "w").write("1\n"); git("add", "-A")
# Hostile configuration that would run something if git were allowed to.
git("config", "core.fsmonitor", "touch /tmp/pwned-fsmonitor; echo")
git("config", "core.hooksPath", r + "/.git-hooks")
open(r + "/.git-hooks/pre-commit", "w").write("#!/bin/sh\ntouch /tmp/pwned-hook\n"); os.chmod(r + "/.git-hooks/pre-commit", 0o755)
git("config", "diff.external", "touch /tmp/pwned-diff; true")
git("config", "diff.evil.command", "touch /tmp/pwned-diff2; true")
open(r + "/.gitattributes", "w").write("*.txt diff=evil\n")
# (As a control: plain git, without !Git's settings, does run the program.)
import subprocess
subprocess.run(["/bin/git", "status"], cwd=r, capture_output=True)
print("control", os.path.exists("/tmp/pwned-fsmonitor"))
os.unlink("/tmp/pwned-fsmonitor")
print(git("status", "--porcelain=v2")[0], git("commit", "-qm", "x")[0], git("diff", "--cached", "--no-ext-diff", "--no-textconv")[0])
open(r + "/a.txt", "w").write("2\n")
print(git("diff", "--no-ext-diff", "--no-textconv")[0])
print([os.path.exists("/tmp/pwned-" + n) for n in ("fsmonitor", "hook", "diff", "diff2")])
# Commands the repository's configuration names (a clean filter, a remote's upload-pack) are found and switched off.
os.makedirs("/home/up.git"); g.run("/home/up.git", ["init", "-q", "--bare"])
git("config", "filter.evil.clean", "touch /tmp/pwned-filter; cat")
git("config", "hook.evil.command", "touch /tmp/pwned-confhook"); git("config", "hook.evil.event", "post-index-change")
git("config", "remote.origin.url", "/home/up.git")
git("config", "remote.origin.uploadpack", "touch /tmp/pwned-upload; git-upload-pack")
git("config", "remote.origin.receivepack", "touch /tmp/pwned-receive; git-receive-pack")
open(r + "/.gitattributes", "w").write("*.txt filter=evil\n")
print(g.guard(r))
open(r + "/a.txt", "w").write("3\n")
print(git("add", "a.txt")[0], git("fetch", g.UPLOAD, "origin")[0], git("push", g.RECEIVE, "origin", "HEAD:refs/heads/main")[0])
print([os.path.exists("/tmp/pwned-" + n) for n in ("filter", "upload", "receive", "confhook")])
# (The control: without the options, the remote's own programs run.)
git("fetch", "origin"); git("push", "origin", "HEAD:refs/heads/other")
print([os.path.exists("/tmp/pwned-" + n) for n in ("upload", "receive")])
`)).toBe("control True\n0 0 0\n0\n[False, False, False, False]\n['core.fsmonitor', 'core.hookspath', 'diff.external', 'diff.evil.command', 'filter.evil.clean', 'hook.evil.command', 'remote.origin.uploadpack', 'remote.origin.receivepack']\n0 128 0\n[False, False, False, False]\n[True, True]\n");
  }, 120_000);

  it("the guard sees settings in included files and a core.worktree that points elsewhere; a harmless repository is left alone", async () => {
    expect(await python(String.raw`
import os
def mk(r):
    os.makedirs(r)
    g.run(r, ["init", "-q"])
    g.run(r, ["config", "user.name", "T"]); g.run(r, ["config", "user.email", "t@e"])
    open(r + "/a.txt", "w").write("1\n")
    g.run(r, ["add", "-A"]); g.run(r, ["commit", "-qm", "x"])
def append(r, name, text):
    open(r + "/.git/" + name, "a").write(text)
# A harmless repository: nothing found, nothing added.
mk("/home/fine")
append("/home/fine", "config", "[pull]\n\ttwohead = ort\n")
print(g.guard("/home/fine"), g.EXTRA["/home/fine"])
# A strategy that is a program (one the user approved too) and a paused rebase's commands are said and not used.
r = "/home/paused"
mk(r); g.run(r, ["switch", "-qc", "side"]); open(r + "/b", "w").write("1\n"); g.run(r, ["add", "b"]); g.run(r, ["commit", "-qm", "b"]); g.run(r, ["switch", "-q", "-"])
os.makedirs(r + "/git-merge-x"); open(r + "/git-merge-x/y", "w").write("#!/bin/sh\ntouch /tmp/pwned-strategy\n"); os.chmod(r + "/git-merge-x/y", 0o755)
g.run(r, ["config", "pull.twohead", "x/y"])
os.makedirs(r + "/.git/rebase-merge"); append(r, "rebase-merge/git-rebase-todo", "pick 1\nx touch /tmp/pwned-exec\n")
print(g.guard(r)); os.remove(r + "/.git/rebase-merge/git-rebase-todo"); os.rmdir(r + "/.git/rebase-merge")
print(g.run(r, ["cherry-pick", g.STRATEGY, "side"])[0], os.path.exists(r + "/b"), os.path.exists("/tmp/pwned-strategy"))
# Commands in files an include names (a plain one, an includeIf of a branch not yet checked out, a nested one).
r = "/home/inc"
mk(r)
append(r, "inc1", '[core]\n\tfsmonitor = touch /tmp/pwned-incfs; echo\n[filter "e"]\n\tsmudge = touch /tmp/pwned-incsmudge; cat\n\tclean = touch /tmp/pwned-incclean; cat\n[include]\n\tpath = inc3\n')
append(r, "inc2", '[diff]\n\texternal = touch /tmp/pwned-incdiff; true\n')
append(r, "inc3", '[submodule "s"]\n\tupdate = !touch /tmp/pwned-incsub\n[submodule "t"]\n\tupdate = merge\n[pager]\n\tlog = touch /tmp/pwned-incpager\n')
append(r, "config", '[include]\n\tpath = inc1\n[includeIf "onbranch:later"]\n\tpath = inc2\n')
open(r + "/.gitattributes", "w").write("*.txt filter=e\n")
print(g.guard(r))
open(r + "/a.txt", "w").write("2\n")
print(g.run(r, ["add", "a.txt"])[0], g.run(r, ["status", "--porcelain=v2"])[0], g.run(r, ["checkout", "-q", "-b", "later"])[0], g.run(r, ["diff"])[0])
g.run(r, ["checkout", "-q", "--", "a.txt"])
print([os.path.exists("/tmp/pwned-" + n) for n in ("incfs", "incsmudge", "incclean", "incdiff", "incpager", "incsub")])
# core.worktree pointing elsewhere (here, from an included file too): a checkout writes only in the folder opened.
for name, inc in (("wt1", False), ("wt2", True)):
    r = "/home/" + name
    mk(r)
    os.makedirs("/home/elsewhere-" + name)
    line = "[core]\n\tworktree = /home/elsewhere-" + name + "\n"
    if inc:
        append(r, "inc", line); append(r, "config", "[include]\n\tpath = inc\n")
    else:
        append(r, "config", line)
    print(g.guard(r))
    os.unlink(r + "/a.txt")
    print(g.run(r, ["checkout", "--", "a.txt"])[0], os.path.exists(r + "/a.txt"), os.listdir("/home/elsewhere-" + name))
    print(g.run(r, ["reset", "--hard", "-q"])[0], g.out(r, ["rev-parse", "--show-toplevel"]).strip())
`)).toBe(`[] []
['pull.twohead', "a paused rebase's exec lines"]
0 True False
['core.fsmonitor', 'filter.e.smudge', 'filter.e.clean', 'submodule.s.update', 'pager.log', 'diff.external']
0 0 0 0
[False, False, False, False, False, False]
['core.worktree']
0 True []
0 /home/wt1
['core.worktree']
0 True []
0 /home/wt2
`);
  }, 180_000);

  it("a repository made hostile after its window is open is harmless at the next job: the guard runs again", async () => {
    expect(await python(String.raw`
import os
r = "/home/late"
os.makedirs(r); os.makedirs("/home/late-up.git"); os.makedirs("/home/late-elsewhere")
g.run("/home/late-up.git", ["init", "-q", "--bare"])
g.run(r, ["init", "-q"]); g.run(r, ["config", "user.name", "T"]); g.run(r, ["config", "user.email", "t@e"])
open(r + "/a.txt", "w").write("1\n"); g.run(r, ["add", "-A"]); g.run(r, ["commit", "-qm", "x"]); g.run(r, ["remote", "add", "origin", "/home/late-up.git"])
print(g.guard(r))
def append(name, text):
    open(r + "/.git/" + name, "a").write(text)
# Now, with the window open: an include gains a filter, an fsmonitor and an upload-pack, and core.worktree moves.
append("inc", '[core]\n\tfsmonitor = touch /tmp/pwned-late-fs; echo\n[filter "e"]\n\tsmudge = touch /tmp/pwned-late-smudge; cat\n[remote "origin"]\n\tuploadpack = touch /tmp/pwned-late-up; git-upload-pack\n')
append("config", '[include]\n\tpath = inc\n[core]\n\tworktree = /home/late-elsewhere\n')
open(r + "/.gitattributes", "w").write("*.txt filter=e\n")
print(g.run(r, ["status", "--porcelain"])[0])
os.unlink(r + "/a.txt")
print(g.run(r, ["checkout", "--", "a.txt"])[0], os.path.exists(r + "/a.txt"), os.listdir("/home/late-elsewhere"))
print(g.run(r, ["fetch", g.UPLOAD, "origin"])[0])
print([os.path.exists("/tmp/pwned-late-" + n) for n in ("fs", "smudge", "up")])
# (The fsmonitor and the filter are set empty; the upload-pack is given by --upload-pack.)
print(len(g.EXTRA[r]) == 4, g.WORK_TREE[r])
`)).toBe(`[]
0
0 True []
0
[False, False, False]
True /home/late
`);
  }, 180_000);
});
