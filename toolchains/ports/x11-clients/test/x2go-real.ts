// x2go against a real X2Go server, inside OSSys on the whole stack in Node: the real /bin/x2go, OpenSSH's ssh,
// nxproxy and Xossys, reaching the server through a relay in this process. Not part of `pnpm check`: it needs an
// X2Go server with XFCE (or LXDE) whose user `tester` takes the key X2GO_REAL_KEY (a throwaway Debian container with
// x2goserver, x2goserver-xsession, XFCE, x11-utils and sshd does), on a network this process reaches by name. In
// the build environment, after `pnpm image`:
//
//   X2GO_REAL_KEY=<key file> [X2GO_REAL_DENSITY=2] node toolchains/ports/x11-clients/test/x2go-real.ts
//
// It plays the page and the user as Xossys's test does: takes each present from the session window's surface,
// resizes the window when x2go-real-in.sh asks, closes it to suspend, and writes a PNG of the window at each
// measurement (into X2GO_REAL_SHOTS, if set). It then prints the table of sizes: the window, Xossys's screen, the
// agent's window on it and the session's screen on the server, which must all agree but the screen, and the agent's
// full-screen flag, which must be 0.
//
// Environment: X2GO_REAL_HOST (the server's name, x2gorig), X2GO_REAL_KEY (the private key, a file), X2GO_REAL_DENSITY
// (1 or 2), X2GO_REAL_DESKTOP (the desktop's size, desktop pixels: 1600x936), X2GO_REAL_GEOM / _GEOM2 (x2go -g at the
// start and the resume, desktop pixels), X2GO_REAL_SIZES (the sizes the window is made, desktop pixels), X2GO_REAL_SESSION
// (XFCE or LXDE), X_TIMEOUT (seconds, 900).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import { bootStack, install, NodeRelay, root, SURFACE, SURFACE_STATE, surfaceOf, type DisplayCommand, type Stack } from "@ossys/test-kit";

const here = new URL(".", import.meta.url);
const env = process.env;
const host = env.X2GO_REAL_HOST ?? "x2gorig";
const n = Number(env.X2GO_REAL_DENSITY ?? 1);
const [dw, dh] = (env.X2GO_REAL_DESKTOP ?? "1600x936").split("x").map(Number) as [number, number];
const sizes = (env.X2GO_REAL_SIZES ?? "900x600 1400x850 700x500 1500x900").split(" ");
const geom = env.X2GO_REAL_GEOM ?? "1200x760", geom2 = env.X2GO_REAL_GEOM2 ?? "1000x640";
const shots = env.X2GO_REAL_SHOTS;
// (The plan x2go-real-in.sh follows: by default a session started, resized, suspended, resumed and resized again; with
// X2GO_REAL_LEGACY=1 started on an X server with no window manager, as OSSys before 1.2.7 showed every session, so that
// its agent is in its full-screen mode, which the resume must bring it out of. X2GO_REAL_PLAN gives another plan, and
// X2GO_REAL_SID the session it resumes when it starts none: x2go-real-in.sh says what the words are.)
const plan = env.X2GO_REAL_LEGACY === "1"
  ? "start legacy measure spoilt log spoilt close resume measure resumed log resumed resizes resumed close end"
  : "start measure start log start resizes started close resume measure resumed log resumed resizes resumed close end";
if (shots) mkdirSync(shots, { recursive: true });

const ports = new URL(".cache/ports/", root);
const outBin = new URL("out/bin/", ports);
const token = crypto.randomUUID();
const relay = new NodeRelay({ system: true, token });
const s = await bootStack({}, {
  net: relay.port(),
  options: [["network.mode", "Relay only"], ["network.relay", "ws://127.0.0.1/ossys-x2go-real"], ["network.token", token]],
}, { mounts: "/=memfs /dev=devfs /proc=procfs" });

