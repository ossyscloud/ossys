// The models of OSSys Helper, the app on the user's own computer (tools/ossys-helper/MODELS.md, ADR 0201), for ossys:model
// (net-model.ts) alone: no program gets the connection, or can say anything on it but a question.
//
// A connection for each question: opened, the app proves that it is the one paired with, is told the token, and is asked;
// the connection closed ends the answer. What is asked comes in OpenAI's format, as for any other provider, and the answer
// goes back in it: so Angus and `ask` read one format, and the app's own words stay between it and this file.
import { err, ok, type Caller, type ModelFailure, type Result } from "@ossys/abi";
import type { NetPort, WebSocketLike } from "@ossys/kernel";
import type { Pairing } from "./net-helper.ts";
import type { HelperTerms } from "./net-relay.ts";
import { frame, MAX_PAYLOAD, OP } from "./net-relay.ts";

/** The version of the job's words spoken here. */
export const MODELS = 1;
const ASK = { MODELS: 0x10, ASK: 0x11, LISTED: 0x90, PIECE: 0x91, DONE: 0x92, FAILED: 0x93 } as const;
/** How long the app has for each step before a question. */
const ANSWER_MS = 5000;
/** What is said of a failure (its codes, from 1), for whoever reads the answer. */
const CODES = ["", "not-here", "busy", "too-long", "invalid", "failed"];

const utf8 = new TextEncoder(), text = new TextDecoder();

/** A connection to the app: what comes, one message at a time (null once it has closed, or `ms` have gone by). */
export interface Line<T> { ws: WebSocketLike; opened: Promise<boolean>; next(ms?: number): Promise<T | null> }

export function line<T>(port: NetPort, url: string, openMs: number, read: (data: unknown) => T): Line<T> {
  const ws = port.webSocket(url);
  ws.binaryType = "arraybuffer";
  const came: T[] = [];
  let over = false, wake = () => {};
  const opened = new Promise<boolean>((done) => {
    const timer = setTimeout(() => { done(false); ws.close(); }, openMs);
    ws.onopen = () => { clearTimeout(timer); done(true); };
    ws.onclose = () => { clearTimeout(timer); over = true; done(false); wake(); };
  });
  ws.onerror = () => { /* onclose follows */ };
  ws.onmessage = (e) => {
    try { came.push(read(e.data)); } catch { ws.close(); }
    wake();
  };
  return {
    ws, opened,
    async next(ms) {
      const until = ms === undefined ? Infinity : Date.now() + ms;
      while (!came.length && !over && Date.now() < until) {
        await new Promise<void>((r) => {
          const t = ms === undefined ? undefined : setTimeout(r, until - Date.now());
          wake = () => { clearTimeout(t); r(); };
        });
      }
      return came.shift() ?? null;
    },
  };
}

/** A frame, as every job of the app's has them (the relay's). */
export interface Frame { op: number; payload: Uint8Array }
export function framed(data: unknown): Frame {
  if (!(data instanceof ArrayBuffer) || data.byteLength < 5) throw new Error("not a frame");
  return { op: new Uint8Array(data)[0]!, payload: new Uint8Array(data, 5) };
}
export const json = (f: Frame) => JSON.parse(text.decode(f.payload)) as Record<string, unknown>;

/** How every job's connection begins: the app proves that it is the one paired with, is told the token, and says WELCOME: its name. Else why not, with the app's error code (0: it was not the app that refused). */
export async function enter(l: Line<Frame>, terms: HelperTerms, token: string, version: number): Promise<Result<string, { code: number; why: string }>> {
  const no = (why: string, code = 0) => err({ code, why });
  const refused = (f: Frame | null) => (f?.op === OP.ERROR ? no(text.decode(f.payload.subarray(2)).slice(0, 300), f.payload[0]! | (f.payload[1]! << 8)) : no("it did not answer as expected"));
  if (!(await l.opened)) return no(await terms.absent());
  const proof = terms.prove();
  l.ws.send(frame(OP.CHALLENGE, 0, proof.ask));
  const a = await l.next(ANSWER_MS);
  if (a?.op !== OP.PROOF) return refused(a);
  // (Another program that has taken the app's port knows nothing of the pairing: it is sent neither the token nor anything else.)
  if (!(await proof.check(a.payload))) return no("what answers on this computer is not the OSSys Helper this browser was paired with: pair again");
  const said = utf8.encode(token), hello = new Uint8Array(1 + said.length);
  hello[0] = version;
  hello.set(said, 1);
  l.ws.send(frame(OP.HELLO, 0, hello));
  const w = await l.next(ANSWER_MS);
  return w?.op === OP.WELCOME ? ok(String(json(w).name ?? "OSSys Helper").slice(0, 60)) : refused(w);
}

// ---- OpenAI's format, and the app's --------------------------------------------------------------------

