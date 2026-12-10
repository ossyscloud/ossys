// TypeScript's types taken out of a source, as Node 24 does for .ts, .mts and .cts ("strip-only" mode): what is erasable
// (annotations, `as`, `satisfies`, `!`, type arguments, interfaces, type aliases, `declare`, `import type`, class
// modifiers and `implements`) is replaced by spaces, newlines kept, so every position stays where it was. What cannot be
// erased (enums, namespaces with values, parameter properties, `import x = require()`) is Node's
// ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX. The reader is a tokenizer and a walker that knows where a type may stand; it is
// not a parser of the whole language, and a type it cannot follow is left as written (and then fails to compile).
import { nodeError } from "../errors.ts";

type Kind = "id" | "num" | "str" | "tmpl" | "re" | "p";
interface Tok { k: Kind; v: string; s: number; e: number; nl: boolean }

const WORDS_BEFORE_REGEX = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "instanceof", "yield", "await", "else", "do"]);
const OPS3 = ["===", "!==", "...", "**=", "&&=", "||=", "??="];
const OPS2 = ["=>", "==", "!=", "&&", "||", "??", "?.", "**", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<=", "<<"];

function skipTemplate(src: string, at: number): number {
  let i = at + 1;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\\") i += 2;
    else if (c === "`") return i + 1;
    else if (c === "$" && src[i + 1] === "{") {
      i += 2;
      for (let depth = 1; i < src.length && depth > 0;) {
        const d = src[i]!;
        if (d === "{") { depth++; i++; } else if (d === "}") { depth--; i++; } else if (d === "`") i = skipTemplate(src, i);
        else if (d === "'" || d === '"') { i++; while (i < src.length && src[i] !== d) i += src[i] === "\\" ? 2 : 1; i++; } else i++;
      }
    } else i++;
  }
  return i;
}

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0, nl = false;
  const n = src.length;
  while (i < n) {
    const c = src[i]!;
    if (c === "\n") { nl = true; i++; continue; }
    if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v" || c === " " || c === "﻿" || c === " " || c === " ") { if (c === " " || c === " ") nl = true; i++; continue; }
    if (c === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
    if (c === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); const end = e < 0 ? n : e + 2; if (src.slice(i, end).includes("\n")) nl = true; i = end; continue; }
    if (c === "#" && i === 0 && src[1] === "!") { while (i < n && src[i] !== "\n") i++; continue; }
    const s = i;
    let k: Kind;
    if (/[A-Za-z_$#\u0080-￿\\]/.test(c)) {
      i++;
      while (i < n && /[\w$\u0080-￿]/.test(src[i]!)) i++;
      k = "id";
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      i++;
      while (i < n && /[\w.]/.test(src[i]!)) { if ((src[i] === "e" || src[i] === "E") && (src[i + 1] === "+" || src[i + 1] === "-")) i++; i++; }
      k = "num";
    } else if (c === "'" || c === '"') {
      i++;
      while (i < n && src[i] !== c && src[i] !== "\n") i += src[i] === "\\" ? 2 : 1;
      i++;
      k = "str";
    } else if (c === "`") { i = skipTemplate(src, i); k = "tmpl"; } else if (c === "/") {
      const prev = out[out.length - 1];
      const pp = out[out.length - 2];
      const nonNull = prev?.v === "!" && prev.k === "p" && pp && prev.s === pp.e && (pp.k === "id" || pp.v === ")" || pp.v === "]");
      const regex = !nonNull && (!prev || (prev.k === "p" && prev.v !== ")" && prev.v !== "]" && prev.v !== "}") || (prev.k === "id" && WORDS_BEFORE_REGEX.has(prev.v) && !(pp && pp.v === ".")));
      if (regex) {
        i++;
        for (let cls = false; i < n && (cls || src[i] !== "/") && src[i] !== "\n"; i++) { if (src[i] === "\\") i++; else if (src[i] === "[") cls = true; else if (src[i] === "]") cls = false; }
        i++;
        while (i < n && /[a-z]/i.test(src[i]!)) i++;
        k = "re";
      } else { i += src[i + 1] === "=" ? 2 : 1; k = "p"; }
    } else {
      const three = src.slice(i, i + 3), two = src.slice(i, i + 2);
      if (OPS3.includes(three)) i += 3;
      else if (OPS2.includes(two) && !(two === "?." && /[0-9]/.test(src[i + 2] ?? ""))) i += 2;
      else i++;
      k = "p";
    }
    out.push({ k, v: src.slice(s, i), s, e: i, nl });
    nl = false;
  }
  return out;
}

