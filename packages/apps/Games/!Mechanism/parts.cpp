/* Mechanism: the parts. What each is made of (bodies and shapes, in the part's own frame), whether
   two overlap, what Show values says of it, and how it is drawn. Every picture is drawn here, in
   code. OSSys's own, BSD-3-Clause. */
#include <math.h>
#include <stdio.h>
#include <string.h>

#include "mechanism.h"

const KindInfo kinds[K_COUNT] = {
  { "beam", "Girder", true, false, 4 },
  { "ramp", "Plank", true, false, 3 },
  { "ball", "Ball", false, false, 0 },
  { "crate", "Crate", true, false, 0 },
  { "domino", "Domino", true, false, 0 },
  { "seesaw", "See-saw", false, false, 4 },
  { "pulley", "Pulley", false, false, 3 },
  { "spring", "Spring", true, false, 0 },
  { "trampoline", "Trampoline", true, false, 0 },
  { "gear", "Gear", true, false, 0 },
  { "conveyor", "Conveyor belt", true, true, 4 },
  { "fan", "Fan", true, true, 0 },
  { "bucket", "Bucket", false, false, 0 },
  { "bell", "Bell", false, false, 0 },
  { "switch", "Switch", true, false, 0 },
  { "lamp", "Lamp", false, false, 0 },
};

int kind_of(const std::string &name) {
  for (int k = 0; k < K_COUNT; k++)
    if (name == kinds[k].name) return k;
  return -1;
}

static const struct {
  const char *title;
  float r, density, friction, restitution;
  uint32_t colour;
} balls[BALL_KINDS] = {
  { "Light ball", 0.30f, 0.25f, 0.5f, 0.2f, RGB(242, 196, 78) },
  { "Rubber ball", 0.40f, 1.00f, 0.6f, 0.40f, RGB(214, 66, 54) },
  { "Steel ball", 0.45f, 7.80f, 0.3f, 0.10f, RGB(96, 104, 116) },
  { "Bouncy ball", 0.35f, 0.90f, 0.6f, 0.88f, RGB(64, 176, 108) },
};

const char *ball_title(int variant) { return balls[variant < 0 || variant >= BALL_KINDS ? 1 : variant].title; }

void part_defaults(Part &p) {
  if (p.length <= 0) p.length = kinds[p.kind].default_length;
  if (p.kind == K_BALL && (p.variant < 0 || p.variant >= BALL_KINDS)) p.variant = BALL_MEDIUM;
  if (p.kind == K_GEAR && (p.variant < 0 || p.variant > 1)) p.variant = 0;
}

float gear_radius(const Part &p) { return p.variant ? 1.0f : 0.6f; }

b2Transform part_frame(const Part &p) {
  b2Transform xf;
  xf.Set(b2Vec2(p.x, p.y), p.angle * PI_F / 180);
  return xf;
}

static Piece box(int body, float hx, float hy, float cx, float cy, float angle, float density, float friction, float restitution, int role = ROLE_SOLID) {
  Piece pc;
  pc.body = body;
  pc.circle = false;
  pc.poly.SetAsBox(hx, hy, b2Vec2(cx, cy), angle);
  pc.density = density;
  pc.friction = friction;
  pc.restitution = restitution;
  pc.role = role;
  pc.sensor = false;
  return pc;
}

static Piece disc(int body, float r, float cx, float cy, float density, float friction, float restitution) {
  Piece pc;
  pc.body = body;
  pc.circle = true;
  pc.disc.m_radius = r;
  pc.disc.m_p.Set(cx, cy);
  pc.density = density;
  pc.friction = friction;
  pc.restitution = restitution;
  pc.role = ROLE_SOLID;
  pc.sensor = false;
  return pc;
}

static Piece poly(int body, const b2Vec2 *v, int n, float density, float friction, float restitution, int role = ROLE_SOLID) {
  Piece pc;
  pc.body = body;
  pc.circle = false;
  pc.poly.Set(v, n);
  pc.density = density;
  pc.friction = friction;
  pc.restitution = restitution;
  pc.role = role;
  pc.sensor = false;
  return pc;
}

static BodySpec body(b2BodyType t, float x = 0, float y = 0, float angle = 0, bool fixed_rotation = false, int group = 0) {
  BodySpec b;
  b.type = t;
  b.at.Set(x, y);
  b.angle = angle;
  b.fixed_rotation = fixed_rotation;
  b.group = group;
  return b;
}

/* The cup on each end of a pulley's rope: the rope ties on at the cup's (0, 0), its bail reaching
   down to the rim 0.55 below; inside it is 1.0 wide and 0.5 deep. */
static void cup(Geometry &g, int b) {
  g.pieces.push_back(box(b, 0.6f, 0.06f, 0, -1.09f, 0, 1, 0.6f, 0.1f));
  g.pieces.push_back(box(b, 0.05f, 0.28f, -0.55f, -0.83f, 0, 1, 0.6f, 0.1f));
  g.pieces.push_back(box(b, 0.05f, 0.28f, 0.55f, -0.83f, 0, 1, 0.6f, 0.1f));
}

