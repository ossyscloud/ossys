// A parser for the subset of WIT that OSSys interfaces use: packages, interfaces, `use`,
// type aliases, records, enums, flags, resources with methods, and functions.
// Not supported (rejected with an error): worlds, variants, constructors, static methods,
// nested packages. Swap this for wasm-tools once it is in the toolchain.

export type Type =
  | { k: "prim"; name: Prim }
  | { k: "list"; t: Type }
  | { k: "option"; t: Type }
  | { k: "result"; ok: Type | null; err: Type | null }
  | { k: "tuple"; ts: Type[] }
  | { k: "borrow"; t: Type }
  | { k: "ref"; name: string };

export const PRIMS = [
  "bool", "u8", "u16", "u32", "u64", "s8", "s16", "s32", "s64", "f32", "f64", "char", "string",
] as const;
export type Prim = (typeof PRIMS)[number];

export interface Func {
  name: string;
  docs: string;
  params: { name: string; type: Type }[];
  result: Type | null;
}

export type TypeDef =
  | { k: "alias"; name: string; docs: string; type: Type }
  | { k: "record"; name: string; docs: string; fields: { name: string; type: Type }[] }
  | { k: "enum"; name: string; docs: string; cases: string[] }
  | { k: "flags"; name: string; docs: string; names: string[] }
  | { k: "resource"; name: string; docs: string; methods: Func[] };

export interface Use {
  /** Full interface id, e.g. "ossys:fs/types@0.2.1". */
  from: string;
  names: { name: string; as: string }[];
}

export interface Interface {
  /** Full id, e.g. "ossys:fs/filesystem@0.2.1". */
  id: string;
  pkg: string; // "fs"
  name: string; // "filesystem"
  docs: string;
  uses: Use[];
  types: TypeDef[];
  funcs: Func[];
}

interface Token {
  t: "id" | "punct" | "pkgid" | "eof";
  v: string;
  docs: string;
  line: number;
}

function tokenize(src: string, file: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  let line = 1;
  let docs: string[] = [];
  const idRe = /^%?[a-z][a-z0-9]*(-[a-z0-9]+)*/;
  const pkgRe = /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*(\/[a-z][a-z0-9-]*)?(@\d+\.\d+\.\d+)?/;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\n") { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (src.startsWith("//", i)) {
      const end = src.indexOf("\n", i);
      const text = src.slice(i, end < 0 ? src.length : end);
      if (text.startsWith("///")) docs.push(text.slice(3).trim());
      i += text.length;
      continue;
    }
    const rest = src.slice(i);
    const pkg = pkgRe.exec(rest);
    const id = idRe.exec(rest);
    let tok: Token;
    if (pkg && pkg[0].length > (id ? id[0].length : 0) && !/^[a-z0-9-]+:\s/.test(rest)) {
      tok = { t: "pkgid", v: pkg[0], docs: "", line };
    } else if (id) {
      tok = { t: "id", v: id[0].replace(/^%/, ""), docs: "", line };
    } else if (src.startsWith("->", i)) {
      tok = { t: "punct", v: "->", docs: "", line };
    } else if ("{}()<>,;:=._".includes(c)) {
      tok = { t: "punct", v: c, docs: "", line };
    } else {
      throw new Error(`${file}:${line}: unexpected character '${c}'`);
    }
    tok.docs = docs.join("\n");
    docs = [];
    out.push(tok);
    i += tok.t === "id" && rest.startsWith("%") ? tok.v.length + 1 : tok.v.length;
  }
  out.push({ t: "eof", v: "", docs: "", line });
  return out;
}