const KEYWORDS = new Set(["if", "while", "for", "switch", "with", "catch", "return", "typeof", "void", "delete", "throw", "new", "do", "else", "in", "of", "instanceof", "await", "yield", "case", "var", "let", "const", "function", "class", "extends", "import", "export", "default", "this", "super", "null", "true", "false", "try", "finally", "break", "continue"]);
const NONOPERAND = new Set([...KEYWORDS].filter((w) => !["this", "super", "null", "true", "false"].includes(w)));
const CONTINUES = new Set(["=", ",", ".", "?.", "|", "&", ":", "?", "=>", "+", "-", "*", "/", "%", "&&", "||", "??", "==", "===", "!=", "!==", "<", ">", "<=", "+=", "-=", "extends", "implements", "in", "of", "instanceof", "(", "[", "{", "typeof", "keyof", "as", "satisfies", "new", "!", "~", "..."]);
const UNSUPPORTED = "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX";
const unsupported = (what: string) => nodeError(UNSUPPORTED, `TypeScript ${what} is not supported in strip-only mode`, SyntaxError);
const TYPE_OPS = new Set(["+", "-", "*", "/", "%", "&&", "||", "??", "==", "===", "!=", "!==", "++", "--", "+=", "-=", "<=", "<<", "!", "~"]);

