/* Mechanism: a puzzle of contraptions on Box2D. What the files share.

   mechanism.h   this
   json.cpp      a small JSON reader and the writing of numbers and strings
   parts.cpp     the parts: their properties, their bodies and joints, and how each is drawn
   sim.cpp       a puzzle in motion: the world built from the parts, fans, belts, bells, switches, the goal
   puzzle.cpp    puzzles and builds read from files, the solution placed, progress kept
   draw.cpp      drawing into the frame (anti-aliased shapes) and lettering (SDL_ttf)
   sound.cpp     the few sounds, made in code
   main.cpp      the window, the tray, editing and running, the menus, and --check

   OSSys's own, BSD-3-Clause. World units are metres, y upwards; the world is WORLD_W by WORLD_H. */
#ifndef MECHANISM_H
#define MECHANISM_H

#include <stdint.h>
#include <string>
#include <vector>

#include <box2d/box2d.h>

#define WORLD_W 20.0f
#define WORLD_H 14.0f
#define STEP_HZ 60
#define SUBSTEPS 2
#define PI_F 3.14159265f

/* ---- JSON ---- */
struct Json {
  enum Type { NUL, BOOL, NUM, STR, ARR, OBJ } type = NUL;
  double num = 0;
  bool b = false;
  std::string str;
  std::vector<Json> items;                 /* ARR, and OBJ's values */
  std::vector<std::string> keys;           /* OBJ */
  const Json *get(const char *key) const;  /* NULL if absent or not an object */
  double number(const char *key, double fallback) const;
  std::string string(const char *key, const char *fallback) const;
  bool boolean(const char *key, bool fallback) const;
};
bool json_parse(const std::string &text, Json &out, std::string &error);
std::string json_quote(const std::string &s);
std::string json_num(double v);
bool read_file(const std::string &path, std::string &out);

/* ---- Parts ---- */
enum Kind {
  K_BEAM, K_RAMP, K_BALL, K_CRATE, K_DOMINO, K_SEESAW, K_PULLEY, K_SPRING, K_TRAMPOLINE,
  K_GEAR, K_CONVEYOR, K_FAN, K_BUCKET, K_BELL, K_SWITCH, K_LAMP, K_COUNT
};
enum { BALL_LIGHT, BALL_MEDIUM, BALL_HEAVY, BALL_BOUNCY, BALL_KINDS };

struct Part {
  Kind kind = K_BEAM;
  std::string id;          /* a name goals and power links use; may be empty */
  float x = 0, y = 0;      /* metres */
  float angle = 0;         /* degrees, anticlockwise */
  float length = 0;        /* beam, ramp, seesaw, conveyor: its length; pulley: the span between its wheels */
  int variant = 0;         /* ball: BALL_*; gear: 0 small, 1 large */
  bool flip = false;       /* conveyor: runs the other way; fan: blows the other way; ramp: slopes the other way */
  float arm = 0;           /* gear: the length of its arm (0: none) */
  float motor = 0;         /* gear: turns by itself at this speed (radians a second; 0: free) */
  float drop_a = 2, drop_b = 2; /* pulley: how far each hook hangs below its wheel */
  std::string power;       /* fan, conveyor, lamp, gear motor: runs only once this switch is on */
  bool fixed = true;       /* part of the puzzle: cannot be moved */
  int tray = -1;           /* placed parts: the tray entry it came from */
};

struct KindInfo {
  const char *name;        /* in files */
  const char *title;       /* to the player */
  bool rotatable, flippable;
  float default_length;
};
extern const KindInfo kinds[K_COUNT];
int kind_of(const std::string &name);  /* -1 if none */
const char *ball_title(int variant);
void part_defaults(Part &p);            /* length and the like, for what was left out */

