// The Node personality's TLS client, certificates and Diffie-Hellman on the whole stack in Node,
// against the host's own Node: its tls servers (reached through the fake relay) with certificates made here, every
// suite of TLS 1.3 and 1.2, ALPN, a HelloRetryRequest, a client certificate and an intermediate; the refusals Node
// makes (wrong name, expired, unknown CA, self-signed) with Node's codes; X509Certificate and DH agreeing with the host.
import * as hc from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import * as https from "node:https";
import * as tls from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "../../abi/src/index.ts";
import { NodeRelay } from "../../modules/src/node/relay.ts";
import { bootStack, type Stack } from "../../personalities/test/stack.ts";
import { NODE_STUB } from "../src/stub.ts";
import { duplexPair } from "node:stream";
import { EKU_CLIENT, EKU_SERVER, makeCert, type Made } from "./tls-certs.ts";
import { createPrivateKey } from "../src/lib/crypto/keys.ts";
import * as net from "node:net";
import { SUITES, TlsClient, type ClientOptions } from "../src/lib/tls/engine.ts";
import { TlsServer, type ServerOptions } from "../src/lib/tls/server.ts";
import { TicketKeys, type Session } from "../src/lib/tls/session.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const ready = existsSync(new URL("bin/bash", out));
const dir = mkdtempSync(join(tmpdir(), "ossys-node-tls-"));
writeFileSync(join(dir, "node.wasm"), NODE_STUB);

let s: Stack;
let relay: NodeRelay;
const servers: { close(): void }[] = [];

async function put(path: string, text: string): Promise<void> {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) await s.root.createDirAtAsync(parts.slice(0, i).join("/"), 0o755);
  const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(`open ${path}: ${f.error}`);
  await f.value.writeAsync(new TextEncoder().encode(text));
  await f.value.dropAsync();
}
/** Runs a script under /usr/bin/node with `input` in /home/in.json; what it printed, as lines of JSON. */
async function node(name: string, script: string, input: unknown, timeout = 120_000): Promise<unknown[]> {
  await put("home/in.json", JSON.stringify(input));
  await put(`home/${name}.js`, `const input = JSON.parse(require("fs").readFileSync("/home/in.json", "utf8"));\nconst p = (x) => console.log(JSON.stringify(x));\n${script}`);
  const text = await s.run(`/usr/bin/node /home/${name}.js`, timeout);
  try { return text.trim().split("\n").map((l) => JSON.parse(l) as unknown); } catch { throw new Error(`${name} printed:\n${text}`); }
}
/** A host TLS server answering each line it is sent with "<its cipher> <its peer's CN> <the line's sha256>". */
async function serve(leaf: Made, options: tls.TlsOptions & { chain?: Made[] } = {}): Promise<number> {
  const srv = tls.createServer({ key: leaf.keyPem, cert: [leaf, ...(options.chain ?? [])].map((c) => c.cert).join(""), ...options }, (sock) => {
    const parts: Buffer[] = [];
    sock.on("data", (d: Buffer) => {
      parts.push(d);
      const all = Buffer.concat(parts);
      if (all.at(-1) !== 10) return;
      parts.length = 0;
      const peer = sock.getPeerCertificate();
      sock.write(`${sock.getCipher().name} ${(peer?.subject?.CN as string | undefined) ?? "-"} ${hc.createHash("sha256").update(all).digest("hex")} ${all.length}\n`);
    });
    sock.on("error", () => {});
    sock.on("end", () => sock.end());
  });
  srv.on("tlsClientError", () => {});
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  servers.push(srv);
  return (srv.address() as { port: number }).port;
}

