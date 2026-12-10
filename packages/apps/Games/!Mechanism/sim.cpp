/* Mechanism: a puzzle in motion. The Box2D world is built afresh from the parts at each Run (the
   puzzle's own first, then the placed ones, in the order they were placed), stepped at a fixed 60 a
   second with fixed iterations, so the same parts in the same places always do the same thing.
   Fans push what is in front of them, belts move what lies on them, bells ring when struck,
   switches turn on when something passes their lever (and power lamps, fans, belts and motors
   wired to them), and the goal is watched. OSSys's own, BSD-3-Clause. */
#include <math.h>
#include <stdio.h>

#include <set>
#include <utility>

#include "mechanism.h"

namespace {
inline uintptr_t tag(int part, int role) { return (uintptr_t)((part + 1) << 4 | role); }
inline int tag_part(uintptr_t t) { return (int)(t >> 4) - 1; }
inline int tag_role(uintptr_t t) { return (int)(t & 15); }
} // namespace

struct Listener : b2ContactListener {
  Sim *sim;
  void BeginContact(b2Contact *c) override;
  void PreSolve(b2Contact *c, const b2Manifold *old) override;
};

struct Sim {
  b2World *world = nullptr;
  std::vector<Part> parts;
  std::vector<std::vector<b2Body *>> bodies;
  std::vector<b2RevoluteJoint *> axles;        /* each gear's, by part (null for others) */
  std::vector<Goal> goals;
  std::vector<int> hold;                       /* steps each goal has held */
  std::vector<float> bell_at;                  /* seconds, by part (-1: not struck) */
  std::set<std::string> on;                    /* switches turned on */
  std::set<std::pair<int, int>> touched;       /* parts that have touched, (lower, higher) */
  Listener listener;
  int steps = 0;
  bool solved = false;
  bool wake = false;
  int events = 0;
  std::vector<std::vector<b2Vec2>> traces;
  std::vector<int> trace_part;
  float gravity = 9.8f;

  int find(const std::string &id) const {
    if (id.empty()) return -1;
    for (size_t i = 0; i < parts.size(); i++)
      if (parts[i].id == id) return (int)i;
    return -1;
  }
  bool powered(const Part &p) const { return p.power.empty() || on.count(p.power); }
};

static bool is_dynamic(b2Fixture *fx) { return fx->GetBody()->GetType() == b2_dynamicBody; }

/* A switch turned on may start a belt or a fan under something that has gone to sleep: wake everything
   (after the step: bodies may not be changed while the world is stepping). */

void Listener::BeginContact(b2Contact *c) {
  b2Fixture *fa = c->GetFixtureA(), *fb = c->GetFixtureB();
  uintptr_t ta = fa->GetUserData().pointer, tb = fb->GetUserData().pointer;
  int pa = tag_part(ta), pb = tag_part(tb);
  if (pa < 0 || pb < 0 || pa == pb) return;
  sim->touched.insert(std::make_pair(pa < pb ? pa : pb, pa < pb ? pb : pa));
  for (int side = 0; side < 2; side++) {
    b2Fixture *me = side ? fb : fa, *other = side ? fa : fb;
    int part = side ? pb : pa, role = tag_role(side ? tb : ta);
    if (!is_dynamic(other)) continue;
    const Part &p = sim->parts[part];
    if (role == ROLE_LEVER && !p.id.empty() && !sim->on.count(p.id)) {
      sim->on.insert(p.id);
      sim->events |= SND_CLICK;
      sim->wake = true;
    } else if (role == ROLE_LEVER && p.id.empty()) {
      /* a switch nobody named: still shows itself turned on */
      sim->on.insert("#" + std::to_string(part));
      sim->events |= SND_CLICK;
      sim->wake = true;
    } else if (role == ROLE_BELL) {
      b2Vec2 v = other->GetBody()->GetLinearVelocity();
      float now = sim->steps / (float)STEP_HZ;
      if (v.Length() > 0.4f && (sim->bell_at[part] < 0 || now - sim->bell_at[part] > 0.3f)) {
        sim->bell_at[part] = now;
        sim->events |= SND_BELL;
      }
    }
    (void)me;
  }
}

