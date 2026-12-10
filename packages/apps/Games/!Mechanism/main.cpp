/* Mechanism: a puzzle of contraptions. Each puzzle sets a goal (a ball into a bucket, a bell rung,
   a lamp lit...) and gives a tray of parts; the player places them (Edit) and lets the world go
   (Run). Stop puts everything back as it was placed. The Sandbox has every part, as many as wanted.

   The window, the tray, editing and running, the menus (the desktop's own, through SDL_ossys.h),
   and two modes without a window:
     --check [dir]            every puzzle in dir (the application's Puzzles by default): its stored
                              solution must solve it, and the puzzle must not solve itself; ends PASS
     --shot out.ppm puzzle seconds [none]   a picture of a puzzle (with its solution placed, unless
                              "none") after so many seconds of running, for designing puzzles
   What it says goes to standard output, which !Run sends to the system log ("logread -e Mechanism").
   OSSys's own, BSD-3-Clause. */
#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include <string>
#include <vector>

#include "mechanism.h"

#ifndef MECH_NO_SDL
#define SDL_MAIN_HANDLED
#include <SDL.h>
#ifdef __has_include
#if __has_include(<SDL_ossys.h>)
#include <SDL_ossys.h>
#endif
#endif
#endif

static std::string app_dir = ".";

/* ---------------------------------------------------------------- what is shown, without SDL */

struct View {
  Puzzle pz;
  std::vector<Part> placed;
  Sim *sim = nullptr;
  float gravity = 9.8f;
  /* the trails left by the last run */
  std::vector<std::vector<b2Vec2>> trails;
  std::vector<int> trail_part;
};

static uint32_t trail_colour(const Part &p) {
  switch (p.kind) {
  case K_BALL: {
    static const uint32_t c[BALL_KINDS] = { RGB(220, 160, 30), RGB(214, 66, 54), RGB(70, 80, 100), RGB(40, 160, 90) };
    return c[p.variant < 0 || p.variant >= BALL_KINDS ? 1 : p.variant];
  }
  case K_CRATE: return RGB(150, 100, 40);
  case K_DOMINO: return RGB(90, 80, 70);
  default: return RGB(90, 90, 160);
  }
}

static void draw_background(Frame &f, int x0, int y0, int x1, int y1) {
  fr_vgrad(f, x0, y0, x1 - x0, y1 - y0, RGB(222, 232, 240), RGB(196, 210, 222));
  /* a metre grid, faint, over the world only */
  fr_clip(f, x0, y0, x1, y1);
  b2Vec2 a = to_screen(f, b2Vec2(0, 0)), b = to_screen(f, b2Vec2(WORLD_W, WORLD_H));
  for (int i = 0; i <= (int)WORLD_W; i++) {
    float x = a.x + i * f.scale;
    fr_fill(f, (int)x, (int)b.y, 1, (int)(a.y - b.y), RGB(160, 180, 200), i % 5 ? 0.25f : 0.45f);
  }
  for (int j = 0; j <= (int)WORLD_H; j++) {
    float y = a.y - j * f.scale;
    fr_fill(f, (int)a.x, (int)y, (int)(b.x - a.x), 1, RGB(160, 180, 200), j % 5 ? 0.25f : 0.45f);
  }
  /* beyond the world's edges */
  fr_fill(f, x0, y0, (int)a.x - x0, y1 - y0, RGB(150, 160, 172), 0.5f);
  fr_fill(f, (int)b.x, y0, x1 - (int)b.x, y1 - y0, RGB(150, 160, 172), 0.5f);
  fr_fill(f, (int)a.x, y0, (int)(b.x - a.x), (int)b.y - y0, RGB(150, 160, 172), 0.5f);
  fr_fill(f, (int)a.x, (int)a.y, (int)(b.x - a.x), y1 - (int)a.y, RGB(150, 160, 172), 0.5f);
  fr_unclip(f);
}

static int find_part(const std::vector<Part> &all, const std::string &id) {
  if (id.empty()) return -1;
  for (size_t i = 0; i < all.size(); i++)
    if (all[i].id == id) return (int)i;
  return -1;
}

static void dashed(Frame &f, b2Vec2 a, b2Vec2 b, float width, uint32_t c, float al) {
  b2Vec2 d = b - a;
  float len = d.Length();
  if (len < 0.01f) return;
  int n = (int)(len / 0.25f);
  for (int i = 0; i < n; i += 2) {
    float t0 = (float)i / n, t1 = (float)(i + 1) / n;
    w_line(f, a + t0 * d, a + t1 * d, width, c, al);
  }
}

/* Every part of the puzzle and the placed ones, with the goal marked and the wires drawn. */
static void draw_world(Frame &f, View &v, float now, int hover, int dragging) {
  std::vector<Part> all = v.pz.fixed;
  all.insert(all.end(), v.placed.begin(), v.placed.end());
  /* the goal: a region, or a mark over the part it names */
  for (const Goal &g : v.pz.goals) {
    float pulse = 0.5f + 0.5f * sinf(now * 3);
    if (g.type == G_INSIDE) {
      b2Vec2 p[4] = { b2Vec2(g.x0, g.y0), b2Vec2(g.x1, g.y0), b2Vec2(g.x1, g.y1), b2Vec2(g.x0, g.y1) };
      w_poly(f, p, 4, RGB(80, 200, 100), 0.16f + 0.08f * pulse);
      for (int i = 0; i < 4; i++) dashed(f, p[i], p[(i + 1) % 4], 0.05f, RGB(40, 150, 60), 0.9f);
    }
    int i = find_part(all, g.type == G_BUCKET ? g.b : g.a);
    if (i >= 0 && g.type != G_INSIDE && g.type != G_TOUCH) {
      Geometry ge;
      part_geometry(all[i], ge);
      std::vector<b2Transform> xf;
      if (v.sim) sim_part_xf(v.sim, i, xf);
      else part_rest(all[i], ge, xf);
      b2Vec2 c = xf[0].p;
      if (all[i].kind == K_BELL) c.y -= 0.6f;
      if (all[i].kind == K_BUCKET || all[i].kind == K_SWITCH) c.y += 0.5f;
      if (all[i].kind == K_LAMP) c.y += 1.4f;
      w_disc(f, c, 1.3f + 0.1f * pulse, RGB(80, 220, 110), 0.13f);
      w_ring(f, c, 1.3f + 0.1f * pulse, 0.05f, RGB(40, 160, 70), 0.6f);
    }
    if (g.type == G_TOUCH) {
      int j = find_part(all, g.b);
      for (int k : { i, j }) {
        if (k < 0) continue;
        std::vector<b2Transform> xf;
        Geometry ge;
        part_geometry(all[k], ge);
        if (v.sim) sim_part_xf(v.sim, k, xf);
        else part_rest(all[k], ge, xf);
        b2Vec2 c = xf[all[k].kind == K_GEAR || all[k].kind == K_SEESAW ? 1 : 0].p;
        w_ring(f, c, 0.9f + 0.08f * pulse, 0.05f, RGB(40, 160, 70), 0.7f);
      }
    }
  }
  /* wires from switches to what they power */
  for (size_t i = 0; i < all.size(); i++) {
    if (all[i].power.empty()) continue;
    int s = find_part(all, all[i].power);
    if (s < 0) continue;
    bool on = v.sim && sim_switch_on(v.sim, all[i].power);
    b2Vec2 a(all[s].x, all[s].y + 0.1f), b(all[i].x, all[i].y);
    dashed(f, a, b, 0.04f, on ? RGB(250, 200, 40) : RGB(90, 96, 110), on ? 0.9f : 0.5f);
  }
  /* the trails of the last run (or this one) */
  const std::vector<std::vector<b2Vec2>> *trails = v.sim ? &sim_traces(v.sim) : &v.trails;
  for (size_t t = 0; t < trails->size(); t++) {
    int pi = v.sim ? sim_trace_part(v.sim, (int)t) : v.trail_part[t];
    if (pi < 0 || pi >= (int)all.size()) continue;
    const std::vector<b2Vec2> &pts = (*trails)[t];
    uint32_t c = trail_colour(all[pi]);
    for (size_t k = 1; k < pts.size(); k++) w_line(f, pts[k - 1], pts[k], 0.05f, c, 0.55f);
  }
  std::vector<b2Transform> xf;
  for (size_t i = 0; i < all.size(); i++) {
    if ((int)i == dragging) continue;
    Geometry g;
    part_geometry(all[i], g);
    if (v.sim) sim_part_xf(v.sim, (int)i, xf);
    else part_rest(all[i], g, xf);
    DrawState st = {};
    st.time = v.sim ? sim_time(v.sim) : now;
    st.running = v.sim != nullptr;
    st.powered = v.sim ? sim_powered(v.sim, all[i]) : all[i].power.empty();
    st.switch_on = v.sim && all[i].kind == K_SWITCH && sim_switch_on(v.sim, sim_switch_name(v.sim, (int)i));
    st.bell = v.sim ? sim_bell_ring(v.sim, (int)i) : -1;
    st.ghost = 1;
    st.hover = (int)i == hover;
    part_draw(f, all[i], xf, st);
  }
}

