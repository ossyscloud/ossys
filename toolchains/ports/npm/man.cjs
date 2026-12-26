#!/usr/bin/env node
// ossys-man: shows a manual page, for `npm help <topic>` and any page written with the man macros as npm's are
// (.TH, .SH, .SS, .P, .PP, .LP, .IP, .TP, .RS, .RE, .nf, .fi, .br, .sp; \fB, \fI, \fR, \fP and the usual named
// characters). OSSys has no groff: this lays the page out itself, filled to the terminal's width, bold and underlined
// on a terminal, and pages it through less (or $PAGER). Pages are found in $MANPATH, else /usr/share/man and npm's
// own (/usr/lib/node_modules/npm/man), as name.N or name.N.gz; `man N name` looks in section N only; a path is read as
// it is. Installed as npm's bin/ossys-man.cjs by OSSys's toolchains/ports/npm/build.sh (from man.cjs), which npm help
// runs (npm-help.patch); not as /usr/bin/man, which is Linux's man for the members of its group. Required as a module,
// it gives plainText(page source): the page laid out as plain lines, which npm help-search searches (npm-help.patch).
"use strict";
/* global process, require, module */
/* eslint-disable @typescript-eslint/no-require-imports -- (a CommonJS program: it is installed as /usr/bin/man) */
/* eslint-disable no-control-regex -- (\x01 to \x03 mark the fonts in a line being laid out) */
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawn } = require("node:child_process");

function find(name, section) {
  if (name.includes("/")) return fs.existsSync(name) ? name : null;
  const dirs = (process.env.MANPATH || "/usr/share/man:/usr/local/share/man:/usr/lib/node_modules/npm/man").split(":").filter(Boolean);
  for (const sec of section ? [section] : ["1", "8", "5", "7", "2", "3", "4", "6"]) {
    for (const d of dirs) {
      for (const f of [`${name}.${sec}`, `${name}.${sec}.gz`]) {
        const p = path.join(d, `man${sec}`, f);
        if (fs.existsSync(p)) return p;
      }
    }
  }
  return null;
}
const NAMED = { bu: "•", em: "—", en: "–", la: "⟨", ra: "⟩", lq: "“", rq: "”", aq: "'", dq: '"', co: "©", rg: "®", tm: "™", mi: "-", hy: "-", lB: "[", rB: "]", rs: "\\", ti: "~", ha: "^", ga: "`", "<=": "≤", ">=": "≥", "->": "→", "<-": "←", de: "°", sc: "§", ct: "¢", Fo: "«", Fc: "»", fo: "‹", fc: "›", oq: "‘", cq: "’", ul: "_" };

/** A line's text with its escapes made characters, and its font changes made markers (\x01 bold, \x02 underline, \x03 plain). */
function inline(s) {
  let out = "", font = "R", prev = "R";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== "\\") { out += c; continue; }
    const n = s[++i];
    if (n === undefined) break;
    if (n === "f") {
      let f = s[++i];
      if (f === "(") { f = s.slice(i + 1, i + 3); i += 2; } else if (f === "[") { const e = s.indexOf("]", i); f = s.slice(i + 1, e); i = e; }
      const next = f === "P" ? prev : f;
      prev = font; font = next;
      out += font === "B" ? "\x01" : font === "I" ? "\x02" : "\x03";
    } else if (n === "(") { out += NAMED[s.slice(i + 1, i + 3)] ?? ""; i += 2; }
    else if (n === "[") { const e = s.indexOf("]", i); out += NAMED[s.slice(i + 1, e)] ?? ""; i = e; }
    else if (n === "-" || n === "e" || n === "\\") out += n === "-" ? "-" : "\\";
    else if (n === "&" || n === ")" || n === "c" || n === "%") { /* nothing */ }
    else if (n === " " || n === "~" || n === "0") out += "\u00a0";
    else if (n === "*") { i += s[i + 1] === "(" ? 3 : 1; }
    else if (n === "s") { i += s[i + 1] === "-" || s[i + 1] === "+" ? 2 : 1; }
    else out += n;
  }
  return out;
}
const visible = (s) => s.replace(/[\x01\x02\x03]/g, "");

