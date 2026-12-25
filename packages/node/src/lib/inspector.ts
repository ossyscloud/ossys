// node:inspector and node:inspector/promises. OSSys's Node runs in a browser's worker, with no V8 inspector to reach
// and no port for a debugger to connect to: open() says so (ERR_INSPECTOR_NOT_AVAILABLE, as a Node built without the
// inspector does), url() is undefined, waitForDebugger() is not active, close() does nothing. A Session connects to
// this thread and answers the few methods a program asks to find its way (Runtime.enable and evaluate,
// Debugger.enable, Console.enable, Schema.getDomains, Runtime.getHeapUsage); the profilers, and every other method, are
// refused as V8 refuses a method it does not know (ERR_INSPECTOR_COMMAND, -32601), so a program that tries one falls
// back as it would on a Node without them.
import { nodeError } from "../errors.ts";
import { EventEmitter } from "./events.ts";
import { processObject } from "./process.ts";

type Callback = (err: Error | null, result?: Record<string, unknown>) => void;
const NOT_FOUND = -32601;
const DOMAINS = [{ name: "Runtime", version: "1.3" }, { name: "Debugger", version: "1.3" }, { name: "Console", version: "1.3" }, { name: "Schema", version: "1.3" }];

function command(code: number, message: string): Error { return nodeError("ERR_INSPECTOR_COMMAND", `Inspector error ${code}: ${message}`); }

/** A value as the protocol's RemoteObject describes it. */
function remote(v: unknown, byValue: boolean): Record<string, unknown> {
  const type = v === null ? "object" : typeof v;
  if (v === null) return { type, subtype: "null", value: null };
  if (type === "undefined") return { type };
  if (type === "bigint") return { type, unserializableValue: `${String(v)}n`, description: String(v) };
  if (type === "number" && (!Number.isFinite(v) || Object.is(v, -0))) return { type, unserializableValue: Object.is(v, -0) ? "-0" : String(v), description: String(v) };
  if (type !== "object" && type !== "function") return { type, value: v, description: String(v) };
  const description = type === "function" ? `function ${(v as { name?: string }).name ?? ""}()` : Array.isArray(v) ? `Array(${v.length})` : (v as object).constructor?.name ?? "Object";
  const out: Record<string, unknown> = { type, className: type === "function" ? "Function" : (v as object).constructor?.name ?? "Object", description };
  if (Array.isArray(v)) out.subtype = "array";
  if (byValue) { try { out.value = JSON.parse(JSON.stringify(v)) as unknown; } catch { /* not serialisable: described only */ } }
  return out;
}

export class Session extends EventEmitter {
  #connected = false;
  #ids = 0;
  connect(): void {
    if (this.#connected) throw nodeError("ERR_INSPECTOR_ALREADY_CONNECTED", "The inspector session is already connected");
    this.#connected = true;
  }
  connectToMainThread(): void { this.connect(); }
  disconnect(): void { this.#connected = false; }
  post(method: string, params?: Record<string, unknown> | Callback, callback?: Callback): void {
    if (typeof method !== "string") throw nodeError("ERR_INVALID_ARG_TYPE", `The "method" argument must be of type string. Received ${typeof method}`, TypeError);
    if (typeof params === "function") { callback = params; params = undefined; }
    if (!this.#connected) throw nodeError("ERR_INSPECTOR_NOT_CONNECTED", "Session is not connected");
    this.#ids++;
    let result: Record<string, unknown> | undefined, error: Error | null = null;
    try { result = this.#answer(method, params ?? {}); } catch (e) { error = e as Error; }
    if (callback) callback(error, error ? undefined : result);
  }
  #answer(method: string, p: Record<string, unknown>): Record<string, unknown> {
    switch (method) {
      case "Runtime.enable": case "Runtime.disable": case "Debugger.disable": case "Console.enable": case "Console.disable":
      case "Runtime.runIfWaitingForDebugger": case "NodeRuntime.enable": case "NodeRuntime.disable":
        return {};
      case "Debugger.enable": return { debuggerId: `ossys-${processObject().pid}` };
      case "Schema.getDomains": return { domains: DOMAINS };
      case "Runtime.getHeapUsage": { const m = (processObject() as unknown as { memoryUsage(): { heapUsed: number; heapTotal: number } }).memoryUsage(); return { usedSize: m.heapUsed, totalSize: m.heapTotal }; }
      case "Runtime.evaluate": {
        if (typeof p.expression !== "string") throw command(-32602, "Invalid parameters (expression: string value expected)");
        try {
          return { result: remote((0, eval)(p.expression), p.returnByValue === true) };
        } catch (e) {
          const text = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
          return { result: remote(e, false), exceptionDetails: { exceptionId: this.#ids, text: "Uncaught", lineNumber: 0, columnNumber: 0, exception: { ...remote(e, false), description: text } } };
        }
      }
      default:
        throw command(NOT_FOUND, `'${method}' wasn't found${/^(Heap)?Profiler\./.test(method) ? " (OSSys's Node has no profiler)" : ""}`);
    }
  }
}

/** Session for node:inspector/promises: post answers with a promise. */
class PromiseSession extends EventEmitter {
  #s = new Session();
  connect(): void { this.#s.connect(); }
  connectToMainThread(): void { this.#s.connect(); }
  disconnect(): void { this.#s.disconnect(); }
  post(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => { this.#s.post(method, params ?? {}, (err, result) => { if (err) reject(err); else resolve(result ?? {}); }); });
  }
}

const noop = (): void => {};
function common(S: typeof Session | typeof PromiseSession): Record<string, unknown> {
  return {
    Session: S,
    open: () => { throw nodeError("ERR_INSPECTOR_NOT_AVAILABLE", "Inspector is not available: OSSys's Node runs in the browser, with no inspector for a debugger to connect to"); },
    close: noop,
    url: () => undefined,
    waitForDebugger: () => { throw nodeError("ERR_INSPECTOR_NOT_ACTIVE", "Inspector is not active"); },
    console: globalThis.console,
    Network: { requestWillBeSent: noop, responseReceived: noop, loadingFinished: noop, loadingFailed: noop, dataReceived: noop, dataSent: noop },
  };
}
export function makeInspector(): Record<string, unknown> { return common(Session); }
export function makeInspectorPromises(): Record<string, unknown> { return common(PromiseSession); }
