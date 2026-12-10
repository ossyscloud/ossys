/* Scrapyard: the yard and its rules. */
#include <math.h>
#include <stdio.h>
#include <string.h>

#include "scrapyard.h"

const char *const robot_names[MAX_ROBOTS] = { "AMBER", "TEAL", "ROSE", "LIME" };
const uint8_t robot_colours[MAX_ROBOTS][3] = { { 236, 176, 48 }, { 56, 186, 196 }, { 214, 84, 160 }, { 128, 196, 72 } };

/* Where the robots start: opposite corners first, so two robots begin as far apart as they can. */
static const int corners[MAX_ROBOTS][2] = { { 1, 1 }, { GW - 2, GH - 2 }, { GW - 2, 1 }, { 1, GH - 2 } };
static const int steps[4][2] = { { -1, 0 }, { 1, 0 }, { 0, -1 }, { 0, 1 } };
static const uint8_t bit_of[4] = { F_L, F_R, F_U, F_D };
static const uint8_t back_of[4] = { F_R, F_L, F_D, F_U };

uint32_t rnd_next(uint32_t *s) {
  uint32_t x = *s ? *s : 0x9e3779b9u;
  x ^= x << 13;
  x ^= x >> 17;
  x ^= x << 5;
  return *s = x;
}

float rnd_float(uint32_t *s) { return (float)(rnd_next(s) >> 8) / 16777216.0f; }

int game_cell(float v) { return (int)floorf(v + 0.5f); }

int game_charge_at(const Game *g, int x, int y) {
  for (int i = 0; i < MAX_CHARGES; i++)
    if (g->charge[i].live && g->charge[i].x == x && g->charge[i].y == y) return i;
  return -1;
}

int game_live_charges(const Game *g, int owner) {
  int n = 0;
  for (int i = 0; i < MAX_CHARGES; i++) n += g->charge[i].live && g->charge[i].owner == owner;
  return n;
}

/* Whether a robot may not go into a cell: scrap, a crate (whole or breaking), or a charge. */
int game_solid(const Game *g, int x, int y) {
  if (x < 0 || y < 0 || x >= GW || y >= GH) return 1;
  if (g->tile[y][x] != T_FLOOR || g->crumble[y][x] > 0) return 1;
  return game_charge_at(g, x, y) >= 0;
}

void game_new_match(Game *g, int humans, int computers, uint32_t seed) {
  memset(g, 0, sizeof *g);
  g->humans = humans;
  g->nrobots = humans + computers;
  if (g->nrobots > MAX_ROBOTS) g->nrobots = MAX_ROBOTS;
  for (int i = 0; i < g->nrobots; i++) g->robot[i].human = i < humans ? i + 1 : 0;
  g->seed = seed;
  printf("new match: %d player%s, %d computer robot%s, seed %u\n", humans, humans == 1 ? "" : "s", computers, computers == 1 ? "" : "s", (unsigned)seed);
  game_start_round(g);
}

static int kept_clear(int x, int y) {
  for (int c = 0; c < MAX_ROBOTS; c++) {
    int cx = corners[c][0], cy = corners[c][1];
    int ix = cx == 1 ? 1 : -1, iy = cy == 1 ? 1 : -1;
    if ((x == cx && y == cy) || (x == cx + ix && y == cy) || (x == cx && y == cy + iy)) return 1;
  }
  return 0;
}

void game_start_round(Game *g) {
  g->round++;
  g->rng = g->seed * 2654435761u + (uint32_t)g->round * 40503u + 7u;
  memset(g->tile, 0, sizeof g->tile);
  memset(g->hidden, 0, sizeof g->hidden);
  memset(g->item, 0, sizeof g->item);
  memset(g->flame, 0, sizeof g->flame);
  memset(g->flame_bits, 0, sizeof g->flame_bits);
  memset(g->crumble, 0, sizeof g->crumble);
  memset(g->scorch_new, 0, sizeof g->scorch_new);
  memset(g->charge, 0, sizeof g->charge);
  int crates = 0;
  for (int y = 0; y < GH; y++)
    for (int x = 0; x < GW; x++) {
      g->floor_var[y][x] = (uint8_t)(rnd_next(&g->rng) % 8);
      g->wall_var[y][x] = (uint8_t)(rnd_next(&g->rng) % 8);
      if (x == 0 || y == 0 || x == GW - 1 || y == GH - 1) g->tile[y][x] = T_FENCE;
      else if (x % 2 == 0 && y % 2 == 0) g->tile[y][x] = T_WALL;
      else if (!kept_clear(x, y) && rnd_float(&g->rng) < 0.64f) {
        g->tile[y][x] = T_CRATE;
        crates++;
        float r = rnd_float(&g->rng);
        g->hidden[y][x] = r < 0.13f ? PU_CHARGE : r < 0.26f ? PU_RANGE : r < 0.34f ? PU_SPEED : PU_NONE;
      }
    }
  for (int i = 0; i < g->nrobots; i++) {
    Robot *r = &g->robot[i];
    int wins = r->wins, human = r->human;
    memset(r, 0, sizeof *r);
    r->wins = wins;
    r->human = human;
    r->x = (float)corners[i][0];
    r->y = (float)corners[i][1];
    r->alive = 1;
    r->facing = DIR_DOWN;
    r->carry = 1;
    r->range = 2;
    r->speed = BASE_SPEED;
    r->think = 0.2f * (float)i;
  }
  g->clock = 0;
  g->ready = READY_TIME;
  g->time_left = ROUND_TIME;
  g->end_wait = -1;
  g->over = 0;
  g->winner = -1;
  printf("round %d begins: %d crates\n", g->round, crates);
}