export function parseWit(src: string, file = "<wit>"): Interface[] {
  const toks = tokenize(src, file);
  let p = 0;
  const peek = () => toks[p]!;
  const fail = (msg: string): never => {
    throw new Error(`${file}:${peek().line}: ${msg}`);
  };
  const next = () => toks[p++]!;
  const is = (v: string) => peek().t !== "eof" && peek().v === v;
  const eat = (v: string) => (is(v) ? (p++, true) : false);
  const expect = (v: string) => {
    if (!eat(v)) fail(`expected '${v}', found '${peek().v}'`);
  };
  const ident = () => {
    const t = next();
    if (t.t !== "id") { p--; fail(`expected a name, found '${t.v}'`); }
    return t.v;
  };

  expect("package");
  const pkgTok = next();
  const m = /^([a-z][a-z0-9-]*):([a-z][a-z0-9-]*)@(\d+\.\d+\.\d+)$/.exec(pkgTok.v);
  if (pkgTok.t !== "pkgid" || !m) fail("expected 'package namespace:name@x.y.z;'");
  const [, ns, pkg, version] = m as unknown as [string, string, string, string];
  expect(";");

  function type(): Type {
    const name = ident();
    if ((PRIMS as readonly string[]).includes(name)) return { k: "prim", name: name as Prim };
    if (name === "list" || name === "option" || name === "borrow") {
      expect("<");
      const t = type();
      expect(">");
      return { k: name, t };
    }
    if (name === "tuple") {
      expect("<");
      const ts = [type()];
      while (eat(",")) ts.push(type());
      expect(">");
      return { k: "tuple", ts };
    }
    if (name === "result") {
      if (!eat("<")) return { k: "result", ok: null, err: null };
      const ok = eat("_") ? null : type();
      const err = eat(",") ? type() : null;
      expect(">");
      return { k: "result", ok, err };
    }
    return { k: "ref", name };
  }

  function func(name: string, docs: string): Func {
    expect("func");
    expect("(");
    const params: Func["params"] = [];
    while (!is(")")) {
      const pname = ident();
      expect(":");
      params.push({ name: pname, type: type() });
      if (!eat(",")) break;
    }
    expect(")");
    const result = eat("->") ? type() : null;
    expect(";");
    return { name, docs, params, result };
  }

  function nameList(): string[] {
    const names: string[] = [];
    expect("{");
    while (!is("}")) {
      names.push(ident());
      if (!eat(",")) break;
    }
    expect("}");
    return names;
  }

  const interfaces: Interface[] = [];
  while (peek().t !== "eof") {
    const docs = peek().docs;
    if (!eat("interface")) fail(`only interfaces are supported here, found '${peek().v}'`);
    const name = ident();
    const iface: Interface = {
      id: `${ns}:${pkg}/${name}@${version}`, pkg, name, docs, uses: [], types: [], funcs: [],
    };
    expect("{");
    while (!eat("}")) {
      const d = peek().docs;
      if (eat("use")) {
        const t = next();
        let from: string;
        if (t.t === "pkgid") from = t.v;
        else if (t.t === "id") from = `${ns}:${pkg}/${t.v}@${version}`;
        else from = fail("expected an interface after 'use'");
        expect(".");
        expect("{");
        const names: Use["names"] = [];
        while (!is("}")) {
          const n = ident();
          names.push({ name: n, as: eat("as") ? ident() : n });
          if (!eat(",")) break;
        }
        expect("}");
        expect(";");
        iface.uses.push({ from, names });
      } else if (eat("type")) {
        const n = ident();
        expect("=");
        iface.types.push({ k: "alias", name: n, docs: d, type: type() });
        expect(";");
      } else if (eat("record")) {
        const n = ident();
        const fields: { name: string; type: Type }[] = [];
        expect("{");
        while (!is("}")) {
          const f = ident();
          expect(":");
          fields.push({ name: f, type: type() });
          if (!eat(",")) break;
        }
        expect("}");
        iface.types.push({ k: "record", name: n, docs: d, fields });
      } else if (eat("enum")) {
        const n = ident();
        iface.types.push({ k: "enum", name: n, docs: d, cases: nameList() });
      } else if (eat("flags")) {
        const n = ident();
        const names = nameList();
        if (names.length > 32) fail("flags with more than 32 members are not supported");
        iface.types.push({ k: "flags", name: n, docs: d, names });
      } else if (eat("resource")) {
        const n = ident();
        const methods: Func[] = [];
        if (!eat(";")) {
          expect("{");
          while (!eat("}")) {
            const md = peek().docs;
            const mn = ident();
            expect(":");
            if (is("static")) fail("static resource functions are not supported");
            methods.push(func(mn, md));
          }
        }
        iface.types.push({ k: "resource", name: n, docs: d, methods });
      } else if (is("variant") || is("constructor")) {
        fail(`'${peek().v}' is not supported yet`);
      } else {
        const n = ident();
        expect(":");
        iface.funcs.push(func(n, d));
      }
    }
    interfaces.push(iface);
  }
  return interfaces;
}
