// OSSys Helper, the app on the user's own computer (tools/ossys-helper, ADR 0199), as this browser is paired with it:
// asking to pair, keeping what the app gave, and what the relay transport (net-relay.ts) needs to use it. Loaded by the
// Net module when this browser keeps a pairing, or when Configure first asks (ossys:helper): until then it costs nothing.
//
// The token is kept as Angus's key is (net-model.ts): sealed in this browser's IndexedDB by AES-GCM under a key that
// cannot be read out. Not among the stored options, where the relay's token is: those are kept in /home, so they would
// take it to other browsers and computers, where it is no use, and any program may read them.
import { err, ok, type Caller, type HelperState, type Result } from "@ossys/abi";
import type { NetPort, WebSocketLike } from "@ossys/kernel";
import type { RelayConfig } from "./net-relay.ts";

/** Where the app listens (its fixed port, on this computer alone). */
export const HELPER_PORT = 7678;
const AT = `ws://127.0.0.1:${HELPER_PORT}`;
export const HELPER_DB = "ossys-helper";
/** The versions of the pairing's words, and of the app's Network job, spoken here. */
const PAIRING = 1, NETWORK = 1;
/** How long the app has to answer, once connected; and how long the browser's own question may stand first. */
const ANSWER_MS = 5000, ASKED_MS = 120_000;

const utf8 = new TextEncoder(), text = new TextDecoder();

export interface Pairing { id: string; token: string }
export interface PairingStore { load(): Promise<Pairing | null>; save(p: Pairing | null): Promise<void> }

function inStore<T>(mode: IDBTransactionMode, act: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((done, fail) => {
    const open = indexedDB.open(HELPER_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kept");
    open.onerror = () => fail(open.error);
    open.onsuccess = () => {
      const db = open.result, t = db.transaction("kept", mode), r = act(t.objectStore("kept"));
      t.oncomplete = () => { done(r.result); db.close(); };
      t.onabort = () => { fail(t.error); db.close(); };
    };
  });
}
interface Kept { id: string; by: CryptoKey; iv: Uint8Array<ArrayBuffer>; sealed: ArrayBuffer }

/** This browser's IndexedDB; in Node, which has none, nothing is kept beyond the module. */
export const browserPairing: PairingStore = {
  async load() {
    if (typeof indexedDB === "undefined") return null;
    const k = await inStore("readonly", (s) => s.get("pairing") as IDBRequest<Kept | undefined>);
    return k ? { id: k.id, token: text.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: k.iv, additionalData: utf8.encode(k.id) }, k.by, k.sealed)) } : null;
  },
  async save(p) {
    if (typeof indexedDB === "undefined") return;
    if (!p) { await new Promise<void>((done, fail) => { const r = indexedDB.deleteDatabase(HELPER_DB); r.onsuccess = r.onblocked = () => done(); r.onerror = () => fail(r.error); }); return; }
    const by = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]), iv = crypto.getRandomValues(new Uint8Array(12));
    const kept: Kept = { id: p.id, by, iv, sealed: await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(p.id) }, by, utf8.encode(p.token)) };
    await inStore("readwrite", (s) => s.put(kept, "pairing"));
  },
};

/**
 * Whether the browser says the user told it not to let this site reach this computer. (Chrome and Edge ask once and keep
 * the answer: the permission `loopback-network`. Firefox asks too, but answers this question "prompt" whatever was said.)
 */
async function toldNo(): Promise<boolean> {
  try { return (await navigator.permissions.query({ name: "loopback-network" as PermissionName })).state === "denied"; } catch { return false; }
}
const NOT_THERE = "OSSys Helper is not running on this computer, or it was told to forget this site, or the browser was told not to let this site reach it";
const TOLD_NO = "the browser was told not to let this site reach this computer: allow it in the site's settings (the button at the left of the address), then try again";

