// Document windows: HTML from anywhere (a website, through !Browse), shown where nothing in it
// can run: the document is never trusted, whatever site it came from.
//
// Two walls, either of which would do on its own:
//   1. Containment. The document is shown in an iframe sandboxed with `allow-same-origin` and
//      nothing else: no scripts run in it at all (not inline, not handlers, not javascript:
//      URLs), and it cannot submit forms, open windows, navigate the page, or use plugins. A
//      Content-Security-Policy in it forbids every fetch except data: pictures (its style sheet is
//      the desktop's, adopted). Same origin lets the desktop build its contents and hear its
//      clicks; that is safe only because the frame can never run script, so `allow-scripts` must
//      never be added to it.
//   2. Cleaning. The HTML is parsed by DOMParser (an inert document; trusted/parse.ts) and a new tree is built
//      from an allow-list of elements and attributes, node by node, in the frame's document.
//      Nothing is ever serialised and parsed again, so there is no mutation-XSS round trip.
//      Links keep no href: their target, made whole, sits in data-href for the desktop to act
//      on. Pictures are kept only from data: URLs. No style or class comes from the page.

import { parseInert } from "./trusted/parse.ts";

/**
 * What the frame's document may do: only show data: pictures. (It inherits the page's policy too, which allows no inline
 * style: its style sheet, DOCUMENT_STYLE, is a constructed one the desktop adopts into it.)
 */
export const DOCUMENT_POLICY = "default-src 'none'; img-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'";

/** The frame's sandbox. Never add allow-scripts (see above). */
export const DOCUMENT_SANDBOX = "allow-same-origin";

/** The frame a framed site is shown in: its own origin made opaque, so a redirect to ours gains nothing. */
export const SITE_SANDBOX = "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox";

