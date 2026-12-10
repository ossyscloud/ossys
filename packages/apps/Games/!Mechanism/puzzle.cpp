/* Mechanism: puzzles and builds read from files, a puzzle's stored solution put in place, the
   sandbox, and progress kept in $HOME/.config/mechanism/progress.json. OSSys's own, BSD-3-Clause.

   A puzzle (Puzzles/NN-name.json):
     { "title": "...", "goal": "one line saying what to do", "hints": ["...", ...], "gravity": 9.8,
       "fixed": [part, ...],                       the puzzle's own parts, which cannot be moved
       "tray": [{part template..., "count": n}],   what the player may place (count -1: any number)
       "win": goal or [goal, ...],                 all must hold
       "solution": [{"part": kind, "x", "y", "angle", "flip"}, ...] }
   A part: {"part": kind, "id", "x", "y", "angle" (degrees), "length", "variant", "flip", "arm",
   "motor", "drop_a", "drop_b", "power" (a switch's id)}. A goal: {"type": "inside", "part", "region":
   [x0, y0, x1, y1], "hold"} | {"type": "bucket", "part", "bucket"} | {"type": "touch", "part",
   "other"} | {"type": "switch", "part"} | {"type": "bell", "part"} | {"type": "lamp", "part"}. */
#include <dirent.h>
#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#include <algorithm>
#include <set>

#include "mechanism.h"

static const char *const ball_names[BALL_KINDS] = { "light", "medium", "heavy", "bouncy" };

bool part_from_json(const Json &j, Part &p, std::string &error) {
  if (j.type != Json::OBJ) { error = "a part is not an object"; return false; }
  std::string kind = j.string("part", "");
  int k = kind_of(kind);
  if (k < 0) { error = "no such part: \"" + kind + "\""; return false; }
  p = Part();
  p.kind = (Kind)k;
  p.id = j.string("id", "");
  p.x = (float)j.number("x", 0);
  p.y = (float)j.number("y", 0);
  p.angle = (float)j.number("angle", 0);
  p.length = (float)j.number("length", 0);
  const Json *v = j.get("variant");
  if (v && v->type == Json::STR) {
    p.variant = -1;
    if (p.kind == K_BALL)
      for (int i = 0; i < BALL_KINDS; i++)
        if (v->str == ball_names[i]) p.variant = i;
    if (p.kind == K_GEAR) p.variant = v->str == "large" ? 1 : v->str == "small" ? 0 : -1;
    if (p.variant < 0) { error = "no such " + kind + ": \"" + v->str + "\""; return false; }
  } else if (v && v->type == Json::NUM) p.variant = (int)v->num;
  p.flip = j.boolean("flip", false);
  p.arm = (float)j.number("arm", 0);
  p.motor = (float)j.number("motor", 0);
  p.drop_a = (float)j.number("drop_a", 2);
  p.drop_b = (float)j.number("drop_b", 2);
  p.power = j.string("power", "");
  part_defaults(p);
  return true;
}

std::string part_to_json(const Part &p) {
  std::string s = "{\"part\": " + json_quote(kinds[p.kind].name);
  if (!p.id.empty()) s += ", \"id\": " + json_quote(p.id);
  s += ", \"x\": " + json_num(p.x) + ", \"y\": " + json_num(p.y);
  if (p.angle != 0) s += ", \"angle\": " + json_num(p.angle);
  if (kinds[p.kind].default_length > 0 && p.length != kinds[p.kind].default_length) s += ", \"length\": " + json_num(p.length);
  if (p.kind == K_BALL) s += std::string(", \"variant\": \"") + ball_names[p.variant] + "\"";
  if (p.kind == K_GEAR) s += std::string(", \"variant\": \"") + (p.variant ? "large" : "small") + "\"";
  if (p.flip) s += ", \"flip\": true";
  if (p.arm > 0) s += ", \"arm\": " + json_num(p.arm);
  if (p.motor != 0) s += ", \"motor\": " + json_num(p.motor);
  if (p.kind == K_PULLEY) s += ", \"drop_a\": " + json_num(p.drop_a) + ", \"drop_b\": " + json_num(p.drop_b);
  if (!p.power.empty()) s += ", \"power\": " + json_quote(p.power);
  return s + "}";
}

