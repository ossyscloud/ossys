/* Scrapyard: salvage robots, crates and fizzing charges in a walled yard. OSSys's own game
   (BSD-3-Clause), C on SDL 2: drawn in software into the window's surface, its sounds made in code.
   Built by toolchains/ports/scrapyard into /apps/Games/!Scrapyard/!RunImage.

   The files: main.c (the window, the screens, keys and the menu), game.c (the yard and its
   rules), ai.c (the computer robots), art.c (every picture, drawn here by a small rasteriser, and
   the lettering), sound.c (the effects, synthesised). */
#ifndef SCRAPYARD_H
#define SCRAPYARD_H

#include <stdint.h>

#define GW 15                 /* the yard, in cells */
#define GH 13
#define CELL 48               /* pixels a cell */
#define HUD 48                /* the strip along the top */
#define SCREEN_W (GW * CELL)  /* 720 */
#define SCREEN_H (GH * CELL + HUD) /* 672 */
#define MAX_ROBOTS 4
#define MAX_CHARGES 64
#define WINS_NEEDED 3
#define FUSE_TIME 2.5f
#define FLAME_TIME 0.6f
#define CRUMBLE_TIME 0.45f
#define ROUND_TIME 180.0f
#define READY_TIME 1.6f       /* "Ready", then "Go!" for the last half second, which robots may move in */
#define GO_TIME 0.5f
#define BASE_SPEED 3.0f       /* cells a second */
#define MAX_SPEED 6.0f
#define MAX_RANGE 9
#define MAX_CARRY 8
#define INF_TIME 1e9f

enum { T_FLOOR, T_WALL, T_FENCE, T_CRATE };
enum { PU_NONE, PU_CHARGE, PU_RANGE, PU_SPEED, PU_KINDS };
enum { DIR_DOWN, DIR_UP, DIR_LEFT, DIR_RIGHT };
enum { F_L = 1, F_R = 2, F_U = 4, F_D = 8, F_ORIGIN = 16 };

typedef struct {
  float x, y;        /* the centre, in cells: cell i's centre is at i */
  int alive;
  float dying;       /* seconds since it was caught in a blast (0: not) */
  int facing;
  float walk;        /* distance moved, for the treads */
  int moving;
  int human;         /* 0: a computer robot; else the player, 1 or 2 */
  int carry;         /* charges it may have down at once */
  int range;         /* cells a blast of its runs */
  float speed;
  int wins;
  int want_dx, want_dy; /* where a player is steering it this step */
  /* a computer robot's mind */
  float think;
  int tx, ty, has_target;
  float idle;
} Robot;

typedef struct { int x, y, owner, range, live; float t; } Charge;

typedef struct {
  uint8_t tile[GH][GW];
  uint8_t hidden[GH][GW];   /* what a crate holds */
  uint8_t item[GH][GW];     /* a power-up lying in the open */
  float flame[GH][GW];      /* seconds of flame left */
  uint8_t flame_bits[GH][GW];
  float crumble[GH][GW];    /* a crate breaking up: seconds left */
  uint8_t floor_var[GH][GW];
  uint8_t wall_var[GH][GW];
  uint8_t scorch_new[GH][GW]; /* a flame went out here: art.c marks the floor */
  Charge charge[MAX_CHARGES];
  Robot robot[MAX_ROBOTS];
  int nrobots, humans;
  int round;
  float clock;              /* seconds since the round began */
  float ready;              /* seconds of "Ready" left */
  float time_left;
  float end_wait;           /* < 0 until one robot (or none) is left */
  int over;                 /* the round is decided */
  int winner;               /* who won it, or -1: nobody */
  uint32_t seed, rng;
  /* what happened this step, for the sounds */
  int ev_blast, ev_drop, ev_pickup, ev_defeat;
} Game;

extern const char *const robot_names[MAX_ROBOTS];
extern const uint8_t robot_colours[MAX_ROBOTS][3];

/* game.c */
uint32_t rnd_next(uint32_t *s);
float rnd_float(uint32_t *s);
void game_new_match(Game *g, int humans, int computers, uint32_t seed);
void game_start_round(Game *g);
void game_update(Game *g, float dt);
int game_drop(Game *g, int who);
int game_solid(const Game *g, int x, int y);
int game_charge_at(const Game *g, int x, int y);
void game_move(Game *g, Robot *r, int axis, int dir, float dist);
int game_cell(float v);
int game_live_charges(const Game *g, int owner);

/* ai.c */
void ai_update(Game *g, int who, float dt);

/* art.c */
void art_init(void);
void art_new_round(const Game *g);
void art_draw_title(uint32_t *fb, float t, int humans, int computers);
void art_draw_game(uint32_t *fb, Game *g);
void art_draw_banner(uint32_t *fb, const char *big, const char *small, const char *smaller);
void art_draw_scores(uint32_t *fb, const Game *g, int y);
void art_draw_text(uint32_t *fb, int x, int y, int scale, const char *s, uint32_t rgb);
int art_text_width(const char *s, int scale);
void art_dim(uint32_t *fb, float amount);

/* sound.c */
enum { SND_FUSE, SND_BLAST, SND_PICKUP, SND_DEFEAT, SND_BLIP, SND_WIN, SND_KINDS };
void sound_init(void);
void sound_play(int kind);
void sound_set_enabled(int on);
int sound_enabled(void);

#endif