/** A page's source laid out `width` wide: its title (from .TH) and its lines, bold and underlined if `tty`. */
function layout(text, { width, tty, name = "", section = null }) {
  const BOLD = tty ? "\x1b[1m" : "", ULINE = tty ? "\x1b[4m" : "", PLAIN = tty ? "\x1b[0m" : "";
  const styled = (s) => s.replace(/\x01/g, PLAIN + BOLD).replace(/\x02/g, PLAIN + ULINE).replace(/\x03/g, PLAIN) + PLAIN;
  const lines = [];
  let indent = 7, stack = [], fill = true, words = [], hang = null, title = "";
  const emit = (s = "") => lines.push(s.replace(/[ \t]+$/, ""));
  function flush() {
    if (!words.length) { if (hang !== null) { emit(" ".repeat(Math.max(0, indent - hang.width)) + styled(hang.text)); hang = null; } return; }
    let first = true, line = "", len = 0;
    const lead = () => " ".repeat(indent);
    const push = () => { emit(line.replace(/\u00a0/g, " ")); line = ""; len = 0; first = false; };
    for (const w of words) {
      const wl = visible(w).length;
      if (len === 0) {
        if (first && hang !== null) {
          const tag = " ".repeat(Math.max(0, indent - hang.width)) + styled(hang.text);
          const tagLen = Math.max(0, indent - hang.width) + visible(hang.text).length;
          if (tagLen < indent) { line = tag + " ".repeat(indent - tagLen); len = indent; }
          else { emit(tag); line = lead(); len = indent; }
          hang = null;
        } else { line = lead(); len = indent; }
        line += styled(w); len += wl;
      } else if (len + 1 + wl > width) { push(); line = lead() + styled(w); len = indent + wl; }
      else { line += " " + styled(w); len += 1 + wl; }
    }
    if (len) push();
    words = [];
  }
  function para() { flush(); if (lines.length && lines[lines.length - 1] !== "") emit(); }
  const argsOf = (s) => (s.match(/"[^"]*"|\S+/g) ?? []).map((a) => a.replace(/^"|"$/g, ""));

  const src = text.split("\n");
  for (let k = 0; k < src.length; k++) {
    const raw = src[k];
    if (raw.startsWith(".\\\"") || raw.startsWith("'\\\"")) continue;
    if (/^[.']/.test(raw)) {
      const [, req, rest = ""] = raw.match(/^[.']\s*(\S+)\s*(.*)$/) ?? [];
      switch (req) {
        case "TH": { const a = argsOf(rest); title = `${a[0] ?? name}(${a[1] ?? section ?? ""})`; break; }
        case "SH": para(); emit(styled("\x01" + inline(argsOf(rest).join(" ") || src[++k] || ""))); indent = 7; stack = []; break;
        case "SS": para(); emit("   " + styled("\x01" + inline(argsOf(rest).join(" ") || src[++k] || ""))); indent = 7; stack = []; break;
        case "P": case "PP": case "LP": para(); indent = stack.length ? indent : 7; break;
        case "RS": flush(); stack.push(indent); indent += Number(argsOf(rest)[0] ?? 7) || 0; if (!rest.trim()) indent += 0; break;
        case "RE": flush(); indent = stack.length ? stack.pop() : 7; break;
        case "IP": { para(); const a = argsOf(rest); const tag = inline(a[0] ?? ""); const w = Number(a[1] ?? 4) || 4; indent = (stack.length ? stack[stack.length - 1] : 7) + w; hang = { text: tag, width: w }; break; }
        case "TP": { para(); const tag = inline(src[++k] ?? ""); indent = (stack.length ? stack[stack.length - 1] : 7) + 7; hang = { text: tag, width: 7 }; break; }
        case "nf": flush(); fill = false; break;
        case "fi": fill = true; break;
        case "br": flush(); break;
        case "sp": para(); break;
        case "B": case "I": words.push(...inline(argsOf(rest).join(" ")).split(/\s+/).filter(Boolean).map((w) => (req === "B" ? "\x01" : "\x02") + w + "\x03")); break;
        default: break;
      }
      continue;
    }
    if (!fill) { flush(); emit(" ".repeat(indent) + styled(inline(raw)).replace(/\u00a0/g, " ")); continue; }
    if (!raw.trim()) { para(); continue; }
    words.push(...inline(raw).split(/[ \t]+/).filter(Boolean));
  }
  flush();
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return { title, lines };
}

/** A page's source as plain text, 80 columns wide, without its title line (for npm help-search). */
function plainText(source) { return layout(source, { width: 78, tty: false }).lines.map((l) => l.trim()).join("\n"); }

function main() {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  if (!args.length || args[0] === "-h" || args[0] === "--help") {
    process.stderr.write("usage: ossys-man [section] name | ossys-man file\n");
    process.exit(args.length ? 0 : 1);
  }
  const section = /^\d+$/.test(args[0]) && args.length > 1 ? args.shift() : null;
  const name = args[0];
  const file = find(name, section);
  if (!file) {
    process.stderr.write(`No manual entry for ${name}${section ? ` in section ${section}` : ""}\n`);
    process.exit(16);
  }
  let text = fs.readFileSync(file);
  if (file.endsWith(".gz")) text = zlib.gunzipSync(text);
  const tty = process.stdout.isTTY;
  const width = Math.max(40, Math.min(120, (tty && process.stdout.columns) || Number(process.env.COLUMNS) || 80) - 2);
  const { title, lines } = layout(text.toString("utf8"), { width, tty, name, section });
  const head = title ? `${title}${" ".repeat(Math.max(1, width - title.length * 2))}${title}` : "";
  const page = (head ? `${head}\n\n` : "") + lines.join("\n") + "\n";
  if (!tty) { process.stdout.write(page); return; }
  const pager = process.env.MANPAGER || process.env.PAGER || "less -R";
  const [cmd, ...pargs] = pager.split(/\s+/);
  const p = spawn(cmd, pargs, { stdio: ["pipe", "inherit", "inherit"] });
  p.on("error", () => process.stdout.write(page));
  p.stdin.on("error", () => {});
  p.stdin.end(page);
  p.on("exit", (code) => process.exit(code ?? 0));
}

if (require.main === module) main();
else module.exports = { plainText };