export function stripTypes(src: string): string {
  const t = tokenize(src);
  const n = t.length;
  // match[i]: the closer of an opener and the opener of a closer.
  const match = new Int32Array(n).fill(-1);
  const open: number[] = [];
  for (let i = 0; i < n; i++) {
    const v = t[i]!.k === "p" ? t[i]!.v : "";
    if (v === "(" || v === "[" || v === "{") open.push(i);
    else if (v === ")" || v === "]" || v === "}") { const o = open.pop(); if (o !== undefined) { match[o] = i; match[i] = o; } }
  }
  const cuts: [number, number][] = [];
  const jump = new Int32Array(n + 1);
  const at = (i: number): Tok | undefined => t[i];
  const is = (i: number, v: string) => i >= 0 && i < n && t[i]!.v === v && t[i]!.k !== "str" && t[i]!.k !== "tmpl";
  const remove = (a: number, b: number) => { if (b < a || a >= n) return; cuts.push([t[a]!.s, t[Math.min(b, n - 1)]!.e]); jump[a] = Math.max(jump[a]!, b + 1); };
  const operandEnd = (x: Tok | undefined): boolean => !!x && (x.k === "num" || x.k === "str" || x.k === "tmpl" || x.k === "re" || (x.k === "id" && (!NONOPERAND.has(x.v) || t[t.indexOf(x) - 1]?.v === ".")) || (x.k === "p" && (x.v === ")" || x.v === "]" || x.v === "}")));
  const closeOf = (i: number) => (match[i]! >= 0 ? match[i]! : n - 1);

  /** The index after the type that starts at i. */
  function skipType(i: number): number {
    let j = skipUnion(i);
    if (is(j, "extends")) { j = skipUnion(j + 1); if (is(j, "?")) { j = skipType(j + 1); if (is(j, ":")) j = skipType(j + 1); } }
    return j;
  }
  function skipUnion(i: number): number {
    let j = i;
    if (is(j, "|") || is(j, "&")) j++;
    j = skipPostfix(j);
    while (is(j, "|") || is(j, "&")) j = skipPostfix(j + 1);
    return j;
  }
  function skipPostfix(i: number): number {
    let j = skipPrimary(i);
    while (is(j, "[") && !t[j]!.nl) j = is(j + 1, "]") ? j + 2 : match[j]! >= 0 ? match[j]! + 1 : j + 1;
    return j;
  }
  function skipPrimary(i: number): number {
    const x = at(i);
    if (!x) return i;
    if (x.k === "str" || x.k === "num" || x.k === "tmpl") return i + 1;
    if (x.k === "p") {
      if (x.v === "-" && at(i + 1)?.k === "num") return i + 2;
      if (x.v === "{" || x.v === "[") return closeOf(i) + 1;
      if (x.v === "(") {
        const m = closeOf(i);
        return is(m + 1, "=>") ? skipType(m + 2) : m + 1;
      }
      if (x.v === "<") { const e = skipAngle(i); if (e > 0 && is(e, "(")) return skipPrimary(e); return i + 1; }
      return i;
    }
    const v = x.v;
    if (v === "typeof") {
      let j = i + 1;
      if (is(j, "import")) { j = closeOf(j + 1) + 1; } else j++;
      while (is(j, ".")) j += 2;
      if (is(j, "<")) { const e = skipAngle(j); if (e > 0) j = e; }
      return j;
    }
    if (v === "keyof" || v === "readonly" || v === "unique" || v === "infer") { const j = skipPostfix(i + 1); return v === "infer" && is(j, "extends") && !is(skipUnion(j + 1), "?") ? skipUnion(j + 1) : j; }
    if (v === "asserts") { let j = i + 1; if (at(j)?.v === "this" || at(j)?.k === "id") j++; if (at(j)?.v === "is") j = skipType(j + 1); return j; }
    if (v === "new" || v === "abstract") return skipPrimary(i + 1);
    let j = i + 1;
    while (is(j, ".") && at(j + 1)?.k === "id") j += 2;
    if (is(j, "<")) { const e = skipAngle(j); if (e > 0) j = e; }
    if (at(j)?.v === "is" && !t[j]!.nl && at(j + 1)?.k === "id") j = skipType(j + 1);
    return j;
  }
  /** After the `>` that closes the type arguments or parameters at i (a `<`), or -1 if what follows is not one. */
  function skipAngle(i: number): number {
    let depth = 0;
    for (let j = i, steps = 0; j < n && steps < 3000; steps++) {
      const x = t[j]!;
      if (x.k === "p") {
        if (x.v === "<") depth++;
        else if (x.v === ">") { if (--depth === 0) return j + 1; }
        else if (x.v === "(" || x.v === "[" || x.v === "{") { j = closeOf(j); }
        else if (x.v === ";" || x.v === ")" || x.v === "]" || x.v === "}" || TYPE_OPS.has(x.v)) return -1;
      } else if (x.k === "re") return -1;
      j++;
    }
    return -1;
  }

  /** Whether a `?` is waiting for its `:` before the token i, at its own level (so `(a): T =>` there is a ternary's arm). */
  function ternaryPending(i: number): boolean {
    let c = 0;
    for (let j = i - 1; j >= 0; j--) {
      const x = t[j]!;
      if (x.k !== "p") continue;
      if (x.v === ")" || x.v === "]" || x.v === "}") { if (match[j]! < 0) return false; j = match[j]!; continue; }
      if (x.v === "(" || x.v === "[" || x.v === "{" || x.v === ";") return false;
      if (x.v === ":") c++;
      else if (x.v === "?") { if (c > 0) c--; else return true; }
    }
    return false;
  }
  const paramsAt = new Set<number>();
  /** Whether the `(` at i opens parameters (of a function, method or arrow) rather than an expression or a call. */
  function isParams(i: number): boolean {
    if (paramsAt.has(i)) return true;
    const p = at(i - 1), m = closeOf(i), after = at(m + 1);
    if (p && (p.v === "function" || (p.v === "catch" && !is(i - 2, ".")))) return true;
    if (p && p.k === "id" && (is(i - 2, "function") || (is(i - 2, "*") && is(i - 3, "function")))) return true;
    if (p && p.v === "*" && is(i - 2, "function")) return true;
    if (after && after.v === "=>") return true;
    const bodyAfter = (): boolean => {
      if (!after) return false;
      if (after.v === "{") return true;
      if (after.v === ":" && !ternaryPending(i)) { const e = skipType(m + 2); return is(e, "{") || is(e, "=>"); }
      return false;
    };
    if (p && ((p.k === "id" && (!KEYWORDS.has(p.v) || is(i - 2, "{") || is(i - 2, ","))) || p.k === "str" || p.k === "num" || p.v === "]") && !is(i - 2, ".") && !is(i - 2, "new")) return bodyAfter() && !(p.k === "id" && p.v === "case");
    if (!operandEnd(p) && !(p && p.v === ">")) return !!after && after.v === ":" && !ternaryPending(i) && !(p && p.v === "case") && is(skipType(m + 2), "=>");
    return false;
  }

  /** Takes the annotations out of the parameters between the parenthesis at i and its closer. */
  function processParams(i: number): void {
    const m = closeOf(i);
    let j = i + 1;
    while (j < m) {
      // one parameter
      if (is(j, "this") && is(j + 1, ":")) { const e = skipType(j + 2); remove(j, e - 1 + (is(e, ",") ? 1 : 0)); j = e + 1; continue; }
      if (at(j)?.k === "id" && ["public", "private", "protected", "readonly", "override"].includes(at(j)!.v) && (at(j + 1)?.k === "id" || is(j + 1, "{") || is(j + 1, "["))) throw unsupported("parameter property");
      if (is(j, "...")) j++;
      if (at(j)?.k === "id") j++;
      else if (is(j, "{") || is(j, "[")) j = closeOf(j) + 1;
      if (is(j, "?")) { remove(j, j); j++; }
      if (is(j, ":")) { const e = skipType(j + 1); remove(j, e - 1); j = e; }
      // to the next top-level comma
      while (j < m && !is(j, ",")) { j = is(j, "(") || is(j, "[") || is(j, "{") ? closeOf(j) + 1 : j + 1; }
      j++;
    }
  }
  /** The `: T` after the parameters closed at m, if there is one in a place for it. */
  function returnType(m: number): number {
    if (is(m + 1, ":")) { const e = skipType(m + 2); remove(m + 1, e - 1); return e; }
    return m + 1;
  }
  const statementEnd = (j: number): number => {
    for (let k = j; k < n; k++) {
      if (is(k, "{") || is(k, "(") || is(k, "[")) k = closeOf(k);
      if (is(k, ";")) return k;
      const nx = t[k + 1];
      if (!nx || (nx.nl && !CONTINUES.has(t[k]!.v) && !CONTINUES.has(nx.v))) return k;
    }
    return n - 1;
  };
  const isStatementStart = (i: number): boolean => i === 0 || is(i - 1, ";") || is(i - 1, "{") || is(i - 1, "}") || (t[i]!.nl && !CONTINUES.has(t[i - 1]!.v));
  /** A declaration that is only types, starting at token `start`, its keyword at k: the index after it, or -1. */
  function typeOnly(start: number, k: number): number {
    const x = at(k);
    if (!x || x.k !== "id") return -1;
    const nx = at(k + 1);
    switch (x.v) {
      case "interface": {
        if (!nx || nx.k !== "id" || nx.nl) return -1;
        let b = k + 2;
        while (b < n && !is(b, "{")) b++;
        const e = closeOf(b);
        remove(start, e);
        return e + 1;
      }
      case "type": {
        if (!nx || nx.k !== "id" || nx.nl) return -1;
        let j = k + 2;
        if (is(j, "<")) { const e = skipAngle(j); if (e < 0) return -1; j = e; }
        if (!is(j, "=")) return -1;
        let e = skipType(j + 1);
        if (is(e, ";")) e++;
        remove(start, e - 1);
        return e;
      }
      case "declare": {
        if (!nx || nx.k !== "id" || nx.nl) return -1;
        let e: number;
        if (["class", "namespace", "module", "global", "enum", "interface", "abstract"].includes(nx.v)) {
          let b = k + 2;
          while (b < n && !is(b, "{") && !is(b, ";")) b++;
          e = is(b, "{") ? closeOf(b) : b;
        } else e = statementEnd(k + 1);
        remove(start, e);
        return e + 1;
      }
    }
    return -1;
  }

  const declDepths: number[] = [];
  const stack: ("(" | "[" | "{" | "class")[] = [];
  const classBraces = new Set<number>();
  /** A binding at j with its `!` and annotation; the index after them. */
  function binding(j: number): number {
    if (at(j)?.k === "id") j++;
    else if (is(j, "{") || is(j, "[")) j = closeOf(j) + 1;
    else return j;
    if (is(j, "!") && is(j + 1, ":")) { remove(j, j); j++; }
    if (is(j, ":")) { const e = skipType(j + 1); remove(j, e - 1); j = e; }
    return j;
  }
  /** The heritage of a class at i: type arguments and `implements` taken out; the index of its `{`. */
  function classHeritage(i: number): number {
    let j = i + 1;
    if (at(j)?.k === "id" && !["extends", "implements"].includes(at(j)!.v)) j++;
    if (is(j, "<")) { const e = skipAngle(j); if (e > 0) { remove(j, e - 1); j = e; } }
    while (j < n && !is(j, "{")) {
      if (is(j, "implements")) {
        const start = j;
        j++;
        for (;;) { j = skipType(j); if (is(j, ",")) j++; else break; }
        remove(start, j - 1);
        continue;
      }
      if (is(j, "<")) { const e = skipAngle(j); if (e > 0 && (is(e, "{") || is(e, "implements"))) { remove(j, e - 1); j = e; continue; } }
      if (is(j, "(") || is(j, "[")) { j = closeOf(j) + 1; continue; }
      j++;
    }
    return j;
  }
  const MEMBER_MODS = new Set(["public", "private", "protected", "readonly", "override", "declare", "abstract", "static", "accessor", "async", "get", "set"]);
  /** A class member at i: modifiers, optionality and annotations taken out (a whole member that is only a type, or has no body, goes). The index to go on from. */
  function member(i: number): number {
    let j = i, whole = false;
    for (; j < n; j++) {
      const x = t[j]!, nx = at(j + 1);
      if (x.k !== "id" || !MEMBER_MODS.has(x.v) || !nx || (nx.k === "p" && ["(", "=", ";", ":", "?", "!", "}", "<", "{"].includes(nx.v)) || nx.nl) break;
      if (x.v === "declare" || x.v === "abstract") whole = true;
      if (!["static", "accessor", "async", "get", "set"].includes(x.v)) remove(j, j);
    }
    if (is(j, "*")) j++;
    const nameAt = j;
    if (is(j, "[")) {
      const m = closeOf(j);
      // an index signature: [key: string]: T
      if (at(j + 1)?.k === "id" && is(j + 2, ":")) { remove(i, statementEnd(m)); return statementEnd(m) + 1; }
      j = m + 1;
    } else if (at(j) && (at(j)!.k === "id" || at(j)!.k === "str" || at(j)!.k === "num")) j++;
    else return nameAt;
    if ((is(j, "?") || is(j, "!")) && !is(j - 1, "?")) { remove(j, j); j++; }
    if (is(j, "<")) { const e = skipAngle(j); if (e > 0 && is(e, "(")) { remove(j, e - 1); j = e; } }
    if (is(j, "(")) {
      processParams(j);
      const m = closeOf(j);
      const body = returnType(m);
      if (!is(body, "{")) { const e = statementEnd(m); remove(i, e); return e + 1; }
      if (whole) { remove(i, closeOf(body)); return closeOf(body) + 1; }
      return j; // (the walk goes on through the parameters, whose defaults may have types in them)
    }
    if (is(j, ":")) { const e = skipType(j + 1); remove(j, e - 1); j = e; }
    if (whole) { const e = statementEnd(j - 1 >= 0 ? j - 1 : j); remove(i, Math.max(e, j - 1)); return Math.max(e, j - 1) + 1; }
    return j;
  }

  let memberStart = false;
  let closedBlock = false;
  for (let i = 0; i < n;) {
    if (jump[i]) { i = jump[i]!; continue; }
    const x = t[i]!, prev = t[i - 1];
    // A class member begins where the class's own level has a new line, `;` or a method's end.
    if (stack[stack.length - 1] === "class") {
      const startOf = memberStart || (prev && (is(i - 1, ";") || (closedBlock && is(i - 1, "}")) || (x.nl && operandEnd(prev) && !CONTINUES.has(x.v) && x.k !== "p")));
      if (startOf && !(x.k === "p" && x.v === "}") && (x.k === "id" || x.k === "str" || x.k === "num" || x.v === "[" || x.v === "*")) {
        memberStart = false;
        const e = member(i);
        if (e > i) { i = e; closedBlock = false; continue; }
      }
      memberStart = false;
    }
    closedBlock = false;
    if (x.k === "p") {
      const v = x.v;
      if (v === "(" || v === "[") {
        if (v === "(" && isParams(i)) { processParams(i); returnType(closeOf(i)); }
        stack.push(v);
      } else if (v === "{") {
        stack.push(classBraces.has(i) ? "class" : "{");
        if (classBraces.has(i)) memberStart = true;
      } else if (v === ")" || v === "]" || v === "}") {
        const top = stack.pop();
        while (declDepths.length && declDepths[declDepths.length - 1]! > stack.length) declDepths.pop();
        if (v === "}" && top === "{") closedBlock = !!prev && !(t[match[i]! - 1] && ["=", "(", ",", ":", "?", "[", "return", "..."].includes(t[match[i]! - 1]!.v));
      } else if (v === ";") {
        if (declDepths.length && declDepths[declDepths.length - 1] === stack.length) declDepths.pop();
      } else if (v === ",") {
        if (declDepths.length && declDepths[declDepths.length - 1] === stack.length) { const j = binding(i + 1); if (j > i + 1) { i = j; continue; } }
      } else if (v === "<") {
        const e = skipAngle(i);
        const starts = !prev || (prev.k === "p" && prev.v !== ")" && prev.v !== "]" && prev.v !== "}" && prev.v !== ">");
        if (e > 0 && ((starts && is(e, "(")) || (prev && operandEnd(prev) && prev.k === "id" && (is(e, "(") || at(e)?.k === "tmpl" || (is(i - 2, "new") || (is(i - 2, ".") && is(i - 3, "new"))))))) {
          remove(i, e - 1);
          if (is(e, "(")) {
            const m = closeOf(e), after = at(m + 1);
            if (after && (after.v === "{" || after.v === "=>" || (after.v === ":" && !ternaryPending(e) && (is(skipType(m + 2), "{") || is(skipType(m + 2), "=>"))))) paramsAt.add(e);
          }
        }
      } else if (v === "!" && prev && x.s === prev.e && (prev.k === "id" ? (!NONOPERAND.has(prev.v) || is(i - 2, ".")) : prev.v === ")" || prev.v === "]") && !(at(i + 1)?.v === "=" && at(i + 1)!.s === x.e)) {
        remove(i, i);
      }
      i++;
      continue;
    }
    if (x.k === "id") {
      const v = x.v, stmt = isStatementStart(i) && !is(i - 1, ".");
      if ((v === "as" || v === "satisfies") && prev && (operandEnd(prev) || (prev.v === "!" && prev.s !== x.s && t[i - 2] !== undefined && prev.s === t[i - 2]!.e)) && !is(i - 1, ".") && !(prev.v === "}" && x.nl)) {
        const e = skipType(i + 1);
        remove(i, e - 1);
        i = e;
        continue;
      }
      if (stmt && v === "export") {
        let j = i + 1;
        const isDefault = is(j, "default");
        if (isDefault) j++;
        if (is(j, "type") && (is(j + 1, "{") || is(j + 1, "*"))) { const e = statementEnd(j); remove(i, e); i = e + 1; continue; }
        if (is(j, "=")) throw unsupported("export assignment");
        if (is(j, "import")) throw unsupported("import equals declaration");
        if (is(j, "enum") || (is(j, "const") && is(j + 1, "enum"))) throw unsupported("enum");
        if (is(j, "namespace") && at(j + 1)?.k === "id") throw unsupported("namespace");
        const e = typeOnly(i, j);
        if (e > 0) { i = e; continue; }
        if (is(j, "abstract") && is(j + 1, "class")) { remove(j, j); i = j + 1; continue; }
        if (is(j, "{") && !isDefault) { i = exportBraces(j); continue; }
      }
      if (stmt && v === "import" && !is(i + 1, "(") && !is(i + 1, ".")) {
        let j = i + 1;
        if (is(j, "type") && (is(j + 1, "{") || is(j + 1, "*") || (at(j + 1)?.k === "id" && !is(j + 1, "from")) || (is(j + 1, "from") && is(j + 2, "from")))) { const e = statementEnd(j); remove(i, e); i = e + 1; continue; }
        if (at(j)?.k === "id" && is(j + 1, "=")) throw unsupported("import equals declaration");
        for (; j < n && !is(j, "{") && at(j)?.k !== "str" && !is(j, "from"); j++);
        if (is(j, "{")) { i = exportBraces(j); continue; }
        i++;
        continue;
      }
      if (stmt && ["type", "interface", "declare"].includes(v)) {
        const e = typeOnly(i, i);
        if (e > 0) { i = e; continue; }
      }
      if (stmt && (v === "enum" || (v === "const" && is(i + 1, "enum"))) && at(v === "enum" ? i + 1 : i + 2)?.k === "id") throw unsupported("enum");
      if (stmt && (v === "namespace" || v === "module") && at(i + 1)?.k === "id" && is(i + 2, "{") && !t[i + 1]!.nl) throw unsupported("namespace");
      if (stmt && v === "abstract" && is(i + 1, "class")) { remove(i, i); i++; continue; }
      if (v === "class" && !is(i - 1, ".") && !is(i + 1, ":") && !is(i + 1, ",") && !is(i + 1, ")") && !is(i + 1, "=") && !is(i + 1, "(")) { const b = classHeritage(i); if (is(b, "{")) classBraces.add(b); i++; continue; }
      if (v === "function" && !is(i - 1, ".")) {
        let j = i + 1;
        if (is(j, "*")) j++;
        if (at(j)?.k === "id" && !is(j, "(")) j++;
        if (is(j, "<")) { const e = skipAngle(j); if (e > 0) { remove(j, e - 1); j = e; } }
        if (is(j, "(")) {
          paramsAt.add(j);
          processParams(j);
          const e = returnType(closeOf(j));
          if (!is(e, "{")) {
            // an overload or a declaration with no body
            const e2 = statementEnd(closeOf(j));
            let start = i;
            if (is(i - 1, "default") && is(i - 2, "export")) start = i - 2; else if (is(i - 1, "export")) start = i - 1;
            remove(start, e2);
            i = e2 + 1;
            continue;
          }
        }
        i++;
        continue;
      }
      if ((v === "const" || v === "let" || v === "var") && !is(i - 1, ".") && at(i + 1) && (at(i + 1)!.k === "id" || is(i + 1, "{") || is(i + 1, "["))) {
        declDepths.push(stack.length);
        const j = binding(i + 1);
        i = j > i + 1 ? j : i + 1;
        continue;
      }
      if (v === "of" || v === "in") { if (declDepths.length && declDepths[declDepths.length - 1] === stack.length) declDepths.pop(); }
    }
    i++;
  }
  /** `{ a, type B, c as d }` of an import or export: the `type` entries go; the index after the braces. */
  function exportBraces(b: number): number {
    const m = closeOf(b);
    for (let j = b + 1; j < m;) {
      let e = j;
      while (e < m && !is(e, ",")) e++;
      if (is(j, "type") && j + 1 < e && !is(j + 1, "as") && (at(j + 1)?.k === "id" || at(j + 1)?.k === "str")) remove(j, is(e, ",") ? e : e - 1);
      j = e + 1;
    }
    return m + 1;
  }

  // The expressions inside templates are read on their own.
  for (const x of t) {
    if (x.k !== "tmpl" || !x.v.includes("${")) continue;
    for (let i = x.s + 1; i < x.e - 1;) {
      if (src[i] === "\\") { i += 2; continue; }
      if (src[i] === "$" && src[i + 1] === "{") {
        const start = i + 2;
        let depth = 1;
        i = start;
        while (i < x.e && depth > 0) {
          const d = src[i]!;
          if (d === "{") depth++;
          else if (d === "}") depth--;
          else if (d === "`") { i = skipTemplate(src, i); continue; } else if (d === "'" || d === '"') { i++; while (i < x.e && src[i] !== d) i += src[i] === "\\" ? 2 : 1; }
          i++;
        }
        const inner = src.slice(start, i - 1), done = stripTypes(inner);
        if (done !== inner) for (let a = 0; a < inner.length; a++) if (done[a] !== inner[a]) { let b = a; while (b < inner.length && done[b] !== inner[b]) b++; cuts.push([start + a, start + b]); a = b; }
      } else i++;
    }
  }
  if (cuts.length === 0) return src;
  cuts.sort((a, b) => a[0] - b[0]);
  let out = "", pos = 0;
  for (const [a, b] of cuts) {
    if (b <= pos) continue;
    const from = Math.max(a, pos);
    out += src.slice(pos, from) + src.slice(from, b).replace(/[^\n\r]/g, " ");
    pos = b;
  }
  return out + src.slice(pos);
}