describe.skipIf(!ready)("the Node personality's TLS", () => {
  const ca = makeCert({ cn: "OSSys Test CA", ca: true, keyType: "ec", keyUsage: 0x0600 });
  const inter = makeCert({ cn: "OSSys Test Intermediate", issuer: ca, ca: true, pathLen: 0, keyType: "rsa", keyUsage: 0x0600 });
  const otherCa = makeCert({ cn: "Someone Else's CA", ca: true, keyType: "ec" });
  const clientCa = makeCert({ cn: "Client CA", ca: true, keyType: "ec" });
  const leaf = (o: Partial<Parameters<typeof makeCert>[0]> = {}) => makeCert({ cn: "localhost", issuer: ca, dns: ["localhost", "*.example.test"], ips: ["127.0.0.1"], eku: [EKU_SERVER], ...o });
  const ports: Record<string, number> = {};

  beforeAll(async () => {
    relay = new NodeRelay();
    const files: Record<string, URL> = { "usr/bin/node": pathToFileURL(join(dir, "node.wasm")), "bin/bash": new URL("bin/bash", out) };
    s = await bootStack(files, { net: relay.port(), options: [["network.token", relay.token]] });
    await s.run("*set NO_COLOR 1");
    await put("home/ca.pem", ca.cert);
    const client = makeCert({ cn: "ossys-client", issuer: clientCa, keyType: "ec" });
    await put("home/client.pem", client.cert);
    await put("home/client.key", client.keyPem);
    ports.rsa = await serve(leaf({ keyType: "rsa" }), { ALPNProtocols: ["h2", "http/1.1"] });
    ports.ec12 = await serve(leaf({ keyType: "ec" }), { maxVersion: "TLSv1.2" });
    ports.ed = await serve(leaf({ keyType: "ed25519" }), { minVersion: "TLSv1.3" });
    ports.p384 = await serve(leaf({ keyType: "ec384" }), { ecdhCurve: "P-384" });
    ports.mtls = await serve(leaf({ keyType: "ec" }), { requestCert: true, rejectUnauthorized: true, ca: clientCa.cert });
    ports.chain = await serve(makeCert({ cn: "localhost", issuer: inter, dns: ["localhost"], pss: true }), { chain: [inter] });
    ports.h2only = await serve(leaf({ keyType: "ec" }), { ALPNProtocols: ["h2"] });
    ports.wrongName = await serve(leaf({ dns: ["other.example"], ips: [] }));
    ports.expired = await serve(leaf({ notAfter: new Date(Date.now() - 86400_000), notBefore: new Date(Date.now() - 10 * 86400_000) }));
    ports.unknownCa = await serve(makeCert({ cn: "localhost", issuer: otherCa, dns: ["localhost"] }));
    ports.selfSigned = await serve(makeCert({ cn: "localhost", dns: ["localhost"], keyType: "ec" }));
  }, 120_000);
  afterAll(() => { relay?.kill(); for (const v of servers) v.close(); });

  it("speaks TLS 1.3 and 1.2 with every suite, ALPN, a retried hello, a client certificate and an intermediate", async () => {
    const cases = [
      { port: ports.rsa, ciphers: "TLS_AES_128_GCM_SHA256", ALPNProtocols: ["http/1.1"] },
      { port: ports.rsa, ciphers: "TLS_CHACHA20_POLY1305_SHA256", big: 300_000 },
      { port: ports.ed, ciphers: "TLS_AES_256_GCM_SHA384" },
      { port: ports.rsa, maxVersion: "TLSv1.2", ciphers: "ECDHE-RSA-AES128-GCM-SHA256" },
      { port: ports.rsa, maxVersion: "TLSv1.2", ciphers: "ECDHE-RSA-AES256-GCM-SHA384", big: 100_000 },
      { port: ports.rsa, maxVersion: "TLSv1.2", ciphers: "ECDHE-RSA-CHACHA20-POLY1305" },
      { port: ports.ec12, ciphers: "ECDHE-ECDSA-AES128-GCM-SHA256" },
      { port: ports.ec12, ciphers: "ECDHE-ECDSA-AES256-GCM-SHA384" },
      { port: ports.ec12, ciphers: "ECDHE-ECDSA-CHACHA20-POLY1305", ALPNProtocols: ["x"] },
      { port: ports.p384 },
      { port: ports.mtls, client: true },
      { port: ports.mtls, client: true, maxVersion: "TLSv1.2" },
      { port: ports.chain },
    ];
    const got = await node("conn", `
      const tls = require("tls"), fs = require("fs"), crypto = require("crypto");
      const ca = fs.readFileSync("/home/ca.pem", "utf8");
      (async () => {
        for (const c of input) {
          const o = { host: "127.0.0.1", port: c.port, servername: "localhost", ca, ciphers: c.ciphers, maxVersion: c.maxVersion, ALPNProtocols: c.ALPNProtocols };
          if (c.client) Object.assign(o, { cert: fs.readFileSync("/home/client.pem"), key: fs.readFileSync("/home/client.key") });
          const r = await new Promise((resolve) => {
            const s = tls.connect(o, () => {
              const line = Buffer.alloc(c.big ?? 4, "x"); line[line.length - 1] = 10;
              const sum = crypto.createHash("sha256").update(line).digest("hex");
              let text = "";
              s.setEncoding("utf8");
              s.on("data", (d) => { text += d; if (text.endsWith("\\n")) { s.end(); resolve({ v: s.getProtocol(), cipher: s.getCipher().name, alpn: s.alpnProtocol, ok: s.authorized, kx: s.getEphemeralKeyInfo().name, answer: text.trim().split(" ").map((w) => w === sum ? "same" : w) }); } });
              s.write(line);
            });
            s.on("error", (e) => resolve({ error: e.code, message: e.message }));
          });
          p(r);
        }
      })();
    `, cases);
    const ln = (n: number) => String(n);
    expect(got).toEqual([
      { v: "TLSv1.3", cipher: "TLS_AES_128_GCM_SHA256", alpn: "http/1.1", ok: true, kx: "X25519", answer: ["TLS_AES_128_GCM_SHA256", "-", "same", ln(4)] },
      { v: "TLSv1.3", cipher: "TLS_CHACHA20_POLY1305_SHA256", alpn: false, ok: true, kx: "X25519", answer: ["TLS_CHACHA20_POLY1305_SHA256", "-", "same", ln(300_000)] },
      { v: "TLSv1.3", cipher: "TLS_AES_256_GCM_SHA384", alpn: false, ok: true, kx: "X25519", answer: ["TLS_AES_256_GCM_SHA384", "-", "same", ln(4)] },
      { v: "TLSv1.2", cipher: "ECDHE-RSA-AES128-GCM-SHA256", alpn: false, ok: true, kx: "X25519", answer: ["ECDHE-RSA-AES128-GCM-SHA256", "-", "same", ln(4)] },
      { v: "TLSv1.2", cipher: "ECDHE-RSA-AES256-GCM-SHA384", alpn: false, ok: true, kx: "X25519", answer: ["ECDHE-RSA-AES256-GCM-SHA384", "-", "same", ln(100_000)] },
      { v: "TLSv1.2", cipher: "ECDHE-RSA-CHACHA20-POLY1305", alpn: false, ok: true, kx: "X25519", answer: ["ECDHE-RSA-CHACHA20-POLY1305", "-", "same", ln(4)] },
      { v: "TLSv1.2", cipher: "ECDHE-ECDSA-AES128-GCM-SHA256", alpn: false, ok: true, kx: "X25519", answer: ["ECDHE-ECDSA-AES128-GCM-SHA256", "-", "same", ln(4)] },
      { v: "TLSv1.2", cipher: "ECDHE-ECDSA-AES256-GCM-SHA384", alpn: false, ok: true, kx: "X25519", answer: ["ECDHE-ECDSA-AES256-GCM-SHA384", "-", "same", ln(4)] },
      { v: "TLSv1.2", cipher: "ECDHE-ECDSA-CHACHA20-POLY1305", alpn: false, ok: true, kx: "X25519", answer: ["ECDHE-ECDSA-CHACHA20-POLY1305", "-", "same", ln(4)] },
      { v: "TLSv1.3", cipher: "TLS_AES_256_GCM_SHA384", alpn: false, ok: true, kx: "secp384r1", answer: ["TLS_AES_256_GCM_SHA384", "-", "same", ln(4)] },
      { v: "TLSv1.3", cipher: "TLS_AES_256_GCM_SHA384", alpn: false, ok: true, kx: "X25519", answer: ["TLS_AES_256_GCM_SHA384", "ossys-client", "same", ln(4)] },
      { v: "TLSv1.2", cipher: "ECDHE-ECDSA-AES128-GCM-SHA256", alpn: false, ok: true, kx: "X25519", answer: ["ECDHE-ECDSA-AES128-GCM-SHA256", "ossys-client", "same", ln(4)] },
      { v: "TLSv1.3", cipher: "TLS_AES_256_GCM_SHA384", alpn: false, ok: true, kx: "X25519", answer: ["TLS_AES_256_GCM_SHA384", "-", "same", ln(4)] },
    ]);
  }, 240_000);

  it("refuses what Node refuses, with Node's codes, and connects anyway with rejectUnauthorized: false", async () => {
    const cases = [
      { port: ports.wrongName }, { port: ports.expired }, { port: ports.unknownCa }, { port: ports.selfSigned },
      { port: ports.h2only, ALPNProtocols: ["http/1.1"] }, { port: ports.rsa, servername: "a.example.test" }, { port: ports.rsa, servername: "a.b.example.test" },
      { port: ports.rsa, host: "127.0.0.1", servername: "" },
      { port: ports.wrongName, rejectUnauthorized: false }, { port: ports.unknownCa, rejectUnauthorized: false }, { port: ports.expired, rejectUnauthorized: false },
    ];
    const run = `
      const tls = require("tls"), fs = require("fs");
      const ca = fs.readFileSync(process.env.CA_FILE || "/home/ca.pem", "utf8");
      (async () => {
        for (const c of input) {
          const r = await new Promise((resolve) => {
            const s = tls.connect({ host: "127.0.0.1", servername: "localhost", ca, ...c }, () => { resolve({ ok: s.authorized, why: s.authorizationError }); s.end(); });
            s.on("error", (e) => resolve({ error: e.code }));
          });
          p(r);
        }
      })();
    `;
    const got = await node("refuse", run, cases);
    // The host's Node, given the same.
    const host: unknown[] = [];
    for (const c of cases) {
      host.push(await new Promise((resolve) => {
        const sock = tls.connect({ host: "127.0.0.1", servername: "localhost", ca: ca.cert, ...c }, () => { resolve({ ok: sock.authorized, why: sock.authorizationError }); sock.end(); });
        sock.on("error", (e: Error & { code?: string }) => resolve({ error: e.code }));
      }));
    }
    expect(got).toEqual(host);
    expect(got.slice(0, 5)).toEqual([
      { error: "ERR_TLS_CERT_ALTNAME_INVALID" }, { error: "CERT_HAS_EXPIRED" }, { error: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }, { error: "DEPTH_ZERO_SELF_SIGNED_CERT" },
      { error: "ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL" },
    ]);
  }, 240_000);

  it("reads certificates as X509Certificate does, and agrees on Diffie-Hellman with the host", async () => {
    const l = leaf({ keyType: "rsa" });
    const dh = hc.getDiffieHellman("modp14");
    dh.generateKeys();
    const custom = hc.createDiffieHellman(hc.getDiffieHellman("modp2").getPrime(), 5);
    custom.generateKeys();
    const [x, d] = await node("x509", `
      const c = require("crypto");
      const x = new c.X509Certificate(input.pem), caX = new c.X509Certificate(input.ca);
      const lo = x.toLegacyObject();
      p({ subject: x.subject, issuer: x.issuer, san: x.subjectAltName, from: x.validFrom, to: x.validTo, fp: x.fingerprint, fp256: x.fingerprint256, serial: x.serialNumber,
        ca: x.ca, caCa: caX.ca, eku: x.keyUsage, host: x.checkHost("localhost"), wild: x.checkHost("a.example.test"), no: x.checkHost("example.test") ?? null, ip: x.checkIP("127.0.0.1"),
        verify: x.verify(caX.publicKey), wrong: x.verify(x.publicKey), issued: x.checkIssued(caX), pem: x.toString() === input.pem,
        legacy: [lo.modulus, lo.bits, lo.exponent, lo.valid_from, lo.serialNumber, lo.subjectaltname, lo.subject.CN, lo.pubkey.toString("base64")] });
      const g = c.getDiffieHellman("modp14"); g.generateKeys();
      const m = c.createDiffieHellman(input.prime, "hex", 5); m.generateKeys();
      p({ pub: g.getPublicKey("hex"), secret: g.computeSecret(input.pub, "hex", "hex"), mpub: m.getPublicKey("hex"), msecret: m.computeSecret(input.mpub, "hex", "hex"), prime: g.getPrime("hex"), err: m.verifyError });
    `, { pem: l.cert, ca: ca.cert, pub: dh.getPublicKey("hex"), prime: custom.getPrime("hex"), mpub: custom.getPublicKey("hex") }) as [Record<string, unknown>, Record<string, string>];
    const hx = new hc.X509Certificate(l.cert), hca = new hc.X509Certificate(ca.cert);
    const hlo = hx.toLegacyObject();
    expect(x).toEqual({
      subject: hx.subject, issuer: hx.issuer, san: hx.subjectAltName, from: hx.validFrom, to: hx.validTo, fp: hx.fingerprint, fp256: hx.fingerprint256, serial: hx.serialNumber,
      ca: false, caCa: true, eku: hx.keyUsage, host: hx.checkHost("localhost"), wild: hx.checkHost("a.example.test"), no: null, ip: "127.0.0.1",
      verify: true, wrong: false, issued: hx.checkIssued(hca), pem: true,
      legacy: [hlo.modulus, hlo.bits, hlo.exponent, hlo.valid_from, hlo.serialNumber, hlo.subjectaltname, (hlo.subject as Record<string, string>).CN, hlo.pubkey!.toString("base64")],
    });
    expect(d.prime).toBe(dh.getPrime("hex"));
    expect(d.secret).toBe(dh.computeSecret(d.pub!, "hex", "hex"));
    expect(d.msecret).toBe(custom.computeSecret(d.mpub!, "hex", "hex"));
    expect(d.err).toBe(custom.verifyError);
  }, 120_000);

  it("sends https over its own TLS when a request gives TLS options and the relay is up", async () => {
    const l = leaf({ keyType: "ec" });
    const srv = https.createServer({ key: l.keyPem, cert: l.cert }, (req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ url: req.url, tls: (req.socket as tls.TLSSocket).getProtocol() })); });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    servers.push(srv);
    const port = (srv.address() as { port: number }).port;
    const got = await node("https", `
      const https = require("https"), fs = require("fs");
      const ca = fs.readFileSync("/home/ca.pem");
      https.get({ host: "127.0.0.1", port: input.port, path: "/a?b=1", servername: "localhost", ca }, (res) => {
        let body = ""; res.setEncoding("utf8"); res.on("data", (d) => body += d);
        res.on("end", () => { p({ status: res.statusCode, body: JSON.parse(body), proto: res.socket.getProtocol(), authorized: res.socket.authorized }); });
      }).on("error", (e) => p({ error: e.code, message: e.message }));
    `, { port });
    expect(got).toEqual([{ status: 200, body: { url: "/a?b=1", tls: "TLSv1.3" }, proto: "TLSv1.3", authorized: true }]);
  }, 120_000);

  it("serves TLS itself: tls.createServer with names and a client certificate, https.createServer for https.get and fetch, http2.createSecureServer", async () => {
    const other = makeCert({ cn: "other.test", issuer: ca, dns: ["other.test"], keyType: "ed25519" });
    const srv = leaf({ keyType: "rsa" });
    await put("home/srv.pem", srv.cert); await put("home/srv.key", srv.keyPem);
    await put("home/other.pem", other.cert); await put("home/other.key", other.keyPem);
    await s.run("*set NODE_EXTRA_CA_CERTS /home/ca.pem");
    const got = await node("serve", `
      const tls = require("tls"), https = require("https"), http2 = require("http2"), fs = require("fs");
      const f = (n) => fs.readFileSync("/home/" + n);
      const ca = f("ca.pem");
      const srv = tls.createServer({ cert: f("srv.pem"), key: f("srv.key"), ALPNProtocols: ["b", "a"], requestCert: true, rejectUnauthorized: false, ca: f("client.pem") }, (s) => {
        s.on("data", (d) => s.end(d.toString().toUpperCase() + " " + s.getProtocol() + " " + s.alpnProtocol + " " + (s.servername || "-") + " " + (s.getPeerCertificate().subject?.CN || "-")));
      });
      srv.addContext("other.test", { cert: f("other.pem"), key: f("other.key") });
      const ask = (o) => new Promise((resolve) => {
        const c = tls.connect({ port: srv.address().port, host: "127.0.0.1", ca, ...o }, () => {
          let t = ""; c.setEncoding("utf8"); c.on("data", (d) => t += d); c.on("end", () => resolve(t + " " + c.getPeerCertificate().subject.CN + " " + c.authorized));
          c.write("hi");
        });
        c.on("error", (e) => resolve("error " + e.code));
      });
      srv.listen(0, async () => {
        p(await ask({ servername: "localhost", ALPNProtocols: ["a", "b"] }));
        p(await ask({ servername: "other.test", maxVersion: "TLSv1.2", cert: f("client.pem"), key: f("client.key") }));
        p(await ask({ servername: "localhost", ca: f("other.pem") }));
        srv.close();
        const hs = https.createServer({ cert: f("srv.pem"), key: f("srv.key") }, (req, res) => res.end(req.method + " " + req.url + " " + req.socket.encrypted + " " + req.socket.alpnProtocol));
        hs.listen(0, "127.0.0.1", async () => {
          const port = hs.address().port;
          p(await new Promise((resolve) => https.get("https://localhost:" + port + "/x?y", (res) => { let b = ""; res.on("data", (d) => b += d); res.on("end", () => resolve(res.statusCode + " " + b)); }).on("error", (e) => resolve("error " + e.message))));
          const r = await fetch("https://127.0.0.1:" + port + "/f", { method: "POST", body: "z" }).catch((e) => ({ status: "error " + (e.cause?.message ?? e.message), text: () => "" }));
          p(r.status + " " + await r.text());
          hs.close();
          const h2 = http2.createSecureServer({ cert: f("srv.pem"), key: f("srv.key"), allowHTTP1: true }, (req, res) => res.end("v" + req.httpVersion + " " + req.url));
          h2.listen(0, () => {
            const port = h2.address().port;
            const session = http2.connect("https://localhost:" + port, { ca });
            const st = session.request({ ":path": "/two" });
            let b = ""; st.setEncoding("utf8"); st.on("data", (d) => b += d);
            st.on("end", () => {
              p(b + " " + session.alpnProtocol);
              session.close();
              https.get({ host: "localhost", port, path: "/one", ca }, (res) => { let t = ""; res.on("data", (d) => t += d); res.on("end", () => { p(t); h2.close(); }); });
            });
          });
        });
      });
    `, {});
    await s.run("*unset NODE_EXTRA_CA_CERTS");
    expect(got).toEqual([
      // (The server's order chooses, as OpenSSL's does; https.get offers no ALPN, as Node's does not.)
      "HI TLSv1.3 b localhost - localhost true",
      "HI TLSv1.2 false other.test ossys-client other.test true",
      "error UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      "200 GET /x?y true false",
      "200 POST /f true false",
      "v2.0 /two h2",
      "v1.1 /one",
    ]);
  }, 180_000);

  it("resumes: an https Agent's second request to the same server, TLS 1.3 and 1.2; not after setTicketKeys", async () => {
    const l = leaf({ keyType: "ec" });
    await put("home/res.pem", l.cert); await put("home/res.key", l.keyPem);
    const got = await node("resume", `
      const https = require("https"), fs = require("fs"), crypto = require("crypto");
      const f = (n) => fs.readFileSync("/home/" + n);
      const one = (o) => new Promise((resolve) => {
        const srv = https.createServer({ cert: f("res.pem"), key: f("res.key"), ...o }, (req, res) => res.end(String(req.socket.isSessionReused())));
        srv.listen(0, "127.0.0.1", async () => {
          const agent = new https.Agent({ keepAlive: false });
          const get = () => new Promise((r) => https.get({ host: "localhost", port: srv.address().port, ca: f("ca.pem"), agent }, (res) => {
            const seen = [res.socket.getProtocol(), res.socket.isSessionReused()];
            let b = ""; res.on("data", (d) => b += d); res.on("end", () => r([...seen, b]));
          }).on("error", (e) => r(["error", e.message])));
          const a = await get(), b = await get();
          const keys = srv.getTicketKeys();
          srv.setTicketKeys(crypto.randomBytes(48));
          const c = await get();
          srv.close();
          resolve([a, b, c, keys.length, Object.keys(agent._sessionCache.map).length]);
        });
      });
      (async () => { p(await one({})); p(await one({ maxVersion: "TLSv1.2" })); })();
    `, {});
    expect(got).toEqual([
      [["TLSv1.3", false, "false"], ["TLSv1.3", true, "true"], ["TLSv1.3", false, "false"], 48, 1],
      [["TLSv1.2", false, "false"], ["TLSv1.2", true, "true"], ["TLSv1.2", false, "false"], 48, 1],
    ]);
  }, 120_000);
});

