// Boot loader: confirm the page is cross-origin isolated, make sure this is the
// only OSSys instance for this origin, start the kernel worker, and report what
// came up. Fails loudly — never limps on.
//
// Single instance: one browser tab runs OSSys at a time. The running
// tab holds a Web Lock; a second tab offers to take over, which steals the lock
// and shuts the first one down. Independent instances side by side are a later
// feature.
import { parseGroups, SESSION_CHANNEL } from "@ossys/abi";
import { accountRunningAs, askAccount, forgetAccount, forgetEverything, forgetIfAnotherAccount, forgetSessionKey } from "./account.ts";
import { AudioHalf } from "./audio.ts";
import { gateBase } from "./base.ts";
import { ConsoleView } from "./console.ts";
import { Desktop } from "./desktop.ts";
import kernelWorkerUrl from "./kernel-worker.ts?worker&url";
import { dropVideo, keepFramePort, keepVideo, keysTaken } from "./live-canvas.ts";
import { Storage } from "./storage.ts";
import type { BootMarks, FromKernel, Identity, ToKernel } from "./protocol.ts";
import { ownScript } from "./trusted/worker.ts";

// (Its script's address as the build writes it, through the policy for workers' addresses: trusted/worker.ts.)
const makeKernelWorker = () => new Worker(ownScript(kernelWorkerUrl), { type: "module", name: "ossys-kernel" });
/**
 * The first kernel worker is made at once, before the console and the desktop are built, so that fetching and
 * compiling its code (some 25 ms in Chromium) overlaps the page's own start rather than following it. It boots only
 * when told to, by the hello that startKernel sends once this tab holds the instance lock; a tab that does
 * not get the lock ends it unused. What it says before startKernel listens is kept and handed over then.
 */
interface EarlyWorker { worker: Worker; held: MessageEvent<FromKernel>[]; error: ErrorEvent | null }
let early: EarlyWorker | null = null;
/** The account behind the gate: asked about yet; its summary as system.account takes it; the desktop shown (checkAccount, below). */
let accountAsked = false, accountSummary = "", accountShown = false;

/** The built files this page uses (its scripts and style sheets, and this one): by them a version of the service worker knows its own build's page. */
function builtPaths(): string[] {
  return [...document.querySelectorAll<HTMLScriptElement | HTMLLinkElement>("script[src], link[href]")]
    .map((element) => new URL("src" in element ? element.src : element.href, location.href))
    .concat(new URL(import.meta.url))
    .filter((url) => url.origin === location.origin && url.pathname.startsWith("/assets/"))
    .map((url) => url.pathname);
}

/** The note in this browser that suspended sessions with exact parts are kept. */
const EXACT_SESSIONS = "ossys-exact-sessions";
/** The note in this browser that suspended sessions are kept: set at Suspend and whenever the Filer finds some, forgotten when it finds none. */
const SESSIONS_KEPT = "ossys-sessions";
/** How long a page waits for a waiting version's answer (it refuses by itself once 3 s have passed). */
const ANSWER_WAIT_MS = 5000;
/** How long a page waits for a version that has said yes to be active. (Chromium activates one a second after the old one has ended, always.) */
const TAKE_OVER_WAIT_MS = 3000;
/** How often, meanwhile, the browser is reminded of it (takenOver). */
const REMIND_MS = 60;
/**
 * A new version of the service worker that is waiting is taken here, at the page's start, before any worker is made:
 * the one moment when nothing of OSSys can be fetching through the old one (no process, thread or module worker, no
 * code imported). Restart reloads the page, so it comes here too. The page asks the waiting version, which takes over
 * only when this page is its own build and the only window (the service worker's "take-update"; vite.config.ts), and
 * then waits until it is active and controls the page, so that every worker made afterwards is fetched through it.
 * Nothing waiting (the usual case): one question to the browser. No service worker (the first visit, the dev server):
 * nothing. Answers whether a version that said yes is still to come: then a worker's script may never be answered (the
 * old version is ended with the request in its hands), and the first is made with care (kernelWorkerAnswered).
 */
async function takeUpdate(): Promise<boolean> {
  const container = "serviceWorker" in navigator ? navigator.serviceWorker : null;
  if (!import.meta.env.PROD || !container?.controller) return false;
  // (Taken whatever sessions are kept: the page is fetched fresh and is the new build already, so a session an
  // earlier build froze is offered as that build's whether the update is taken or not, and one that checkpoints
  // itself is always kept.)
  const registration = await container.getRegistration().catch(() => undefined);
  if (!registration) return false;
  let next: ServiceWorker | null = null;
  if (registration.waiting) {
    const asked = registration.waiting;
    const paths = builtPaths();
    const taken = await new Promise<boolean>((answer) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = (event: MessageEvent<{ taken?: boolean }>) => answer(event.data?.taken === true);
      // (The version refuses once 3 s have passed since `at`, so that a late yes never comes after this page has gone on.)
      asked.postMessage({ type: "take-update", paths, at: Date.now() }, [channel.port2]);
      setTimeout(() => answer(false), ANSWER_WAIT_MS);
    });
    if (taken) next = asked;
  } else if (registration.active && registration.active !== container.controller) {
    // (Another page's start had it take over a moment ago, and it has not yet taken this page.)
    next = registration.active;
  }
  if (!next) return false;
  if (await takenOver(container, next)) { performance.mark("ossys:page update taken"); return false; }
  // Active, but it has not taken this page: a load is controlled by the version active when it starts. (Once only, so
  // that it never loops. And never while it still waits: the load's own request could be the one that is lost.)
  if (next.state === "activated") {
    const RELOADED = "ossys-update-reload";
    let again = false;
    try { again = sessionStorage.getItem(RELOADED) === null; sessionStorage.setItem(RELOADED, "1"); } catch { /* no storage: go on */ }
    if (again) { location.reload(); await new Promise(() => {}); }
  }
  return true;
}
/**
 * Waits until `next` is active and controls this page; false when it is not in time. Chromium ends the old version as
 * soon as it has nothing to do, and then activates the new one. A request of the page that comes just as it ends (the
 * browser's own for the page's icon, a few milliseconds into this) starts the old version again, and Chromium then
 * forgets to end it until the next page or worker is loaded, whose request goes to it and dies with it. So while
 * the new one still waits, a worker nobody needs is loaded to be that one, and ended: the service worker's own script,
 * which in a worker of a page's does nothing.
 */
