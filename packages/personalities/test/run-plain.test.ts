// The Filer's reading of an application's !Run of the plain form (packages/apps/!Filer/plain.c),
// compiled on its own as programs/posix/plaintest.c and run on the whole stack, held to the cases launch.ts is held to
// (packages/modules/test/launch.test.ts): the two readings cannot drift.
import { existsSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { bootStack, type Stack } from "./stack.ts";

const program = new URL("../../../.cache/programs/posix/plaintest.wasm", import.meta.url);
if (!existsSync(program)) throw new Error("plaintest is not built. Run: pnpm programs");

interface Case { name: string; script: string; path?: string; app?: string; expect: unknown }
const { cases } = JSON.parse(readFileSync(new URL("../../modules/test/fixtures/plain-run.json", import.meta.url), "utf8")) as { cases: Case[] };

let s: Stack;
// (sh, env and tr, for holding /home/!Boot's reading to sh's.)
const ports = new URL("../../../.cache/ports/out/", import.meta.url);
beforeAll(async () => {
  s = await bootStack({ "bin/plaintest": program, "bin/sh": new URL("bin/sh", ports), "bin/env": new URL("bin/coreutils", ports), "bin/tr": new URL("bin/coreutils", ports) });
}, 60_000);

async function write(path: string, text: string) {
  const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(text));
  await f.value.dropAsync();
}

describe("the Filer's reading of a !Run", () => {
  it("makes of each case what launch.ts makes of it", async () => {
    let list = "";
    for (const [i, c] of cases.entries()) {
      await write(`tmp/case${i}`, c.script);
      list += `/tmp/case${i}\t${c.path ?? "/apps/!Ex/!Run"}\t${c.app ?? "/apps/!Ex"}\n`;
    }
    await write("tmp/cases", list);
    const lines = (await s.run("/bin/plaintest /tmp/cases", 30_000)).trimEnd().split("\n");
    expect(lines.map((line, i) => [cases[i]!.name, JSON.parse(line)])).toEqual(cases.map((c) => [c.name, c.expect]));
  }, 60_000);
});

// /home/!Boot's scripts: what the Filer makes of one of the plain form, held to what sh makes of the
// same script sourced with the same environment (what it then exports); and those that are more than that, left to sh.
interface BootCase { name: string; script: string; plain: boolean; filer?: string[][] }
const bootCases: BootCase[] = [
  { name: "the CHOICES line", script: '#!/bin/sh\n# a comment\nexport CHOICES="$APP/Choices"\n', plain: true },
  { name: "export of values with variables", script: 'export X="$A two" Y=$A Z=${A}x\n', plain: true },
  { name: "an assignment of a new name stays the script's until exported", script: "B=5\nC=$B\nexport C\n", plain: true },
  { name: "an assignment to a name the environment has is exported", script: "A=changed\n", plain: true },
  { name: "unset", script: "unset A\nunset NEVER\n", plain: true },
  { name: "single quotes and mixed quoting", script: "export D='x y'\"$A\"z\n", plain: true },
  { name: "an assignment is not split", script: "F=$SPACED\nexport F\n", plain: true },
  { name: "PATH extended", script: 'export PATH="$PATH:$HOME/bin"\n', plain: true },
  { name: "export NAME of a variable set before", script: "G=seven\nexport G\n", plain: true },
  { name: "filer lines", script: 'export X=1\nfiler sprites "$APP/!Sprites"\nfiler barname "$X"\n', plain: true, filer: [["filer", "sprites", "/home/!Boot/!Sprites"], ["filer", "barname", "1"]] },
  { name: "an unquoted variable sh may split, in export", script: "export E=$SPACED\n", plain: false },
  { name: "a command", script: "if true; then export G=1; fi\n", plain: false },
  { name: "a command after an assignment", script: "H=1 true\n", plain: false },
  { name: "a command substitution", script: "export I=$(date)\n", plain: false },
  { name: "another program", script: "echo hello\n", plain: false },
];

describe("the Filer's reading of /home/!Boot's scripts", () => {
  it("does what sh does with those of the plain form, and leaves the rest to sh", async () => {
    const start = "env -i A=one 'SPACED=a b' HOME=/home PATH=/bin:/usr/bin 'APP=/home/!Boot'";
    const strip = (env: Record<string, string>) => Object.fromEntries(Object.entries(env).filter(([n]) => !["PWD", "OLDPWD", "SHLVL", "_"].includes(n)));
    for (const [i, c] of bootCases.entries()) {
      await write(`tmp/boot${i}`, c.script);
      await write(`tmp/boot${i}.sh`, `${start} /bin/plaintest --boot /tmp/boot${i} '/home/!Boot'\n${start} /bin/sh -c '. /tmp/boot${i}; echo; env -0 | tr "\\0" "\\n"'\n`);
      const out = await s.run(`/bin/sh /tmp/boot${i}.sh`, 30_000);
      const [first = "", ...rest] = out.replace(/\r/g, "").split("\n");
      const read = JSON.parse(first) as { filer: string[][]; env: Record<string, string> } | null;
      expect([c.name, read !== null]).toEqual([c.name, c.plain]);
      if (!read) continue;
      const bySh = Object.fromEntries(rest.slice(rest.indexOf("") + 1).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
      expect([c.name, strip(read.env)]).toEqual([c.name, strip(bySh)]);
      if (c.filer) expect(read.filer).toEqual(c.filer);
    }
  }, 120_000);
});