/* Moves a robot along one axis (0: x, 1: y) by up to dist cells in direction dir (-1 or 1). A robot
   off the middle of its row or column is first brought onto it, or onto the next one when that way
   is open and the nearer is not (so a robot slips round corners); it stops at the middle of a cell
   whose next is solid. */
void game_move(Game *g, Robot *r, int axis, int dir, float dist) {
  float *along = axis == 0 ? &r->x : &r->y;
  float *across = axis == 0 ? &r->y : &r->x;
#define SOLID_AT(a, b) (axis == 0 ? game_solid(g, (a), (b)) : game_solid(g, (b), (a)))
  int ac = game_cell(*along), qc = game_cell(*across);
  float off = *across - (float)qc;
  if (fabsf(off) > 0.001f) {
    int want = qc, can = 1;
    if (SOLID_AT(ac + dir, qc)) {
      int other = qc + (off > 0 ? 1 : -1);
      if (!SOLID_AT(ac + dir, other) && !SOLID_AT(ac, other)) want = other;
      else can = 0;
    }
    if (can) {
      float d = (float)want - *across;
      float step = fminf(fabsf(d), dist);
      *across += d > 0 ? step : -step;
      dist -= step;
      if (fabsf(*across - (float)want) > 0.001f) return;
      *across = (float)want;
      qc = want;
    }
  }
  float next = *along + (float)dir * dist;
  if (SOLID_AT(ac + dir, qc)) {
    if (dir > 0) next = *along < (float)ac ? fminf(next, (float)ac) : *along;
    else next = *along > (float)ac ? fmaxf(next, (float)ac) : *along;
  }
  *along = next;
#undef SOLID_AT
}

int game_drop(Game *g, int who) {
  Robot *r = &g->robot[who];
  if (!r->alive || g->ready > GO_TIME || g->over) return 0;
  int x = game_cell(r->x), y = game_cell(r->y);
  if (g->tile[y][x] != T_FLOOR || game_charge_at(g, x, y) >= 0) return 0;
  if (game_live_charges(g, who) >= r->carry) return 0;
  for (int i = 0; i < MAX_CHARGES; i++) {
    Charge *c = &g->charge[i];
    if (c->live) continue;
    c->live = 1;
    c->x = x;
    c->y = y;
    c->owner = who;
    c->range = r->range;
    c->t = FUSE_TIME;
    g->ev_drop++;
    printf("%s drops a charge at %d,%d\n", robot_names[who], x, y);
    return 1;
  }
  return 0;
}

static void light(Game *g, int x, int y, uint8_t bits) {
  g->flame[y][x] = FLAME_TIME;
  g->flame_bits[y][x] |= bits;
}

static void detonate(Game *g, int k) {
  Charge *c = &g->charge[k];
  c->live = 0;
  light(g, c->x, c->y, F_ORIGIN);
  int crates = 0;
  for (int d = 0; d < 4; d++) {
    int px = c->x, py = c->y;
    for (int s = 1; s <= c->range; s++) {
      int x = c->x + steps[d][0] * s, y = c->y + steps[d][1] * s;
      uint8_t t = g->tile[y][x];
      if (t == T_WALL || t == T_FENCE) break;
      if (g->crumble[y][x] > 0) break;   /* already burning: it takes the blast */
      g->flame_bits[py][px] |= bit_of[d];
      if (t == T_CRATE) {
        g->crumble[y][x] = CRUMBLE_TIME;
        light(g, x, y, back_of[d]);
        crates++;
        break;
      }
      light(g, x, y, back_of[d]);
      if (g->item[y][x]) { g->item[y][x] = PU_NONE; break; }
      int other = game_charge_at(g, x, y);
      if (other >= 0) g->charge[other].t = 0; /* it goes off too */
      px = x;
      py = y;
    }
  }
  g->ev_blast++;
  printf("blast at %d,%d (range %d, %d crate%s)\n", c->x, c->y, c->range, crates, crates == 1 ? "" : "s");
}