function takenOver(container: ServiceWorkerContainer, next: ServiceWorker): Promise<boolean> {
  return new Promise((resolve) => {
    let spent: Worker | null = null;
    const end = (done: boolean) => { clearInterval(reminding); clearTimeout(late); spent?.terminate(); resolve(done); };
    const look = () => { if (next.state === "activated" && container.controller === next) end(true); };
    const reminding = setInterval(() => {
      if (next.state !== "installed") return;
      spent?.terminate();
      spent = new Worker(ownScript("/sw.js"), { name: "ossys-update" });
      spent.onerror = (event) => event.preventDefault();
    }, REMIND_MS);
    const late = setTimeout(() => end(false), TAKE_OVER_WAIT_MS);
    next.addEventListener("statechange", look);
    container.addEventListener("controllerchange", look);
    look();
  });
}
/** How often a running session looks for a new version, and how soon again at the most when the tab is seen again. */
const UPDATE_CHECK_MS = 60 * 60 * 1000;
const SEEN_CHECK_MS = 60 * 1000;
/**
 * In a long session a new version is looked for (the browser fetches /sw.js again, and installs a new one, which then
 * waits) every hour and when the tab is seen again; from the first screen on, never during boot. Nothing is taken or
 * reloaded here: when a version waits, the Wimp is told, and the task manager's OSSys menu offers Restart for it,
 * which asks programs first and takes it at the start that follows (takeUpdate). So also at a start while one waits
 * that could not be taken (another window of the origin was open). (This page may be the waiting version's build
 * already, loaded fresh under the old one; Restart is still what makes that version the one kept for offline use.)
 */
let noticing = false;
function noticeUpdates(): void {
  if (noticing || !import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  noticing = true;
  const container = navigator.serviceWorker;
  let told = false;
  let checked = 0;
  const watched = new WeakSet<ServiceWorkerRegistration>();
  const look = async () => {
    const registration = await container.getRegistration().catch(() => undefined);
    if (!registration || told) return;
    if (!watched.has(registration)) {
      watched.add(registration);
      registration.addEventListener("updatefound", () => {
        const installing = registration.installing;
        installing?.addEventListener("statechange", () => { if (installing.state === "installed") void look(); });
      });
    }
    if (registration.waiting) {
      told = true;
      desktop.updateReady();
    }
  };
  const check = () => {
    checked = Date.now();
    void container.getRegistration().then((registration) => registration?.update()).catch(() => {}).then(look);
  };
  setInterval(check, UPDATE_CHECK_MS);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && Date.now() - checked >= SEEN_CHECK_MS) check(); });
  void container.ready.then(look);
}

/** How long a check waits for a new version found to finish installing. */
const INSTALL_WAIT_MS = 60_000;
/**
 * "Check for updates" (the task manager's OSSys menu; the Wimp's set-option("system.update", "check")): the hourly
 * check done now, and its outcome. "ready": a new version waits (Restart takes it, as above); "current": none;
 * "offline": the server could not be reached; "failed": a new version was found but did not install; "none": this
 * page has no service worker to update (the dev server, or a browser without them).
 */
async function checkForUpdate(): Promise<string> {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return "none";
  const registration = await navigator.serviceWorker.getRegistration().catch(() => undefined);
  if (!registration) return "none";
  if (registration.waiting) return "ready";
  try { await registration.update(); } catch { return "offline"; }
  const installing = registration.installing;
  if (installing) {
    await new Promise<void>((done) => {
      const settled = () => { if (installing.state !== "installing") done(); };
      installing.addEventListener("statechange", settled);
      settled();
      setTimeout(done, INSTALL_WAIT_MS);
    });
  }
  if (registration.waiting) return "ready";
  return installing?.state === "redundant" ? "failed" : "current";
}

/** The renderer's own name, shortened: the GPU (or SwiftShader, llvmpipe) rather than the layers above it. */
function rendererName(text: string): string {
  let name = text.trim();
  const angle = /^ANGLE \((.*)\)$/.exec(name);
  if (angle) {
    // ("ANGLE (vendor, renderer, driver)": the middle part, split at the commas outside brackets.)
    const parts: string[] = [];
    let depth = 0, from = 0;
    const inner = angle[1]!;
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === "(") depth++;
      else if (inner[i] === ")") depth--;
      else if (inner[i] === "," && depth === 0) { parts.push(inner.slice(from, i)); from = i + 1; }
    }
    parts.push(inner.slice(from));
    name = (parts.length >= 2 ? parts[1]! : parts[0]!).trim();
  }
  name = name.replace(/\s*\(0x[0-9a-f]+\)/gi, "").replace(/\s+(Direct3D|vs_\d).*$/, "").replace(/\s+/g, " ").trim();
  // (Software renderers by their own short names; a GPU without its driver's details: "Vulkan 1.3.0 (SwiftShader Device (Subzero))" is SwiftShader, "llvmpipe (LLVM 15.0.7, 256 bits)" llvmpipe.)
  if (/swiftshader/i.test(name)) return "SwiftShader";
  if (/^llvmpipe\b/i.test(name)) return "llvmpipe";
  name = name.replace(/^(Vulkan|OpenGL( ES)?) [\d.]+ \((.*)\)$/, "$3").replace(/\((R|TM)\)/gi, "").replace(/\s*\([^()]*(\([^()]*\)[^()]*)*\)$/, "").replace(/\s+/g, " ").trim();
  return name.length > 60 ? `${name.slice(0, 59)}…` : name;
}

