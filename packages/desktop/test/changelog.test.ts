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
