import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { changelogHtml, inline } from "../changelog.ts";

const sample = `# What's new in OSSys

Words <b>about</b> it & more.

## Unreleased

Not yet released. This section is not shown on the public page.

### Desktop

- Secret plans for the next one.

## 1.3 (14 to 19 December 2026)

### New

- **Archives** as folders: \`<zip>\` files open,
  and are written back.
- A [link](https://example.com/a?b=1&c="d") and [another](javascript:alert(1)) and [plain](http://example.com).
`;

describe("What's new: the changelog page", () => {
  it("escapes every piece of text, makes links only to https: addresses, and leaves Unreleased out", () => {
    const html = changelogHtml(sample);
    expect(html).toContain("<title>What&#39;s new in OSSys</title>");
    expect(html).toContain("<p>Words &#60;b&#62;about&#60;/b&#62; it &#38; more.</p>");
    expect(html).not.toContain("<b>");
    expect(html).not.toMatch(/Unreleased|Secret plans|Not yet released/);
    expect(html).toContain('<h2 id="1.3"><a href="#1.3">1.3 (14 to 19 December 2026)</a></h2>');
    expect(html).toContain("<li><strong>Archives</strong> as folders: <code>&#60;zip&#62;</code> files open, and are written back.</li>");
    expect(html).toContain('<a href="https://example.com/a?b=1&#38;c=%22d%22" rel="noopener noreferrer">link</a>');
    // (A link to anything but https: is its words alone.)
    expect(html).not.toMatch(/javascript:|http:\/\/example/);
    expect(html).toContain("and another and plain.");
    expect(html).not.toMatch(/<script/i);
  });

  it("shows Unreleased, marked so, where asked (the development server)", () => {
    const html = changelogHtml(sample, true);
    expect(html).toContain('<h2 id="unreleased" class="unreleased">Unreleased <small>not yet released</small></h2>');
    expect(html).toContain("<li>Secret plans for the next one.</li>");
    expect(html).not.toContain("This section is not shown");
  });

  it("takes the base's own CHANGELOG.md", () => {
    const html = changelogHtml(readFileSync(new URL("../../../CHANGELOG.md", import.meta.url), "utf8"));
    expect(html).toContain('<h2 id="1.0">');
    expect(html).not.toContain('id="unreleased"');
    expect(inline("**a `b`**")).toBe("<strong>a <code>b</code></strong>");
  });
});

describe("a session key is the signed-in account's (account.ts)", () => {
  it("refuses a key the gate says is another account's, and takes one from a gate that does not say", async () => {
    const { accountRunningAs, keyIsAnothers } = await import("../src/account.ts");
    const running = accountRunningAs({ name: "ann", uid: 1002 });
    expect(running).toBe("ann:1002");
    expect(keyIsAnothers("ann:1002", running)).toBe(false);
    expect(keyIsAnothers("bob:1003", running)).toBe(true);
    expect(keyIsAnothers("ann:1003", running)).toBe(true);
    // (An older gate's answer, without `account`, or a page that does not know whose it is: as before.)
    expect(keyIsAnothers(undefined, running)).toBe(false);
    expect(keyIsAnothers("bob:1003", null)).toBe(false);
  });
});

describe("the Source code page (source.ts)", () => {
  it("lists each recipe's archives escaped, links only https:, and gives the mirror's list each archive once", async () => {
    const { parseSources, sourceFiles, sourceHtml } = await import("../source.ts");
    const sha = "a".repeat(64), deb = "b".repeat(64);
    const list = parseSources(JSON.stringify({
      format: 1, components: { "ossys-gnu": { repository: "https://github.com/example/ossys-gnu", commit: "c".repeat(40), licence: "GPL-3.0-or-later" } },
      recipes: [
        { recipe: "bash", component: "ossys-gnu", path: "ports/bash", licence: "GPL-3.0-or-later <b>", patches: ["x.patch"], unmatched: [],
          fetched: [{ file: "bash-5.2.tar.gz", cache: "ports/bash-5.2.tar.gz", url: "http://ftp.example/bash-5.2.tar.gz", sha256: sha, size: 2048, noted: true, name: "bash", version: "5.2" }] },
        { recipe: "tmux", component: "ossys-gnu", path: "ports/tmux", licence: "ISC", patches: [], unmatched: [],
          fetched: [{ file: "bash-5.2.tar.gz", cache: "ports/bash-5.2.tar.gz", url: "", sha256: sha, size: 2048, noted: false, name: "bash", version: "5.2" },
            { file: "x.deb", cache: "ports/debian/x.deb", url: "https://snapshot.example/x.deb", sha256: deb, size: 9, noted: false, binary: true, name: "x", version: "1" }] },
      ],
      debian: null,
    }));
    const html = sourceHtml(list, "1.4.0");
    expect(html).toContain("GPL-3.0-or-later &#60;b&#62;");
    expect(html).not.toContain("<b>");
    expect(html).toContain("<code>http://ftp.example/bash-5.2.tar.gz</code>");
    expect(html).toContain(`href="source/${sha}/bash-5.2.tar.gz"`);
    expect(html).toContain('<a href="https://github.com/example/ossys-gnu" rel="noopener noreferrer">ossys-gnu</a>');
    expect(html).toContain("<code>v1.4.0</code>");
    expect(html).not.toMatch(/<script/i);
    expect(sourceFiles(list)).toBe(`${sha}  ports/bash-5.2.tar.gz\n`);
    expect(parseSources("{")).toBeNull();
  });
});
