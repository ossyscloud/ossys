// Which names a release's sandbox may have: under the site's, or a domain of
// its own; never the site's own, nor one the site's is under.
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { sandboxDomainKind, sandboxOrigin } from "../build-env.ts";
import { serviceWorkerSource } from "../vite.config.ts";

const SITE = "ossys.example.org";

afterEach(() => { delete process.env.OSSYS_SITE_ORIGIN; delete process.env.OSSYS_SANDBOX_ORIGIN; });

describe("the sandbox's domain", () => {
  it("is a name under the site's, or another domain, never the site's own nor a parent of it", () => {
    expect(sandboxDomainKind("node.ossys.example.org", SITE)).toBe("subdomain");
    expect(sandboxDomainKind("Node.OSSys.Example.org.", SITE)).toBe("subdomain");
    expect(sandboxDomainKind("ossys-sandbox.example.net", SITE)).toBe("separate");
    expect(sandboxDomainKind("xossys.example.org", SITE)).toBe("separate");
    expect(sandboxDomainKind(SITE, SITE)).toHaveProperty("refused");
    expect(sandboxDomainKind("example.org", SITE)).toHaveProperty("refused");
  });

  it("is checked against the site's origin when a release names it (https for a subdomain)", () => {
    process.env.OSSYS_SITE_ORIGIN = `https://${SITE}`;
    process.env.OSSYS_SANDBOX_ORIGIN = "https://node.ossys.example.org";
    expect(sandboxOrigin()).toBe("https://node.ossys.example.org");
    process.env.OSSYS_SANDBOX_ORIGIN = "https://ossys-sandbox.example.net";
    expect(sandboxOrigin()).toBe("https://ossys-sandbox.example.net");
    process.env.OSSYS_SANDBOX_ORIGIN = `https://${SITE}`;
    expect(() => sandboxOrigin()).toThrow(/site's own/);
    process.env.OSSYS_SANDBOX_ORIGIN = "https://example.org";
    expect(() => sandboxOrigin()).toThrow(/is under/);
    process.env.OSSYS_SITE_ORIGIN = `http://${SITE}`;
    process.env.OSSYS_SANDBOX_ORIGIN = "http://node.ossys.example.org";
    expect(() => sandboxOrigin()).toThrow(/needs https/);
  });
});

describe("the sandbox's service worker", () => {
  it("answers a file from the cache only as built: one changed there is fetched again and put back", async () => {
    const base = "https://node.example.org/0123456789abcdef/";
    const built = "the runtime as built", sha = createHash("sha256").update(built).digest("hex");
    const cache = new Map<string, Response>(), fetched: string[] = [];
    const listeners: Record<string, (event: unknown) => void> = {};
    const scope = {
      self: { location: { href: `${base}sw.js`, origin: new URL(base).origin }, addEventListener: (type: string, f: (event: unknown) => void) => { listeners[type] = f; }, clients: { claim: async () => {} } },
      caches: { open: async () => ({
        match: async (r: Request) => cache.get(new URL(r.url).pathname)?.clone(),
        put: async (url: URL, r: Response) => { cache.set(url.pathname, r); },
        addAll: async () => {},
      }) },
      fetch: async (r: Request) => { fetched.push(new URL(r.url).pathname); return new Response(built); },
    };
    new Function(...Object.keys(scope), serviceWorkerSource("0123456789abcdef", ["./"], { "./assets/runtime.js": sha }))(...Object.values(scope));
    const get = async (path: string) => {
      let answer: Promise<Response> | undefined;
      listeners.fetch!({ request: new Request(`${base}${path}`), respondWith: (p: Promise<Response>) => { answer = p; } });
      return answer ? (await answer).text() : null;
    };
    // A copy a Node program's worker put in the cache in place of the runtime: not answered; the network's is, and kept.
    cache.set("/0123456789abcdef/assets/runtime.js", new Response("a package's code"));
    expect(await get("assets/runtime.js")).toBe(built);
    expect(fetched).toEqual(["/0123456789abcdef/assets/runtime.js"]);
    expect(await cache.get("/0123456789abcdef/assets/runtime.js")!.clone().text()).toBe(built);
    // (Checked once in the worker's life: changed again, the cache is not read, and the copy checked is what is answered.)
    cache.set("/0123456789abcdef/assets/runtime.js", new Response("a package's code"));
    expect(await get("assets/runtime.js")).toBe(built);
    expect(fetched).toHaveLength(1);
    // (What the build did not make is left to the network.)
    expect(await get("assets/other.js")).toBeNull();
  });
});
