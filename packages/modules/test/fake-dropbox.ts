// A stand-in for Dropbox, as much of its HTTP API as CloudFS and the page use, written to Dropbox's
// documentation: an app folder held in memory, a cursor over its changes, conditional uploads (with conflicts),
// upload sessions (closed at their start or last append, committed one by one or many at once by finish_batch_v2),
// a lock on the namespace that writes take one at a time (`lockMs`), moves, deletes (one, or a batch run as a job,
// conditional on a file's revision), the space, a
// longpoll that answers when anything changes (with `backoff` if set), and OAuth's token endpoint (any code gives tokens; any refresh token
// it gave out gives a new access token). `handle` answers a Request; `listen` serves it over HTTP with CORS, for
// the browser test. `touch` changes a file as another computer would.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

interface File { path: string; data: Uint8Array; rev: string; modified: string }
type Commit = { path: string; mode: string | { ".tag": string; update?: string }; autorename?: boolean; client_modified?: string };
/** The calls that write, and so take the namespace's lock. */
const WRITES = new Set(["files/upload", "files/upload_session/finish", "files/upload_session/finish_batch_v2", "files/create_folder_v2", "files/create_folder_batch", "files/delete_v2", "files/delete_batch", "files/move_v2", "files/copy_v2", "files/copy_batch_v2"]);
type Change = { lower: string; tag: "file" | "folder" | "deleted" };

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Dropbox-API-Arg, Range",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Expose-Headers": "Dropbox-API-Result",
  "Cross-Origin-Resource-Policy": "cross-origin",
};

