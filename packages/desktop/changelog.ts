/**
 * "What's new" (ADR 0107): the page `changelog.html`, made from `CHANGELOG.md` at the base's root by a Markdown converter
 * of its own, for the subset that file is written in: `#`, `##`, `###` and `####` headings (a `###` that is a release, "1.3.5 (...)", an anchor `#1.3.5`), `-` lists (a line indented under an
 * item continues it), paragraphs, `**bold**`, `` `code` `` and links. Every piece of text is escaped; a link is made
 * only to an `https:` address, else its words stand alone. The page is self-contained: its style inline, following the
 * system's light or dark preference, no script, nothing loaded, readable on a phone.
 *
 * `## Unreleased` is left out of a release's page; the development server's shows it, marked "not yet released". Each
 * release's heading is an anchor named by its version (`## 1.3 (...)` is `#1.3`), which the OSSys menu's
 * "What's new..." opens at.
 */
import { createHash } from "node:crypto";
// (The words under `## Unreleased` that say it is not shown: left out of every page.)
import { UNRELEASED_NOTE } from "../image/src/release-notes.ts";
import { pagesPolicy } from "./policy.ts";

/** The page's title, whatever the file's own heading says. */
export const CHANGELOG_TITLE = "What's new in OSSys";
/** What a page with one inline style sheet carries in itself: that sheet alone, by its hash (policy.ts; a server sends PAGES_POLICY). */
export const ownPolicy = (style: string): string => pagesPolicy(createHash("sha256").update(style, "utf8").digest("base64"));

export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** An address a link may have: https: alone, with no user or password. */
export function linkTarget(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && !u.username && !u.password ? u.href : null;
  } catch { return null; }
}

/** A line's inline markup as HTML: code, bold and links; everything else escaped. */
export function inline(text: string, bold = true): string {
  let out = "";
  for (let i = 0; i < text.length;) {
    const c = text[i]!;
    if (c === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i) { out += `<code>${escapeHtml(text.slice(i + 1, end))}</code>`; i = end + 1; continue; }
    } else if (bold && text.startsWith("**", i)) {
      const end = text.indexOf("**", i + 2);
      if (end > i + 2) { out += `<strong>${inline(text.slice(i + 2, end), false)}</strong>`; i = end + 2; continue; }
    } else if (c === "[") {
      // (The address ends at the bracket that closes its own: one may hold brackets, as "f(1)".)
      const mid = text.indexOf("](", i + 1);
      let end = -1;
      for (let at = mid + 2, depth = 0; mid > i && at < text.length; at++) {
        if (text[at] === "(") depth++;
        else if (text[at] === ")" && depth-- === 0) { end = at; break; }
      }
      if (mid > i && end > mid) {
        const words = inline(text.slice(i + 1, mid), bold), href = linkTarget(text.slice(mid + 2, end));
        out += href ? `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${words}</a>` : words;
        i = end + 1;
        continue;
      }
    }
    out += escapeHtml(c);
    i++;
  }
  return out;
}

/** A `##` heading's anchor: its version ("1.3"), or its first word in lower case ("unreleased"). */
export function anchorOf(heading: string): string {
  const word = heading.trim().split(/\s+/)[0] ?? "";
  return /^\d+(\.\d+)*$/.test(word) ? word : word.toLowerCase().replace(/[^a-z0-9-]/g, "");
}