async function dirs(st: Stack, path: string): Promise<void> {
  let at = "";
  for (const part of path.split("/").filter(Boolean)) { at = at ? `${at}/${part}` : part; await st.root.createDirAtAsync(at, 0o755).catch(() => {}); }
}
async function tree(from: URL, to: string): Promise<void> {
  const { lstatSync, readdirSync, readlinkSync } = await import("node:fs");
  await dirs(s, to);
  for (const name of readdirSync(from)) {
    const p = new URL(name, from), st = lstatSync(p);
    if (st.isSymbolicLink()) await s.root.symlinkAtAsync(readlinkSync(p), `${to}/${name}`);
    else if (st.isDirectory()) await tree(new URL(`${name}/`, from), `${to}/${name}`);
    else if (st.isFile()) await install(s, `${to}/${name}`, readFileSync(p), st.mode & 0o111 ? 0o755 : 0o644);
  }
}
for (const d of ["bin", "etc", "usr/bin", "home/.ssh"]) await dirs(s, d);
await s.root.createDirAtAsync("tmp", 0o777).catch(() => {});
const { lstatSync, readdirSync } = await import("node:fs");
const etc = new URL("packages/image/root/etc/", root);
for (const f of readdirSync(etc)) if (lstatSync(new URL(f, etc)).isFile()) await install(s, `etc/${f}`, readFileSync(new URL(f, etc)), 0o644);
const coreutils = readFileSync(new URL("coreutils", outBin));
for (const name of ["sleep", "mkdir", "cat", "rm", "head", "tail", "seq", "tr", "true", "echo", "env", "cut", "kill", "id", "chmod"]) await install(s, `bin/${name}`, coreutils);
for (const name of ["bash", "sh", "grep", "sed", "ssh"]) await install(s, `bin/${name}`, readFileSync(new URL(name, outBin)));
await install(s, "bin/x2go", readFileSync(new URL(".cache/programs/system/x2go.wasm", root)));
await tree(new URL("x11/root/usr/", ports), "usr");
await install(s, "home/.ssh/rig", readFileSync(env.X2GO_REAL_KEY!), 0o600);
await install(s, "home/.ssh/config", Buffer.from(`Host ${host}\n  StrictHostKeyChecking no\n  UserKnownHostsFile /dev/null\n  LogLevel ERROR\n`), 0o600);
const x = (wh: string) => wh.split("x").map((v) => String(Number(v) * n)).join("x");
await install(s, "tmp/real.env", Buffer.from([
  `HOST=${host}`, `USER_AT=tester@${host}`, "KEY=/home/.ssh/rig", `GEOM=${geom}`, `GEOM2=${geom2}`, `DENSITY=${n}`,
  `SIZES="${sizes.map(x).join(" ")}"`, `SETTLE=${env.X2GO_REAL_SETTLE ?? 6}`, `DESKTOP=${env.X2GO_REAL_SESSION ?? "XFCE"}`,
  `PLAN="${env.X2GO_REAL_PLAN ?? plan}"`, ...(env.X2GO_REAL_SID ? [`SID=${env.X2GO_REAL_SID}`] : []), "",
].join("\n")), 0o644);
await install(s, "tmp/x2go-real-in.sh", readFileSync(new URL("x2go-real-in.sh", here)), 0o644);
const loaded = await s.kernel.load("wimp");
if (!loaded.ok) throw new Error(`could not load the Wimp: ${loaded.error}`);
// The desktop's size (desktop pixels), and its density, as the page reports them.
s.host.user({ type: "theme-values", values: [["desktop-width", String(dw)], ["desktop-height", String(dh)]] });

