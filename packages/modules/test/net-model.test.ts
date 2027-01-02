// The model Angus asks (net-model.ts, ADR 0170): where its key goes, and that it goes nowhere else.
import { createServer } from "node:http";
import { connect } from "node:net";
import { expect, it } from "vitest";
import type { Caller, ModelReply, Result } from "@ossys/abi";
import { Blanked, checkAddress, control, memoryRecord, RECORD_MOST, type Kept, type ModelNet, type Store } from "../src/net-model.ts";
import type { StreamEvents } from "../src/net-types.ts";

const enc = (s: string) => new TextEncoder().encode(s), text = new TextDecoder();
const KEY = "sk-stand-in-0123456789";
const caller = { onInterrupt: () => () => {} } as unknown as Caller;

/** `control` on a store that shows what is kept, a fetch that answers with `answer`, and what it logs. */
function made(answer: (url: string, init: RequestInit) => Response | Promise<Response> = () => new Response("{}"), net: Partial<ModelNet> = {}, sure?: Parameters<typeof control>[4]) {
  const asked: { url: string; init: RequestInit }[] = [], logged: string[] = [];
  const kept: { now: Kept | null; choices?: unknown } = { now: null };
  const store: Store = {
    load: async () => kept.now, save: async (k) => { kept.now = k; },
    loadChoices: async () => { if (kept.choices === "broken") throw new Error("no"); return kept.choices; }, saveChoices: async (c) => { kept.choices = c ?? undefined; }, ...memoryRecord(),
  };
  const all = { config: { mode: "Automatic" }, tunnel: null, nearRelay: async () => null, refresh: () => {}, resolve: async () => ({ ok: true, value: [] }), ...net } as ModelNet;
  const port = { fetch: async (url: string, init: RequestInit) => { asked.push({ url, init }); return answer(url, init); } } as never;
  return { it: control(all, port, (m) => logged.push(m), store, sure), again: () => control(all, port, (m) => logged.push(m), store, sure), asked, logged, kept, store };
}
async function body(r: Result<ModelReply, unknown>): Promise<string> {
  if (!r.ok) throw new Error(String(r.error));
  const answer = r.value.body as unknown as { read(n: number, c: Caller): Promise<Result<Uint8Array, unknown>> };
  let all = "";
  for (;;) { const p = await answer.read(7, caller); if (!p.ok) throw new Error(String(p.error)); if (!p.value.length) return all; all += text.decode(p.value); }
}

