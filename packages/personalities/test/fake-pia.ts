// A stand-in for Private Internet Access's service, for !PIA's tests (ADR 0162): sign-in, the signed list of servers, a
// VPN server's addKey over TLS with a certificate of the stand-in's own authority, a WireGuard peer (wg-peer.ts) that
// takes the key registered, and the port forwarding asked for inside the tunnel. Written from PIA's published
// scripts (pia-foss/manual-connections); nothing goes to the real service, and the user, password and tokens are invented.
import { execFileSync } from "node:child_process";
import { createSign, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, RequestListener, Server } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyPair, WgPeer } from "./wg-peer.ts";

export const USER = "p0000000", PASSWORD = "invented \"pass\\word @1";
const GATEWAY = "10.4.128.1", ADDRESS = "10.4.128.9", SERVER = "standin401";

export class FakePia {
  /** What was asked, by name: never what was sent with it. */
  readonly asked: string[] = [];
  /** What does not fit the scripts' protocol: must stay empty. */
  readonly wrong: string[] = [];
  readonly peer = new WgPeer(keyPair().publicKey, GATEWAY);
  readonly port = 47654;
  /** The token given, no longer taken if `expired`. */
  token = "";
  expired = false;
  #dir = "";
  #servers: Server[] = [];
  #web = 0;

  /** The address of the file that says where this is (PIA_STAND_IN); the authority's certificate is at /ca.pem beside it. */
  get setup(): string { return `https://127.0.0.1:${this.#web}`; }
  get address(): string { return ADDRESS; }

  async start(): Promise<void> {
    this.#dir = mkdtempSync(join(tmpdir(), "fake-pia-"));
    const ssl = (...a: string[]) => execFileSync("openssl", a, { cwd: this.#dir, stdio: ["ignore", "pipe", "ignore"] });
    const file = (n: string) => readFileSync(join(this.#dir, n));
    ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=A stand-in authority", "-addext", "basicConstraints=critical,CA:TRUE");
    for (const [name, san] of [["web", "IP:127.0.0.1"], [SERVER, `DNS:${SERVER}`]] as const) {
      ssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`);
      writeFileSync(join(this.#dir, "ext"), `subjectAltName=${san}\n`);
      ssl("x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2", "-extfile", "ext", "-out", `${name}.pem`);
    }
    ssl("genrsa", "-out", "list.key", "2048");
    const listKey = ssl("rsa", "-in", "list.key", "-pubout").toString();
    const listen = async (name: string, on: RequestListener) => {
      const s = createServer({ key: file(`${name}.key`), cert: file(`${name}.pem`) }, on);
      await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
      this.#servers.push(s);
      return (s.address() as AddressInfo).port;
    };
    await this.peer.start();
    this.peer.exit = true;
    const keyPort = await listen(SERVER, (q, r) => { r.end(JSON.stringify(this.#key(new URL(q.url!, "https://x")))); });
    const inside = await listen(SERVER, (q, r) => { r.end(JSON.stringify(this.#forward(new URL(q.url!, "https://x")))); });
    this.peer.bridges.set(19999, inside);
    const region = (id: string, name: string, cn: string, port_forward = true) => ({ id, name, country: "XX", port_forward, geo: false, offline: false, servers: { wg: [{ ip: "127.0.0.1", cn }] } });
    const list = JSON.stringify({ groups: {}, regions: [region("zz", "Zedland", SERVER), region("bad", "Badland", "another401"), region("evil", '<img src=x onerror="parent.CANARY=1">', SERVER)] });
    const signature = createSign("sha256").update(list).sign(file("list.key"), "base64");
    this.#web = await listen("web", (q, r) => void (async () => {
      if (q.url === "/ca.pem") r.end(file("ca.pem"));
      else if (q.url === "/setup.json") r.end(JSON.stringify({ token: `${this.setup}/token`, list: `${this.setup}/list`, ca: "/tmp/pia-ca.pem", key: listKey, key_port: keyPort }));
      else if (q.url === "/list") { this.asked.push("list"); r.end(`${list}\n\n${signature.replace(/(.{64})/g, "$1\n")}\n`); }
      else if (q.url === "/token") await this.#signIn(q, r);
      else r.writeHead(404).end();
    })());
  }

  async #signIn(q: IncomingMessage, r: Parameters<RequestListener>[1]): Promise<void> {
    this.asked.push("token");
    const form = await new Response(q as unknown as ReadableStream, { headers: { "content-type": q.headers["content-type"] ?? "" } }).formData();
    if (q.method !== "POST") this.wrong.push(`the token by ${q.method}`);
    if (form.get("username") !== USER || form.get("password") !== PASSWORD) { r.writeHead(401).end("HTTP Token: Access denied."); return; }
    this.token = randomBytes(32).toString("hex");
    r.end(JSON.stringify({ token: this.token }));
  }

  #key(url: URL): object {
    this.asked.push("addKey");
    const key = Buffer.from(url.searchParams.get("pubkey") ?? "", "base64");
    if (url.pathname !== "/addKey" || key.length !== 32) this.wrong.push("addKey's shape");
    if (this.expired || url.searchParams.get("pt") !== this.token) return { status: "ERROR", message: "Login failed!" };
    this.peer.register(key);
    return { status: "OK", server_key: Buffer.from(this.peer.keys.publicKey).toString("base64"), server_port: this.peer.port, server_ip: "127.0.0.1", server_vip: GATEWAY, peer_ip: ADDRESS, peer_pubkey: key.toString("base64"), dns_servers: [GATEWAY, "10.0.0.243"] };
  }

  #forward(url: URL): object {
    this.asked.push(url.pathname.slice(1));
    const payload = Buffer.from(JSON.stringify({ token: "invented", port: this.port, expires_at: new Date(Date.now() + 60 * 86_400_000).toISOString().replace("Z", "123456Z") })).toString("base64");
    if (url.pathname === "/getSignature" && url.searchParams.get("token") === this.token) return { status: "OK", payload, signature: "c3RhbmQraW4vc2lnbmVk" };
    if (url.pathname === "/bindPort" && url.searchParams.get("signature") === "c3RhbmQraW4vc2lnbmVk" && url.searchParams.has("payload")) return { status: "OK", message: "port scheduled for add" };
    this.wrong.push(`${url.pathname}'s shape`);
    return { status: "ERROR", message: "no" };
  }

  async close(): Promise<void> {
    this.peer.close();
    await Promise.all(this.#servers.map((s) => new Promise((r) => { s.close(r); s.closeAllConnections(); })));
    if (this.#dir) rmSync(this.#dir, { recursive: true, force: true });
  }
}