// The server's engine alone, against the host's OpenSSL as client over a pair of streams: every suite, both versions,
// a retried hello, ALPN, a client certificate, and what OpenSSL says of what is refused.
describe("the Node personality's TLS server engine, against the host's OpenSSL", () => {
  const ca = makeCert({ cn: "Engine CA", ca: true, keyType: "ec", keyUsage: 0x0600 });
  const ids: Record<string, Made> = {
    rsa: makeCert({ cn: "localhost", issuer: ca, dns: ["localhost"], eku: [EKU_SERVER] }),
    ec: makeCert({ cn: "localhost", issuer: ca, dns: ["localhost"], eku: [EKU_SERVER], keyType: "ec" }),
    ed: makeCert({ cn: "localhost", issuer: ca, dns: ["localhost"], eku: [EKU_SERVER], keyType: "ed25519" }),
  };
  const client = makeCert({ cn: "engine-client", issuer: ca, keyType: "ec", eku: [EKU_CLIENT] });
  /** (With `more`: also the host's session, whether it says it was reused, and whether the engine says so.) */
  async function talk(id: Made, server: Partial<ServerOptions>, o: tls.ConnectionOptions, more = false): Promise<Record<string, unknown>> {
    const [a, b] = duplexPair();
    const key = createPrivateKey(id.keyPem);
    let engineError = "";
    const engine: TlsServer = new TlsServer({ minVersion: 0x0303, maxVersion: 0x0304, suites: SUITES, identity: (_n, done) => done({ chain: [id.der], key }), ...server }, {
      send: (bytes) => { a.write(bytes); }, data: (d) => engine.write(new TextEncoder().encode(new TextDecoder().decode(d).toUpperCase())),
      handshake: () => {}, close: () => engine.close(), error: (e) => { engineError = e.message; a.end(); },
    });
    a.on("data", (d: Buffer) => engine.receive(new Uint8Array(d)));
    a.on("error", () => {});
    return new Promise((resolve) => {
      let session: Buffer | undefined;
      const sock = tls.connect({ socket: b, servername: "localhost", ca: ca.cert, ...o }, () => {
        sock.once("data", (d: Buffer) => {
          const extra = more ? { session, reused: sock.isSessionReused(), resumed: engine.resumed } : {};
          resolve({ v: sock.getProtocol(), cipher: sock.getCipher().name, alpn: sock.alpnProtocol, ok: sock.authorized, kx: (sock.getEphemeralKeyInfo() as { name?: string } | null)?.name, reply: d.toString(), peer: engine.peerCerts.length ? JSON.stringify(engine.peerCerts[0]!.subject) : null, sni: engine.servername, ...extra });
          sock.end();
        });
        sock.write("hello");
      });
      sock.on("session", (s: Buffer) => { session = s; });
      sock.on("error", (e: Error & { code?: string }) => resolve({ error: e.code, engine: engineError }));
    });
  }
  it("handshakes with OpenSSL: TLS 1.3 and 1.2, every suite, RSA, ECDSA and Ed25519 keys, a retried hello, ALPN and a client certificate", async () => {
    const got = [
      await talk(ids.rsa!, {}, { ciphers: "TLS_AES_128_GCM_SHA256" }),
      await talk(ids.ec!, {}, { ciphers: "TLS_CHACHA20_POLY1305_SHA256" }),
      await talk(ids.ed!, { groups: [0x0017] }, {}),
      await talk(ids.rsa!, { alpn: (offered) => (offered.includes("h2") ? "h2" : undefined) }, { ALPNProtocols: ["h2", "http/1.1"], ecdhCurve: "P-384" }),
      await talk(ids.ec!, { requestCert: true }, { cert: client.cert, key: client.keyPem }),
      await talk(ids.rsa!, {}, { maxVersion: "TLSv1.2", ciphers: "ECDHE-RSA-AES256-GCM-SHA384" }),
      await talk(ids.rsa!, {}, { maxVersion: "TLSv1.2", ciphers: "ECDHE-RSA-CHACHA20-POLY1305" }),
      await talk(ids.ec!, { requestCert: true }, { maxVersion: "TLSv1.2", ciphers: "ECDHE-ECDSA-AES128-GCM-SHA256", cert: client.cert, key: client.keyPem }),
    ];
    const ok = (v: string, cipher: string, kx: string, extra: Record<string, unknown> = {}) => ({ v, cipher, alpn: false, ok: true, kx, reply: "HELLO", peer: null, sni: "localhost", ...extra });
    expect(got).toEqual([
      ok("TLSv1.3", "TLS_AES_128_GCM_SHA256", "X25519"),
      ok("TLSv1.3", "TLS_CHACHA20_POLY1305_SHA256", "X25519"),
      ok("TLSv1.3", "TLS_AES_256_GCM_SHA384", "prime256v1"),
      ok("TLSv1.3", "TLS_AES_256_GCM_SHA384", "secp384r1", { alpn: "h2" }),
      ok("TLSv1.3", "TLS_AES_256_GCM_SHA384", "X25519", { peer: expect.stringContaining("engine-client") }),
      ok("TLSv1.2", "ECDHE-RSA-AES256-GCM-SHA384", "X25519"),
      ok("TLSv1.2", "ECDHE-RSA-CHACHA20-POLY1305", "X25519"),
      ok("TLSv1.2", "ECDHE-ECDSA-AES128-GCM-SHA256", "X25519", { peer: expect.stringContaining("engine-client") }),
    ]);
  }, 60_000);
  it("refuses as a server should, and OpenSSL hears the alert", async () => {
    const got = [
      await talk(ids.rsa!, { minVersion: 0x0304 }, { maxVersion: "TLSv1.2" }),
      await talk(ids.rsa!, { alpn: () => undefined }, { ALPNProtocols: ["spdy/1"] }),
      await talk(ids.ec!, {}, { maxVersion: "TLSv1.2", ciphers: "ECDHE-RSA-AES128-GCM-SHA256" }),
      await talk(ids.rsa!, { identity: (_n, done) => done(null) }, {}),
    ];
    // (OpenSSL 3 names a handshake failure's alert "SSL/TLS" where older ones said "SSLV3".)
    expect(got.map((g) => String(g.error).replace("SSL/TLS", "SSLV3"))).toEqual(["ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION", "ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE"]);
  }, 60_000);
  it("resumes OpenSSL's sessions: TLS 1.3 and 1.2 tickets, TLS 1.2 session ids looked up later, the client's certificate kept; not under new ticket keys", async () => {
    const keys = { k: new TicketKeys() };
    const store = new Map<string, Uint8Array>();
    const tickets: Partial<ServerOptions> = { tickets: () => keys.k };
    const ids12: Partial<ServerOptions> = { sessions: { store: (id, d) => store.set(Buffer.from(id).toString("hex"), d), lookup: (id, done) => setTimeout(() => done(store.get(Buffer.from(id).toString("hex")) ?? null), 1) } };
    const twice = async (server: Partial<ServerOptions>, o: tls.ConnectionOptions) => {
      const first = await talk(ids.ec!, server, o, true);
      const second = await talk(ids.ec!, server, { ...o, session: first.session as Buffer }, true);
      return [first.v, first.reused, second.reused, second.resumed, second.reply, second.peer !== null];
    };
    const got = [
      await twice(tickets, {}),
      await twice(tickets, { maxVersion: "TLSv1.2" }),
      await twice(ids12, { maxVersion: "TLSv1.2", secureOptions: hc.constants.SSL_OP_NO_TICKET }),
      await twice({ ...tickets, requestCert: true }, { cert: client.cert, key: client.keyPem }),
    ];
    const first = await talk(ids.ec!, tickets, {}, true);
    keys.k = new TicketKeys();
    const later = await talk(ids.ec!, tickets, { session: first.session as Buffer }, true);
    expect(got).toEqual([
      ["TLSv1.3", false, true, true, "HELLO", false],
      ["TLSv1.2", false, true, true, "HELLO", false],
      ["TLSv1.2", false, true, true, "HELLO", false],
      ["TLSv1.3", false, true, true, "HELLO", true],
    ]);
    expect([later.reused, later.resumed, later.reply]).toEqual([false, false, "HELLO"]);
  }, 60_000);
  it("resumes as a client against OpenSSL's server: TLS 1.3 by a ticket's PSK, TLS 1.2 by a ticket and by a session id", async () => {
    const opened: net.Server[] = [];
    const serve = async (o: tls.TlsOptions): Promise<number> => {
      const srv = tls.createServer({ key: ids.rsa!.keyPem, cert: ids.rsa!.cert, ...o }, (sock) => sock.on("data", (d: Buffer) => sock.end(`${d.toString().toUpperCase()} ${sock.isSessionReused()}`)));
      srv.on("tlsClientError", () => {});
      // (Node's server keeps TLS 1.2 session ids only through these.)
      const kept = new Map<string, Buffer>();
      srv.on("newSession", (id: Buffer, data: Buffer, cb: () => void) => { kept.set(id.toString("hex"), data); cb(); });
      srv.on("resumeSession", (id: Buffer, cb: (e: Error | null, d: Buffer | null) => void) => cb(null, kept.get(id.toString("hex")) ?? null));
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      opened.push(srv);
      return (srv.address() as net.AddressInfo).port;
    };
    const dial = (port: number, o: Partial<ClientOptions>) => new Promise<{ v: number; resumed: boolean; reply: string; session: Session | null; peer: number }>((resolve, reject) => {
      const sock = net.connect(port, "127.0.0.1");
      let session: Session | null = null;
      const c: TlsClient = new TlsClient({ servername: "localhost", minVersion: 0x0303, maxVersion: 0x0304, suites: SUITES, ...o }, {
        send: (b) => { sock.write(b); }, handshake: () => c.write(new TextEncoder().encode("again")), close: () => {}, error: reject, session: (s) => { session = s; },
        data: (d) => { resolve({ v: c.version, resumed: c.resumed, reply: new TextDecoder().decode(d), session, peer: c.peerCerts.length }); sock.end(); },
      });
      sock.on("connect", () => c.start());
      sock.on("data", (d: Buffer) => c.receive(new Uint8Array(d)));
      sock.on("error", reject);
    });
    try {
      const got: unknown[] = [];
      for (const o of [{}, { maxVersion: "TLSv1.2" as const }, { maxVersion: "TLSv1.2" as const, secureOptions: hc.constants.SSL_OP_NO_TICKET }]) {
        const port = await serve(o);
        const first = await dial(port, {});
        const second = await dial(port, { session: first.session });
        got.push([first.v, first.reply, !!first.session, second.resumed, second.reply, second.peer]);
      }
      expect(got).toEqual([
        [0x0304, "AGAIN false", true, true, "AGAIN true", 1],
        [0x0303, "AGAIN false", true, true, "AGAIN true", 1],
        [0x0303, "AGAIN false", true, true, "AGAIN true", 1],
      ]);
    } finally { for (const srv of opened) srv.close(); }
  }, 60_000);
});
