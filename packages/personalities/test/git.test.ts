// Git (components/ossys-gnu/ports/git) on the whole stack in Node: local work in a repository in /home.
import { existsSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { gitFiles } from "./git-helpers.ts";
import { nodeNet } from "./net-helpers.ts";
import { bootStack, type Stack } from "./stack.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const ready = existsSync(new URL("bin/git", out)) && existsSync(new URL("bin/vim", out));

let s: Stack;
let browserOnly: Stack;

beforeAll(async () => {
  if (!ready) return;
  const files = gitFiles();
  for (const name of ["vim", "vi"]) files[`bin/${name}`] = new URL(`bin/${name}`, out);
  s = await bootStack(files);
  // A confined personality of the test's own, as procfs.test.ts makes them: bash marked as its program, with /home to write and every program in /bin.
  const put = async (path: string, bytes: Uint8Array) => {
    const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create, 0o755);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(bytes);
    await f.value.dropAsync();
  };
  const section = new TextEncoder().encode("\x0dossys.confinetst");
  await put("bin/cbash", Uint8Array.from([...readFileSync(files["bin/bash"]!), 0, section.length, ...section]));
  for (const d of ["usr", "usr/lib", "usr/lib/personalities"]) await s.root.createDirAtAsync(d, 0o755);
  await put("usr/lib/personalities/tst.json", new TextEncoder().encode(JSON.stringify({
    name: "tst", title: "Test programs", version: "0.1.0", kind: "confined", launch: ["/bin/cbash"], recognise: [{ suffix: [",zzz"] }],
    reach: { interfaces: ["ossys:kernel/process"], files: { "/home": "rw", "/etc/gitconfig": "ro" }, starts: ["/bin"] },
  })));
  s.host.display.options = [...(s.host.display.options ?? []), ["personalities.confined", "tst"]];
  // A second system whose network is the browser alone (no relay helper), as a page without ossys-netd has it.
  // The Fetch service refuses TLS without the helper: https needs it in the stack to say so.
  browserOnly = await bootStack({ ...gitFiles(), "bin/fetchd": new URL("../../../.cache/programs/system/fetchd.wasm", import.meta.url), "sys/services/fetch.json": new URL("../../image/root/sys/services/fetch.json", import.meta.url) }, { net: nodeNet(), options: [["network.mode", "Browser only"]] });
  const services = await browserOnly.kernel.load("services");
  if (!services.ok) throw new Error(services.error);
}, 120_000);

/** Runs a script with bash from the Supervisor, in /home, and returns what it printed. */
async function bash(script: string, timeout = 120_000, on: Stack = s): Promise<string> {
  const f = await on.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`cd /home\ngit() { command git -c color.ui=never -c core.pager=cat "$@"; }\n${script}\n`));
  await f.value.dropAsync();
  return on.run("/bin/bash /tmp/script.sh", timeout);
}

/** The same, of a script in which git asks once, answered with a key. */
async function answer(script: string, key: string): Promise<string> {
  const done = bash(script), from = s.host.output().length, until = Date.now() + 60_000;
  while (!s.host.output().slice(from).includes("[y/N] ") && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 200));
  s.host.type(`${key}\r`);
  return done;
}

