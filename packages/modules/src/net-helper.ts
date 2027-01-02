// OSSys Helper, the app on the user's own computer (tools/ossys-helper, ADR 0199), as this browser is paired with it:
// asking to pair, keeping what the app gave, and what the relay transport (net-relay.ts) needs to use it. Loaded by the
// Net module when this browser keeps a pairing, or when Configure first asks (ossys:helper): until then it costs nothing.
//
// The token is kept as Angus's key is (net-model.ts): sealed in this browser's IndexedDB by AES-GCM under a key that
// cannot be read out. Not among the stored options, where the relay's token is: those are kept in /home, so they would
// take it to other browsers and computers, where it is no use, and any program may read them.
//
// One pairing is for all the app provides (ADR 0211): "network" (ADR 0199), "models" (net-helper-models.ts, ADR 0201) and "usage"
// (net-helper-usage.ts, ADR 0204), each while the user has it on in the app. Which those are it says when asked, after a pairing and by `refresh`.
import { err, ok, type Caller, type HelperService, type HelperState, type Result } from "@ossys/abi";
import type { NetPort, WebSocketLike } from "@ossys/kernel";
import { line, models, MODELS, type HelperNeeds, type Line } from "./net-helper-models.ts";
import { usage, USAGE } from "./net-helper-usage.ts";
import type { HelperTerms, RelayConfig } from "./net-relay.ts";

/** Where the app listens (its fixed port, on this computer alone). */
export const HELPER_PORT = 7678;
const AT = `ws://127.0.0.1:${HELPER_PORT}`;
export const HELPER_DB = "ossys-helper";
/** The versions of the pairing's words, and of the app's Network job, spoken here. */
const PAIRING = 1, NETWORK = 1;
const JOBS: Record<string, [title: string, speaks: number]> = { network: ["Network", NETWORK], models: ["Models", MODELS], usage: ["Usage", USAGE] };
/** How long the app has to answer, once connected; and how long the browser's own question may stand first. */
const ANSWER_MS = 5000, ASKED_MS = 120_000;

const utf8 = new TextEncoder(), text = new TextDecoder();

/** `listed`: the app said that it lets only the addresses on the user's list through (`Net.listed`). A token that is "" could not be read. */
export interface Pairing { id: string; token: string; /** Those the app has on, as it last said. */ jobs: string[]; version?: string; listed?: boolean }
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
/** (`jobs` and `version`: not there in an older one. `listed` is not sealed, so that it holds though the token cannot be read.) */
interface Kept { id: string; jobs?: string[]; version?: string; listed?: boolean; by: CryptoKey; iv: Uint8Array<ArrayBuffer>; sealed: ArrayBuffer }

/** This browser's IndexedDB; in Node, which has none, nothing is kept beyond the module. */
export const browserPairing: PairingStore = {
  async load() {
    if (typeof indexedDB === "undefined") return null;
    const k = await inStore("readonly", (s) => s.get("pairing") as IDBRequest<Kept | undefined>);
    if (!k) return null;
    const token = await crypto.subtle.decrypt({ name: "AES-GCM", iv: k.iv, additionalData: utf8.encode(k.id) }, k.by, k.sealed).then((b) => text.decode(b), () => "");
    return { id: k.id, jobs: k.jobs ?? ["network"], version: k.version ?? "", token, listed: !!k.listed };
  },
  async save(p) {
    if (typeof indexedDB === "undefined") return;
    if (!p) { await new Promise<void>((done, fail) => { const r = indexedDB.deleteDatabase(HELPER_DB); r.onsuccess = r.onblocked = () => done(); r.onerror = () => fail(r.error); }); return; }
    const by = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]), iv = crypto.getRandomValues(new Uint8Array(12));
    const kept: Kept = { id: p.id, jobs: p.jobs, version: p.version ?? "", listed: !!p.listed, by, iv, sealed: await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(p.id) }, by, utf8.encode(p.token)) };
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

const b64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)));
const keyed = async (token: string, use: "sign" | "verify") => crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", utf8.encode(token)), { name: "HMAC", hash: "SHA-256" }, false, [use]);

