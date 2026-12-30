// Xossys's test:
// the X server on the desktop, run inside OSSys on the whole stack in Node with the Wimp loaded. It installs
// what the image carries of X (the staged tree, .cache/ports/x11/root: Xossys, xstart, twm, xterm, the
// clients, fonts, the keymap) and a few tools, runs test.sh beside this file in bash (rooted: one window
// holding the X screen, twm in it), then rootless.sh (each X window a desktop window), then clipboard.sh (X's
// selections and the desktop's clipboard, with test/xcliptest.c), and meanwhile plays
// the page and the user: it takes each present from every X window's pixel surface as the page would, reads
// their pixels, and sends raw input (keys by DOM code, buttons, the wheel), resizes, moves and closings.
// Needs the X recipes built first (toolchains/ports/xossys/build-all.sh). In the build environment:
//
//   node toolchains/ports/xossys/test/run.ts
//
// X_TIMEOUT (seconds, default 300) bounds each script; X_ONLY names the scripts to run (comma-separated); with X_VERBOSE set the console is shown as it comes.
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { SURFACE, SURFACE_STATE, surfaceOf } from "../../../../packages/abi/src/pixel-surface.ts";
import type { DisplayCommand, DisplayEvent, RawInputKind } from "@ossys/kernel";
import { install, root } from "../../../../packages/personalities/conformance/harness.ts";
import { bootStack, type Stack } from "../../../../packages/personalities/test/stack.ts";

const here = new URL(".", import.meta.url);
const ports = new URL(".cache/ports/", root);
const staged = new URL("x11/root/", ports);

/** Creates each directory of a path relative to the root (ignoring those that exist). */
async function dirs(s: Stack, path: string): Promise<void> {
  let at = "";
  for (const part of path.split("/").filter(Boolean)) {
    at = at ? `${at}/${part}` : part;
    await s.root.createDirAtAsync(at, 0o755).catch(() => {});
  }
}

/** Copies a host directory into the stack at `to`, recursively, symbolic links as links. */
async function tree(s: Stack, from: string, to: string): Promise<void> {
  await dirs(s, to);
  for (const name of readdirSync(from)) {
    const p = `${from}/${name}`;
    const st = lstatSync(p);
    if (st.isSymbolicLink()) {
      const made = await s.root.symlinkAtAsync(readlinkSync(p), `${to}/${name}`);
      if (!made.ok) throw new Error(`symlink ${to}/${name}: ${made.error}`);
    } else if (st.isDirectory()) await tree(s, p, `${to}/${name}`);
    else if (st.isFile()) await install(s, `${to}/${name}`, readFileSync(p), st.mode & 0o111 ? 0o755 : 0o644);
  }
}

const s = await bootStack({}, {}, { mounts: "/=memfs /dev=devfs /proc=procfs" });
for (const dir of ["bin", "etc", "run", "tmp", "usr/bin"]) await dirs(s, dir);
await s.root.createDirAtAsync("tmp", 0o777).catch(() => {});
const etc = new URL("packages/image/root/etc/", root);
for (const f of readdirSync(etc)) if (lstatSync(new URL(f, etc)).isFile()) await install(s, `etc/${f}`, readFileSync(new URL(f, etc)), 0o644);
const out = new URL("out/bin/", ports);
const coreutils = readFileSync(new URL("coreutils", out));
for (const name of ["sleep", "mkdir", "cat", "rm", "head", "tail", "seq", "tr", "true", "echo", "env", "cut"]) await install(s, `bin/${name}`, coreutils);
for (const name of ["bash", "sh", "grep", "sed"]) await install(s, `bin/${name}`, readFileSync(new URL(name, out)));
await install(s, "bin/xperf", readFileSync(new URL(".cache/programs/xossys/xperf.wasm", root)));
await install(s, "bin/xwmtest", readFileSync(new URL(".cache/programs/xossys/xwmtest.wasm", root)));
await install(s, "bin/xcliptest", readFileSync(new URL(".cache/programs/xossys/xcliptest.wasm", root)));
await tree(s, new URL("usr", staged).pathname, "usr");
for (const script of ["test.sh", "rootless.sh", "clipboard.sh"]) await install(s, `tmp/${script}`, readFileSync(new URL(script, here)), 0o644);
const loaded = await s.kernel.load("wimp");
if (!loaded.ok) throw new Error(`could not load the Wimp: ${loaded.error}`);