/** How the relay transport opens its connection to the app: the app proves first that it knows the pairing, and only then is sent the token. */
export function helperRelay(p: Pairing): RelayConfig {
  return {
    url: `${AT}/ossys-net/${NETWORK}`, token: p.token,
    helper: {
      openMs: ASKED_MS,
      absent: async () => (await toldNo() ? TOLD_NO : NOT_THERE),
      prove() {
        const nonce = crypto.getRandomValues(new Uint8Array(32)), id = utf8.encode(p.id), ask = new Uint8Array(32 + id.length);
        ask.set(nonce);
        ask.set(id, 32);
        return {
          ask,
          check: async (answer) => {
            const key = await crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", utf8.encode(p.token)), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
            const label = utf8.encode("OSSys Helper proof 1\0"), said = new Uint8Array(label.length + 32);
            said.set(label);
            said.set(nonce, label.length);
            return crypto.subtle.verify("HMAC", key, answer.slice(), said);
          },
        };
      },
    },
  };
}

interface Said { type?: unknown; name?: unknown; version?: unknown; protocols?: unknown; jobs?: Record<string, { protocols?: unknown } | undefined>; number?: unknown; id?: unknown; token?: unknown; message?: unknown }

/** One connection to the app's pairing path: the JSON that comes, one message at a time (null once it has closed). */
function talk(port: NetPort): { ws: WebSocketLike; opened: Promise<boolean>; next(ms: number): Promise<Said | null> } {
  const ws = port.webSocket(`${AT}/ossys-helper`);
  const came: Said[] = [];
  let over = false, wake = () => {};
  const opened = new Promise<boolean>((done) => {
    const timer = setTimeout(() => { done(false); ws.close(); }, ASKED_MS);
    ws.onopen = () => { clearTimeout(timer); done(true); };
    ws.onclose = () => { clearTimeout(timer); over = true; done(false); wake(); };
  });
  ws.onerror = () => { /* onclose follows */ };
  ws.onmessage = (e) => {
    try { came.push(JSON.parse(String(e.data)) as Said); } catch { ws.close(); }
    wake();
  };
  return {
    ws, opened,
    async next(ms) {
      const until = Date.now() + ms;
      while (!came.length && !over && Date.now() < until) await new Promise<void>((r) => { const t = setTimeout(r, until - Date.now()); wake = () => { clearTimeout(t); r(); }; });
      return came.shift() ?? null;
    },
  };
}

/** What this needs of the Net module: the app to use from now on (null: none), and how it stands. */
export interface HelperNet {
  useHelper(config: RelayConfig | null): void;
  readonly helper: { readonly ready: boolean; readonly problem: string; readonly name: string } | null;
}

