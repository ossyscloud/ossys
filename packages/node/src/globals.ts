// The global scope a Node program sees: Node's globals (process, Buffer, global, the timers,
// setImmediate, console, navigator) put over the worker's, and the browser's own (self, importScripts, location,
// postMessage...) taken away, since packages tell Node from a browser by them. What networking will bring (fetch,
// WebSocket) says so when used.
import { nodeError } from "./errors.ts";
import { Buffer } from "./lib/buffer.ts";
import { NODE_VERSION, type NodeProcess } from "./lib/process.ts";
import { timers } from "./lib/timers.ts";
import { installNetGlobals } from "./lib/fetch.ts";
import { makeGlobalConsole } from "./registry.ts";

/** Browser globals no Node program has. (The sandbox may take away more: it decides what the page's origin keeps.) */
const BROWSER_ONLY = [
  "self", "importScripts", "postMessage", "onmessage", "onmessageerror", "onerror", "onlanguagechange", "onoffline", "ononline", "onrejectionhandled", "onunhandledrejection",
  "close", "location", "name", "WorkerGlobalScope", "DedicatedWorkerGlobalScope", "WorkerLocation", "WorkerNavigator", "FileReaderSync",
  "requestAnimationFrame", "cancelAnimationFrame", "indexedDB", "caches", "XMLHttpRequest", "XMLHttpRequestEventTarget", "XMLHttpRequestUpload",
  "Notification", "IDBFactory", "IDBDatabase", "CacheStorage", "Cache", "ServiceWorkerRegistration", "SharedWorker", "Worker",
];
/** What is not here, saying so when used (fetch and WebSocket are lib/fetch.ts's). */
const NETWORKING = ["EventSource"];

export function installGlobals(p: NodeProcess): void {
  const g = globalThis as unknown as Record<string, unknown>;
  const define = (name: string, value: unknown, enumerable = false) => {
    try { Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable }); } catch { /* a property the host will not let go */ }
  };
  for (const name of BROWSER_ONLY) {
    try { delete g[name]; } catch { /* not configurable */ }
    if (name in g) define(name, undefined);
  }
  for (const name of NETWORKING) {
    const what = name;
    define(name, name === "fetch"
      ? async () => { throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "fetch is not available in OSSys's Node yet (it comes with networking)"); }
      : class { constructor() { throw nodeError("ERR_OSSYS_NOT_SUPPORTED", `${what} is not available in OSSys's Node (Node 24 has it only with --experimental-eventsource)`); } });
  }
  installNetGlobals(define);
  define("global", globalThis);
  define("process", p);
  define("Buffer", Buffer);
  for (const [name, fn] of Object.entries(timers)) define(name, fn, true);
  define("console", makeGlobalConsole());
  define("navigator", {
    hardwareConcurrency: (g.navigator as { hardwareConcurrency?: number } | undefined)?.hardwareConcurrency ?? 1,
    language: "en-US", languages: ["en-US"], platform: "linux", userAgent: `Node.js/${NODE_VERSION.split(".")[0]}`,
  });
  // V8 has Error.captureStackTrace, which Node programs use freely; Firefox's engine has not.
  const E = Error as unknown as { captureStackTrace?: (o: object, f?: unknown) => void; stackTraceLimit?: number };
  if (typeof E.captureStackTrace !== "function") {
    E.captureStackTrace = (o: object) => {
      const stack = new Error().stack?.split("\n").slice(2).map((l) => `    at ${l}`).join("\n") ?? "";
      const head = `${(o as { name?: string }).name ?? "Error"}${(o as { message?: string }).message ? `: ${(o as { message?: string }).message}` : ""}`;
      Object.defineProperty(o, "stack", { value: `${head}\n${stack}`, writable: true, configurable: true });
    };
  }
  if (E.stackTraceLimit === undefined) E.stackTraceLimit = 10;
}