/* A part's bodies and the shapes on them, in the part's own frame. */
struct Piece {
  int body;
  bool circle;
  b2PolygonShape poly;
  b2CircleShape disc;
  float density, friction, restitution;
  int role;                /* ROLE_* */
  bool sensor;
};
enum { ROLE_SOLID, ROLE_BELL, ROLE_LEVER, ROLE_BELT, ROLE_PAD };
struct BodySpec {
  b2BodyType type;
  b2Vec2 at;               /* in the part's frame */
  float angle;             /* radians, in the part's frame */
  bool fixed_rotation;
  int group;               /* collision group (negative: never collide with each other) */
};
struct Geometry {
  std::vector<BodySpec> bodies;
  std::vector<Piece> pieces;
};
void part_geometry(const Part &p, Geometry &g);
b2Transform part_frame(const Part &p);
/* Where each body of a part stands when nothing has moved. */
void part_rest(const Part &p, const Geometry &g, std::vector<b2Transform> &xf);
bool parts_overlap(const Part &a, const Part &b);
bool part_in_world(const Part &p);
/* Mass (kg, 0 for a fixed part), friction and restitution of a part's main body, for Show values. */
void part_values(const Part &p, float &mass, float &friction, float &restitution, bool &moves);
float gear_radius(const Part &p);
bool gears_mesh(const Part &a, const Part &b);
/* Fan: the region it blows over, in its own frame. */
#define FAN_REACH 6.0f
#define FAN_HALF 0.8f
#define FAN_FORCE 2.0f
#define BELT_SPEED 2.5f
#define SPRING_K 500.0f   /* newtons a metre */
#define SPRING_C 0.5f     /* newtons a metre a second */

/* ---- A puzzle ---- */
enum GoalType { G_NONE, G_INSIDE, G_BUCKET, G_TOUCH, G_SWITCH, G_BELL, G_LAMP };
struct Goal {
  GoalType type = G_NONE;
  std::string a, b;        /* the parts named */
  float x0 = 0, y0 = 0, x1 = 0, y1 = 0; /* G_INSIDE: the region */
  float hold = 0.5f;       /* seconds the condition must hold (inside, bucket) */
};
struct TrayEntry {
  Part part;               /* the template: kind, length, variant, ... */
  int count;               /* -1: as many as wanted */
  int used;
};
struct Puzzle {
  std::string file, title, goal_text;
  std::vector<std::string> hints;
  float gravity = 9.8f;
  std::vector<Part> fixed;
  std::vector<TrayEntry> tray;
  std::vector<Goal> goals;  /* all must hold */
  std::vector<Part> solution;
  bool sandbox = false;
};
bool puzzle_load(const std::string &path, Puzzle &pz, std::string &error);
void puzzle_sandbox(Puzzle &pz);
/* Reads a part from JSON (fixed ones, placements, tray templates). */
bool part_from_json(const Json &j, Part &p, std::string &error);
std::string part_to_json(const Part &p);
std::vector<std::string> puzzle_files(const std::string &dir);
/* Whether a part may go where it is, among the others (not overlapping, inside the world). */
bool placement_ok(const Puzzle &pz, const std::vector<Part> &placed, const Part &p, int ignore);
/* Puts the stored solution in place: false (with why) if it does not fit the tray or the puzzle. */
bool place_solution(const Puzzle &pz, std::vector<Part> &placed, std::string &why);
bool build_save(const std::string &path, const Puzzle &pz, const std::vector<Part> &placed, std::string &error);
bool build_load(const std::string &path, Puzzle &pz, std::vector<Part> &placed, std::string &error);

/* Progress: which puzzles are solved, kept in $HOME/.config/mechanism/progress.json. */
void progress_load(void);
bool progress_solved(const std::string &file);
void progress_mark(const std::string &file);

/* ---- The simulation ---- */
struct Sim;
Sim *sim_new(const Puzzle &pz, const std::vector<Part> &placed, float gravity);
void sim_free(Sim *s);
void sim_step(Sim *s);                 /* one step of 1/STEP_HZ s */
bool sim_solved(const Sim *s);         /* the goal has been reached (and stays reached) */
float sim_time(const Sim *s);
int sim_steps(const Sim *s);
/* The transforms of part i's bodies now (parts numbered fixed first, then placed). */
void sim_part_xf(const Sim *s, int i, std::vector<b2Transform> &xf);
bool sim_switch_on(const Sim *s, const std::string &id);
std::string sim_switch_name(const Sim *s, int i);  /* the name a switch's state is kept under */
bool sim_powered(const Sim *s, const Part &p);
float sim_bell_ring(const Sim *s, int i);   /* seconds since part i (a bell) was struck, or -1 */
int sim_events(Sim *s);                     /* SND_* bits since last asked */
float sim_goal_progress(const Sim *s);      /* 0..1 of the hold time, for drawing */
/* Trace paths: each moving part's main body, every few steps. */
const std::vector<std::vector<b2Vec2>> &sim_traces(const Sim *s);
int sim_trace_part(const Sim *s, int t);

