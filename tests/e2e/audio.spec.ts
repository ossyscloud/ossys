import { expect, test, type Page } from "@playwright/test";

// Audio: programs make sound through the Audio module and the page's audio graph.
// Nothing can be heard in a headless browser, but it can be measured: the page half keeps
// counters (window.__ossysAudio) and can tap the output with an analyser, so a test can say how
// many frames a stream's worklet consumed, how loud it was, and at what frequency.

/**
 * Why a browser's measurements are skipped. Chromium runs its audio context with no device.
 * Firefox's will not leave "suspended" on a machine with no PulseAudio server
 * (Firefox's only audio backend there): the click is made and the page half says so (the
 * module's state is "silent"), and everything that does not need sound to come out is tested.
 */
const cannotRun = (browser: string, state: string) =>
  `${browser} did not start an AudioContext headlessly (state "${state}"; ${browser === "firefox" ? "no sound server here" : "no audio device"}), so what was played cannot be measured`;

const consoleText = (page: Page) => page.locator("#console-text");
const PROMPT = "user@ossys:~$ ";

interface Record_ { id: number; rate: number; channels: number; framesTaken: number; discarded: number; underruns: number; peak: number }
interface Measure { peak: number; hz: number; binHz: number; level: number }
type Probe = {
  state(): string; sampleRate(): number; gesture(): boolean; gain(): number; tones(): number; droppedTones(): number; hasWaitAsync(): boolean;
  streams(): Record_[]; finished(): Record_[]; measure(): Measure;
};
const probe = <T>(page: Page, fn: (a: Probe) => T): Promise<T> =>
  page.evaluate(`(${fn.toString()})(window.__ossysAudio)`) as Promise<T>;

/** Boots into bash on the system console. With `click`, the user clicks the page (the browser's gesture). */
async function boot(page: Page, click: boolean) {
  await page.goto("/?shell");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(consoleText(page)).toHaveText(/^OSSys v1\.3\.5(_\d+)? supervisor\n\nuser@ossys:~\$ $/, { timeout: 20_000 });
  if (click) await page.locator("#console").click();
}

/**
 * Types a command at bash's prompt. What it gives waits until the command has finished: the prompt again after the
 * line, with `after` among what it printed. (Only what came after the line is looked at: the line's own echo, or a
 * prompt from before it that is still at the end while the browser is busy, is not taken for its end.)
 */
async function enter(page: Page, line: string): Promise<(after?: string, timeout?: number) => Promise<void>> {
  const before = ((await consoleText(page).textContent()) ?? "").length;
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
  return (after = "", timeout = 30_000) => expect(async () => {
    const now = ((await consoleText(page).textContent()) ?? "").slice(before + line.length);
    expect(now.length).toBeGreaterThan(PROMPT.length);
    expect(now).toContain(after);
    expect(now.endsWith(PROMPT)).toBe(true);
  }).toPass({ timeout });
}

/** Clears the console, and waits until it holds the prompt alone. */
async function clear(page: Page) {
  await page.keyboard.type("clear");
  await page.keyboard.press("Enter");
  await expect(consoleText(page)).toHaveText(PROMPT, { timeout: 30_000 });
}

/**
 * Samples the output every 100 ms from the moment a program's stream is open until it has closed (so all of its sound
 * whenever it comes, however late a busy machine makes it), and gives the moment the tone filled the analyser's window
 * most: the strongest frequency bin, not the highest sample (a window with only the first sliver of the tone already
 * holds its highest sample, at a pitch smeared over the bins around it).
 */
async function sampleStream(page: Page) {
  await expect.poll(() => probe(page, (a) => a.streams().length), { timeout: 30_000 }).toBeGreaterThan(0);
  const samples: Measure[] = [];
  const until = Date.now() + 30_000;
  do {
    samples.push(await probe(page, (a) => a.measure()));
    await page.waitForTimeout(100);
  } while (Date.now() < until && (await probe(page, (a) => a.streams().length)) > 0);
  // (A window of silence has no level, -Infinity or not a number: never the best.)
  const level = (m: Measure) => (typeof m.level === "number" && m.level > -Infinity ? m.level : -Infinity);
  const best = samples.reduce((a, b) => (level(b) > level(a) ? b : a));
  return { best, samples };
}

