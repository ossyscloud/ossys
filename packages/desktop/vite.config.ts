import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, defineConfig, type Plugin, type ViteDevServer } from "vite";
import { SANDBOX_DIST, sandboxOrigin, sandboxVersion, setting } from "../sandbox/build-env.ts";
import { noticesPlugins } from "../sandbox/notices.ts";
// (The build number OSSys's version carries as `_<n>`, computed where the image builder computes it.)
import { buildNumber } from "../image/src/version.ts";
import { formatGroups, groupsWithoutGate } from "../abi/src/owners.ts";
import { CHANGELOG_OFFLINE, changelogHtml } from "./changelog.ts";
import { OFFLINE_PAGE_POLICY, PAGES_POLICY, pagePolicy, REPORT_PATH, trustedTypesPolicy } from "./policy.ts";
import { parseSources, SOURCE_OFFLINE, sourceHtml } from "./source.ts";

// Every response must carry these, or SharedArrayBuffer is unavailable.
// In production the site's web server must send the same (public/_headers lists them for hosts that read one).
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  // (An agent cluster of the page's origin alone, as a release's web server says too.)
  "Origin-Agent-Cluster": "?1",
};

/**
 * What the page and its workers may load and run (Content-Security-Policy): `pagePolicy` in policy.ts, its one source,
 * which a site's server sends too (docs/ref/gate-interface.md). Here the dev server and `vite preview` enforce it, with
 * `http:` added (a developer's machine serves the sandbox and the tests' sites so), so that every test tries it.
 */
const csp: Record<string, string> = { "Content-Security-Policy": pagePolicy(true) };
/**
 * Trusted Types (ADR 0142) beside it: reported only, so that nothing is refused yet and a test that meets a report
 * fails; with `OSSYS_TRUSTED_TYPES=enforce` (the environment or `.env`) enforced, as part of the policy itself. A site
 * sends neither until its owner says.
 */
if (setting("OSSYS_TRUSTED_TYPES") === "enforce") csp["Content-Security-Policy"] = pagePolicy(true, true);
else csp["Content-Security-Policy-Report-Only"] = trustedTypesPolicy();

/**
 * No gate here, so the dev server and `vite preview` take a browser's report of what the policy refused themselves, as a
 * gate does (docs/ref/gate-interface.md): a POST of at most `REPORT_MAX` bytes, answered 204, and one line on the
 * server's console, so that a violation met while developing is seen there too.
 */
const REPORT_MAX = 16 * 1024;
function reports(): Plugin {
  const take = (server: { middlewares: ViteDevServer["middlewares"]; config: ViteDevServer["config"] }): void => {
    server.middlewares.use(REPORT_PATH, (req, res) => {
      if (req.method !== "POST") { res.statusCode = 405; res.setHeader("Allow", "POST"); res.end(); return; }
      const parts: Buffer[] = [];
      let size = 0;
      req.on("data", (part: Buffer) => { if ((size += part.length) <= REPORT_MAX) parts.push(part); });
      req.on("end", () => {
        res.statusCode = size > REPORT_MAX ? 413 : 204;
        res.end();
        if (size > REPORT_MAX) return;
        let report: Record<string, unknown> = {};
        try { report = ((JSON.parse(Buffer.concat(parts).toString("utf8")) as { "csp-report"?: Record<string, unknown> })["csp-report"]) ?? {}; } catch { /* not a report */ }
        // (Text from outside: only what can be printed, and not much of it.)
        const word = (name: string): string => String(report[name] ?? "?").replace(/[^\x20-\x7e]/g, "").slice(0, 200);
        server.config.logger.warn(`Content-Security-Policy (${word("disposition")}): ${word("effective-directive")} refused ${word("blocked-uri")} at ${word("source-file")}:${word("line-number")}`);
      });
    });
  };
  return { name: "ossys-policy-reports", configureServer: take, configurePreviewServer: take };
}