void part_geometry(const Part &p, Geometry &g) {
  g.bodies.clear();
  g.pieces.clear();
  float L = p.length > 0 ? p.length : kinds[p.kind].default_length;
  switch (p.kind) {
  case K_BEAM:
    g.bodies.push_back(body(b2_staticBody));
    g.pieces.push_back(box(0, L / 2, 0.15f, 0, 0, 0, 0, 0.6f, 0.1f));
    break;
  case K_RAMP:
    g.bodies.push_back(body(b2_staticBody));
    g.pieces.push_back(box(0, L / 2, 0.1f, 0, 0, 0, 0, 0.2f, 0.1f));
    break;
  case K_BALL: {
    const auto &b = balls[p.variant < 0 || p.variant >= BALL_KINDS ? 1 : p.variant];
    g.bodies.push_back(body(b2_dynamicBody));
    g.pieces.push_back(disc(0, b.r, 0, 0, b.density, b.friction, b.restitution));
    break;
  }
  case K_CRATE:
    g.bodies.push_back(body(b2_dynamicBody));
    g.pieces.push_back(box(0, 0.45f, 0.45f, 0, 0, 0, 0.5f, 0.6f, 0.05f));
    break;
  case K_DOMINO:
    g.bodies.push_back(body(b2_dynamicBody));
    g.pieces.push_back(box(0, 0.1f, 0.55f, 0, 0, 0, 1.5f, 0.5f, 0.02f));
    break;
  case K_SEESAW: {
    /* The part's angle tilts the plank only: the stand stays upright. The plank has a lip at each end. */
    g.bodies.push_back(body(b2_staticBody, 0, 0, -p.angle * PI_F / 180));
    b2Vec2 stand[3] = { b2Vec2(-0.4f, -0.95f), b2Vec2(0.4f, -0.95f), b2Vec2(0, -0.1f) };
    g.pieces.push_back(poly(0, stand, 3, 0, 0.6f, 0.1f));
    g.bodies.push_back(body(b2_dynamicBody));
    g.pieces.push_back(box(1, L / 2, 0.1f, 0, 0, 0, 0.8f, 0.6f, 0.1f));
    g.pieces.push_back(box(1, 0.05f, 0.1f, -L / 2 + 0.05f, 0.2f, 0, 0.8f, 0.6f, 0.1f));
    g.pieces.push_back(box(1, 0.05f, 0.1f, L / 2 - 0.05f, 0.2f, 0, 0.8f, 0.6f, 0.1f));
    break;
  }
  case K_PULLEY:
    g.bodies.push_back(body(b2_staticBody));
    g.pieces.push_back(box(0, L / 2 + 0.3f, 0.08f, 0, 0.45f, 0, 0, 0.6f, 0.1f));
    g.bodies.push_back(body(b2_dynamicBody, -L / 2, -p.drop_a, 0, true));
    cup(g, 1);
    g.bodies.push_back(body(b2_dynamicBody, L / 2, -p.drop_b, 0, true));
    cup(g, 2);
    break;
  case K_SPRING:
    g.bodies.push_back(body(b2_staticBody));
    g.pieces.push_back(box(0, 0.6f, 0.1f, 0, 0.1f, 0, 0, 0.6f, 0.1f));
    g.bodies.push_back(body(b2_dynamicBody, 0, 1.0f));
    g.pieces.push_back(box(1, 0.6f, 0.08f, 0, 0, 0, 0.3f, 0.6f, 0.0f, ROLE_PAD));
    break;
  case K_TRAMPOLINE:
    g.bodies.push_back(body(b2_staticBody));
    g.pieces.push_back(box(0, 0.9f, 0.06f, 0, 0.55f, 0, 0, 0.5f, 1.0f, ROLE_PAD));
    g.pieces.push_back(box(0, 0.05f, 0.25f, -0.75f, 0.25f, 0, 0, 0.6f, 0.1f));
    g.pieces.push_back(box(0, 0.05f, 0.25f, 0.75f, 0.25f, 0, 0, 0.6f, 0.1f));
    break;
  case K_GEAR: {
    float r = gear_radius(p);
    g.bodies.push_back(body(b2_staticBody));
    g.bodies.push_back(body(b2_dynamicBody, 0, 0, 0, false, -1));
    g.pieces.push_back(disc(1, r, 0, 0, 0.6f, 0.5f, 0.1f));
    if (p.arm > r) g.pieces.push_back(box(1, p.arm / 2, 0.08f, p.arm / 2, 0, 0, 0.6f, 0.5f, 0.1f));
    break;
  }
  case K_CONVEYOR:
    g.bodies.push_back(body(b2_staticBody));
    g.pieces.push_back(box(0, L / 2, 0.15f, 0, 0, 0, 0, 0.9f, 0.0f, ROLE_BELT));
    break;
  case K_FAN:
    g.bodies.push_back(body(b2_staticBody));
    g.pieces.push_back(box(0, 0.25f, 0.45f, 0, 0, 0, 0, 0.6f, 0.1f));
    break;
  case K_BUCKET:
    g.bodies.push_back(body(b2_staticBody));
    g.pieces.push_back(box(0, 0.9f, 0.06f, 0, 0.06f, 0, 0, 0.6f, 0.05f));
    g.pieces.push_back(box(0, 0.06f, 0.5f, -0.84f, 0.5f, 0, 0, 0.6f, 0.05f));
    g.pieces.push_back(box(0, 0.06f, 0.5f, 0.84f, 0.5f, 0, 0, 0.6f, 0.05f));
    break;
  case K_BELL: {
    g.bodies.push_back(body(b2_staticBody));
    g.pieces.push_back(box(0, 0.06f, 0.15f, 0, -0.15f, 0, 0, 0.6f, 0.1f));
    b2Vec2 v[4] = { b2Vec2(-0.45f, -1.0f), b2Vec2(0.45f, -1.0f), b2Vec2(0.25f, -0.3f), b2Vec2(-0.25f, -0.3f) };
    g.pieces.push_back(poly(0, v, 4, 0, 0.5f, 0.3f, ROLE_BELL));
    break;
  }
  case K_SWITCH: {
    g.bodies.push_back(body(b2_staticBody));
    g.pieces.push_back(box(0, 0.4f, 0.1f, 0, 0.1f, 0, 0, 0.6f, 0.1f));
    Piece lever = box(0, 0.08f, 0.4f, 0, 0.55f, 0, 0, 0, 0, ROLE_LEVER);
    lever.sensor = true;
    g.pieces.push_back(lever);
    break;
  }
  case K_LAMP: {
    g.bodies.push_back(body(b2_staticBody));
    Piece post = box(0, 0.06f, 0.6f, 0, 0.6f, 0, 0, 0, 0);
    post.sensor = true;
    g.pieces.push_back(post);
    Piece bulb = disc(0, 0.28f, 0, 1.45f, 0, 0, 0);
    bulb.sensor = true;
    g.pieces.push_back(bulb);
    break;
  }
  default: break;
  }
}

