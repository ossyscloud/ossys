// The `ossys` command: OSSys on the computer, headless in Node.
//
//   ossys run [options] <program> [args...]   run a program in OSSys; its exit status is this command's
//   ossys shell [options]                     bash
//   ossys supervisor [options]                the Supervisor's * prompt
//   ossys publish <!App> [-o out.zip]         check an application and zip it for the registry
import { isAbsolute, relative, resolve, sep } from "node:path";
import * as fs from "node:fs";
import type { FsFileswitch } from "@ossys/abi";
import { CHECKS, publish } from "./publish.ts";
import { keepImage, written } from "./cache.ts";
import { boot, run, type Mount } from "./system.ts";

const HELP = `usage: ossys <command> ...

  run [options] <program> [args...]  Run a program in OSSys (a path, or a name looked for in /bin and /usr/bin);
                                     its exit status is this command's (128 + a signal that ended it).
  shell [options]                    bash, on this terminal.
  supervisor [options]               The Supervisor's * prompt (exit leaves it).
  publish <!App> [-o out.zip]        Check an application and zip it as the registry will take it.

Options for run, shell and supervisor:
  --image <dir|url>        The system image (default: .cache/img, which pnpm image builds).
  --mount <dir>:<path>[:ro]  A directory of this computer at <path> in OSSys (read-only with :ro). Repeatable.
  --env NAME=value         A variable for the program, beside the system's. Repeatable.
  --option NAME=value      A stored option, as Configure keeps it in Boot.json (personalities.confined=linux-x86_64:
                           confine Linux programs). Repeatable.
  --cwd <path>             Where the program starts (default: where this command was run, if that is in a
                           mounted directory; else the first mount's path; else /home).
  --services               Services too: /sys/services is read and services start on demand (the Log service
                           on /dev/log for logger and logread, Fetch). Not X, which needs the desktop.
  --no-cache               Keep nothing on disk: the image's blobs are kept unpacked, between runs, in
                           $XDG_CACHE_HOME/ossys (~/.cache/ossys), so a second run starts sooner.
  --verbose                What the kernel and modules log, on standard error.

The network is this computer's: TCP, UDP and names go straight out (no ossys-netd needed), so curl, git, ssh,
wget and pip work; ICMP does not (ping times HTTPS round trips). /home and /tmp are memory: lost at exit.
`;

/** What `run`, `shell` and `supervisor` take before the program. */
interface Common { image?: string; mounts: Mount[]; env: [string, string][]; options: [string, string][]; cwd?: string; verbose: boolean; services: boolean; cache: boolean }

function fail(message: string): never {
  process.stderr.write(`ossys: ${message}\n`);
  process.exit(2);
}

/** Reads the options from the front of `args`; returns them and what follows. */
function options(args: string[]): [Common, string[]] {
  const o: Common = { mounts: [], env: [], options: [], verbose: false, services: false, cache: true };
  let i = 0;
  const value = (name: string) => args[++i] ?? fail(`${name} needs a value`);
  for (; i < args.length; i++) {
    const a = args[i]!;
    const [flag, inline] = a.startsWith("--") && a.includes("=") && !a.startsWith("--env") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    const take = (name: string) => inline ?? value(name);
    if (flag === "--image") o.image = take("--image");
    else if (flag === "--mount") o.mounts.push(mount(take("--mount")));
    else if (flag === "--env") {
      const v = a.startsWith("--env=") ? a.slice(6) : value("--env");
      const eq = v.indexOf("=");
      if (eq < 1) fail(`--env ${v}: NAME=value`);
      o.env.push([v.slice(0, eq), v.slice(eq + 1)]);
    } else if (flag === "--option") {
      const v = take("--option");
      const eq = v.indexOf("=");
      if (eq < 1) fail(`--option ${v}: NAME=value`);
      o.options.push([v.slice(0, eq), v.slice(eq + 1)]);
    } else if (flag === "--cwd") o.cwd = take("--cwd");
    else if (flag === "--verbose" || flag === "-v") o.verbose = true;
    else if (flag === "--services") o.services = true;
    else if (flag === "--no-cache") o.cache = false;
    else if (flag === "--") { i++; break; }
    else if (a.startsWith("-") && a !== "-") fail(`unknown option ${a} (ossys --help)`);
    else break;
  }
  return [o, args.slice(i)];
}