export function control(net: HelperNet, port: NetPort | undefined, log: (m: string) => void, product: string, store: PairingStore = browserPairing) {
  let kept: Pairing | null = null, trouble = "";
  let asking: { ws: WebSocketLike; number: string; answer: Promise<Result<void, string>> } | null = null;
  const use = (p: Pairing | null) => { kept = p; net.useHelper(p && helperRelay(p)); };

  /** A connection on which each side has said what it speaks; or why there is none, in words. */
  const greet = async (): Promise<Result<ReturnType<typeof talk>, string>> => {
    if (!port) return err("There is no network here.");
    let t: ReturnType<typeof talk>;
    try { t = talk(port); } catch (e) { return err(`The browser would not try to reach this computer (${e instanceof Error ? e.message : String(e)}).`); }
    if (!(await t.opened)) return err(await toldNo() ? `Not reached: ${TOLD_NO}.` : "OSSys Helper did not answer. Start it on this computer, and try again. (Or the browser was told not to let this site reach this computer: its site settings say so.)");
    t.ws.send(JSON.stringify({ type: "hello", protocols: [PAIRING], product }));
    const hello = await t.next(ANSWER_MS);
    if (hello?.type !== "hello") { t.ws.close(); return err("Something else than OSSys Helper answers on this computer (port 7678)."); }
    const speaks = (v: unknown, one: number) => Array.isArray(v) && v.includes(one);
    if (!speaks(hello.protocols, PAIRING) || !speaks(hello.jobs?.network?.protocols, NETWORK)) {
      const why = (await t.next(1000))?.message;
      t.ws.close();
      return err(typeof why === "string" ? `${why.slice(0, 300)}.` : `This OSSys and OSSys Helper ${String(hello.version).slice(0, 20)} do not speak the same version: update the older of the two.`);
    }
    return ok(t);
  };

  return {
    /** At the start: what this browser keeps is used again. */
    async restore(): Promise<void> {
      try { use(await store.load()); } catch { trouble = "The pairing kept in this browser could not be read: forget it, and pair again."; log("helper: the kept pairing could not be read"); }
    },
    status(): HelperState {
      const h = net.helper;
      return {
        paired: !!kept || !!trouble, connected: !!h?.ready, number: asking?.number ?? "",
        message: trouble || (!kept ? "" : h?.ready ? `Connected: ${h.name}.` : h?.problem ? `Not in use now: ${h.problem}.` : "Not tried yet: it is when a program first wants the network."),
      };
    },
    async pair(caller: Caller): Promise<Result<string, string>> {
      asking?.ws.close();
      asking = null;
      let left = false;
      const stop = caller.onInterrupt(() => { left = true; });
      try {
        const g = await greet();
        if (!g.ok) return g;
        const t = g.value;
        if (left) { t.ws.close(); return err("It was left off."); }
        t.ws.send(JSON.stringify({ type: "pair", jobs: ["network"] }));
        const n = await t.next(ANSWER_MS);
        if (n?.type !== "number" || typeof n.number !== "string" || !/^\d{3} \d{3}$/.test(n.number)) {
          t.ws.close();
          return err(n?.type === "refused" && typeof n.message === "string" ? `Not asked: ${n.message.slice(0, 300)}.` : "OSSys Helper did not answer as expected.");
        }
        const answer = (async (): Promise<Result<void, string>> => {
          const a = await t.next(ASKED_MS + ANSWER_MS);
          t.ws.close();
          if (a?.type !== "paired" || typeof a.id !== "string" || typeof a.token !== "string" || !/^[\w-]{20,200}$/.test(a.token) || !/^\w{1,64}$/.test(a.id)) {
            return err(a?.type === "refused" && typeof a.message === "string" ? `Not paired: ${a.message.slice(0, 300)}.` : "Not paired: OSSys Helper was closed, or the question was left.");
          }
          const p = { id: a.id, token: a.token };
          trouble = "";
          use(p);
          log("helper: paired with OSSys Helper on this computer");
          try { await store.save(p); } catch { return err("Paired, but this browser would not keep it (its storage may be full or turned off): it lasts until OSSys is closed."); }
          return ok(undefined);
        })();
        const mine = { ws: t.ws, number: n.number, answer };
        asking = mine;
        void answer.finally(() => { if (asking === mine) asking = null; });
        return ok(n.number);
      } finally { stop(); }
    },
    async outcome(caller: Caller): Promise<Result<void, string>> {
      if (!asking) return err("Nothing is being asked.");
      let stop = () => {};
      const interrupted = new Promise<Result<void, string>>((done) => { stop = caller.onInterrupt(() => done(err("It was left off."))); });
      try { return await Promise.race([asking.answer, interrupted]); } finally { stop(); }
    },
    cancel(): void { asking?.ws.close(); },
    async forget(): Promise<Result<void, string>> {
      const was = kept;
      asking?.ws.close();
      try { await store.save(null); } catch { return err("This browser would not forget it: try again."); }
      trouble = "";
      use(null);
      // (The app is told if it is there. If not, the user can remove this site in it: the token is gone from here.)
      if (was) {
        void greet().then((g) => {
          if (!g.ok) return;
          g.value.ws.send(JSON.stringify({ type: "forget", id: was.id, token: was.token }));
          void g.value.next(ANSWER_MS).then(() => g.value.ws.close());
        });
      }
      return ok(undefined);
    },
  };
}