void part_rest(const Part &p, const Geometry &g, std::vector<b2Transform> &xf) {
  b2Transform frame = part_frame(p);
  xf.resize(g.bodies.size());
  for (size_t i = 0; i < g.bodies.size(); i++) {
    b2Transform local;
    local.Set(g.bodies[i].at, g.bodies[i].angle);
    xf[i] = b2Mul(frame, local);
  }
}

/* A piece made a little smaller, so that parts which only touch do not count as overlapping. */
static void shrunk(const Piece &pc, b2PolygonShape &poly, b2CircleShape &disc) {
  const float by = 0.04f;
  if (pc.circle) {
    disc = pc.disc;
    disc.m_radius = pc.disc.m_radius > 2 * by ? pc.disc.m_radius - by : pc.disc.m_radius / 2;
    return;
  }
  b2Vec2 v[b2_maxPolygonVertices];
  int n = pc.poly.m_count;
  b2Vec2 c = pc.poly.m_centroid;
  for (int i = 0; i < n; i++) {
    b2Vec2 d = pc.poly.m_vertices[i] - c;
    float len = d.Length();
    float k = len > 3 * by ? (len - by) / len : 0.5f;
    v[i] = c + k * d;
  }
  poly.Set(v, n);
}

bool parts_overlap(const Part &a, const Part &b) {
  if (a.kind == K_GEAR && b.kind == K_GEAR) {
    /* gears pass over each other (their arms too); only their wheels may not be closer than meshing */
    return hypotf(a.x - b.x, a.y - b.y) < gear_radius(a) + gear_radius(b) - 0.15f;
  }
  Geometry ga, gb;
  part_geometry(a, ga);
  part_geometry(b, gb);
  std::vector<b2Transform> xa, xb;
  part_rest(a, ga, xa);
  part_rest(b, gb, xb);
  for (const Piece &pa : ga.pieces) {
    b2PolygonShape ppa; b2CircleShape cpa;
    shrunk(pa, ppa, cpa);
    const b2Shape *sa = pa.circle ? (const b2Shape *)&cpa : (const b2Shape *)&ppa;
    for (const Piece &pb : gb.pieces) {
      b2PolygonShape ppb; b2CircleShape cpb;
      shrunk(pb, ppb, cpb);
      const b2Shape *sb = pb.circle ? (const b2Shape *)&cpb : (const b2Shape *)&ppb;
      if (b2TestOverlap(sa, 0, sb, 0, xa[pa.body], xb[pb.body])) return true;
    }
  }
  /* A pulley's ropes: nothing may stand across the line from a wheel to its cup. */
  const Part *pl = a.kind == K_PULLEY ? &a : b.kind == K_PULLEY ? &b : nullptr;
  if (pl && !(a.kind == K_PULLEY && b.kind == K_PULLEY)) {
    const Part &other = pl == &a ? b : a;
    Geometry go;
    part_geometry(other, go);
    std::vector<b2Transform> xo;
    part_rest(other, go, xo);
    for (int side = 0; side < 2; side++) {
      float sx = (side ? 1 : -1) * pl->length / 2, drop = side ? pl->drop_b : pl->drop_a;
      b2PolygonShape rope;
      rope.SetAsBox(0.03f, drop / 2, b2Vec2(pl->x + sx, pl->y - drop / 2), 0);
      b2Transform id;
      id.SetIdentity();
      for (const Piece &po : go.pieces) {
        b2PolygonShape pp; b2CircleShape cp;
        shrunk(po, pp, cp);
        const b2Shape *so = po.circle ? (const b2Shape *)&cp : (const b2Shape *)&pp;
        if (b2TestOverlap(&rope, 0, so, 0, id, xo[po.body])) return true;
      }
    }
  }
  return false;
}

bool part_in_world(const Part &p) {
  Geometry g;
  part_geometry(p, g);
  std::vector<b2Transform> xf;
  part_rest(p, g, xf);
  for (const Piece &pc : g.pieces) {
    b2AABB box;
    if (pc.circle) pc.disc.ComputeAABB(&box, xf[pc.body], 0);
    else pc.poly.ComputeAABB(&box, xf[pc.body], 0);
    if (box.lowerBound.x < -0.01f || box.lowerBound.y < -0.01f || box.upperBound.x > WORLD_W + 0.01f || box.upperBound.y > WORLD_H + 0.01f) return false;
  }
  return true;
}

static int main_body(const Part &p) {
  switch (p.kind) {
  case K_SEESAW: case K_PULLEY: case K_SPRING: case K_GEAR: return 1;
  default: return 0;
  }
}

void part_values(const Part &p, float &mass, float &friction, float &restitution, bool &moves) {
  Geometry g;
  part_geometry(p, g);
  int mb = main_body(p);
  mass = 0;
  friction = restitution = 0;
  moves = mb < (int)g.bodies.size() && g.bodies[mb].type == b2_dynamicBody;
  bool first = true;
  for (const Piece &pc : g.pieces) {
    if (pc.body != mb) continue;
    b2MassData md;
    if (pc.circle) pc.disc.ComputeMass(&md, pc.density);
    else pc.poly.ComputeMass(&md, pc.density);
    mass += md.mass;
    if (first) { friction = pc.friction; restitution = pc.restitution; first = false; }
  }
  if (!moves) mass = 0;
}

bool gears_mesh(const Part &a, const Part &b) {
  if (a.kind != K_GEAR || b.kind != K_GEAR) return false;
  float d = hypotf(a.x - b.x, a.y - b.y);
  return fabsf(d - (gear_radius(a) + gear_radius(b))) < 0.12f;
}