/** A Python one-liner that plays one second of a sine wave. */
const sine = (hz: number, rate: number, level = 16384) =>
  `python -c "import array,math;from ossys import audio;r=${rate};audio.play(array.array('h',[int(math.sin(2*math.pi*${hz}*i/r)*${level}) for i in range(r)]),rate=r,channels=1);print('played')"`;

/** Runs a command while sampling the output, until its stream has closed. Returns the best sample. */
async function playAndMeasure(page: Page, command: string) {
  const finished = await enter(page, command);
  const measured = await sampleStream(page);
  await finished("played");
  return measured;
}

test("a program's tone is played, and measured, at the right pitch and rate", async ({ page }, info) => {
  await boot(page, true);
  // The click was the user's, so the browser lets audio start. If this browser cannot run an
  // audio context at all here, say so: the assertions below are about what it played.
  await (await enter(page, "python -c \"from ossys import audio;print(audio.status()['state'])\""))();
  const first = await playAndMeasure(page, sine(440, 48000));
  const state = await probe(page, (a) => a.state());
  info.annotations.push({ type: "audio", description: `context ${state}, wait-async ${await probe(page, (a) => a.hasWaitAsync())}` });
  test.skip(state !== "running", cannotRun(info.project.name, state));

  const done = await probe(page, (a) => a.finished());
  const a = done[done.length - 1]!;
  // What the module says of the device, and the latency of a stream with something in its buffer.
  await clear(page);
  await (await enter(page, "python -c \"from ossys import audio;s=audio.Stream(rate=48000,channels=1);s.write(bytes(9600));print('STATUS',audio.status());print('LATENCY',s.latency())\""))("\nLATENCY");
  const report = (await consoleText(page).textContent()) ?? "";
  info.annotations.push({ type: "reported", description: /STATUS .*\nLATENCY .*/.exec(report)?.[0] ?? report.slice(-300) });
  expect(report).toMatch(/'state': 'running'/);
  info.annotations.push({ type: "440 Hz at 48000", description: JSON.stringify({ taken: a.framesTaken, peak: a.peak, underruns: a.underruns, discarded: a.discarded, dominant: first.best.hz, level: first.best.peak }) });
  expect(a.rate).toBe(48000);
  // The worklet took the whole second, give or take what is still in a ring when it is closed.
  expect(a.framesTaken).toBeGreaterThan(47000);
  expect(a.framesTaken).toBeLessThanOrEqual(48000);
  expect(a.discarded).toBe(0);
  expect(a.underruns).toBe(0);
  expect(a.peak).toBeGreaterThan(0.45);
  expect(a.peak).toBeLessThan(0.55);
  // What came out at the speakers: loud as it should be, at 440 Hz to within a bin.
  expect(first.best.peak).toBeGreaterThan(0.4);
  expect(first.best.peak).toBeLessThan(0.6);
  expect(Math.abs(first.best.hz - 440)).toBeLessThanOrEqual(first.best.binHz * 1.5);

  // A stream at another rate keeps its pitch: 220 Hz carried at 22050, played at the device's rate.
  await clear(page);
  const second = await playAndMeasure(page, sine(220, 22050));
  const done2 = await probe(page, (a) => a.finished());
  const b = done2[done2.length - 1]!;
  info.annotations.push({ type: "220 Hz at 22050", description: JSON.stringify({ taken: b.framesTaken, peak: b.peak, underruns: b.underruns, dominant: second.best.hz }) });
  expect(b.rate).toBe(22050);
  expect(b.framesTaken).toBeGreaterThan(21000);
  expect(b.framesTaken).toBeLessThanOrEqual(22050);
  expect(b.underruns).toBe(0);
  expect(Math.abs(second.best.hz - 220)).toBeLessThanOrEqual(second.best.binHz * 1.5);
  expect(second.best.peak).toBeGreaterThan(0.4);
});