static void place_world(Frame &f, int x0, int y0, int x1, int y1) {
  float s = fminf((x1 - x0 - 8) / WORLD_W, (y1 - y0 - 8) / WORLD_H);
  if (s < 4) s = 4;
  f.scale = s;
  f.ox = x0 + ((x1 - x0) - WORLD_W * s) / 2;
  f.oy = y1 - ((y1 - y0) - WORLD_H * s) / 2;
}

/* ---------------------------------------------------------------- --check and --shot */

static int check(const std::string &dir) {
  std::vector<std::string> files = puzzle_files(dir);
  if (files.empty()) { printf("no puzzles in %s\n", dir.c_str()); return 1; }
  int bad = 0;
  for (const std::string &file : files) {
    Puzzle pz;
    std::string why;
    if (!puzzle_load(file, pz, why)) { printf("FAIL %s: %s\n", file.c_str(), why.c_str()); bad++; continue; }
    /* left alone, the puzzle must not solve itself */
    std::vector<Part> none;
    Sim *s = sim_new(pz, none, pz.gravity);
    for (int i = 0; i < 30 * STEP_HZ && !sim_solved(s); i++) sim_step(s);
    bool itself = sim_solved(s);
    sim_free(s);
    if (itself) { printf("FAIL %s: it solves itself with nothing placed\n", pz.file.c_str()); bad++; continue; }
    std::vector<Part> placed;
    if (pz.solution.empty()) { printf("FAIL %s: no stored solution\n", pz.file.c_str()); bad++; continue; }
    if (!place_solution(pz, placed, why)) { printf("FAIL %s: the solution does not fit: %s\n", pz.file.c_str(), why.c_str()); bad++; continue; }
    s = sim_new(pz, placed, pz.gravity);
    for (int i = 0; i < 60 * STEP_HZ && !sim_solved(s); i++) sim_step(s);
    if (sim_solved(s)) printf("ok   %s: \"%s\" solved by %zu parts in %.2f s\n", pz.file.c_str(), pz.title.c_str(), placed.size(), sim_time(s));
    else { printf("FAIL %s: \"%s\": its solution does not solve it in 60 s\n", pz.file.c_str(), pz.title.c_str()); bad++; }
    sim_free(s);
  }
  printf("%zu puzzles, %d failed\n%s\n", files.size(), bad, bad ? "FAIL" : "PASS");
  return bad ? 1 : 0;
}

static int shot(const char *out, const char *file, float seconds, bool with_solution) {
  View v;
  std::string why;
  if (!puzzle_load(file, v.pz, why)) { printf("%s: %s\n", file, why.c_str()); return 1; }
  if (with_solution && !place_solution(v.pz, v.placed, why)) { printf("solution: %s\n", why.c_str()); return 1; }
  Frame f;
  f.w = 840;
  f.h = 600;
  std::vector<uint32_t> px((size_t)f.w * f.h);
  f.px = px.data();
  fr_unclip(f);
  place_world(f, 0, 0, f.w, f.h);
  draw_background(f, 0, 0, f.w, f.h);
  if (seconds > 0) {
    v.sim = sim_new(v.pz, v.placed, v.pz.gravity);
    for (int i = 0; i < (int)(seconds * STEP_HZ); i++) sim_step(v.sim);
  }
  draw_world(f, v, seconds, -1, -1);
  printf("%s at %.2f s: %s\n", v.pz.title.c_str(), seconds, v.sim && sim_solved(v.sim) ? "solved" : "not solved");
  FILE *o = fopen(out, "wb");
  if (!o) return 1;
  fprintf(o, "P6\n%d %d\n255\n", f.w, f.h);
  for (uint32_t p : px) { unsigned char c[3] = { (unsigned char)(p >> 16), (unsigned char)(p >> 8), (unsigned char)p }; fwrite(c, 1, 3, o); }
  fclose(o);
  sim_free(v.sim);
  return 0;
}

#ifdef MECH_NO_SDL
int main(int argc, char **argv) {
  if (argc >= 2 && !strcmp(argv[1], "--check")) return check(argc >= 3 ? argv[2] : "Puzzles");
  if (argc >= 5 && !strcmp(argv[1], "--shot")) return shot(argv[2], argv[3], (float)atof(argv[4]), !(argc >= 6 && !strcmp(argv[5], "none")));
  printf("usage: mechanism --check [dir] | --shot out.ppm puzzle.json seconds [none]\n");
  return 2;
}
#else

/* ---------------------------------------------------------------- the game */

static SDL_Window *window;
static Frame fr;
static std::vector<uint32_t> pixels;
static View v;
static std::vector<std::string> files;   /* the puzzles, in order */
static int current = -1;                  /* which of them; -1: the sandbox */
static bool running_app = true, show_values = false, trace = true, solved_seen = false;
static int hint_at = 0;
static std::string status, build_path;
static Uint32 status_until;
static float now;
static int mouse_x = -1, mouse_y = -1;
static bool shift_held;

/* Dragging: a part from the tray (from_tray >= 0), or a placed one (moving >= 0). */
static bool dragging;
static Part drag;
static int from_tray = -1, moving = -1;
static b2Vec2 grab;
static bool slider_held;

/* The layout, worked out from the window's size. */
static int W = 960, H = 640;
static const int TOP = 46, FOOT = 28, TRAY = 176;
static inline int play_x1() { return W - TRAY; }

static void say(const std::string &s, int ms = 4000) {
  status = s;
  status_until = SDL_GetTicks() + (Uint32)ms;
}

