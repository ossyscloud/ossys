// The page's side of the sandbox: the hidden frame, on an origin of its own (in production a name
// under the site's or a registrable domain of its own, never the site's own name), where Node processes run. Loaded when the kernel worker first
// asks for a Node process, never at boot; the frame is made then, and kept for the session.
//
// The page only introduces the two: each process's port, from the kernel worker, is handed to the frame, and calls
// then go between them without the page. It also watches the frame: one that stops answering is taken away, the
// kernel worker is told (its Node processes end, as crashed), and the next Node process makes it again.
import { TAG, type FromFrame, type NodeStart, type ToFrame } from "../../sandbox/src/protocol.ts";
import type { ToKernel } from "./protocol.ts";

/** The sandbox build this page was built with (packages/sandbox/build-env.ts): "" on the dev server. */
const VERSION = String(import.meta.env.OSSYS_SANDBOX ?? "");
/** The sandbox's origin this page was built for: "" on the dev server, and in a build made without one. */
const GIVEN = String(import.meta.env.OSSYS_SANDBOX_ORIGIN ?? "");

/**
 * The sandbox's origin: the one this build was given (OSSYS_SANDBOX_ORIGIN), or in development the sandbox's dev
 * server, port 5175, by the other name of this machine (localhost and 127.0.0.1 are different sites, as the page's
 * domain and the sandbox's are in production).
 */
export function sandboxOrigin(): string {
  if (GIVEN) return GIVEN;
  const host = location.hostname === "localhost" ? "127.0.0.1" : location.hostname === "127.0.0.1" ? "localhost" : location.hostname;
  return `${location.protocol}//${host}:5175`;
}

/** How often the frame is asked whether it is there, and how many unanswered askings lose it. */
const PING_MS = 5000, MISSES = 2;
/** How long the frame has to load and say it is ready. */
const READY_MS = 20_000;

interface Frame { element: HTMLIFrameElement; window: Window; origin: string }
let frame: Promise<Frame> | null = null;

/** The frame, made the first time it is wanted (and again after it was lost). */
function sandboxFrame(kernel: Worker): Promise<Frame> {
  return frame ??= new Promise<Frame>((resolve, reject) => {
    const origin = sandboxOrigin();
    if (import.meta.env.PROD && (!VERSION || !GIVEN)) {
      reject(new Error("this build has no sandbox for Node programs (it was built without OSSYS_SANDBOX_ORIGIN)"));
      return;
    }
    const element = document.createElement("iframe");
    element.hidden = true;
    element.title = "OSSys sandbox";
    element.setAttribute("aria-hidden", "true");
    // (Cross-origin isolated, as the page: Chromium needs it allowed; Firefox isolates a frame whose headers ask.)
    element.allow = "cross-origin-isolated";
    // (Scripts, and its own origin, for its service worker and SharedArrayBuffer; nothing else a frame may do: no
    // forms, popups, top navigation, downloads or modals. Where the sandbox is under the site's name, its being unable
    // to navigate the page is what lets the gate refuse every request from another origin of the site but such a
    // navigation. Never add to it.)
    element.setAttribute("sandbox", "allow-scripts allow-same-origin");
    element.referrerPolicy = "no-referrer";
    element.src = `${origin}/${VERSION ? `${VERSION}/` : ""}`;
    let settled = false;
    const fail = (why: string) => { if (settled) return; settled = true; clearTimeout(timer); window.removeEventListener("message", listen); element.remove(); frame = null; reject(new Error(why)); };
    const timer = setTimeout(() => fail(`the sandbox at ${origin} did not answer`), READY_MS);
    // A frame that cannot load says nothing (its error page is of another origin), so ask the origin at once as well:
    // nothing there (a server not running, a port not published) fails now, not after READY_MS.
    fetch(`${origin}/${VERSION ? `${VERSION}/` : ""}`, { mode: "no-cors", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" })
      .catch(() => fail(`the sandbox for Node programs at ${origin} cannot be reached`));
    const listen = (event: MessageEvent<FromFrame>) => {
      const from = element.contentWindow;
      if (!from || event.origin !== origin || event.source !== from || event.data?.tag !== TAG || event.data.type !== "ready") return;
      if (!event.data.isolated) return fail(`the sandbox at ${origin} is not cross-origin isolated`);
      if (VERSION && event.data.version !== VERSION) return fail(`the sandbox at ${origin} is version ${event.data.version}, not this page's ${VERSION}`);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener("message", listen);
      const made = { element, window: from, origin };
      watch(kernel, made);
      resolve(made);
    };
    window.addEventListener("message", listen);
    document.body.append(element);
  });
}

/** Asks the frame every PING_MS whether it is there; MISSES unanswered and it is lost. */
function watch(kernel: Worker, made: Frame): void {
  let asked = 0, answered = 0, misses = 0;
  const listen = (event: MessageEvent<FromFrame>) => {
    if (event.origin === made.origin && event.source === made.window && event.data?.tag === TAG && event.data.type === "pong") answered = Math.max(answered, event.data.n);
  };
  window.addEventListener("message", listen);
  const timer = setInterval(() => {
    misses = answered < asked ? misses + 1 : 0;
    if (misses >= MISSES) {
      clearInterval(timer);
      window.removeEventListener("message", listen);
      made.element.remove();
      frame = null;
      kernel.postMessage({ type: "sandbox-lost", message: "the sandbox stopped answering" } satisfies ToKernel);
      return;
    }
    made.window.postMessage({ tag: TAG, type: "ping", n: ++asked } satisfies ToFrame, made.origin);
  }, PING_MS);
}

/** Starts a Node process in the sandbox, handing it the port to its relay in the kernel worker. */
export function startNode(kernel: Worker, pid: number, start: NodeStart, port: MessagePort, onFail?: (why: string) => void): void {
  sandboxFrame(kernel).then(
    (made) => made.window.postMessage({ tag: TAG, type: "start", pid, start } satisfies ToFrame, made.origin, [port]),
    (e: unknown) => {
      const why = e instanceof Error ? e.message : String(e);
      port.postMessage({ crash: why });
      port.close();
      onFail?.(why);
    },
  );
}
