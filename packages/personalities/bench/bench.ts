// The performance baseline, measured on the whole stack in Node:
//   node packages/personalities/bench/bench.ts [--reps=N] [--only=name,name]
// Small measurements are made by scripts/bench/bench.c inside OSSys; the larger ones time real
// programs (ls, cp, python, git) with bash's `time`. Results go to .cache/bench/node.json and as
// a table to the terminal. A repeated figure is the median, with its spread.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { FsOpenFlags, type Client, type TunnelTunnel } from "@ossys/abi";
import { NodeRelay } from "@ossys/modules/node";
import { ETC, loopbackServers } from "../test/net-helpers.ts";
import { bootStack, type Stack } from "../test/stack.ts";
import { keyPair, WgPeer } from "../test/wg-peer.ts";

const root = new URL("../../../", import.meta.url);
const ports = new URL(".cache/ports/out/", root);
const args = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => { const [k, v] = a.slice(2).split("="); return [k!, v ?? "1"]; }));
const REPS = Number(args.reps ?? 5);
const only = args.only?.split(",");

// ---- Build the helper programs -------------------------------------------------------------
const programs = new URL(".cache/bench/", root);
mkdirSync(programs, { recursive: true });
for (const name of ["bench", "nop"]) {
  execFileSync(new URL("toolchains/musl/ossys-cc", root).pathname, ["-O2", "-w", "-Wl,--strip-all", "-o", new URL(`${name}.wasm`, programs).pathname, new URL(`scripts/bench/${name}.c`, root).pathname], { stdio: "inherit" });
}