/** How a connection to the app is opened: the app proves first that it knows the pairing, and only then is sent the token. */
function terms(p: Pairing, listed: (on: boolean) => void = () => {}): HelperTerms {
  return {
    listed,
    openMs: ASKED_MS,
    absent: async () => (await toldNo() ? TOLD_NO : NOT_THERE),
    prove() {
      const nonce = crypto.getRandomValues(new Uint8Array(32)), id = utf8.encode(p.id), ask = new Uint8Array(32 + id.length);
      ask.set(nonce);
      ask.set(id, 32);
      return {
        ask,
        check: async (answer) => {
          const label = utf8.encode("OSSys Helper proof 1\0"), said = new Uint8Array(label.length + 32);
          said.set(label);
          said.set(nonce, label.length);
          return crypto.subtle.verify("HMAC", await keyed(p.token, "verify"), answer.slice(), said);
        },
      };
    },
  };
}
const helperRelay = (p: Pairing, listed: (on: boolean) => void): RelayConfig => ({ url: `${AT}/ossys-net/${NETWORK}`, token: p.token, helper: terms(p, listed) });

/** This browser's word to the app, on the pairing's own path, that it is the one with this token: which is not sent, as another program may have the app's port. */
async function known(p: Pairing | null, nonce: unknown): Promise<{ id?: string; proof?: string }> {
  if (!p || typeof nonce !== "string" || nonce.length > 100) return {};
  return { id: p.id, proof: b64(await crypto.subtle.sign("HMAC", await keyed(p.token, "sign"), utf8.encode(`OSSys Helper site 1\0${nonce}`))) };
}

interface Said { type?: unknown; name?: unknown; version?: unknown; protocols?: unknown; jobs?: Record<string, { protocols?: unknown } | undefined>; number?: unknown; id?: unknown; token?: unknown; nonce?: unknown; message?: unknown; services?: unknown }

/** One connection to the app's pairing path, whose words are JSON. */
const talk = (port: NetPort): Line<Said> => line(port, `${AT}/ossys-helper`, ASKED_MS, (data) => JSON.parse(String(data)) as Said);

/** What this needs of the Net module: the app to use from now on (null: none), and how it stands. */
export interface HelperNet {
  useHelper(config: RelayConfig | null): void;
  /** Whether what goes out goes by the app or not at all. */
  listed: boolean;
  readonly helper: { readonly ready: boolean; readonly problem: string; readonly name: string } | null;
}

