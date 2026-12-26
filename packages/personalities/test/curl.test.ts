// End to end: curl (toolchains/ports/curl, with Mbed TLS) and Python's ssl (with the openssl
// port) against loopback HTTPS servers made in this test, through the real network relay
// (tools/ossys-netd). Skipped if the helper, openssl or the curl port is not there.
//
// The certificates are made with the host's openssl: a throwaway CA, and server certificates
// signed by it that are good, for another host name, or expired. TLS verification must really
// be on: a server the program was not told to trust fails with curl's exit status 60.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttps } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { ETC, helper, nodeNet, startHelper } from "./net-helpers.ts";
import { pythonBuilt, pythonFiles } from "./python-port.ts";
import { bootStack, type Stack } from "./stack.ts";

const ports = new URL("../../../.cache/ports/out/", import.meta.url);
const hasOpenssl = (() => { try { execFileSync("openssl", ["version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const ready = existsSync(helper) && existsSync(new URL("bin/curl", ports)) && existsSync(new URL("etc/ssl/certs/ca-certificates.crt", ports)) && hasOpenssl;

const BIG = randomBytes(6 * 1024 * 1024 + 123);
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** A throwaway CA and the server certificates it signs, in `dir`. */
function makeCertificates(dir: string): void {
  const run = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=ossys test CA", "-days", "30",
    "-keyout", "ca.key", "-out", "ca.pem", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign");
  writeFileSync(join(dir, "index.txt"), "");
  writeFileSync(join(dir, "serial"), "1000\n");
  writeFileSync(join(dir, "ca.cnf"), `[ca]\ndefault_ca=c\n[c]\ndatabase=index.txt\nnew_certs_dir=.\nserial=serial\ndefault_md=sha256\npolicy=p\nunique_subject=no\ncopy_extensions=none\n[p]\ncommonName=supplied\n`);
  /** A key (`ec` or `rsa`) and a certificate for `name` (a DNS name; 127.0.0.1 is always there too), valid between the dates. */
  const server = (file: string, kind: "ec" | "rsa", name: string, start: string, end: string) => {
    const key = kind === "ec" ? ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"] : ["-newkey", "rsa:2048"];
    run("req", "-new", ...key, "-nodes", "-subj", `/CN=${name}`, "-keyout", `${file}.key`, "-out", `${file}.csr`);
    writeFileSync(join(dir, `${file}.ext`), `subjectAltName=DNS:${name},IP:127.0.0.1\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`);
    run("ca", "-batch", "-config", "ca.cnf", "-cert", "ca.pem", "-keyfile", "ca.key", "-in", `${file}.csr`, "-out", `${file}.pem`,
      "-startdate", start, "-enddate", end, "-extfile", `${file}.ext`, "-notext");
  };
  const now = new Date();
  const stamp = (d: Date) => d.toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z";
  const day = 86400_000;
  const from = stamp(new Date(now.getTime() - day)), to = stamp(new Date(now.getTime() + 7 * day));
  server("good", "ec", "localhost", from, to);
  server("rsa", "rsa", "localhost", from, to);
  server("wrong", "ec", "wrong.example", from, to);
  server("expired", "ec", "localhost", stamp(new Date(now.getTime() - 30 * day)), stamp(new Date(now.getTime() - 2 * day)));
}

type Handler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;

describe.skipIf(!ready)("curl against loopback HTTPS servers (through the real ossys-netd helper)", () => {
  let s: Stack;
  let dir = "";
  let netd: Awaited<ReturnType<typeof startHelper>> = null;
  const servers: Server[] = [];
  const ports_: Record<string, number> = {};
  const clientRandoms: string[] = [];
  let httpPort = 0;

  const handler: Handler = (req, res, body) => {
    const url = new URL(req.url ?? "/", "http://x");
    const proto = (req.socket as unknown as { getProtocol?: () => string }).getProtocol?.() ?? "plain";
    if (url.pathname === "/big") { res.writeHead(200, { "content-type": "application/octet-stream" }); res.end(BIG); return; }
    if (url.pathname === "/upload") { res.writeHead(200); res.end(`${body.length} ${sha256(body)}\n`); return; }
    if (url.pathname === "/redirect") { res.writeHead(302, { location: "/final" }); res.end("moved"); return; }
    if (url.pathname === "/gz") {
      const text = "compressible ".repeat(5000);
      if (String(req.headers["accept-encoding"] ?? "").includes("gzip")) { res.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" }); res.end(gzipSync(text)); }
      else { res.writeHead(200, { "content-type": "text/plain" }); res.end(text); }
      return;
    }
    res.writeHead(200, { "content-type": "text/plain", "x-test": "yes" });
    res.end(`hello ${proto} ${url.pathname}\n`);
  };
  const collect = (inner: Handler) => (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => inner(req, res, Buffer.concat(chunks)));
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ossys-curl-"));
    makeCertificates(dir);
    const listen = async (name: string, server: Server) => {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      ports_[name] = (server.address() as { port: number }).port;
      servers.push(server);
    };
    for (const name of ["good", "rsa", "wrong", "expired"]) {
      const https = createHttps({ key: readFileSync(join(dir, `${name}.key`)), cert: readFileSync(join(dir, `${name}.pem`)) }, collect(handler));
      https.on("tlsClientError", () => {});
      // Every handshake's secrets are logged with the client's random (NSS key log format): the second word.
      https.on("keylog", (line: Buffer) => { if (name === "good") clientRandoms.push(String(line).split(" ")[1]!); });
      await listen(name, https);
    }
    const http = createHttp(collect(handler));
    await listen("http", http);
    httpPort = ports_.http!;

    netd = await startHelper("curl-test-token-0123456789");
    if (!netd) throw new Error("tools/ossys-netd is not there");
    const files: Record<string, URL> = { ...ETC, "tmp/ca.pem": pathToFileURL(join(dir, "ca.pem")) };
    for (const name of ["bash", "sh", "grep"]) files[`bin/${name}`] = new URL(`bin/${name}`, ports);
    for (const name of readFileSync(new URL("coreutils.names", ports), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", ports);
    files["bin/curl"] = new URL("bin/curl", ports);
    files["etc/ssl/certs/ca-certificates.crt"] = new URL("etc/ssl/certs/ca-certificates.crt", ports);
    if (pythonBuilt) pythonFiles(files);
    s = await bootStack(files, {
      net: nodeNet(),
      options: [["network.mode", "Relay only"], ["network.relay", `ws://127.0.0.1:${netd.port}/ossys-net/1`], ["network.token", "curl-test-token-0123456789"]],
    });
  }, 300_000);

  afterAll(async () => {
    netd?.child.kill();
    for (const server of servers) { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function bash(script: string, timeout = 120_000): Promise<string> {
    const f = await s.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`${script}\n`));
    await f.value.dropAsync();
    return s.run("/bin/bash /tmp/script.sh", timeout);
  }
  const url = (name: string, path = "/") => `https://localhost:${ports_[name]}${path}`;

  it("fetches over TLS 1.3 with the test CA", async () => {
    expect(await bash(`curl -sS --cacert /tmp/ca.pem ${url("good")}; echo status=$?`)).toBe("hello TLSv1.3 /\nstatus=0\n");
  }, 120_000);

  it("fetches over TLS 1.2 when forced, and with an RSA certificate", async () => {
    expect(await bash(`curl -sS --cacert /tmp/ca.pem --tlsv1.2 --tls-max 1.2 ${url("good")}; echo status=$?`)).toBe("hello TLSv1.2 /\nstatus=0\n");
    expect(await bash(`curl -sS --cacert /tmp/ca.pem ${url("rsa")}; curl -sS --cacert /tmp/ca.pem --tls-max 1.2 ${url("rsa")}; echo status=$?`)).toBe("hello TLSv1.3 /\nhello TLSv1.2 /\nstatus=0\n");
  }, 120_000);

  it("takes its randomness from the system: two handshakes have different client randoms", async () => {
    clientRandoms.length = 0;
    await bash(`curl -sS --cacert /tmp/ca.pem ${url("good", "/a")}; curl -sS --cacert /tmp/ca.pem ${url("good", "/b")}; curl -sS --cacert /tmp/ca.pem --tls-max 1.2 ${url("good", "/c")}`);
    const randoms = new Set(clientRandoms);
    expect(randoms.size).toBe(3);
    for (const r of randoms) { expect(r).toMatch(/^[0-9a-f]{64}$/); expect(r).not.toMatch(/^0+$/); }
  }, 120_000);

  it("fails certificate verification (exit 60) without the test CA, for another host name, and for an expired certificate", async () => {
    const out = await bash(`curl -sS ${url("good")} 2>/tmp/err; echo status=$?; cat /tmp/err`);
    expect(out).toMatch(/^status=60\ncurl: \(60\) /);
    expect(out).toMatch(/mbedTLS: The certificate is not correctly signed by the trusted CA/);
    expect(await bash(`curl -sS --cacert /tmp/ca.pem ${url("wrong")} 2>/dev/null; echo status=$?`)).toBe("status=60\n");
    // (A good CA and host name, but a certificate that ended two days ago: the system clock decides.)
    expect(await bash(`curl -sS --cacert /tmp/ca.pem ${url("expired")} 2>/dev/null; echo status=$?`)).toBe("status=60\n");
    expect(await bash(`curl -sS --cacert /tmp/ca.pem ${url("expired")} 2>&1 >/dev/null`)).toMatch(/expired/i);
  }, 180_000);

  it("-k skips verification; plain http works; the default CA path is the bundle in /etc/ssl", async () => {
    expect(await bash(`curl -sSk ${url("good")}; echo status=$?`)).toBe("hello TLSv1.3 /\nstatus=0\n");
    expect(await bash(`curl -sS http://localhost:${httpPort}/plain; echo status=$?`)).toBe("hello plain /plain\nstatus=0\n");
    expect(await bash(`curl -V | head -1; curl -V | grep -i '^Protocols:'; curl -V | grep -i '^Features:'`)).toMatch(/^curl 8\.23\.0 .*mbedTLS\/3\.6\.8.*zlib\/.*\nProtocols: file http https\nFeatures: .*\bSSL\b/);
    // (The default CA file is compiled in; the internet test below shows that it works.)
    expect(await bash(`grep -c -a /etc/ssl/certs/ca-certificates.crt /bin/curl`)).toBe("1\n");
  }, 120_000);

  it("shows headers with -I, follows redirects with -L, and decodes gzip with --compressed", async () => {
    // (curl colours header names when it writes to a terminal.)
    const head = (await bash(`curl -sSI --cacert /tmp/ca.pem ${url("good")}`)).replace(new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g"), "");
    expect(head).toMatch(/^HTTP\/1\.1 200 OK\r?\n/);
    expect(head.toLowerCase()).toContain("x-test: yes");
    expect(await bash(`curl -sS --cacert /tmp/ca.pem ${url("good", "/redirect")}; echo; curl -sSL --cacert /tmp/ca.pem ${url("good", "/redirect")}`)).toBe("moved\nhello TLSv1.3 /final\n");
    const text = "compressible ".repeat(5000);
    expect(await bash(`curl -sS --cacert /tmp/ca.pem --compressed ${url("good", "/gz")} | wc -c; curl -sS --cacert /tmp/ca.pem --compressed ${url("good", "/gz")} -o /tmp/gz.txt; head -c 26 /tmp/gz.txt; echo; curl -sS --cacert /tmp/ca.pem ${url("good", "/gz")} | wc -c`))
      .toBe(`${text.length}\ncompressible compressible \n${text.length}\n`);
  }, 120_000);

  it.skipIf(!pythonBuilt)("Python: ssl verifies with the test CA over TLS 1.3 and 1.2, refuses what it should, and hashlib is OpenSSL's", async () => {
    const f = await s.root.openAtAsync("tmp/ssltest.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`
import hashlib, http.client, os, secrets, ssl, urllib.request
print(ssl.OPENSSL_VERSION.split()[:2], ssl.get_default_verify_paths().openssl_cafile)
ctx = ssl.create_default_context(cafile="/tmp/ca.pem")
print(urllib.request.urlopen("${url("good", "/a")}", context=ctx).read().decode().strip())
old = ssl.create_default_context(cafile="/tmp/ca.pem")
old.maximum_version = ssl.TLSVersion.TLSv1_2
print(urllib.request.urlopen("${url("rsa", "/b")}", context=old).read().decode().strip())
c = http.client.HTTPSConnection("localhost", ${ports_.good}, context=ctx)
c.request("GET", "/redirect")
r = c.getresponse()
print(r.status, r.getheader("location"), c.sock.version(), c.sock.cipher()[0])
for name, context in (("wrong", ctx), ("expired", ctx), ("good", ssl.create_default_context())):
    try:
        urllib.request.urlopen(f"https://localhost:{dict(wrong=${ports_.wrong}, expired=${ports_.expired}, good=${ports_.good})[name]}/", context=context)
    except urllib.error.URLError as e:
        print(name, type(e.reason).__name__, e.reason.verify_message)
print(sorted({"sha3_256", "blake2b", "shake_128", "sha512_256"} & hashlib.algorithms_available), hashlib.sha256.__name__)
print(hashlib.sha3_256(b"abc").hexdigest()[:16], hashlib.pbkdf2_hmac("sha256", b"password", b"salt", 1).hex()[:16])
print(hashlib.scrypt(b"", salt=b"", n=16, r=1, p=1, dklen=8).hex())
print(len(os.urandom(32)), os.urandom(16) != os.urandom(16), len(secrets.token_hex(8)))
`));
    await f.value.dropAsync();
    expect(await s.run("/bin/python /tmp/ssltest.py", 120_000)).toBe([
      "['OpenSSL', '3.5.9'] /etc/ssl/cert.pem",
      "hello TLSv1.3 /a",
      "hello TLSv1.2 /b",
      "302 /final TLSv1.3 TLS_AES_256_GCM_SHA384",
      "wrong SSLCertVerificationError Hostname mismatch, certificate is not valid for 'localhost'.",
      "expired SSLCertVerificationError certificate has expired",
      "good SSLCertVerificationError unable to get local issuer certificate",
      "['blake2b', 'sha3_256', 'sha512_256', 'shake_128'] openssl_sha256",
      "3a985da74fe225b2 120fb6cffcf8b32c",
      "77d6576238657b20",
      "32 True 16",
      "",
    ].join("\n"));
  }, 180_000);

  it("downloads several MB intact, and uploads a few hundred KiB", async () => {
    const out = await bash(`curl -sS --cacert /tmp/ca.pem -o /tmp/big.bin ${url("good", "/big")}; echo status=$?; wc -c < /tmp/big.bin; sha256sum /tmp/big.bin | cut -d' ' -f1`, 280_000);
    expect(out).toBe(`status=0\n${BIG.length}\n${sha256(BIG)}\n`);
    const up = await bash(`head -c 409611 /dev/urandom > /tmp/up.bin; sha256sum /tmp/up.bin | cut -d' ' -f1; curl -sS --cacert /tmp/ca.pem --data-binary @/tmp/up.bin -H 'content-type: application/octet-stream' ${url("good", "/upload")}`, 280_000);
    const [hash, reply] = up.trim().split("\n");
    expect(reply).toBe(`409611 ${hash}`);
  }, 600_000);

  it("fetches held to a confined personality's reach, as an emulator's add-on is fetched", async () => {
    // bash marked as a confined personality's program, whose reach is an emulator's that fetches with curl or wget.
    const put = async (path: string, bytes: Uint8Array, mode = 0o644) => {
      await s.root.createDirAtAsync(path.slice(0, path.lastIndexOf("/")), 0o755);
      const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, mode);
      if (!f.ok) throw new Error(f.error);
      await f.value.writeAsync(bytes);
      await f.value.dropAsync();
    };
    const enc = new TextEncoder(), section = enc.encode("\x0dossys.confinetst");
    await s.root.createDirAtAsync("usr/lib", 0o755);
    await put("bin/cbash", Uint8Array.from([...readFileSync(new URL("bin/bash", ports)), 0, section.length, ...section]), 0o755);
    await put("usr/lib/personalities/tst.json", enc.encode(JSON.stringify({
      name: "tst", title: "Test programs", version: "0.1.0", kind: "confined", launch: ["/bin/cbash"], recognise: [{ suffix: [",zzz"] }],
      reach: {
        interfaces: ["ossys:kernel/process", "ossys:desktop/wimp", "ossys:audio/output", "ossys:net/local", "ossys:kernel/modules", "ossys:system/personalities"],
        files: { "/home": "rw", "/tmp": "rw", "/usr/lib/tst": "ro", "/apps": "ro" },
        starts: ["/bin/curl", "/bin/wget", "/bin/cbash"], commands: ["iconsprites"], network: true, clipboard: true, print: false,
      },
    })));
    s.host.display.options = [...(s.host.display.options ?? []), ["personalities.confined", "tst"]];
    expect(await bash(`/bin/cbash -c 'curl -sS --cacert /tmp/ca.pem -o /home/got ${url("good", "/addon")}; echo status=$?; read -r < /etc/ssl/certs/ca-certificates.crt && echo bundle; /bin/cat /home/got; echo $?' 2>&1`))
      .toBe("status=0\nbundle\n/bin/cbash: line 1: /bin/cat: No such file or directory\n127\n");
    expect(await bash("cat /home/got")).toBe("hello TLSv1.3 /addon\n");
  }, 120_000);
});

// The real internet, and the CA bundle that ships in the image. Skipped (not failed) with no way out.
async function online(): Promise<boolean> {
  try { return (await fetch("https://pypi.org/pypi/pip/json", { method: "HEAD", signal: AbortSignal.timeout(8000) })).ok; } catch { return false; }
}
const internet = ready && (await online());

describe.skipIf(!ready || !internet)("[internet] curl with the shipped CA bundle (skipped when the network is unreachable)", () => {
  it("https://pypi.org/pypi/pip/json", async () => {
    const netdLocal = await startHelper("curl-net-token-0123456789");
    if (!netdLocal) throw new Error("no helper");
    try {
      const files: Record<string, URL> = { ...ETC };
      for (const name of ["bash", "sh"]) files[`bin/${name}`] = new URL(`bin/${name}`, ports);
      for (const name of readFileSync(new URL("coreutils.names", ports), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", ports);
      files["bin/curl"] = new URL("bin/curl", ports);
      files["etc/ssl/certs/ca-certificates.crt"] = new URL("etc/ssl/certs/ca-certificates.crt", ports);
      const s = await bootStack(files, {
        net: nodeNet(),
        options: [["network.mode", "Relay only"], ["network.relay", `ws://127.0.0.1:${netdLocal.port}/ossys-net/1`], ["network.token", "curl-net-token-0123456789"]],
      });
      const f = await s.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create, 0o644);
      if (!f.ok) throw new Error(f.error);
      await f.value.writeAsync(new TextEncoder().encode("curl -sS -o /tmp/pip.json https://pypi.org/pypi/pip/json; s=$?; head -c 100 /tmp/pip.json; echo; echo status=$s\n"));
      await f.value.dropAsync();
      const out = await s.run("/bin/bash /tmp/script.sh", 120_000);
      console.log(out);
      expect(out).toMatch(/^\{"info":\{/);
    } finally {
      netdLocal.child.kill();
    }
  }, 180_000);
});