/* ---------------------------------------------------------------- drawing */

static inline b2Vec2 at(const b2Transform &xf, float x, float y) { return b2Mul(xf, b2Vec2(x, y)); }

static void quad(Frame &f, const b2Transform &xf, float x0, float y0, float x1, float y1, uint32_t c, float a) {
  b2Vec2 v[4] = { at(xf, x0, y0), at(xf, x1, y0), at(xf, x1, y1), at(xf, x0, y1) };
  w_poly(f, v, 4, c, a);
}

/* A box with a lit top edge and a dark foot, as most of the solid parts are drawn. */
static void slab(Frame &f, const b2Transform &xf, float hx, float hy, float cx, float cy, uint32_t c, float a) {
  w_box(f, xf, cx, cy, hx, hy, 0, shade(c, 0.55f), a);
  float e = fminf(0.035f, hy * 0.3f);
  w_box(f, xf, cx, cy, hx - e, hy - e, 0, c, a);
  quad(f, xf, cx - hx + e, cy + hy - e - (hy - e) * 0.35f, cx + hx - e, cy + hy - e, mix(c, RGB(255, 255, 255), 0.25f), a);
}

static void draw_girder(Frame &f, const b2Transform &xf, float L, float a) {
  uint32_t steel = RGB(92, 112, 138);
  slab(f, xf, L / 2, 0.15f, 0, 0, steel, a);
  /* the truss: diagonals between the flanges */
  int n = (int)(L / 0.5f + 0.5f);
  if (n < 1) n = 1;
  float w = L / n;
  for (int i = 0; i < n; i++) {
    float x0 = -L / 2 + i * w;
    b2Vec2 p0 = at(xf, x0 + 0.06f, (i & 1) ? 0.08f : -0.08f), p1 = at(xf, x0 + w - 0.06f, (i & 1) ? -0.08f : 0.08f);
    w_line(f, p0, p1, 0.035f, shade(steel, 0.62f), a);
  }
  for (int i = 0; i <= n; i++) {
    float x = -L / 2 + i * w;
    if (i == 0) x += 0.08f;
    if (i == n) x -= 0.08f;
    w_disc(f, at(xf, x, 0.1f), 0.028f, RGB(196, 206, 220), a);
    w_disc(f, at(xf, x, -0.1f), 0.028f, RGB(196, 206, 220), a);
  }
}

static void draw_plank(Frame &f, const b2Transform &xf, float L, float hy, uint32_t wood, float a) {
  slab(f, xf, L / 2, hy, 0, 0, wood, a);
  for (int i = 0; i < 3; i++) {
    float y = -hy * 0.5f + i * hy * 0.45f;
    float off = (i * 0.37f) - 0.4f;
    w_line(f, at(xf, -L / 2 + 0.15f + off * 0.3f, y), at(xf, L / 2 - 0.4f + off * 0.2f, y), 0.012f, shade(wood, 0.72f), a);
  }
  w_disc(f, at(xf, -L / 2 + 0.12f, 0), 0.025f, shade(wood, 0.45f), a);
  w_disc(f, at(xf, L / 2 - 0.12f, 0), 0.025f, shade(wood, 0.45f), a);
}

static void draw_ball(Frame &f, const b2Transform &xf, int v, float a) {
  const auto &b = balls[v < 0 || v >= BALL_KINDS ? 1 : v];
  b2Vec2 c = xf.p;
  w_disc(f, c, b.r, shade(b.colour, 0.5f), a);
  w_disc(f, c, b.r - 0.03f, b.colour, a);
  if (v == BALL_BOUNCY) {
    /* a band round it, which shows it spin */
    w_line(f, at(xf, -b.r * 0.85f, -0.06f), at(xf, b.r * 0.85f, -0.06f), 0.07f, RGB(240, 240, 120), a);
    w_line(f, at(xf, -b.r * 0.85f, 0.06f), at(xf, b.r * 0.85f, 0.06f), 0.07f, RGB(40, 120, 70), a);
  } else if (v == BALL_LIGHT) {
    w_ring(f, c, b.r * 0.55f, 0.03f, shade(b.colour, 0.8f), a);
  } else {
    /* a mark that shows it spin */
    w_disc(f, at(xf, b.r * 0.5f, 0), b.r * 0.12f, shade(b.colour, 0.7f), a);
  }
  /* the light from the top left, which does not turn with it */
  w_disc(f, b2Vec2(c.x - b.r * 0.35f, c.y + b.r * 0.35f), b.r * 0.3f, mix(b.colour, RGB(255, 255, 255), 0.55f), a * 0.85f);
  w_disc(f, b2Vec2(c.x - b.r * 0.4f, c.y + b.r * 0.42f), b.r * 0.13f, RGB(255, 255, 255), a * 0.9f);
}

static void draw_crate(Frame &f, const b2Transform &xf, float a) {
  uint32_t wood = RGB(178, 124, 62);
  w_box(f, xf, 0, 0, 0.45f, 0.45f, 0, shade(wood, 0.5f), a);
  w_box(f, xf, 0, 0, 0.41f, 0.41f, 0, wood, a);
  w_box(f, xf, 0, 0, 0.30f, 0.30f, 0, shade(wood, 0.85f), a);
  w_line(f, at(xf, -0.32f, -0.32f), at(xf, 0.32f, 0.32f), 0.09f, shade(wood, 1.1f), a);
  w_line(f, at(xf, -0.32f, -0.32f), at(xf, 0.32f, 0.32f), 0.02f, shade(wood, 0.6f), a);
  for (int i = 0; i < 4; i++) {
    float sx = (i & 1) ? 0.37f : -0.37f, sy = (i & 2) ? 0.37f : -0.37f;
    w_disc(f, at(xf, sx, sy), 0.03f, RGB(70, 60, 50), a);
  }
}