export class FakeDropbox {
  /** Where `listen` serves it (`http://localhost:` and a port nobody had). */
  url = "";
  readonly files = new Map<string, File>();
  readonly folders = new Map<string, string>();
  readonly changes: Change[] = [];
  /** Every call, by name ("files/upload"...), for tests to count. */
  readonly calls: string[] = [];
  #rev = 0;
  /** Longpolls waiting for a change. */
  readonly #waiting = new Set<() => void>();
  /** Seconds a longpoll's answer asks the caller to wait before the next (0: none). */
  backoff = 0;
  /** Set to have longpolls not told of changes (Dropbox telling late); `tell` wakes them. */
  late = false;
  tell(): void { this.late = false; for (const wake of [...this.#waiting]) wake(); }
  /** Longpolls answered, for tests to count (not in `calls`). */
  polls = 0;
  #sessions = new Map<string, { parts: Uint8Array[]; closed: boolean }>();
  /**
   * The namespace's lock, as Dropbox describes it: each write takes it for as long as it commits (`lockMs`, and
   * `lockPerEntryMs` more for each entry of a batch), one at a time; a write that would wait for it longer than
   * `lockWaitMs` is refused (429 too_many_write_operations, Retry-After 1). Uploading a session's data takes no lock.
   * 0: no lock. (How long Dropbox holds it, and how long a write may wait, are not documented: these are a model.)
   */
  lockMs = 0;
  lockPerEntryMs = 1;
  lockWaitMs = 1000;
  /** Writes refused for the lock, for tests to count. */
  refusedWrites = 0;
  #lockFree = 0;
  #tokens = new Set<string>(["good-token"]);
  #refresh = new Set<string>();
  /** Set to make every call fail as if the network were down. */
  down = false;
  /** What get_space_usage says of the allocation (an individual account of 2 GiB unless a test sets another, such as a team's). */
  allocation: Record<string, unknown> = { ".tag": "individual", allocated: 2 ** 31 };
  /** Milliseconds every call waits before it is answered (the longpoll aside), as the network and Dropbox would take. */
  latency = 0;
  /** Uploads to these paths (lower case) held unanswered, never committed, as by a tab lost while it uploads; `holding` counts those waiting. */
  readonly hold = new Set<string>();
  holding = 0;
  /** Deletes of these paths (lower case) refused, with this summary ("path_write/disallowed_name"). */
  readonly refuse = new Map<string, string>();
  /** The batch jobs launched, by id: what each entry's delete answered. */
  readonly #jobs = new Map<string, unknown[]>();
  /** Who is connected, as get_current_account says. */
  who = { name: "Ann Example", email: "ann@example.test" };

  text(path: string): string | undefined { const f = this.files.get(path.toLowerCase()); return f ? new TextDecoder().decode(f.data) : undefined; }

  /** A change made elsewhere (another computer). */
  touch(path: string, text: string | Uint8Array): void { this.#put(path, typeof text === "string" ? new TextEncoder().encode(text) : text, new Date().toISOString().replace(/\.\d+Z$/, "Z")); }
  removeElsewhere(path: string): void { this.files.delete(path.toLowerCase()); this.#change({ lower: path.toLowerCase(), tag: "deleted" }); }
  /** Ends every access token (as their four hours would). */
  expire(): void { this.#tokens.clear(); }

  #change(c: Change): void {
    this.changes.push(c);
    if (!this.late) for (const wake of [...this.#waiting]) wake();
  }

  /** files/list_folder/longpoll: at once if something changed after the cursor, else when something does (or at the timeout). */
  #longpoll(cursor: number, seconds: number, signal: AbortSignal, json: (body: unknown, status?: number) => Response): Promise<Response> {
    const answer = (changes: boolean) => { this.polls += 1; return json({ changes, ...(this.backoff ? { backoff: this.backoff } : {}) }); };
    if (!Number.isInteger(cursor) || cursor > this.changes.length) return Promise.resolve(json({ error_summary: "reset/..", error: { ".tag": "reset" } }, 409));
    if (this.changes.length > cursor) return Promise.resolve(answer(true));
    return new Promise((done, fail) => {
      const end = () => { clearTimeout(timer); this.#waiting.delete(wake); };
      const wake = () => { end(); done(answer(true)); };
      const timer = setTimeout(() => { end(); done(answer(false)); }, Math.min(Math.max(seconds, 30), 480) * 1000);
      (timer as { unref?: () => void }).unref?.();
      this.#waiting.add(wake);
      signal.addEventListener("abort", () => { end(); fail(new DOMException("aborted", "AbortError")); });
    });
  }

  #put(path: string, data: Uint8Array, modified: string): File {
    const f = { path, data, rev: (++this.#rev).toString(16).padStart(9, "0"), modified };
    this.files.set(path.toLowerCase(), f);
    const parts = path.split("/").filter(Boolean);
    for (let i = 1; i < parts.length; i++) this.#folder(`/${parts.slice(0, i).join("/")}`);
    this.#change({ lower: path.toLowerCase(), tag: "file" });
    return f;
  }
  #folder(path: string): void {
    if (this.folders.has(path.toLowerCase())) return;
    this.folders.set(path.toLowerCase(), path);
    this.#change({ lower: path.toLowerCase(), tag: "folder" });
  }
  meta(f: File) {
    return { ".tag": "file", name: f.path.slice(f.path.lastIndexOf("/") + 1), path_display: f.path, path_lower: f.path.toLowerCase(), id: `id:${f.path}`, rev: f.rev, size: f.data.length, client_modified: f.modified, server_modified: f.modified, content_hash: createHash("sha256").update(f.data).digest("hex") };
  }
  #entry(lower: string, tag: Change["tag"]) {
    if (tag === "file" && this.files.has(lower)) return this.meta(this.files.get(lower)!);
    if (tag === "folder" && this.folders.has(lower)) { const p = this.folders.get(lower)!; return { ".tag": "folder", name: p.slice(p.lastIndexOf("/") + 1), path_display: p, path_lower: lower }; }
    return { ".tag": "deleted", name: lower.slice(lower.lastIndexOf("/") + 1), path_lower: lower, path_display: lower };
  }
  #listing(from: number) {
    // (The latest state of each path changed since `from`, in the order last changed.)
    const last = new Map<string, Change["tag"]>();
    for (const c of this.changes.slice(from)) { last.delete(c.lower); last.set(c.lower, this.files.has(c.lower) ? "file" : this.folders.has(c.lower) ? "folder" : "deleted"); }
    return { entries: [...last].map(([lower, tag]) => this.#entry(lower, tag)), cursor: String(this.changes.length), has_more: false };
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
    const fail = (summary: string, status = 409) => json({ error_summary: `${summary}/..`, error: { ".tag": summary.split("/")[0] } }, status);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (this.down) throw new TypeError("fetch failed");
    const name = url.pathname.replace(/^\/2\//, "").replace(/^\//, "");
    if (name === "files/list_folder/longpoll") {
      // (No token: the cursor is enough. Not in `calls`, which counts what CloudFS asks for its own uses.)
      const arg = await req.json() as { cursor: string; timeout?: number };
      return this.#longpoll(Number(arg.cursor), arg.timeout ?? 30, req.signal, json);
    }
    this.calls.push(name);
    if (this.latency && name !== "oauth2/token") await new Promise((done) => setTimeout(done, this.latency));
    if (name === "oauth2/token") {
      const form = new URLSearchParams(await req.text());
      if (form.get("grant_type") === "refresh_token" && !this.#refresh.has(form.get("refresh_token") ?? "")) return json({ error: "invalid_grant", error_description: "refresh token is invalid or revoked" }, 400);
      const access = `token-${++this.#rev}`, refresh = form.get("refresh_token") ?? `refresh-${this.#rev}`;
      this.#tokens.add(access);
      this.#refresh.add(refresh);
      return json({ access_token: access, expires_in: 14400, token_type: "bearer", account_id: "dbid:fake", uid: "1", ...(form.get("grant_type") === "authorization_code" ? { refresh_token: refresh } : {}) });
    }
    if (name === "oauth2/authorize") {
      // (No screens: straight back with a code, as Dropbox does once the user has allowed the app.)
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", "a-code");
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      return new Response(null, { status: 302, headers: { Location: back.href } });
    }
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer /, "");
    if (!this.#tokens.has(token)) return json({ error_summary: "expired_access_token/", error: { ".tag": "expired_access_token" } }, 401);
    if (name === "auth/token/revoke") { this.#tokens.delete(token); return json(null); }
    const headerArg = req.headers.get("Dropbox-API-Arg");
    const arg = (headerArg ? JSON.parse(headerArg) : await req.json()) as Record<string, unknown>;
    const body = headerArg ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array();
    const p = (k: string) => String(arg[k] ?? "");
    if (this.hold.size && /^files\/upload($|_session\/finish)/.test(name)) {
      const paths = [arg.path, (arg.commit as Commit | undefined)?.path, ...((arg.entries as { commit: Commit }[] | undefined) ?? []).map((e) => e.commit.path)];
      if (paths.some((x) => typeof x === "string" && this.hold.has(x.toLowerCase()))) {
        this.holding += 1;
        await new Promise((done) => req.signal.addEventListener("abort", done));
        return new Response(null, { status: 499 });
      }
    }
    if (this.lockMs && WRITES.has(name)) {
      const entries = Array.isArray(arg.entries) ? arg.entries.length : 1, now = Date.now(), from = Math.max(now, this.#lockFree);
      if (from - now > this.lockWaitMs) {
        this.refusedWrites += 1;
        return new Response(JSON.stringify({ error_summary: "too_many_write_operations/..", error: { reason: { ".tag": "too_many_write_operations" }, retry_after: 1 } }), { status: 429, headers: { ...CORS, "Content-Type": "application/json", "Retry-After": "1" } });
      }
      this.#lockFree = from + this.lockMs + (entries > 1 ? entries * this.lockPerEntryMs : 0);
      await new Promise((done) => setTimeout(done, this.#lockFree - now));
    }
    switch (name) {
      case "users/get_space_usage": return json({ used: [...this.files.values()].reduce((n, f) => n + f.data.length, 0), allocation: this.allocation });
      case "users/get_current_account": return json({ account_id: "dbid:fake", name: { display_name: this.who.name }, email: this.who.email });
      case "files/list_folder": {
        const listing = this.#listing(0), at = p("path").toLowerCase();
        if (at) listing.entries = listing.entries.filter((e) => e.path_lower === at || e.path_lower.startsWith(`${at}/`));
        return json(listing);
      }
      case "files/get_metadata": {
        const lower = p("path").toLowerCase();
        if (!this.files.has(lower) && !this.folders.has(lower)) return fail("path/not_found");
        return json(this.#entry(lower, this.files.has(lower) ? "file" : "folder"));
      }
      case "files/list_folder/continue": {
        const from = Number(p("cursor"));
        if (!Number.isInteger(from) || from > this.changes.length) return fail("reset");
        return json(this.#listing(from));
      }
      case "files/download": {
        const f = this.files.get(p("path").toLowerCase());
        if (!f) return fail("path/not_found");
        const range = /bytes=(\d+)-(\d*)/.exec(req.headers.get("Range") ?? "");
        const data = range ? f.data.slice(Number(range[1]), range[2] ? Number(range[2]) + 1 : undefined) : f.data;
        return new Response(data as Uint8Array<ArrayBuffer>, { status: range ? 206 : 200, headers: { ...CORS, "Content-Type": "application/octet-stream", "Dropbox-API-Result": JSON.stringify(this.meta(f)) } });
      }
      case "files/upload_session/start": { const id = `s${++this.#rev}`; this.#sessions.set(id, { parts: [body], closed: arg.close === true }); return json({ session_id: id }); }
      case "files/upload_session/append_v2": { const s = this.#sessions.get((arg.cursor as { session_id: string }).session_id)!; s.parts.push(body); s.closed = arg.close === true; return json(null); }
      case "files/upload_session/finish":
      case "files/upload": {
        const data = name === "files/upload" ? body : (() => { const parts = [...this.#sessions.get((arg.cursor as { session_id: string }).session_id)!.parts, body]; const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0)); let at = 0; for (const x of parts) { out.set(x, at); at += x.length; } return out; })();
        const made = this.#commit((name === "files/upload" ? arg : arg.commit) as Commit, data);
        return typeof made === "string" ? fail(made) : json(made);
      }
      case "files/upload_session/finish_batch_v2": {
        // (At once, each entry answered in its place: a session not found or not closed, a conflict, or the file.)
        const entries = (arg.entries as { cursor: { session_id: string; offset: number }; commit: Commit }[]).map((e) => {
          const s = this.#sessions.get(e.cursor.session_id);
          if (!s) return { ".tag": "failure", failure: { ".tag": "lookup_failed", lookup_failed: { ".tag": "not_found" } } };
          if (!s.closed) return { ".tag": "failure", failure: { ".tag": "lookup_failed", lookup_failed: { ".tag": "not_closed" } } };
          const out = new Uint8Array(s.parts.reduce((n, x) => n + x.length, 0)); let at = 0; for (const x of s.parts) { out.set(x, at); at += x.length; }
          const refused = this.refuse.get(e.commit.path.toLowerCase());
          const made = refused ?? this.#commit(e.commit, out);
          if (typeof made !== "string") { this.#sessions.delete(e.cursor.session_id); return { ...made, ".tag": "success" }; }
          const [a, b, c] = made.split("/");
          return { ".tag": "failure", failure: { ".tag": a, [a!]: b ? { ".tag": b, ...(c ? { [b]: { ".tag": c } } : {}) } : undefined } };
        });
        return json({ entries });
      }
      case "files/create_folder_v2": {
        if (this.folders.has(p("path").toLowerCase()) || this.files.has(p("path").toLowerCase())) return fail("path/conflict/folder");
        this.#folder(p("path"));
        return json({ metadata: { name: p("path").slice(p("path").lastIndexOf("/") + 1), path_display: p("path"), path_lower: p("path").toLowerCase() } });
      }
      case "files/delete_v2": {
        const why = this.#delete(p("path"), arg.parent_rev as string | undefined);
        return why ? fail(why) : json({ metadata: {} });
      }
      case "files/delete_batch": {
        // (Run as a job: its answers are asked for with delete_batch/check, as Dropbox mostly does.)
        const id = `job${++this.#rev}`;
        this.#jobs.set(id, (arg.entries as { path: string; parent_rev?: string }[]).map((e) => {
          const why = this.#delete(e.path, e.parent_rev);
          if (!why) return { ".tag": "success", metadata: {} };
          const [a, b] = why.split("/");
          return { ".tag": "failure", failure: b ? { ".tag": a, [a!]: { ".tag": b } } : { ".tag": a } };
        }));
        return json({ ".tag": "async_job_id", async_job_id: id });
      }
      case "files/delete_batch/check": {
        const entries = this.#jobs.get(p("async_job_id"));
        return entries ? json({ ".tag": "complete", entries }) : fail("invalid_async_job_id");
      }
      case "files/copy_v2": {
        // (Files only: what OSSys asks of it.)
        const from = p("from_path"), to = p("to_path");
        if (this.files.has(to.toLowerCase()) || this.folders.has(to.toLowerCase())) return fail("to/conflict/file");
        const f = this.files.get(from.toLowerCase());
        if (!f) return fail("from_lookup/not_found");
        return json({ metadata: this.meta(this.#put(to, f.data, f.modified)) });
      }
      case "files/move_v2": {
        const from = p("from_path"), to = p("to_path"), lower = from.toLowerCase();
        if (this.files.has(to.toLowerCase()) || this.folders.has(to.toLowerCase())) return fail("to/conflict/file");
        const f = this.files.get(lower);
        if (f) {
          this.files.delete(lower);
          this.#change({ lower, tag: "deleted" });
          const moved = { ...f, path: to };
          this.files.set(to.toLowerCase(), moved);
          this.#change({ lower: to.toLowerCase(), tag: "file" });
          return json({ metadata: this.meta(moved) });
        }
        if (!this.folders.has(lower)) return fail("from_lookup/not_found");
        for (const [k, v] of [...this.folders]) if (k === lower || k.startsWith(`${lower}/`)) { this.folders.delete(k); this.#change({ lower: k, tag: "deleted" }); this.#folder(to + v.slice(from.length)); }
        for (const [k, v] of [...this.files]) if (k.startsWith(`${lower}/`)) { this.files.delete(k); this.#change({ lower: k, tag: "deleted" }); const moved = { ...v, path: to + v.path.slice(from.length) }; this.files.set(moved.path.toLowerCase(), moved); this.#change({ lower: moved.path.toLowerCase(), tag: "file" }); }
        return json({ metadata: { ".tag": "folder", name: to.slice(to.lastIndexOf("/") + 1), path_display: to, path_lower: to.toLowerCase() } });
      }
    }
    return json({ error_summary: `unknown call ${name}` }, 400);
  }

  /** `fetch`, answered here. */
  readonly fetch = (url: string, init?: RequestInit): Promise<Response> => this.handle(new Request(url, init));

  /** A file written as a commit asks (its mode, autorename): its metadata, or why not ("path/conflict/file"). */
  #commit(commit: Commit, data: Uint8Array): ReturnType<FakeDropbox["meta"]> | string {
    let path = commit.path;
    const now = this.files.get(path.toLowerCase());
    const mode = typeof commit.mode === "string" ? commit.mode : commit.mode[".tag"];
    const clash = mode === "add" ? !!now : mode === "update" ? now?.rev !== (commit.mode as { update: string }).update : false;
    if (clash || this.folders.has(path.toLowerCase())) {
      if (!commit.autorename) return "path/conflict/file";
      const dot = path.lastIndexOf(".");
      for (let i = 1; this.files.has(path.toLowerCase()); i++) path = dot > path.lastIndexOf("/") ? `${commit.path.slice(0, dot)} (${i})${commit.path.slice(dot)}` : `${commit.path} (${i})`;
    }
    return this.meta(this.#put(path, data, commit.client_modified ?? new Date().toISOString()));
  }

  /** A delete, as delete_v2 and each entry of a batch do it: null, or why not. */
  #delete(path: string, parentRev?: string): string | null {
    const lower = path.toLowerCase();
    const refused = this.refuse.get(lower);
    if (refused) return refused;
    if (!this.files.has(lower) && !this.folders.has(lower)) return "path_lookup/not_found";
    // (Only a file takes parent_rev: deleted only if it is still that revision.)
    if (parentRev !== undefined && this.files.get(lower)?.rev !== parentRev) return "path_write/conflict";
    for (const k of [...this.files.keys()]) if (k === lower || k.startsWith(`${lower}/`)) { this.files.delete(k); this.#change({ lower: k, tag: "deleted" }); }
    for (const k of [...this.folders.keys()]) if (k === lower || k.startsWith(`${lower}/`)) { this.folders.delete(k); this.#change({ lower: k, tag: "deleted" }); }
    return null;
  }

  /**
   * Serves the API over HTTP (all of it on one port: authorize, api and content alike), for a browser, at `url`. The port is
   * one nobody has: tests that named their ports met on them, one file in two browsers, or two files beside each other.
   */
  listen(host = "0.0.0.0"): Promise<Server> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = req.method === "GET" || req.method === "OPTIONS" ? undefined : Buffer.concat(chunks);
        void this.handle(new Request(`${this.url}${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body }))
          .then(async (r) => { res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer())); })
          .catch(() => res.destroy());
      });
    });
    return new Promise((done) => server.listen(0, host, () => { this.url = `http://localhost:${(server.address() as AddressInfo).port}`; done(server); }));
  }
}