/**
 * What programs have for graphics ("system.graphics"): OpenGL ES 3.0 where a worker's OffscreenCanvas gives WebGL 2
 * (the personality's gl.ts), with the renderer where the browser says it. Found out only when first asked (System
 * info), never at boot: a context made and let go at once. (Asked of this page's OffscreenCanvas, as browsers that
 * have it here have it in workers too.)
 */
function graphicsOfThisBrowser(): string {
  const none = "software (no OpenGL)";
  try {
    if (typeof OffscreenCanvas === "undefined") return none;
    const gl = new OffscreenCanvas(1, 1).getContext("webgl2");
    if (!gl) return none;
    let renderer = "";
    try {
      // (Firefox gives the renderer as RENDERER; Chromium and Safari give "WebKit WebGL" there, and the renderer through the extension unless they hide it.)
      const plain = String(gl.getParameter(gl.RENDERER) ?? "");
      if (plain && !/^(WebKit WebGL|Mozilla)$/i.test(plain)) renderer = plain;
      else {
        const info = gl.getExtension("WEBGL_debug_renderer_info");
        if (info) renderer = String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL) ?? "");
      }
    } catch { /* not said */ }
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    const named = rendererName(renderer);
    return `OpenGL ES 3.0 on WebGL 2${named ? ` (${named})` : ""}`;
  } catch {
    return none;
  }
}

/**
 * Whether the computer runs on "mains" or "battery" ("system.power"), told now and at each change after. Only Chromium says,
 * and only to a page; elsewhere it is "unknown". Asked first when a program does (the model inside OSSys, ADR 0174).
 */
function tellPower(): void {
  interface Battery extends EventTarget { charging: boolean }
  const tell = (value: string) => desktop.tellSystem("system.power", value);
  const ask = (navigator as { getBattery?: () => Promise<Battery> }).getBattery;
  if (!ask) return tell("unknown");
  ask.call(navigator).then((battery) => {
    const now = () => tell(battery.charging ? "mains" : "battery");
    battery.addEventListener("chargingchange", now);
    now();
  }).catch(() => tell("unknown"));
}

/**
 * Another account signing in on this browser: what the last one left here (its storage's connections, the copy of its
 * files, its changes waiting, its look and Choices' copy) is forgotten first, as at Log out (account.ts). Its local
 * storage at once, before the desktop reads it; the rest before any worker is made.
 */
const anotherAccountForgotten = forgetIfAnotherAccount(whoIsUsing());
/** The account this page runs as (`<name>:<uid>`), whose session key alone it takes (sessions.ts); null without a gate. */
const runningAs = accountRunningAs(whoIsUsing());
/** Makes the first kernel worker, and keeps what it says until startKernel listens. */
function makeEarly(): EarlyWorker {
  const worker = makeKernelWorker();
  const made: EarlyWorker = { worker, held: [], error: null };
  worker.onmessage = (event: MessageEvent<FromKernel>) => { made.held.push(event); };
  worker.onerror = (event) => { made.error ??= event; };
  return made;
}
/**
 * The same while a new version of the service worker is still to come (takeUpdate), when the request for the worker's
 * script may never be answered: one that has said nothing (it says something as soon as it runs) is ended and another
 * made, each given twice as long as the last. The last is left to startKernel, which says so if it fails.
 */
async function kernelWorkerAnswered(): Promise<EarlyWorker> {
  for (let wait = 2000; ; wait *= 2) {
    const made = makeEarly();
    const end = performance.now() + wait;
    while (made.held.length === 0 && !made.error && performance.now() < end) await new Promise((done) => setTimeout(done, 20));
    if (made.held.length > 0 || made.error || wait >= 8000) return made;
    made.worker.terminate();
  }
}
/** Settled once nothing more about the service worker needs doing before workers are made (nor about what another account left), and the first is made. */
const beforeWorkers = Promise.all([takeUpdate().catch(() => false), anotherAccountForgotten]).then(async ([unsettled]) => {
  try { sessionStorage.removeItem("ossys-update-reload"); } catch { /* none */ }
  if (!self.crossOriginIsolated || !navigator.locks) return;
  early = unsettled ? await kernelWorkerAnswered() : makeEarly();
});
function dropEarly(): void {
  early?.worker.terminate();
  early = null;
}

const INSTANCE_LOCK = "ossys-instance";
const HELLO_TIMEOUT_MS = 10_000;

const status = document.getElementById("status")!;
const takeOver = document.getElementById("take-over") as HTMLButtonElement;
const consoleView = new ConsoleView(document.getElementById("console")!, document.getElementById("console-text")!);
const toDesktop = document.getElementById("to-desktop") as HTMLButtonElement;

/** The browser's audio, for the Audio module (and the desktop's own beep). */
const audio = new AudioHalf();