void Listener::PreSolve(b2Contact *c, const b2Manifold *) {
  b2Fixture *fa = c->GetFixtureA(), *fb = c->GetFixtureB();
  uintptr_t ta = fa->GetUserData().pointer, tb = fb->GetUserData().pointer;
  for (int side = 0; side < 2; side++) {
    uintptr_t t = side ? tb : ta;
    if (tag_role(t) != ROLE_BELT) continue;
    const Part &p = sim->parts[tag_part(t)];
    if (!sim->powered(p)) continue;
    /* The belt's surface moves along its own +x (or -x, flipped). The solver drives the velocity of B
       relative to A along the contact's tangent towards the tangent speed. */
    b2WorldManifold wm;
    c->GetWorldManifold(&wm);
    b2Vec2 t2 = b2Cross(wm.normal, 1.0f);
    b2Vec2 dir = (side ? fb : fa)->GetBody()->GetWorldVector(b2Vec2(p.flip ? -1.f : 1.f, 0));
    float along = BELT_SPEED * b2Dot(dir, t2);
    c->SetTangentSpeed(side ? -along : along);
  }
}

static std::string switch_name(const Sim *s, int i) {
  return s->parts[i].id.empty() ? "#" + std::to_string(i) : s->parts[i].id;
}

Sim *sim_new(const Puzzle &pz, const std::vector<Part> &placed, float gravity) {
  Sim *s = new Sim();
  s->listener.sim = s;
  s->gravity = gravity;
  s->world = new b2World(b2Vec2(0, -gravity));
  s->world->SetContactListener(&s->listener);
  s->parts = pz.fixed;
  s->parts.insert(s->parts.end(), placed.begin(), placed.end());
  s->goals = pz.goals;
  s->hold.assign(s->goals.size(), 0);
  s->bodies.resize(s->parts.size());
  s->axles.assign(s->parts.size(), nullptr);
  s->bell_at.assign(s->parts.size(), -1);
  for (size_t i = 0; i < s->parts.size(); i++) {
    const Part &p = s->parts[i];
    Geometry g;
    part_geometry(p, g);
    std::vector<b2Transform> xf;
    part_rest(p, g, xf);
    for (size_t b = 0; b < g.bodies.size(); b++) {
      b2BodyDef bd;
      bd.type = g.bodies[b].type;
      bd.position = xf[b].p;
      bd.angle = xf[b].q.GetAngle();
      bd.fixedRotation = g.bodies[b].fixed_rotation;
      if (bd.type == b2_dynamicBody) {
        bd.angularDamping = p.kind == K_GEAR ? 0.3f : 0.05f;
        bd.linearDamping = 0.02f;
      }
      s->bodies[i].push_back(s->world->CreateBody(&bd));
    }
    for (const Piece &pc : g.pieces) {
      b2FixtureDef fd;
      fd.shape = pc.circle ? (const b2Shape *)&pc.disc : (const b2Shape *)&pc.poly;
      fd.density = pc.density;
      fd.friction = pc.friction;
      fd.restitution = pc.restitution;
      fd.isSensor = pc.sensor;
      fd.filter.groupIndex = (int16)g.bodies[pc.body].group;
      fd.userData.pointer = tag((int)i, pc.role);
      s->bodies[i][pc.body]->CreateFixture(&fd);
    }
    std::vector<b2Body *> &bs = s->bodies[i];
    b2Transform frame = part_frame(p);
    switch (p.kind) {
    case K_SEESAW: {
      b2RevoluteJointDef jd;
      jd.Initialize(bs[0], bs[1], frame.p);
      jd.enableLimit = true;
      /* the plank may tilt 26 degrees either way from level, whatever it starts at */
      float tilt = p.angle * PI_F / 180;
      jd.lowerAngle = -0.45f - tilt;
      jd.upperAngle = 0.45f - tilt;
      s->world->CreateJoint(&jd);
      break;
    }
    case K_PULLEY: {
      b2PulleyJointDef jd;
      b2Vec2 ga = b2Mul(frame, b2Vec2(-p.length / 2, 0)), gb = b2Mul(frame, b2Vec2(p.length / 2, 0));
      jd.Initialize(bs[1], bs[2], ga, gb, bs[1]->GetPosition(), bs[2]->GetPosition(), 1.0f);
      s->world->CreateJoint(&jd);
      break;
    }
    case K_SPRING: {
      /* The plate slides along the spring's axis. */
      b2PrismaticJointDef pj;
      pj.Initialize(bs[0], bs[1], bs[1]->GetPosition(), b2Mul(frame.q, b2Vec2(0, 1)));
      pj.enableLimit = true;
      pj.lowerTranslation = -0.72f;
      pj.upperTranslation = 0.35f;
      s->world->CreateJoint(&pj);
      /* The spring: a soft distance joint (Box2D solves it implicitly, so a light plate on a stiff
         spring stays steady). The plate does not bounce: what lands on it rides it down and is thrown
         back up as the spring opens. */
      b2DistanceJointDef dj;
      dj.Initialize(bs[0], bs[1], b2Mul(frame, b2Vec2(0, 0.1f)), bs[1]->GetPosition());
      dj.minLength = 0.15f;
      dj.maxLength = 1.4f;
      dj.stiffness = SPRING_K;
      dj.damping = SPRING_C;
      s->world->CreateJoint(&dj);
      break;
    }
    case K_GEAR: {
      b2RevoluteJointDef jd;
      jd.Initialize(bs[0], bs[1], frame.p);
      if (p.motor != 0) {
        jd.maxMotorTorque = 60;
        jd.motorSpeed = p.motor;
        jd.enableMotor = p.power.empty();
      }
      s->axles[i] = (b2RevoluteJoint *)s->world->CreateJoint(&jd);
      break;
    }
    default: break;
    }
  }
  /* Gears that touch rim to rim turn each other. */
  for (size_t i = 0; i < s->parts.size(); i++)
    for (size_t j = i + 1; j < s->parts.size(); j++) {
      if (!gears_mesh(s->parts[i], s->parts[j])) continue;
      b2GearJointDef gd;
      gd.bodyA = s->bodies[i][1];
      gd.bodyB = s->bodies[j][1];
      gd.joint1 = s->axles[i];
      gd.joint2 = s->axles[j];
      gd.ratio = gear_radius(s->parts[j]) / gear_radius(s->parts[i]);
      s->world->CreateJoint(&gd);
    }
  for (size_t i = 0; i < s->parts.size(); i++) {
    const Part &p = s->parts[i];
    int mb = (p.kind == K_PULLEY || p.kind == K_SEESAW || p.kind == K_SPRING || p.kind == K_GEAR) ? 1 : 0;
    if (mb < (int)s->bodies[i].size() && s->bodies[i][mb]->GetType() == b2_dynamicBody && p.kind != K_GEAR && p.kind != K_SEESAW) {
      s->trace_part.push_back((int)i);
      s->traces.emplace_back();
    }
  }
  return s;
}