/** The body of the page: `CHANGELOG.md`'s Markdown as HTML, `## Unreleased` left out unless `unreleased`. */
export function changelogBody(markdown: string, unreleased: boolean): string {
  const out: string[] = [];
  let para: string[] = [], items: string[] = [], skipping = false;
  const flush = () => {
    if (para.length) { const text = para.join(" "); if (text !== UNRELEASED_NOTE) out.push(`<p>${inline(text)}</p>`); }
    if (items.length) out.push(`<ul>\n${items.map((t) => `<li>${inline(t)}</li>`).join("\n")}\n</ul>`);
    para = [];
    items = [];
  };
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trimEnd();
    const h = /^(#{1,4}) +(.*)$/.exec(line);
    if (h) {
      flush();
      const level = h[1]!.length, text = h[2]!.trim();
      if (level === 2) {
        const anchor = anchorOf(text);
        skipping = anchor === "unreleased" && !unreleased;
        if (skipping) continue;
        out.push(anchor === "unreleased" ? `<h2 id="unreleased" class="unreleased">${inline(text)} <small>not yet released</small></h2>` : `<h2 id="${escapeHtml(anchor)}"><a href="#${escapeHtml(anchor)}">${inline(text)}</a></h2>`);
      } else if (!skipping) {
        // (A release within its minor, "### 1.3.5 (19 December 2026)", is an anchor too; its groups are a level down.)
        const release = level === 3 && /^\d+\.\d+\.\d+$/.test(anchorOf(text)) ? anchorOf(text) : null;
        out.push(level === 1 ? `<h1>${escapeHtml(CHANGELOG_TITLE)}</h1>` : release ? `<h3 id="${escapeHtml(release)}" class="release"><a href="#${escapeHtml(release)}">${inline(text)}</a></h3>` : `<h${level}>${inline(text)}</h${level}>`);
      }
      continue;
    }
    if (skipping) continue;
    if (line === "") { flush(); continue; }
    const item = /^[-*] +(.*)$/.exec(line);
    // (A paragraph and a list are never open together: one starting closes the other.)
    if (item) {
      if (para.length) flush();
      items.push(item[1]!);
    } else if (items.length && /^\s+\S/.test(raw)) items[items.length - 1] += ` ${line.trim()}`;
    else {
      if (items.length) flush();
      para.push(line.trim());
    }
  }
  flush();
  return out.join("\n");
}

/** The page's look, which the Source code page shares (source.ts). */
export const STYLE = `
:root { color-scheme: light dark; --ink: #1a2233; --soft: #4a5568; --rule: #d5dbe5; --back: #ffffff; --accent: #0a3d8f; --code: #eef1f6; }
@media (prefers-color-scheme: dark) { :root { --ink: #e4e8ef; --soft: #a7b0bf; --rule: #3a4252; --back: #161a21; --accent: #8fb4ff; --code: #242a35; } }
html { background: var(--back); color: var(--ink); -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body { margin: 0; font: 16px/1.55 system-ui, "Segoe UI", Helvetica, Arial, sans-serif; }
main { max-width: 42em; margin: 0 auto; padding: 1.5em 1.1em 3em; }
h1 { font-size: 1.7em; line-height: 1.2; margin: 0 0 .6em; color: var(--accent); }
h2 { font-size: 1.35em; margin: 2em 0 .4em; padding-top: .6em; border-top: 1px solid var(--rule); }
h2 a { color: inherit; text-decoration: none; }
h2 a:hover, h2 a:focus { text-decoration: underline; }
h2 small { font-size: .65em; font-weight: normal; color: var(--soft); margin-left: .4em; }
h3 { font-size: 1.05em; margin: 1.4em 0 .3em; color: var(--soft); }
h3.release { font-size: 1.15em; color: inherit; margin-top: 1.8em; }
h3 a { color: inherit; text-decoration: none; }
h3 a:hover, h3 a:focus { text-decoration: underline; }
h4 { font-size: 1em; margin: 1.2em 0 .3em; color: var(--soft); }
ul { padding-left: 1.3em; margin: .3em 0 .8em; }
li { margin: .25em 0; }
a { color: var(--accent); }
code { font: .9em/1.4 ui-monospace, "SF Mono", Menlo, Consolas, monospace; background: var(--code); padding: .05em .3em; border-radius: 3px; overflow-wrap: anywhere; }
:target { scroll-margin-top: .5em; }
`;

/** The whole page, self-contained. */
export function changelogHtml(markdown: string, unreleased = false): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${ownPolicy(STYLE)}">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(CHANGELOG_TITLE)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${changelogBody(markdown, unreleased)}
</main>
</body>
</html>
`;
}

/** The page shown for it offline when the service worker has no copy (sw.js carries this text). */
export const CHANGELOG_OFFLINE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escapeHtml(CHANGELOG_TITLE)}</title>
<style>body { font: 16px/1.55 system-ui, sans-serif; max-width: 42em; margin: 2em auto; padding: 0 1.1em; }</style></head>
<body><h1>${escapeHtml(CHANGELOG_TITLE)}</h1><p>This page is not available offline. It opens once this browser is online again.</p></body></html>
`;