/** The running kernel, while there is one. */
let kernel: Worker | null = null;
/** When the user was last told that Node programs cannot run (sandbox.ts could not make its frame). */
let sandboxToldAt = -Infinity;
const desktop = new Desktop(
  document.getElementById("desktop")!,
  (event) => kernel?.postMessage({ type: "display-event", event } satisfies ToKernel),
);
// The user's storage: connected from Configure's Storage section; the page holds its tokens and folder handles.
// (Their Choices are kept in /home/!Boot by the Filer; where /home is kept is the base record, base.ts.)
// (While the chooser of suspended sessions covers the desktop waiting for /home, the storage's questions are asked on its card.)
const storage = new Storage({
  ask: (title, message, go, then, cancel, declined) => { if (!chooserPage?.coverAsk(title, message, go, then, cancel, declined)) desktop.ask(title, message, go, then, cancel, declined); },
  tell: (title, message) => desktop.tell(title, message), options: () => desktop.storedOptions(),
  homeless: (forgotten) => { if (forgotten) noteSessions(false); chooserPage?.homeless(); },
}, gateBase());
desktop.onOptionsStored = (options) => storage.optionsStored(options);
desktop.onMountFolder = (writable) => storage.chooseFolder(writable);
desktop.onAllowFolders = () => storage.allowFolders();
// A phone may end a page out of sight with no further word: what waits to be saved to the user's storage goes as it is put
// away. (Only where a finger is used: a computer's tab saves when it would have.)
document.addEventListener("visibilitychange", () => { if (desktop.touched && document.visibilityState === "hidden") void storage.flush(); });
/** What a session needs on a phone (phone.ts, ADR 0173): loaded only where the main pointer is a finger. */
const phone = matchMedia("(pointer: coarse)").matches ? import("./phone.ts").then((m) => new m.PhoneSession({
  home: () => storage.provider,
  notify: (summary, body) => desktop.handle({ type: "notify", from: "Session", summary, body, urgency: 2, timeout: 0, program: "", system: true }),
  away: (away) => desktop.tellSystem("system.away", away ? "on" : "off"),
})).catch((e: unknown) => { console.warn("OSSys on a phone:", e); return null; }) : null;
// What the Wimp asks the page (System info's Graphics line; Check for updates), answered when found out.
desktop.onSystem = (name, value) => {
  if (name === "system.graphics") setTimeout(() => desktop.tellSystem(name, graphicsOfThisBrowser()), 0);
  else if (name === "system.power") setTimeout(tellPower, 0);
  // (What a phone is: as touch.ts has it, by the screen's own size.)
  else if (name === "system.device") desktop.tellSystem(name, !matchMedia("(pointer: coarse)").matches ? "computer" : Math.min(screen.width, screen.height) < 600 ? "phone" : "tablet");
  else if (name === "system.update" && value === "check") void checkForUpdate().catch(() => "failed").then((found) => desktop.tellSystem(name, found));
};
// The desktop's error beep and a terminal's bell are tones like any other.
desktop.onTone = (frequencyHz, durationMs, volume) => audio.tone(frequencyHz, durationMs, volume);
/** Set when the session is ended from the desktop: called to let go of the kernel. */
let shutDown: (() => void) | null = null;
/**
 * A session being suspended: the page adds what only it knows (the windows' layout, terminals' text) to
 * what the Wimp says is to come back, and hands it back for the Filer to keep in /home/!Boot/snapshots; while the Filer
 * waits for the upload it shows that, and why if it failed (the session then carries on). Its name, once it is kept,
 * for the screen that follows. (sessions.ts is loaded only when a session is suspended.)
 */
let kernelVersion = "";
let suspendedName = "";
/** What of it was not kept as it was (the Wimp's words, a program each), said on the screen that follows. */
let suspendedLost: string[] = [];
desktop.onSuspend = (name, resume, layout, exact) => {
  if (exact.trees.length > 0) desktop.onExactSessions?.(true);
  noteSessions(true);
  void import("./sessions.ts").then((m) => desktop.tellSystem("system.suspend", m.snapshot(name, whoIsUsing()?.uid ?? 1000, kernelVersion, resume, layout, exact)));
};
// While sessions with exact parts are kept (the Filer says at each start), a waiting update is not taken
// at a start: their processes resume only on the build that froze them. A note in this browser, read by takeUpdate.
desktop.onExactSessions = (some) => { try { if (some) localStorage.setItem(EXACT_SESSIONS, "1"); else localStorage.removeItem(EXACT_SESSIONS); } catch { /* no storage */ } };
desktop.onSuspendState = (word, name, lost) => {
  if (name !== undefined) { suspendedName = name; suspendedLost = lost ?? []; }
  else void loadChooser().then((m) => m.waiting(word, { provider: storage.provider, unsaved: storage.unsavedBytes }));
};
// (What the storage says of saving and fetching: for a suspend's or a resume's card, which ignores it while none is up.)
storage.onSaving = (pending, bytes) => chooserPage?.saving(pending, bytes);
storage.onFetched = (bytes) => chooserPage?.fetched(bytes);

/**
 * The chooser of suspended sessions, drawn by the page, which sessions.ts holds: the
 * Filer lists, deletes and resumes (or resumes the one Configure's Checkpointing chose, the card saying so). Where this
 * browser has noted that sessions are kept (or exact ones, or the address has ?sessions),
 * and the start is an ordinary one (not ?safe, ?shell or ?noboot), sessions.ts is fetched at once and the desktop is
 * covered by its card from the moment it would first be shown, until the Filer, once /home is connected, says what is
 * kept. Anywhere else nothing of it is loaded, and the desktop shows as it comes: the Filer's word that none are kept
 * costs a parse here; only one that some are (a new browser, a home connected later) loads it, the card then over the desktop.
 */