static void draw_domino(Frame &f, const b2Transform &xf, float a) {
  w_box(f, xf, 0, 0, 0.1f, 0.55f, 0, RGB(40, 36, 32), a);
  w_box(f, xf, 0, 0, 0.075f, 0.525f, 0, RGB(244, 238, 222), a);
  w_line(f, at(xf, -0.06f, 0), at(xf, 0.06f, 0), 0.02f, RGB(120, 110, 100), a);
  w_disc(f, at(xf, 0, 0.27f), 0.035f, RGB(30, 30, 30), a);
  w_disc(f, at(xf, 0, -0.18f), 0.035f, RGB(30, 30, 30), a);
  w_disc(f, at(xf, 0, -0.36f), 0.035f, RGB(30, 30, 30), a);
}

static void draw_wheel(Frame &f, b2Vec2 c, float r, float turn, uint32_t col, float a) {
  w_disc(f, c, r, shade(col, 0.5f), a);
  w_disc(f, c, r - 0.04f, col, a);
  w_ring(f, c, r * 0.62f, 0.03f, shade(col, 0.7f), a);
  for (int i = 0; i < 3; i++) {
    float t = turn + i * 2 * PI_F / 3;
    w_line(f, c, b2Vec2(c.x + cosf(t) * r * 0.62f, c.y + sinf(t) * r * 0.62f), 0.03f, shade(col, 0.7f), a);
  }
  w_disc(f, c, r * 0.18f, RGB(60, 60, 64), a);
}

static void draw_cup(Frame &f, const b2Transform &xf, float a) {
  uint32_t cu = RGB(186, 112, 58);
  w_line(f, at(xf, 0, 0), at(xf, -0.55f, -0.55f), 0.025f, RGB(70, 70, 76), a);
  w_line(f, at(xf, 0, 0), at(xf, 0.55f, -0.55f), 0.025f, RGB(70, 70, 76), a);
  w_disc(f, at(xf, 0, 0), 0.06f, RGB(70, 70, 76), a);
  quad(f, xf, -0.5f, -1.03f, 0.5f, -0.56f, shade(cu, 0.5f), a * 0.3f);
  slab(f, xf, 0.6f, 0.06f, 0, -1.09f, cu, a);
  slab(f, xf, 0.05f, 0.28f, -0.55f, -0.83f, cu, a);
  slab(f, xf, 0.05f, 0.28f, 0.55f, -0.83f, cu, a);
}

static void draw_gear(Frame &f, const Part &p, const b2Transform &xf, bool powered, float a) {
  float r = gear_radius(p);
  uint32_t brass = RGB(206, 164, 64);
  int teeth = p.variant ? 20 : 12;
  float body_r = r - 0.1f;
  for (int i = 0; i < teeth; i++) {
    float t = (i + 0.5f) * 2 * PI_F / teeth;
    b2Transform tx;
    tx.Set(at(xf, cosf(t) * (r - 0.06f), sinf(t) * (r - 0.06f)), xf.q.GetAngle() + t);
    w_box(f, tx, 0, 0, 0.07f, 0.07f * (p.variant ? 1.1f : 1.0f), 0, shade(brass, 0.6f), a);
    w_box(f, tx, -0.01f, 0, 0.055f, 0.05f, 0, brass, a);
  }
  w_disc(f, xf.p, body_r, shade(brass, 0.6f), a);
  w_disc(f, xf.p, body_r - 0.035f, brass, a);
  w_ring(f, xf.p, body_r * 0.62f, 0.04f, shade(brass, 0.8f), a);
  /* holes in the web, which show it turn */
  for (int i = 0; i < 4; i++) {
    float t = i * PI_F / 2 + PI_F / 4;
    w_disc(f, at(xf, cosf(t) * body_r * 0.4f, sinf(t) * body_r * 0.4f), body_r * 0.13f, shade(brass, 0.55f), a);
  }
  if (p.arm > r) {
    w_box(f, xf, p.arm / 2, 0, p.arm / 2, 0.08f, 0, RGB(80, 66, 40), a);
    w_box(f, xf, p.arm / 2, 0.015f, p.arm / 2 - 0.02f, 0.045f, 0, RGB(140, 116, 70), a);
    w_disc(f, at(xf, p.arm - 0.05f, 0), 0.1f, RGB(80, 66, 40), a);
  }
  w_disc(f, xf.p, 0.12f, RGB(70, 70, 74), a);
  w_disc(f, xf.p, 0.05f, RGB(170, 170, 176), a);
  if (p.motor != 0) {
    /* the motor behind the axle: a small housing with a light that shows it is driven */
    w_disc(f, b2Vec2(xf.p.x, xf.p.y), 0.2f, RGB(56, 84, 120), a * 0.9f);
    w_disc(f, xf.p, 0.07f, powered ? RGB(120, 240, 120) : RGB(70, 90, 70), a);
  }
}