static bool unlocked(int i) {
  if (i <= 0) return true;
  Puzzle tmp;
  std::string name = files[i].substr(files[i].rfind('/') + 1), before = files[i - 1].substr(files[i - 1].rfind('/') + 1);
  return progress_solved(name) || progress_solved(before);
}

static std::string base(const std::string &path) { return path.substr(path.rfind('/') + 1); }

static void set_title() {
  std::string t = "Mechanism: ";
  if (current < 0) t += "Sandbox";
  else t += std::to_string(current + 1) + ". " + v.pz.title;
  if (v.sim && sim_solved(v.sim)) t += " (solved!)";
  SDL_SetWindowTitle(window, t.c_str());
}

static void stop() {
  if (!v.sim) return;
  v.trails = trace ? sim_traces(v.sim) : std::vector<std::vector<b2Vec2>>();
  v.trail_part.clear();
  for (size_t t = 0; t < v.trails.size(); t++) v.trail_part.push_back(sim_trace_part(v.sim, (int)t));
  sim_free(v.sim);
  v.sim = nullptr;
  solved_seen = false;
  set_title();
}

static void run() {
  if (v.sim) return;
  dragging = false;
  v.trails.clear();
  v.trail_part.clear();
  v.sim = sim_new(v.pz, v.placed, v.pz.sandbox ? v.gravity : v.pz.gravity);
  solved_seen = false;
  set_title();
}

static void open_puzzle(int i) {
  stop();
  dragging = false;
  Puzzle pz;
  std::string why;
  if (!puzzle_load(files[i], pz, why)) { say("That puzzle cannot be read: " + why); printf("Mechanism: %s: %s\n", files[i].c_str(), why.c_str()); return; }
  v.pz = pz;
  v.placed.clear();
  v.trails.clear();
  v.trail_part.clear();
  current = i;
  hint_at = 0;
  set_title();
  say(v.pz.goal_text.empty() ? "Drag parts from the tray, then Run." : v.pz.goal_text, 6000);
}

static void open_sandbox() {
  stop();
  dragging = false;
  puzzle_sandbox(v.pz);
  v.pz.gravity = v.gravity;
  v.placed.clear();
  v.trails.clear();
  current = -1;
  set_title();
  say("The sandbox: every part, as many as you like. Gravity is the slider below.", 6000);
}

static void open_build(const std::string &path) {
  Puzzle pz;
  std::vector<Part> placed;
  std::string why;
  if (!build_load(path, pz, placed, why)) { say(base(path) + ": " + why, 6000); return; }
  stop();
  v.pz = pz;
  v.placed = placed;
  v.gravity = pz.gravity;
  v.trails.clear();
  current = -1;
  build_path = path;
  set_title();
  say("Opened " + base(path) + ".");
}

static void restart() {
  stop();
  v.placed.clear();
  v.trails.clear();
  for (auto &e : v.pz.tray) e.used = 0;
  say("Every part is back in the tray.");
}

static int tray_left(int t) {
  if (v.pz.tray[t].count < 0) return 1 << 20;
  int used = 0;
  for (const Part &p : v.placed)
    if (p.tray == t) used++;
  return v.pz.tray[t].count - used;
}

/* ---- the tray's cells ---- */
static void tray_cell(int t, int &x, int &y, int &w, int &h) {
  int n = (int)v.pz.tray.size(), rows = (n + 1) / 2;
  int avail = H - FOOT - TOP - 30;
  h = rows ? avail / rows : 70;
  if (h > 84) h = 84;
  w = (TRAY - 18) / 2;
  x = W - TRAY + 6 + (t % 2) * (w + 6);
  y = TOP + 26 + (t / 2) * h;
}

static int tray_at(int mx, int my) {
  for (int t = 0; t < (int)v.pz.tray.size(); t++) {
    int x, y, w, h;
    tray_cell(t, x, y, w, h);
    if (mx >= x && mx < x + w && my >= y && my < y + h - 4) return t;
  }
  return -1;
}

static std::string tray_title(const Part &p) {
  if (p.kind == K_BALL) return ball_title(p.variant);
  if (p.kind == K_GEAR) return p.variant ? (p.motor ? "Large gear, motor" : "Large gear") : (p.motor ? "Small gear, motor" : "Small gear");
  if (p.kind == K_BEAM || p.kind == K_RAMP || p.kind == K_CONVEYOR) {
    char b[64];
    snprintf(b, sizeof b, "%s, %g m", kinds[p.kind].title, p.length);
    return b;
  }
  return kinds[p.kind].title;
}

/* ---- buttons on the top bar ---- */
enum { B_RUN, B_RESET, B_HINT, B_COUNT };
static void button_rect(int b, int &x, int &y, int &w, int &h) {
  static const int widths[B_COUNT] = { 84, 70, 58 };
  int right = W - 10;
  for (int i = B_COUNT - 1; i > b; i--) right -= widths[i] + 8;
  w = widths[b];
  h = 30;
  x = right - w;
  y = 8;
}
static int button_at(int mx, int my) {
  for (int b = 0; b < B_COUNT; b++) {
    int x, y, w, h;
    button_rect(b, x, y, w, h);
    if (mx >= x && mx < x + w && my >= y && my < y + h) return b;
  }
  return -1;
}

/* ---- the gravity slider (sandbox) ---- */
static void slider_rect(int &x, int &y, int &w, int &h) {
  w = 180;
  h = 16;
  x = play_x1() - w - 16;
  y = H - FOOT + 6;
}

/* ---- which part is at a point ---- */
static std::vector<Part> all_parts() {
  std::vector<Part> all = v.pz.fixed;
  all.insert(all.end(), v.placed.begin(), v.placed.end());
  return all;
}

static int part_at(b2Vec2 w, bool placed_only) {
  std::vector<Part> all = all_parts();
  int first = placed_only ? (int)v.pz.fixed.size() : 0;
  for (int i = (int)all.size() - 1; i >= first; i--) {
    Geometry g;
    part_geometry(all[i], g);
    std::vector<b2Transform> xf;
    if (v.sim) sim_part_xf(v.sim, i, xf);
    else part_rest(all[i], g, xf);
    for (const Piece &pc : g.pieces) {
      const b2Shape *s = pc.circle ? (const b2Shape *)&pc.disc : (const b2Shape *)&pc.poly;
      if (s->TestPoint(xf[pc.body], w)) return i;
    }
    if (all[i].kind == K_PULLEY || all[i].kind == K_LAMP) {
      /* the wheels of a pulley, the bulb of a lamp: easy to pick */
      for (const b2Transform &x : xf)
        if ((x.p - w).Length() < 0.4f) return i;
    }
  }
  return -1;
}

static float snap(float x) { return roundf(x * 10) / 10; }