const problems: string[] = [];
const hex = (v: number) => v.toString(16).padStart(6, "0");
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Open = Extract<DisplayCommand, { type: "window-open"; kind: "canvas" }>;

// ---- The page: every X window, and each present taken from its surface as the page would take it.
const surfaces = new Map<number, ReturnType<typeof surfaceOf>>();
const attached = new Map<number, number>();
/** The canvas windows opened so far, by id (the last command for each: opening, resizing, moving). */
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

/** The X window (rooted: the screen) being acted on: its desktop window's id. */
let id = -1;
/** The pixel at x, y of what window `win` shows: 0xRRGGBB, or -1 outside it. */
function at(x: number, y: number, win = id): number {
  const surface = surfaces.get(win);
  if (!surface || x >= surface.width || y >= surface.height) return -1;
  const p = surface.pixels, i = (y * surface.width + x) * 4;
  return (p[i]! << 16) | (p[i + 1]! << 8) | p[i + 2]!;
}

/** How many pixels of a rectangle are not `colour`. */
function unlike(x: number, y: number, w: number, h: number, colour: number): number {
  let n = 0;
  for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) if (at(i, j) !== colour) n++;
  return n;
}

// ---- The user.
const act = async (kind: RawInputKind, more: Partial<Extract<DisplayEvent, { type: "input" }>> = {}, win = id) => {
  s.host.user({ type: "input", id: win, kind, x: 0, y: 0, button: 0, buttons: 0, clicks: 0, code: "", key: "", location: 0, mods: 0, repeat: false, dx: 0, dy: 0, time: 0, text: "", ...more });
  await pause(30);
};
const move = (x: number, y: number, buttons = 0, win = id) => act("pointer-move", { x, y, buttons }, win);
const press = async (button: number, x: number, y: number, win = id) => {
  await act("pointer-down", { x, y, button, buttons: 1 << (button - 1), clicks: 1 }, win);
  await act("pointer-up", { x, y, button }, win);
};
/** Types text as keys on a US keyboard, Shift held where the character needs it. */
async function type(text: string): Promise<void> {
  const shifted: Record<string, string> = { "$": "Digit4", ">": "Period", ":": "Semicolon", "_": "Minus" };
  const plain: Record<string, string> = { " ": "Space", "/": "Slash", ".": "Period", "-": "Minus", "\n": "Enter", ";": "Semicolon" };
  for (const ch of text) {
    let code: string, shift = false;
    if (/[a-z]/.test(ch)) code = `Key${ch.toUpperCase()}`;
    else if (/[A-Z]/.test(ch)) { code = `Key${ch}`; shift = true; }
    else if (/[0-9]/.test(ch)) code = `Digit${ch}`;
    else if (shifted[ch]) { code = shifted[ch]; shift = true; }
    else code = plain[ch]!;
    if (shift) await act("key-down", { code: "ShiftLeft", key: "Shift", location: 1, mods: 1 });
    await act("key-down", { code, key: ch, mods: shift ? 1 : 0 });
    await act("key-up", { code, key: ch, mods: shift ? 1 : 0 });
    if (shift) await act("key-up", { code: "ShiftLeft", key: "Shift", location: 1 });
  }
}

/** Waits for a script's "@@ <step> ..." line, gives its words to `then`, and lets the script go on. */
async function step(n: number | string, then: (words: string[]) => Promise<void>): Promise<void> {
  const line = new RegExp(`^@@ ${n} (.*)$`, "m");
  for (let i = 0; i < 1200; i++) {
    const m = line.exec(s.host.output().replaceAll("\r\n", "\n"));
    if (m) {
      await then(m[1]!.trim().split(/\s+/));
      await install(s, `tmp/go.${n}`, new Uint8Array(0), 0o644);
      return;
    }
    await pause(100);
  }
  problems.push(`the script did not reach step ${n}`);
}

let shown = 0;
const verbose = process.env.X_VERBOSE ? setInterval(() => {
  const all = s.host.output();
  if (all.length > shown) process.stdout.write(all.slice(shown).replaceAll("\r\n", "\n"));
  shown = all.length;
}, 500) : undefined;
const t = performance.now();
const timeout = Number(process.env.X_TIMEOUT ?? 300) * 1000;