static void draw_fan(Frame &f, const Part &p, const b2Transform &xf, const DrawState &st, float a) {
  float dir = p.flip ? -1.f : 1.f;
  uint32_t body = RGB(70, 108, 92);
  if (st.powered && st.running) {
    /* the air it moves */
    for (int i = 0; i < 5; i++) {
      float y = -0.5f + i * 0.25f;
      float phase = fmodf(st.time * 3.0f + i * 0.37f, 1.0f);
      float x0 = 0.4f + phase * (FAN_REACH - 1.2f);
      w_line(f, at(xf, dir * x0, y), at(xf, dir * (x0 + 0.8f), y), 0.025f, RGB(255, 255, 255), a * 0.45f * (1 - phase));
    }
  }
  w_box(f, xf, -dir * 0.12f, 0, 0.18f, 0.5f, 0, shade(body, 0.55f), a);
  w_box(f, xf, -dir * 0.12f, 0, 0.14f, 0.46f, 0, body, a);
  /* the blades, seen edge on, turning */
  float spin = st.powered && st.running ? st.time * 25 : 0.4f;
  for (int i = 0; i < 3; i++) {
    float t = spin + i * 2 * PI_F / 3;
    float h = sinf(t) * 0.38f, w = 0.06f + 0.04f * fabsf(cosf(t));
    b2Vec2 v[4] = { at(xf, dir * 0.08f, 0), at(xf, dir * (0.08f + w), h * 0.15f), at(xf, dir * 0.1f, h), at(xf, dir * (0.08f - w * 0.3f), h * 0.6f) };
    w_poly(f, v, 4, RGB(200, 210, 206), a);
  }
  /* the guard */
  for (int i = 0; i < 4; i++) {
    float y = -0.36f + i * 0.24f;
    w_line(f, at(xf, dir * 0.22f, y), at(xf, dir * 0.22f, y + 0.12f), 0.03f, RGB(40, 50, 46), a);
  }
  w_line(f, at(xf, dir * 0.22f, -0.45f), at(xf, dir * 0.22f, 0.45f), 0.025f, RGB(40, 50, 46), a);
  w_disc(f, at(xf, -dir * 0.12f, 0.32f), 0.05f, st.powered ? RGB(120, 240, 120) : RGB(60, 80, 60), a);
}

static void draw_conveyor(Frame &f, const Part &p, const b2Transform &xf, const DrawState &st, float a) {
  float L = p.length;
  w_box(f, xf, 0, 0, L / 2, 0.15f, 0, RGB(34, 34, 38), a);
  w_box(f, xf, 0, 0, L / 2 - 0.04f, 0.11f, 0, RGB(58, 58, 64), a);
  int rollers = (int)(L / 0.6f);
  if (rollers < 2) rollers = 2;
  for (int i = 0; i < rollers; i++) {
    float x = -L / 2 + 0.15f + i * (L - 0.3f) / (rollers - 1);
    w_disc(f, at(xf, x, 0), 0.08f, RGB(150, 150, 160), a);
    w_disc(f, at(xf, x, 0), 0.03f, RGB(60, 60, 66), a);
  }
  /* chevrons on the belt's top that move with it */
  float dir = p.flip ? -1.f : 1.f;
  float shift = (st.powered && st.running) ? fmodf(st.time * BELT_SPEED, 0.5f) : 0;
  for (float x = -L / 2 + 0.1f; x < L / 2 - 0.1f; x += 0.5f) {
    float cx = x + (dir > 0 ? shift : 0.5f - shift);
    if (cx > L / 2 - 0.12f) cx -= L - 0.24f;
    if (cx < -L / 2 + 0.12f) continue;
    w_line(f, at(xf, cx - dir * 0.06f, 0.15f), at(xf, cx + dir * 0.04f, 0.115f), 0.025f, RGB(230, 190, 60), a);
  }
  w_disc(f, at(xf, -dir * (L / 2 - 0.1f), -0.06f), 0.045f, st.powered ? RGB(120, 240, 120) : RGB(70, 90, 70), a);
}

static void draw_bell(Frame &f, const b2Transform &xf, float since, float a) {
  uint32_t gold = RGB(224, 178, 56);
  float swing = since >= 0 && since < 1.5f ? sinf(since * 28) * 0.06f * (1.5f - since) : 0;
  b2Transform bx = xf;
  bx.q.Set(xf.q.GetAngle() + swing);
  w_box(f, xf, 0, -0.15f, 0.06f, 0.15f, 0, RGB(80, 70, 60), a);
  w_box(f, xf, 0, 0.02f, 0.25f, 0.04f, 0, RGB(80, 70, 60), a);
  b2Vec2 outer[4] = { at(bx, -0.47f, -1.02f), at(bx, 0.47f, -1.02f), at(bx, 0.27f, -0.28f), at(bx, -0.27f, -0.28f) };
  w_poly(f, outer, 4, shade(gold, 0.55f), a);
  b2Vec2 v[4] = { at(bx, -0.43f, -0.98f), at(bx, 0.43f, -0.98f), at(bx, 0.24f, -0.32f), at(bx, -0.24f, -0.32f) };
  w_poly(f, v, 4, gold, a);
  w_disc(f, at(bx, 0, -0.32f), 0.25f, gold, a);
  b2Vec2 shine[4] = { at(bx, -0.33f, -0.9f), at(bx, -0.22f, -0.9f), at(bx, -0.1f, -0.4f), at(bx, -0.17f, -0.4f) };
  w_poly(f, shine, 4, mix(gold, RGB(255, 255, 255), 0.5f), a * 0.8f);
  w_box(f, bx, 0, -1.0f, 0.47f, 0.04f, 0, shade(gold, 0.7f), a);
  w_disc(f, at(bx, -swing * 4, -1.05f), 0.08f, RGB(90, 70, 40), a);
  if (since >= 0 && since < 1.5f) {
    /* rings in the air */
    float k = since / 1.5f;
    for (int i = 0; i < 2; i++) {
      float r = 0.7f + k * 1.2f + i * 0.3f;
      w_ring(f, at(xf, 0, -0.65f), r, 0.04f, gold, a * (1 - k) * 0.7f);
    }
  }
}

static void draw_switch(Frame &f, const b2Transform &xf, bool on, float a) {
  w_box(f, xf, 0, 0.1f, 0.4f, 0.1f, 0, RGB(50, 52, 58), a);
  w_box(f, xf, 0, 0.12f, 0.36f, 0.06f, 0, RGB(84, 88, 98), a);
  float t = on ? -0.55f : 0.0f;
  b2Transform lx;
  lx.Set(at(xf, 0, 0.18f), xf.q.GetAngle() + t);
  w_box(f, lx, 0, 0.38f, 0.05f, 0.38f, 0, RGB(160, 160, 168), a);
  w_disc(f, at(lx, 0, 0.78f), 0.12f, on ? RGB(60, 200, 90) : RGB(214, 60, 50), a);
  w_disc(f, at(lx, -0.03f, 0.81f), 0.04f, RGB(255, 255, 255), a * 0.6f);
  w_disc(f, at(xf, 0.27f, 0.12f), 0.04f, on ? RGB(120, 255, 140) : RGB(60, 80, 60), a);
}