/* Where the dragged part would go: on the grid, and a gear meshed with one nearby. */
static void drag_to(int mx, int my) {
  b2Vec2 w = to_world(fr, (float)mx, (float)my) - grab;
  drag.x = snap(w.x);
  drag.y = snap(w.y);
  if (drag.kind == K_GEAR) {
    /* A gear dropped near another meshes with it: it is put where the two touch rim to rim, and near
       two, where it meshes with both. */
    std::vector<Part> all = all_parts();
    std::vector<int> gears;
    for (size_t i = 0; i < all.size(); i++)
      if (all[i].kind == K_GEAR && !(moving >= 0 && (int)i == (int)v.pz.fixed.size() + moving)) gears.push_back((int)i);
    float best = 0.4f;
    bool both = false;
    for (size_t a = 0; a < gears.size(); a++)
      for (size_t b = a + 1; b < gears.size(); b++) {
        const Part &A = all[gears[a]], &B = all[gears[b]];
        float ra = gear_radius(A) + gear_radius(drag), rb = gear_radius(B) + gear_radius(drag);
        b2Vec2 d(B.x - A.x, B.y - A.y);
        float len = d.Length();
        if (len < 0.01f || len > ra + rb || len < fabsf(ra - rb)) continue;
        float along = (ra * ra - rb * rb + len * len) / (2 * len), h = sqrtf(fmaxf(ra * ra - along * along, 0));
        b2Vec2 u = (1 / len) * d, n(-u.y, u.x);
        for (int side = -1; side <= 1; side += 2) {
          b2Vec2 at = b2Vec2(A.x, A.y) + along * u + (side * h) * n;
          float dist = (at - w).Length();
          if (dist < best) { best = dist; drag.x = at.x; drag.y = at.y; both = true; }
        }
      }
    if (!both) {
      best = 0.35f;
      for (int i : gears) {
        b2Vec2 d(w.x - all[i].x, w.y - all[i].y);
        float len = d.Length(), want = gear_radius(all[i]) + gear_radius(drag);
        if (len > 0.01f && fabsf(len - want) < best) {
          best = fabsf(len - want);
          drag.x = all[i].x + d.x / len * want;
          drag.y = all[i].y + d.y / len * want;
        }
      }
    }
  }
}

static bool drag_ok() { return placement_ok(v.pz, v.placed, drag, moving); }

static void rotate_drag(float by) {
  if (!kinds[drag.kind].rotatable) return;
  drag.angle = fmodf(drag.angle + by + 360, 360);
}

static void rotate_placed(int i, float by) {
  Part p = v.placed[i];
  if (!kinds[p.kind].rotatable) { say(std::string("A ") + kinds[p.kind].title + " does not turn."); return; }
  p.angle = fmodf(p.angle + by + 360, 360);
  if (!placement_ok(v.pz, v.placed, p, i)) { say("There is no room to turn it."); return; }
  v.placed[i] = p;
}

static void flip_placed(int i) {
  Part p = v.placed[i];
  if (!kinds[p.kind].flippable) return;
  p.flip = !p.flip;
  v.placed[i] = p;
}

static void to_tray(int i) {
  v.placed.erase(v.placed.begin() + i);
  sound_play(SND_THUD);
}

/* ---------------------------------------------------------------- menus */

enum Action {
  A_NONE, A_PUZZLE, A_RESTART, A_RUN, A_HINT, A_VALUES, A_TRACE, A_SOUND, A_SANDBOX, A_SAVE, A_OPEN, A_QUIT,
  A_ROT_LEFT, A_ROT_RIGHT, A_FLIP, A_VARIANT, A_BACK
};
struct MenuItem { Action act; int arg; };
static std::vector<MenuItem> menu_items;
static int menu_part = -1;

#ifdef SDL_OSSYS
static std::vector<std::string> menu_texts;
static void show(const char *title, std::vector<SDL_OSSYS_MenuEntry> &e) {
  if (SDL_OSSYS_ShowMenu(title, e.data(), (int)e.size()) != 0) printf("Mechanism: no menu: %s\n", SDL_GetError());
}
static SDL_OSSYS_MenuEntry entry(const char *text, int parent = -1) {
  SDL_OSSYS_MenuEntry e;
  memset(&e, 0, sizeof e);
  e.text = text;
  e.parent = parent;
  return e;
}
#endif

static void main_menu() {
#ifdef SDL_OSSYS
  menu_items.clear();
  menu_texts.clear();
  menu_texts.reserve(files.size() + 4);
  std::vector<SDL_OSSYS_MenuEntry> e;
  e.push_back(entry("Puzzles"));
  menu_items.push_back({ A_NONE, 0 });
  for (size_t i = 0; i < files.size(); i++) {
    Puzzle pz;
    std::string why, title;
    if (puzzle_load(files[i], pz, why)) title = pz.title;
    else title = base(files[i]);
    menu_texts.push_back(std::to_string(i + 1) + ". " + title);
    SDL_OSSYS_MenuEntry x = entry(menu_texts.back().c_str(), 0);
    x.ticked = progress_solved(base(files[i])) ? SDL_TRUE : SDL_FALSE;
    x.disabled = unlocked((int)i) ? SDL_FALSE : SDL_TRUE;
    e.push_back(x);
    menu_items.push_back({ A_PUZZLE, (int)i });
  }
  SDL_OSSYS_MenuEntry sb = entry("Sandbox");
  sb.ticked = current < 0 ? SDL_TRUE : SDL_FALSE;
  sb.separator = SDL_TRUE;
  e.push_back(sb);
  menu_items.push_back({ A_SANDBOX, 0 });
  e.push_back(entry(v.sim ? "Stop" : "Run"));
  menu_items.push_back({ A_RUN, 0 });
  e.push_back(entry("Restart"));
  menu_items.push_back({ A_RESTART, 0 });
  SDL_OSSYS_MenuEntry h = entry("Hint");
  h.disabled = v.pz.hints.empty() ? SDL_TRUE : SDL_FALSE;
  h.separator = SDL_TRUE;
  e.push_back(h);
  menu_items.push_back({ A_HINT, 0 });
  SDL_OSSYS_MenuEntry sv = entry("Show values");
  sv.ticked = show_values ? SDL_TRUE : SDL_FALSE;
  e.push_back(sv);
  menu_items.push_back({ A_VALUES, 0 });
  SDL_OSSYS_MenuEntry tp = entry("Trace paths");
  tp.ticked = trace ? SDL_TRUE : SDL_FALSE;
  e.push_back(tp);
  menu_items.push_back({ A_TRACE, 0 });
  SDL_OSSYS_MenuEntry so = entry("Sound");
  so.ticked = sound_enabled() ? SDL_TRUE : SDL_FALSE;
  so.separator = SDL_TRUE;
  e.push_back(so);
  menu_items.push_back({ A_SOUND, 0 });
  if (build_path.empty()) {
    const char *home = getenv("HOME");
    build_path = std::string(home && *home ? home : "/tmp") + "/build.mechanism";
  }
  SDL_OSSYS_MenuEntry save = entry("Save build");
  save.disabled = current >= 0 ? SDL_TRUE : SDL_FALSE;
  int save_at = (int)e.size();
  e.push_back(save);
  menu_items.push_back({ A_NONE, 0 });
  SDL_OSSYS_MenuEntry savef = entry("", save_at);
  savef.field = build_path.c_str();
  e.push_back(savef);
  menu_items.push_back({ A_SAVE, 0 });
  int open_at = (int)e.size();
  SDL_OSSYS_MenuEntry open = entry("Open build");
  open.separator = SDL_TRUE;
  e.push_back(open);
  menu_items.push_back({ A_NONE, 0 });
  SDL_OSSYS_MenuEntry openf = entry("", open_at);
  openf.field = build_path.c_str();
  e.push_back(openf);
  menu_items.push_back({ A_OPEN, 0 });
  e.push_back(entry("Quit"));
  menu_items.push_back({ A_QUIT, 0 });
  menu_part = -1;
  show("Mechanism", e);
#endif
}