/** `<dir>:<path>[:ro]`. */
function mount(spec: string): Mount {
  let readOnly = false;
  let s = spec;
  if (s.endsWith(":ro")) { readOnly = true; s = s.slice(0, -3); } else if (s.endsWith(":rw")) s = s.slice(0, -3);
  const colon = s.lastIndexOf(":");
  if (colon < 1) fail(`--mount ${spec}: <dir>:<path>[:ro]`);
  const dir = resolve(s.slice(0, colon));
  const at = s.slice(colon + 1).replace(/\/+$/, "");
  if (!isAbsolute(at) || at === "" || at.split("/").includes("..")) fail(`--mount ${spec}: the path in OSSys must be absolute, and not /`);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) fail(`--mount ${spec}: ${dir} is not a directory`);
  if (["/dev", "/proc", "/home", "/tmp"].includes(at)) fail(`--mount ${spec}: ${at} is the system's`);
  return { dir, at, readOnly };
}

/** Where this command was run, as a path in OSSys, if that is inside a mounted directory (the innermost mount). */
function here(mounts: Mount[]): string | undefined {
  let cwd: string;
  try { cwd = fs.realpathSync(process.cwd()); } catch { return undefined; }
  let best: { at: string; within: string; depth: number } | undefined;
  for (const m of mounts) {
    let dir: string;
    try { dir = fs.realpathSync(m.dir); } catch { continue; }
    const within = relative(dir, cwd);
    if (within.startsWith("..") || isAbsolute(within)) continue;
    if (!best || dir.length > best.depth) best = { at: m.at, within, depth: dir.length };
  }
  return best && (best.within ? `${best.at}/${best.within.split(sep).join("/")}` : best.at);
}

async function system(o: Common, argv: string[]): Promise<number> {
  if (o.cache) keepImage();
  // Each worker thread (the kernel's, a module's, a program's) pipes its output into these two streams, which puts an
  // 'error' and a 'close' listener on each for as long as it lives: more than ten at once is usual, and not a leak.
  process.stdout.setMaxListeners(0);
  process.stderr.setMaxListeners(0);
  const status = await booted(o, argv);
  await written();
  return status;
}

async function booted(o: Common, argv: string[]): Promise<number> {
  let sys;
  try {
    sys = await boot({ image: o.image, mounts: o.mounts, services: o.services, options: o.options, ...(o.verbose ? { log: (line: string) => process.stderr.write(`[ossys] ${line}\n`) } : {}) });
  } catch (e) {
    process.stderr.write(`ossys: ${(e as Error).message}\n`);
    return 70;
  }
  const tty: [boolean, boolean, boolean] = [process.stdin.isTTY === true, process.stdout.isTTY === true, process.stderr.isTTY === true];
  const program = argv[0]!.includes("/") ? argv[0]! : await found(sys, argv[0]!);
  return run(sys, { argv: [program, ...argv.slice(1)], cwd: o.cwd ?? here(o.mounts) ?? o.mounts[0]?.at, env: o.env, stdio: { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, tty } });
}

/** A name without a slash, looked for as a shell would on the system's PATH (the usual places). */
async function found(sys: Awaited<ReturnType<typeof boot>>, name: string): Promise<string> {
  const fsw = await sys.client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3");
  const root = await fsw.rootAsync();
  if (!root.ok) return `/bin/${name}`;
  try {
    for (const dir of ["bin", "usr/bin", "usr/local/bin"]) {
      const st = await root.value.statAtAsync(`${dir}/${name}`);
      if (st.ok) return `/${dir}/${name}`;
    }
    return `/bin/${name}`;
  } finally { await root.value.dropAsync(); }
}

export async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (!command || command === "--help" || command === "-h" || command === "help") { process.stdout.write(HELP); return command ? 0 : 2; }
  if (command === "run") {
    const [o, argv] = options(rest);
    if (argv.length === 0) fail("run: which program? (ossys run /bin/echo hello)");
    return system(o, argv);
  }
  if (command === "shell" || command === "supervisor") {
    const [o, argv] = options(rest);
    if (argv.length) fail(`${command} takes no arguments (ossys run /bin/bash ... for those)`);
    return system(o, command === "shell" ? ["/bin/bash"] : ["/bin/supervisor"]);
  }
  if (command === "publish") {
    let dir: string | undefined, out: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "-o" || a === "--output") out = rest[++i] ?? fail("-o needs a file");
      else if (a === "--help") { process.stdout.write(`usage: ossys publish <!App> [-o out.zip]\n\nChecks:\n${CHECKS.map((c) => `  - ${c}`).join("\n")}\n`); return 0; }
      else if (dir === undefined) dir = a;
      else fail(`publish: one application at a time (${a})`);
    }
    if (!dir) fail("publish: which application? (ossys publish path/to/!App)");
    const r = publish(dir, out);
    for (const p of r.problems) process.stderr.write(`${p.error ? "error" : "warning"}: ${p.message}\n`);
    if (!r.out) { process.stderr.write("ossys: nothing written\n"); return 1; }
    process.stdout.write(`${r.out}: ${r.info!.name} ${r.info!.version}, ${r.entries} entries, ${r.bytes} bytes\n`);
    return 0;
  }
  return fail(`no command ${command} (ossys --help)`);
}