static void draw_lamp(Frame &f, const b2Transform &xf, bool lit, float a) {
  w_box(f, xf, 0, 0.05f, 0.3f, 0.05f, 0, RGB(60, 60, 66), a);
  w_box(f, xf, 0, 0.6f, 0.05f, 0.6f, 0, RGB(90, 92, 100), a);
  w_box(f, xf, 0, 1.18f, 0.14f, 0.06f, 0, RGB(70, 70, 76), a);
  if (lit) {
    for (int i = 4; i >= 1; i--) w_disc(f, at(xf, 0, 1.45f), 0.28f + i * 0.22f, RGB(255, 236, 140), a * 0.12f);
    w_disc(f, at(xf, 0, 1.45f), 0.28f, RGB(255, 230, 110), a);
    w_disc(f, at(xf, -0.07f, 1.52f), 0.1f, RGB(255, 255, 230), a);
  } else {
    w_disc(f, at(xf, 0, 1.45f), 0.28f, RGB(150, 150, 140), a);
    w_disc(f, at(xf, 0, 1.45f), 0.24f, RGB(214, 214, 204), a);
    w_disc(f, at(xf, -0.07f, 1.52f), 0.07f, RGB(255, 255, 255), a * 0.8f);
  }
}

static void draw_spring(Frame &f, const b2Transform &base, const b2Transform &plate, float a) {
  uint32_t red = RGB(170, 52, 48);
  b2Vec2 b0 = at(base, 0, 0.2f), p0 = at(plate, 0, -0.08f);
  b2Vec2 d = p0 - b0;
  float len = d.Length();
  b2Vec2 u = len > 0 ? (1.0f / len) * d : b2Vec2(0, 1);
  b2Vec2 n(-u.y, u.x);
  int coils = 7;
  b2Vec2 prev = b0;
  for (int i = 1; i <= coils * 2; i++) {
    float t = (float)i / (coils * 2);
    float side = (i == coils * 2) ? 0 : ((i & 1) ? 0.4f : -0.4f);
    b2Vec2 q = b0 + (t * len) * u + side * n;
    w_line(f, prev, q, 0.05f, RGB(150, 156, 168), a);
    prev = q;
  }
  slab(f, base, 0.6f, 0.1f, 0, 0.1f, shade(red, 0.8f), a);
  slab(f, plate, 0.6f, 0.08f, 0, 0, red, a);
}

static void draw_trampoline(Frame &f, const b2Transform &xf, float a) {
  w_box(f, xf, -0.75f, 0.25f, 0.05f, 0.25f, 0, RGB(110, 114, 124), a);
  w_box(f, xf, 0.75f, 0.25f, 0.05f, 0.25f, 0, RGB(110, 114, 124), a);
  w_box(f, xf, 0, 0.55f, 0.92f, 0.08f, 0, RGB(30, 30, 34), a);
  w_box(f, xf, 0, 0.56f, 0.84f, 0.045f, 0, RGB(46, 110, 190), a);
  for (int i = 0; i < 7; i++) {
    float x = -0.72f + i * 0.24f;
    w_line(f, at(xf, x, 0.49f), at(xf, x + 0.08f, 0.6f), 0.015f, RGB(200, 200, 210), a);
  }
}

static void draw_bucket(Frame &f, const b2Transform &xf, float a) {
  uint32_t zinc = RGB(150, 164, 176);
  quad(f, xf, -0.78f, 0.12f, 0.78f, 0.98f, RGB(70, 80, 90), a * 0.3f);
  slab(f, xf, 0.9f, 0.06f, 0, 0.06f, zinc, a);
  slab(f, xf, 0.06f, 0.5f, -0.84f, 0.5f, zinc, a);
  slab(f, xf, 0.06f, 0.5f, 0.84f, 0.5f, zinc, a);
  for (int i = 0; i < 3; i++) {
    w_line(f, at(xf, -0.88f, 0.25f + i * 0.3f), at(xf, -0.8f, 0.25f + i * 0.3f), 0.025f, shade(zinc, 0.6f), a);
    w_line(f, at(xf, 0.8f, 0.25f + i * 0.3f), at(xf, 0.88f, 0.25f + i * 0.3f), 0.025f, shade(zinc, 0.6f), a);
  }
}

static void draw_pulley(Frame &f, const Part &p, const std::vector<b2Transform> &xf, float a) {
  float L = p.length;
  const b2Transform &base = xf[0];
  b2Vec2 wa = at(base, -L / 2, 0), wb = at(base, L / 2, 0);
  uint32_t rope = RGB(196, 172, 120);
  /* the ropes to the cups, and over the top between the wheels */
  if (xf.size() >= 3) {
    w_line(f, b2Vec2(wa.x - 0.0f, wa.y), xf[1].p, 0.05f, rope, a);
    w_line(f, b2Vec2(wb.x, wb.y), xf[2].p, 0.05f, rope, a);
  }
  w_line(f, at(base, -L / 2, 0.27f), at(base, L / 2, 0.27f), 0.05f, rope, a);
  /* the bar it hangs from, and the brackets */
  slab(f, base, L / 2 + 0.3f, 0.08f, 0, 0.45f, RGB(80, 84, 92), a);
  w_line(f, at(base, -L / 2, 0.4f), wa, 0.06f, RGB(80, 84, 92), a);
  w_line(f, at(base, L / 2, 0.4f), wb, 0.06f, RGB(80, 84, 92), a);
  float turn = xf.size() >= 3 ? -(xf[1].p.y - (p.y - p.drop_a)) / 0.27f : 0;
  draw_wheel(f, wa, 0.27f, turn, RGB(170, 176, 186), a);
  draw_wheel(f, wb, 0.27f, -turn, RGB(170, 176, 186), a);
  if (xf.size() >= 3) {
    draw_cup(f, xf[1], a);
    draw_cup(f, xf[2], a);
  }
}

