// crypto, zlib and streams of the Node personality on the whole stack in Node, checked against the
// host's own Node: digests, keys and signatures made on one side and used on the other, gzip, deflate and Brotli
// made by the host and read in OSSys and the reverse, and the newer stream helpers.
import * as hc from "node:crypto";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as hz from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "../../abi/src/index.ts";
import { bootStack, type Stack } from "../../personalities/test/stack.ts";
import { NODE_STUB } from "../src/stub.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const ready = existsSync(new URL("bin/bash", out));
const dir = mkdtempSync(join(tmpdir(), "ossys-node-data-"));
writeFileSync(join(dir, "node.wasm"), NODE_STUB);

let s: Stack;
async function put(path: string, data: string | Uint8Array): Promise<void> {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) await s.root.createDirAtAsync(parts.slice(0, i).join("/"), 0o755);
  const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(`open ${path}: ${f.error}`);
  await f.value.writeAsync(typeof data === "string" ? new TextEncoder().encode(data) : data);
  await f.value.dropAsync();
}
async function get(path: string): Promise<Buffer> {
  const r = await s.root.openAtAsync(path, FsOpenFlags.read, 0);
  if (!r.ok) throw new Error(`${path}: ${r.error}`);
  const parts: Uint8Array[] = [];
  for (;;) { const b = await r.value.readAsync(1 << 20); if (!b.ok || b.value.length === 0) break; parts.push(b.value); }
  await r.value.dropAsync();
  return Buffer.concat(parts);
}
/** Runs a script under /usr/bin/node; what it prints, as the lines of JSON it printed. */
async function node(name: string, script: string, timeout = 60_000): Promise<unknown[]> {
  await put(`home/${name}.js`, script);
  const text = await s.run(`/usr/bin/node /home/${name}.js`, timeout);
  try { return text.trim().split("\n").map((l) => JSON.parse(l) as unknown); } catch { throw new Error(`${name} printed:\n${text}`); }
}

