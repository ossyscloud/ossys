// The worker of a module that has one of its own, as a Node worker thread: what
// packages/desktop/src/module-worker.ts is in the browser. A module that is not a core one comes from the file
// its host named (`from`: a test's stand-in).
import { parentPort, workerData } from "node:worker_threads";
import { serveModule, type ModuleStart } from "@ossys/abi";
import type { AudioPort, ModuleDefinition, NetPort, WebSocketLike } from "@ossys/kernel";
import { loadCoreModule } from "../index.ts";
import type { AudioAsk, NetAsk, NetTold } from "./workers.ts";

const start = workerData as ModuleStart & { net: boolean; audio?: SharedArrayBuffer; from?: string };
const ask = (asked: NetAsk) => parentPort!.postMessage(asked);

/** The host's network, which is on the host's thread (workers.ts): each WebSocket and fetch is made there, and its events come back. */
function carriedNet(): NetPort {
  let ids = 0;
  const sockets = new Map<number, WebSocketLike>();
  const fetches = new Map<number, { answer(r: Response): void; fail(e: Error): void; body: ReadableStreamDefaultController<Uint8Array> | null }>();
  parentPort!.on("message", (told: NetTold) => {
    if (told.net === "ws") {
      const ws = sockets.get(told.id) as (WebSocketLike & { readyState: number; protocol: string; extensions: string }) | undefined;
      if (!ws) return;
      if (told.event === "open") { ws.readyState = 1; ws.protocol = told.protocol ?? ""; ws.extensions = told.extensions ?? ""; ws.onopen?.({}); }
      else if (told.event === "message") ws.onmessage?.({ data: told.data });
      else if (told.event === "error") ws.onerror?.({});
      else { sockets.delete(told.id); ws.readyState = 3; ws.onclose?.({ code: told.code, reason: told.reason, wasClean: told.wasClean }); }
      return;
    }
    const f = fetches.get(told.id);
    if (!f) return;
    if (told.net === "response") {
      // (Not a Response made here: that refuses a status such as 304 with a body, or one outside 200 to 599.)
      const body = told.body ? new ReadableStream<Uint8Array>({ start: (c) => { f.body = c; } }) : null;
      f.answer({ status: told.status, statusText: told.statusText, url: told.url, headers: new Headers(told.headers), body, type: told.type } as Response);
      if (!body) fetches.delete(told.id);
    } else if (told.net === "body") {
      if (told.piece) f.body?.enqueue(told.piece);
      else { f.body?.close(); fetches.delete(told.id); }
    } else {
      fetches.delete(told.id);
      const e = new Error(told.message);
      if (f.body) f.body.error(e); else f.fail(e);
    }
  });
  return {
    webSocket(url, protocols) {
      const id = ++ids;
      const ws = {
        binaryType: "arraybuffer", readyState: 0, protocol: "", extensions: "", onopen: null, onmessage: null, onclose: null, onerror: null,
        send: (data: Uint8Array<ArrayBuffer> | string) => { if (ws.readyState === 1) ask({ net: "send", id, data: typeof data === "string" ? data : data.slice() }); },
        close: (code?: number, reason?: string) => { if (ws.readyState < 2) { ws.readyState = 2; ask({ net: "close", id, code, reason }); } },
      } as WebSocketLike & { readyState: number; protocol: string; extensions: string };
      sockets.set(id, ws);
      ask({ net: "open", id, url, protocols });
      return ws;
    },
    fetch(url, init) {
      const id = ++ids;
      const { signal, ...rest } = init ?? {};
      return new Promise<Response>((answer, fail) => {
        fetches.set(id, { answer, fail, body: null });
        signal?.addEventListener("abort", () => { ask({ net: "abort", id }); fail(new DOMException("aborted", "AbortError")); });
        ask({ net: "fetch", id, url, init: rest });
      });
    },
  };
}

/** The test's audio, on the test's thread: its status words are shared, and what is done to it is asked for there. */
function carriedAudio(status: SharedArrayBuffer): AudioPort {
  const ask = (asked: AudioAsk) => parentPort!.postMessage(asked);
  return {
    status: new Int32Array(status),
    open: (id, ring) => ask({ audio: "open", id, ring }),
    close: (id) => ask({ audio: "close", id }),
    tone: (frequencyHz, durationMs, volume) => ask({ audio: "tone", frequencyHz, durationMs, volume }),
    master: (gain) => ask({ audio: "master", gain }),
  };
}

// (Node does not keep a thread alive for a wait on shared memory alone.)
parentPort!.on("message", () => {});
const def = start.from ? ((await import(start.from)) as { default: ModuleDefinition }).default : await loadCoreModule(start.name);
await serveModule(def, start, (message) => parentPort!.postMessage(message), { ...(start.net ? { net: carriedNet() } : {}), ...(start.audio ? { audio: carriedAudio(start.audio) } : {}) });