static void part_menu(int i) {
#ifdef SDL_OSSYS
  const Part &p = v.placed[i];
  menu_items.clear();
  std::vector<SDL_OSSYS_MenuEntry> e;
  if (kinds[p.kind].rotatable) {
    e.push_back(entry("Turn left (Shift+R)"));
    menu_items.push_back({ A_ROT_LEFT, 0 });
    e.push_back(entry("Turn right (R)"));
    menu_items.push_back({ A_ROT_RIGHT, 0 });
  }
  if (kinds[p.kind].flippable) {
    SDL_OSSYS_MenuEntry x = entry(p.kind == K_FAN ? "Blow the other way (F)" : "Run the other way (F)");
    x.ticked = p.flip ? SDL_TRUE : SDL_FALSE;
    e.push_back(x);
    menu_items.push_back({ A_FLIP, 0 });
  }
  if (v.pz.sandbox && (p.kind == K_BALL || p.kind == K_GEAR)) {
    if (!e.empty()) e.back().separator = SDL_TRUE;
    static const char *const ball_kinds[BALL_KINDS] = { "Light", "Rubber", "Steel", "Bouncy" };
    static const char *const gear_kinds[2] = { "Small", "Large" };
    int n = p.kind == K_BALL ? BALL_KINDS : 2;
    for (int k = 0; k < n; k++) {
      SDL_OSSYS_MenuEntry x = entry(p.kind == K_BALL ? ball_kinds[k] : gear_kinds[k]);
      x.ticked = p.variant == k ? SDL_TRUE : SDL_FALSE;
      e.push_back(x);
      menu_items.push_back({ A_VARIANT, k });
    }
  }
  if (!e.empty()) e.back().separator = SDL_TRUE;
  e.push_back(entry("Back to the tray (Delete)"));
  menu_items.push_back({ A_BACK, 0 });
  SDL_OSSYS_MenuEntry sv = entry("Show values");
  sv.ticked = show_values ? SDL_TRUE : SDL_FALSE;
  e.push_back(sv);
  menu_items.push_back({ A_VALUES, 0 });
  menu_part = i;
  show(p.kind == K_BALL ? ball_title(p.variant) : kinds[p.kind].title, e);
#else
  (void)i;
#endif
}

static void next_hint() {
  if (v.pz.hints.empty()) { say("This puzzle has no hints."); return; }
  if (hint_at >= (int)v.pz.hints.size()) hint_at = 0;
  char b[16];
  snprintf(b, sizeof b, "Hint %d: ", hint_at + 1);
  say(b + v.pz.hints[hint_at], 9000);
  hint_at++;
}

static void chosen(int which, const char *typed) {
  if (which < 0 || which >= (int)menu_items.size()) return;
  MenuItem m = menu_items[which];
  int part = menu_part;
  bool part_ok = part >= 0 && part < (int)v.placed.size() && !v.sim;
  switch (m.act) {
  case A_PUZZLE: if (unlocked(m.arg)) open_puzzle(m.arg); break;
  case A_SANDBOX: open_sandbox(); break;
  case A_RUN: if (v.sim) stop(); else run(); break;
  case A_RESTART: restart(); break;
  case A_HINT: next_hint(); break;
  case A_VALUES: show_values = !show_values; say(show_values ? "Point at a part to see its values." : "Values hidden."); break;
  case A_TRACE: trace = !trace; if (!trace) { v.trails.clear(); v.trail_part.clear(); } break;
  case A_SOUND: sound_set_enabled(!sound_enabled()); break;
  case A_SAVE: {
    std::string path = typed && *typed ? typed : build_path, why;
    if (build_save(path, v.pz, v.placed, why)) { build_path = path; say("Saved as " + path + "."); }
    else say("Could not save " + path + ": " + why, 6000);
    break;
  }
  case A_OPEN: open_build(typed && *typed ? typed : build_path); break;
  case A_QUIT: running_app = false; break;
  case A_ROT_LEFT: if (part_ok) rotate_placed(part, 15); break;
  case A_ROT_RIGHT: if (part_ok) rotate_placed(part, -15); break;
  case A_FLIP: if (part_ok) flip_placed(part); break;
  case A_VARIANT:
    if (part_ok) {
      Part p = v.placed[part];
      p.variant = m.arg;
      for (size_t t = 0; t < v.pz.tray.size(); t++)
        if (v.pz.tray[t].part.kind == p.kind && v.pz.tray[t].part.variant == p.variant) p.tray = (int)t;
      if (p.kind == K_GEAR) p.arm = v.pz.tray[p.tray].part.arm;
      if (placement_ok(v.pz, v.placed, p, part)) v.placed[part] = p;
      else say("There is no room for that one there.");
    }
    break;
  case A_BACK: if (part_ok) to_tray(part); break;
  default: break;
  }
}

/* ---------------------------------------------------------------- drawing the window */

static void draw_button(int b, const char *label, uint32_t c, bool lit) {
  int x, y, w, h;
  button_rect(b, x, y, w, h);
  px_rrect(fr, x, y + 1, x + w, y + h + 1, 7, RGB(30, 40, 50), 0.35f);
  px_rrect(fr, x, y, x + w, y + h, 7, shade(c, 0.6f));
  px_rrect(fr, x + 1, y + 1, x + w - 1, y + h - 1, 6, lit ? mix(c, RGB(255, 255, 255), 0.18f) : c);
  int tw = text_width(label, 14, 1);
  text_draw(fr, x + (w - tw) / 2, y + 6, label, 14, 1, RGB(255, 255, 255));
}

static void draw_values_panel(int i) {
  std::vector<Part> all = all_parts();
  const Part &p = all[i];
  float mass, fric, rest;
  bool moves;
  part_values(p, mass, fric, rest, moves);
  char lines[5][64];
  int n = 0;
  snprintf(lines[n++], 64, "%s%s", p.kind == K_BALL ? ball_title(p.variant) : kinds[p.kind].title, p.fixed ? " (the puzzle's)" : "");
  if (moves) snprintf(lines[n++], 64, "Mass %.2f kg", mass);
  else snprintf(lines[n++], 64, "Does not move");
  snprintf(lines[n++], 64, "Friction %.2f", fric);
  snprintf(lines[n++], 64, "Restitution %.2f", rest);
  if (v.sim && moves) {
    std::vector<b2Transform> a, b2x;
    /* the speed, from where it is now and where it was a step ago, is not kept: show where it is */
    sim_part_xf(v.sim, i, a);
    int mb = (p.kind == K_PULLEY || p.kind == K_SPRING) ? 1 : 0;
    snprintf(lines[n++], 64, "At %.1f, %.1f m", a[mb].p.x, a[mb].p.y);
  }
  int w = 0;
  for (int k = 0; k < n; k++) {
    int tw = text_width(lines[k], k ? 12 : 13, k ? 0 : 1);
    if (tw > w) w = tw;
  }
  w += 20;
  int h = n * 17 + 12;
  int x = mouse_x + 18, y = mouse_y + 14;
  if (x + w > play_x1() - 4) x = mouse_x - w - 12;
  if (y + h > H - FOOT - 4) y = mouse_y - h - 10;
  px_rrect(fr, x + 2, y + 3, x + w + 2, y + h + 3, 6, RGB(0, 0, 0), 0.25f);
  px_rrect(fr, x, y, x + w, y + h, 6, RGB(250, 248, 236));
  px_rrect(fr, x, y, x + w, y + 3, 2, RGB(90, 120, 160));
  for (int k = 0; k < n; k++) text_draw(fr, x + 10, y + 7 + k * 17, lines[k], k ? 12 : 13, k ? 0 : 1, RGB(30, 36, 44));
}

