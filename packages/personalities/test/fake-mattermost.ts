// A small stand-in for a Mattermost server, for !Chat's tests (packages/apps/Internet/!Chat): HTTP and a WebSocket on
// one loopback port, written from Mattermost's published API documentation (REST API v4 and its WebSocket events), with
// in-memory data. Nothing here talks to a real Mattermost. It mimics what matters to a client in a browser:
//
//   - CORS only when `allowCorsFrom` names the page's origin (the default is none, as Mattermost's is), with
//     `corsExposedHeaders` exposed (none by default, so a page cannot read the Token header of a password sign-in);
//   - the WebSocket's origin check: no Origin passes, an Origin equal to the site URL passes, any other only if
//     `allowCorsFrom` names it ("*": any); refused with 400, as Mattermost's upgrader does;
//   - sign-in by password (Token in a response header; a code when the account has MFA) and by personal access
//     token (only while `enableUserAccessTokens`), 401 for a token it does not know;
//   - the WebSocket's authentication challenge, then hello, posted, post_edited, post_deleted, reaction_added and
//     _removed, typing, channel_viewed and direct_added to the members of the channel concerned.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// (The stand-in's records are JSON as Mattermost sends it.)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

interface Conn { socket: Socket; user: string; seq: number; origin: string }

export interface FakeConfig {
  allowCorsFrom: string;
  corsExposedHeaders: string;
  enableUserAccessTokens: boolean;
}

export class FakeMattermost {
  port = 0;
  readonly config: FakeConfig;
  readonly users = new Map<string, Json>();
  readonly passwords = new Map<string, { user: string; password: string; mfa?: string }>();
  readonly tokens = new Map<string, { user: string; session: boolean }>();
  readonly teams: Json[] = [];
  readonly channels = new Map<string, Json>();
  /** channel id -> user id -> { msg_count, mention_count, last_viewed_at } */
  readonly members = new Map<string, Map<string, Json>>();
  readonly posts = new Map<string, Json>();
  readonly files = new Map<string, { info: Json; data: Buffer; thumbnail?: Buffer }>();
  /** What was asked: "METHOD path" (and the Origin, if any). */
  readonly seen: string[] = [];
  /** WebSocket upgrades refused by the origin check, with the Origin each had. */
  readonly refused: string[] = [];
  /** The Origin (or "none") of each WebSocket accepted. */
  readonly origins: string[] = [];
  readonly #conns = new Set<Conn>();
  #server: Server | null = null;
  #n = 0;

  constructor(config: Partial<FakeConfig> = {}) {
    this.config = { allowCorsFrom: "", corsExposedHeaders: "", enableUserAccessTokens: true, ...config };
  }

  get url(): string { return `http://127.0.0.1:${this.port}`; }

