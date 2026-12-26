// A lexer for ES modules' import and export statements: enough of JavaScript's tokens (strings,
// templates, comments, regular expressions told from division) to find, at the top level, every import and export
// and the names they bind, every dynamic import() and import.meta, and whether there is a top-level await. The loader
// rewrites the specifiers it finds; nothing else of the source is changed.

export interface Token {
  t: "name" | "punct" | "string" | "template" | "regex" | "number" | "private";
  /** The text (a string's decoded value for "string"). */
  v: string;
  start: number;
  end: number;
  /** Whether a line break comes before it (for semicolons the source leaves out). */
  nl: boolean;
  /** How many braces, brackets and parentheses are open before it. */
  depth: number;
}

export interface ImportStmt {
  /** The specifier's string token (quotes included) and its value. */
  specStart: number; specEnd: number; spec: string;
  /** The statement's extent, its closing semicolon included. */
  start: number; end: number;
  /** "import" or "export" (a re-export). */
  kind: "import" | "export";
  /** What it imports: the names it binds (local, imported), "*" for a namespace, or nothing (a bare import). */
  bindings: { local: string; imported: string }[];
  /** A re-export's names (exported, imported), or "*" for `export * from`, or `{ exported: ns, imported: "*" }` for `export * as ns from`. */
  reexports: { exported: string; imported: string }[] | "*";
  /** `with { type: "json" }`, and where that clause is (start, end), when there is one. */
  type?: string;
  attributes?: [number, number];
}
export interface ExportStmt {
  /** "decl": `export` before a declaration (start..end is the keyword); "default": `export default` (the two keywords);
   * "list": `export { a, b as c }` with no source (the whole statement). */
  kind: "decl" | "default" | "list";
  start: number; end: number;
  /** (exported, local) pairs. A default whose value is an expression has local "" (the loader gives it one). */
  names: { exported: string; local: string }[];
  /** For "default": whether what follows is a declaration with a name (function f, class C), which stays a declaration. */
  declared?: boolean;
}
export interface Lexed {
  imports: ImportStmt[];
  exports: ExportStmt[];
  /** `import(`: the `import` keyword's place. */
  dynamic: number[];
  /** `import.meta`: its extent. */
  meta: { start: number; end: number }[];
  topLevelAwait: boolean;
}