static void draw() {
  fr_unclip(fr);
  place_world(fr, 0, TOP, play_x1(), H - FOOT);
  draw_background(fr, 0, TOP, play_x1(), H - FOOT);
  fr_clip(fr, 0, TOP, play_x1(), H - FOOT);
  b2Vec2 mw = to_world(fr, (float)mouse_x, (float)mouse_y);
  bool in_play = mouse_x >= 0 && mouse_x < play_x1() && mouse_y >= TOP && mouse_y < H - FOOT;
  int hover = -1;
  if (in_play && !dragging) {
    hover = part_at(mw, !show_values && !v.sim);
    if (!show_values && v.sim) hover = -1;
  }
  int hidden = dragging && moving >= 0 ? (int)v.pz.fixed.size() + moving : -1;
  draw_world(fr, v, now, show_values || v.sim ? -1 : hover, hidden);
  if (dragging) {
    Geometry g;
    part_geometry(drag, g);
    std::vector<b2Transform> xf;
    part_rest(drag, g, xf);
    DrawState st = {};
    st.time = now;
    st.ghost = 0.8f;
    st.bell = -1;
    st.powered = drag.power.empty();
    st.bad = !drag_ok();
    if (drag.kind == K_FAN) {
      /* where it will blow */
      b2Transform f = part_frame(drag);
      float d = drag.flip ? -1.f : 1.f;
      b2Vec2 r[4] = { b2Mul(f, b2Vec2(d * 0.25f, -FAN_HALF)), b2Mul(f, b2Vec2(d * (0.25f + FAN_REACH), -FAN_HALF)),
                      b2Mul(f, b2Vec2(d * (0.25f + FAN_REACH), FAN_HALF)), b2Mul(f, b2Vec2(d * 0.25f, FAN_HALF)) };
      w_poly(fr, r, 4, RGB(255, 255, 255), 0.2f);
    }
    part_draw(fr, drag, xf, st);
  }
  if (v.sim && sim_solved(v.sim)) {
    /* the banner */
    int cx = play_x1() / 2, cy = TOP + 90;
    const char *big = "Solved!";
    bool last = current >= 0 && current + 1 >= (int)files.size();
    const char *small = current < 0 ? "" : last ? "Every puzzle is solved. The sandbox is on the menu." : "Return: the next puzzle. Space: back to editing.";
    int bw = text_width(small, 14, 0);
    if (bw < 260) bw = 260;
    px_rrect(fr, cx - bw / 2 - 24 + 3, cy - 44 + 4, cx + bw / 2 + 24 + 3, cy + 44 + 4, 14, RGB(0, 0, 0), 0.25f);
    px_rrect(fr, cx - bw / 2 - 24, cy - 44, cx + bw / 2 + 24, cy + 44, 14, RGB(46, 140, 72));
    px_rrect(fr, cx - bw / 2 - 20, cy - 40, cx + bw / 2 + 20, cy + 40, 11, RGB(70, 178, 98));
    text_draw(fr, cx - text_width(big, 30, 1) / 2, cy - 36, big, 30, 1, RGB(255, 255, 255));
    text_draw(fr, cx - text_width(small, 14, 0) / 2, cy + 10, small, 14, 0, RGB(235, 255, 235));
  }
  if (show_values && in_play && !dragging && hover >= 0) draw_values_panel(hover);
  fr_unclip(fr);

  /* the top bar */
  fr_vgrad(fr, 0, 0, W, TOP, RGB(64, 82, 104), RGB(44, 58, 76));
  fr_fill(fr, 0, TOP - 1, W, 1, RGB(24, 30, 40));
  char title[160];
  if (current >= 0) snprintf(title, sizeof title, "%d. %s", current + 1, v.pz.title.c_str());
  else snprintf(title, sizeof title, "Sandbox");
  int bx, by, bw, bh;
  button_rect(0, bx, by, bw, bh);
  fr_clip(fr, 0, 0, bx - 10, TOP);
  text_draw(fr, 12, 5, title, 16, 1, RGB(255, 255, 255));
  text_draw(fr, 12, 26, v.pz.goal_text.c_str(), 12, 0, RGB(200, 216, 232));
  fr_unclip(fr);
  int hb = in_play ? -1 : button_at(mouse_x, mouse_y);
  draw_button(B_RUN, v.sim ? "Stop" : "Run", v.sim ? RGB(184, 64, 52) : RGB(52, 140, 70), hb == B_RUN);
  draw_button(B_RESET, "Restart", RGB(90, 104, 124), hb == B_RESET);
  draw_button(B_HINT, "Hint", v.pz.hints.empty() ? RGB(110, 116, 124) : RGB(170, 120, 40), hb == B_HINT);

  /* the tray */
  int tx = play_x1();
  fr_vgrad(fr, tx, TOP, TRAY, H - TOP - FOOT, RGB(92, 74, 56), RGB(70, 56, 42));
  fr_fill(fr, tx, TOP, 1, H - TOP - FOOT, RGB(40, 30, 22));
  text_draw(fr, tx + 10, TOP + 5, v.sim ? "Parts (running)" : "Parts", 13, 1, RGB(250, 236, 210));
  int over = tray_at(mouse_x, mouse_y);
  for (int t = 0; t < (int)v.pz.tray.size(); t++) {
    int x, y, w, h;
    tray_cell(t, x, y, w, h);
    int left = tray_left(t);
    bool none = left <= 0;
    px_rrect(fr, x, y, x + w, y + h - 4, 6, RGB(40, 30, 20), 0.35f);
    px_rrect(fr, x + 1, y + 1, x + w - 1, y + h - 5, 5, over == t && !none && !v.sim ? RGB(250, 240, 214) : RGB(232, 220, 196));
    int icon = h - 22;
    fr_clip(fr, x + 2, y + 2, x + w - 2, y + h - 18);
    part_icon(fr, v.pz.tray[t].part, x + w / 2.0f, y + 4 + icon / 2.0f, (float)icon - 6, now);
    fr_unclip(fr);
    if (none) px_rrect(fr, x + 1, y + 1, x + w - 1, y + h - 5, 5, RGB(150, 136, 112), 0.6f); /* none left: greyed */
    char label[16];
    if (v.pz.tray[t].count < 0) snprintf(label, sizeof label, "any");
    else snprintf(label, sizeof label, "x %d", left);
    text_draw(fr, x + w - 6 - text_width(label, 11, 1), y + h - 20, label, 11, 1, none ? RGB(150, 140, 120) : RGB(80, 56, 30));
  }
  if (v.pz.tray.empty()) text_draw(fr, tx + 10, TOP + 30, "Nothing to place.", 12, 0, RGB(230, 220, 200));

  /* the foot: what is under the pointer, hints and messages; the sandbox's gravity */
  fr_fill(fr, 0, H - FOOT, W, FOOT, RGB(36, 44, 56));
  std::string foot;
  if (SDL_GetTicks() < status_until) foot = status;
  else if (dragging) foot = "Drop it where it should go (R or the wheel turns it; F flips it). Drop it on the tray to put it back.";
  else if (over >= 0) foot = tray_title(v.pz.tray[over].part) + ": drag it into the puzzle.";
  else if (v.sim) foot = "Running. Space or Stop puts everything back as it was placed.";
  else foot = "Drag parts from the tray, then Run (Space). Menu button: puzzles and options.";
  int foot_right = W - 8;
  if (v.pz.sandbox) {
    int x, y, w, h;
    slider_rect(x, y, w, h);
    foot_right = x - 100;
    char g[32];
    snprintf(g, sizeof g, "Gravity %.1f", v.gravity);
    text_draw(fr, x - 92, H - FOOT + 6, g, 12, 0, RGB(220, 226, 236));
    px_rrect(fr, x, y + 5, x + w, y + 11, 3, RGB(90, 100, 116));
    float k = v.gravity / 20.0f;
    px_rrect(fr, x, y + 5, x + w * k, y + 11, 3, RGB(110, 170, 230));
    px_disc(fr, x + w * k, y + 8, 7, RGB(240, 244, 250));
    px_ring(fr, x + w * k, y + 8, 7, 1.2f, RGB(60, 70, 84));
  }
  fr_clip(fr, 0, H - FOOT, foot_right, H);
  text_draw(fr, 10, H - FOOT + 6, foot.c_str(), 12, 0, RGB(220, 226, 236));
  fr_unclip(fr);
}