// ---- Boot a stack with everything the measurements need --------------------------------------
function tree(dir: URL, prefix: string, files: Record<string, URL>, keep: (name: string) => boolean = () => true) {
  for (const name of readdirSync(dir)) {
    const url = new URL(name, dir);
    if (statSync(url).isDirectory()) tree(new URL(`${name}/`, dir), `${prefix}/${name}`, files, keep);
    else if (keep(name)) files[`${prefix}/${name}`] = url;
  }
}
const files: Record<string, URL> = { "bin/bench": new URL("bench.wasm", programs), "bin/nop": new URL("nop.wasm", programs) };
for (const name of ["bash", "sh", "grep"]) files[`bin/${name}`] = new URL(`bin/${name}`, ports);
for (const name of readFileSync(new URL("coreutils.names", ports), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", ports);
const haveGit = existsSync(new URL("bin/git", ports)), havePython = existsSync(new URL("bin/python", ports));
if (haveGit) {
  for (const name of ["git", "git-upload-pack", "git-receive-pack"]) files[`bin/${name}`] = new URL(`bin/${name}`, ports);
  files["etc/gitconfig"] = new URL("packages/image/root/etc/gitconfig", root);
}
if (havePython) {
  files["bin/python"] = new URL("bin/python", ports);
  tree(new URL("usr/", ports), "usr", files);
}
for (const name of ["passwd", "group", "hosts"]) files[`etc/${name}`] = new URL(`packages/image/root/etc/${name}`, root);

// (The volume is given room: the ports under usr/ and a copy of coreutils for each of its names come to most of the default 1 GiB, and the 128 MiB write below was cut short when Perl's library was added.)
const s: Stack = await bootStack(files, {}, { mounts: "/=memfs /dev=devfs /proc=procfs", volumes: "memfs=4g" });
await s.root.createDirAtAsync("etc", 0o755).catch(() => {});

async function bash(script: string, timeout = 300_000): Promise<string> {
  const f = await s.root.openAtAsync("tmp/bench.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`${script}\n`));
  await f.value.dropAsync();
  return s.run("/bin/bash /tmp/bench.sh", timeout);
}
/** The seconds bash's `time` reports for a command, as milliseconds. */
async function timed(cmd: string, timeout = 300_000, cwd = "/"): Promise<number> {
  const out = await bash(`cd ${cwd}; TIMEFORMAT=%R; { time ${cmd} >/dev/null 2>&1; } 2>&1`, timeout);
  const ms = Number(out.trim().split("\n").pop()) * 1000;
  if (!Number.isFinite(ms)) throw new Error(`no time from ${cmd}: ${out}`);
  return ms;
}

// ---- Results ------------------------------------------------------------------------------------
interface Figure { name: string; unit: string; values: number[]; median: number; min: number; max: number; note?: string }
const figures: Figure[] = [];
const median = (v: number[]) => { const a = [...v].sort((x, y) => x - y); return a.length % 2 ? a[(a.length - 1) / 2]! : (a[a.length / 2 - 1]! + a[a.length / 2]!) / 2; };
function record(name: string, unit: string, values: number[], note?: string) {
  figures.push({ name, unit, values, median: median(values), min: Math.min(...values), max: Math.max(...values), note });
}
const wanted = (name: string) => !only || only.some((o) => name.startsWith(o));
async function repeat(name: string, unit: string, reps: number, one: () => Promise<number>, note?: string) {
  if (!wanted(name)) return;
  process.stderr.write(`${name} ... `);
  const values: number[] = [];
  for (let i = 0; i < reps; i++) values.push(await one());
  record(name, unit, values, note);
  process.stderr.write(`${figures.at(-1)!.median.toFixed(2)} ${unit}\n`);
}
/** Runs bench.c in a mode and returns the "name value" pairs it printed. */
async function inside(argv: string, timeout = 300_000): Promise<Record<string, number>> {
  const out = (await s.run(`/bin/bench ${argv}`, timeout)).trim();
  const words = out.split(/\s+/);
  const r: Record<string, number> = {};
  for (let i = 0; i + 1 < words.length; i += 2) r[words[i]!] = Number(words[i + 1]);
  if (Object.values(r).some((v) => Number.isNaN(v))) throw new Error(`bench ${argv}: ${out}`);
  return r;
}
async function pairs(prefix: string, argv: string, units: Record<string, string>, reps: number, timeout?: number, note?: string) {
  if (!wanted(prefix)) return;
  process.stderr.write(`${prefix} ... `);
  const all: Record<string, number[]> = {};
  for (let i = 0; i < reps; i++) for (const [k, v] of Object.entries(await inside(argv, timeout))) (all[k] ??= []).push(v);
  for (const [k, vals] of Object.entries(all)) if (units[k]) record(`${prefix}.${k}`, units[k]!, vals, note);
  process.stderr.write("done\n");
}

// ---- The measurements ---------------------------------------------------------------------------
await pairs("calls", "calls 20000", { getppid_ns: "ns", getpgid_ns: "ns", getsid_ns: "ns", clock_gettime_ns: "ns" }, REPS, undefined,
  "getppid is answered in the process; getpgid and getsid are one call to the kernel (the cost of a call)");
await pairs("io.memfs.4k", "io /tmp 33554432 4096", { write_MBps: "MB/s", read_MBps: "MB/s" }, REPS, undefined, "32 MiB in 4 KiB blocks, in /tmp (MemFS)");
await pairs("io.memfs.1m", "io /tmp 134217728 1048576", { write_MBps: "MB/s", read_MBps: "MB/s" }, REPS, undefined, "128 MiB in 1 MiB blocks");
await pairs("files", "files /tmp/bf 2000", { create_per_s: "/s", stat_per_s: "/s", openclose_per_s: "/s", unlink_per_s: "/s", readdir_ms: "ms" }, REPS, undefined, "2000 files in one directory");
await pairs("pipe", "pipe 3000", { roundtrip_us: "us" }, REPS, undefined, "one byte each way between two processes");
await pairs("fork", "fork 30", { fork_wait_ms: "ms" }, REPS, undefined, "fork of a small process and wait (Asyncify)");
await pairs("spawn.nop", "spawn 20 /bin/nop", { fork_exec_wait_ms: "ms" }, REPS, undefined, "fork + exec + wait of a program that does nothing (warm cache)");
await pairs("spawn.true", "spawn 20 /bin/true", { fork_exec_wait_ms: "ms" }, REPS, undefined, "as above, coreutils' true (2.2 MB)");
await pairs("spawn.posix_spawn.nop", "posix_spawn 20 /bin/nop", { spawn_wait_ms: "ms" }, REPS, undefined, "posix_spawn + wait of a program that does nothing: musl's posix_spawn, run on fork and exec");
await pairs("poll", "poll 60", { two_fds_median_us: "us", two_fds_p90_us: "us", two_fds_max_us: "us", one_fd_median_us: "us", one_fd_p90_us: "us", one_fd_max_us: "us",
  many_fds_median_us: "us", many_fds_p90_us: "us", many_fds_max_us: "us" }, REPS, undefined,
  "latency from a write to poll() returning, on two descriptors, one, and 64 (63 idle)");

// Starting a program through the kernel directly: what the Supervisor does when it is typed at.
await repeat("spawn.supervisor.nop", "ms", Math.max(REPS, 7), async () => { const t = performance.now(); await s.run("/bin/nop", 60_000); return performance.now() - t; },
  "wall time of `/bin/nop` typed at the Supervisor (kernel spawn, no fork): includes up to 5 ms of the harness polling for the prompt");
await repeat("spawn.supervisor.true", "ms", Math.max(REPS, 7), async () => { const t = performance.now(); await s.run("/bin/true", 60_000); return performance.now() - t; }, "as above, coreutils' true");

await repeat("shell.ls-l-bin", "ms", REPS, () => timed("ls -l /bin"), "ls -l of a directory of ~170 entries");
if (wanted("shell.walk")) await bash("mkdir -p /tmp/w; cd /tmp/w; for d in 0 1 2 3 4 5 6 7 8 9; do mkdir -p d$d; for i in 1 2 3 4 5 6 7 8 9 10; do mkdir -p d$d/s$i; seq 1 3 > d$d/s$i/a; seq 1 3 > d$d/s$i/b; done; done");
await repeat("shell.walk-tree", "ms", REPS, () => timed("ls -lR /tmp/w"), "ls -lR of 10 x 10 directories with 2 files each (about 320 entries)");
await repeat("shell.cp-50MiB", "ms", Math.min(REPS, 3), async () => {
  await bash("dd if=/dev/zero of=/home/big bs=1048576 count=50 2>/dev/null; rm -f /home/big2");
  const ms = await timed("cp /home/big /home/big2");
  await bash("rm -f /home/big2");
  return ms;
}, "cp of a 50 MiB file within /home");
await repeat("shell.dd-50MiB-write", "ms", Math.min(REPS, 3), () => timed("dd if=/dev/zero of=/home/big3 bs=1048576 count=50"), "dd of 50 MiB of zeros to /home, in 1 MiB blocks");
await bash("rm -f /home/big /home/big3");

if (havePython) {
  await s.run("/bin/python -c pass", 120_000); // (the first start compiles the program: reported apart)
  await repeat("python.start", "ms", REPS, () => timed("/bin/python -c pass"), "python -c pass, after the first start has been compiled and cached");
  await repeat("python.sum-1e7", "ms", Math.min(REPS, 3), () => timed(`/bin/python -c 'print(sum(range(10**7)))'`, 600_000), "sum(range(10**7)), a compute check");
  await repeat("python.import-json-re", "ms", REPS, () => timed("/bin/python -c 'import json, re, os, sys'"), "start-up with common imports (many small file reads)");
}
if (haveGit) {
  const made = await bash("mkdir -p /home/g; cd /home/g; git init -q .; git config user.name T; git config user.email t@e.c; for d in 0 1 2 3 4 5 6 7 8 9; do mkdir -p d$d; for i in 1 2 3 4 5 6 7 8 9 10; do mkdir -p d$d/s$i; for f in $(seq 1 25); do echo $d$i$f > d$d/s$i/f$f; done; done; done; git add -A; git commit -qm init; ls -R | wc -l", 900_000);
  const count = (await bash("cd /home/g; git ls-files | wc -l")).trim();
  if (Number(count) < 100) throw new Error(`the git repository was not made: ${made}`);
  const probe = await bash("( cd /home/g && git status 2>&1 | head -n 3 )");
  if (!probe.includes("On branch")) throw new Error(`git status does not work here: ${probe}`);
  await repeat("git.status-clean", "ms", REPS, () => timed("git status", 300_000, "/home/g"), `git status in a clean repository of ${count} files`);
  await bash("cd /home/g; for i in 1 2 3; do echo x >> d1/s1/f$i; done; touch d2/new");
  await repeat("git.status-dirty", "ms", REPS, () => timed("git status", 300_000, "/home/g"), "the same with three changed files and one new one");
}

// A WireGuard tunnel: a 4 MB TCP echo through it and the same by the relay alone, in a stack of its own with the tests'
// relay and the tests' peer (in this thread, so its own work is in the figure), as "The sitting, 7" of
// docs/perf-baseline.md measured it. The two alternate, after one of each that is not counted.
const tunneld = new URL("bin/tunneld", ports), tunneltest = new URL(".cache/programs/posix/tunneltest.wasm", root);
if (wanted("tunnel") && existsSync(tunneld) && existsSync(tunneltest)) {
  process.stderr.write("tunnel ... ");
  const relay = new NodeRelay(), servers = await loopbackServers(), own = keyPair();
  const peer = new WgPeer(own.publicKey, "10.9.0.1");
  await peer.start();
  const t = await bootStack({ "bin/tunneltest": tunneltest, "bin/tunneld": tunneld, "sys/services/tunnel.json": new URL("packages/image/root/sys/services/tunnel.json", root), ...ETC },
    { net: relay.port(), options: [["network.token", relay.token]] });
  if (!(await t.kernel.load("services")).ok) throw new Error("the Services module did not load");
  let client!: Client;
  await t.kernel.install({ manifest: { title: "TunnelBench", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:tunnel/tunnel@0.2"] }, init: (ctx) => { client = ctx.client; return {}; } });
  const tunnel = await client.lookupAsync<TunnelTunnel>("ossys:tunnel/tunnel@0.2");
  const set = await tunnel.setConfigAsync({ privateKey: own.privateKey, addresses: [{ ip: Uint8Array.of(10, 9, 0, 2), bits: 32 }], dns: [], mtu: 1420, publicKey: peer.keys.publicKey,
    presharedKey: new Uint8Array(0), endpoint: `127.0.0.1:${peer.port}`, allowedIps: [{ ip: Uint8Array.of(10, 9, 0, 0), bits: 24 }], keepalive: 0 });
  if (!set.ok) throw new Error(`the tunnel's configuration: ${set.error}`);
  const echo = async (to: string) => {
    const out = await t.run(`/bin/tunneltest echo ${to} 4000000`, 120_000);
    const ms = /^echo ok 4000000 (\d+) ms/.exec(out);
    if (!ms) throw new Error(`tunneltest echo ${to}: ${out}`);
    return Number(ms[1]);
  };
  const through: number[] = [], alone: number[] = [];
  for (let i = -1; i < REPS; i++) {
    const a = await echo("10.9.0.1 7"), b = await echo(`127.0.0.1 ${servers.tcp}`);
    if (i >= 0) { through.push(a); alone.push(b); }
  }
  record("tunnel.echo-4MB", "ms", through, "a 4 MB TCP echo through a WireGuard tunnel (tunneltest's own time, connect to the last byte back): the tests' relay, and the tests' peer in this thread");
  record("tunnel.relay-echo-4MB", "ms", alone, "the same echo by the relay alone, to a server on 127.0.0.1");
  process.stderr.write(`${figures.at(-2)!.median.toFixed(0)} ms, by the relay alone ${figures.at(-1)!.median.toFixed(0)} ms\n`);
  await tunnel.clearAsync();
  relay.kill();
  peer.close();
  await servers.close();
}

// ---- Report ---------------------------------------------------------------------------------------
const machine = { date: new Date().toISOString(), node: process.version, cpu: cpus()[0]?.model, cores: cpus().length, reps: REPS };
mkdirSync(new URL(".cache/bench/", root), { recursive: true });
writeFileSync(new URL(".cache/bench/node.json", root), JSON.stringify({ machine, figures }, null, 1));
const fmt = (n: number) => (n >= 1000 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2));
console.log(`\n${"figure".padEnd(34)} ${"median".padStart(10)} ${"min".padStart(10)} ${"max".padStart(10)}  unit`);
for (const f of figures) console.log(`${f.name.padEnd(34)} ${fmt(f.median).padStart(10)} ${fmt(f.min).padStart(10)} ${fmt(f.max).padStart(10)}  ${f.unit}`);
console.log(`\n${machine.cpu} x ${machine.cores}, ${machine.node}, ${machine.date}`);
process.exit(0);
