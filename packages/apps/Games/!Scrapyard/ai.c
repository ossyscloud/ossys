/* Scrapyard: the computer robots. Each looks at the yard a few times a second: it works out when
   every cell will burn (each charge's fuse, shortened where an earlier blast reaches it), gets out
   of the way of any blast it stands in, drops a charge where it would open a crate or catch a
   rival and it can still get clear, and otherwise goes for power-ups, then crates, then rivals.
   It never walks into a cell that is going to burn. */
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "scrapyard.h"

static const int steps[4][2] = { { -1, 0 }, { 1, 0 }, { 0, -1 }, { 0, 1 } };

typedef struct {
  float when[GH][GW];   /* seconds until the cell burns (INF_TIME: never; 0: burning) */
  int dist[GH][GW];     /* steps from the robot (-1: not reached) */
  int from[GH][GW];     /* the cell it was reached from, y * GW + x */
  int order[GW * GH], n; /* the cells reached, nearest first */
} Map;

/* Calls f for every cell a blast at (x, y) of the given range reaches. */
static void blast_reach(const Game *g, int x, int y, int range, void (*f)(void *, int, int), void *arg) {
  f(arg, x, y);
  for (int d = 0; d < 4; d++)
    for (int s = 1; s <= range; s++) {
      int cx = x + steps[d][0] * s, cy = y + steps[d][1] * s;
      uint8_t t = g->tile[cy][cx];
      if (t == T_WALL || t == T_FENCE) break;
      f(arg, cx, cy);
      if (t == T_CRATE || g->crumble[cy][cx] > 0 || g->item[cy][cx]) break;
    }
}

typedef struct { const Game *g; int n, x[MAX_CHARGES + 1], y[MAX_CHARGES + 1], range[MAX_CHARGES + 1]; float t[MAX_CHARGES + 1]; int current, changed; Map *m; } Charges;

static void chain(void *arg, int x, int y) {
  Charges *c = arg;
  for (int j = 0; j < c->n; j++)
    if (j != c->current && c->x[j] == x && c->y[j] == y && c->t[j] > c->t[c->current]) { c->t[j] = c->t[c->current]; c->changed = 1; }
}

static void mark(void *arg, int x, int y) {
  Charges *c = arg;
  if (c->t[c->current] < c->m->when[y][x]) c->m->when[y][x] = c->t[c->current];
}

/* When each cell burns; with a charge supposed at (hx, hy) when hx >= 0. */
static void danger(const Game *g, Map *m, int hx, int hy, int hrange) {
  Charges c = { .g = g, .m = m };
  for (int i = 0; i < MAX_CHARGES; i++)
    if (g->charge[i].live) {
      c.x[c.n] = g->charge[i].x;
      c.y[c.n] = g->charge[i].y;
      c.range[c.n] = g->charge[i].range;
      c.t[c.n] = fmaxf(0, g->charge[i].t);
      c.n++;
    }
  if (hx >= 0) { c.x[c.n] = hx; c.y[c.n] = hy; c.range[c.n] = hrange; c.t[c.n] = FUSE_TIME; c.n++; }
  for (int pass = 0; pass < c.n; pass++) {
    c.changed = 0;
    for (c.current = 0; c.current < c.n; c.current++) blast_reach(g, c.x[c.current], c.y[c.current], c.range[c.current], chain, &c);
    if (!c.changed) break;
  }
  for (int y = 0; y < GH; y++)
    for (int x = 0; x < GW; x++) m->when[y][x] = g->flame[y][x] > 0 ? 0 : INF_TIME;
  for (c.current = 0; c.current < c.n; c.current++) blast_reach(g, c.x[c.current], c.y[c.current], c.range[c.current], mark, &c);
}

/* Reaches every cell the robot can get to without being burnt on the way. Careful (not fleeing),
   it keeps out of every cell that is to burn at all. */