const KEYWORD_BEFORE_REGEX = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await", "extends"]);
const PUNCT3 = new Set(["===", "!==", "**=", "<<=", ">>=", ">>>", "...", "&&=", "||=", "??="]);
const PUNCT2 = new Set(["=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "**"]);

function isIdStart(c: number): boolean { return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 36 || c === 95 || c > 127 || c === 92; }
function isIdPart(c: number): boolean { return isIdStart(c) || (c >= 48 && c <= 57); }

export class LexError extends SyntaxError {}

/** The tokens of `src`. */
export function tokenize(src: string): Token[] {
  const out: Token[] = [];
  /** Open brackets: "{" block, "o" object or other expression brace, "(" , "[" , "$" a template's ${. Parens remember whether a keyword (if, while, for, with) led them. */
  const stack: { c: string; kw?: boolean }[] = [];
  let i = 0, nl = false;
  const n = src.length;
  const prev = () => out[out.length - 1];
  const regexAllowed = (): boolean => {
    const p = prev();
    if (!p) return true;
    if (p.t === "name") return KEYWORD_BEFORE_REGEX.has(p.v);
    if (p.t === "punct") {
      if (p.v === ")") return !!(p as Token & { kw?: boolean }).kw;
      if (p.v === "]") return false;
      if (p.v === "}") return !!(p as Token & { block?: boolean }).block;
      if (p.v === "++" || p.v === "--") return false;
      return true;
    }
    return false;
  };
  const push = (t: Token["t"], v: string, start: number, end: number, extra?: object): void => {
    out.push(Object.assign({ t, v, start, end, nl, depth: stack.length }, extra));
    nl = false;
  };
  const template = (from: number): number => {
    // From just after ` or }, to the closing ` or a ${.
    let j = from;
    for (;;) {
      if (j >= n) throw new LexError("unterminated template");
      const c = src.charCodeAt(j);
      if (c === 92) { j += 2; continue; }
      if (c === 96) { push("template", src.slice(from, j), from - 1, j + 1); return j + 1; }
      if (c === 36 && src.charCodeAt(j + 1) === 123) { push("template", src.slice(from, j), from - 1, j + 2); stack.push({ c: "$" }); return j + 2; }
      j++;
    }
  };
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) { nl = true; i++; continue; }
    if (c === 32 || c === 9 || c === 11 || c === 12 || c === 0xa0 || c === 0xfeff || (c > 127 && /\s/.test(src[i]!))) { i++; continue; }
    if (c === 47) {
      const d = src.charCodeAt(i + 1);
      if (d === 47) { const e = src.indexOf("\n", i); i = e < 0 ? n : e; continue; }
      if (d === 42) {
        const e = src.indexOf("*/", i + 2);
        if (e < 0) throw new LexError("unterminated comment");
        if (/[\n\r\u2028\u2029]/.test(src.slice(i, e))) nl = true;
        i = e + 2;
        continue;
      }
      if (regexAllowed()) {
        let j = i + 1, cls = false;
        for (;; j++) {
          if (j >= n || src.charCodeAt(j) === 10) throw new LexError("unterminated regular expression");
          const x = src.charCodeAt(j);
          if (x === 92) { j++; continue; }
          if (x === 91) cls = true;
          else if (x === 93) cls = false;
          else if (x === 47 && !cls) break;
        }
        j++;
        while (j < n && isIdPart(src.charCodeAt(j))) j++;
        push("regex", src.slice(i, j), i, j);
        i = j;
        continue;
      }
    }
    if (c === 39 || c === 34) {
      let j = i + 1, value = "";
      for (;;) {
        if (j >= n) throw new LexError("unterminated string");
        const x = src.charCodeAt(j);
        if (x === c) break;
        if (x === 92) {
          const e = src[j + 1]!;
          const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };
          if (e === "u") {
            const m = /^u\{([0-9a-fA-F]+)\}|^u([0-9a-fA-F]{4})/.exec(src.slice(j + 1));
            if (m) { value += String.fromCodePoint(parseInt(m[1] ?? m[2]!, 16)); j += 1 + m[0].length; continue; }
          } else if (e === "x") { value += String.fromCharCode(parseInt(src.slice(j + 2, j + 4), 16)); j += 4; continue; }
          else if (e === "\r" && src[j + 2] === "\n") { j += 3; continue; }
          else if (e === "\n" || e === "\r") { j += 2; continue; }
          value += simple[e] ?? e;
          j += 2;
          continue;
        }
        if (x === 10) throw new LexError("unterminated string");
        value += src[j];
        j++;
      }
      push("string", value, i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === 96) { i = template(i + 1); continue; }
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isIdPart(src.charCodeAt(j))) j++;
      push("name", src.slice(i, j), i, j);
      i = j;
      continue;
    }
    if (c === 35 && i + 1 < n && isIdStart(src.charCodeAt(i + 1))) {
      let j = i + 2;
      while (j < n && isIdPart(src.charCodeAt(j))) j++;
      push("private", src.slice(i, j), i, j);
      i = j;
      continue;
    }
    if ((c >= 48 && c <= 57) || (c === 46 && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57)) {
      const m = /^(0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(\d[\d_]*)?\.?[\d_]*([eE][+-]?\d+)?)n?/.exec(src.slice(i))!;
      const len = Math.max(1, m[0].length);
      push("number", src.slice(i, i + len), i, i + len);
      i += len;
      continue;
    }
    // Punctuators.
    if (c === 123) { // {
      // A block's brace or an expression's (an object): a "/" after the closing one is a regular expression only after a block.
      const p = prev();
      const isBlock = !p || (p.t === "punct" ? [")", "=>", ";", "{", "}"].includes(p.v) : p.t === "name" ? !KEYWORD_BEFORE_REGEX.has(p.v) || p.v === "else" || p.v === "do" : true);
      push("punct", "{", i, i + 1);
      stack.push({ c: isBlock ? "{" : "o" });
      i++;
      continue;
    }
    if (c === 125) { // }
      const top = stack.pop();
      if (top?.c === "$") { i = template(i + 1); continue; }
      push("punct", "}", i, i + 1, { block: top?.c === "{" });
      i++;
      continue;
    }
    if (c === 40) {
      const p = prev();
      const kw = !!p && p.t === "name" && ["if", "while", "for", "with", "switch", "catch"].includes(p.v);
      push("punct", "(", i, i + 1);
      stack.push({ c: "(", kw });
      i++;
      continue;
    }
    if (c === 41) { const top = stack.pop(); push("punct", ")", i, i + 1, { kw: !!top?.kw }); i++; continue; }
    if (c === 91) { push("punct", "[", i, i + 1); stack.push({ c: "[" }); i++; continue; }
    if (c === 93) { stack.pop(); push("punct", "]", i, i + 1); i++; continue; }
    const three = src.slice(i, i + 3), two = src.slice(i, i + 2);
    if (src.slice(i, i + 4) === ">>>=") { push("punct", ">>>=", i, i + 4); i += 4; continue; }
    if (PUNCT3.has(three)) { push("punct", three, i, i + 3); i += 3; continue; }
    if (PUNCT2.has(two) && !(two === "?." && /\d/.test(src[i + 2] ?? ""))) { push("punct", two, i, i + 2); i += 2; continue; }
    push("punct", src[i]!, i, i + 1);
    i++;
  }
  return out;
}