// The system image, built by `pnpm image` into a container volume and served as /img/.
// Stands in for the site's /img/.
const imageDir = fileURLToPath(new URL("../../.cache/img", import.meta.url));

/** What the image's directory may serve: its manifest and its blobs, named by their hash. */
const IMAGE_NAME = /^(?:manifest\.json|blobs\/[0-9a-f]{64}(?:\.gzip)?)$/;

/**
 * The SHA-256 of the image manifest a build is made with (and carries, under img/): the page, the kernel worker and the
 * service worker are told it, so that with no network only that manifest is used (ImageOptions in packages/abi/src/image.ts).
 */
function builtImage(): string {
  const path = join(imageDir, "manifest.json");
  return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "";
}

function listImage(): string[] {
  if (!existsSync(join(imageDir, "manifest.json"))) return [];
  return ["manifest.json", ...readdirSync(join(imageDir, "blobs")).filter((f) => /^[0-9a-f]{64}(\.gzip)?$/.test(f)).map((f) => `blobs/${f}`)];
}

function image(): Plugin {
  return {
    name: "ossys-image",
    configureServer(server) {
      // (Each request is checked by its name and the file read without blocking: listing the blobs directory, thousands of
      // files kept across builds, cost some 8 ms a request and served boot's blobs one at a time.)
      server.middlewares.use("/img", (req, res, next) => {
        const name = (req.url ?? "").split("?")[0]!.replace(/^\//, "");
        if (!IMAGE_NAME.test(name)) return next();
        // (A program asked for as WebAssembly, `?wasm`, comes as its contents, which the browser keeps in its HTTP cache
        // with the engine's compiled code beside it: ADR 0110. A packed one is sent as it is, gzip as its encoding.)
        const wasm = /[?&]wasm(?:&|$)/.test(req.url ?? "") && name.startsWith("blobs/");
        readFile(join(imageDir, name)).then((bytes) => {
          res.setHeader("Content-Type", wasm ? "application/wasm" : name.endsWith(".json") ? "application/json" : "application/octet-stream");
          if (wasm && name.endsWith(".gzip")) res.setHeader("Content-Encoding", "gzip");
          // Blobs are named by their hash, so they never change; the manifest always might.
          res.setHeader("Cache-Control", name.endsWith(".json") ? "no-cache" : "public, max-age=31536000, immutable");
          res.end(bytes);
        }, () => next());
      });
      // No gate here, so the dev server says who uses OSSys as a gate's cookie would: OSSys's own `user`, 1000, in
      // `allusers` and in every group a directory of the image is for (the access map the image builder wrote beside
      // it, read at each page load), so that a developer sees and uses them. A gate's cookie (`pnpm gate:dev` in front)
      // names another user and is left alone.
      server.middlewares.use((req, res, next) => {
        const page = req.headers["sec-fetch-dest"] === "document" || /^\/(?:index\.html)?(?:\?|$)/.test(req.url ?? "");
        const who = /(?:^|;\s*)ossys-who=([^;]*)/.exec(req.headers.cookie ?? "")?.[1];
        if (!page || (who !== undefined && !who.startsWith("user:1000:1000"))) return next();
        readFile(join(imageDir, "../img-access.json"), "utf8").catch(() => "").then((map) => {
          res.setHeader("Set-Cookie", `ossys-who=user:1000:1000:${formatGroups(groupsWithoutGate(map))}; Path=/; SameSite=Strict`);
          next();
        }, next);
      });
    },
    // (`vite preview` serves the built img/ as plain files: a program asked for as WebAssembly is answered here, as a
    // site's server answers it, so that the release build's figures are a site's.)
    configurePreviewServer(server) {
      server.middlewares.use("/img", (req, res, next) => {
        const name = (req.url ?? "").split("?")[0]!.replace(/^\//, "");
        if (!IMAGE_NAME.test(name) || !name.startsWith("blobs/") || !/[?&]wasm(?:&|$)/.test(req.url ?? "")) return next();
        readFile(join(server.config.root, server.config.build.outDir, "img", name)).then((bytes) => {
          for (const [key, value] of Object.entries({ ...isolation, ...csp })) res.setHeader(key, value);
          res.setHeader("Content-Type", "application/wasm");
          if (name.endsWith(".gzip")) res.setHeader("Content-Encoding", "gzip");
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          res.end(bytes);
        }, () => next());
      });
    },
    generateBundle() {
      for (const name of listImage()) this.emitFile({ type: "asset", fileName: `img/${name}`, source: readFileSync(join(imageDir, name)) });
    },
  };
}

// The service worker that lets the page itself load with no network. It is generated at
// build time because it needs the names of the built files, which carry content hashes.
//   - The app's own files are fetched and kept when the worker installs.
//   - The page is fetched fresh when there is a network, and from the cache when there is not.
//   - The system image (/img/) is left alone: HTTPFS keeps its own cache of that. But the worker keeps its own build's
//     manifest, fetched and checked against its hash at install (or the install fails), under a key no request is
//     answered from: with no network the image's readers take it from here (ImageOptions, packages/abi/src/image.ts),
//     so that the page this version serves offline runs the image it was built with, never a newer one some later
//     build's page fetched online (whose programs may need a newer kernel). The activation that deletes old caches
//     deletes their manifests with them: no page of theirs is left to be served.
//   - What an install fetches is checked to be this version's: the manifest by its hash, and the page by the built files
//     it names (as keepPage does). A deploy that came between this script and those leaves the install failed, and the
//     version before goes on; the next look for a new version finds the newer script.
//   - The sign-in gate's pages and API (/login, /enrol/..., /account, /admin, /gate/...) are
//     left alone too, never cached: only the page itself is kept, as "/". A redirect to the gate
//     (a navigation with no session) is passed on as it came, so the gate holds; offline, the kept
//     page boots without asking it.
//   - /oauth/ (where sign-in pages send the browser back) is left alone as well: offline,
//     the kept page must never stand in for it (it would boot a second OSSys in that tab).
//   - What's new (/changelog.html) is not precached, so a version installs and starts offline as before: fetched when
//     opened, a copy kept in the version's cache, and offline that copy, or a short page saying it is not available.
//   - A new version never takes over a running session: it waits, installed, until no page of the old one is
//     left, or until a page asks it to take over at a moment when nothing of OSSys runs. Chromium, replacing the
//     active worker while a session makes process workers, ends the old one with the request of a worker's script in
//     its hands (docs/ref/system.md, "Offline and updates"), and that worker never runs. A page loaded meanwhile is still fresh
//     (it is fetched from the network) and finds its files in the waiting version's cache.
//   - That moment is a page's start, before it has made any worker (boot.ts, takeUpdate; Restart is a reload,
//     so it is one too). The page asks the waiting version (a "take-update" message naming the built files the
//     page uses), which takes over (skipWaiting) only when the page is its own build (every file it names is in
//     its cache) and is the only window of the origin but for the gate's own pages: another window may be running a session, or may start
//     one from files the old version kept. Activation then deletes the old caches: nothing is left to need them.
//   - The first version takes the page that registered it (clients.claim()), without making activation wait
//     for the claim: in Firefox a claim does not settle while any dedicated worker of the page is held in
//     Atomics.wait (a running process always is), and a worker still "activating" holds every fetch it
//     controls, so a claim landing after the first process started hung the page.
// Cached responses keep their headers, so the page stays cross-origin isolated offline.
/**
 * "What's new" (ADR 0107): `changelog.html`, made from the base's `CHANGELOG.md` (changelog.ts), written into the build
 * without `## Unreleased`, and made afresh for each request by the dev server, with it. It loads nothing and runs no
 * script: its own policy allows its inline style alone (PAGES_POLICY, and in itself that style by its hash). Neither
 * precached nor fetched at boot: the service worker fetches it when it is opened, keeps the copy, and answers from that
 * offline (else with a short page saying so).
 */
const CHANGELOG = fileURLToPath(new URL("../../CHANGELOG.md", import.meta.url));
function changelog(): Plugin {
  return {
    name: "ossys-changelog",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if ((req.url ?? "").split(/[?#]/)[0] !== "/changelog.html") return next();
        readFile(CHANGELOG, "utf8").then((text) => {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Cache-Control", "no-cache");
          res.setHeader("Content-Security-Policy", PAGES_POLICY);
          res.end(changelogHtml(text, true));
        }, () => next());
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "changelog.html", source: changelogHtml(readFileSync(CHANGELOG, "utf8"), false) });
    },
  };
}

/**
 * "Source code" (ADR 0111): `source.html`, made from the image's list of what each recipe fetched
 * (`.cache/ports/out/usr/share/doc/SOURCES.json`, written by the licences recipe; source.ts). Like What's new: neither
 * precached nor fetched at boot, kept by the service worker when opened, made afresh for each request by the dev
 * server. No archive is served: the page links each to its upstream address (no mirror, ADR 0111's note of 24 Dec).
 */
const CACHE_DIR = fileURLToPath(new URL("../../.cache/", import.meta.url));
const SOURCES = join(CACHE_DIR, "ports/out/usr/share/doc/SOURCES.json");
const VERSION_FILE = fileURLToPath(new URL("../image/root/sys/version", import.meta.url));
const readOr = (path: string): string | null => { try { return readFileSync(path, "utf8"); } catch { return null; } };
const systemVersion = (): string => (readOr(VERSION_FILE) ?? "").trim().replace(/^OSSys\s+/, "");
function source(): Plugin {
  return {
    name: "ossys-source",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? "").split(/[?#]/)[0]!;
        if (path === "/source.html") {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Cache-Control", "no-cache");
          res.setHeader("Content-Security-Policy", PAGES_POLICY);
          res.end(sourceHtml(parseSources(readOr(SOURCES)), systemVersion()));
          return;
        }
        next();
      });
    },
    generateBundle() {
      const sources = parseSources(readOr(SOURCES));
      if (!sources) this.warn(`no ${relative(CACHE_DIR, SOURCES)}: source.html lists no parts (run pnpm image first)`);
      this.emitFile({ type: "asset", fileName: "source.html", source: sourceHtml(sources, systemVersion()) });
    },
  };
}