static void reach(const Game *g, const Robot *r, Map *m, int careful) {
  int sx = game_cell(r->x), sy = game_cell(r->y);
  for (int y = 0; y < GH; y++)
    for (int x = 0; x < GW; x++) m->dist[y][x] = -1;
  m->n = 0;
  m->dist[sy][sx] = 0;
  m->from[sy][sx] = sy * GW + sx;
  m->order[m->n++] = sy * GW + sx;
  float per = 1.0f / r->speed;
  for (int head = 0; head < m->n; head++) {
    int x = m->order[head] % GW, y = m->order[head] / GW;
    int k = m->dist[y][x] + 1;
    for (int d = 0; d < 4; d++) {
      int nx = x + steps[d][0], ny = y + steps[d][1];
      if (m->dist[ny][nx] >= 0 || game_solid(g, nx, ny)) continue;
      float burn = m->when[ny][nx];
      float arrive = (float)k * per, leave = arrive + per;
      if (careful) {
        if (burn < INF_TIME) continue;
      } else if (!(burn >= leave + 0.3f || (burn > 0 && burn + FLAME_TIME + 0.15f < arrive - per))) continue;
      m->dist[ny][nx] = k;
      m->from[ny][nx] = y * GW + x;
      m->order[m->n++] = ny * GW + nx;
    }
  }
}

/* The first step on the way to a cell reached. */
static void first_step(const Map *m, int sx, int sy, int gx, int gy, int *fx, int *fy) {
  int at = gy * GW + gx, start = sy * GW + sx;
  while (m->from[at / GW][at % GW] != start && at != start) at = m->from[at / GW][at % GW];
  *fx = at % GW;
  *fy = at / GW;
}

static int crate_next_to(const Game *g, const Map *m, int x, int y) {
  for (int d = 0; d < 4; d++) {
    int cx = x + steps[d][0], cy = y + steps[d][1];
    if (g->tile[cy][cx] == T_CRATE && g->crumble[cy][cx] <= 0 && m->when[cy][cx] >= INF_TIME) return 1;
  }
  return 0;
}

/* Whether a blast from (x, y) would catch a rival where it stands. */
static int rival_in_line(const Game *g, int who, int x, int y, int range) {
  for (int i = 0; i < g->nrobots; i++) {
    const Robot *e = &g->robot[i];
    if (i == who || !e->alive) continue;
    int ex = game_cell(e->x), ey = game_cell(e->y);
    if (ex != x && ey != y) continue;
    int dx = ex > x ? 1 : ex < x ? -1 : 0, dy = ey > y ? 1 : ey < y ? -1 : 0;
    int n = abs(ex - x) + abs(ey - y);
    if (n > range) continue;
    int clear = 1;
    for (int s = 1; s < n && clear; s++) {
      uint8_t t = g->tile[y + dy * s][x + dx * s];
      if (t != T_FLOOR) clear = 0;
    }
    if (clear) return 1;
  }
  return 0;
}

static void go(Robot *r, int x, int y) {
  r->tx = x;
  r->ty = y;
  r->has_target = 1;
}