static void present() {
  SDL_Surface *s = SDL_GetWindowSurface(window);
  if (!s) return;
  if (SDL_MUSTLOCK(s)) SDL_LockSurface(s);
  int w = s->w < W ? s->w : W, h = s->h < H ? s->h : H;
  const SDL_PixelFormat *f = s->format;
  if (f->BytesPerPixel == 4) {
    if (f->Rshift == 16 && f->Gshift == 8 && f->Bshift == 0) {
      for (int y = 0; y < h; y++) memcpy((uint8_t *)s->pixels + y * s->pitch, fr.px + (size_t)y * W, (size_t)w * 4);
    } else {
      for (int y = 0; y < h; y++) {
        uint32_t *row = (uint32_t *)((uint8_t *)s->pixels + y * s->pitch), *src = fr.px + (size_t)y * W;
        for (int x = 0; x < w; x++) {
          uint32_t p = src[x];
          row[x] = ((p >> 16) & 255) << f->Rshift | ((p >> 8) & 255) << f->Gshift | (p & 255) << f->Bshift | f->Amask;
        }
      }
    }
  }
  if (SDL_MUSTLOCK(s)) SDL_UnlockSurface(s);
  SDL_UpdateWindowSurface(window);
}

static void resize() {
  SDL_Surface *s = SDL_GetWindowSurface(window);
  int w = s ? s->w : 960, h = s ? s->h : 640;
  if (w < 480) w = 480;
  if (h < 360) h = 360;
  W = w;
  H = h;
  pixels.assign((size_t)W * H, 0);
  fr.px = pixels.data();
  fr.w = W;
  fr.h = H;
  fr_unclip(fr);
}

/* ---------------------------------------------------------------- events */

static void begin_drag_from_tray(int t) {
  if (v.sim) { say("Stop first, then place parts."); return; }
  if (tray_left(t) <= 0) { say("There are no more of those."); return; }
  drag = v.pz.tray[t].part;
  drag.fixed = false;
  drag.tray = t;
  from_tray = t;
  moving = -1;
  grab.SetZero();
  dragging = true;
  drag_to(mouse_x, mouse_y);
}

static void begin_move(int i) {
  drag = v.placed[i];
  moving = i;
  from_tray = -1;
  grab = to_world(fr, (float)mouse_x, (float)mouse_y) - b2Vec2(drag.x, drag.y);
  dragging = true;
}

static void end_drag() {
  if (!dragging) return;
  dragging = false;
  bool on_tray = mouse_x >= play_x1();
  if (on_tray) {
    if (moving >= 0) to_tray(moving);
    moving = from_tray = -1;
    return;
  }
  if (!drag_ok()) {
    say(part_in_world(drag) ? "It cannot go there: it would overlap another part." : "It cannot go there: it would stick out of the world.");
    moving = from_tray = -1;
    return;
  }
  if (moving >= 0) v.placed[moving] = drag;
  else v.placed.push_back(drag);
  sound_play(SND_THUD);
  moving = from_tray = -1;
  v.trails.clear();
  v.trail_part.clear();
}

static void set_gravity_from(int mx) {
  int x, y, w, h;
  slider_rect(x, y, w, h);
  float k = (float)(mx - x) / w;
  if (k < 0) k = 0;
  if (k > 1) k = 1;
  v.gravity = roundf(k * 200) / 10;
  v.pz.gravity = v.gravity;
}

static void mouse_down(int button, int mx, int my) {
  mouse_x = mx;
  mouse_y = my;
  b2Vec2 w = to_world(fr, (float)mx, (float)my);
  bool in_play = mx < play_x1() && my >= TOP && my < H - FOOT;
  if (button == SDL_BUTTON_RIGHT || button == SDL_BUTTON_MIDDLE) {
    if (dragging) return;
    int i = in_play && !v.sim ? part_at(w, true) : -1;
    if (i >= 0) part_menu(i - (int)v.pz.fixed.size());
    else main_menu();
    return;
  }
  if (button != SDL_BUTTON_LEFT) return;
  int b = button_at(mx, my);
  if (b == B_RUN) { if (v.sim) stop(); else run(); return; }
  if (b == B_RESET) { restart(); return; }
  if (b == B_HINT) { next_hint(); return; }
  if (v.pz.sandbox && my >= H - FOOT) {
    int x, y, sw, sh;
    slider_rect(x, y, sw, sh);
    if (mx >= x - 8 && mx <= x + sw + 8) { slider_held = true; set_gravity_from(mx); return; }
  }
  int t = tray_at(mx, my);
  if (t >= 0) { begin_drag_from_tray(t); return; }
  if (in_play && !v.sim) {
    int i = part_at(w, true);
    if (i >= 0) begin_move(i - (int)v.pz.fixed.size());
    else if (part_at(w, false) >= 0) say("That part belongs to the puzzle: it cannot be moved.");
  }
}