function serviceWorker(): Plugin {
  return {
    name: "ossys-service-worker",
    apply: "build",
    generateBundle(_options, bundle) {
      // (Not the sandbox's files: they are served by its own origin, whose service worker keeps them.)
      // (Nor the changelog: it is fetched only when opened, and kept then.)
      // (Nor the Source code page, alike.)
      const files = Object.keys(bundle).filter((f) => !f.startsWith("img/") && !f.startsWith("sandbox/") && !["index.html", "changelog.html", "source.html"].includes(f)).sort();
      // (The manifest carried must be the one the page was told of.)
      const carried = bundle["img/manifest.json"];
      const image = carried?.type === "asset" ? createHash("sha256").update(carried.source).digest("hex") : "";
      if (image !== builtImage()) this.error("the image changed during the build: build again");
      const version = createHash("sha256").update(files.join("\n")).digest("hex").slice(0, 16);
      const source = `// Generated by vite.config.ts. Do not edit.
const CACHE = "ossys-app-${version}";
const FILES = ${JSON.stringify(["/", ...files.map((f) => `/${f}`)])};
/** The SHA-256 of the image manifest this version was built with ("" for a build with no image), and where it is kept. */
const IMAGE = "${image}";
const MANIFEST = "/img/manifest.json?image=" + IMAGE;
/** What What's new's tab and the Source code page's show offline when no copy was kept. */
const OFFLINE_PAGES = { "/changelog.html": ${JSON.stringify(CHANGELOG_OFFLINE)}, "/source.html": ${JSON.stringify(SOURCE_OFFLINE)} };

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    // (The manifest first: an install that fails on it has made no cache.)
    let manifest = null;
    if (IMAGE) {
      const response = await fetch("/img/manifest.json", { cache: "no-cache" });
      const bytes = response.ok ? await response.arrayBuffer() : null;
      if (!bytes || hex(await crypto.subtle.digest("SHA-256", bytes)) !== IMAGE) throw new Error("the image served is not this version's");
      manifest = bytes;
    }
    const cache = await caches.open(CACHE);
    await cache.addAll(FILES);
    const page = await cache.match("/");
    if (!page || !builtBy(await page.text())) throw new Error("the page served is not this version's");
    if (manifest) await cache.put(MANIFEST, new Response(manifest, { headers: { "Content-Type": "application/json" } }));
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((names) => Promise.all(names.filter((n) => n.startsWith("ossys-app-") && n !== CACHE).map((n) => caches.delete(n)))));
  // (Not waited for: see vite.config.ts. Each client is taken as it can be; fetches are answered meanwhile.)
  self.clients.claim().catch(() => {});
});

/** Asked by a page that has made no worker yet (boot.ts, takeUpdate): take over now if nothing else can need the old version. */
self.addEventListener("message", (event) => {
  if (event.data?.type !== "take-update" || !event.ports[0]) return;
  const reply = event.ports[0];
  event.waitUntil((async () => {
    let take = false;
    try {
      const paths = Array.isArray(event.data.paths) ? event.data.paths : [];
      const asker = event.source && "id" in event.source ? event.source.id : null;
      // (Only a version still waiting: an active one has nothing to take.)
      const waiting = !self.serviceWorker || self.serviceWorker.state === "installed";
      if (waiting && asker && paths.length && paths.every((path) => OWN.has(path))) {
        const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        // (Not once the page has stopped waiting for the answer: boot.ts gives it 5 s.)
        const inTime = typeof event.data.at === "number" && Date.now() - event.data.at < 3000;
        // (The sign-in gate's own pages, an account or admin page left open, are no session and use nothing kept here.)
        const others = windows.filter((client) => client.id !== asker && !GATE.test(new URL(client.url).pathname));
        take = inTime && others.length === 0;
      }
    } finally {
      // (Said before it is done: skipWaiting settles only once this version is active, and a page that took no answer
      // for a no went on, and made workers, while it was still to come.)
      reply.postMessage({ taken: take });
    }
    if (take) await self.skipWaiting();
  })());
});

/** A built file from this version's cache, else from another version's (a page newer than this worker finds its files in the waiting version's). */
function cached(path) {
  return caches.match(path, { cacheName: CACHE, ignoreVary: true }).then((hit) => hit ?? caches.keys().then(async (names) => {
    for (const name of names) {
      if (name === CACHE || !name.startsWith("ossys-app-")) continue;
      const other = await caches.match(path, { cacheName: name, ignoreVary: true });
      if (other) return other;
    }
    return undefined;
  }));
}

/**
 * Keeps a page fetched online as the offline page, only when it is this version's: every built file it names is in
 * this version's cache. A newer build's page (an update whose install failed, or has not finished) would load,
 * offline, files no cache holds.
 */
const OWN = new Set(FILES);
/** Whether a page's text names only built files of this version (and some). */
function builtBy(html) {
  const named = html.match(/(?<=(?:src|href)=["'])[/]assets[/][^"']+/g) ?? [];
  return named.length > 0 && named.every((path) => OWN.has(path));
}
function keepPage(forText, forCache) {
  forText.text().then((html) => {
    if (builtBy(html)) return caches.open(CACHE).then((cache) => cache.put("/", forCache));
  }).catch(() => {});
}

// The sign-in gate's own paths.
const GATE = /^[/](login|recover|logout|inactive|account|admin|check)$|^[/](enrol|email|recover|account|admin|gate)[/]/;

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/img/") || url.pathname.startsWith("/oauth/") || GATE.test(url.pathname)) return;
  // What's new (/changelog.html) and the Source code page (/source.html): from the network, a copy kept; offline the
  // copy, or a page saying it is not to be had. (Never the kept page, as a navigation would have: it would boot a
  // second OSSys in that tab.)
  const offline = OFFLINE_PAGES[url.pathname];
  if (offline) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response.ok && response.type === "basic" && !response.redirected) { const copy = response.clone(); void caches.open(CACHE).then((cache) => cache.put(url.pathname, copy)).catch(() => {}); }
          return response;
        })
        .catch(() => caches.match(url.pathname, { cacheName: CACHE }).then((hit) => hit ?? new Response(offline, { headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": ${JSON.stringify(OFFLINE_PAGE_POLICY)} } }))),
    );
    return;
  }
  if (event.request.mode === "navigate") {
    // The page: fresh if possible, so an update is seen at once; cached if offline. (Only the page
    // itself is kept: a redirect comes back opaque and not ok, and is handed on, not kept.)
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response.ok && response.type === "basic" && !response.redirected && url.pathname === "/") keepPage(response.clone(), response.clone());
          return response;
        })
        .catch(() => caches.match("/", { cacheName: CACHE }).then((hit) => hit ?? Response.error())),
    );
    return;
  }
  // Built files never change under the same name: the cache is as good as the network.
  // Matched by path alone: the server's Vary header must not turn a script request into a miss.
  event.respondWith(cached(url.pathname).then((hit) => hit ?? fetch(event.request)));
});
`;
      this.emitFile({ type: "asset", fileName: "sw.js", source });
    },
  };
}

