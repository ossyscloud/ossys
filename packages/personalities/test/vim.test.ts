// Vim (toolchains/ports/vim) running on the whole stack in Node, without a screen: `vim -es`
// takes its commands from the command line. tests/e2e/vim.spec.ts drives it on a terminal.
import { existsSync, readdirSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { bootStack, type Stack } from "./stack.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
if (!existsSync(new URL("bin/vim", out))) throw new Error("The ports are not built. Run: pnpm image");

let s: Stack;

beforeAll(async () => {
  const files: Record<string, URL> = {};
  for (const name of ["bash", "sh", "vim", "vi", "xxd"]) files[`bin/${name}`] = new URL(`bin/${name}`, out);
  for (const name of ["cat", "sort", "head", "ls"]) files[`bin/${name}`] = new URL("bin/coreutils", out);
  // Vim's runtime files, and the system vimrc from the image.
  const share = new URL("usr/share/vim/", out);
  for (const name of readdirSync(share, { recursive: true, encoding: "utf8" })) {
    if (name.endsWith(".vim")) files[`usr/share/vim/${name}`] = new URL(name, share);
  }
  files["usr/share/vim/vimrc"] = new URL("../../image/root/usr/share/vim/vimrc", import.meta.url);
  s = await bootStack(files);
}, 60_000);

/** Runs a script with bash from the Supervisor and returns what it printed. */
async function bash(script: string): Promise<string> {
  const f = await s.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`${script}\n`));
  await f.value.dropAsync();
  return s.run("/bin/bash /tmp/script.sh", 60_000);
}

describe("vim", () => {
  it("edits a file from commands", async () => {
    expect(await bash("vim -u NONE -es -c 'normal ihello from vim' -c 'normal otwo' -c wq /tmp/v.txt; echo status=$?; cat /tmp/v.txt")).toBe("status=0\nhello from vim\ntwo\n");
    // Setting 'undolevels' closes an undo block, as a pause in typing would: the undo takes back the dd alone.
    expect(await bash("vim -u NONE -es -c '%s/hello/goodbye/' -c 'let &ul = &ul' -c 'normal Gdd' -c undo -c 'g/two/normal Athree' -c x /tmp/v.txt; cat /tmp/v.txt")).toBe("goodbye from vim\ntwothree\n");
    expect(await bash("vi --version | head -n 1; ls /tmp | cat")).toMatch(/^VIM - Vi IMproved 9\.2 .*\nscript\.sh\nv\.txt\n$/);
  }, 60_000);

  it("runs shell commands and filters", async () => {
    expect(await bash("vim -u NONE -es -c '!echo from the shell > /tmp/vs.txt' -c q; cat /tmp/vs.txt")).toBe("from the shell\n");
    expect(await bash("printf 'c\\nb\\na\\n' > /tmp/vf.txt; vim -u NONE -es -c '%!sort' -c wq /tmp/vf.txt; cat /tmp/vf.txt")).toBe("a\nb\nc\n");
    expect(await bash("vim -u NONE -es -c 'call writefile(systemlist(\"echo captured\"), \"/tmp/vc.txt\")' -c q; cat /tmp/vc.txt")).toBe("captured\n");
    expect(await bash("echo ossys | xxd | cat")).toBe("00000000: 6f73 7379 730a                           ossys.\n");
  }, 60_000);

  it("finds file types and loads their syntax files, with the system vimrc", async () => {
    // Batch mode reads no vimrc unless it is told to, and has no colours, so syntax is not on by itself.
    const note = `-u /usr/share/vim/vimrc -c 'syntax on' -c 'call writefile([&filetype . "/" . &syntax . "/" . &backspace . "/" . v:errmsg], "/tmp/ft.txt", "a")' -c q`;
    const names = ["a.py", "a.c", "a.sh", "a.md", "a.json", "a.js", "a.html", "a.ts", "a.vim", "Makefile"];
    const shown = await bash(`cd /tmp; for f in ${names.join(" ")}; do echo x > $f; vim -es ${note} $f; done; cat ft.txt`);
    expect(shown.split("\n")).toEqual([...["python", "c", "sh", "markdown", "json", "javascript", "html", "typescript", "vim", "make"].map((t) => `${t}/${t}/indent,eol,start/`), ""]);
  }, 120_000);

  it("has every file its syntax files ask for", async () => {
    // Sets each file type the image has a syntax file for, and notes any error.
    const script = [
      "for f in glob($VIMRUNTIME . '/syntax/*.vim', 0, 1)",
      "  let name = fnamemodify(f, ':t:r')",
      "  if index(['syntax', 'synload', 'syncolor', 'nosyntax', 'manual'], name) >= 0 | continue | endif",
      "  enew!",
      "  let problem = ''",
      "  try",
      "    execute 'setfiletype ' . name",
      "  catch",
      "    let problem = v:exception . ' at ' . v:throwpoint",
      "  endtry",
      "  call writefile([name . ' ' . &syntax . ' ' . problem], '/tmp/syn.txt', 'a')",
      "endfor",
    ].join("\n");
    const shown = await bash(`cat > /tmp/syn.vim <<'EOF'\n${script}\nEOF\nvim -es -u /usr/share/vim/vimrc -c 'syntax on' -S /tmp/syn.vim -c q; cat /tmp/syn.txt`);
    const lines = shown.trimEnd().split("\n");
    expect(lines.length).toBeGreaterThan(40);
    expect(lines.filter((l) => !/^(\S+) \1 ?$/.test(l))).toEqual([]);
    expect(s.kernel.processes()).toEqual([]);
  }, 120_000);
});
