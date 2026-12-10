/* Mechanism: a small JSON reader (enough for puzzles, builds and progress) and the writing of
   numbers and strings. OSSys's own, BSD-3-Clause. */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mechanism.h"

const Json *Json::get(const char *key) const {
  if (type != OBJ) return nullptr;
  for (size_t i = 0; i < keys.size(); i++)
    if (keys[i] == key) return &items[i];
  return nullptr;
}

double Json::number(const char *key, double fallback) const {
  const Json *v = get(key);
  return v && v->type == NUM ? v->num : fallback;
}

std::string Json::string(const char *key, const char *fallback) const {
  const Json *v = get(key);
  return v && v->type == STR ? v->str : std::string(fallback);
}

bool Json::boolean(const char *key, bool fallback) const {
  const Json *v = get(key);
  return v && v->type == BOOL ? v->b : fallback;
}

namespace {
struct Reader {
  const char *p, *end;
  std::string error;
  int line = 1;

  void space() {
    while (p < end && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) {
      if (*p == '\n') line++;
      p++;
    }
  }
  bool fail(const char *why) {
    if (error.empty()) error = std::string(why) + " at line " + std::to_string(line);
    return false;
  }
  bool word(const char *w) {
    size_t n = strlen(w);
    if ((size_t)(end - p) < n || memcmp(p, w, n)) return fail("unexpected text");
    p += n;
    return true;
  }
  static void utf8(std::string &out, unsigned c) {
    if (c < 0x80) out += (char)c;
    else if (c < 0x800) { out += (char)(0xc0 | c >> 6); out += (char)(0x80 | (c & 63)); }
    else if (c < 0x10000) { out += (char)(0xe0 | c >> 12); out += (char)(0x80 | ((c >> 6) & 63)); out += (char)(0x80 | (c & 63)); }
    else { out += (char)(0xf0 | c >> 18); out += (char)(0x80 | ((c >> 12) & 63)); out += (char)(0x80 | ((c >> 6) & 63)); out += (char)(0x80 | (c & 63)); }
  }
  bool hex4(unsigned &v) {
    if (end - p < 4) return fail("short \\u escape");
    v = 0;
    for (int i = 0; i < 4; i++) {
      char c = *p++;
      v <<= 4;
      if (c >= '0' && c <= '9') v |= (unsigned)(c - '0');
      else if (c >= 'a' && c <= 'f') v |= (unsigned)(c - 'a' + 10);
      else if (c >= 'A' && c <= 'F') v |= (unsigned)(c - 'A' + 10);
      else return fail("bad \\u escape");
    }
    return true;
  }
  bool string(std::string &out) {
    p++; /* the quote */
    while (p < end && *p != '"') {
      char c = *p++;
      if (c == '\n') return fail("a line break inside a string");
      if (c != '\\') { out += c; continue; }
      if (p >= end) break;
      char e = *p++;
      switch (e) {
      case '"': case '\\': case '/': out += e; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case 'u': {
        unsigned v = 0;
        if (!hex4(v)) return false;
        if (v >= 0xd800 && v < 0xdc00 && end - p >= 6 && p[0] == '\\' && p[1] == 'u') {
          p += 2;
          unsigned lo = 0;
          if (!hex4(lo)) return false;
          v = 0x10000 + ((v - 0xd800) << 10) + (lo - 0xdc00);
        }
        utf8(out, v);
        break;
      }
      default: return fail("bad escape");
      }
    }
    if (p >= end) return fail("a string not ended");
    p++;
    return true;
  }
  bool value(Json &v, int depth) {
    if (depth > 64) return fail("nested too deeply");
    space();
    if (p >= end) return fail("unexpected end");
    char c = *p;
    if (c == '{') {
      v.type = Json::OBJ;
      p++;
      space();
      if (p < end && *p == '}') { p++; return true; }
      for (;;) {
        space();
        if (p >= end || *p != '"') return fail("expected a name in quotes");
        std::string k;
        if (!string(k)) return false;
        space();
        if (p >= end || *p != ':') return fail("expected ':'");
        p++;
        v.keys.push_back(k);
        v.items.emplace_back();
        if (!value(v.items.back(), depth + 1)) return false;
        space();
        if (p < end && *p == ',') { p++; continue; }
        if (p < end && *p == '}') { p++; return true; }
        return fail("expected ',' or '}'");
      }
    }
    if (c == '[') {
      v.type = Json::ARR;
      p++;
      space();
      if (p < end && *p == ']') { p++; return true; }
      for (;;) {
        v.items.emplace_back();
        if (!value(v.items.back(), depth + 1)) return false;
        space();
        if (p < end && *p == ',') { p++; continue; }
        if (p < end && *p == ']') { p++; return true; }
        return fail("expected ',' or ']'");
      }
    }
    if (c == '"') { v.type = Json::STR; return string(v.str); }
    if (c == 't') { v.type = Json::BOOL; v.b = true; return word("true"); }
    if (c == 'f') { v.type = Json::BOOL; v.b = false; return word("false"); }
    if (c == 'n') { v.type = Json::NUL; return word("null"); }
    if (c == '-' || (c >= '0' && c <= '9')) {
      char buf[64];
      size_t n = 0;
      while (p < end && n < sizeof buf - 1 && strchr("+-0123456789.eE", *p)) buf[n++] = *p++;
      buf[n] = 0;
      char *stop;
      v.type = Json::NUM;
      v.num = strtod(buf, &stop);
      if (*stop) return fail("a bad number");
      return true;
    }
    return fail("unexpected character");
  }
};
} // namespace

bool json_parse(const std::string &text, Json &out, std::string &error) {
  Reader r{text.data(), text.data() + text.size(), "", 1};
  out = Json();
  if (!r.value(out, 0)) { error = r.error; return false; }
  r.space();
  if (r.p != r.end) { error = "text after the end at line " + std::to_string(r.line); return false; }
  return true;
}

std::string json_quote(const std::string &s) {
  std::string out = "\"";
  for (unsigned char c : s) {
    if (c == '"' || c == '\\') { out += '\\'; out += (char)c; }
    else if (c == '\n') out += "\\n";
    else if (c < 0x20) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); out += b; }
    else out += (char)c;
  }
  return out + "\"";
}

std::string json_num(double v) {
  char b[32];
  if (fabs(v - round(v)) < 1e-6) snprintf(b, sizeof b, "%.0f", round(v));
  else snprintf(b, sizeof b, "%.4g", v);
  if (!strcmp(b, "-0")) return "0";
  /* %.4g may give 1e+01 for larger values: use plain notation with two decimals then */
  if (strchr(b, 'e')) snprintf(b, sizeof b, "%.2f", v);
  return b;
}

bool read_file(const std::string &path, std::string &out) {
  FILE *f = fopen(path.c_str(), "rb");
  if (!f) return false;
  char buf[8192];
  size_t n;
  out.clear();
  while ((n = fread(buf, 1, sizeof buf, f)) > 0) out.append(buf, n);
  fclose(f);
  return true;
}