// ---- Rooted (test.sh): one window holds the X screen, twm in it.
const rooted = async () => {
  await step(1, async () => {
    const open = opened().find((c) => c.title === "X display :0");
    if (!open) { problems.push("no window for the X screen"); return; }
    id = open.id;
    for (let i = 0; i < 50 && !surfaces.get(id); i++) await pause(100);
    const surface = surfaces.get(id);
    if (open.width !== 640 || open.height !== 480) problems.push("the window's canvas is not 640x480");
    if (!s.host.displayed.some((c) => c.type === "window-input" && c.id === id && c.raw && !c.text)) problems.push("raw input (without text) was not asked for");
    if (!surface || surface.width !== 640 || surface.height !== 480) problems.push(`the surface is ${surface?.width}x${surface?.height}`);
    if (at(630, 470) !== 0x336699) problems.push(`the root is ${hex(at(630, 470))}, not 336699 (xsetroot)`);
    if (unlike(480, 40, 120, 120, 0x336699) < 1000) problems.push("xclock is not drawn");
    console.log(`  frames taken so far: ${surface ? Atomics.load(surface.header, SURFACE.FRAMES) : 0}`);
  });
  await step(2, async ([, x, y]) => {
    await act("focus-in");
    await move(Number(x) + 40, Number(y) + 30);
    await pause(300);
    await type("echo A$DISPLAY >/tmp/typed\n");
  });
  await step(3, async ([, sx, sy]) => {
    // The pointer has been over xterm: its I-beam (the cursor font's xterm glyph) is the desktop's "text" pointer.
    const cursors = s.host.displayed.filter((c) => (c.type === "window-pointer" || c.type === "window-pointer-image") && c.id === id);
    if (!cursors.some((c) => c.type === "window-pointer" && c.shape === "text")) problems.push("xterm's cursor did not ask for the desktop's text pointer");
    console.log(`  cursors given: ${cursors.map((c) => (c.type === "window-pointer" ? JSON.stringify(c.shape) : c.type === "window-pointer-image" ? `${c.width}x${c.height}@${c.hotX},${c.hotY}` : "")).join(" ")}`);
    const x = Number(sx) + 100, y = Number(sy) + 70;
    await move(x, y);
    await pause(300);
    for (const b of [1, 2, 3, 4, 5]) await press(b, x, y);
    for (const [dx, dy] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) await act("wheel", { x, y, dx, dy });
    await act("key-down", { code: "KeyA", key: "a" });
    await act("key-up", { code: "KeyA", key: "a" });
  });
  await step(4, async ([, sx, sy]) => {
    // Over xev (no cursor of its own: it inherits), the desktop's own pointer.
    const last = s.host.displayed.filter((c) => (c.type === "window-pointer" || c.type === "window-pointer-image") && c.id === id).at(-1);
    if (last?.type !== "window-pointer" || last.shape !== "") problems.push(`over xev the pointer is not the desktop's own (${JSON.stringify(last)?.slice(0, 80)})`);
    // twm's title bar is just above the client window.
    const x = Number(sx) + 30, y = Number(sy) - 8;
    await move(x, y);
    await act("pointer-down", { x, y, button: 1, buttons: 1, clicks: 1 });
    for (let i = 1; i <= 10; i++) await move(x - 6 * i, y + 4 * i, 1);
    await act("pointer-up", { x: x - 60, y: y + 40, button: 1 });
  });
  await step(5, async () => {
    s.host.user({ type: "window-resized", id, width: 700, height: 520 });
    for (let i = 0; i < 100 && surfaces.get(id)?.width !== 700; i++) await pause(100);
    const surface = surfaces.get(id);
    if (surface?.width !== 700 || surface.height !== 520) problems.push(`after the resize the surface is ${surface?.width}x${surface?.height}`);
  });
  await step(6, async () => {
    await pause(500);
    if (at(690, 510) !== 0x336699) problems.push(`after the resize the root's new corner is ${hex(at(690, 510))}`);
    s.host.user({ type: "window-closed", id });
  });
};

