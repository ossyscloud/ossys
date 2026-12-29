// The built-in modules, by name: each made the first time it is required, from its file in lib/. One
// to come later is named here with the stage that brings it, and requiring it says so: a module object whose every
// member throws (so a program that requires it at the top and never uses it still runs), and an ES import of it fails.
import { argType, nodeError } from "./errors.ts";
import { makeAssert } from "./lib/assert.ts";
import { makeAsyncHooks, makeDiagnosticsChannel } from "./lib/async_hooks.ts";
import { makeCrypto } from "./lib/crypto.ts";
import { makeZlib } from "./lib/zlib.ts";
import { makeChildProcess } from "./lib/child_process.ts";
import { makeCluster } from "./lib/cluster.ts";
import { makeWorkerThreads } from "./lib/worker_threads.ts";
import { makeBuffer } from "./lib/buffer.ts";
import { Console } from "./lib/console.ts";
import { makeEvents } from "./lib/events.ts";
import { makeFs } from "./lib/fs.ts";
import { makeOs } from "./lib/os.ts";
import { makePath } from "./lib/path.ts";
import { makePerfHooks } from "./lib/perf_hooks.ts";
import { processObject } from "./lib/process.ts";
import { makeQuerystring } from "./lib/querystring.ts";
import { makeReadline, makeReadlinePromises } from "./lib/readline.ts";
import { makeStream, promises as streamPromises } from "./lib/stream.ts";
import { StringDecoder } from "./lib/string_decoder.ts";
import { makeTimers, promises as timerPromises, timers } from "./lib/timers.ts";
import { makeTty } from "./lib/tty.ts";
import { makeUrl } from "./lib/url.ts";
import { makeUtil, types } from "./lib/util.ts";
import { makeDgram } from "./lib/dgram.ts";
import { makeDns, makeDnsPromises } from "./lib/dns.ts";
import { makeHttp } from "./lib/http.ts";
import { makeHttps } from "./lib/https.ts";
import { makeNet } from "./lib/net.ts";
import { makeTls } from "./lib/tls.ts";
import { makeHttp2 } from "./lib/http2.ts";
import { makeInspector, makeInspectorPromises } from "./lib/inspector.ts";
import { makeV8 } from "./lib/v8.ts";
import { makeVm } from "./lib/vm.ts";
import { makeRepl } from "./lib/repl.ts";
import * as ossysApi from "./lib/ossys/index.ts";
import * as ossysWimp from "./lib/ossys/wimp.ts";
import * as ossysTemplates from "./lib/ossys/templates.ts";
import * as ossysToolbox from "./lib/ossys/toolbox.ts";
import { sys } from "./sys.ts";
import { lib } from "./test.ts";

/** node:sea as it is outside a single-executable application: isSea() is false, and the assets are refused. */
function makeSea(): Record<string, unknown> {
  const refuse = (): never => { throw nodeError("ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION", "Operation cannot be invoked when not in a single-executable application"); };
  const none = (key: unknown): never => { if (typeof key !== "string") throw argType("key", "of type string", key); return refuse(); };
  return { isSea: () => false, getAsset: none, getRawAsset: none, getAssetAsBlob: none, getAssetKeys: refuse };
}

type Factory = () => unknown;
const made = new Map<string, unknown>();

/** Set by the loader: what node:module is (it is the loader's own). */
export const loaderHooks: { module: Factory } = { module: () => ({}) };