export function control(net: HelperNet, port: NetPort | undefined, log: (m: string) => void, product: string, store: PairingStore = browserPairing) {
  let kept: Pairing | null = null, trouble = "";
  /** How the last use of each job but the network's went. */
  let used: Record<string, { name: string; problem: string }> = {};
  const needs = (job: string, path: string): HelperNeeds => ({ url: `${AT}${path}`, openMs: ASKED_MS, pairing: () => kept, terms, told(name, problem) {
    used[job] = { name, problem };
    // (Turned on in the app since it was last asked: what else has changed there is found out with it.)
    if (!problem && kept && !kept.jobs.includes(job)) void refresh();
  } });
  const busy = usage(port, needs("usage", `/ossys-usage/${USAGE}`));
  let asking: { ws: WebSocketLike; number: string; answer: Promise<Result<void, string>> } | null = null;
  /** The app's word on its list, kept with the pairing: it holds while the app is away, and after OSSys has been closed. */
  const listed = (p: Pairing) => (on: boolean) => {
    if (kept !== p || !!p.listed === on) return;
    p.listed = net.listed = on;
    log(on ? "helper: OSSys Helper allows only the addresses on its list: nothing goes out by another relay or by the browser in its place, though it be closed" : "helper: OSSys Helper's list of allowed addresses is off");
    void store.save(p).catch(() => log("helper: that OSSys Helper's list is on or off could not be kept: it is remembered until OSSys is closed"));
  };
  const use = (p: Pairing | null) => {
    kept = p;
    used = {};
    busy.reset();
    // (With its list on it stays the one way out, though its networking is off.)
    net.useHelper(p?.token && (p.jobs.includes("network") || p.listed) ? helperRelay(p, listed(p)) : null);
    net.listed = !!p?.listed;
  };

  /** A connection on which each side has said what it speaks; or why there is none, in words. */
  const greet = async (): Promise<Result<{ t: Line<Said>; nonce: unknown; version: string }, string>> => {
    if (!port) return err("There is no network here.");
    let t: Line<Said>;
    try { t = talk(port); } catch (e) { return err(`The browser would not try to reach this computer (${e instanceof Error ? e.message : String(e)}).`); }
    if (!(await t.opened)) return err(await toldNo() ? `Not reached: ${TOLD_NO}.` : "OSSys Helper did not answer. Start it on this computer, and try again. (Or the browser was told not to let this site reach this computer: its site settings say so.)");
    t.ws.send(JSON.stringify({ type: "hello", protocols: [PAIRING], product }));
    const hello = await t.next(ANSWER_MS);
    if (hello?.type !== "hello") { t.ws.close(); return err("Something else than OSSys Helper answers on this computer (port 7678)."); }
    const speaks = (v: unknown, one: number) => Array.isArray(v) && v.includes(one);
    if (!speaks(hello.protocols, PAIRING) || Object.entries(hello.jobs ?? {}).some(([j, has]) => Object.hasOwn(JOBS, j) && !speaks(has?.protocols, JOBS[j]![1]))) {
      const why = (await t.next(1000))?.message;
      t.ws.close();
      return err(typeof why === "string" ? `${why.slice(0, 300)}.` : `This OSSys and OSSys Helper ${String(hello.version).slice(0, 20)} do not speak the same version: update the older of the two.`);
    }
    return ok({ t, nonce: hello.nonce, version: /^[\w.-]{1,20}$/.exec(String(hello.version))?.[0] ?? "" });
  };

  /** Asks the app which services it provides here now, and goes by that. */
  const refresh = async (): Promise<Result<void, string>> => {
    const p = kept;
    if (!p?.token) return err("This browser is not paired with OSSys Helper.");
    const g = await greet();
    if (!g.ok) return g;
    const { t, nonce, version } = g.value;
    t.ws.send(JSON.stringify({ type: "services", ...await known(p, nonce) }));
    const s = await t.next(ANSWER_MS);
    t.ws.close();
    if (s?.type !== "services" || !Array.isArray(s.services)) {
      return err(s?.type === "refused" && typeof s.message === "string" ? `${s.message.slice(0, 300)}.` : `OSSys Helper ${version} did not say what it provides: a version before 0.2.10 cannot.`);
    }
    if (kept !== p) return err("The pairing was changed meanwhile.");
    const jobs = (s.services as { name?: unknown; on?: unknown }[]).filter((x) => x?.on === true && typeof x.name === "string" && Object.hasOwn(JOBS, x.name)).map((x) => x.name as string);
    if (jobs.join() === p.jobs.join() && version === p.version) return ok(undefined);
    const now = { ...p, jobs, version };
    // (What works goes on: a connection is not made anew for another service's sake, nor for a version alone.)
    if (jobs.join() === p.jobs.join()) kept = Object.assign(p, now); else use(now);
    try { await store.save(now); } catch { return err("This browser would not keep that: it lasts until OSSys is closed."); }
    return ok(undefined);
  };

  const LISTED = " It allows only the addresses on its list, so OSSys's programs use no other way out while it is away. Forget lifts that: they may then use the site's relay again.";
  const messageOf = (h: HelperNet["helper"]) => (h?.ready ? `Connected: ${h.name}.` : h?.problem ? `Not in use now: ${h.problem}.` : "Not tried yet: it is when a program first wants the network.");

  return {
    /** At the start: what this browser keeps is used again. */
    async restore(): Promise<void> {
      const p = await store.load().catch((): Pairing => ({ id: "", token: "", jobs: [] }));
      use(p);
      if (p && !p.token) { trouble = "The pairing kept in this browser could not be read: forget it, and pair again."; log("helper: the kept pairing could not be read"); }
    },
    status(job = "network"): HelperState {
      const h = net.helper, paired = !!kept?.jobs.includes(job), number = asking?.number ?? "";
      if (trouble || !paired) return { paired: !!trouble, connected: false, number, message: (trouble + (net.listed && (trouble || job === "network") ? LISTED : "")).trim() };
      if (job === "network") return { paired, connected: !!h?.ready, number, message: messageOf(h) + (net.listed ? LISTED : "") };
      const last = used[job];
      return { paired, connected: !!last?.name, number, message: last?.name ? `It answered: ${last.name}.` : last?.problem ? `Not there at the last try: ${last.problem}.` : "Not tried yet." };
    },
    /** The app's models, for net-model.ts. */
    models: models(port, needs("models", `/ossys-models/${MODELS}`)),
    /** How busy the computer is, for ossys:helper/usage. */
    usage: busy,
    refresh,
    services: (): HelperService[] => (kept ? Object.entries(JOBS).map(([name, [title]]) => ({ name, title, on: kept!.jobs.includes(name) })) : []),
    /** The app's version, as it last said of itself on any connection. */
    version: (): string => (kept ? /^OSSys Helper ([\w.-]{1,20})$/.exec([net.helper?.name, ...Object.values(used).map((u) => u.name)].find((n) => n) ?? "")?.[1] ?? kept.version ?? "" : ""),
    async pair(caller: Caller): Promise<Result<string, string>> {
      asking?.ws.close();
      asking = null;
      let left = false;
      const stop = caller.onInterrupt(() => { left = true; });
      try {
        const g = await greet();
        if (!g.ok) return g;
        const { t, nonce, version } = g.value, had = kept, mine = had?.token ? had : null;
        if (left) { t.ws.close(); return err("It was left off."); }
        t.ws.send(JSON.stringify({ type: "pair", ...await known(mine, nonce) }));
        const n = await t.next(ANSWER_MS);
        if (n?.type !== "number" || typeof n.number !== "string" || !/^\d{3} \d{3}$/.test(n.number)) {
          t.ws.close();
          return err(n?.type === "refused" && typeof n.message === "string" ? `Not asked: ${n.message.slice(0, 300)}.` : "OSSys Helper did not answer as expected.");
        }
        const answer = (async (): Promise<Result<void, string>> => {
          const a = await t.next(ASKED_MS + ANSWER_MS);
          t.ws.close();
          // (No token: the app knows this browser already, and the one it has goes on.)
          const more = a?.type === "paired" && a.token === undefined && !!mine && a.id === mine.id;
          if (!more && (a?.type !== "paired" || typeof a.id !== "string" || typeof a.token !== "string" || !/^[\w-]{20,200}$/.test(a.token) || !/^\w{1,64}$/.test(a.id))) {
            return err(a?.type === "refused" && typeof a.message === "string" ? `Not paired: ${a.message.slice(0, 300)}.` : "Not paired: OSSys Helper was closed, or the question was left.");
          }
          const p: Pairing = more ? { ...mine, version } : { id: a!.id as string, token: a!.token as string, jobs: [], version, listed: !!had?.listed };
          trouble = "";
          use(p);
          try { await store.save(p); } catch { return err("Paired, but this browser would not keep it (its storage may be full or turned off): it lasts until OSSys is closed."); }
          const r = await refresh();
          log(`helper: paired with OSSys Helper on this computer (${kept?.jobs.join(", ") || "nothing is on in it"})`);
          return r.ok ? r : err(`Paired. ${r.error}`);
        })();
        const now = { ws: t.ws, number: n.number, answer };
        asking = now;
        void answer.finally(() => { if (asking === now) asking = null; });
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
      if (was?.token) {
        void greet().then(async (g) => {
          if (!g.ok) return;
          const { t, nonce } = g.value;
          t.ws.send(JSON.stringify({ type: "forget", ...await known(was, nonce) }));
          await t.next(ANSWER_MS);
          t.ws.close();
        });
      }
      return ok(undefined);
    },
  };
}