static void key_down(SDL_Keycode k, Uint16 mod) {
  bool shift = (mod & KMOD_SHIFT) != 0;
  b2Vec2 w = to_world(fr, (float)mouse_x, (float)mouse_y);
  int hover = v.sim ? -1 : part_at(w, true);
  int hp = hover >= 0 ? hover - (int)v.pz.fixed.size() : -1;
  switch (k) {
  case SDLK_SPACE:
    if (dragging) break;
    if (v.sim) stop(); else run();
    break;
  case SDLK_RETURN: case SDLK_KP_ENTER:
    if (v.sim && sim_solved(v.sim) && current >= 0 && current + 1 < (int)files.size()) open_puzzle(current + 1);
    break;
  case SDLK_ESCAPE:
    if (dragging) { dragging = false; moving = from_tray = -1; }
    else if (v.sim) stop();
    break;
  case SDLK_r:
    if (dragging) rotate_drag(shift ? 15 : -15);
    else if (hp >= 0) rotate_placed(hp, shift ? 15 : -15);
    break;
  case SDLK_f:
    if (dragging && kinds[drag.kind].flippable) drag.flip = !drag.flip;
    else if (hp >= 0) flip_placed(hp);
    break;
  case SDLK_DELETE: case SDLK_BACKSPACE:
    if (hp >= 0) to_tray(hp);
    break;
  case SDLK_h: next_hint(); break;
  case SDLK_v: show_values = !show_values; break;
  case SDLK_t: trace = !trace; if (!trace) { v.trails.clear(); v.trail_part.clear(); } break;
  default: break;
  }
}

static void events() {
  SDL_Event e;
  while (SDL_PollEvent(&e)) {
    switch (e.type) {
    case SDL_QUIT: running_app = false; break;
    case SDL_WINDOWEVENT:
      if (e.window.event == SDL_WINDOWEVENT_SIZE_CHANGED || e.window.event == SDL_WINDOWEVENT_RESIZED) resize();
      if (e.window.event == SDL_WINDOWEVENT_LEAVE) mouse_x = mouse_y = -1;
      break;
    case SDL_MOUSEMOTION:
      mouse_x = e.motion.x;
      mouse_y = e.motion.y;
      if (dragging) drag_to(mouse_x, mouse_y);
      if (slider_held) set_gravity_from(mouse_x);
      break;
    case SDL_MOUSEBUTTONDOWN: mouse_down(e.button.button, e.button.x, e.button.y); break;
    case SDL_MOUSEBUTTONUP:
      mouse_x = e.button.x;
      mouse_y = e.button.y;
      if (e.button.button == SDL_BUTTON_LEFT) {
        if (dragging) { drag_to(mouse_x, mouse_y); end_drag(); }
        slider_held = false;
      }
      break;
    case SDL_MOUSEWHEEL: {
      int notches = e.wheel.y;
      if (!notches) break;
      if (dragging) rotate_drag(notches * 15.0f);
      else if (!v.sim) {
        int i = part_at(to_world(fr, (float)mouse_x, (float)mouse_y), true);
        if (i >= 0) rotate_placed(i - (int)v.pz.fixed.size(), notches * 15.0f);
      }
      break;
    }
    case SDL_KEYDOWN: key_down(e.key.keysym.sym, e.key.keysym.mod); break;
    case SDL_DROPFILE: {
      std::string path = e.drop.file;
      SDL_free(e.drop.file);
      if (path.size() > 10 && path.compare(path.size() - 10, 10, ".mechanism") == 0) open_build(path);
      else say("Only Mechanism builds (.mechanism) can be opened.");
      break;
    }
    default:
#ifdef SDL_OSSYS
      if (e.type == SDL_OSSYS_MenuEventType()) {
        chosen(e.user.code, (const char *)e.user.data1);
        SDL_free(e.user.data1);
      }
#endif
      break;
    }
  }
  (void)shift_held;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  const char *app = getenv("APP");
  if (app && *app) app_dir = app;
  else {
    std::string self = argv[0];
    size_t slash = self.rfind('/');
    if (slash != std::string::npos) app_dir = self.substr(0, slash);
  }
  if (argc >= 2 && !strcmp(argv[1], "--check")) return check(argc >= 3 ? argv[2] : app_dir + "/Puzzles");
  if (argc >= 5 && !strcmp(argv[1], "--shot")) return shot(argv[2], argv[3], (float)atof(argv[4]), !(argc >= 6 && !strcmp(argv[5], "none")));

  SDL_SetMainReady();
  if (SDL_Init(SDL_INIT_VIDEO | SDL_INIT_AUDIO) != 0 && SDL_Init(SDL_INIT_VIDEO) != 0) {
    printf("Mechanism: SDL would not start: %s\n", SDL_GetError());
    return 1;
  }
  window = SDL_CreateWindow("Mechanism", SDL_WINDOWPOS_CENTERED, SDL_WINDOWPOS_CENTERED, 960, 640, SDL_WINDOW_RESIZABLE);
  if (!window) {
    printf("Mechanism: no window: %s\n", SDL_GetError());
    return 1;
  }
  text_init(app_dir + "/fonts");
  if (SDL_WasInit(SDL_INIT_AUDIO)) sound_init();
  progress_load();
  files = puzzle_files(app_dir + "/Puzzles");
  resize();
  const char *open = argc >= 2 && argv[1][0] != '-' ? argv[1] : nullptr;
  if (open) open_build(open);
  else if (files.empty()) open_sandbox();
  else {
    int first = 0;
    while (first + 1 < (int)files.size() && progress_solved(base(files[first]))) first++;
    open_puzzle(first);
  }
  printf("Mechanism: %zu puzzles; video %s, %s\n", files.size(), SDL_GetCurrentVideoDriver(), SDL_GetCurrentAudioDriver() ? SDL_GetCurrentAudioDriver() : "no sound");

  const double step = 1.0 / STEP_HZ;
  double pending = 0;
  Uint64 freq = SDL_GetPerformanceFrequency(), last = SDL_GetPerformanceCounter(), counted_from = last;
  int frames = 0;
  double sim_ms = 0, draw_ms = 0;
  while (running_app) {
    events();
    Uint64 t = SDL_GetPerformanceCounter();
    double dt = (double)(t - last) / (double)freq;
    last = t;
    now += (float)dt;
    if (v.sim) {
      pending += dt > 0.1 ? 0.1 : dt;
      int n = 0;
      Uint64 s0 = SDL_GetPerformanceCounter();
      while (pending >= step && n < 4) { sim_step(v.sim); pending -= step; n++; }
      sim_ms += (double)(SDL_GetPerformanceCounter() - s0) * 1000 / (double)freq;
      if (n == 4) pending = 0;
      int ev = sim_events(v.sim);
      if (ev) sound_play(ev);
      if (sim_solved(v.sim) && !solved_seen) {
        solved_seen = true;
        if (current >= 0) {
          progress_mark(base(files[current]));
          printf("Mechanism: puzzle %d, \"%s\", solved in %.2f s\n", current + 1, v.pz.title.c_str(), sim_time(v.sim));
        }
        set_title();
      }
    } else pending = 0;
    Uint64 d0 = SDL_GetPerformanceCounter();
    draw();
    draw_ms += (double)(SDL_GetPerformanceCounter() - d0) * 1000 / (double)freq;
    present();
    frames++;
    double span = (double)(t - counted_from) / (double)freq;
    if (span >= 10) {
      printf("Mechanism: %.1f frames a second%s; a frame: %.1f ms simulating, %.1f ms drawing (then shown)\n", frames / span, v.sim ? " (running)" : "",
             sim_ms / frames, draw_ms / frames);
      frames = 0;
      sim_ms = draw_ms = 0;
      counted_from = t;
    }
    Uint64 took = SDL_GetPerformanceCounter() - t;
    if ((double)took / (double)freq < 0.008) SDL_Delay(8 - (Uint32)((double)took * 1000 / (double)freq));
  }
  printf("Mechanism: goodbye\n");
  SDL_Quit();
  return 0;
}
#endif