interface Call { id: string; type?: string; function: { name: string; arguments: string } }
interface Part { type: string; text?: string; image_url?: { url: string } }
interface Said { role: string; content?: string | Part[] | null; tool_calls?: Call[]; tool_call_id?: string; reasoning_content?: string }
interface Asked { model: string; messages: Said[]; stream?: boolean; tools?: { function: { name: string; description?: string; parameters: unknown } }[]; max_completion_tokens?: number; max_tokens?: number; reasoning_effort?: string; ossys_helper?: { set?: Record<string, string> } }

/** A question in OpenAI's format, in the app's words. Throws where it is not one. */
export function question(a: Asked): unknown {
  const names = new Map<string, string>();
  const messages = a.messages.map((m) => {
    const parts: Part[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content ?? [];
    const pictures = parts.filter((p) => p.type === "image_url").map((p) => {
      const at = /^data:image\/(?:jpeg|png);base64,/.exec(p.image_url!.url);
      if (!at) throw new Error("a picture by its address");
      return p.image_url!.url.slice(at[0].length);
    });
    const calls = (m.tool_calls ?? []).map((c) => { names.set(c.id, c.function.name); return { id: c.id, name: c.function.name, arguments: JSON.parse(c.function.arguments || "{}") as unknown }; });
    return {
      role: m.role, text: parts.filter((p) => p.type === "text").map((p) => p.text).join("\n\n"),
      ...(pictures.length ? { pictures } : {}), ...(calls.length ? { calls } : {}), ...(m.reasoning_content ? { thought: m.reasoning_content } : {}),
      ...(m.role === "tool" ? { call: m.tool_call_id ?? "", tool: names.get(m.tool_call_id ?? "") ?? "" } : {}),
    };
  });
  const tools = (a.tools ?? []).map((t) => ({ name: t.function.name, description: t.function.description ?? "", parameters: t.function.parameters }));
  return { model: a.model, most: a.max_completion_tokens ?? a.max_tokens ?? 0, messages, ...(tools.length ? { tools } : {}), ...(a.reasoning_effort && a.reasoning_effort !== "none" ? { think: true } : {}), ...(Object.keys(a.ossys_helper?.set ?? {}).length ? { set: a.ossys_helper!.set } : {}) };
}

const failed = (code: string, message: string) => ({ error: { type: "ossys_helper", code, message } });

/** What comes of a question, in OpenAI's format: each event of a stream as it comes. The last has a `finish_reason`, or is an error. What the
 *  model thinks is DeepSeek's `reasoning_content`, never `content`; `ossys_helper` says what is done meanwhile ("loading" the model, "reading" the question). */
async function* events(l: Line<Frame>): AsyncGenerator<{ choices?: { delta: { content?: string; reasoning_content?: string; tool_calls?: (Call & { index: number })[] }; finish_reason: string | null }[]; usage?: object; error?: object; ossys_helper?: { doing?: string; read_ms?: number; wrote_ms?: number } }> {
  let calls = 0;
  for (;;) {
    const f = await l.next();
    if (!f) { yield failed("lost", "the connection to OSSys Helper was lost"); return; }
    if (f.op === ASK.PIECE) {
      const p = json(f) as { text?: string; thought?: string; doing?: string; calls?: { id: string; name: string; arguments: unknown }[] };
      const tools = (p.calls ?? []).map((c) => ({ index: calls++, id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } }));
      if (p.doing) { yield { choices: [], ossys_helper: { doing: p.doing } }; continue; }
      yield { choices: [{ delta: { ...(p.thought ? { reasoning_content: p.thought } : {}), ...(p.text ? { content: p.text } : {}), ...(tools.length ? { tool_calls: tools } : {}) }, finish_reason: null }] };
    } else if (f.op === ASK.DONE) {
      const d = json(f) as { end?: string } & Record<"read" | "wrote" | "kept" | "read_ms" | "wrote_ms", number | undefined>, read = Number(d.read) || 0, wrote = Number(d.wrote) || 0;
      yield { choices: [{ delta: {}, finish_reason: d.end === "calls" ? "tool_calls" : d.end === "length" ? "length" : "stop" }], usage: { prompt_tokens: read, completion_tokens: wrote, total_tokens: read + wrote, prompt_tokens_details: { cached_tokens: Number(d.kept) || 0 } },
        ossys_helper: { read_ms: Number(d.read_ms) || 0, wrote_ms: Number(d.wrote_ms) || 0 } };
      return;
    } else if (f.op === ASK.FAILED || f.op === OP.ERROR) {
      const code = f.op === OP.ERROR ? "lost" : CODES[f.payload[0]! | (f.payload[1]! << 8)] ?? "failed";
      yield failed(code, text.decode(f.payload.subarray(2)).slice(0, 500));
      return;
    }
  }
}

// ---- Asking --------------------------------------------------------------------------------------------