static void decide(Game *g, int who) {
  Robot *r = &g->robot[who];
  int sx = game_cell(r->x), sy = game_cell(r->y);
  static Map m;
  danger(g, &m, -1, 0, 0);
  r->has_target = 0;
  if (m.when[sy][sx] < INF_TIME) {
    /* In the way of a blast: to the nearest cell no blast reaches. */
    reach(g, r, &m, 0);
    for (int i = 1; i < m.n; i++) {
      int x = m.order[i] % GW, y = m.order[i] / GW;
      if (m.when[y][x] >= INF_TIME) {
        int fx, fy;
        first_step(&m, sx, sy, x, y, &fx, &fy);
        go(r, fx, fy);
        return;
      }
    }
    /* Nowhere safe: the neighbour that burns last. */
    float best = m.when[sy][sx];
    for (int d = 0; d < 4; d++) {
      int x = sx + steps[d][0], y = sy + steps[d][1];
      if (!game_solid(g, x, y) && m.when[y][x] > best) { best = m.when[y][x]; go(r, x, y); }
    }
    return;
  }
  /* Drop a charge here? Only if it would do some good and there is a way out afterwards. */
  if (game_live_charges(g, who) < r->carry && game_charge_at(g, sx, sy) < 0 &&
      (crate_next_to(g, &m, sx, sy) || rival_in_line(g, who, sx, sy, r->range))) {
    static Map after;
    danger(g, &after, sx, sy, r->range);
    reach(g, r, &after, 0);
    for (int i = 1; i < after.n; i++) {
      int x = after.order[i] % GW, y = after.order[i] / GW;
      if (after.when[y][x] >= INF_TIME && after.dist[y][x] <= 6) {
        int fx, fy;
        first_step(&after, sx, sy, x, y, &fx, &fy);
        if (game_drop(g, who)) {
          go(r, fx, fy);
          return;
        }
        break;
      }
    }
  }
  reach(g, r, &m, 1);
  /* Now and then, a wander: it keeps them from being perfectly predictable. */
  if (rnd_float(&g->rng) < 0.06f && m.n > 1) {
    int i = 1 + (int)(rnd_next(&g->rng) % (uint32_t)(m.n - 1));
    int x = m.order[i] % GW, y = m.order[i] / GW;
    if (m.dist[y][x] <= 4) {
      int fx, fy;
      first_step(&m, sx, sy, x, y, &fx, &fy);
      go(r, fx, fy);
      return;
    }
  }
  int goal = -1;
  for (int i = 0; i < m.n && goal < 0; i++) {
    int x = m.order[i] % GW, y = m.order[i] / GW;
    if (g->item[y][x] && m.dist[y][x] <= 10) goal = m.order[i];
  }
  int with_charge = game_live_charges(g, who) < r->carry;
  for (int i = 1; i < m.n && goal < 0 && with_charge; i++) { /* (not here: it would have dropped, had it a way out) */
    int x = m.order[i] % GW, y = m.order[i] / GW;
    if (crate_next_to(g, &m, x, y) || rival_in_line(g, who, x, y, r->range)) goal = m.order[i];
  }
  if (goal < 0 && with_charge) {
    /* Towards the nearest rival, as near as it can get. */
    int best = 1 << 30;
    for (int i = 0; i < m.n; i++) {
      int x = m.order[i] % GW, y = m.order[i] / GW;
      for (int e = 0; e < g->nrobots; e++) {
        if (e == who || !g->robot[e].alive) continue;
        int d = abs(game_cell(g->robot[e].x) - x) + abs(game_cell(g->robot[e].y) - y);
        if (d * 4 + m.dist[y][x] < best) { best = d * 4 + m.dist[y][x]; goal = m.order[i]; }
      }
    }
  }
  if (goal >= 0 && goal != sy * GW + sx) {
    int fx, fy;
    first_step(&m, sx, sy, goal % GW, goal / GW, &fx, &fy);
    go(r, fx, fy);
  }
}

void ai_update(Game *g, int who, float dt) {
  Robot *r = &g->robot[who];
  int cx = game_cell(r->x), cy = game_cell(r->y);
  int centred = fabsf(r->x - (float)cx) < 0.06f && fabsf(r->y - (float)cy) < 0.06f;
  r->think -= dt;
  int bad = r->has_target && ((r->tx != cx || r->ty != cy) && (game_solid(g, r->tx, r->ty) || g->flame[r->ty][r->tx] > 0));
  if (bad || (r->think <= 0 && (centred || !r->has_target))) {
    decide(g, who);
    r->think = 0.07f + 0.10f * rnd_float(&g->rng);
  }
  if (!r->has_target) return;
  float dx = (float)r->tx - r->x, dy = (float)r->ty - r->y;
  if (fabsf(dx) < 0.001f && fabsf(dy) < 0.001f) {
    r->x = (float)r->tx;
    r->y = (float)r->ty;
    r->has_target = 0;
    return;
  }
  int axis = fabsf(dx) >= fabsf(dy) ? 0 : 1;
  float d = axis == 0 ? dx : dy;
  int dir = d > 0 ? 1 : -1;
  float before_x = r->x, before_y = r->y;
  game_move(g, r, axis, dir, fminf(r->speed * dt, fabsf(d) + fabsf(axis == 0 ? dy : dx)));
  /* (game_move may spend the step bringing it onto the row: never past the target along the axis.) */
  if (axis == 0 && (r->x - (float)r->tx) * (float)dir > 0) r->x = (float)r->tx;
  if (axis == 1 && (r->y - (float)r->ty) * (float)dir > 0) r->y = (float)r->ty;
  r->facing = axis == 0 ? (dir < 0 ? DIR_LEFT : DIR_RIGHT) : (dir < 0 ? DIR_UP : DIR_DOWN);
  float moved = fabsf(r->x - before_x) + fabsf(r->y - before_y);
  r->moving = moved > 0;
  r->walk += moved;
  if (!r->moving) {
    /* Stuck (something came in the way): think again soon. */
    r->idle += dt;
    if (r->idle > 0.25f) { r->has_target = 0; r->idle = 0; r->think = 0; }
  } else r->idle = 0;
}