static bool goal_from_json(const Json &j, Goal &g, std::string &error) {
  std::string t = j.string("type", "");
  g = Goal();
  g.a = j.string("part", "");
  g.hold = (float)j.number("hold", 0.5);
  if (t == "inside") {
    g.type = G_INSIDE;
    const Json *r = j.get("region");
    if (!r || r->type != Json::ARR || r->items.size() != 4) { error = "an inside goal needs a region [x0, y0, x1, y1]"; return false; }
    g.x0 = (float)r->items[0].num;
    g.y0 = (float)r->items[1].num;
    g.x1 = (float)r->items[2].num;
    g.y1 = (float)r->items[3].num;
  } else if (t == "bucket") { g.type = G_BUCKET; g.b = j.string("bucket", ""); }
  else if (t == "touch") { g.type = G_TOUCH; g.b = j.string("other", ""); }
  else if (t == "switch") g.type = G_SWITCH;
  else if (t == "bell") g.type = G_BELL;
  else if (t == "lamp") g.type = G_LAMP;
  else { error = "no such goal: \"" + t + "\""; return false; }
  if (g.a.empty()) { error = "a goal names no part"; return false; }
  return true;
}

bool puzzle_load(const std::string &path, Puzzle &pz, std::string &error) {
  std::string text;
  if (!read_file(path, text)) { error = std::string("cannot read it: ") + strerror(errno); return false; }
  Json j;
  if (!json_parse(text, j, error)) return false;
  if (j.type != Json::OBJ) { error = "not a puzzle"; return false; }
  pz = Puzzle();
  size_t slash = path.rfind('/');
  pz.file = slash == std::string::npos ? path : path.substr(slash + 1);
  pz.title = j.string("title", "A puzzle");
  pz.goal_text = j.string("goal", "");
  pz.gravity = (float)j.number("gravity", 9.8);
  if (const Json *h = j.get("hints"))
    for (const Json &x : h->items)
      if (x.type == Json::STR) pz.hints.push_back(x.str);
  if (const Json *f = j.get("fixed"))
    for (const Json &x : f->items) {
      Part p;
      if (!part_from_json(x, p, error)) return false;
      p.fixed = true;
      pz.fixed.push_back(p);
    }
  if (const Json *t = j.get("tray"))
    for (const Json &x : t->items) {
      TrayEntry e;
      if (!part_from_json(x, e.part, error)) return false;
      e.part.fixed = false;
      e.count = (int)x.number("count", 1);
      e.used = 0;
      pz.tray.push_back(e);
    }
  if (const Json *w = j.get("win")) {
    if (w->type == Json::OBJ) {
      Goal g;
      if (!goal_from_json(*w, g, error)) return false;
      pz.goals.push_back(g);
    } else
      for (const Json &x : w->items) {
        Goal g;
        if (!goal_from_json(x, g, error)) return false;
        pz.goals.push_back(g);
      }
  }
  if (pz.goals.empty()) { error = "the puzzle has no goal (\"win\")"; return false; }
  if (const Json *s = j.get("solution"))
    for (const Json &x : s->items) {
      Part p;
      if (!part_from_json(x, p, error)) return false;
      p.fixed = false;
      p.tray = (int)x.number("tray", -1);
      pz.solution.push_back(p);
    }
  return true;
}

void puzzle_sandbox(Puzzle &pz) {
  pz = Puzzle();
  pz.file = "";
  pz.title = "Sandbox";
  pz.goal_text = "Build whatever you like: every part, as many as you want.";
  pz.sandbox = true;
  Part floor;
  floor.kind = K_BEAM;
  floor.x = 10;
  floor.y = 0.15f;
  floor.length = 20;
  pz.fixed.push_back(floor);
  for (int k = 0; k < K_COUNT; k++) {
    int variants = k == K_BALL ? BALL_KINDS : k == K_GEAR ? 2 : 1;
    for (int v = 0; v < variants; v++) {
      TrayEntry e;
      e.part.kind = (Kind)k;
      e.part.variant = v;
      e.part.fixed = false;
      if (k == K_GEAR) e.part.arm = v ? 1.8f : 1.2f;
      part_defaults(e.part);
      e.count = -1;
      e.used = 0;
      pz.tray.push_back(e);
    }
  }
}

std::vector<std::string> puzzle_files(const std::string &dir) {
  std::vector<std::string> out;
  DIR *d = opendir(dir.c_str());
  if (!d) return out;
  while (struct dirent *e = readdir(d)) {
    std::string n = e->d_name;
    if (n.size() > 5 && n.compare(n.size() - 5, 5, ".json") == 0 && n[0] != '.') out.push_back(dir + "/" + n);
  }
  closedir(d);
  std::sort(out.begin(), out.end());
  return out;
}

bool placement_ok(const Puzzle &pz, const std::vector<Part> &placed, const Part &p, int ignore) {
  if (!part_in_world(p)) return false;
  for (const Part &q : pz.fixed)
    if (parts_overlap(p, q)) return false;
  for (size_t i = 0; i < placed.size(); i++)
    if ((int)i != ignore && parts_overlap(p, placed[i])) return false;
  return true;
}

