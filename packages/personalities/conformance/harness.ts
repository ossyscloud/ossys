// Shared by the conformance runner and the probe: boots the whole stack in Node the way the
// browser boots it (the same mounts, the image's /etc, a shell and a few tools), and runs one program.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { FsOpenFlags } from "@ossys/abi";
import { bootStack, type Stack } from "../test/stack.ts";

export const root = new URL("../../../", import.meta.url);
export type Status = "pass" | "fail" | "timeout" | "crash" | "nobuild";
export interface Result { status: Status; exit: number | null; ms: number; output: string }

const cache = new Map<string, Uint8Array>();
function cached(name: string, dir: URL): Uint8Array {
  if (!cache.has(name)) cache.set(name, readFileSync(new URL(name, dir)));
  return cache.get(name)!;
}

/** Writes a file into the stack's tree (a path relative to the root, directories existing). */
export async function install(s: Stack, path: string, bytes: Uint8Array, mode = 0o755): Promise<void> {
  const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, mode);
  if (!f.ok) throw new Error(`install ${path}: ${f.error}`);
  await f.value.writeAsync(bytes);
  await f.value.dropAsync();
}

/** A stack with the browser's mounts, the image's /etc, and a shell and a few tools in /bin. */
export async function boot(): Promise<Stack> {
  const s = await bootStack({}, {}, { mounts: "/=memfs /dev=devfs /proc=procfs" });
  for (const dir of ["bin", "etc", "sys"]) await s.root.createDirAtAsync(dir, 0o755);
  const etc = new URL("packages/image/root/etc/", root);
  // (Only the files: etc/ssl holds a link.)
  for (const f of readdirSync(etc)) if (statSync(new URL(f, etc)).isFile()) await install(s, `etc/${f}`, readFileSync(new URL(f, etc)), 0o644);
  const ports = new URL(".cache/ports/out/bin/", root);
  for (const [name, from] of [["sh", "sh"], ["bash", "bash"], ...["echo", "cat", "true", "false", "env"].map((n) => [n, "coreutils"])] as const) {
    if (existsSync(new URL(from, ports))) await install(s, `bin/${name}`, cached(from, ports));
  }
  // As the image has them (packages/image/src/cli.ts): /usr/bin/env and /usr/bin/sh, other names for /bin's.
  await s.root.createDirAtAsync("usr", 0o755);
  await s.root.createDirAtAsync("usr/bin", 0o755);
  for (const [name, from] of [["env", "coreutils"], ["sh", "sh"]] as const) {
    if (existsSync(new URL(from, ports))) await install(s, `usr/bin/${name}`, cached(from, ports));
  }
  return s;
}

/**
 * Runs a program from the Supervisor and says what happened. The Supervisor prints "Return code N"
 * when a program ends non-zero. On a timeout the program is interrupted; `wedged` means the
 * Supervisor did not come back, so the stack is no use any more.
 */
export async function runProgram(s: Stack, wasm: URL, prog: string, timeoutMs: number, args = ""): Promise<{ result: Result; wedged: boolean }> {
  const t0 = performance.now();
  await install(s, `bin/${prog}`, readFileSync(wasm));
  const since = s.host.output().length;
  try {
    const raw = await s.run(`/bin/${prog}${args ? ` ${args}` : ""}`, timeoutMs);
    const m = /Return code (-?\d+)\s*$/.exec(raw);
    const exit = m ? Number(m[1]) : 0;
    const crashed = /trap|unreachable|out of bounds|RuntimeError|crash|terminated by signal|Killed|Segmentation|signature mismatch/i.test(raw) && exit !== 0;
    return { result: { status: exit === 0 ? "pass" : crashed ? "crash" : "fail", exit, ms: Math.round(performance.now() - t0), output: raw.slice(0, 200_000) }, wedged: false };
  } catch {
    const shown = s.host.output().slice(since);
    const before = s.host.output().length;
    s.host.type("\x03");
    let back = false;
    for (let i = 0; i < 100 && !back; i++) { await new Promise((r) => setTimeout(r, 50)); back = s.host.output().slice(before).endsWith("*"); }
    return { result: { status: "timeout", exit: null, ms: Math.round(performance.now() - t0), output: shown.slice(-20_000) }, wedged: !back };
  }
}