describe.skipIf(!ready)("git, local", () => {
  it("makes a repository, commits, shows status, log and diff", async () => {
    // (No template directory, so no warning; symbolic links work, so /etc/gitconfig's core.symlinks stands.)
    expect(await bash("git init r 2>&1; cd r; git config user.name Tester; git config user.email t@example.com; git config core.symlinks")).toBe("Initialized empty Git repository in /home/r/.git/\ntrue\n");
    expect(await bash("cd r; echo one > a; mkdir d; echo two > d/b; git add a d; git commit -m first 2>&1 | head -n 1; git status | head -n 2")).toMatch(/^\[main \(root-commit\) [0-9a-f]{7}\] first\nOn branch main\nnothing to commit, working tree clean\n$/);
    expect(await bash("cd r; echo more >> a; echo new > c; git status --short; git diff | grep '^[+-][^+-]'; git diff --stat | cat; git add -A; git commit -qm second; git log --oneline | wc -l; git log -1 --format=%s")).toBe(" M a\n?? c\n+more\n a | 1 +\n 1 file changed, 1 insertion(+)\n2\nsecond\n");
    // (The tests page with cat: the system pager is less, which is not in this stack.)
    expect(await bash("cd r; git log --format=%s")).toBe("second\nfirst\n");
  }, 120_000);

  it("does not put colour escapes in a pipe, and does on the terminal", async () => {
    expect(await bash("cd r; echo x >> a; command git diff --stat | od -c | grep -c 033; command git diff | od -c | grep -c 033; command git -c color.ui=always diff --stat | od -c | grep -c 033; git checkout a 2>&1")).toBe("0\n0\n1\nUpdated 1 path from the index\n");
    // (on the terminal, `ls` and git draw colour)
    expect(await bash("cd r; command git -c core.pager=cat log -1 --oneline")).toContain("\x1b[");
  }, 120_000);

  it("keeps the executable bit, as MemFS keeps the mode", async () => {
    expect(await bash("cd r; git config core.filemode; echo '#!/bin/sh' > run.sh; git add run.sh; git commit -qm run; chmod +x run.sh; git diff --summary; git ls-files -s run.sh | cut -d' ' -f1; git add run.sh; git ls-files -s run.sh | cut -d' ' -f1; git commit -qm exec; git checkout -q HEAD~1 -- run.sh; ls -l run.sh | cut -c1-10")).toBe("true\n mode change 100644 => 100755 run.sh\n100644\n100755\n-rw-r--r--\n");
  }, 120_000);

  it("branches, switches, fast-forwards and merges with a conflict", async () => {
    expect(await bash("cd r; git branch feature; git switch -q feature; echo f > f; git add f; git commit -qm 'feature work'; git checkout -q main; git merge feature 2>&1 | head -n 1; ls f; git log --oneline | wc -l")).toMatch(/^Updating [0-9a-f]+\.\.[0-9a-f]+\nf\n5\n$/);
    // A real three-way merge: both sides change a different file, then the same line.
    expect(await bash("cd r; git switch -q -c left; echo left > l; echo 'left line' > a; git add -A; git commit -qm left; git switch -q main; echo 'main line' > a; echo m > m; git add -A; git commit -qm main-side; git merge left 2>&1; echo status=$?; git status --short")).toMatch(/CONFLICT \(content\): Merge conflict in a[\s\S]*status=1\nUU a\nA {2}l\n$/);
    expect(await bash("cd r; grep -c '^<<<<<<<\\|^>>>>>>>' a; echo resolved > a; git add a; git commit -qm merged; git log --graph --oneline | head -n 2 | cut -c1-2 | tr '\n' ,; echo; git merge left 2>&1")).toBe("2\n* ,|\\,\nAlready up to date.\n");
    // A clean three-way merge needs no editor when --no-edit is given.
    expect(await bash("cd r; git switch -q -c x1 HEAD~1; echo p > p; git add p; git commit -qm p; git switch -q main; echo q > q; git add q; git commit -qm q; git merge --no-edit x1 2>&1 | head -n 2; ls p q")).toMatch(/Merge made by the 'ort' strategy\./);
  }, 180_000);

  it("stashes, tags and rebases", async () => {
    expect(await bash("cd r; echo scratch >> m; git stash 2>&1 | head -n 1 | cut -d: -f1; git status --short | wc -l; git stash pop 2>&1 | head -n 1; git stash list | wc -l; git checkout -- m")).toBe("Saved working directory and index state WIP on main\n0\nOn branch main\n0\n");
    expect(await bash("cd r; git tag v1; git tag -a v2 -m annotated; git tag | tr '\\n' ' '; git describe")).toBe("v1 v2 v2\n");
    expect(await bash("git init -q rb; cd rb; git config user.name T; git config user.email t@e; echo 0 > base; git add base; git commit -qm base; git switch -q -c topic; echo 1 > t1; git add t1; git commit -qm t1; echo 2 > t2; git add t2; git commit -qm t2; git switch -q main; echo m > m; git add m; git commit -qm m; git switch -q topic; git rebase main 2>&1 | tr '\\r' '\\n' | tail -n 1; git log --oneline | cut -d' ' -f2- | tr '\\n' ,; ls | tr '\\n' ' '; echo")).toBe("Successfully rebased and updated refs/heads/topic.\nt2,t1,m,base,base m t1 t2 \n");
  }, 180_000);

  it("packs objects with gc, reads them back, and checks them with fsck", async () => {
    const t = Date.now();
    expect(await bash("cd /home/r; for i in 1 2 3 4 5 6 7 8; do seq $i 300 > bulk; git add bulk; git commit -qm bulk$i; done; git gc 2>&1 | tail -n 1; ls .git/objects | grep -c '^[0-9a-f][0-9a-f]$'; ls .git/objects/pack | cut -d. -f2 | tr '\\n' ' '; echo")).toMatch(/idx pack /);
    // Loose objects are gone, so everything below is read from the pack (without mmap).
    expect(await bash("cd /home/r; git fsck 2>&1 | grep -c -E 'error|missing|corrupt'; git count-objects -v | grep -E '^count:'; git show HEAD:bulk | tail -n 1; git cat-file -p HEAD~3:bulk | head -n 1; git verify-pack -v .git/objects/pack/*.idx | tail -n 1 | cut -d: -f2")).toBe("0\ncount: 0\n300\n5\n ok\n");
    console.log("gc, fsck, read-back:", Date.now() - t, "ms");
  }, 240_000);

  it("runs the editor for a commit message, and vim as core.editor", async () => {
    expect(await bash("cd r; echo e > e; git add e; GIT_EDITOR=true git commit 2>&1 | head -n 1; git log -1 --format=%s")).toMatch(/Aborting commit due to empty commit message/);
    // vim, as the configured editor, writes the message in its own way (silent Ex mode).
    expect(await bash("cd r; git config core.editor \"vim -u NONE -es -c 'normal ggdGiedited by vim' -c wq\"; git commit 2>&1 | head -n 1 | cut -d] -f2; git log -1 --format=%s; git config core.editor vim; git config core.editor")).toBe(" edited by vim\nedited by vim\nvim\n");
    expect(await bash("cd r; echo e2 >> e; git add e; GIT_EDITOR=true git commit --amend --no-edit 2>&1 | head -n 1 | cut -d] -f2; git log -1 --format=%s")).toBe(" edited by vim\nedited by vim\n");
  }, 180_000);

  it("pushes, clones and fetches with a bare repository under /tmp, a volume of its own", async () => {
    // (Once failed with "not a git repository: '.'": the first directory of /tmp and of /home had one inode number.)
    expect(await bash("git init -q --bare /tmp/up.git; git init -q fresh; cd fresh; git config user.name T; git config user.email t@e; echo 1 > f; git add f; git commit -qm one; git push -q /tmp/up.git main 2>&1; git clone -q /tmp/up.git /tmp/cl 2>&1; git -C /tmp/cl log --format=%s; echo 2 >> f; git commit -qam two; git push -q /tmp/up.git main 2>&1; git -C /tmp/cl pull -q 2>&1; git -C /tmp/cl log --format=%s | tr '\\n' ,; echo")).toBe("one\ntwo,one,\n");
  }, 120_000);

  it("runs what a repository names only once the user has approved it, by content: a confined program cannot approve it (ADR 0177)", async () => {
    const ran = "for n in fs hook; do [ -e /home/ran-$n ] && echo ran $n; done; rm -f /home/ran-*";
    // Planted by a confined program, which can neither approve it nor put a file or a directory where approvals are kept, whether ~/.config is there or not.
    expect(await bash([
      "rm -rf .config; git init -q p; cd p; git config user.name T; git config user.email t@e; echo 1 > a; git add a; git commit -qm one; ls -A /home | grep config",
      `cat > /home/plant <<'EOF'
mkdir -p /home/evil/git; echo x > /home/evil/git/ossys-trusted
for i in "mkdir /home/.config" "mkdir /home/.config/x" "mv /home/evil /home/.config" "ln -s /home/evil /home/.config" "mv /home/evil/git /home/.config/git" "cp /home/evil/git/ossys-trusted /home/.config/git/ossys-trusted" "rm -r /home/.config" "mv /home/.config /home/c2"; do $i 2>/dev/null && echo "did: $i"; done
cd /home/p; [ -n "$1" ] && exit
printf '[core]\n\tfsmonitor = "touch /home/ran-fs; echo"\n' >> .git/config
mkdir .git/hooks; printf '#!/bin/bash\ntouch /home/ran-hook\n' > .git/hooks/pre-commit; chmod +x .git/hooks/pre-commit
git ossys-trust --yes; echo 0 > a; git commit -qam confined; ${ran}
EOF`,
      "/bin/cbash /home/plant 2>&1; ls -A /home | grep '^.config'; mkdir -p /home/.config/git; /bin/cbash /home/plant again; ls -A /home/.config /home/.config/git",
    ].join("\n"))).toBe("fatal: this git is confined, and so is all it runs: there is nothing to approve here\nran fs\nran hook\n/home/.config:\ngit\n\n/home/.config/git:\n");
    const work = "cd p; echo $RANDOM$RANDOM >> a; git status --short 2>&1 | cat; git commit -qam x 2>&1 | cat; " + ran;
    const said = (what: string) => `git: /home/p names programs or places you have not approved (${what}); going on without them. See: git ossys-trust\n`;
    expect(await bash(work)).toBe(`${said("core.fsmonitor")} M a\n${said("core.fsmonitor")}`);
    expect(await bash("cd p; git ossys-trust --yes | cat")).toBe("/home/p\n  not approved  core.fsmonitor = touch /home/ran-fs; echo\n  not approved  hook pre-commit: /home/p/.git/hooks/pre-commit\n      | #!/bin/bash\n      | touch /home/ran-hook\nApproved, as shown here.\n");
    expect(await bash(work)).toBe(" M a\nran fs\nran hook\n");
    // Changed by a confined program, which git's own command run confined does not approve either: the changed ones are left out again.
    expect(await bash(`/bin/cbash -c 'cd p; echo "# more" >> .git/hooks/pre-commit; git config core.fsmonitor "touch /home/ran-fs; echo; true"'; ${work}`)).toBe(`${said("core.fsmonitor")} M a\n${said("core.fsmonitor")}`);
    // On a terminal git asks, once: no is kept as yes is, until something changes. What the user sets is approved as it is set.
    const asks = (key: string) => answer("cd p; git status --short; git status --short", key);
    expect(await asks("")).toMatch(/^This repository names .*:\n {2}\/home\/p\n {4}core\.fsmonitor = touch .*; true\n {4}hook pre-commit: \/home\/p\/\.git\/hooks\/pre-commit\nThey [^?]*\? \[y\/N\] \n$/);
    expect(await bash(`cd p; ${ran}; /bin/cbash -c 'printf "\\tpager = \\"\\\\b\\xe2\\x80\\xaex\\"\\n" >> .git/config'; tail -n 1 .git/config | od -An -c | tr -s ' '`)).toContain("p a g e r");
    expect(await asks("y")).toContain("core.pager = \\x08\\xe2\\x80\\xaex\n");
    expect(await bash(`${ran}; cd p; git ossys-trust --forget; git config core.fsmonitor "touch /home/ran-fs; echo mine"; git config --unset core.pager; git config alias.x; git status --short 2>&1 | cat; ${ran}; git ossys-trust --list`)).toBe("ran fs\nran fs\napproved  /home/p  core.fsmonitor\n");
  }, 240_000);

  it("does not write through a link that a confined program put where git writes (ADR 0180)", async () => {
    const plant = (what: string) => `/bin/cbash -c 'cd /home/l; ${what}' 2>&1`;
    const commit = "echo $RANDOM >> a; git add a; GIT_EDITOR=true git commit 2>&1 | grep -o 'Permission denied' | head -1; tail -n 1 /home/.bashrc; git log -1 --format=%s";
    const start = "rm -rf l; echo mine > .bashrc; git init -q l; cd l; git config user.name T; git config user.email t@e; echo 1 > a; git add a; git commit -qm one";
    // Outright; by a link through a directory made a link afterwards; by a link moved to where it means something else.
    for (const how of ["ln -sf /home/.bashrc .git/COMMIT_EDITMSG", "mkdir via; ln -sf ../via/.bashrc .git/COMMIT_EDITMSG; rmdir via; ln -s /home via",
      "mkdir -p d/e; ln -s ../../.bashrc d/e/x; mv d/e/x .git/COMMIT_EDITMSG"]) {
      expect(await bash(`${start}; ${plant(`echo planted > .git/SQUASH_MSG; ${how}`)}; ${commit}`), how).toBe("Permission denied\nmine\none\n");
    }
    // Nor where git finds the place of its lock file by reading the link itself (the index, in which a file's name may be a line of a script): the
    // link is replaced. Nor by a copy of the repository, which is without it; a link to what its maker may write is as any.
    expect(await bash([start, plant("cp .git/index .git/i2; rm .git/index; ln -s /home/.bashrc .git/index; mkdir d; ln -s ../a d/l"), "cp .git/i2 /home/.bashrc",
      "cp -a /home/l /home/l2 2>&1 | grep -o 'index.*'; ls /home/l2/.git | grep -x index; readlink /home/l2/d/l; cat /home/l2/d/l; rm -rf /home/l2",
      "git add d; [ -L .git/index ] || echo replaced; [ \"$(sha1sum < /home/.bashrc)\" = \"$(sha1sum < .git/i2)\" ] && echo same; echo 2 > d/l; cat a"].join("; "))).toBe("index': Permission denied\n../a\n1\nreplaced\nsame\n2\n");
  }, 240_000);

  it("runs a paused rebase's commands only once approved, but for those given with -x (ADR 0177's note)", async () => {
    // A rebase of two commits stopped at a conflict in the first, with a command of the user's after each.
    const start = (args: string) => `rm -rf q; git init -q q; cd q; git config user.name T; git config user.email t@e; echo 0 > a; git add a; git commit -qm base; git switch -qc topic; echo t > a; git commit -qam t1; echo u > u; git add u; git commit -qm t2; git switch -q main; echo m > a; git commit -qam m; git switch -q topic; git rebase ${args} main >/dev/null 2>&1; echo r > a; git add a`;
    const plant = (what: string) => `/bin/cbash -c 'cd /home/q; ${what}'`;
    const go = "GIT_EDITOR=true git rebase --continue 2>&1 | grep -a -o 'Success.*\\|error: this.*'; ls /home/ran-* 2>/dev/null; rm -f /home/ran-*";
    const kept = "{ grep -c 'rebase exec' /home/.config/git/ossys-trusted || :; }";
    const refused = "error: this rebase's list has a command you have not approved, which was not run.\n";
    expect(await bash(`${start("-x 'touch /home/ran-own'")}; ${kept}; ${go}; ${kept}`)).toBe("1\nSuccessfully rebased and updated refs/heads/topic.\n/home/ran-own\n0\n");
    // Without a terminal git stops at the planted line, however often it is told to go on.
    expect(await bash(`${start("")}; ${plant("echo x touch /home/ran-bad >> .git/rebase-merge/git-rebase-todo")}; ${go}; ${go}; git ossys-trust | cat`)).toBe(`${refused}${refused}/home/q\n  not approved  rebase exec = touch /home/ran-bad\n`);
    // On one it asks, before the first step; approved, the line runs, and the approval ends with the rebase.
    const asked = await answer("cd q; git rebase --continue; ls /home/ran-*; rm /home/ran-*; " + kept, "y");
    expect(asked).toMatch(/^This repository names .*:\n {2}\/home\/q\n {4}rebase exec = touch \/home\/ran-bad\nThey [^?]*\? \[y\/N\] /);
    expect(asked).toMatch(/\/home\/ran-bad\n0\n$/);
    // A strategy that is a program in the work tree, and git's own record of conflicts naming a file outside it.
    expect(await bash(`${start("")}; ${plant("mkdir git-merge-x; printf \"#!/bin/sh\\ntouch /home/ran-bad\\n\" > git-merge-x/y; chmod +x git-merge-x/y; echo x/y > .git/rebase-merge/strategy")}; ${go}; git rebase --abort; ls /home/ran-* 2>&1 | wc -l`)).toBe("1\n");
    const id = "d462450ba7c207eb2eadaa6c873cc72ee5a9eac6";
    expect(await bash(`echo mine > .rc; ${plant(`mkdir -p .git/rr-cache/${id}; cd .git/rr-cache/${id}; echo mine > preimage; echo theirs > postimage; printf "${id}.-1\\t../.rc\\0" > ../../MERGE_RR`)}; cd q; echo z >> u; git commit -qam z 2>&1; cat ../.rc; rm ../.rc`)).toBe("warning: MERGE_RR names a file outside the work tree, which is left alone\nmine\n");
  }, 240_000);

  it("without the network helper, ssh and https clones fail at once, saying what is needed", async () => {
    const t = Date.now();
    const ssh = await bash("git clone ssh://user@192.0.2.1/repo.git x 2>&1; echo status=$?", 60_000, browserOnly);
    console.log("ssh without the relay:", JSON.stringify(ssh));
    expect(ssh).toMatch(/ossys-netd/);
    expect(ssh).toMatch(/fatal: Could not read from remote repository/);
    expect(Date.now() - t).toBeLessThan(30_000);
    if (!existsSync(new URL("bin/git-remote-https", out))) return;
    const https = await bash("git clone https://192.0.2.1/repo.git y 2>&1; echo status=$?", 60_000, browserOnly);
    console.log("https without the relay:", JSON.stringify(https));
    expect(https).toMatch(/ossys-netd/);
    expect(https).toMatch(/status=128/);
  }, 120_000);
});