/** The frame's style sheet, adopted into its document by the desktop once it has loaded (sheets.ts, adoptSheet). */
export const DOCUMENT_STYLE = `
html { font: 16px/1.5 var(--font, sans-serif); color: #111; background: #fff; scrollbar-width: none; overflow-wrap: break-word; }
html::-webkit-scrollbar { display: none; }
html.inverted { color: #e8e8e8; background: #161616; }
body { margin: 0; padding: 12px 20px 28px; }
h1 { font-size: 1.8em; margin: 0.4em 0; } h2 { font-size: 1.45em; } h3 { font-size: 1.2em; } h4, h5, h6 { font-size: 1em; }
h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 1em 0 0.4em; }
a[data-href] { color: #0033cc; text-decoration: underline; cursor: pointer; }
html.inverted a[data-href] { color: #8cb4ff; }
a[data-href]:focus-visible { outline: 1px dotted currentColor; }
pre, code, kbd, samp { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 0.9em; }
pre { background: #f2f2f2; padding: 8px 10px; overflow-x: auto; white-space: pre; }
html.inverted pre { background: #262626; }
/* Diffs and logs (!Git): inside a pre, each of ins, del and mark is a line of its own, in a colour of the frame's own
   (the page supplies no style): added, removed, and a hunk's header. Other lines are plain text. */
pre ins, pre del, pre mark { display: block; min-height: 1.35em; text-decoration: none; }
pre ins { background: #d3f1d3; color: #0b4d0b; }
pre del { background: #f8d4d4; color: #7a1010; }
pre mark { background: #dbe6fa; color: #1a3d80; }
/* (As wide as its text where that is wider than the pre, which scrolls: the colour goes under all of a long line.) */
pre ins, pre del, pre mark { width: max-content; min-width: 100%; }
/* The part of a line that changed. */
pre ins b u { background: #96dd96; text-decoration: none; } pre del b u { background: #efa3a3; text-decoration: none; }
html.inverted pre ins b u { background: #2c6a31; } html.inverted pre del b u { background: #7d2c2c; }
/* Two columns, old beside new (!Git): a table that asks for them by this id (the cleaning keeps ids, never classes) has
   sides of one width, whatever is in them, and each pre scrolls by itself. No other table is changed. */
#ossys-columns { display: table; table-layout: fixed; width: 100%; }
#ossys-columns td > pre { margin: 0; }
html.inverted pre ins { background: #17391a; color: #a9e6a9; }
html.inverted pre del { background: #441a1a; color: #f0b4b4; }
html.inverted pre mark { background: #1d2c4a; color: #b6ccf5; }
dt { font-weight: bold; margin-top: 0.6em; }
blockquote { margin: 0.8em 0; padding: 0 0 0 14px; border-left: 3px solid #bbb; color: #444; }
html.inverted blockquote { color: #bbb; }
table { border-collapse: collapse; margin: 0.6em 0; display: block; overflow-x: auto; max-width: 100%; }
th, td { border: 1px solid #aaa; padding: 3px 7px; text-align: left; vertical-align: top; }
th { background: #e8e8e8; } html.inverted th { background: #2a2a2a; }
img { max-width: 100%; height: auto; }
.alt { display: inline-block; border: 1px dashed #999; color: #555; padding: 0 4px; font-size: 0.85em; }
hr { border: 0; border-top: 1px solid #999; }
figure { margin: 0.8em 0; }
/* A document window's editor (edit-in-document): the desktop's own text area, in place of an element of the document
   (hidden meanwhile), set out as a pre is so that the page does not move when it comes and goes. With a language its
   text is drawn again, coloured, by a layer behind it (textlayer.ts), as a text window's is. The colours are the
   frame's own: nothing of the desktop's theme reaches in here. */
[hidden] { display: none !important; }
.editor { display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); margin: 0.9em 0; background: #fff; outline: 1px solid #7a94c4; }
.editor textarea, .text-layer .lines { font: 0.9em/1.5 ui-monospace, Menlo, Consolas, monospace; white-space: pre; tab-size: 4; }
.editor textarea { grid-area: 1 / 1; box-sizing: border-box; width: 100%; border: 0; margin: 0; padding: 8px 10px; resize: none; outline: none; overflow-x: auto; overflow-y: hidden; background: #fff; color: #111; }
.editor.layered > textarea { position: relative; z-index: 1; background: transparent; color: transparent; caret-color: #111; }
.editor.layered > textarea::selection { background: rgb(0 90 255 / 25%); color: transparent; }
.text-layer { grid-area: 1 / 1; overflow: hidden; pointer-events: none; color: #111; background: #fff; }
.text-layer .lines { padding: 8px 10px; will-change: transform; }
.text-layer .line { position: relative; }
.sx-keyword { color: #0000c0; } .sx-type { color: #00707a; } .sx-string { color: #a31515; } .sx-number { color: #9a4d00; }
.sx-comment { color: #2e7d32; } .sx-meta { color: #7b1fa2; } .sx-function { color: #795e26; }
html.inverted .editor, html.inverted .editor textarea, html.inverted .text-layer { background: #1d1d1d; color: #e8e8e8; }
html.inverted .editor.layered > textarea { background: transparent; color: transparent; caret-color: #e8e8e8; }
html.inverted .sx-keyword { color: #8cb4ff; } html.inverted .sx-type { color: #5fd0da; } html.inverted .sx-string { color: #f0a0a0; } html.inverted .sx-number { color: #f0b070; }
html.inverted .sx-comment { color: #8fd494; } html.inverted .sx-meta { color: #d6a0f0; } html.inverted .sx-function { color: #e0cf9a; }
`;

/** The frame's starting document: the policy first, and an empty body. */
export function documentSrcdoc(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${DOCUMENT_POLICY}"><meta name="referrer" content="no-referrer"></head><body></body></html>`;
}

/** Elements kept as they are. Anything not named here or in DROP is replaced by its contents. */
const KEEP = new Set([
  "p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "dl", "dt", "dd", "blockquote", "pre", "hr", "br",
  "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td", "figure", "figcaption", "section", "article", "header",
  "footer", "nav", "main", "aside", "details", "summary", "address", "a", "em", "strong", "b", "i", "u", "s", "del", "ins",
  "code", "kbd", "samp", "var", "sub", "sup", "small", "mark", "abbr", "cite", "q", "span", "time", "img", "dfn", "bdi", "wbr",
]);
/** Elements dropped with everything in them. */
const DROP = new Set([
  "script", "style", "template", "iframe", "frame", "frameset", "object", "embed", "applet", "link", "meta", "base", "head",
  "title", "svg", "math", "canvas", "audio", "video", "source", "track", "input", "button", "select", "textarea", "option",
  "optgroup", "datalist", "output", "progress", "meter", "dialog", "portal", "map", "area", "param", "noembed", "noframes", "slot",
]);
/** Attributes kept, for every element or for some. */
const COMMON = new Set(["title", "lang", "dir", "id"]);
const SOME: Record<string, Set<string>> = {
  img: new Set(["alt", "width", "height"]),
  td: new Set(["colspan", "rowspan"]), th: new Set(["colspan", "rowspan", "scope"]),
  ol: new Set(["start", "reversed"]), li: new Set(["value"]), time: new Set(["datetime"]), details: new Set(["open"]),
};
const NUMERIC = new Set(["width", "height", "colspan", "rowspan", "start", "value"]);
/** A picture the frame may show: a data: URL of a picture type, and nothing else. */
const PICTURE = /^data:image\/(png|gif|jpeg|webp|avif|bmp|svg\+xml)[;,]/i;
const MAX_DEPTH = 120;
const MAX_NODES = 60_000;