  id(prefix: string): string { return (prefix.replace(/[^a-z0-9]/g, "") + (++this.#n).toString(36)).padEnd(26, "0").slice(0, 26); }

  /** A person, with a password (and an MFA code) to sign in by, and a personal access token. */
  addUser(username: string, password = "secret-pass", options: { mfa?: string; token?: string } = {}): Json {
    const u = { id: this.id(`u${username.replace(/[^a-z0-9]/g, "")}`), username, first_name: "", last_name: "", email: `${username}@example.test`, create_at: 1, delete_at: 0 };
    this.users.set(u.id, u);
    this.passwords.set(username, { user: u.id, password, mfa: options.mfa });
    if (options.token) this.tokens.set(options.token, { user: u.id, session: false });
    for (const t of this.teams) this.joinTeam(u.id, t.id);
    return u;
  }

  addTeam(name: string, display: string): Json {
    const t = { id: this.id(`t${name}`), name, display_name: display, members: new Set<string>() };
    this.teams.push(t);
    for (const u of this.users.keys()) this.joinTeam(u, t.id);
    return t;
  }

  joinTeam(user: string, team: string): void { this.teams.find((t) => t.id === team)?.members.add(user); }

  addChannel(team: string, name: string, display: string, type = "O", members: string[] = [...this.users.keys()]): Json {
    const ch = { id: this.id(`c${name}`), team_id: team, type, name, display_name: display, header: "", purpose: "", create_at: 1, update_at: 1, delete_at: 0,
      last_post_at: 0, total_msg_count: 0, creator_id: "" };
    this.channels.set(ch.id, ch);
    this.members.set(ch.id, new Map(members.map((m) => [m, { channel_id: ch.id, user_id: m, msg_count: 0, mention_count: 0, last_viewed_at: 0 }])));
    return ch;
  }

  /** A post by `user`, as if made by another client: kept, counted, and sent to the channel's members' sockets. */
  post(user: string, channel: string, message: string, extra: Json = {}): Json {
    const ch = this.channels.get(channel)!;
    const at = Math.max(Date.now(), ...[...this.posts.values()].map((p) => p.create_at + 1));
    const p: Json = { id: this.id("p"), create_at: at, update_at: at, edit_at: 0, delete_at: 0, is_pinned: false, user_id: user, channel_id: channel,
      root_id: "", original_id: "", message, type: "", props: {}, hashtags: "", file_ids: [], pending_post_id: "", reply_count: 0, metadata: {}, ...extra };
    if (p.file_ids.length) p.metadata.files = p.file_ids.map((f: string) => this.files.get(f)?.info).filter(Boolean);
    this.posts.set(p.id, p);
    if (p.root_id && this.posts.has(p.root_id)) this.posts.get(p.root_id)!.reply_count += 1;
    ch.total_msg_count += 1;
    ch.last_post_at = at;
    const members = this.members.get(channel)!;
    const sender = members.get(user);
    if (sender) { sender.msg_count = ch.total_msg_count; sender.last_viewed_at = at; }
    const mentioned = [...this.users.values()].filter((u) => new RegExp(`@${u.username}\\b`).test(message) && u.id !== user).map((u) => u.id);
    for (const m of mentioned) { const mm = members.get(m); if (mm) mm.mention_count += 1; }
    this.broadcast(channel, "posted", { channel_display_name: ch.display_name, channel_name: ch.name, channel_type: ch.type, post: JSON.stringify(p),
      sender_name: `@${this.users.get(user)?.username}`, team_id: ch.team_id, mentions: JSON.stringify(mentioned) });
    return p;
  }

  /** A file on the server (bytes and, for a picture, the thumbnail the server made). */
  addFile(name: string, data: Buffer, mime: string, thumbnail?: Buffer): Json {
    const info = { id: this.id("f"), name, extension: name.split(".").pop() ?? "", size: data.length, mime_type: mime, has_preview_image: Boolean(thumbnail), width: 10, height: 10 };
    this.files.set(info.id, { info, data, thumbnail });
    return info;
  }

  /** Drops every WebSocket at once, as a lost network does (the client sees 1006). */
  dropSockets(): void { for (const c of this.#conns) c.socket.destroy(); this.#conns.clear(); }

  get sockets(): number { return this.#conns.size; }
  /** How many sockets have been authenticated (their challenge taken), ever. */
  hellos = 0;

  broadcast(channel: string, event: string, data: Json, omit?: string): void {
    const members = this.members.get(channel);
    for (const c of this.#conns) {
      if (!c.user || !members?.has(c.user) || c.user === omit) continue;
      this.#send(c, { event, data, broadcast: { omit_users: null, user_id: "", channel_id: channel, team_id: "" } });
    }
  }

  async start(): Promise<void> {
    this.#server = createServer((req, res) => { void this.#http(req, res); });
    this.#server.on("upgrade", (req: IncomingMessage, socket: Socket) => this.#upgrade(req, socket));
    await new Promise<void>((r) => this.#server!.listen(0, "127.0.0.1", r));
    this.port = (this.#server.address() as { port: number }).port;
  }

  async close(): Promise<void> {
    this.dropSockets();
    await new Promise((r) => this.#server?.close(r));
  }

  // ---- HTTP ----

  #allowed(origin: string | undefined): boolean {
    if (!origin) return false;
    const list = this.config.allowCorsFrom.split(/\s+/).filter(Boolean);
    return list.includes("*") || list.includes(origin);
  }

  async #http(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    const origin = req.headers.origin;
    this.seen.push(`${req.method} ${url.pathname}${origin ? ` ${origin}` : ""}`);
    const cors: Record<string, string> = {};
    if (this.#allowed(origin)) {
      cors["Access-Control-Allow-Origin"] = origin!;
      cors.Vary = "Origin";
      if (this.config.corsExposedHeaders) cors["Access-Control-Expose-Headers"] = this.config.corsExposedHeaders;
    }
    if (req.method === "OPTIONS") {
      if (!cors["Access-Control-Allow-Origin"]) { res.writeHead(405); res.end(); return; }
      res.writeHead(200, { ...cors, "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, PATCH", "Access-Control-Allow-Headers": String(req.headers["access-control-request-headers"] ?? ""), "Access-Control-Max-Age": "86400" });
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
      res.writeHead(status, { "Content-Type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json", ...cors, ...headers });
      res.end(data);
    };
    const error = (status: number, id: string, message: string) => send(status, { id, message, status_code: status, request_id: "r" });
    const path = url.pathname.replace(/^\/api\/v4/, "");
    if (!url.pathname.startsWith("/api/v4/")) return error(404, "api.context.404.app_error", "Sorry, we could not find the page.");
    let body: Json = {};
    if (raw.length && String(req.headers["content-type"] ?? "").includes("json")) {
      try { body = JSON.parse(raw.toString()); } catch { return error(400, "api.context.invalid_body_param.app_error", "Invalid or missing body."); }
    }
    if (path === "/system/ping") return send(200, { status: "OK" });
    if (path === "/users/login" && req.method === "POST") {
      const who = this.passwords.get(String(body.login_id ?? ""));
      if (!who || who.password !== body.password) return error(401, "api.user.login.invalid_credentials_email_username", "Enter a valid email or username and/or password.");
      if (who.mfa && body.token !== who.mfa) return error(401, "mfa.validate_token.authenticate.app_error", "Invalid MFA token.");
      const token = randomBytes(13).toString("hex");
      this.tokens.set(token, { user: who.user, session: true });
      return send(200, this.users.get(who.user), { Token: token });
    }
    // Everything else needs a sign-in.
    const auth = String(req.headers.authorization ?? "");
    const token = /^(?:Bearer|Token) (.+)$/i.exec(auth)?.[1] ?? "";
    const held = this.tokens.get(token);
    if (!held || (!held.session && !this.config.enableUserAccessTokens)) return error(401, "api.context.session_expired.app_error", "Invalid or expired session, please login again.");
    const me = held.user;
    let m: RegExpExecArray | null;
    if (path === "/users/logout" && req.method === "POST") { this.tokens.delete(token); return send(200, { status: "OK" }); }
    if (path === "/users/me") return send(200, this.users.get(me));
    if (path === "/users/me/teams") return send(200, this.teams.filter((t) => t.members.has(me)).map((t) => ({ id: t.id, name: t.name, display_name: t.display_name })));
    if ((m = /^\/users\/me\/teams\/(\w+)\/channels$/.exec(path))) {
      const team = m[1];
      return send(200, [...this.channels.values()].filter((c) => (c.team_id === team || c.team_id === "") && this.members.get(c.id)?.has(me)));
    }
    if ((m = /^\/users\/me\/teams\/(\w+)\/channels\/members$/.exec(path))) {
      const team = m[1];
      return send(200, [...this.channels.values()].filter((c) => c.team_id === team || c.team_id === "").map((c) => this.members.get(c.id)?.get(me)).filter(Boolean));
    }
    if ((m = /^\/channels\/(\w+)\/posts$/.exec(path)) && req.method === "GET") {
      const channel = m[1]!;
      if (!this.members.get(channel)?.has(me)) return error(403, "api.context.permissions.app_error", "You do not have the appropriate permissions.");
      let list = [...this.posts.values()].filter((p) => p.channel_id === channel && !p.delete_at).sort((a, b) => b.create_at - a.create_at);
      const before = url.searchParams.get("before");
      if (before) { const at = this.posts.get(before)?.create_at ?? 0; list = list.filter((p) => p.create_at < at); }
      list = list.slice(0, Number(url.searchParams.get("per_page") ?? 60));
      return send(200, { order: list.map((p) => p.id), posts: Object.fromEntries(list.map((p) => [p.id, p])), next_post_id: "", prev_post_id: "" });
    }
    if (path === "/channels/members/me/view" && req.method === "POST") {
      const ch = this.channels.get(String(body.channel_id));
      const mm = this.members.get(String(body.channel_id))?.get(me);
      if (!ch || !mm) return error(403, "api.context.permissions.app_error", "You do not have the appropriate permissions.");
      Object.assign(mm, { msg_count: ch.total_msg_count, mention_count: 0, last_viewed_at: Date.now() });
      for (const c of this.#conns) if (c.user === me) this.#send(c, { event: "channel_viewed", data: { channel_id: ch.id }, broadcast: { user_id: me } });
      return send(200, { status: "OK" });
    }
    if (path === "/posts" && req.method === "POST") {
      const channel = String(body.channel_id ?? "");
      if (!this.members.get(channel)?.has(me)) return error(403, "api.context.permissions.app_error", "You do not have the appropriate permissions.");
      return send(201, this.post(me, channel, String(body.message ?? ""), { root_id: String(body.root_id ?? ""), file_ids: Array.isArray(body.file_ids) ? body.file_ids : [] }));
    }
    if ((m = /^\/posts\/(\w+)\/patch$/.exec(path)) && req.method === "PUT") {
      const p = this.posts.get(m[1]!);
      if (!p || p.user_id !== me) return error(403, "api.context.permissions.app_error", "You do not have the appropriate permissions.");
      Object.assign(p, { message: String(body.message ?? ""), edit_at: Date.now(), update_at: Date.now() });
      this.broadcast(p.channel_id, "post_edited", { post: JSON.stringify(p) });
      return send(200, p);
    }
    if ((m = /^\/posts\/(\w+)$/.exec(path)) && req.method === "DELETE") {
      const p = this.posts.get(m[1]!);
      if (!p || p.user_id !== me) return error(403, "api.context.permissions.app_error", "You do not have the appropriate permissions.");
      p.delete_at = Date.now();
      this.broadcast(p.channel_id, "post_deleted", { post: JSON.stringify(p) });
      return send(200, { status: "OK" });
    }
    if ((m = /^\/posts\/(\w+)\/thread$/.exec(path))) {
      const root = m[1]!;
      const list = [...this.posts.values()].filter((p) => (p.id === root || p.root_id === root) && !p.delete_at);
      return send(200, { order: list.map((p) => p.id), posts: Object.fromEntries(list.map((p) => [p.id, p])) });
    }
    if (path === "/reactions" && req.method === "POST") {
      const p = this.posts.get(String(body.post_id));
      if (!p || body.user_id !== me) return error(403, "api.context.permissions.app_error", "You do not have the appropriate permissions.");
      const r = { user_id: me, post_id: p.id, emoji_name: String(body.emoji_name), create_at: Date.now() };
      (p.metadata.reactions ??= []).push(r);
      this.broadcast(p.channel_id, "reaction_added", { reaction: JSON.stringify(r) });
      return send(201, r);
    }
    if ((m = /^\/users\/(\w+)\/posts\/(\w+)\/reactions\/([\w+-]+)$/.exec(path)) && req.method === "DELETE") {
      const p = this.posts.get(m[2]!);
      if (!p || m[1] !== me) return error(403, "api.context.permissions.app_error", "You do not have the appropriate permissions.");
      p.metadata.reactions = (p.metadata.reactions ?? []).filter((r: Json) => !(r.user_id === me && r.emoji_name === m![3]));
      this.broadcast(p.channel_id, "reaction_removed", { reaction: JSON.stringify({ user_id: me, post_id: p.id, emoji_name: m[3] }) });
      return send(200, { status: "OK" });
    }
    if (path === "/users/ids" && req.method === "POST") return send(200, (Array.isArray(body) ? body : []).map((id: string) => this.users.get(id)).filter(Boolean));
    if (path === "/users/search" && req.method === "POST") {
      const term = String(body.term ?? "").toLowerCase();
      return send(200, [...this.users.values()].filter((u) => u.username.startsWith(term)));
    }
    if (path === "/channels/direct" && req.method === "POST") {
      const ids = (Array.isArray(body) ? body : []).map(String).sort();
      if (ids.length !== 2 || !ids.every((i) => this.users.has(i)) || !ids.includes(me)) return error(400, "api.context.invalid_body_param.app_error", "Invalid or missing user_ids in request body.");
      const name = ids.join("__");
      const found = [...this.channels.values()].find((c) => c.name === name);
      if (found) return send(201, found);
      const ch = this.addChannel("", name, "", "D", ids);
      for (const c of this.#conns) if (ids.includes(c.user)) this.#send(c, { event: "direct_added", data: { creator_id: me, teammate_id: ids.find((i) => i !== me) }, broadcast: { channel_id: ch.id } });
      return send(201, ch);
    }
    if (path === "/config/client") return send(200, { MaxFileSize: "1048576", Version: "10.11.0", SiteURL: this.url });
    if (path === "/files" && req.method === "POST") {
      const type = String(req.headers["content-type"] ?? "");
      const boundary = /boundary=([^;]+)/.exec(type)?.[1];
      if (!boundary) return error(400, "api.file.upload_file.read_request.app_error", "Unable to upload file(s).");
      const text = raw.toString("latin1");
      const part = text.split(`--${boundary}`).find((p) => p.includes('name="files"'));
      const name = /filename="([^"]*)"/.exec(part ?? "")?.[1];
      if (!part || !name) return error(400, "api.file.upload_file.read_request.app_error", "Unable to upload file(s).");
      const data = Buffer.from(part.slice(part.indexOf("\r\n\r\n") + 4, part.lastIndexOf("\r\n")), "latin1");
      return send(201, { file_infos: [this.addFile(name, data, "application/octet-stream")], client_ids: [] });
    }
    if ((m = /^\/files\/(\w+)(\/thumbnail)?$/.exec(path))) {
      const f = this.files.get(m[1]!);
      if (!f) return error(404, "app.file_info.get.app_error", "Unable to get the file info.");
      const data = m[2] ? f.thumbnail : f.data;
      if (!data) return error(400, "api.file.get_file_thumbnail.no_thumbnail.app_error", "File doesn't have a thumbnail image.");
      return send(200, data, { "Content-Type": m[2] ? "image/jpeg" : f.info.mime_type });
    }
    return error(404, "api.context.404.app_error", `Sorry, we could not find the page (${path}).`);
  }

  // ---- The WebSocket ----

  #upgrade(req: IncomingMessage, socket: Socket): void {
    socket.on("error", () => {});
    const url = new URL(req.url ?? "/", this.url);
    const origin = req.headers.origin;
    if (url.pathname !== "/api/v4/websocket") { socket.end("HTTP/1.1 404 Not Found\r\n\r\n"); return; }
    // Mattermost's origin check: no Origin passes; "null" never; the site's own; or one AllowCorsFrom names.
    const own = origin === this.url || origin === `http://localhost:${this.port}`;
    if (origin !== undefined && (origin === "null" || (!own && !this.#allowed(origin)))) {
      this.refused.push(origin);
      socket.end("HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nrequest origin not allowed by Upgrader.CheckOrigin\n");
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") { socket.destroy(); return; }
    socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${createHash("sha1").update(key + GUID).digest("base64")}`, "", ""].join("\r\n"));
    this.origins.push(origin ?? "none");
    const conn: Conn = { socket, user: "", seq: 0, origin: origin ?? "" };
    this.#conns.add(conn);
    socket.on("close", () => this.#conns.delete(conn));
    // A header's token (allowed to clients that can send one) signs it in at once.
    const header = /^(?:Bearer|Token) (.+)$/i.exec(String(req.headers.authorization ?? ""))?.[1];
    const welcome = (t: string | undefined) => {
      const held = t ? this.tokens.get(t) : undefined;
      if (!held || (!held.session && !this.config.enableUserAccessTokens)) return false;
      conn.user = held.user;
      return true;
    };
    const hello = () => this.#send(conn, { event: "hello", data: { connection_id: "conn", server_version: "10.11.0.fake" }, broadcast: { user_id: conn.user } });
    if (header && welcome(header)) hello();
    let held = Buffer.alloc(0);
    socket.on("data", (d: Buffer) => {
      held = Buffer.concat([held, d]);
      for (;;) {
        if (held.length < 2) return;
        const opcode = held[0]! & 0x0f;
        let n = held[1]! & 0x7f, at = 2;
        if (n === 126) { if (held.length < 4) return; n = held.readUInt16BE(2); at = 4; } else if (n === 127) { if (held.length < 10) return; n = Number(held.readBigUInt64BE(2)); at = 10; }
        if (held.length < at + 4 + n) return;
        const mask = held.subarray(at, at + 4);
        const payload = Buffer.from(held.subarray(at + 4, at + 4 + n));
        for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i & 3]!;
        held = held.subarray(at + 4 + n);
        if (opcode === 8) { socket.write(frame(8, payload.subarray(0, 2))); socket.end(); return; }
        if (opcode === 9) { socket.write(frame(10, payload)); continue; }
        if (opcode !== 1) continue;
        let m: Json;
        try { m = JSON.parse(payload.toString()); } catch { continue; }
        if (m.action === "authentication_challenge") {
          const ok = !conn.user && welcome(m.data?.token);
          this.#raw(conn, ok ? { status: "OK", seq_reply: m.seq } : { status: "FAIL", seq_reply: m.seq, error: { id: "api.web_socket_router.not_authenticated.app_error", message: "authentication failed" } });
          if (!ok && !conn.user) { socket.write(frame(8, Buffer.from([0x03, 0xe8]))); socket.end(); return; }
          if (ok) { this.hellos++; hello(); }
          continue;
        }
        if (!conn.user) continue;
        if (m.action === "user_typing") {
          const channel = String(m.data?.channel_id ?? "");
          this.broadcast(channel, "typing", { parent_id: String(m.data?.parent_id ?? ""), user_id: conn.user }, conn.user);
          this.#raw(conn, { status: "OK", seq_reply: m.seq });
        }
      }
    });
  }

  #send(c: Conn, event: Json): void { this.#raw(c, { ...event, seq: c.seq++ }); }

  #raw(c: Conn, message: Json): void { if (!c.socket.destroyed) c.socket.write(frame(1, Buffer.from(JSON.stringify(message)))); }
}

function frame(opcode: number, payload: Uint8Array): Buffer {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 0xff]) : Buffer.alloc(10);
  if (n >= 65536) { head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, payload]);
}