function noteSessions(some: boolean): void {
  try { if (some) localStorage.setItem(SESSIONS_KEPT, "1"); else localStorage.removeItem(SESSIONS_KEPT); } catch { /* no storage */ }
}
const sessionsNoted = (() => {
  const start = new URLSearchParams(location.search);
  if (start.has("safe") || start.has("shell") || start.has("noboot")) return false;
  if (start.has("sessions")) return true;
  try { return localStorage.getItem(SESSIONS_KEPT) !== null || localStorage.getItem(EXACT_SESSIONS) !== null; } catch { return false; }
})();
let chooserPage: typeof import("./sessions.ts") | null = null;
// (One load, whatever asks for it: the Filer's words are handed on in the order they came, each after the one before.
// Two loads at once could finish in either order, and "resumed" taken before "resuming" left the card up.)
let chooserLoad: Promise<typeof import("./sessions.ts")> | null = null;
const loadChooser = () => (chooserLoad ??= import("./sessions.ts").then((m) => (chooserPage = m), (e: unknown) => { chooserLoad = null; throw e; }));
const chooserLoading = sessionsNoted ? loadChooser() : null;
const chooserHost = {
  tell: (word: string) => desktop.tellSystem("system.session-chosen", word),
  kept: noteSessions,
  fetching: (on: boolean) => storage.watchFetching(on),
  ended: () => { if (document.body.dataset.view === "desktop") desktop.refocus(); },
};
desktop.onSessionsKept = (value) => {
  // (None kept, or none offered: only the note, unless the card is already here.)
  const quiet = /^\{"state": "(none|skipped)"/.exec(value);
  if (!chooserPage && quiet) { if (quiet[1] === "none") noteSessions(false); return; }
  void loadChooser().then((m) => m.sessionsKept(value, chooserHost));
};
document.getElementById("off")!.addEventListener("click", () => location.reload());

/** Shows the desktop, or the system console (the Supervisor's prompt) over it. */
function setView(view: "console" | "desktop") {
  document.body.dataset.view = view;
  endSplash();
  tellShown();
  if (view === "desktop") { consoleView.blur(); desktop.refocus(); }
  else consoleView.focus();
}
toDesktop.addEventListener("click", () => setView("desktop"));
// F12 switches between the two, as it brought up the command line on RISC OS.
window.addEventListener("keydown", (event) => {
  // (Not Shift-Ctrl-F12, the desktop's, nor F12 for a window that takes the desktop's keys: ADR 0125.)
  if (event.key !== "F12" || document.body.dataset.boot !== "ok" || document.body.dataset.covered !== undefined || (keysTaken() && !(event.ctrlKey && event.shiftKey))) return;
  event.preventDefault();
  setView(document.body.dataset.view === "desktop" ? "console" : "desktop");
}, true);

/**
 * The banner stays up from the page's first paint until the desktop shows (or the console is
 * what there is to show), so that the Supervisor's prompt is not seen on the way to the desktop.
 */
let splashTimer: ReturnType<typeof setTimeout> | undefined;
function endSplash() {
  clearTimeout(splashTimer);
  progress(1);
  delete document.body.dataset.splash;
}

/**
 * The splash's progress bar, a fraction of boot as the page sees it: the boot modules loading take it
 * to 80%, kernel-up to 88%, the kernel asking for the desktop to 94%, and the desktop shown ends it.
 * It never goes back.
 */
const splashBar = document.getElementById("splash-progress");
let progressAt = 0;
function progress(fraction: number): void {
  if (!splashBar || fraction <= progressAt) return;
  progressAt = Math.min(1, fraction);
  splashBar.style.setProperty("--progress", String(progressAt));
  splashBar.setAttribute("aria-valuenow", String(Math.round(progressAt * 100)));
}
progress(0.04);

/**
 * Tells the kernel, once, that boot is over as the user sees it: kernel-up has been handled and
 * the first screen (the desktop; the console where none is coming) has been painted. What must
 * not compete with putting the desktop up (boot services, the style's applets, /sys/warm) waits
 * for this. A tab that is not being painted (in the background) says so after a second instead.
 */
let kernelUp = false, shownTold = false;
/** Which view the kernel last asked for. The desktop is shown once its look is in place (the page reads the theme itself). */
let wanted: "console" | "desktop" | null = null;
/** How long the desktop waits for its look before it is shown as it is (the look follows when it comes). */
const LOOK_WAIT_MS = 4000;
function tellShown(whatever = false) {
  if (!kernelUp || shownTold || (!whatever && document.body.dataset.view !== "desktop")) return;
  shownTold = true;
  let told = false;
  const tell = () => { if (!told) { told = true; performance.mark("ossys:page shown"); kernel?.postMessage({ type: "shown" } satisfies ToKernel); desktop.lookShown(); renewSession(); storage.shown(); noticeUpdates(); shownForAccount(); void phone?.then((p) => p?.shown()); } };
  requestAnimationFrame(() => setTimeout(tell, 0));
  setTimeout(tell, 1000);
}

function setState(state: "booting" | "ok" | "failed" | "blocked" | "superseded" | "off", text: string) {
  document.body.dataset.boot = state;
  if (state === "booting") document.body.dataset.splash = "";
  else if (state !== "ok") endSplash();
  status.textContent = text;
}

function fail(reason: string): never {
  setState("failed", `OSSys cannot boot: ${reason}`);
  throw new Error(`OSSys cannot boot: ${reason}`);
}

/**
 * Boot marks (cheap, always on): the kernel, its modules and this page each `performance.mark` what
 * they have done, under names starting "ossys:" (module loads, the Wimp's steps, the Filer's, the
 * theme and sprites arriving here). The kernel's come over with kernel-up and are put on this
 * page's timeline, so `performance.getEntriesByType("mark")` shows them all from navigation
 * start. `await __ossysMarks()` fetches those made since (the Filer's apps, applets).
 */
const seenMarks = new Set<string>();
function takeMarks(from: BootMarks): void {
  for (const [name, at] of from.marks) {
    if (seenMarks.has(name)) continue;
    seenMarks.add(name);
    performance.mark(name, { startTime: at + (from.origin - performance.timeOrigin) });
  }
}
const marksWaiting: (() => void)[] = [];
(window as unknown as { __ossysMarks: () => Promise<void> }).__ossysMarks = () => new Promise((resolve) => {
  marksWaiting.push(resolve);
  kernel?.postMessage({ type: "marks" } satisfies ToKernel);
});

/**
 * Who is using OSSys: behind the gate, its cookie `ossys-who` (`__Host-ossys-who` over
 * https, and then only that) says "<name>:<uid>:<gid>", set when they signed in or came as a guest. It is read here, not asked
 * for, so boot waits for nothing and a cached OSSys boots offline as its last user. None: `user`, 1000.
 */
function whoIsUsing(): Identity | undefined {
  // (Then ":" and their groups, `<name>.<gid>` joined by "+".)
  // (By its name over https alone: a cookie without the prefix may have been set by another name of the site, such
  // as a sandbox under it, for the site's whole domain.)
  const name = location.protocol === "https:" ? "__Host-ossys-who" : "ossys-who";
  const m = new RegExp(`(?:^|;\\s*)${name}=([a-z][a-z0-9_-]{0,31}):(\\d{1,10}):(\\d{1,10})(?::([a-z0-9_.+-]{0,2000}))?(?:;|$)`).exec(document.cookie);
  return m ? { name: m[1]!, uid: Number(m[2]), gid: Number(m[3]), ...(m[4] ? { groups: parseGroups(m[4]) } : {}) } : undefined;
}

function startKernel(): Worker {
  // The theme and the backdrop are read from the image while the kernel starts.
  const look = Promise.race([desktop.startLook().catch((e: unknown) => console.warn("the desktop's look:", e)), new Promise<void>((done) => setTimeout(done, LOOK_WAIT_MS))]);
  const made = early;
  early = null;
  const worker = made?.worker ?? makeKernelWorker();

  // (Counted from the last it said of its progress: a slow phone may take longer than this over the whole of a first boot.)
  const answering = () => setTimeout(() => { answered.abort(); fail(`the kernel did not answer within ${HELLO_TIMEOUT_MS / 1000}s.`); }, HELLO_TIMEOUT_MS);
  let timeout = answering();
  // (A phone stops a page out of sight after a minute, and the clock goes on: the time away is not the kernel's.)
  const answered = new AbortController();
  document.addEventListener("resume", () => { clearTimeout(timeout); timeout = answering(); }, { signal: answered.signal });

  worker.onerror = (event) => {
    clearTimeout(timeout);
    answered.abort();
    fail(`the kernel worker failed to start${event.message ? `: ${event.message}` : "."}`);
  };

  worker.onmessage = (event: MessageEvent<FromKernel>) => {
    const reply = event.data;
    if (reply.type === "console-output") return consoleView.write(reply.bytes);
    if (reply.type === "boot-progress") {
      if (!kernelUp) { clearTimeout(timeout); timeout = answering(); }
      return progress(0.04 + 0.76 * (reply.done / Math.max(1, reply.of)));
    }
    if (reply.type === "marks") { takeMarks(reply); for (const resolve of marksWaiting.splice(0)) resolve(); return; }
    if (reply.type === "audio-hello") return audio.attach(reply.status);
    if (reply.type === "audio") return audio.handle(reply.command);
    if (reply.type === "host-port") return desktop.hostPort(reply.port);
    if (reply.type === "cloud-port") return storage.attach(reply.port);
    // The account's key for suspended sessions and sealed copies, from the gate once a session (kept in memory alone,
    // account.ts), handed to the kernel worker; asked afresh when a kept one failed to open a copy.
    if (reply.type === "snapshot-key-wanted") {
      void import("./sessions.ts").then((m) => m.snapshotKey(runningAs, anotherAccount, reply.fresh === true)).then((answer) => {
        worker.postMessage({ type: "snapshot-key", request: reply.request, ...(typeof answer === "string" ? { why: answer } : { key: answer }) } satisfies ToKernel);
      });
      return;
    }
    // A Node program: its worker is made in the sandbox, a frame on an origin of its own, made when first wanted.
    if (reply.type === "node-process") {
      const { pid, start, port } = reply;
      // (The process ends as crashed, its reason in the system log; the user is told too, at most once a minute.)
      const failed = (why: string) => {
        if (Date.now() - sandboxToldAt < 60_000) return;
        sandboxToldAt = Date.now();
        desktop.tell("Node programs", `Node programs cannot run: ${why}.`);
      };
      import("./sandbox.ts").then((m) => m.startNode(worker, pid, start, port, failed), (e: unknown) => { port.postMessage({ crash: `the sandbox could not be loaded: ${e instanceof Error ? e.message : String(e)}` }); port.close(); });
      return;
    }
    if (reply.type === "display") {
      if (reply.command.type === "power") {
        // Restart starts everything afresh; Shutdown stops, and says so; Log out signs this browser out of the site's gate,
        // which ends the sign-in and says so on a page that leads back to signing in. (What waits to be saved to the user's storage goes first.)
        // Log out also has this browser forget the user's storage (account.ts), once the kernel, which holds it, has gone.
        const { restart, logOut } = reply.command;
        void storage.flush().then(() => {
          if (logOut) logOutNow();
          else if (restart) { forgetSessionKey(); location.reload(); }
          else shutDown?.();
        });
        return;
      }
      if (reply.command.type === "show") {
        wanted = reply.command.desktop ? "desktop" : "console";
        progress(0.94);
        if (wanted === "console") setView("console");
        // (Where suspended sessions may be kept, the chooser's card covers it first: the desktop is never seen before the choice.)
        else void Promise.all([look, chooserLoading?.then((m) => m.cover(chooserHost)).catch(() => {})]).then(() => { if (wanted === "desktop" && kernel === worker) setView("desktop"); });
      } else {
        // (A frame surface's port: kept for the canvas that shows it.)
        if (reply.port && reply.command.type === "surface-attach") keepFramePort(reply.command.buffer, reply.port);
        if (reply.video && reply.command.type === "surface-attach") keepVideo(reply.command.owner, reply.video);
        desktop.handle(reply.command);
      }
      return;
    }
    if (reply.type === "video-gone") { dropVideo(reply.owner); return; }
    clearTimeout(timeout);
    answered.abort();
    if (reply.type === "boot-failed") fail(`the kernel could not start: ${reply.message}`);
    if (reply.type !== "kernel-up") return;
    kernelVersion = reply.version;
    const yn = (value: boolean) => (value ? "yes" : "NO");
    document.body.dataset.kernelCaps = JSON.stringify(reply.caps);
    setState(
      "ok",
      [
        `kernel up — OSSys kernel ${reply.version} in a dedicated worker`,
        `kernel cross-origin isolated:   ${yn(reply.caps.crossOriginIsolated)}`,
        `kernel has SharedArrayBuffer:   ${yn(reply.caps.sharedArrayBuffer)}`,
        `kernel can spawn workers:       ${yn(reply.caps.nestedWorkers)}`,
        `modules: ${reply.modules.join(", ")}`,
      ].join("\n"),
    );
    document.body.dataset.modules = reply.modules.join(",");
    // The kernel's boot marks join the page's own, on the page's clock.
    performance.mark("ossys:kernel-up");
    progress(0.88);
    if (reply.marks) takeMarks(reply.marks);
    toDesktop.hidden = false;
    consoleView.attach((message) => worker.postMessage(message));
    kernelUp = true;
    if (document.body.dataset.view === "desktop") setView("desktop");
    // No desktop is coming (?safe, ?shell, a module that failed), or none has come: the console is shown.
    else if (query.has("safe") || query.has("shell")) { endSplash(); tellShown(true); }
    else splashTimer = setTimeout(() => { if (wanted !== "desktop") { endSplash(); tellShown(true); } }, 2500);
  };

  // ?safe in the address boots to the Supervisor's recovery prompt and starts nothing else;
  // ?shell boots into bash on the system console, with no desktop; ?noboot leaves the user's own /home/!Boot alone for
  // the session (its scripts not run, its Choices neither read nor written: the read-only option system.noboot);
  // ?sessions offers the suspended sessions kept on the chooser, whatever Configure's Checkpointing says the start does
  // (the read-only option system.sessions-ask): the way back from a session the start resumes that is broken or unwanted.
  const query = new URLSearchParams(location.search);
  const user = whoIsUsing();
  // (What the worker made at the page's start said before anyone listened, in order.)
  if (made?.error) worker.onerror?.(made.error);
  for (const event of made?.held ?? []) worker.onmessage?.(event);
  // (Beside the start, never before it.)
  checkAccount();
  // (Under ?shell and ?noboot the Filer offers no suspended sessions.)
  worker.postMessage({ type: "hello", safe: query.has("safe"), ...(phone ? { sparing: true } : {}), ...(query.has("shell") ? { boot: "/bin/bash" } : {}), options: [...desktop.storedOptions(), desktop.unsavedOption(), ...(query.has("noboot") ? [["system.noboot", "on"] as [string, string]] : []), ...(query.has("sessions") ? [["system.sessions-ask", "on"] as [string, string]] : []), ...(query.has("shell") ? [["system.shell", "on"] as [string, string]] : [])], tz: desktop.timeZone(), ...(user ? { user } : {}) } satisfies ToKernel);
  return worker;
}

/** Runs OSSys for as long as this tab holds the instance lock. */
async function runWhileHolding(tookOver = false): Promise<void> {
  void phone?.then((p) => p?.start(tookOver));
  takeOver.hidden = true;
  setState("booting", "booting…");
  kernelUp = shownTold = false;
  wanted = null;
  const worker = startKernel();
  kernel = worker;
  let off = false;
  try {
    // Hold the lock until the tab closes, another tab steals it, or OSSys is shut down.
    await new Promise<void>((resolve) => { shutDown = () => { off = true; resolve(); }; });
  } finally {
    shutDown = null;
    void phone?.then((p) => p?.over());
    consoleView.detach();
    kernel = null;
    worker.terminate();
    audio.closeAll();
    desktop.clear();
    toDesktop.hidden = true;
    setView("console");
    if (off && suspendedName) {
      // (The session kept in /home/!Boot/snapshots.)
      const name = suspendedName;
      suspendedName = "";
      setState("off", `Session '${name}' suspended.`);
      void loadChooser().then((m) => m.showSuspended(name, accountSummary ? { logOut: logOutNow, waiting: storage.waitingCount, to: storage.provider } : null, suspendedLost));
    } else if (off) setState("off", loggingOut ? "Logging out…" : "OSSys has shut down.");
  }
}

/**
 * Logging out: the kernel let go (CloudFS among it, which writes the copy of the files), what this browser kept of the
 * user forgotten (forgetAccount: the storage's connections, the copy, what waits to be sent), then the gate's sign-out,
 * a form's POST, as the gate's own sign-out page sends it: from this origin, so the gate takes it.
 */
function logOutNow(): void {
  loggingOut = true;
  forgetSessionKey();
  shutDown?.();
  void forgetAccount().then(() => {
    const form = document.createElement("form");
    form.method = "post";
    form.action = "/logout";
    document.body.append(form);
    form.submit();
  });
}
let loggingOut = false;

/**
 * The gate gave a session key for another account than the one this page runs as (another signed in, in another tab
 * or in the "Sign in again" window): the key is not used, and the user is told once, and offered to log out or to start
 * again (as that account, when what this one left here is forgotten first: forgetIfAnotherAccount).
 */
let anotherAccountTold = false;
function anotherAccount(account: string): void {
  forgetSessionKey();
  if (anotherAccountTold) return;
  anotherAccountTold = true;
  const name = account.split(":")[0] ?? "";
  desktop.ask("Signed in as another account",
    `This site is now signed in as ${name ? `"${name}"` : "another account"}, not as the account OSSys is running as here. ` +
    "Suspended sessions cannot be kept or opened until you log out, or restart OSSys as that account.",
    "Log out", () => void storage.flush().then(logOutNow), "Restart", () => void storage.flush().then(() => { forgetSessionKey(); location.reload(); }));
}

function superseded(error: unknown) {
  if (error instanceof DOMException && error.name === "AbortError") {
    delete document.body.dataset.kernelCaps;
    void phone?.then((p) => p?.over());
    setState("superseded", "OSSys moved to another tab. Reload this tab to bring it back here.");
    return;
  }
  throw error;
}

// Behind the sign-in gate, a read of the image after the session has ended is
// refused, and the reader says so on this channel: a bar offers to sign in again in a window of the
// gate's own, which says so on the same channel when it is done. (No gate, nothing is ever said.)
{
  const bar = document.getElementById("signed-out")!;
  const channel = new BroadcastChannel(SESSION_CHANNEL);
  channel.onmessage = (event: MessageEvent<{ type?: string }>) => {
    if (event.data?.type === "signed-out") bar.hidden = false;
    if (event.data?.type === "signed-in") bar.hidden = true;
  };
  document.getElementById("sign-in-again")!.addEventListener("click", () => {
    window.open("/login?again=1", "ossys-sign-in", "popup,width=520,height=640");
  });
}

// Behind the gate the session cookie does not slide (the gate sets none on the site's files), so the
// page asks the gate to issue it again: ten seconds after the first screen, then once a day while
// OSSys runs. Nothing waits for it and a failure says nothing: offline, or
// no gate (a 404, after which it stops; `pnpm dev`, which has none, never asks). A 401 is a session
// already ended: the bar, as when the image says so.
let renewing = false;
function renewSession() {
  if (renewing || import.meta.env.DEV) return;
  renewing = true;
  const renew = () => {
    fetch("/gate/api/session/renew", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", credentials: "same-origin" })
      .then((response) => {
        if (response.status === 404) clearInterval(daily);
        if (response.status === 401) document.getElementById("signed-out")!.hidden = false;
        if (response.status === 403) checkAccount(true);
      })
      .catch(() => {});
  };
  const daily = setInterval(renew, 24 * 60 * 60 * 1000);
  setTimeout(renew, 10_000);
}

// The account behind the gate (account.ts): asked about beside the start, never waited for. Its summary
// becomes the read-only option system.account (Configure's Account section) once the desktop has been shown; an
// account no longer active has this browser delete what it kept, and the gate's page then says so. With no gate (a
// 404), offline, or a session that merely ended, nothing happens. Never asked in development (`pnpm dev` has no gate).
function checkAccount(again = false): void {
  // (In development, a test may stand in for the gate's answer: `account` in localStorage["ossys-storage-dev"].)
  if (import.meta.env.DEV) {
    try { const a = (JSON.parse(localStorage.getItem("ossys-storage-dev") ?? "null") as { account?: unknown } | null)?.account; if (a) accountSummary = JSON.stringify(a); } catch { /* none */ }
    return;
  }
  if (accountAsked && !again) return;
  accountAsked = true;
  void askAccount().then(async (answer) => {
    if (answer?.kind === "summary") {
      accountSummary = JSON.stringify(answer.summary);
      if (accountShown) desktop.tellSystem("system.account", accountSummary);
    } else if (answer?.kind === "inactive") {
      await forgetEverything();
      location.replace("/inactive");
    }
  });
}
function shownForAccount(): void {
  accountShown = true;
  if (accountSummary) desktop.tellSystem("system.account", accountSummary);
}

// In a production build, a service worker keeps the app's files so the page loads offline.
// (Not in development: the dev server's files change under the same names. Registered, which also looks for a new
// version, once a waiting one has had its chance to take over: takeUpdate.)
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  void beforeWorkers.then(() => navigator.serviceWorker.register(ownScript("/sw.js"))).catch((error: unknown) => console.warn("OSSys: no offline support:", error));
}

if (!self.crossOriginIsolated) {
  fail(
    "this page is not cross-origin isolated, so SharedArrayBuffer is unavailable. " +
      "Every response needs Cross-Origin-Opener-Policy: same-origin and " +
      "Cross-Origin-Embedder-Policy: require-corp.",
  );
}
if (!navigator.locks) {
  fail("this browser has no Web Locks support.");
}

takeOver.addEventListener("click", () => {
  navigator.locks.request(INSTANCE_LOCK, { steal: true }, () => runWhileHolding(true)).catch(superseded);
});

// (Once the service worker is settled: takeUpdate.)
void beforeWorkers.then(() => navigator.locks
  .request(INSTANCE_LOCK, { ifAvailable: true }, async (lock) => {
    if (!lock) {
      dropEarly();
      setState("blocked", "OSSys is already running in another tab.");
      takeOver.hidden = false;
      return;
    }
    await runWhileHolding();
  })
  .catch(superseded));