/** The state the Audio module reports, asked of it by a program, after a click. */
async function moduleState(page: Page): Promise<string> {
  const before = ((await consoleText(page).textContent()) ?? "").length;
  await page.keyboard.type("python -c \"from ossys import audio;print('STATE',audio.status()['state'])\"");
  await page.keyboard.press("Enter");
  let state = "";
  await expect(async () => {
    const now = ((await consoleText(page).textContent()) ?? "").slice(before);
    const m = /\nSTATE (\S+)\n/.exec(now);
    expect(m).not.toBeNull();
    expect(now.endsWith(PROMPT)).toBe(true);
    state = m![1]!;
  }).toPass({ timeout: 30_000 });
  return state;
}

/**
 * Runs commands in the page itself, as a script would: entered with events the
 * browser does not count as the user's, so the page has had no click or key press. (A test
 * cannot do this from outside: page.evaluate and the keyboard count as a gesture in Chromium.)
 * The driver reports what the Audio module and the page half said, with console.log.
 */
const DRIVER = `(() => {
  const area = () => document.querySelector("#console textarea");
  const text = () => document.querySelector("#console-text")?.textContent ?? "";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function run(line) {
    const before = text().length;
    area().focus();
    area().dispatchEvent(new InputEvent("input", { data: line, inputType: "insertText", bubbles: true }));
    const enter = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
    area().dispatchEvent(new KeyboardEvent("keydown", enter));
    area().dispatchEvent(new KeyboardEvent("keyup", enter));
    for (;;) { await sleep(50); const t = text(); if (t.length > before + line.length && t.endsWith(${JSON.stringify(PROMPT)})) return t.slice(before); }
  }
  (async () => {
    while (!text().endsWith(${JSON.stringify(PROMPT)}) || !window.__ossysAudio) await sleep(100);
    const a = window.__ossysAudio;
    const first = await run("python -c \\"from ossys import audio;print('STATE',audio.status()['state'])\\"");
    const started = performance.now();
    await run(${JSON.stringify("PLAY")});
    const took = performance.now() - started;
    await run("python -c \\"from ossys import audio;audio.tone(440,100)\\"");
    console.log("AUDIO-PRE " + JSON.stringify({ state: /STATE (\\S+)/.exec(first)?.[1], took, audioState: a.state(), gesture: a.gesture(), finished: a.finished(), dropped: a.droppedTones(), tones: a.tones() }));
  })();
})();`;

test("before the user has clicked, the audio says it is waiting, and a program that plays does not hang", async ({ page }, info) => {
  // (A second of a sine wave at 8000 Hz, written with nobody listening.)
  await page.addInitScript(DRIVER.replace(JSON.stringify("PLAY"), JSON.stringify(sine(440, 8000))));
  const said = page.waitForEvent("console", { predicate: (m) => m.text().startsWith("AUDIO-PRE "), timeout: 60_000 });
  await page.goto("/?shell");
  const pre = JSON.parse((await said).text().slice("AUDIO-PRE ".length)) as { state: string; took: number; audioState: string; gesture: boolean; finished: Record_[]; dropped: number; tones: number };
  info.annotations.push({ type: "unheard second", description: JSON.stringify(pre) });
  expect(pre.gesture).toBe(false);
  expect(pre.state).toBe("waiting-for-click");
  // It took about a second, not for ever, and the sound was lost: the page took the frames
  // out of the ring itself, at the pace of playing, and the worklet heard none of them.
  expect(pre.took).toBeGreaterThan(900);
  expect(pre.took).toBeLessThan(15_000);
  expect(pre.finished).toHaveLength(1);
  const done = pre.finished[0]!;
  expect(done.rate).toBe(8000);
  expect(done.discarded).toBeGreaterThan(7000);
  expect(done.peak).toBe(0);
  expect(pre.audioState).not.toBe("running");
  // A beep is dropped, not kept for later.
  expect(pre.dropped).toBe(1);
  expect(pre.tones).toBe(0);

  // The user clicks: from then on audio can start, and the module says so.
  await page.locator("#console").click();
  expect(await probe(page, (a) => a.gesture())).toBe(true);
  // (The browser has a moment to start; a browser that will not says so after a second or two.)
  let after = await moduleState(page);
  for (let i = 0; i < 8 && after === "waiting-for-click"; i++) { await page.waitForTimeout(500); after = await moduleState(page); }
  info.annotations.push({ type: "after the click", description: `${info.project.name}: ${after}` });
  if (info.project.name === "chromium") expect(after).toBe("running");
  else expect(["running", "silent"]).toContain(after);
});