describe.skipIf(!ready)("crypto, zlib and streams of the Node personality", () => {
  beforeAll(async () => {
    s = await bootStack({ "usr/bin/node": pathToFileURL(join(dir, "node.wasm")), "bin/bash": new URL("bin/bash", out) });
    await s.run("*set NO_COLOR 1");
  }, 60_000);

  it("crypto: digests, HMAC, key derivation and ciphers as the host's", async () => {
    const got = await node("c1", `
      const c = require("crypto"), p = (x) => console.log(JSON.stringify(x));
      const data = Buffer.from("The quick brown fox ".repeat(50));
      p(["md5", "sha1", "sha256", "sha384", "sha512", "sha512-256", "sha3-256"].map((a) => c.createHash(a).update(data).digest("hex")));
      p([c.createHash("shake256", { outputLength: 40 }).update(data).digest("base64"), c.hash("sha1", "abc"), c.createHmac("sha256", "key").update(data).digest("base64url")]);
      p([c.pbkdf2Sync("pw", "salt", 1000, 40, "sha512").toString("hex"), c.scryptSync("pw", "salt", 32, { N: 1024 }).toString("hex"), Buffer.from(c.hkdfSync("sha256", "ikm", "salt", "info", 42)).toString("hex")]);
      const key = Buffer.alloc(32, 7), iv = Buffer.alloc(16, 9);
      const e = c.createCipheriv("aes-256-cbc", key, iv), enc = Buffer.concat([e.update(data), e.final()]);
      const g = c.createCipheriv("aes-128-gcm", key.subarray(0, 16), iv.subarray(0, 12)); g.setAAD(Buffer.from("aad"));
      const genc = Buffer.concat([g.update(data), g.final()]);
      const d = c.createDecipheriv("aes-256-cbc", key, iv);
      p([enc.toString("base64"), genc.toString("hex").slice(0, 64), g.getAuthTag().toString("hex"), Buffer.concat([d.update(enc), d.final()]).equals(data)]);
      let bad; try { const x = c.createDecipheriv("aes-256-cbc", key, iv); x.update(enc.subarray(0, 32)); x.update(Buffer.alloc(16)); x.final(); } catch (err) { bad = err.code; }
      p([bad, c.timingSafeEqual(Buffer.from("ab"), Buffer.from("ab")), c.randomBytes(8).length, /^[0-9a-f-]{36}$/.test(c.randomUUID()), c.getHashes().includes("sha256")]);
      c.pbkdf2("pw", "salt", 10, 16, "sha256", (err, k) => p(["async", k.toString("hex")]));
    `);
    const h = (a: string) => hc.createHash(a).update(Buffer.from("The quick brown fox ".repeat(50))).digest("hex");
    const data = Buffer.from("The quick brown fox ".repeat(50));
    expect(got[0]).toEqual(["md5", "sha1", "sha256", "sha384", "sha512", "sha512-256", "sha3-256"].map(h));
    expect(got[1]).toEqual([hc.createHash("shake256", { outputLength: 40 }).update(data).digest("base64"), hc.hash("sha1", "abc"), hc.createHmac("sha256", "key").update(data).digest("base64url")]);
    expect(got[2]).toEqual([hc.pbkdf2Sync("pw", "salt", 1000, 40, "sha512").toString("hex"), hc.scryptSync("pw", "salt", 32, { N: 1024 }).toString("hex"), Buffer.from(hc.hkdfSync("sha256", "ikm", "salt", "info", 42)).toString("hex")]);
    const key = Buffer.alloc(32, 7), iv = Buffer.alloc(16, 9);
    const e = hc.createCipheriv("aes-256-cbc", key, iv), g = hc.createCipheriv("aes-128-gcm", key.subarray(0, 16), iv.subarray(0, 12));
    g.setAAD(Buffer.from("aad"));
    const genc = Buffer.concat([g.update(data), g.final()]);
    expect(got[3]).toEqual([Buffer.concat([e.update(data), e.final()]).toString("base64"), genc.toString("hex").slice(0, 64), g.getAuthTag().toString("hex"), true]);
    expect(got[4]).toEqual(["ERR_OSSL_BAD_DECRYPT", true, 8, true, true]);
    expect(got[5]).toEqual(["async", hc.pbkdf2Sync("pw", "salt", 10, 16, "sha256").toString("hex")]);
  }, 90_000);

  it("crypto: keys and signatures made in OSSys are the host's to use, and the reverse", async () => {
    const ed = hc.generateKeyPairSync("ed25519"), ec = hc.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = (k: hc.KeyObject) => k.export({ type: "pkcs8", format: "pem" }) as string;
    const msg = "a message to sign";
    await put("home/keys.json", JSON.stringify({ ed: pem(ed.privateKey), ec: pem(ec.privateKey), edSig: hc.sign(null, Buffer.from(msg), ed.privateKey).toString("base64"), ecSig: hc.sign("sha256", Buffer.from(msg), ec.privateKey).toString("base64") }));
    const got = await node("c2", `
      const c = require("crypto"), p = (x) => console.log(JSON.stringify(x));
      const k = JSON.parse(require("fs").readFileSync("/home/keys.json", "utf8")), msg = Buffer.from(${JSON.stringify(msg)});
      const ed = c.createPrivateKey(k.ed), ec = c.createPrivateKey(k.ec);
      p([ed.asymmetricKeyType, ec.asymmetricKeyDetails.namedCurve, c.createPublicKey(ed).export({ type: "spki", format: "pem" }), c.createPublicKey(ec).export({ format: "jwk" })]);
      p([c.verify(null, msg, c.createPublicKey(ed), Buffer.from(k.edSig, "base64")), c.verify("sha256", msg, ec, Buffer.from(k.ecSig, "base64")), c.verify("sha256", Buffer.from("other"), ec, Buffer.from(k.ecSig, "base64"))]);
      p([c.sign(null, msg, ed).toString("base64"), c.createSign("SHA256").update(msg).sign(ec, "base64")]);
      const rsa = c.generateKeyPairSync("rsa", { modulusLength: 1024, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
      p([rsa.privateKey, rsa.publicKey, c.sign("sha256", msg, rsa.privateKey).toString("base64"), c.publicEncrypt(rsa.publicKey, msg).toString("base64")]);
      const x = c.generateKeyPairSync("x25519"), shared = c.diffieHellman({ privateKey: x.privateKey, publicKey: c.createPublicKey(x.publicKey) });
      p([shared.length, x.publicKey.export({ format: "jwk" }).crv]);
    `);
    expect(got[0]).toEqual(["ed25519", "prime256v1", ed.publicKey.export({ type: "spki", format: "pem" }), ec.publicKey.export({ format: "jwk" })]);
    expect(got[1]).toEqual([true, true, false]);
    const [edSig, ecSig] = got[2] as [string, string];
    expect(Buffer.from(edSig, "base64").equals(hc.sign(null, Buffer.from(msg), ed.privateKey))).toBe(true); // Ed25519 is deterministic
    expect(hc.verify("sha256", Buffer.from(msg), ec.publicKey, Buffer.from(ecSig, "base64"))).toBe(true);
    const [rsaPriv, rsaPub, rsaSig, rsaCt] = got[3] as [string, string, string, string];
    expect(hc.createPublicKey(rsaPriv).export({ type: "spki", format: "pem" })).toBe(rsaPub);
    expect(hc.verify("sha256", Buffer.from(msg), rsaPub, Buffer.from(rsaSig, "base64"))).toBe(true);
    expect(hc.privateDecrypt(rsaPriv, Buffer.from(rsaCt, "base64")).toString()).toBe(msg);
    expect(got[4]).toEqual([32, "X25519"]);
  }, 120_000);

  it("zlib: the host's gzip, deflate and Brotli read in OSSys, and OSSys's read by the host", async () => {
    const text = Buffer.from(Array.from({ length: 4000 }, (_, i) => `line ${i}: the quick brown fox jumps over the lazy dog\n`).join(""));
    await put("home/z/text.gz", hz.gzipSync(text));
    await put("home/z/text.br", hz.brotliCompressSync(text));
    await put("home/z/text.zz", hz.deflateSync(text, { level: 9 }));
    const got = await node("z1", `
      const z = require("zlib"), fs = require("fs"), c = require("crypto"), { pipeline } = require("stream/promises"), p = (x) => console.log(JSON.stringify(x));
      const sha = (b) => c.createHash("sha256").update(b).digest("hex");
      const text = z.gunzipSync(fs.readFileSync("/home/z/text.gz"));
      p([sha(text), sha(z.brotliDecompressSync(fs.readFileSync("/home/z/text.br"))), sha(z.inflateSync(fs.readFileSync("/home/z/text.zz"))), z.crc32(text)]);
      fs.writeFileSync("/home/z/ours.gz", z.gzipSync(text, { level: 6 }));
      fs.writeFileSync("/home/z/ours.raw", z.deflateRawSync(text));
      fs.writeFileSync("/home/z/ours.br", z.brotliCompressSync(text));
      let err; try { z.gunzipSync(fs.readFileSync("/home/z/text.gz").subarray(0, 100)); } catch (e) { err = [e.code, e.message]; }
      p(err);
      (async () => {
        const h = c.createHash("sha256");
        await pipeline(fs.createReadStream("/home/z/text.gz", { highWaterMark: 333 }), z.createGunzip(), h);
        await pipeline(fs.createReadStream("/home/z/text.zz"), z.createInflate(), z.createGzip(), fs.createWriteStream("/home/z/restream.gz"));
        z.deflate("callback", (e, b) => p([h.digest("hex"), z.inflateSync(b).toString()]));
      })();
    `);
    const sha = hc.createHash("sha256").update(text).digest("hex");
    expect(got[0]).toEqual([sha, sha, sha, hz.crc32(text)]);
    expect(got[1]).toEqual(["Z_BUF_ERROR", "unexpected end of file"]);
    expect(got[2]).toEqual([sha, "callback"]);
    expect(hz.gunzipSync(await get("home/z/ours.gz")).equals(text)).toBe(true);
    expect(hz.inflateRawSync(await get("home/z/ours.raw")).equals(text)).toBe(true);
    expect(hz.brotliDecompressSync(await get("home/z/ours.br")).equals(text)).toBe(true);
    expect(hz.gunzipSync(await get("home/z/restream.gz")).equals(text)).toBe(true);
    // The deflate is as small as zlib's, near enough.
    expect((await get("home/z/ours.gz")).length).toBeLessThan(hz.gzipSync(text).length * 1.05);
  }, 90_000);

  it("streams: the operators, compose, web streams and Duplex.from", async () => {
    const got = await node("s1", `
      const { Readable, Writable, Duplex, compose, Transform } = require("stream"), p = (x) => console.log(JSON.stringify(x));
      (async () => {
        const nums = () => Readable.from([1, 2, 3, 4, 5, 6]);
        p([await nums().map(async (x) => x * 10, { concurrency: 2 }).filter((x) => x > 20).toArray(), await nums().reduce((a, b) => a + b, 0), await nums().drop(1).take(2).toArray(), await nums().some((x) => x > 5)]);
        const c = compose(new Transform({ transform(ch, e, cb) { cb(null, String(ch).toUpperCase()); } }), async function* (src) { for await (const x of src) yield "<" + x + ">"; });
        c.end("ab");
        p(await c.toArray());
        const web = Readable.toWeb(Readable.from(["x", "y"]));
        const back = [];
        for await (const v of Readable.fromWeb(web, { objectMode: true })) back.push(v);
        const sink = [];
        const w = Writable.fromWeb(new WritableStream({ write(ch) { sink.push(String(ch)); } }), { objectMode: true });
        w.end("z", async () => p([back, sink, await Duplex.from(["p", "q"]).toArray()]));
      })();
    `);
    expect(got).toEqual([[[30, 40, 50, 60], 21, [2, 3], true], ["<AB>"], [["x", "y"], ["z"], ["p", "q"]]]);
  }, 60_000);
});