/** As net-model.ts has any server's answer. */
export interface HelperReply { status: number; header(name: string): string | null; pieces: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): unknown } }

const reply = (status: number, body: object): HelperReply => {
  let left: Uint8Array | undefined = utf8.encode(JSON.stringify(body));
  return { status, header: () => null, pieces: { read: async () => { const value = left; left = undefined; return value ? { done: false, value } : { done: true }; }, cancel: () => { left = undefined; } } };
};

/** What of the pairing a job here needs (net-helper.ts). `told` is given how the last try went: "" for well, or why not. */
export interface HelperNeeds { url: string; openMs: number; pairing(): Pairing | null; terms(p: Pairing): HelperTerms; told(name: string, problem: string): void }

export function models(port: NetPort | undefined, needs: HelperNeeds) {
  /** A connection the app has said WELCOME on; or the answer to give instead. */
  const reach = async (caller: Caller): Promise<Result<{ l: Line<Frame>; stop(): void }, HelperReply | ModelFailure>> => {
    const p = needs.pairing();
    if (!p?.token) return err("not-paired");
    let l: Line<Frame>;
    const absent = (why: string) => { needs.told("", why); return err(reply(503, failed("absent", why))); };
    try { l = line(port!, needs.url, needs.openMs, framed); } catch (e) { return absent(`the browser would not try to reach this computer (${e instanceof Error ? e.message : String(e)})`); }
    let left = false, good = false;
    const stop = caller.onInterrupt(() => { left = true; l.ws.close(); });
    try {
      const e = await enter(l, needs.terms(p), p.token, MODELS);
      if (left) return err("intr");
      if (!e.ok) return absent(e.error.why);
      needs.told(e.value, "");
      good = true;
      return ok({ l, stop });
    } finally { if (!good) { stop(); l.ws.close(); } }
  };

  return {
    /** The models that are there, as OpenAI's list has them (with Mistral's word for one that takes pictures). */
    async list(caller: Caller): Promise<HelperReply | ModelFailure> {
      const r = await reach(caller);
      if (!r.ok) return r.error;
      const { l, stop } = r.value;
      try {
        l.ws.send(frame(ASK.MODELS, 1));
        const f = await l.next(ANSWER_MS);
        if (f?.op !== ASK.LISTED) return reply(503, failed("lost", "it did not answer as expected"));
        const said = json(f) as { models?: { name: string; title: string; size: number; context: number; tools: boolean; pictures: boolean; thinks?: boolean; options?: unknown[] }[] };
        return reply(200, { object: "list", data: (said.models ?? []).map((m) => ({ id: m.name, object: "model", title: m.title, size: m.size, context: m.context, capabilities: { vision: m.pictures, function_calling: m.tools, reasoning: m.thinks === true }, ...(m.options?.length ? { options: m.options } : {}) })) });
      } finally { stop(); l.ws.close(); }
    },
    /** Asks. A stream begins at once, before the model does (it may take a minute to be read from the disc), so that closing it is always a way to stop. */
    async ask(body: Uint8Array, caller: Caller): Promise<HelperReply | ModelFailure> {
      let a: Asked, q: Uint8Array;
      try { a = JSON.parse(text.decode(body)) as Asked; q = utf8.encode(JSON.stringify(question(a))); } catch { return reply(400, failed("invalid", "the question could not be read")); }
      const r = await reach(caller);
      if (!r.ok) return r.error;
      const { l, stop } = r.value;
      for (let at = 0; at === 0 || at < q.length; at += MAX_PAYLOAD - 1) {
        const part = q.subarray(at, at + MAX_PAYLOAD - 1), piece = new Uint8Array(1 + part.length);
        piece[0] = at + part.length < q.length ? 1 : 0;
        piece.set(part, 1);
        l.ws.send(frame(ASK.ASK, 1, piece));
      }
      const all = events(l);
      if (a.stream) {
        stop();
        return { status: 200, header: () => null, pieces: {
          read: async () => { const e = await all.next(); if (e.done) { l.ws.close(); return { done: true }; } return { done: false, value: utf8.encode(`data: ${JSON.stringify(e.value)}\n\n`) }; },
          cancel: () => l.ws.close(),
        } };
      }
      try {
        let content = "", end: string | null = null, usage: object | undefined;
        const tools: Call[] = [];
        for await (const e of all) {
          if (e.error) return reply(503, { error: e.error });
          const c = e.choices?.[0];
          if (!c) continue;
          content += c.delta.content ?? "";
          for (const { id, type, function: f } of c.delta.tool_calls ?? []) tools.push({ id, type, function: f });
          end = c.finish_reason;
          usage = e.usage;
        }
        return reply(200, { choices: [{ message: { role: "assistant", content, ...(tools.length ? { tool_calls: tools } : {}) }, finish_reason: end }], usage });
      } finally { stop(); l.ws.close(); }
    },
  };
}