// For tests of updates (tests/e2e/offline.spec.ts): under `vite preview` only, which is never what serves OSSys to its
// users, a request for /sw.js carrying the cookie `ossys-test-sw-generation=N` gets the build's service worker with its
// cache named for generation N, as a new build's would be named. (Playwright cannot stand in for a service worker's
// script in every browser.) And a request for /img/manifest.json with the cookie `ossys-test-image=N` gets the build's
// manifest with one more file, /etc/ossys-test-image-N (the contents of another file there), as a newer image's would be.
// With the cookie `ossys-test-sw-stuck=1` beside a generation, that worker says it takes over and never does.
function updatesForTests(): Plugin {
  return {
    name: "ossys-updates-for-tests",
    configurePreviewServer(server) {
      server.middlewares.use("/img/manifest.json", (req, res, next) => {
        const image = /(?:^|;\s*)ossys-test-image=(\d{1,6})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];
        if (image === undefined) return next();
        readFile(join(server.config.root, server.config.build.outDir, "img", "manifest.json"), "utf8").then((text) => {
          const manifest = JSON.parse(text) as { files: Record<string, unknown> };
          const some = Object.keys(manifest.files).find((path) => path.startsWith("etc/"));
          if (some) manifest.files[`etc/ossys-test-image-${image}`] = manifest.files[some];
          for (const [name, value] of Object.entries({ ...isolation, ...csp })) res.setHeader(name, value);
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Cache-Control", "no-cache");
          res.end(JSON.stringify(manifest));
        }, () => next());
      });
      server.middlewares.use("/sw.js", (req, res, next) => {
        const generation = /(?:^|;\s*)ossys-test-sw-generation=(\d{1,6})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];
        if (generation === undefined) return next();
        readFile(join(server.config.root, server.config.build.outDir, "sw.js"), "utf8").then((source) => {
          for (const [name, value] of Object.entries({ ...isolation, ...csp })) res.setHeader(name, value);
          res.setHeader("Content-Type", "text/javascript");
          res.setHeader("Cache-Control", "no-cache");
          const stuck = /(?:^|;\s*)ossys-test-sw-stuck=1(?:;|$)/.test(req.headers.cookie ?? "");
          res.end(source.replace(/const CACHE = "(ossys-app-[0-9a-f]+)";/, (_, cache: string) => `const CACHE = "${cache}-${generation}";`).replace("await self.skipWaiting()", (call) => (stuck ? "0" : call)));
        }, () => next());
      });
    },
  };
}