test("/dev/dsp: a C program sets it up with the OSS ioctls and its sound is heard at the pitch it was written", async ({ page }, info) => {
  await boot(page, true);
  const finished = await enter(page, "/bin/posix/dsptest 22050 220");
  const { best } = await sampleStream(page);
  await finished("close 0");
  const text = (await consoleText(page).textContent()) ?? "";
  expect(text).toContain("GETFMTS 0 0x9018\nSETFMT 0 0x10\nCHANNELS 0 2\nSTEREO 0 1\nSPEED 0 22050\nGETBLKSIZE 0 3328\n");
  expect(text).toContain("GETOSPACE 0 fragments=4 fragstotal=4 fragsize=3328 bytes=13312\nwrite 88200 of 88200\nSYNC 0\nclose 0\n");
  const state = await probe(page, (a) => a.state());
  test.skip(state !== "running", cannotRun(info.project.name, state));
  const done = (await probe(page, (a) => a.finished())).filter((r) => r.rate === 22050 && r.channels === 2);
  const last = done[done.length - 1]!;
  info.annotations.push({ type: "dsptest 220 Hz at 22050, stereo", description: JSON.stringify({ taken: last.framesTaken, peak: last.peak, underruns: last.underruns, dominant: best.hz, level: best.peak }) });
  expect(last.framesTaken).toBeGreaterThan(21000);
  expect(last.framesTaken).toBeLessThanOrEqual(22050);
  expect(last.underruns).toBe(0);
  // The left channel at 16000 of 32768; the louder of the two is what shows.
  expect(last.peak).toBeGreaterThan(0.45);
  expect(Math.abs(best.hz - 220)).toBeLessThanOrEqual(best.binHz * 1.5);
});

test("the master volume and mute are the Audio module's, and silence everything at the output", async ({ page }, info) => {
  await boot(page, true);
  const set = async (what: string) => {
    await (await enter(page, `python -c "from ossys import wimp;${what}"`))();
  };
  expect(await probe(page, (a) => a.gain())).toBe(1);
  await set("wimp.set_option('sound.mute','on')");
  await expect.poll(() => probe(page, (a) => a.gain())).toBe(0);
  const state = await probe(page, (a) => a.state());
  const level = async () => (await playAndMeasure(page, sine(440, 48000))).best;
  if (state === "running" || info.project.name === "chromium") {
    const muted = await level();
    const done = (await probe(page, (a) => a.finished())).pop()!;
    info.annotations.push({ type: "muted", description: JSON.stringify({ outputPeak: muted.peak, streamPeak: done.peak }) });
    // The stream played its sound (to the master gain) and nothing came out of it.
    expect(done.peak).toBeGreaterThan(0.45);
    expect(muted.peak).toBeLessThan(0.0005);
  }
  await set("wimp.set_option('sound.mute','off');wimp.set_option('sound.volume','50')");
  await expect.poll(() => probe(page, (a) => a.gain())).toBe(0.5);
  if (state === "running" || info.project.name === "chromium") {
    const half = await level();
    info.annotations.push({ type: "volume 50", description: JSON.stringify({ outputPeak: half.peak }) });
    expect(half.peak).toBeGreaterThan(0.2);
    expect(half.peak).toBeLessThan(0.3);
  }
  // The words the setting once held are read as a percentage.
  await set("wimp.set_option('sound.volume','Quiet')");
  await expect.poll(() => probe(page, (a) => a.gain())).toBe(0.3);
});