// ---- The page: each present taken from the surfaces, as the page would.
type Open = Extract<DisplayCommand, { type: "window-open"; kind: "canvas" }>;
const surfaces = new Map<number, ReturnType<typeof surfaceOf>>();
const attached = new Map<number, number>();
const opened = () => s.host.displayed.filter((c): c is Open => c.type === "window-open" && c.kind === "canvas");
const closed = (id: number) => s.host.displayed.some((c) => c.type === "window-close" && c.id === id);
const page = setInterval(() => {
  for (const { id } of opened()) {
    const all = s.host.displayed.filter((c) => c.type === "surface-attach" && c.id === id);
    if (all.length !== (attached.get(id) ?? 0)) {
      attached.set(id, all.length);
      const last = all.at(-1);
      const made = last?.type === "surface-attach" ? surfaceOf(last.buffer) : null;
      surfaces.set(id, made);
      if (made) Atomics.store(made.header, SURFACE.STATE, SURFACE_STATE.ATTACHED | SURFACE_STATE.SHOWN);
    }
    const surface = surfaces.get(id);
    if (!surface) continue;
    const seq = Atomics.load(surface.header, SURFACE.SEQ);
    if (seq !== Atomics.load(surface.header, SURFACE.TAKEN)) {
      Atomics.store(surface.header, SURFACE.TAKEN, seq);
      Atomics.add(surface.header, SURFACE.FRAMES, 1);
      Atomics.notify(surface.header, SURFACE.TAKEN);
    }
  }
}, 16);