/**
 * The sandbox, where Node programs run (packages/sandbox). In development its own Vite server on port
 * 5175, started and stopped with this one (in this process; a server still closing from a restart is waited for). In a
 * build the page is told the sandbox build's version (built first, by `pnpm build`) and carries its files as
 * sandbox/<version>/, which a release serves on the sandbox's own domain, never on the page's.
 */
function sandbox(version: string): Plugin {
  const state = globalThis as typeof globalThis & { ossysSandboxServer?: Promise<ViteDevServer | null> };
  return {
    name: "ossys-sandbox",
    async configureServer(server) {
      const before = await state.ossysSandboxServer;
      await before?.close();
      const mine = state.ossysSandboxServer = createServer({ configFile: fileURLToPath(new URL("../sandbox/vite.config.ts", import.meta.url)) })
        .then(async (made) => { await made.listen(); return made; })
        .catch((e: unknown) => { server.config.logger.warn(`the sandbox's server (port 5175) did not start: ${e instanceof Error ? e.message : String(e)}`); return null; });
      // (Its own sandbox server: on a restart this one closes after the next has begun to make its own.)
      server.httpServer?.once("close", () => { void mine.then((made) => made?.close()); });
    },
    generateBundle() {
      if (!version) return;
      const dir = join(SANDBOX_DIST, version);
      if (!existsSync(join(dir, "index.html"))) this.error(`the sandbox (version ${version}) is not built: pnpm build builds it before the page`);
      const each = (path: string): void => {
        if (statSync(path).isDirectory()) for (const name of readdirSync(path)) each(join(path, name));
        else this.emitFile({ type: "asset", fileName: `sandbox/${version}/${relative(dir, path)}`, source: readFileSync(path) });
      };
      each(dir);
    },
  };
}