bool place_solution(const Puzzle &pz, std::vector<Part> &placed, std::string &why) {
  placed.clear();
  std::vector<int> used(pz.tray.size(), 0);
  for (const Part &s : pz.solution) {
    int t = s.tray;
    if (t < 0)
      for (size_t i = 0; i < pz.tray.size(); i++) {
        const Part &tp = pz.tray[i].part;
        if (tp.kind != s.kind) continue;
        if ((s.kind == K_BALL || s.kind == K_GEAR) && tp.variant != s.variant) continue;
        if (pz.tray[i].count >= 0 && used[i] >= pz.tray[i].count) continue;
        t = (int)i;
        break;
      }
    if (t < 0 || t >= (int)pz.tray.size()) { why = std::string("the tray has no ") + kinds[s.kind].name + " left for it"; return false; }
    if (pz.tray[t].count >= 0 && used[t] >= pz.tray[t].count) { why = "it uses more than the tray holds"; return false; }
    used[t]++;
    Part p = pz.tray[t].part;
    p.x = s.x;
    p.y = s.y;
    p.angle = kinds[p.kind].rotatable ? s.angle : 0;
    if (kinds[p.kind].flippable) p.flip = s.flip;
    p.fixed = false;
    p.tray = t;
    if (!placement_ok(pz, placed, p, -1)) {
      char b[160];
      snprintf(b, sizeof b, "a %s at (%.2f, %.2f) cannot go there", kinds[p.kind].name, p.x, p.y);
      why = b;
      return false;
    }
    placed.push_back(p);
  }
  return true;
}

/* ---- Builds (the sandbox, saved) ---- */

bool build_save(const std::string &path, const Puzzle &pz, const std::vector<Part> &placed, std::string &error) {
  FILE *f = fopen(path.c_str(), "w");
  if (!f) { error = strerror(errno); return false; }
  fprintf(f, "{\n  \"format\": \"mechanism-build\",\n  \"version\": 1,\n  \"gravity\": %s,\n  \"parts\": [", json_num(pz.gravity).c_str());
  for (size_t i = 0; i < placed.size(); i++) fprintf(f, "%s\n    %s", i ? "," : "", part_to_json(placed[i]).c_str());
  fprintf(f, "\n  ]\n}\n");
  bool ok = !ferror(f);
  if (fclose(f) != 0 || !ok) { error = strerror(errno); return false; }
  return true;
}

bool build_load(const std::string &path, Puzzle &pz, std::vector<Part> &placed, std::string &error) {
  std::string text;
  if (!read_file(path, text)) { error = std::string("cannot read it: ") + strerror(errno); return false; }
  Json j;
  if (!json_parse(text, j, error)) return false;
  if (j.string("format", "") != "mechanism-build") { error = "not a Mechanism build"; return false; }
  puzzle_sandbox(pz);
  pz.gravity = (float)j.number("gravity", 9.8);
  if (pz.gravity < 0) pz.gravity = 0;
  if (pz.gravity > 20) pz.gravity = 20;
  placed.clear();
  if (const Json *ps = j.get("parts"))
    for (const Json &x : ps->items) {
      Part p;
      if (!part_from_json(x, p, error)) return false;
      p.fixed = false;
      for (size_t i = 0; i < pz.tray.size(); i++)
        if (pz.tray[i].part.kind == p.kind && (p.kind != K_BALL && p.kind != K_GEAR ? true : pz.tray[i].part.variant == p.variant)) { p.tray = (int)i; break; }
      placed.push_back(p);
    }
  return true;
}

/* ---- Progress ---- */

static std::set<std::string> solved;

static std::string progress_dir() {
  const char *home = getenv("HOME");
  return std::string(home && *home ? home : "/tmp") + "/.config/mechanism";
}

void progress_load(void) {
  solved.clear();
  std::string text, error;
  if (!read_file(progress_dir() + "/progress.json", text)) return;
  Json j;
  if (!json_parse(text, j, error)) return;
  if (const Json *s = j.get("solved"))
    for (const Json &x : s->items)
      if (x.type == Json::STR) solved.insert(x.str);
}

bool progress_solved(const std::string &file) { return solved.count(file) > 0; }

void progress_mark(const std::string &file) {
  if (file.empty() || solved.count(file)) return;
  solved.insert(file);
  std::string dir = progress_dir();
  /* make $HOME/.config and $HOME/.config/mechanism as needed */
  std::string parent = dir.substr(0, dir.rfind('/'));
  mkdir(parent.c_str(), 0755);
  mkdir(dir.c_str(), 0755);
  FILE *f = fopen((dir + "/progress.json").c_str(), "w");
  if (!f) { printf("Mechanism: cannot keep progress in %s: %s\n", dir.c_str(), strerror(errno)); return; }
  fprintf(f, "{\"solved\": [");
  bool first = true;
  for (const std::string &s : solved) { fprintf(f, "%s%s", first ? "" : ", ", json_quote(s).c_str()); first = false; }
  fprintf(f, "]}\n");
  fclose(f);
}