void sim_free(Sim *s) {
  if (!s) return;
  delete s->world;
  delete s;
}

static bool goal_met(Sim *s, const Goal &g) {
  int a = s->find(g.a), b = s->find(g.b);
  switch (g.type) {
  case G_INSIDE: {
    if (a < 0) return false;
    const Part &p = s->parts[a];
    int mb = (p.kind == K_PULLEY || p.kind == K_SEESAW || p.kind == K_SPRING || p.kind == K_GEAR) ? 1 : 0;
    b2Vec2 c = s->bodies[a][mb]->GetWorldCenter();
    return c.x >= g.x0 && c.x <= g.x1 && c.y >= g.y0 && c.y <= g.y1;
  }
  case G_BUCKET: {
    if (a < 0 || b < 0) return false;
    b2Vec2 c = s->bodies[a][0]->GetWorldCenter();
    b2Vec2 l = b2MulT(s->bodies[b][0]->GetTransform(), c);
    return l.x > -0.78f && l.x < 0.78f && l.y > 0.1f && l.y < 1.05f;
  }
  case G_TOUCH:
    if (a < 0 || b < 0) return false;
    return s->touched.count(std::make_pair(a < b ? a : b, a < b ? b : a)) > 0;
  case G_SWITCH:
    return !g.a.empty() && s->on.count(g.a);
  case G_BELL:
    return a >= 0 && s->bell_at[a] >= 0;
  case G_LAMP:
    return a >= 0 && !s->parts[a].power.empty() && s->on.count(s->parts[a].power);
  default:
    return false;
  }
}