// ---- Rootless (rootless.sh): each X top-level window a desktop window of its own.
const rootless = async () => {
  const from = s.host.displayed.length;
  let asked = from;
  const named = (title: string) => opened().filter((c) => c.title === title && !closed(c.id)).at(-1);
  /** The desktop's size, as the page reports it (the browser's window resized). */
  const desktop = (w: number, h: number) => s.host.user({ type: "theme-values", values: [["desktop-width", String(w)], ["desktop-height", String(h)]] });
  desktop(1280, 800);
  await step("r1", async () => {
    const alpha = named("alpha"), beta = named("beta");
    if (!alpha || !beta) { problems.push(`rootless: alpha and beta have no desktop windows (${opened().map((c) => c.title).join(", ")})`); return; }
    if (alpha.width !== 200 || alpha.height !== 120 || beta.width !== 160 || beta.height !== 100) problems.push(`rootless: the canvases are ${alpha.width}x${alpha.height} and ${beta.width}x${beta.height}`);
    if (alpha.x !== 100 || alpha.y !== 80 || beta.x !== 400 || beta.y !== 80 || alpha.popup || !alpha.managed) problems.push(`rootless: alpha opened at ${alpha.x},${alpha.y}, beta at ${beta.x},${beta.y} (${JSON.stringify({ popup: alpha.popup, managed: alpha.managed })})`);
    if (s.host.displayed.slice(from).some((c) => c.type === "window-open" && c.title.startsWith("X display"))) problems.push("rootless: the root has a window");
    if (!s.host.displayed.some((c) => c.type === "window-ask" && c.id === beta.id && c.ask)) problems.push("rootless: closing beta is not asked of the server");
    for (let i = 0; i < 50 && (at(10, 10, alpha.id) !== 0xcc2222 || at(10, 10, beta.id) !== 0x22aa22); i++) await pause(100);
    if (at(10, 10, alpha.id) !== 0xcc2222 || at(150, 90, beta.id) !== 0x22aa22) problems.push(`rootless: alpha shows ${hex(at(10, 10, alpha.id))} and beta ${hex(at(150, 90, beta.id))}`);
  });
  await step("r2", async () => {
    // The user drags alpha's desktop window: its contents are now at 300, 260.
    s.host.user({ type: "window-moved", id: named("alpha")!.id, x: 300, y: 260 });
  });
  await step("r3", async () => {
    // beta takes the keyboard (the page says so as a focus-in), and q is typed.
    const beta = named("beta")!.id;
    await act("focus-in", {}, beta);
    await move(20, 20, 0, beta);
    await act("key-down", { code: "KeyQ", key: "q" }, beta);
    await act("key-up", { code: "KeyQ", key: "q" }, beta);
    // (The pointer leaves its window, for the title bar above it: X hears it leave.)
    await act("leave", { x: 20, y: -6 }, beta);
  });
  await step("r4", async () => {
    // The keyboard leaves beta for no window of the server's. The menu button in alpha (now at 300, 260): xwmtest
    // opens a popup 5 down and right of the press, and grabs the pointer and the keyboard.
    const alpha = named("alpha")!.id;
    await act("focus-out", {}, named("beta")!.id);
    asked = s.host.displayed.length;
    await act("enter", { x: 30, y: 40 }, alpha);
    await press(3, 30, 40, alpha);
  });
  await step("r5", async ([, px, py]) => {
    const popup = opened().find((c) => c.popup && !closed(c.id));
    if (!popup) problems.push("rootless: the override-redirect window has no popup window");
    else if (popup.x !== Number(px) || popup.y !== Number(py) || popup.width !== 80 || popup.height !== 60) problems.push(`rootless: the popup is at ${popup.x},${popup.y} ${popup.width}x${popup.height}, not ${px},${py} 80x60`);
    const grab = s.host.displayed.filter((c) => c.type === "pointer-grab").at(-1);
    if (grab?.type !== "pointer-grab" || !grab.on) problems.push("rootless: the server's pointer grab is not a grab on the desktop");
    // The keyboard grab, with no window of the server's having the keyboard: it asks for it for alpha (not the popup).
    const alpha = named("alpha")!.id;
    // xwmtest sets no cursor: over alpha the root's (X_cursor) stands for the desktop's own pointer, not X's cross.
    if (!s.host.displayed.some((c) => c.type === "window-pointer" && c.id === alpha && c.shape === "")) problems.push("rootless: over alpha the pointer is not the desktop's own");
    if (s.host.displayed.some((c) => c.type === "window-pointer-image" && c.id === alpha)) problems.push("rootless: alpha was given a picture for its pointer");
    if (!s.host.displayed.slice(asked).some((c) => c.type === "window-act" && c.act === "raise" && c.id === alpha)) problems.push("rootless: the keyboard grab did not ask for the keyboard for alpha");
    await act("focus-in", {}, alpha);
    await act("key-down", { code: "KeyW", key: "w" }, alpha);
    await act("key-up", { code: "KeyW", key: "w" }, alpha);
    await pause(300);
    // A press well outside the popup (the grab's window hears it, its position relative to its own contents).
    if (grab?.type === "pointer-grab") await press(1, 600, 400, grab.id);
    for (let i = 0; i < 50 && popup && !closed(popup.id); i++) await pause(100);
    if (popup && !closed(popup.id)) problems.push("rootless: the popup's window did not close with it");
    const last = s.host.displayed.filter((c) => c.type === "pointer-grab").at(-1);
    if (last?.type === "pointer-grab" && last.on && !closed(last.id)) problems.push("rootless: the grab on the desktop was not let go");
  });
  await step("r8", async () => { desktop(1000, 700); });
  // The close tool: the desktop window goes at once, before the client has done anything; beta asks first (a
  // dialogue of its own), so it comes back, under the dialogue, and goes when the dialogue's close tool closes both.
  let beta = -1;
  await step("r6", async () => {
    beta = named("beta")!.id;
    s.host.user({ type: "window-close-request", id: beta });
    for (let i = 0; i < 20 && !closed(beta); i++) await pause(50);
    if (!closed(beta)) problems.push("rootless: beta's desktop window did not go when its close tool was pressed");
  });
  await step("r9", async () => {
    for (let i = 0; i < 50 && !named("ask"); i++) await pause(100);
    const back = named("beta"), ask = named("ask");
    if (!back || back.id === beta) problems.push("rootless: beta did not come back when it asked");
    if (!ask) problems.push("rootless: beta's dialogue has no desktop window");
    else if (back && ask.transient !== back.id) problems.push(`rootless: the dialogue is not kept above beta come back (transient ${ask.transient}, beta ${back.id})`);
    if (back) beta = back.id;
    if (ask) s.host.user({ type: "window-close-request", id: ask.id });
  });
  await step("r7", async () => {
    for (let i = 0; i < 50 && !closed(beta); i++) await pause(100);
    if (!closed(beta)) problems.push("rootless: beta's desktop window did not close when beta did");
    s.host.user({ type: "window-close-request", id: named("alpha")!.id });
  });
};

