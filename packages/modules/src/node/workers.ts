// For hosts in Node (the tests' and the `ossys` command's, packages/cli): gives a module that has a worker of its
// own a Node worker thread.
import { Worker } from "node:worker_threads";
import type { AudioPort, KernelHost, NetPort, WebSocketLike } from "@ossys/kernel";

/**
 * Node strips the types from every TypeScript file each time a worker imports it, which a page never does (its
 * workers are given JavaScript). Node's compile cache keeps the stripped and compiled code for later workers, keyed
 * by each file's contents, in the build's cache (packages/personalities/src/node/host.ts uses it too).
 */
export const COMPILE_CACHE = new URL("../../../../.cache/node-compile-cache", import.meta.url).pathname;

/** What the worker asks of the test's network (`host.net`: a stand-in, or Node's own), which stays on the test's thread. */
export type NetAsk =
  | { net: "open"; id: number; url: string; protocols?: string[] }
  | { net: "send"; id: number; data: Uint8Array<ArrayBuffer> | string }
  | { net: "close"; id: number; code?: number; reason?: string }
  | { net: "fetch"; id: number; url: string; init?: RequestInit }
  | { net: "abort"; id: number };
/** And what it is told: a WebSocket's events; a fetch's response, the pieces of its body, its end or its failure. */
export type NetTold =
  | { net: "ws"; id: number; event: "open" | "message" | "error" | "close"; data?: unknown; code?: number; reason?: string; wasClean?: boolean; protocol?: string; extensions?: string }
  | { net: "response"; id: number; status: number; statusText: string; url: string; headers: [string, string][]; body: boolean; type?: ResponseType }
  | { net: "body"; id: number; piece: Uint8Array | null }
  | { net: "failed"; id: number; message: string };

/** What the Audio module's worker asks of the test's audio (a FakeAudio, on the test's thread): the AudioPort's methods. Its status words are shared. */
export type AudioAsk =
  | { audio: "open"; id: number; ring: SharedArrayBuffer }
  | { audio: "close"; id: number }
  | { audio: "tone"; frequencyHz: number; durationMs: number; volume: number }
  | { audio: "master"; gain: number };

/** Does on `port`, here, what a module's worker asked of the audio. */
function play(port: AudioPort, ask: AudioAsk): void {
  if (ask.audio === "open") port.open(ask.id, ask.ring);
  else if (ask.audio === "close") port.close(ask.id);
  else if (ask.audio === "tone") port.tone(ask.frequencyHz, ask.durationMs, ask.volume);
  else port.master(ask.gain);
}

/** Carries a module's worker's WebSockets and fetches to `port`, here. */
function carry(worker: Worker, port: NetPort): (ask: NetAsk) => void {
  const sockets = new Map<number, WebSocketLike>();
  const fetches = new Map<number, AbortController>();
  const tell = (told: NetTold) => worker.postMessage(told);
  return (ask) => {
    const { id } = ask;
    if (ask.net === "open") {
      let ws: WebSocketLike;
      try { ws = port.webSocket(ask.url, ask.protocols); } catch { tell({ net: "ws", id, event: "close", code: 1006 }); return; }
      sockets.set(id, ws);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => tell({ net: "ws", id, event: "open", protocol: ws.protocol ?? "", extensions: ws.extensions ?? "" });
      ws.onmessage = (e) => tell({ net: "ws", id, event: "message", data: e.data });
      ws.onerror = () => tell({ net: "ws", id, event: "error" });
      ws.onclose = (e) => { sockets.delete(id); tell({ net: "ws", id, event: "close", code: e.code, reason: e.reason, wasClean: e.wasClean }); };
    } else if (ask.net === "send") sockets.get(id)?.send(ask.data);
    else if (ask.net === "close") { try { sockets.get(id)?.close(ask.code, ask.reason); } catch { sockets.get(id)?.close(); } }
    else if (ask.net === "abort") fetches.get(id)?.abort();
    else {
      const abort = new AbortController();
      fetches.set(id, abort);
      void (async () => {
        const r = await port.fetch(ask.url, { ...ask.init, signal: abort.signal });
        tell({ net: "response", id, status: r.status, statusText: r.statusText, url: r.url, headers: [...r.headers], body: r.body !== null, type: r.type });
        const reader = r.body?.getReader();
        for (;;) {
          const next = await reader?.read();
          tell({ net: "body", id, piece: next && !next.done ? next.value : null });
          if (!next || next.done) break;
        }
      })().catch((e: unknown) => tell({ net: "failed", id, message: e instanceof Error ? e.message : String(e) })).finally(() => fetches.delete(id));
    }
  };
}

/**
 * A host's `startModule`. `extra` names modules that are not core modules by the file that defines them (a test's
 * stand-in, for one). `logs` is given what the modules log (where the kernel does not take it: `onLog`). `net` is the host's way out to the
 * network (asked for at each start: `() => host.net`): a module's worker cannot be handed the
 * test's stand-in, which is an object on this thread, so its WebSockets and fetches are carried
 * here by message and made on it (module-thread.ts has the other end). `audio`, likewise, is
 * the host's audio (`() => host.audio`): its status words go across, shared, and its methods come back
 * here by message, as the page's do from a module's worker in the browser.
 */
export function moduleWorkers(logs: string[] = [], net?: () => NetPort | undefined, audio?: () => AudioPort | undefined, extra: Record<string, URL> = {}): NonNullable<KernelHost["startModule"]> {
  return (start, onCrash, onLog) => {
    const port = net?.();
    const sound = audio?.();
    const status = sound?.status.buffer instanceof SharedArrayBuffer ? sound.status.buffer : undefined;
    const worker = new Worker(new URL("./module-thread.ts", import.meta.url), { workerData: { ...start, net: port !== undefined, audio: status, from: extra[start.name]?.href }, env: { ...process.env, NODE_COMPILE_CACHE: COMPILE_CACHE } });
    const carried = port && carry(worker, port);
    let ended = false;
    worker.on("error", (e: Error) => onCrash(e.message));
    worker.on("exit", () => { if (!ended) onCrash("its worker ended"); });
    worker.on("message", (message: string | NetAsk | AudioAsk) => {
      // (Through the kernel where it asks, which keeps it in its ring and hands it to the host's log.)
      if (typeof message === "string") { if (onLog) onLog(message); else logs.push(`${start.name}: ${message}`); }
      else if ("audio" in message) { if (sound) play(sound, message); }
      else carried?.(message);
    });
    return { terminate: () => { ended = true; void worker.terminate(); } };
  };
}