void sim_step(Sim *s) {
  const float dt = 1.0f / STEP_HZ;
  /* Fans push what is in front of them, harder the nearer. */
  for (size_t i = 0; i < s->parts.size(); i++) {
    const Part &p = s->parts[i];
    if (p.kind == K_FAN && s->powered(p)) {
      b2Transform xf = s->bodies[i][0]->GetTransform();
      float dir = p.flip ? -1.f : 1.f;
      b2Vec2 push = b2Mul(xf.q, b2Vec2(dir, 0));
      for (b2Body *b = s->world->GetBodyList(); b; b = b->GetNext()) {
        if (b->GetType() != b2_dynamicBody || !b->IsEnabled()) continue;
        b2Vec2 l = b2MulT(xf, b->GetWorldCenter());
        float dx = l.x * dir;
        if (dx < 0.25f || dx > 0.25f + FAN_REACH || fabsf(l.y) > FAN_HALF) continue;
        float k = 1 - 0.6f * (dx - 0.25f) / FAN_REACH;
        b->ApplyForceToCenter((FAN_FORCE * k) * push, true);
      }
    }
    if (p.kind == K_GEAR && p.motor != 0 && !p.power.empty() && s->axles[i]) {
      bool want = s->powered(p);
      if (s->axles[i]->IsMotorEnabled() != want) {
        s->axles[i]->EnableMotor(want);
        s->bodies[i][1]->SetAwake(true);
      }
    }
  }
  /* Two steps of 1/120 s each: springs keep their energy better, and fast things tunnel less. */
  for (int sub = 0; sub < SUBSTEPS; sub++) s->world->Step(dt / SUBSTEPS, 8, 3);
  s->steps++;
  if (s->wake) {
    s->wake = false;
    for (b2Body *b = s->world->GetBodyList(); b; b = b->GetNext())
      if (b->GetType() == b2_dynamicBody) b->SetAwake(true);
  }
  /* What has fallen out of the world stops being simulated. */
  for (b2Body *b = s->world->GetBodyList(); b; b = b->GetNext())
    if (b->GetType() == b2_dynamicBody && b->IsEnabled() && b->GetPosition().y < -4) b->SetEnabled(false);
  bool all = !s->goals.empty();
  for (size_t g = 0; g < s->goals.size(); g++) {
    if (goal_met(s, s->goals[g])) s->hold[g]++;
    else s->hold[g] = 0;
    float need = (s->goals[g].type == G_INSIDE || s->goals[g].type == G_BUCKET) ? s->goals[g].hold : 0;
    if (s->hold[g] < 1 || s->hold[g] < (int)(need * STEP_HZ)) all = false;
  }
  if (all && !s->solved) {
    s->solved = true;
    s->events |= SND_SOLVED;
  }
  if (s->steps % 3 == 0)
    for (size_t t = 0; t < s->trace_part.size(); t++) {
      int i = s->trace_part[t];
      int mb = s->parts[i].kind == K_PULLEY || s->parts[i].kind == K_SPRING ? 1 : 0;
      b2Body *b = s->bodies[i][mb];
      if (!b->IsEnabled() || s->traces[t].size() > 3000) continue;
      b2Vec2 c = b->GetWorldCenter();
      if (s->traces[t].empty() || (s->traces[t].back() - c).LengthSquared() > 0.0004f) s->traces[t].push_back(c);
    }
}

bool sim_solved(const Sim *s) { return s->solved; }
float sim_time(const Sim *s) { return s->steps / (float)STEP_HZ; }
int sim_steps(const Sim *s) { return s->steps; }

void sim_part_xf(const Sim *s, int i, std::vector<b2Transform> &xf) {
  xf.clear();
  for (b2Body *b : s->bodies[i]) xf.push_back(b->GetTransform());
}

bool sim_switch_on(const Sim *s, const std::string &id) { return s->on.count(id) > 0; }

bool sim_powered(const Sim *s, const Part &p) {
  if (p.kind == K_SWITCH) return false;
  return s->powered(p);
}

float sim_bell_ring(const Sim *s, int i) {
  if (i < 0 || i >= (int)s->bell_at.size() || s->bell_at[i] < 0) return -1;
  return sim_time(s) - s->bell_at[i];
}

int sim_events(Sim *s) {
  int e = s->events;
  s->events = 0;
  return e;
}

float sim_goal_progress(const Sim *s) {
  if (s->solved) return 1;
  float least = 1;
  for (size_t g = 0; g < s->goals.size(); g++) {
    float need = (s->goals[g].type == G_INSIDE || s->goals[g].type == G_BUCKET) ? s->goals[g].hold * STEP_HZ : 1;
    float k = need > 0 ? s->hold[g] / need : 1;
    if (k < least) least = k;
  }
  return least > 1 ? 1 : least;
}

const std::vector<std::vector<b2Vec2>> &sim_traces(const Sim *s) { return s->traces; }
int sim_trace_part(const Sim *s, int t) { return s->trace_part[t]; }

/* The name under which a switch's state is kept (its id, or its number when it has none). */
std::string sim_switch_name(const Sim *s, int i) { return switch_name(s, i); }