export default defineConfig(({ command }) => {
  const sandboxBuilt = command === "build" ? sandboxVersion() : "";
  // (THIRD-PARTY-NOTICES.txt beside the page: xterm.js and whatever else the page's code and its workers carry. The
  // sandbox's files, carried as sandbox/<version>/, have their own.)
  const notices = noticesPlugins("the page", ["packages/desktop"]);
  return {
    plugins: [reports(), image(), sandbox(sandboxBuilt), notices.plugin, changelog(), source(), serviceWorker(), updatesForTests()],
    // (Only a build is tied to an image: the dev server serves whatever `pnpm image` last made. And to a sandbox build.)
    define: {
      "import.meta.env.OSSYS_IMAGE": JSON.stringify(command === "build" ? builtImage() : ""), __OSSYS_BUILD__: JSON.stringify(buildNumber()),
      "import.meta.env.OSSYS_SANDBOX": JSON.stringify(sandboxBuilt), "import.meta.env.OSSYS_SANDBOX_ORIGIN": JSON.stringify(sandboxOrigin(command !== "build")),
    },
    server: { host: "0.0.0.0", port: 5173, strictPort: true, headers: { ...isolation, ...csp } },
    preview: { host: "0.0.0.0", port: 5173, strictPort: true, headers: { ...isolation, ...csp } },
    worker: { format: "es", plugins: notices.worker },
    build: { target: "es2023" },
    // (Build-time settings come from the repository's own .env: only VITE_ ones reach the page, such as the Dropbox app
    // key, VITE_OSSYS_DROPBOX_APP_KEY. It is not a secret: a public client's key.)
    envDir: fileURLToPath(new URL("../..", import.meta.url)),
  };
});