function png(sf: { pixels: Uint8Array; width: number; height: number }): Buffer {
  const { pixels, width, height } = sf;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let i = 0; i < width; i++) {
    const p = (y * width + i) * 4, o = y * (width * 3 + 1) + 1 + i * 3;
    raw[o] = pixels[p]!; raw[o + 1] = pixels[p + 1]!; raw[o + 2] = pixels[p + 2]!;
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** How much of the window's bottom row and right column is one colour, as a margin (or nothing drawn) would be. */
function edges(sf: { pixels: Uint8Array; width: number; height: number }): string {
  const px = (i: number, j: number) => { const p = (j * sf.width + i) * 4; return (sf.pixels[p]! << 16) | (sf.pixels[p + 1]! << 8) | sf.pixels[p + 2]!; };
  const distinct = (xs: number[]) => new Set(xs).size;
  const bottom = Array.from({ length: sf.width }, (_, i) => px(i, sf.height - 1));
  const right = Array.from({ length: sf.height }, (_, j) => px(sf.width - 1, j));
  return `bottom row ${distinct(bottom)} colours, right column ${distinct(right)} colours`;
}

// ---- The steps x2go-real-in.sh asks for.
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
let win = -1;
const rows: string[] = [];
const done = new Set<string>();
const timeout = Number(env.X_TIMEOUT ?? 900) * 1000, began = Date.now();
const run = s.run("/bin/bash /tmp/x2go-real-in.sh", timeout);
// (The console as it comes, so that a long run can be followed.)
let shown = s.host.output().length;
const follow = setInterval(() => {
  const all = s.host.output();
  if (all.length > shown) process.stdout.write(all.slice(shown).replaceAll("\r\n", "\n"));
  shown = all.length;
}, 500);
let finished = false;
void run.then(() => { finished = true; }, () => { finished = true; });
while (!finished && Date.now() - began < timeout) {
  const text = s.host.output().replaceAll("\r\n", "\n");
  for (const m of text.matchAll(/^@@ (s\d+) (\S+)(.*)$/gm)) {
    const [, name, what, rest] = m as unknown as [string, string, string, string];
    if (done.has(name)) continue;
    done.add(name);
    const words = rest.trim().split(/\s+/);
    if (what === "window") {
      const w = opened().filter((c) => c.title === "X2Go: test" && !closed(c.id)).at(-1);
      if (!w) console.log("FAIL no window titled X2Go: test");
      win = w?.id ?? -1;
      console.log(`window ${win} opened at ${w?.width}x${w?.height} (desktop pixels)`);
    } else if (what === "resize") {
      s.host.user({ type: "window-resized", id: win, width: Number(words[0]), height: Number(words[1]) });
    } else if (what === "keys") {
      // (A keystroke typed into the window, as "ctrl+alt+f": the modifiers pressed in turn, the key, then all let go.)
      const key = (type: "key-down" | "key-up", code: string, k: string, mods: number) =>
        s.host.user({ type: "input", id: win, kind: type, x: 0, y: 0, button: 0, buttons: 0, clicks: 0, code, key: k, location: 0, mods, repeat: false, dx: 0, dy: 0, time: 0, text: "" });
      s.host.user({ type: "input", id: win, kind: "focus-in", x: 0, y: 0, button: 0, buttons: 0, clicks: 0, code: "", key: "", location: 0, mods: 0, repeat: false, dx: 0, dy: 0, time: 0, text: "" });
      await pause(200);
      const parts = (words[0] ?? "ctrl+alt+f").split("+");
      const letter = parts.pop()!;
      const known: Record<string, [string, string, number]> = { shift: ["ShiftLeft", "Shift", 1], ctrl: ["ControlLeft", "Control", 2], alt: ["AltLeft", "Alt", 4] };
      let mods = 0;
      for (const p of parts) { const [code, k, bit] = known[p]!; mods |= bit; key("key-down", code, k, mods); await pause(50); }
      key("key-down", `Key${letter.toUpperCase()}`, letter, mods); await pause(50);
      key("key-up", `Key${letter.toUpperCase()}`, letter, mods); await pause(50);
      for (const p of parts.reverse()) { const [code, k, bit] = known[p]!; mods &= ~bit; key("key-up", code, k, mods); await pause(50); }
    } else if (what === "close") {
      s.host.user({ type: "window-closed", id: win });
    } else if (what === "shot") {
      const sf = surfaces.get(win);
      const label = words[0]!;
      if (sf) {
        rows.push(`M ${label} window ${sf.width}x${sf.height}`);
        console.log(`M ${label} window ${sf.width}x${sf.height} (${edges(sf)})`);
        if (shots) writeFileSync(`${shots}/x2go-d${n}-${label}.png`, png(sf));
      } else console.log(`M ${label} window none`);
    }
    await install(s, `tmp/go.${name}`, new Uint8Array(0), 0o644);
  }
  await pause(100);
}
const raw = await run.catch((e: Error) => `the run failed: ${e.message}`);
clearInterval(page);
clearInterval(follow);
const text = raw.replaceAll("\r\n", "\n").trimEnd();

// ---- The table: one row a measurement.
const table = new Map<string, Record<string, string>>();
for (const line of [...rows, ...text.split("\n")]) {
  const m = /^M (\S+) (window|outer|agent|session|mode) (.*)$/.exec(line);
  if (!m) continue;
  const row = table.get(m[1]!) ?? {};
  // (The agent's own window: it is named after the session; its other windows on the screen are 1 by 1, or popups.)
  if (m[2] === "agent" && !/"X2GO-/.test(m[3]!)) continue;
  if (m[2] === "agent") {
    const g = /(\d+x\d+[+-]\d+[+-]\d+)/.exec(m[3]!);
    row.agent = row.agent ? `${row.agent} ${g?.[1] ?? m[3]}` : (g?.[1] ?? m[3]!);
  } else row[m[2]!] = m[3]!;
  table.set(m[1]!, row);
}
let bad = 0;
console.log(`\ndensity ${n}, desktop ${dw}x${dh}`);
console.log(`${"step".padEnd(24)} ${"window".padEnd(11)} ${"outer".padEnd(11)} ${"agent window".padEnd(24)} ${"session".padEnd(11)} full-screen`);
for (const [label, r] of table) {
  const agentSize = /^(\d+x\d+)/.exec(r.agent ?? "")?.[1];
  // (The agent in its window mode, its log's full-screen flag 0 (or none given yet, as at a start): in full-screen mode it would not follow the window. A
  // session spoilt on purpose, on an X server with no window manager, must be in its full-screen mode, as it was then.)
  const ok = label.startsWith("spoilt") ? r.mode === "1" : r.window && r.window === r.session && r.window === agentSize && (r.mode === "0" || r.mode === "none");
  if (!ok) bad++;
  console.log(`${label.padEnd(24)} ${(r.window ?? "-").padEnd(11)} ${(r.outer ?? "-").padEnd(11)} ${(r.agent ?? "-").padEnd(24)} ${(r.session ?? "-").padEnd(11)} ${r.mode ?? "-"}${ok ? "" : "   <- differs"}`);
}
const passed = /x2go-real-in\.sh: finished/.test(text) && bad === 0 && table.size > 0 && !/^FAIL /m.test(text);
console.log(passed ? "PASS" : "FAIL");

process.exit(passed ? 0 : 1);