const FACTORIES: Record<string, Factory> = {
  assert: () => makeAssert(false),
  "assert/strict": () => { const a = makeAssert(true); a.strict = a; return a; },
  async_hooks: makeAsyncHooks,
  buffer: makeBuffer,
  child_process: makeChildProcess,
  cluster: makeCluster,
  worker_threads: makeWorkerThreads,
  console: () => globalThis.console,
  constants: () => ({ ...(builtin("os") as { constants: { signals: object; errno: object; priority: object } }).constants.signals, ...(builtin("os") as { constants: { errno: object } }).constants.errno, ...(builtin("fs") as { constants: object }).constants }),
  diagnostics_channel: makeDiagnosticsChannel,
  events: makeEvents,
  fs: () => makeFs(timers as never),
  "fs/promises": () => (builtin("fs") as { promises: unknown }).promises,
  module: () => loaderHooks.module(),
  os: () => makeOs(() => processObject().env),
  path: () => makePath(() => sys().cwd),
  "path/posix": () => (builtin("path") as { posix: unknown }).posix,
  "path/win32": () => (builtin("path") as { win32: unknown }).win32,
  perf_hooks: makePerfHooks,
  process: () => processObject(),
  punycode: () => ({ toASCII: (d: string) => new URL(`http://${d}`).hostname, toUnicode: (d: string) => d, encode: (s: string) => s, decode: (s: string) => s, version: "2.1.0", ucs2: {} }),
  querystring: makeQuerystring,
  readline: makeReadline,
  "readline/promises": makeReadlinePromises,
  stream: makeStream,
  "stream/promises": () => streamPromises,
  "stream/web": () => ({ ReadableStream, WritableStream, TransformStream, TextEncoderStream, TextDecoderStream, ByteLengthQueuingStrategy, CountQueuingStrategy, ReadableStreamDefaultReader, WritableStreamDefaultWriter }),
  "stream/consumers": () => ({
    text: async (s: AsyncIterable<unknown>) => { let t = ""; const d = new TextDecoder(); for await (const c of s) t += typeof c === "string" ? c : d.decode(c as Uint8Array, { stream: true }); return t + d.decode(); },
    buffer: async (s: AsyncIterable<Uint8Array>) => { const p: Uint8Array[] = []; for await (const c of s) p.push(typeof c === "string" ? new TextEncoder().encode(c) : c); return (builtin("buffer") as { Buffer: { concat(l: Uint8Array[]): unknown } }).Buffer.concat(p); },
    json: async (s: AsyncIterable<unknown>) => JSON.parse(await ((builtin("stream/consumers") as { text(s: unknown): Promise<string> }).text(s))),
    arrayBuffer: async (s: AsyncIterable<Uint8Array>) => { const b = await (builtin("stream/consumers") as { buffer(s: unknown): Promise<Uint8Array> }).buffer(s); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); },
    blob: async (s: AsyncIterable<Uint8Array>) => new Blob([await (builtin("stream/consumers") as { buffer(s: unknown): Promise<Uint8Array<ArrayBuffer>> }).buffer(s)]),
  }),
  string_decoder: () => ({ StringDecoder }),
  timers: makeTimers,
  "timers/promises": () => timerPromises,
  tty: makeTty,
  url: () => makeUrl(() => sys().cwd),
  util: makeUtil,
  "util/types": () => types,
  sys: () => builtin("util"),
  // Crypto and zlib (lib/crypto.ts and crypto/, lib/zlib.ts and zlib/).
  crypto: makeCrypto, zlib: makeZlib,
  // In part (lib/vm.ts: no new realm; lib/v8.ts: heap figures, serialize; lib/http2.ts: no TLS server, no push).
  vm: makeVm, v8: makeV8, http2: makeHttp2, repl: makeRepl,
  // No debugger to connect (lib/inspector.ts): a Session that answers a few methods and refuses the rest.
  inspector: makeInspector, "inspector/promises": makeInspectorPromises,
  // Networking (lib/net.ts, dns.ts, dgram.ts, http.ts, https.ts, tls.ts, fetch.ts).
  net: makeNet, dns: makeDns, "dns/promises": makeDnsPromises, dgram: makeDgram, http: makeHttp, https: makeHttps, tls: makeTls,
  _http_agent: () => { const h = builtin("http") as Record<string, unknown>; return { Agent: h.Agent, globalAgent: h.globalAgent }; },
  _http_client: () => ({ ClientRequest: (builtin("http") as Record<string, unknown>).ClientRequest }),
  _http_incoming: () => ({ IncomingMessage: (builtin("http") as Record<string, unknown>).IncomingMessage }),
  _http_outgoing: () => { const h = builtin("http") as Record<string, unknown>; return { OutgoingMessage: h.OutgoingMessage, validateHeaderName: h.validateHeaderName, validateHeaderValue: h.validateHeaderValue }; },
  _http_server: () => { const h = builtin("http") as Record<string, unknown>; return { Server: h.Server, ServerResponse: h.ServerResponse, STATUS_CODES: h.STATUS_CODES }; },
  _http_common: () => ({ methods: (builtin("http") as Record<string, unknown>).METHODS }),
  _tls_wrap: () => ({ TLSSocket: (builtin("tls") as Record<string, unknown>).TLSSocket }),
  _tls_common: () => ({ SecureContext: (builtin("tls") as Record<string, unknown>).SecureContext, createSecureContext: (builtin("tls") as Record<string, unknown>).createSecureContext }),
  // node:test (src/test/, read from the image when first asked for: src/test.ts).
  test: () => lib.part("runner").module, "test/reporters": () => lib.part("reporters"),
  sea: makeSea,
  // OSSys's own (lib/ossys/), not Node's: not in builtinModules.
  ossys: () => ({ ...ossysApi }), "ossys/wimp": () => ({ ...ossysWimp }), "ossys/templates": () => ({ ...ossysTemplates }), "ossys/toolbox": () => ({ ...ossysToolbox }),
};
/** OSSys's modules, reached as built-ins are but not Node's. */
const OSSYS_MODULES = new Set(["ossys", "ossys/wimp", "ossys/templates", "ossys/toolbox"]);