/**
 * Where a link leads, made whole against the document's base: a web address, a path in the
 * filing system (for a base that is one), "#name" within the document, or null for anything
 * that is no place to go (javascript:, data:, blob:, ...).
 */
export function resolveLink(href: string, base: string): string | null {
  const raw = href.trim();
  if (raw.startsWith("#")) return raw;
  const path = base.startsWith("/");
  let url: URL;
  try { url = new URL(raw, path ? `file://${encodeURI(base)}` : base || undefined); } catch { return null; }
  if (url.protocol === "http:" || url.protocol === "https:") return url.href;
  if (url.protocol === "mailto:") return url.href;
  if (url.protocol === "file:" && path) {
    const whole = decodeURIComponent(url.pathname) + url.search;
    // A link to the document itself, with a fragment, stays within it.
    if (url.hash && whole === base) return url.hash;
    return whole + url.hash;
  }
  return null;
}

/** Replaces the body of `target` (the frame's document) with a clean copy of `html`. */
export function cleanInto(target: Document, html: string, base: string): void {
  const source = parseInert(html);
  const body = target.body;
  let nodes = 0;
  const copy = (from: Node, into: Node, depth: number): void => {
    for (const child of [...from.childNodes]) {
      if (++nodes > MAX_NODES) return;
      if (child.nodeType === Node.TEXT_NODE) { into.appendChild(target.createTextNode(child.textContent ?? "")); continue; }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as Element;
      // (Only HTML elements: svg and math are dropped above, and anything in another namespace with them.)
      if (el.namespaceURI !== "http://www.w3.org/1999/xhtml") continue;
      const name = el.localName;
      if (DROP.has(name)) continue;
      if (!KEEP.has(name) || depth > MAX_DEPTH) { copy(el, into, depth + 1); continue; }
      if (name === "img") { into.appendChild(picture(el)); continue; }
      const made = target.createElement(name);
      for (const attr of [...el.attributes]) {
        const a = attr.name.toLowerCase();
        if (!(COMMON.has(a) || SOME[name]?.has(a))) continue;
        if (NUMERIC.has(a) && !/^\d{1,5}$/.test(attr.value.trim())) continue;
        made.setAttribute(a, attr.value.slice(0, 2000));
      }
      if (name === "a") {
        const to = el.getAttribute("href");
        const whole = to === null ? null : resolveLink(to, base);
        if (whole) { made.dataset.href = whole; made.tabIndex = 0; made.setAttribute("role", "link"); }
        // An old-style anchor (<a name>) is somewhere to go to.
        const anchor = el.getAttribute("name");
        if (anchor && !made.id) made.id = anchor.slice(0, 200);
      }
      into.appendChild(made);
      copy(el, made, depth + 1);
    }
  };
  /** A picture from a data: URL, or its description where there is none to show. */
  const picture = (el: Element): Node => {
    const src = (el.getAttribute("src") ?? "").trim();
    const alt = el.getAttribute("alt") ?? "";
    if (!PICTURE.test(src)) {
      if (!alt.trim()) return target.createTextNode("");
      const note = target.createElement("span");
      note.className = "alt";
      note.textContent = alt.slice(0, 500);
      return note;
    }
    const img = target.createElement("img");
    img.src = src;
    img.alt = alt.slice(0, 500);
    for (const a of ["width", "height", "title"]) {
      const v = el.getAttribute(a);
      if (v !== null && (a === "title" || /^\d{1,5}$/.test(v.trim()))) img.setAttribute(a, v);
    }
    return img;
  };
  body.replaceChildren();
  copy(source.body ?? source.documentElement, body, 0);
}