test("a program that is killed falls silent at once", async ({ page }, info) => {
  await boot(page, true);
  await page.keyboard.type("python -c \"import array,math;from ossys import audio;r=8000;b=array.array('h',[int(math.sin(2*math.pi*440*i/r)*16384) for i in range(r)]);s=audio.Stream(rate=r,channels=1);[s.write(b) for _ in iter(int,1)]\" &");
  await page.keyboard.press("Enter");
  await expect.poll(() => probe(page, (a) => a.streams().length), { timeout: 30_000 }).toBe(1);
  await expect.poll(() => probe(page, (a) => a.streams()[0]!.framesTaken), { timeout: 10_000 }).toBeGreaterThan(8000);
  const state = await probe(page, (a) => a.state());
  await page.keyboard.type("kill %1");
  await page.keyboard.press("Enter");
  await expect.poll(() => probe(page, (a) => a.streams().length), { timeout: 10_000 }).toBe(0);
  const done = (await probe(page, (a) => a.finished())).pop()!;
  const taken = done.framesTaken;
  info.annotations.push({ type: "killed", description: JSON.stringify({ framesTaken: taken }) });
  await page.waitForTimeout(500);
  expect((await probe(page, (a) => a.finished())).pop()!.framesTaken).toBe(taken);
  if (state === "running") {
    // What was in the analyser's window has gone through by now: nothing more is coming out.
    await page.waitForTimeout(400);
    expect((await probe(page, (a) => a.measure())).peak).toBeLessThan(0.0005);
  }
});

test("Configure's Sound pane sets the master volume and mute, and they are kept", async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 30_000 });
  await page.locator('#iconbar .icon[data-icon-name="Apps"]').click();
  const viewer = (path: string) => page.locator('.window[data-kind="icons"]').filter({ has: page.locator(".title", { hasText: new RegExp(`^${path}( —.*)?$`) }) });
  const item = (win: ReturnType<typeof viewer>, name: string) => win.locator(".item").filter({ has: page.locator("span", { hasText: new RegExp(`^${name}$`) }) });
  await item(page.locator('.window[data-kind="icons"][data-help="/apps"]'), "!Configure").dblclick();
  const config = viewer("Configuration");
  await expect(config.locator(".window-text")).toContainText("Sound", { timeout: 60_000 });
  await item(config, "Sound").dblclick();
  const pane = page.locator('.window[data-kind="form"]');
  await expect(pane.locator(".title")).toHaveText("Sound configuration");
  // The controls it has kept: beep on errors, a volume as a number, and mute.
  await expect(pane.locator('input[data-name="sound.beep"]')).toBeVisible();
  await expect(pane.locator('input[data-name="sound.volume"]')).toHaveValue("100");
  await pane.locator('input[data-name="sound.volume"]').fill("40");
  await pane.locator('input[data-name="sound.mute"]').check();
  await pane.locator('button[data-name="set"]').click();
  await expect(pane).toHaveCount(0);
  await expect.poll(() => probe(page, (a) => a.gain())).toBe(0);
  // Unmuted, it is the volume that was typed.
  await item(config, "Sound").dblclick();
  await expect(pane.locator('input[data-name="sound.mute"]')).toBeChecked();
  await expect(pane.locator('input[data-name="sound.volume"]')).toHaveValue("40");
  await pane.locator('input[data-name="sound.mute"]').uncheck();
  await pane.locator('button[data-name="set"]').click();
  await expect.poll(() => probe(page, (a) => a.gain())).toBeCloseTo(0.4, 5);
  // It is kept for the next session, and the module starts from it.
  await page.reload();
  await expect(page.locator("body")).toHaveAttribute("data-view", "desktop", { timeout: 30_000 });
  await page.waitForFunction(() => (window as unknown as { __ossysAudio: { gain(): number } }).__ossysAudio.gain() !== 1);
  expect(await probe(page, (a) => a.gain())).toBeCloseTo(0.4, 5);
  info.annotations.push({ type: "configure", description: "volume 40 kept across a reload" });
});
