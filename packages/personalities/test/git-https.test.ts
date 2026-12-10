// git clone, fetch and push over https (git-remote-https, libcurl and mbedTLS from the ports),
// through the real network relay, to a loopback https server with a throwaway CA. The server is
// Node's https, which runs this machine's `git http-backend` as a CGI (smart HTTP).
// Skipped if the helper, openssl, native git or the https build of the git port is not there.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { gitFiles } from "./git-helpers.ts";
import { ETC, helper, nodeNet, startHelper } from "./net-helpers.ts";
import { bootStack, type Stack } from "./stack.ts";

const ports = new URL("../../../.cache/ports/out/", import.meta.url);
const has = (cmd: string, arg: string) => { try { execFileSync(cmd, [arg], { stdio: "ignore" }); return true; } catch { return false; } };
const backend = ["/usr/lib/git-core/git-http-backend", "/usr/libexec/git-core/git-http-backend"].find(existsSync);
const ready = existsSync(helper) && existsSync(new URL("bin/git-remote-https", ports)) && existsSync(new URL("etc/ssl/certs/ca-certificates.crt", ports)) && has("git", "--version") && has("openssl", "version") && !!backend;

describe.skipIf(!ready)("git over https through the relay", () => {
  let s: Stack;
  let dir = "";
  let server: Server | undefined;
  let netd: Awaited<ReturnType<typeof startHelper>> = null;
  let port = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ossys-git-https-"));
    const run = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
    run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=ossys test CA", "-days", "3",
      "-keyout", "ca.key", "-out", "ca.pem", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign");
    run("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=localhost", "-keyout", "srv.key", "-out", "srv.csr");
    writeFileSync(join(dir, "srv.ext"), "subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n");
    run("x509", "-req", "-in", "srv.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "srv.pem", "-days", "2", "-extfile", "srv.ext");

    // A bare repository with a little history.
    const root = join(dir, "srv");
    const bare = join(root, "upstream.git");
    mkdirSync(root);
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    const seed = join(dir, "seed");
    execFileSync("git", ["clone", "-q", bare, seed], { stdio: "ignore" });
    const g = (...a: string[]) => execFileSync("git", ["-C", seed, "-c", "user.name=U", "-c", "user.email=u@e", ...a], { stdio: "ignore" });
    for (let i = 1; i <= 5; i++) { writeFileSync(join(seed, `f${i}.txt`), `file ${i}\n`.repeat(2000)); g("add", "."); g("commit", "-qm", `c${i}`); }
    g("push", "-q", "origin", "HEAD:main");
    execFileSync("git", ["-C", bare, "config", "http.receivepack", "true"]);

    // Smart HTTP: Node's https server runs git http-backend as a CGI.
    server = createServer({ key: readFileSync(join(dir, "srv.key")), cert: readFileSync(join(dir, "srv.pem")) }, (req, res) => {
      const url = new URL(req.url ?? "/", "https://localhost");
      const child = spawn(backend!, [], {
        env: {
          PATH: process.env.PATH, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", REQUEST_METHOD: req.method, PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1), CONTENT_TYPE: req.headers["content-type"] ?? "", CONTENT_LENGTH: req.headers["content-length"] ?? "",
          HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "", HTTP_GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""), REMOTE_USER: "tester", REMOTE_ADDR: "127.0.0.1",
        },
      });
      req.pipe(child.stdin);
      child.stdin.on("error", () => {});
      const chunks: Buffer[] = [];
      child.stdout.on("data", (d: Buffer) => chunks.push(d));
      child.on("close", () => {
        const out = Buffer.concat(chunks);
        const end = out.indexOf("\r\n\r\n");
        const head = out.subarray(0, end).toString().split("\r\n");
        let status = 200;
        const headers: Record<string, string> = {};
        for (const line of head) {
          const [k, ...v] = line.split(": ");
          if (k!.toLowerCase() === "status") status = parseInt(v.join(": "), 10);
          else headers[k!] = v.join(": ");
        }
        res.writeHead(status, headers);
        res.end(out.subarray(end + 4));
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;

    const token = "git-https-test-token";
    netd = await startHelper(token);
    if (!netd) throw new Error("tools/ossys-netd is not there");
    const files: Record<string, URL> = { ...gitFiles(), ...ETC, "tmp/ca.pem": pathToFileURL(join(dir, "ca.pem")) };
    s = await bootStack(files, {
      net: nodeNet(),
      options: [["network.mode", "Relay only"], ["network.relay", `ws://127.0.0.1:${netd.port}/ossys-net/1`], ["network.token", token]],
    });
  }, 300_000);

  afterAll(async () => {
    netd?.child.kill();
    server?.closeAllConnections?.();
    await new Promise((r) => (server ? server.close(r) : r(null)));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function bash(script: string, timeout = 240_000): Promise<string> {
    const f = await s.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`cd /home\ngit() { command git -c color.ui=never -c core.pager=cat -c http.sslCAInfo=/tmp/ca.pem "$@"; }\n${script}\n`));
    await f.value.dropAsync();
    return s.run("/bin/bash /tmp/script.sh", timeout);
  }
  const upstream = () => `https://localhost:${port}/upstream.git`;

  it("clones, then pushes a commit and fetches another", async () => {
    const t = Date.now();
    expect(await bash(`git clone ${upstream()} w 2>&1 | tail -n 1; cd w; git log --oneline | wc -l; ls | wc -l`)).toMatch(/\n5\n5\n$/);
    console.log("https clone:", Date.now() - t, "ms");
    const pushed = await bash("cd w; git config user.name Me; git config user.email me@e; echo mine > mine.txt; git add .; git commit -qm 'from ossys'; git push 2>&1 | tail -n 1");
    expect(pushed).toMatch(/main -> main/);
    expect(execFileSync("git", ["-C", join(dir, "srv/upstream.git"), "log", "-1", "--format=%s"], { encoding: "utf8" })).toBe("from ossys\n");
    const seed = join(dir, "seed");
    execFileSync("git", ["-C", seed, "pull", "-q", "origin", "main"], { stdio: "ignore" });
    writeFileSync(join(seed, "later.txt"), "later\n");
    execFileSync("git", ["-C", seed, "add", "."]);
    execFileSync("git", ["-C", seed, "-c", "user.name=U", "-c", "user.email=u@e", "commit", "-qm", "later"]);
    execFileSync("git", ["-C", seed, "push", "-q", "origin", "HEAD:main"]);
    expect(await bash("cd w; git pull 2>&1 | tail -n 1 | cut -c1-30; cat later.txt")).toMatch(/later\n$/);
  }, 290_000);

  it("refuses a server whose certificate it does not trust", async () => {
    const out = await bash(`command git clone https://localhost:${port}/upstream.git z 2>&1; echo status=$?`);
    expect(out).toMatch(/SSL certificate problem|certificate|SSL/i);
    expect(out).toMatch(/status=128/);
  }, 120_000);
});