/* ---- Sound ---- */
enum { SND_BELL = 1, SND_CLICK = 2, SND_SOLVED = 4, SND_THUD = 8 };
void sound_init(void);
void sound_play(int which);
bool sound_enabled(void);
void sound_set_enabled(bool on);

/* ---- Drawing ---- */
struct Frame {
  uint32_t *px = nullptr;
  int w = 0, h = 0;
  /* the world's place in it */
  float scale = 40, ox = 0, oy = 0;   /* screen = (ox + x * scale, oy - y * scale) */
  int clip_x0 = 0, clip_y0 = 0, clip_x1 = 0, clip_y1 = 0;
};
#define RGB(r, g, b) ((uint32_t)(((r) << 16) | ((g) << 8) | (b)))
void fr_clip(Frame &f, int x0, int y0, int x1, int y1);
void fr_unclip(Frame &f);
void fr_fill(Frame &f, int x, int y, int w, int h, uint32_t c, float a = 1);
void fr_vgrad(Frame &f, int x, int y, int w, int h, uint32_t top, uint32_t bottom);
/* Screen-space shapes (pixels). */
void px_poly(Frame &f, const float *xy, int n, uint32_t c, float a = 1);
void px_disc(Frame &f, float cx, float cy, float r, uint32_t c, float a = 1);
void px_ring(Frame &f, float cx, float cy, float r, float width, uint32_t c, float a = 1);
void px_line(Frame &f, float x0, float y0, float x1, float y1, float width, uint32_t c, float a = 1);
void px_rrect(Frame &f, float x0, float y0, float x1, float y1, float r, uint32_t c, float a = 1);
/* World-space shapes (metres), through the frame's scale. */
b2Vec2 to_screen(const Frame &f, b2Vec2 w);
b2Vec2 to_world(const Frame &f, float sx, float sy);
void w_poly(Frame &f, const b2Vec2 *pts, int n, uint32_t c, float a = 1);
void w_disc(Frame &f, b2Vec2 c, float r, uint32_t col, float a = 1);
void w_ring(Frame &f, b2Vec2 c, float r, float width, uint32_t col, float a = 1);
void w_line(Frame &f, b2Vec2 a, b2Vec2 b, float width, uint32_t col, float al = 1);
/* A box in a body's frame: centre (cx, cy), half sizes, rotated by `angle` there. */
void w_box(Frame &f, const b2Transform &xf, float cx, float cy, float hx, float hy, float angle, uint32_t c, float a = 1);
uint32_t shade(uint32_t c, float k);
uint32_t mix(uint32_t a, uint32_t b, float t);

/* Lettering. Sizes are pixels; style 0 regular, 1 bold. */
bool text_init(const std::string &dir);
int text_width(const char *s, int size, int style);
void text_draw(Frame &f, int x, int y, const char *s, int size, int style, uint32_t c);

/* Draws part i (of the puzzle's parts then the placed ones) with its bodies at xf. */
struct DrawState {
  float time;              /* seconds, for what moves by itself */
  bool running;
  bool powered;            /* fan, conveyor, lamp, motor */
  bool switch_on;          /* switch */
  float bell;              /* bell: seconds since struck, or -1 */
  float ghost;             /* 1 normally; less while being dragged */
  bool bad;                /* being placed where it may not go */
  bool hover;
};
void part_draw(Frame &f, const Part &p, const std::vector<b2Transform> &xf, const DrawState &st);
/* A small picture of a part in a box (the tray), centred at (cx, cy), fitting `size` pixels. */
void part_icon(Frame &f, const Part &p, float cx, float cy, float size, float time);

#endif
