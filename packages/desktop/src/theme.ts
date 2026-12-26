// A theme's style sheet, made safe to apply. A theme is data: CSS cannot run
// script, but it can make the browser fetch addresses (to track, or to carry things away) and
// it can restyle the whole page. So the style sheet is parsed by the browser into a sheet that is
// never applied, and rebuilt rule by rule:
//
//   - only style rules, and @media and @supports around them, are kept: @import, @font-face,
//     @namespace, @property, @layer, @keyframes and the rest are left out;
//   - every selector is confined to the desktop: S becomes `#desktop:is(S), #desktop :is(S)`
//     (with a pseudo-element kept outside), so it can match only #desktop and what is inside it,
//     never the console page, whatever combinators S uses; nested rules are left out;
//   - a declaration is left out if its value names any picture or resource other than the
//     theme's own (url(theme:pictures/<file>), which becomes that picture's blob: URL), or uses
//     image-set(), image(), element(), cross-fade(), src(), paint() or expression(), or holds a
//     backslash (an escape could spell any of those), and so are -moz-binding and behavior;
//   - what is left is applied through a constructed style sheet, never put into the page as text.
//
// Nothing the theme says can therefore make a request leave the page or touch anything outside
// the desktop.
//
// Nor can it take away whose a window is (ADR 0135): a rule whose selector names the owner's mark (`ossys-owner`),
// looks inside a window by `:has()`, or picks windows out by what a program says of them or by which they are (their
// title as `aria-label`, `title`, `role`, `data-window`, `data-text`, `name`, `value`) is left out, so that no rule can
// tell a system window asking a secret from any other; and `content` may hold no text (an empty string only, no
// `attr()` or counter), so that a theme cannot write a mark of its own. The marks themselves are held against every
// rule (owner-mark.ts), and the page tries each theme on probe windows before keeping it.

/** The desktop's root, which every selector is confined to. */
const ROOT = "#desktop";
const FETCHING = /(^|[^\w-])(image-set|-webkit-image-set|image|element|-moz-element|cross-fade|-webkit-cross-fade|src|paint|expression)\s*\(/i;
const BAD_PROPERTY = /binding|^behavior$/i;
/** Selectors that could single windows out, or reach the owner's mark (ADR 0135). */
const SINGLING = /ossys-owner|:has\(|\[\s*(aria-|title\b|role\b|data-window\b|data-text\b|name\b|value\b)/i;
/** A `content` value that puts text in the page: any string but an empty one, or text from an attribute or a counter. */
const WRITES = (value: string) => /attr\(|counters?\(/i.test(value) || /"[^"]+"|'[^']+'/.test(value);

/** Splits text at top-level occurrences of `sep` (not inside brackets or strings). */
function splitTop(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0, quote = "", start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) { if (c === "\\") i++; else if (c === quote) quote = ""; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (c === sep && depth === 0) { out.push(text.slice(start, i)); start = i + 1; }
  }
  out.push(text.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

/** A selector list confined to the desktop. */
function confine(selectors: string): string {
  return splitTop(selectors, ",").map((sel) => {
    // A pseudo-element must stay last, outside :is().
    const m = /(::[\w-]+(?:\([^()]*\))?)$/.exec(sel);
    const base = (m ? sel.slice(0, m.index) : sel).trim() || "*";
    const after = m ? m[1]! : "";
    return `${ROOT}:is(${base})${after}, ${ROOT} :is(${base})${after}`;
  }).join(", ");
}

/** A declaration block with what may not be in it left out, and the theme's pictures put in. */
function cleanDeclarations(block: string, pictures: ReadonlyMap<string, string>, refused: string[]): string {
  const kept: string[] = [];
  for (const decl of splitTop(block, ";")) {
    const colon = decl.indexOf(":");
    const name = colon > 0 ? decl.slice(0, colon).trim() : "";
    let value = colon > 0 ? decl.slice(colon + 1).trim() : "";
    if (!name || BAD_PROPERTY.test(name) || value.includes("\\") || FETCHING.test(value) || (name.toLowerCase() === "content" && WRITES(value))) { refused.push(decl); continue; }
    let bad = false;
    value = value.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]*))\s*\)/gi, (_all, a?: string, b?: string, c?: string) => {
      const target = a ?? b ?? c ?? "";
      const picture = target.startsWith("theme:") ? pictures.get(target.slice(6)) : undefined;
      if (!picture) bad = true;
      return `url("${picture ?? ""}")`;
    });
    // (Anything still looking like url( was not one the pattern could read.)
    if (bad || /url\(/i.test(value.replace(/url\("blob:[^"]*"\)/g, ""))) { refused.push(decl); continue; }
    kept.push(`${name}: ${value}`);
  }
  return kept.join("; ");
}

function cleanRules(rules: CSSRuleList, pictures: ReadonlyMap<string, string>, refused: string[]): string[] {
  const out: string[] = [];
  for (const rule of rules) {
    if (rule instanceof CSSStyleRule) {
      if (SINGLING.test(rule.selectorText)) { refused.push(`${rule.selectorText} (it could single windows out, or reach whose they are)`); continue; }
      // (Only the rule's own declarations: rules nested in it could reach outside the desktop.)
      const decls = cleanDeclarations(rule.style.cssText, pictures, refused);
      if ((rule as CSSStyleRule & { cssRules?: CSSRuleList }).cssRules?.length) refused.push(`rules nested in ${rule.selectorText}`);
      if (decls) out.push(`${confine(rule.selectorText)} { ${decls} }`);
    } else if (rule instanceof CSSMediaRule) {
      const inner = cleanRules(rule.cssRules, pictures, refused);
      if (inner.length) out.push(`@media ${rule.media.mediaText} { ${inner.join("\n")} }`);
    } else if (rule instanceof CSSSupportsRule) {
      const inner = cleanRules(rule.cssRules, pictures, refused);
      if (inner.length) out.push(`@supports ${rule.conditionText} { ${inner.join("\n")} }`);
    } else {
      refused.push(rule.cssText.slice(0, 80));
    }
  }
  return out;
}

/**
 * A theme's style sheet made safe (see above): `pictures` are the theme's own, by path within it
 * ("pictures/grain.png"), as blob: URLs. Returns the style sheet to apply and what was left out.
 */
export function cleanThemeCss(source: string, pictures: ReadonlyMap<string, string>): { css: string; refused: string[] } {
  const scratch = new CSSStyleSheet();
  const refused: string[] = [];
  // (@import is dropped by the parser itself here: a constructed sheet cannot import.)
  if (/@import/i.test(source)) refused.push("@import");
  try { scratch.replaceSync(source); } catch { return { css: "", refused: ["the style sheet could not be read"] }; }
  return { css: cleanRules(scratch.cssRules, pictures, refused).join("\n"), refused };
}

/** An item's kind, from its sprite's name: what a theme may colour names by. */
export function kindOfSprite(sprite: string): "application" | "directory" | "file" | "other" {
  if (sprite.startsWith("!")) return "application";
  if (sprite.startsWith("file_")) return "file";
  return sprite === "directory" || sprite.startsWith("directory_") ? "directory" : "other";
}
