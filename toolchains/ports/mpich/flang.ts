// flang for the build machine: a Fortran compiler command that runs the flang that ships (.cache/ports/llvm/root, a
// program of OSSys's) on OSSys's whole stack in Node, with this checkout mounted at its own path and the command's
// directory as the current one. So MPICH's configure and make compile Fortran as they would anywhere, and the .mod
// files are by the flang that will read them. About 2 seconds a run, most of it starting.
//
//   node flang.ts <flang's arguments>        compiles (-c, -E, -S, --version, ...)
//
// Without one of those it links: each source is compiled, then ossys-cc links the objects with flang's runtime.
// Nothing outside the checkout is seen (but /usr, which is the compilers'). Needs no image.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Client } from "@ossys/abi";
import { nodeFs } from "../../../packages/cli/src/nodefs.ts";
import { run, type System } from "../../../packages/cli/src/system.ts";
import { createTestHost } from "../../../packages/kernel/src/testing.ts";
import { nodeKernel } from "../../../packages/personalities/src/node/host.ts";

const repo = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const llvm = process.env.OSSYS_FLANG_ROOT ?? join(repo, ".cache/ports/llvm/root/usr");

async function system(): Promise<System> {
  const host = createTestHost();
  process.stdout.setMaxListeners(0);
  process.stderr.setMaxListeners(0);
  const { kernel, workers } = nodeKernel(host, { user: { uid: 1000, gid: 1000, groups: [] }, modules: { nodefs: nodeFs([{ dir: repo, readOnly: false }, { dir: llvm, readOnly: true }]) } });
  const failed = await kernel.boot([
    ["fileswitch", `/=ramfs /tmp=ramfs /dev=devfs /proc=procfs ${repo}=node0 /usr=node1,ro user=user:1000:1000`],
    ["memfs", "ramfs=1g"], "console", "devfs", ["procfs", "user=user:1000:1000"], "nodefs", ["env", "user=user:1000:1000"], "sync", ["personalities", "user=user:1000:1000"],
  ]);
  if (failed.length) throw new Error(`flang.ts: could not load ${failed.map((f) => `${f.name} (${f.error})`).join(", ")}\n${host.logs.join("\n")}`);
  let client!: Client;
  await kernel.install({
    manifest: { title: "Flang", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [],
      imports: ["ossys:fs/fileswitch@0.3", "ossys:kernel/process@0.4", "ossys:io/console@0.1", "ossys:system/env@1.1", "ossys:system/personalities@0.3"] },
    init: (ctx) => { client = ctx.client; return {}; },
  });
  return { kernel, host, client, workers };
}

const args = process.argv.slice(2);
const stdio = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, tty: [false, false, false] as [boolean, boolean, boolean] };
const sys = await system();
const flang = (argv: string[]) => run(sys, { argv: ["/usr/bin/flang", ...argv], cwd: process.cwd(), stdio });

if (args.length === 0 || args.some((a) => ["-c", "-E", "-S", "--version", "-v", "-V", "-dumpversion", "-dumpmachine", "-fsyntax-only"].includes(a))) process.exit(await flang(args));

const SOURCE = /\.(f|for|f90|f95|f03|f08|F|F90|F95|F03|F08)$/;
const objects = mkdtempSync(join(repo, ".cache/ports/flang-"));
let status = 0;
try {
  const compile: string[] = [], link: string[] = [];
  const sources: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (SOURCE.test(a)) { sources.push(a); link.push(join(objects, `${basename(a)}.o`)); }
    else if (a === "-o") link.push(a, args[++i]!);
    else if (a === "-J" || a === "-module-dir" || a === "-I") compile.push(a, args[++i]!);
    else if (/^-(l|L|Wl,)/.test(a) || /\.(o|a|lo|la)$/.test(a)) link.push(a);
    else compile.push(a);
  }
  for (const s of sources) status ||= await flang(["-c", ...compile, s, "-o", join(objects, `${basename(s)}.o`)]);
  if (!status) status = spawnSync(join(repo, "toolchains/musl/ossys-cc"), [...link, `-L${llvm}/lib/flang`, "-lflang_rt.runtime", "-lm"], { stdio: "inherit" }).status ?? 1;
} finally { rmSync(objects, { recursive: true, force: true }); }
process.exit(status);