it("keeps the key sealed, shows nobody, and sends it to the address it was set with alone", async () => {
  const m = made();
  expect(await m.it.ask(enc("{}"), caller)).toEqual({ ok: false, error: "off" });
  expect(await m.it.set("openai", "https://elsewhere.example", "some-model", 5, enc(` ${KEY}\n`))).toEqual({ ok: true, value: undefined });
  expect(await m.it.status()).toEqual({ provider: "openai", address: "https://api.openai.com/v1", model: "some-model", hasKey: true, dailyLimit: 5 });
  // What is kept: the key's bytes are not in it, and what would open them cannot be read out.
  const { key } = m.kept.now!;
  expect(Buffer.from(key!.sealed).includes(Buffer.from(KEY))).toBe(false);
  await expect(crypto.subtle.exportKey("raw", key!.by)).rejects.toThrow();
  // A module started again finds it.
  expect(await body(await m.again().ask(enc('{"a":1}'), caller))).toBe("{}");
  const { url, init } = m.asked[0]!;
  expect(url).toBe("https://api.openai.com/v1/chat/completions");
  expect(init).toMatchObject({ method: "POST", redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer", headers: [["Content-Type", "application/json"], ["Authorization", `Bearer ${KEY}`]] });
  expect(text.decode(init.body as Uint8Array)).toBe('{"a":1}');
  // One longer than a call, in parts: sent once, whole; and not at all past what a request may be.
  const long = m.it.begin(), part = new Uint8Array(900_000).fill(65), more = m.it.begin();
  for (const p of [part, part, enc("end")]) expect((await long.add(p, caller)).ok).toBe(true);
  expect(await body(await long.ask(caller) as Result<ModelReply, unknown>)).toBe("{}");
  const whole = m.asked.pop()!.init.body as Uint8Array;
  expect([whole.length, text.decode(whole.subarray(-4)), (await long.ask(caller)).ok]).toEqual([1_800_003, "Aend", false]);
  for (let i = 0; i < 6; i++) await more.add(part, caller);
  expect([await more.add(part, caller), await more.ask(caller), m.asked.length]).toEqual([{ ok: false, error: "too-large" }, { ok: false, error: "too-large" }, 1]);
  // The record's address changed by hand: the key does not open for it, and nothing is sent.
  m.kept.now = { ...m.kept.now!, address: "https://thief.example" };
  expect(await m.again().ask(enc("{}"), caller)).toEqual({ ok: false, error: "unreadable" });
  expect(m.asked.length).toBe(1);
  // Another provider, or another address: the key does not go with it. Another model at the same one: it stays.
  const n = made();
  expect((await n.it.setCodeModel("c")).ok).toBe(false);
  await n.it.set("anthropic", "", "a", 0, enc(KEY));
  // (The model for programming: kept with its provider, and forgotten with it.)
  expect([await n.it.setCodeModel("c\n d"), await n.it.setCodeModel(" c "), await n.it.codeModel()]).toEqual([{ ok: false, error: "That is not a model's name." }, { ok: true, value: undefined }, "c"]);
  await n.it.set("anthropic", "", "b", 0, enc(""));
  expect(await n.it.codeModel()).toBe("c");
  await n.it.ask(enc("{}"), caller);
  expect(new Headers(n.asked[0]!.init.headers).get("x-api-key")).toBe(KEY);
  expect(new Headers(n.asked[0]!.init.headers).get("anthropic-dangerous-direct-browser-access")).toBe("true");
  await n.it.set("compatible", "https://other.example/v1/", "b", 0, enc(""));
  expect([(await n.it.status()).hasKey, await n.it.codeModel()]).toEqual([false, ""]);
  await n.it.ask(enc("{}"), caller);
  expect(n.asked[1]!.url).toBe("https://other.example/v1/chat/completions");
  expect(JSON.stringify(n.asked[1]!.init.headers)).not.toContain(KEY);
  await n.it.forget();
  expect(n.kept.now).toBeNull();
  expect(JSON.stringify([m.logged, n.logged])).not.toContain(KEY);
});

it("follows no redirect, and gives back no answer, error or log with the key in it", async () => {
  const redirected = { type: "opaqueredirect", status: 0, headers: new Headers(), body: null } as Response;
  let next: () => Response = () => redirected;
  const m = made(() => next());
  await m.it.set("openrouter", "", "m", 0, enc(KEY));
  expect(await m.it.ask(enc("{}"), caller)).toEqual({ ok: false, error: "redirected" });
  next = () => new Response(`you sent ${KEY}, ${KEY}!`, { status: 400, headers: { "retry-after": "7" } });
  const r = await m.it.ask(enc("{}"), caller);
  expect(r).toMatchObject({ ok: true, value: { status: 400, retryAfter: 7 } });
  expect(await body(r)).toBe("you sent [key], [key]!");
  next = () => new Response(`Incorrect API key provided: ${KEY.slice(0, 8)}`, { status: 401 });
  expect(await body(await m.it.ask(enc("{}"), caller))).toBe("");
  next = () => { throw new TypeError(`bad header Bearer ${KEY}`); };
  expect(await m.it.ask(enc("{}"), caller)).toEqual({ ok: false, error: "unreachable" });
  expect(m.logged.length).toBeGreaterThan(0);
  expect(m.logged.join()).not.toContain(KEY);
  // However the pieces fall.
  const said = enc(`a${KEY}bsk-stand-${KEY}${KEY}c sk-stand-in-01`);
  for (const size of [1, 5, 23]) {
    let at = 0, out = "";
    const b = new Blanked({ read: async () => at < said.length ? { done: false, value: said.subarray(at, at += size) } : { done: true }, cancel: () => {} }, enc(KEY));
    for (let p = await b.read(); !p.done; p = await b.read()) out += text.decode(p.value);
    expect(out).toBe("a[key]bsk-stand-[key][key]c sk-stand-in-01");
  }
});

it("takes an address only where a key may go, and asks a server on this computer by the user's own helper alone", async () => {
  expect(checkAddress("https://a.example/v1/")).toEqual({ ok: true, value: "https://a.example/v1" });
  expect(checkAddress("http://127.0.0.1:11434/v1")).toEqual({ ok: true, value: "http://127.0.0.1:11434/v1" });
  for (const bad of ["a.example", "ftp://a.example", "http://a.example", "http://8.8.8.8", "https://u:p@a.example", "https://a.example/?key=1"]) expect(checkAddress(bad).ok, bad).toBe(false);

  const seen: string[] = [];
  const server = createServer((q, a) => {
    let b = "";
    q.on("data", (d) => (b += d)).on("end", () => {
      seen.push(`${q.method} ${q.url} ${q.headers.authorization ?? "-"} ${b}`);
      if (q.url === "/v1/models") { a.writeHead(302, { location: "/v1/other" }); a.end(); return; }
      a.write("data: one\n\n");
      setTimeout(() => a.end("data: two\n\n"), 20);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const helper = {
    kind: "relay", openStream: (to: { port: number }, ev: StreamEvents) => new Promise((done) => {
      const s = connect(to.port, "127.0.0.1", () => done({ ok: true, value: { local: to, conn: { room: () => 5, send: (b: Uint8Array) => s.write(b.slice()), grant: () => {}, shutdown: () => {}, close: () => s.destroy() } } }));
      s.on("data", (d: Buffer) => ev.data(d)).on("end", () => ev.eof());
    }),
  };
  try {
    for (const [net, error] of [[{}, "needs-helper"], [{ config: { mode: "Off" } }, "network-off"]] as [object, string][]) {
      const m = made(undefined, net as Partial<ModelNet>);
      await m.it.set("compatible", at, "m", 0, enc(""));
      expect(await m.it.ask(enc("{}"), caller)).toEqual({ ok: false, error });
      expect(m.asked).toEqual([]);
    }
    expect(seen).toEqual([]);
    const m = made(undefined, { nearRelay: async () => helper } as never);
    await m.it.set("compatible", at, "m", 0, enc(KEY));
    expect(await body(await m.it.ask(enc('{"q":"é"}'), caller))).toBe("data: one\n\ndata: two\n\n");
    expect(await m.it.models(caller)).toEqual({ ok: false, error: "redirected" });
    expect(seen).toEqual([`POST /v1/chat/completions Bearer ${KEY} {"q":"é"}`, `GET /v1/models Bearer ${KEY} `]);
  } finally { server.close(); }
});

it("keeps what Angus may do beside the model, as shipped until changed, and as the safe choice where it cannot be read", async () => {
  const m = made(), titles = async (on = m.again()) => (await on.choices()).find((c) => c.name === "window-titles")!.on;
  expect(await titles()).toBe(true);
  expect((await m.it.setChoice("window-titles", false)).ok).toBe(true);
  expect(m.kept.choices).toEqual({ "window-titles": false });
  await m.it.forget();
  expect([await titles(m.it), await titles()]).toEqual([false, false]);
  // Set back, nothing is kept of it (so that a browser that keeps nothing says so).
  expect((await m.it.setChoice("window-titles", true)).ok).toBe(true);
  expect(m.kept.choices).toBeUndefined();
  for (const bad of ["broken", "text", [], { "window-titles": "on" }, { "window-titles": null }]) { m.kept.choices = bad; expect(await titles()).toBe(false); }
  expect((await m.it.setChoice("constructor", true)).ok).toBe(false);
  // When each kind of action asks: always where what is kept cannot be read, whatever was shipped.
  const asks = async (when: string) => (await m.again().rules()).filter((r) => r.asking === when).map((r) => r.name);
  const never = ["ask-look", "ask-arrange", "ask-open-reviewed", "ask-open-documents"], always = ["ask-close", "ask-write", "ask-open-addresses", "ask-try"];
  m.kept.choices = undefined;
  expect([await asks("never"), await asks("always"), (await asks("once")).length]).toEqual([never, always, 6]);
  m.kept.choices = { "ask-look": 0, "ask-read": "off" };
  expect([await asks("never"), await asks("always")]).toEqual([never.slice(1), ["ask-look", "ask-close", "ask-read", ...always.slice(1)]]);
  m.kept.choices = "broken";
  expect([await asks("never"), await asks("once")]).toEqual([[], []]);
  // Ticks from before ADR 0179: one taken away is Don't ask, one that was set is as shipped now; and the old call still sets them.
  m.kept.choices = { "ask-read": false, "ask-write": false, "ask-close": true, "ask-look": true };
  expect([await asks("never"), await asks("always")]).toEqual([["ask-look", "ask-arrange", "ask-read", "ask-write", "ask-open-reviewed", "ask-open-documents"], ["ask-close", "ask-open-addresses", "ask-try"]]);
  expect((await m.it.setRule("ask-read", "always")).ok && (await m.it.setRule("ask-close", "once")).ok && (await m.it.setRule("ask-write", "always")).ok).toBe(true);
  expect(m.kept.choices).toEqual({ "ask-close": "once", "ask-read": "always" });
  await m.it.setChoice("ask-read", false);
  await m.it.setChoice("ask-look", true);
  expect(m.kept.choices).toEqual({ "ask-close": "once", "ask-read": "never", "ask-look": "once" });
  expect([(await m.it.setRule("window-titles", "never")).ok, (await m.it.setRule("constructor", "never")).ok]).toEqual([false, false]);
});

it("keeps the record of what Angus did: added to and never altered, the oldest let go, cleared only by the page's yes and saying so (ADR 0175)", async () => {
  let said: Result<boolean, string> = { ok: true, value: false };
  const m = made(undefined, {}, async () => said), lines = async (before = 0, most = 200) => { const r = await m.again().recorded(before, most); if (!r.ok) throw new Error(r.error); return r.value; };
  expect(await lines()).toEqual([]);
  await Promise.all([m.it.note("yes", "read_file", "6 characters"), m.it.note("no", "x".repeat(5000) + "\ud800", "y".repeat(5000))]);
  expect((await lines()).map((l) => [l.number, l.answer, l.what.length, l.sent.length])).toEqual([[2, "no", 1200, 200], [1, "yes", 9, 12]]);
  expect(Math.abs((await lines())[0]!.at - Date.now() / 1000)).toBeLessThan(5);
  // The module's own word, and what is none.
  for (const word of ["cleared", "", "Yes", "a b", "yes\n"]) expect((await m.it.note(word, "x", "")).ok, word).toBe(false);
  // A module started again goes on with the count; the oldest go, by number; no more than 200 are given at once.
  const again = m.again();
  for (let i = 0; i < RECORD_MOST + 5; i++) await again.note("free", `line ${i}`, "");
  const newest = await lines(0, 9999);
  expect([newest.length, newest[0]!.number, (await lines(9))[0]!.number, (await lines(8)).length]).toEqual([200, RECORD_MOST + 7, 8, 0]);
  // No, no screen: all of it stays. Yes: one line, whose number goes on.
  expect(await again.clearRecord(caller)).toEqual({ ok: true, value: false });
  said = { ok: false, error: "There is no screen to ask on." };
  expect(await again.clearRecord(caller)).toEqual(said);
  expect((await lines()).length).toBe(200);
  said = { ok: true, value: true };
  expect(await again.clearRecord(caller)).toEqual({ ok: true, value: true });
  expect((await lines()).map((l) => [l.number, l.answer])).toEqual([[RECORD_MOST + 8, "cleared"]]);
  // What cannot be kept is said, and the count is not lost by it.
  const { add } = m.store;
  m.store.add = async () => { throw new Error("full"); };
  expect((await again.note("free", "x", "")).ok).toBe(false);
  m.store.add = add;
  expect((await again.note("free", "x", "")).ok).toBe(true);
  expect((await lines())[0]!.number).toBe(RECORD_MOST + 9);
  // Turning Angus off leaves it.
  await again.forget();
  expect((await lines()).length).toBe(2);
});