/** Built-ins not here yet, and what will bring them. */
const LATER: Record<string, string> = {
  trace_events: "not planned",
  wasi: "not yet planned", domain: "not yet planned", sqlite: "not yet planned",
  _stream_duplex: "", _stream_passthrough: "", _stream_readable: "", _stream_transform: "", _stream_writable: "", _stream_wrap: "",
};
const LEGACY_STREAMS: Record<string, string> = { _stream_duplex: "Duplex", _stream_passthrough: "PassThrough", _stream_readable: "Readable", _stream_transform: "Transform", _stream_writable: "Writable" };
/** Built-ins that exist only with the `node:` prefix. */
const PREFIX_ONLY = new Set(["sea", "sqlite", "test", "test/reporters"]);

/** Node 24's list, as require("module").builtinModules gives it. */
export const builtinModules: string[] = [...new Set([...Object.keys(FACTORIES), ...Object.keys(LATER)])].filter((n) => !PREFIX_ONLY.has(n) && !OSSYS_MODULES.has(n)).sort();

/** The name of a built-in that `request` names (with or without "node:"), or null. */
export function builtinName(request: string): string | null {
  if (request.startsWith("node:")) {
    const name = request.slice(5);
    if (name in FACTORIES || name in LATER) return name;
    throw nodeError("ERR_UNKNOWN_BUILTIN_MODULE", `No such built-in module: ${request}`);
  }
  if (PREFIX_ONLY.has(request)) return null;
  return request in FACTORIES || request in LATER ? request : null;
}
export function isBuiltin(request: string): boolean {
  try { return builtinName(request) !== null; } catch { return false; }
}

export function notYet(name: string): Error {
  const stage = LATER[name];
  const when = stage === "not planned" ? "and is not planned" : stage === "not yet planned" || !stage ? "yet" : `yet (it comes with ${stage})`;
  return nodeError("ERR_OSSYS_NOT_SUPPORTED", `The built-in module '${name}' is not available in OSSys's Node ${when}`);
}
/** Whether `name` is a built-in still to come: its module throws as it is used, and an ES import of it fails. */
export function isLater(name: string): boolean { return name in LATER && !(name in LEGACY_STREAMS); }

/** The built-in module `name` (as builtinName gives it). */
export function builtin(name: string): unknown {
  if (made.has(name)) return made.get(name);
  let m: unknown;
  if (name in LEGACY_STREAMS) m = (builtin("stream") as Record<string, unknown>)[LEGACY_STREAMS[name]!];
  else if (name in FACTORIES) m = FACTORIES[name]!();
  else if (name in LATER) {
    const err = () => { throw notYet(name); };
    m = new Proxy({}, {
      get: (_t, k) => (k === "__esModule" || k === "then" || typeof k === "symbol" ? undefined : err()),
      has: () => false, ownKeys: () => [], getOwnPropertyDescriptor: () => undefined,
    });
  } else throw nodeError("ERR_UNKNOWN_BUILTIN_MODULE", `No such built-in module: ${name}`);
  made.set(name, m);
  return m;
}

/** As Node's -e, -p and prompt: each built-in module a global of its name, made when first used (`os.release()`). */
export function addBuiltinGlobals(g: Record<string, unknown>): void {
  for (const name of builtinModules) {
    if (name.startsWith("_") || name.includes("/") || name in g) continue;
    const set = (v: unknown) => { Object.defineProperty(g, name, { value: v, configurable: true, writable: true, enumerable: false }); };
    Object.defineProperty(g, name, { configurable: true, enumerable: false, get() { const v = builtin(name); set(v); return v; }, set });
  }
}

/** The global `console`: Console over process.stdout and stderr. */
export function makeGlobalConsole(): Console {
  const p = processObject();
  return new Console({ stdout: p.stdout, stderr: p.stderr });
}