static void draw_seesaw(Frame &f, const Part &p, const std::vector<b2Transform> &xf, float a) {
  const b2Transform &stand = xf[0];
  b2Vec2 v[3] = { at(stand, -0.42f, -0.95f), at(stand, 0.42f, -0.95f), at(stand, 0, -0.05f) };
  w_poly(f, v, 3, RGB(60, 64, 74), a);
  b2Vec2 v2[3] = { at(stand, -0.35f, -0.92f), at(stand, 0.35f, -0.92f), at(stand, 0, -0.14f) };
  w_poly(f, v2, 3, RGB(106, 112, 126), a);
  if (xf.size() > 1) {
    draw_plank(f, xf[1], p.length, 0.1f, RGB(166, 104, 58), a);
    slab(f, xf[1], 0.05f, 0.1f, -p.length / 2 + 0.05f, 0.2f, RGB(120, 76, 42), a);
    slab(f, xf[1], 0.05f, 0.1f, p.length / 2 - 0.05f, 0.2f, RGB(120, 76, 42), a);
  }
  w_disc(f, stand.p, 0.09f, RGB(50, 50, 54), a);
  w_disc(f, stand.p, 0.04f, RGB(180, 180, 186), a);
}

void part_draw(Frame &f, const Part &p, const std::vector<b2Transform> &xf, const DrawState &st) {
  if (xf.empty()) return;
  float a = st.ghost;
  switch (p.kind) {
  case K_BEAM: draw_girder(f, xf[0], p.length, a); break;
  case K_RAMP: draw_plank(f, xf[0], p.length, 0.1f, RGB(200, 150, 90), a); break;
  case K_BALL: draw_ball(f, xf[0], p.variant, a); break;
  case K_CRATE: draw_crate(f, xf[0], a); break;
  case K_DOMINO: draw_domino(f, xf[0], a); break;
  case K_SEESAW: draw_seesaw(f, p, xf, a); break;
  case K_PULLEY: draw_pulley(f, p, xf, a); break;
  case K_SPRING: if (xf.size() > 1) draw_spring(f, xf[0], xf[1], a); break;
  case K_TRAMPOLINE: draw_trampoline(f, xf[0], a); break;
  case K_GEAR: if (xf.size() > 1) draw_gear(f, p, xf[1], st.powered, a); break;
  case K_CONVEYOR: draw_conveyor(f, p, xf[0], st, a); break;
  case K_FAN: draw_fan(f, p, xf[0], st, a); break;
  case K_BUCKET: draw_bucket(f, xf[0], a); break;
  case K_BELL: draw_bell(f, xf[0], st.bell, a); break;
  case K_SWITCH: draw_switch(f, xf[0], st.switch_on, a); break;
  case K_LAMP: draw_lamp(f, xf[0], st.powered, a); break;
  default: break;
  }
  if (st.bad || st.hover) {
    /* an outline of its shapes: red where it may not go, light where the pointer is */
    Geometry g;
    part_geometry(p, g);
    uint32_t c = st.bad ? RGB(230, 40, 40) : RGB(255, 255, 255);
    float al = st.bad ? 0.45f : 0.22f;
    for (const Piece &pc : g.pieces) {
      if (pc.body >= (int)xf.size()) continue;
      if (pc.circle) w_disc(f, b2Mul(xf[pc.body], pc.disc.m_p), pc.disc.m_radius, c, al);
      else {
        b2Vec2 v[b2_maxPolygonVertices];
        for (int i = 0; i < pc.poly.m_count; i++) v[i] = b2Mul(xf[pc.body], pc.poly.m_vertices[i]);
        w_poly(f, v, pc.poly.m_count, c, al);
      }
    }
  }
}

void part_icon(Frame &f, const Part &p, float cx, float cy, float size, float time) {
  Part q = p;
  q.x = q.y = 0;
  if (q.kind == K_PULLEY) { q.drop_a = q.drop_b = 1.2f; }
  if (q.kind == K_FAN || q.kind == K_CONVEYOR) q.angle = 0;
  Geometry g;
  part_geometry(q, g);
  std::vector<b2Transform> xf;
  part_rest(q, g, xf);
  b2AABB box;
  box.lowerBound.Set(1e9f, 1e9f);
  box.upperBound.Set(-1e9f, -1e9f);
  for (const Piece &pc : g.pieces) {
    b2AABB b;
    if (pc.circle) pc.disc.ComputeAABB(&b, xf[pc.body], 0);
    else pc.poly.ComputeAABB(&b, xf[pc.body], 0);
    box.Combine(b);
  }
  if (q.kind == K_FAN) box.upperBound.x += 0.2f;
  if (q.kind == K_LAMP || q.kind == K_SWITCH) box.upperBound.y += 0.15f;
  float w = box.upperBound.x - box.lowerBound.x, h = box.upperBound.y - box.lowerBound.y;
  float s = fminf(size / fmaxf(w, 0.1f), size / fmaxf(h, 0.1f));
  if (s > 34) s = 34;
  Frame g2 = f;
  g2.scale = s;
  g2.ox = cx - (box.lowerBound.x + w / 2) * s;
  g2.oy = cy + (box.lowerBound.y + h / 2) * s;
  DrawState st = {};
  st.time = time;
  st.ghost = 1;
  st.bell = -1;
  st.powered = true;
  part_draw(g2, q, xf, st);
}