static void defeat(Game *g, int i) {
  Robot *r = &g->robot[i];
  r->alive = 0;
  r->dying = 0.0001f;
  g->ev_defeat++;
  printf("%s is defeated\n", robot_names[i]);
}

static void pick_up(Game *g, Robot *r, int who, int x, int y) {
  uint8_t it = g->item[y][x];
  if (!it) return;
  g->item[y][x] = PU_NONE;
  if (it == PU_CHARGE && r->carry < MAX_CARRY) r->carry++;
  if (it == PU_RANGE && r->range < MAX_RANGE) r->range++;
  if (it == PU_SPEED) r->speed = fminf(MAX_SPEED, r->speed + 0.6f);
  g->ev_pickup++;
  printf("%s picks up %s\n", robot_names[who], it == PU_CHARGE ? "another charge" : it == PU_RANGE ? "a longer blast" : "more speed");
}

void game_update(Game *g, float dt) {
  g->clock += dt;
  if (g->ready > 0) g->ready -= dt;
  int moving = g->ready <= GO_TIME && !g->over;
  if (moving && g->end_wait < 0) {
    g->time_left -= dt;
    if (g->time_left <= 0) {
      g->time_left = 0;
      g->over = 1;
      g->winner = -1;
      printf("round %d: time is up, nobody wins it\n", g->round);
    }
  }
  /* Fuses, then whatever goes off (and whatever that sets off). */
  for (int i = 0; i < MAX_CHARGES; i++)
    if (g->charge[i].live) g->charge[i].t -= dt;
  for (int found = 1; found;) {
    found = 0;
    for (int i = 0; i < MAX_CHARGES; i++)
      if (g->charge[i].live && g->charge[i].t <= 0) { detonate(g, i); found = 1; }
  }
  for (int y = 0; y < GH; y++)
    for (int x = 0; x < GW; x++) {
      if (g->flame[y][x] > 0) {
        g->flame[y][x] -= dt;
        if (g->flame[y][x] <= 0) {
          g->flame[y][x] = 0;
          g->flame_bits[y][x] = 0;
          g->scorch_new[y][x] = 1;
        }
      }
      if (g->crumble[y][x] > 0) {
        g->crumble[y][x] -= dt;
        if (g->crumble[y][x] <= 0) {
          g->crumble[y][x] = 0;
          g->tile[y][x] = T_FLOOR;
          g->item[y][x] = g->hidden[y][x];
          g->hidden[y][x] = PU_NONE;
        }
      }
    }
  for (int i = 0; i < g->nrobots; i++) {
    Robot *r = &g->robot[i];
    if (!r->alive) {
      if (r->dying > 0) r->dying += dt;
      continue;
    }
    r->moving = 0;
    if (moving) {
      if (r->human) {
        float dist = r->speed * dt;
        if (r->want_dx) { game_move(g, r, 0, r->want_dx, dist); r->facing = r->want_dx < 0 ? DIR_LEFT : DIR_RIGHT; r->moving = 1; }
        else if (r->want_dy) { game_move(g, r, 1, r->want_dy, dist); r->facing = r->want_dy < 0 ? DIR_UP : DIR_DOWN; r->moving = 1; }
        if (r->moving) r->walk += dist;
      } else ai_update(g, i, dt);
    }
    int x = game_cell(r->x), y = game_cell(r->y);
    if (g->flame[y][x] > 0) { defeat(g, i); continue; }
    pick_up(g, r, i, x, y);
  }
  if (g->over) return;
  int alive = 0, last = -1;
  for (int i = 0; i < g->nrobots; i++)
    if (g->robot[i].alive) { alive++; last = i; }
  if (alive <= 1 && g->end_wait < 0) g->end_wait = 1.2f; /* a moment, so that a robot caught by the same blast goes too */
  if (g->end_wait >= 0) {
    g->end_wait -= dt;
    if (g->end_wait <= 0) {
      g->over = 1;
      g->winner = alive == 1 ? last : -1;
      if (g->winner >= 0) {
        g->robot[last].wins++;
        printf("round %d: %s wins it (%d)\n", g->round, robot_names[last], g->robot[last].wins);
      } else printf("round %d: nobody is left\n", g->round);
    }
  }
}
