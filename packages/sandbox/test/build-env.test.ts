// Which names a release's sandbox may have: under the site's, or a domain of
// its own; never the site's own, nor one the site's is under.
import { afterEach, describe, expect, it } from "vitest";
import { sandboxDomainKind, sandboxOrigin } from "../build-env.ts";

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