const END_OF_EXPRESSION = (t: Token | undefined) => !!t && (t.t === "name" || t.t === "string" || t.t === "number" || t.t === "template" || t.t === "regex" || t.t === "private" || (t.t === "punct" && (t.v === ")" || t.v === "]" || t.v === "}" || t.v === "++" || t.v === "--")));
const STATEMENT_START = new Set(["import", "export", "const", "let", "var", "function", "class", "if", "for", "while", "do", "return", "throw", "try", "switch", "async", "await"]);

/** Finds a module's imports, exports, dynamic imports, import.meta and any top-level await. */
export function lex(src: string): Lexed {
  const toks = tokenize(src);
  const res: Lexed = { imports: [], exports: [], dynamic: [], meta: [], topLevelAwait: false };
  let fnDepth = 0;
  const fnStack: number[] = [];
  const concise: number[] = [];
  /** The end of the statement whose last token is `i` (its semicolon taken in when there is one). */
  const stmtEnd = (i: number): [number, number] => {
    const next = toks[i + 1];
    return next && next.t === "punct" && next.v === ";" ? [i + 1, next.end] : [i, toks[i]!.end];
  };
  /** Skips an expression from `i`: to the `,`, `;` or closing bracket at its own level, or the line break that ends the statement. Returns the index of the token after it. */
  const skipExpr = (i: number): number => {
    const base = toks[i]?.depth ?? 0;
    for (; i < toks.length; i++) {
      const t = toks[i]!;
      if (t.depth < base) return i;
      if (t.depth === base) {
        if (t.t === "punct" && (t.v === "," || t.v === ";" || t.v === ")" || t.v === "]" || t.v === "}")) return i;
        if (i > 0 && t.nl && END_OF_EXPRESSION(toks[i - 1]) && toks[i - 1]!.depth >= base && t.t === "name" && STATEMENT_START.has(t.v)) return i;
      }
    }
    return i;
  };
  /** The names a binding pattern from `i` binds; returns the index after it. */
  const pattern = (i: number, names: string[]): number => {
    const t = toks[i];
    if (!t) return i;
    if (t.t === "name") { names.push(t.v); return i + 1; }
    if (t.t === "punct" && (t.v === "{" || t.v === "[")) {
      const close = t.v === "{" ? "}" : "]";
      i++;
      while (i < toks.length && !(toks[i]!.t === "punct" && toks[i]!.v === close && toks[i]!.depth === t.depth)) {
        const x = toks[i]!;
        if (x.t === "punct" && x.v === ",") { i++; continue; }
        if (x.t === "punct" && x.v === "...") { i = pattern(i + 1, names); continue; }
        if (close === "}") {
          // key, key: pattern, key = default, [computed]: pattern
          let j: number;
          if (x.t === "punct" && x.v === "[") { j = i + 1; while (j < toks.length && !(toks[j]!.v === "]" && toks[j]!.depth === x.depth)) j++; j++; }
          else j = i + 1;
          const after = toks[j];
          if (after?.t === "punct" && after.v === ":") i = pattern(j + 1, names);
          else { if (x.t === "name") names.push(x.v); i = j; }
        } else i = pattern(i, names);
        const d = toks[i];
        if (d?.t === "punct" && d.v === "=") i = skipExpr(i + 1);
      }
      return i + 1;
    }
    return i + 1;
  };
  /** A `with { type: "json" }` (or assert) clause from `i`: its type, and the index after it. */
  let clause: [number, number] | undefined;
  const attributes = (i: number): [string | undefined, number] => {
    const t = toks[i];
    clause = undefined;
    if (!(t && t.t === "name" && (t.v === "with" || t.v === "assert") && !t.nl && toks[i + 1]?.v === "{")) return [undefined, i];
    let type: string | undefined;
    let j = i + 2;
    for (; j < toks.length && !(toks[j]!.v === "}" && toks[j]!.depth === toks[i + 1]!.depth); j++) {
      if ((toks[j]!.v === "type" && toks[j]!.t === "name" || toks[j]!.t === "string" && toks[j]!.v === "type") && toks[j + 1]?.v === ":" && toks[j + 2]?.t === "string") type = toks[j + 2]!.v;
    }
    clause = [t.start, toks[j]!.end];
    return [type, j + 1];
  };
  const importClause = (i: number, bindings: { local: string; imported: string }[]): number => {
    // default, * as ns, { a, b as c, "s" as d }
    for (; i < toks.length; i++) {
      const t = toks[i]!;
      if (t.t === "name" && t.v === "from") return i;
      if (t.t === "punct" && t.v === ",") continue;
      if (t.t === "punct" && t.v === "*") { bindings.push({ local: toks[i + 2]!.v, imported: "*" }); i += 2; continue; }
      if (t.t === "punct" && t.v === "{") {
        i++;
        while (i < toks.length && toks[i]!.v !== "}") {
          const a = toks[i]!;
          if (a.v === ",") { i++; continue; }
          if (toks[i + 1]?.v === "as") { bindings.push({ local: toks[i + 2]!.v, imported: a.v }); i += 3; }
          else { bindings.push({ local: a.v, imported: a.v }); i++; }
        }
        continue;
      }
      if (t.t === "name" && t.v !== "type") bindings.push({ local: t.v, imported: "default" });
    }
    return i;
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    const before = toks[i - 1];
    // Functions, to know which awaits are at the top level: a body is the brace after a parameter list (not an
    // if's, for's, while's, switch's or catch's) or after =>, up to its close.
    if (t.t === "punct" && t.v === "{" && before?.t === "punct" && ((before.v === ")" && !(before as Token & { kw?: boolean }).kw) || before.v === "=>")) { fnStack.push(t.depth); fnDepth++; }
    else if (t.t === "punct" && t.v === "}" && fnStack.length && fnStack[fnStack.length - 1] === t.depth) { fnStack.pop(); fnDepth--; }
    // A concise arrow body (=> without a brace) is a function's too, to the end of its expression: a "," or ";" at its
    // depth, or a bracket closing round it.
    while (concise.length && (t.depth < concise[concise.length - 1]! || (t.depth === concise[concise.length - 1] && t.t === "punct" && (t.v === "," || t.v === ";")))) { concise.pop(); fnDepth--; }
    if (before?.t === "punct" && before.v === "=>" && !(t.t === "punct" && t.v === "{")) { concise.push(t.depth); fnDepth++; }
    if (t.t === "name" && t.v === "await" && fnDepth === 0 && !(before?.t === "punct" && (before.v === "." || before.v === "?."))) {
      const next = toks[i + 1];
      if (next && !(next.t === "punct" && [")", "]", "}", ",", ";", ":", "=", "=>", "."].includes(next.v))) res.topLevelAwait = true;
    }
    if (t.t !== "name" || (before?.t === "punct" && (before.v === "." || before.v === "?."))) continue;
    if (t.v === "import") {
      const next = toks[i + 1];
      if (next?.t === "punct" && next.v === ".") {
        if (toks[i + 2]?.v === "meta") res.meta.push({ start: t.start, end: toks[i + 2]!.end });
        continue;
      }
      if (next?.t === "punct" && next.v === "(") {
        // A method named import (`import() {`) is not one.
        let j = i + 2;
        while (j < toks.length && !(toks[j]!.t === "punct" && toks[j]!.v === ")" && toks[j]!.depth === next.depth)) j++;
        const after = toks[j + 1];
        if (!(after?.t === "punct" && after.v === "{")) res.dynamic.push(t.start);
        continue;
      }
      if (t.depth !== 0) continue;
      if (next?.t === "punct" && next.v === ":") continue;
      // import "x"; import a, { b } from "x"; import * as ns from "x"
      const bindings: { local: string; imported: string }[] = [];
      let j = i + 1;
      if (toks[j]?.t !== "string") j = importClause(j, bindings) + 1;
      const spec = toks[j];
      if (!spec || spec.t !== "string") continue;
      const [type, after] = attributes(j + 1);
      const [last, end] = stmtEnd(after - 1);
      res.imports.push({ specStart: spec.start, specEnd: spec.end, spec: spec.v, start: t.start, end, kind: "import", bindings, reexports: [], ...(type ? { type } : {}), ...(clause ? { attributes: clause } : {}) });
      i = last;
      continue;
    }
    if (t.v === "export" && t.depth === 0) {
      const next = toks[i + 1];
      if (!next) continue;
      if (next.t === "punct" && next.v === "*") {
        // export * from "x"; export * as ns from "x"
        let j = i + 2;
        let reexports: { exported: string; imported: string }[] | "*" = "*";
        if (toks[j]?.v === "as") { reexports = [{ exported: toks[j + 1]!.v, imported: "*" }]; j += 2; }
        const spec = toks[j + 1];
        if (toks[j]?.v !== "from" || spec?.t !== "string") continue;
        const [type, after] = attributes(j + 2);
        const [last, end] = stmtEnd(after - 1);
        res.imports.push({ specStart: spec.start, specEnd: spec.end, spec: spec.v, start: t.start, end, kind: "export", bindings: [], reexports, ...(type ? { type } : {}), ...(clause ? { attributes: clause } : {}) });
        i = last;
        continue;
      }
      if (next.t === "punct" && next.v === "{") {
        const names: { exported: string; imported: string }[] = [];
        let j = i + 2;
        while (j < toks.length && toks[j]!.v !== "}") {
          const a = toks[j]!;
          if (a.v === ",") { j++; continue; }
          if (toks[j + 1]?.v === "as") { names.push({ imported: a.v, exported: toks[j + 2]!.v }); j += 3; }
          else { names.push({ imported: a.v, exported: a.v }); j++; }
        }
        const from = toks[j + 1];
        if (from?.t === "name" && from.v === "from" && toks[j + 2]?.t === "string") {
          const spec = toks[j + 2]!;
          const [type, after] = attributes(j + 3);
          const [last, end] = stmtEnd(after - 1);
          res.imports.push({ specStart: spec.start, specEnd: spec.end, spec: spec.v, start: t.start, end, kind: "export", bindings: [], reexports: names, ...(type ? { type } : {}), ...(clause ? { attributes: clause } : {}) });
          i = last;
        } else {
          const [last, end] = stmtEnd(j);
          res.exports.push({ kind: "list", start: t.start, end, names: names.map((x) => ({ exported: x.exported, local: x.imported })) });
          i = last;
        }
        continue;
      }
      if (next.t === "name" && next.v === "default") {
        const a = toks[i + 2], b = toks[i + 3], c = toks[i + 4];
        let local = "", declared = false;
        if (a?.v === "function" || a?.v === "class") {
          const named = a.v === "function" ? (b?.v === "*" ? c : b) : b;
          if (named?.t === "name" && named.v !== "extends") { local = named.v; declared = true; }
        } else if (a?.v === "async" && b?.v === "function" && !b.nl) {
          const named = c?.v === "*" ? toks[i + 5] : c;
          if (named?.t === "name") { local = named.v; declared = true; }
        }
        res.exports.push({ kind: "default", start: t.start, end: next.end, names: [{ exported: "default", local }], declared });
        continue;
      }
      if (next.t === "name") {
        const names: string[] = [];
        if (next.v === "var" || next.v === "let" || next.v === "const") {
          let j = i + 2;
          for (;;) {
            j = pattern(j, names);
            const x = toks[j];
            if (x?.t === "punct" && x.v === "=") j = skipExpr(j + 1);
            if (toks[j]?.t === "punct" && toks[j]!.v === ",") { j++; continue; }
            break;
          }
        } else if (next.v === "function" || next.v === "class") {
          const named = toks[i + 2]?.v === "*" ? toks[i + 3] : toks[i + 2];
          if (named?.t === "name") names.push(named.v);
        } else if (next.v === "async" && toks[i + 2]?.v === "function") {
          const named = toks[i + 3]?.v === "*" ? toks[i + 4] : toks[i + 3];
          if (named?.t === "name") names.push(named.v);
        } else continue;
        res.exports.push({ kind: "decl", start: t.start, end: t.end, names: names.map((x) => ({ exported: x, local: x })) });
      }
    }
  }
  return res;
}

/** Whether `src` has the syntax only a module may have (import or export statements, import.meta, a top-level await). */
export function hasModuleSyntax(src: string): boolean {
  if (!/\b(import|export|await)\b/.test(src)) return false;
  try {
    const l = lex(src);
    return l.imports.length > 0 || l.exports.length > 0 || l.meta.length > 0 || l.topLevelAwait;
  } catch { return false; }
}