// ---- The clipboard (clipboard.sh): X's CLIPBOARD and PRIMARY, and the desktop's one clipboard.
const clipboard = async () => {
  /** The last text the Wimp put on the page's clipboard. */
  const onPage = () => s.host.displayed.filter((c) => c.type === "clipboard").at(-1);
  const reaches = async (text: string, what: string) => {
    for (let i = 0; i < 50 && (onPage()?.type !== "clipboard" || (onPage() as { text: string }).text !== text); i++) await pause(100);
    const last = onPage();
    if (last?.type !== "clipboard" || last.text !== text) problems.push(`clipboard: ${what} did not reach the desktop's clipboard (it holds ${JSON.stringify(last?.type === "clipboard" ? last.text : null)})`);
  };
  await step("c1", () => reaches("from X: é", "an X client's CLIPBOARD"));
  await step("c2", () => reaches("primary from X", "an X client's PRIMARY"));
  // The user copies on the desktop (in a text window, say): the page tells the Wimp, which tells the server.
  await step("c3", async () => { s.host.user({ type: "clipboard", text: "from the desktop: ü ✓" }); });
  await step("c4", () => reaches("short-lived", "the CLIPBOARD of a client that then ended"));
};

let text = "";
// (X_ONLY=clipboard.sh, say, runs only the scripts named.)
const only = process.env.X_ONLY?.split(",");
for (const [script, user] of [["test.sh", rooted], ["rootless.sh", rootless], ["clipboard.sh", clipboard]] as const) {
  if (only && !only.includes(script)) continue;
  const run = s.run(`/bin/bash /tmp/${script}`, timeout);
  const acting = user();
  const raw = await run.catch((e: Error) => `the run failed: ${e.message}`);
  await acting;
  text += raw.replaceAll("\r\n", "\n").trimEnd() + "\n";
  if (!new RegExp(`^${script.replace(".", "\\.")}: finished`, "m").test(raw)) problems.push(`${script} did not finish`);
}
clearInterval(page);
clearInterval(verbose);
console.log(text.trimEnd());
console.log(`[whole run ${Math.round(performance.now() - t)} ms]`);
const oks = (text.match(/^ok /gm) ?? []).length;
const fails = (text.match(/^FAIL /gm) ?? []).length + problems.length;
for (const p of problems) console.log(`FAIL ${p}`);
console.log(`${oks} ok, ${fails} failed`);
const passed = fails === 0 && oks > 0;
console.log(passed ? "PASS" : "FAIL");
process.exit(passed ? 0 : 1);
