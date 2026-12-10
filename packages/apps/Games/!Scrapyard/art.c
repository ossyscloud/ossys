/* Scrapyard: every picture. The sprites (robots, charges, crates, scrap, the fence, the floor,
   power-ups) are drawn once at start by a small rasteriser of our own (circles, ellipses, rounded
   rectangles, polygons and strokes, four by four samples a pixel), and the frame is put together
   in a buffer of 0x00RRGGBB pixels each frame: the yard's board (made at the start of a round),
   then crates, power-ups, charges, flames, robots and the strip along the top. The lettering is
   a 5 by 7 font drawn here. */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "scrapyard.h"

#define TAU 6.28318531f
#define RGB(r, g, b) ((uint32_t)(((r) << 16) | ((g) << 8) | (b)))

typedef struct { int w, h; uint32_t *p; } Sprite; /* 0xAARRGGBB, alpha not premultiplied */

/* ---- Colours ---- */

static int clamp255(float v) { return v < 0 ? 0 : v > 255 ? 255 : (int)(v + 0.5f); }

static uint32_t scale_rgb(uint32_t c, float f) {
  return RGB(clamp255((float)((c >> 16) & 255) * f), clamp255((float)((c >> 8) & 255) * f), clamp255((float)(c & 255) * f));
}

static uint32_t mix_rgb(uint32_t a, uint32_t b, float t) {
  float r = (float)((a >> 16) & 255) * (1 - t) + (float)((b >> 16) & 255) * t;
  float g = (float)((a >> 8) & 255) * (1 - t) + (float)((b >> 8) & 255) * t;
  float bl = (float)(a & 255) * (1 - t) + (float)(b & 255) * t;
  return RGB(clamp255(r), clamp255(g), clamp255(bl));
}

static uint32_t team_rgb(int i) { return RGB(robot_colours[i][0], robot_colours[i][1], robot_colours[i][2]); }

/* ---- The rasteriser, on sprites ---- */

enum { S_CIRCLE, S_ELLIPSE, S_RRECT, S_POLY, S_CAPSULE, S_RING, S_STRIPES };
typedef struct { int kind, n; float a, b, c, d, e; float px[16], py[16]; } Shape;

static float K = 1;     /* sprite pixels to a unit: the sprites are designed on a 48-unit cell */
static int MIRROR;      /* draw left for right */

static float MX(float x) { return MIRROR ? 48 - x : x; }

static Sprite new_sprite(int w, int h) {
  Sprite s = { w, h, calloc((size_t)w * (size_t)h, 4) };
  return s;
}

static int inside(const Shape *s, float x, float y) {
  switch (s->kind) {
  case S_CIRCLE: { float dx = x - s->a, dy = y - s->b; return dx * dx + dy * dy <= s->c * s->c; }
  case S_ELLIPSE: { float dx = (x - s->a) / s->c, dy = (y - s->b) / s->d; return dx * dx + dy * dy <= 1; }
  case S_RING: { float dx = x - s->a, dy = y - s->b, d = dx * dx + dy * dy; return d <= s->c * s->c && d >= s->d * s->d; }
  case S_RRECT: {
    if (x < s->a || x > s->c || y < s->b || y > s->d) return 0;
    float r = s->e;
    float cx = x < s->a + r ? s->a + r : x > s->c - r ? s->c - r : x;
    float cy = y < s->b + r ? s->b + r : y > s->d - r ? s->d - r : y;
    float dx = x - cx, dy = y - cy;
    return dx * dx + dy * dy <= r * r;
  }
  case S_STRIPES: {
    if (x < s->a || x > s->c || y < s->b || y > s->d) return 0;
    return (int)floorf((x + y) / (s->e * 2)) % 2 == 0;
  }
  case S_CAPSULE: {
    float vx = s->c - s->a, vy = s->d - s->b, wx = x - s->a, wy = y - s->b;
    float l = vx * vx + vy * vy, t = l > 0 ? (wx * vx + wy * vy) / l : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    float dx = wx - vx * t, dy = wy - vy * t;
    return dx * dx + dy * dy <= s->e * s->e;
  }
  case S_POLY: {
    int in = 0;
    for (int i = 0, j = s->n - 1; i < s->n; j = i++)
      if ((s->py[i] > y) != (s->py[j] > y) && x < (s->px[j] - s->px[i]) * (y - s->py[i]) / (s->py[j] - s->py[i]) + s->px[i]) in = !in;
    return in;
  }
  }
  return 0;
}

static void bounds(const Shape *s, float *x0, float *y0, float *x1, float *y1) {
  switch (s->kind) {
  case S_CIRCLE: case S_RING: *x0 = s->a - s->c; *x1 = s->a + s->c; *y0 = s->b - s->c; *y1 = s->b + s->c; break;
  case S_ELLIPSE: *x0 = s->a - s->c; *x1 = s->a + s->c; *y0 = s->b - s->d; *y1 = s->b + s->d; break;
  case S_RRECT: case S_STRIPES: *x0 = s->a; *y0 = s->b; *x1 = s->c; *y1 = s->d; break;
  case S_CAPSULE:
    *x0 = fminf(s->a, s->c) - s->e; *x1 = fmaxf(s->a, s->c) + s->e;
    *y0 = fminf(s->b, s->d) - s->e; *y1 = fmaxf(s->b, s->d) + s->e;
    break;
  case S_POLY:
    *x0 = *x1 = s->px[0]; *y0 = *y1 = s->py[0];
    for (int i = 1; i < s->n; i++) {
      *x0 = fminf(*x0, s->px[i]); *x1 = fmaxf(*x1, s->px[i]);
      *y0 = fminf(*y0, s->py[i]); *y1 = fmaxf(*y1, s->py[i]);
    }
    break;
  }
}

static void over(Sprite *sp, int x, int y, uint32_t rgb, float a) {
  if (a <= 0) return;
  uint32_t *d = &sp->p[y * sp->w + x];
  float da = (float)(*d >> 24) / 255.0f;
  float oa = a + da * (1 - a);
  float r = ((float)((rgb >> 16) & 255) * a + (float)((*d >> 16) & 255) * da * (1 - a)) / oa;
  float g = ((float)((rgb >> 8) & 255) * a + (float)((*d >> 8) & 255) * da * (1 - a)) / oa;
  float b = ((float)(rgb & 255) * a + (float)(*d & 255) * da * (1 - a)) / oa;
  *d = (uint32_t)clamp255(oa * 255) << 24 | RGB(clamp255(r), clamp255(g), clamp255(b));
}

/* Fills a shape (in sprite pixels) with a colour shading from top to bottom between its rows y0 and y1. */
static void paint(Sprite *sp, const Shape *s, uint32_t top, uint32_t bottom, float alpha) {
  float x0, y0, x1, y1;
  bounds(s, &x0, &y0, &x1, &y1);
  int ix0 = (int)floorf(x0), iy0 = (int)floorf(y0), ix1 = (int)ceilf(x1), iy1 = (int)ceilf(y1);
  if (ix0 < 0) ix0 = 0;
  if (iy0 < 0) iy0 = 0;
  if (ix1 > sp->w) ix1 = sp->w;
  if (iy1 > sp->h) iy1 = sp->h;
  for (int y = iy0; y < iy1; y++) {
    float t = y1 > y0 ? ((float)y + 0.5f - y0) / (y1 - y0) : 0;
    uint32_t c = top == bottom ? top : mix_rgb(top, bottom, t < 0 ? 0 : t > 1 ? 1 : t);
    for (int x = ix0; x < ix1; x++) {
      int n = 0;
      for (int j = 0; j < 4; j++)
        for (int i = 0; i < 4; i++) n += inside(s, (float)x + (i + 0.5f) / 4, (float)y + (j + 0.5f) / 4);
      if (n) over(sp, x, y, c, alpha * (float)n / 16.0f);
    }
  }
}

/* The shapes, in the 48-unit design space (scaled by K, mirrored by MIRROR). */
static void circle(Sprite *sp, float cx, float cy, float r, uint32_t c, float a) {
  Shape s = { .kind = S_CIRCLE, .a = MX(cx) * K, .b = cy * K, .c = r * K };
  paint(sp, &s, c, c, a);
}
static void ellipse(Sprite *sp, float cx, float cy, float rx, float ry, uint32_t c, float a) {
  Shape s = { .kind = S_ELLIPSE, .a = MX(cx) * K, .b = cy * K, .c = rx * K, .d = ry * K };
  paint(sp, &s, c, c, a);
}
static void ring(Sprite *sp, float cx, float cy, float r, float inner, uint32_t c, float a) {
  Shape s = { .kind = S_RING, .a = MX(cx) * K, .b = cy * K, .c = r * K, .d = inner * K };
  paint(sp, &s, c, c, a);
}
static void rrect2(Sprite *sp, float x0, float y0, float x1, float y1, float r, uint32_t top, uint32_t bottom, float a) {
  float l = fminf(MX(x0), MX(x1)), rr = fmaxf(MX(x0), MX(x1));
  Shape s = { .kind = S_RRECT, .a = l * K, .b = y0 * K, .c = rr * K, .d = y1 * K, .e = r * K };
  paint(sp, &s, top, bottom, a);
}
static void rrect(Sprite *sp, float x0, float y0, float x1, float y1, float r, uint32_t c, float a) { rrect2(sp, x0, y0, x1, y1, r, c, c, a); }
static void stroke(Sprite *sp, float ax, float ay, float bx, float by, float w, uint32_t c, float a) {
  Shape s = { .kind = S_CAPSULE, .a = MX(ax) * K, .b = ay * K, .c = MX(bx) * K, .d = by * K, .e = w * K };
  paint(sp, &s, c, c, a);
}
static void stripes(Sprite *sp, float x0, float y0, float x1, float y1, float period, uint32_t c, float a) {
  Shape s = { .kind = S_STRIPES, .a = x0 * K, .b = y0 * K, .c = x1 * K, .d = y1 * K, .e = period * K };
  paint(sp, &s, c, c, a);
}
static void poly2(Sprite *sp, int n, const float *xy, uint32_t top, uint32_t bottom, float a) {
  Shape s = { .kind = S_POLY, .n = n };
  for (int i = 0; i < n; i++) { s.px[i] = MX(xy[2 * i]) * K; s.py[i] = xy[2 * i + 1] * K; }
  paint(sp, &s, top, bottom, a);
}
static void hexagon(Sprite *sp, float cx, float cy, float r, uint32_t top, uint32_t bottom, float a) {
  float xy[12];
  for (int i = 0; i < 6; i++) {
    float ang = TAU * (float)i / 6.0f + TAU / 12.0f;
    xy[2 * i] = cx + cosf(ang) * r;
    xy[2 * i + 1] = cy + sinf(ang) * r;
  }
  poly2(sp, 6, xy, top, bottom, a);
}

/* A grain over whatever is drawn: each pixel a little lighter or darker. */
static void grain(Sprite *sp, float amount, uint32_t seed) {
  for (int i = 0; i < sp->w * sp->h; i++) {
    uint32_t p = sp->p[i];
    if (!(p >> 24)) continue;
    float n = (rnd_float(&seed) * 2 - 1) * amount;
    p = (p & 0xff000000u) | RGB(clamp255((float)((p >> 16) & 255) + n), clamp255((float)((p >> 8) & 255) + n), clamp255((float)(p & 255) + n));
    sp->p[i] = p;
  }
}

/* ---- The sprites ---- */

static Sprite robots[MAX_ROBOTS][4][2], robots_big[MAX_ROBOTS];
static Sprite charges[MAX_ROBOTS][2];
static Sprite crates[3], walls[8], fences[3], floors[8], powerups[PU_KINDS];
static Sprite title_bg;
static uint32_t *board;   /* the yard without what changes: floor, scrap and fence */

#define DARK RGB(26, 27, 31)
#define STEEL RGB(138, 143, 152)
#define LENS RGB(96, 216, 240)

static void draw_robot(Sprite *sp, int team, int facing, int frame) {
  uint32_t t = team_rgb(team);
  MIRROR = facing == DIR_LEFT;
  int side = facing == DIR_LEFT || facing == DIR_RIGHT;
  ellipse(sp, 24, 43, 15, 4, 0, 0.35f);
  float shift = (float)((frame * 2) % 4);
  if (!side) {
    rrect(sp, 7, 29, 17, 45, 3, RGB(42, 43, 48), 1);
    rrect(sp, 31, 29, 41, 45, 3, RGB(42, 43, 48), 1);
    for (float gy = 30 + shift; gy < 44; gy += 4) {
      rrect(sp, 8, gy, 16, gy + 1.3f, 0.4f, RGB(20, 21, 25), 1);
      rrect(sp, 32, gy, 40, gy + 1.3f, 0.4f, RGB(20, 21, 25), 1);
    }
    rrect(sp, 5, 21, 11, 29, 2, STEEL, 1);
    rrect(sp, 37, 21, 43, 29, 2, STEEL, 1);
    rrect(sp, 4.5f, 28, 7, 32.5f, 1, RGB(88, 92, 100), 1);
    rrect(sp, 8.5f, 28, 11, 32.5f, 1, RGB(88, 92, 100), 1);
    rrect(sp, 37, 28, 39.5f, 32.5f, 1, RGB(88, 92, 100), 1);
    rrect(sp, 41, 28, 43.5f, 32.5f, 1, RGB(88, 92, 100), 1);
  } else {
    rrect(sp, 8, 31, 40, 45, 6.5f, RGB(42, 43, 48), 1);
    for (float tx = 9 + shift; tx < 39; tx += 4) rrect(sp, tx, 31, tx + 1.6f, 32.6f, 0.3f, RGB(20, 21, 25), 1);
    for (int w = 0; w < 3; w++) {
      float wx = 14.5f + 9.5f * (float)w;
      circle(sp, wx, 38, 4.2f, RGB(122, 124, 132), 1);
      circle(sp, wx, 38, 1.6f, RGB(58, 59, 64), 1);
    }
  }
  rrect(sp, 10, 12, 38, 38, 7, scale_rgb(t, 0.3f), 1);
  rrect2(sp, 11, 13, 37, 37, 6, scale_rgb(t, 1.18f), scale_rgb(t, 0.68f), 1);
  rrect(sp, 15, 29, 33, 35, 2, scale_rgb(t, 0.5f), 1);
  rrect(sp, 17, 31, 31, 32, 0.5f, scale_rgb(t, 0.32f), 1);
  rrect(sp, 13, 14, 35, 15.5f, 1, RGB(255, 255, 255), 0.22f);
  float rv[4][2] = { { 14, 16.5f }, { 34, 16.5f }, { 13.5f, 27 }, { 34.5f, 27 } };
  for (int i = 0; i < 4; i++) circle(sp, rv[i][0], rv[i][1], 1.1f, RGB(222, 220, 210), 0.85f);
  if (side) {
    rrect(sp, 33, 22, 42, 27, 2, STEEL, 1);
    rrect(sp, 40, 19.5f, 44.5f, 23, 1, RGB(88, 92, 100), 1);
    rrect(sp, 40, 26, 44.5f, 29.5f, 1, RGB(88, 92, 100), 1);
    ellipse(sp, 30, 22, 5.8f, 7, RGB(36, 38, 44), 1);
    ellipse(sp, 31.5f, 22, 3.5f, 5, LENS, 1);
    ellipse(sp, 32.3f, 22, 1.6f, 2.6f, RGB(200, 246, 255), 1);
    circle(sp, 31, 20, 1, RGB(255, 255, 255), 0.9f);
  } else if (facing == DIR_DOWN) {
    circle(sp, 24, 22, 7.6f, RGB(36, 38, 44), 1);
    circle(sp, 24, 22, 5.3f, LENS, 1);
    circle(sp, 24, 22, 2.6f, RGB(200, 246, 255), 1);
    circle(sp, 22.2f, 20.2f, 1.3f, RGB(255, 255, 255), 0.9f);
  } else {
    for (int i = 0; i < 3; i++) rrect(sp, 16, 18 + 4.0f * (float)i, 32, 20 + 4.0f * (float)i, 1, scale_rgb(t, 0.42f), 1);
  }
  float ax = facing == DIR_UP ? 21 : 27;
  stroke(sp, 24, 13, ax, 4.5f, 0.9f, RGB(154, 160, 168), 1);
  circle(sp, ax, 4.5f, 2.3f, RGB(224, 74, 58), 1);
  circle(sp, ax - 0.7f, 3.8f, 0.8f, RGB(255, 255, 255), 0.8f);
  MIRROR = 0;
}

static void draw_charge(Sprite *sp, int team, int glow) {
  uint32_t body_top = RGB(106, 112, 120), body_bottom = RGB(46, 50, 54);
  if (glow) { body_top = mix_rgb(body_top, RGB(240, 90, 50), 0.45f); body_bottom = mix_rgb(body_bottom, RGB(180, 40, 20), 0.45f); }
  ellipse(sp, 24, 41, 12, 3.5f, 0, 0.35f);
  rrect(sp, 12, 15, 36, 41, 6, RGB(24, 25, 28), 1);
  rrect2(sp, 13, 16, 35, 40, 5, body_top, body_bottom, 1);
  rrect(sp, 13, 26, 35, 31, 0, team_rgb(team), 1);
  stripes(sp, 13, 26, 35, 31, 2.5f, RGB(26, 26, 26), 0.5f);
  rrect(sp, 15, 18, 17, 38, 1, RGB(255, 255, 255), 0.16f);
  ellipse(sp, 24, 16, 11, 3.8f, RGB(138, 146, 156), 1);
  ellipse(sp, 24, 16, 7, 2.4f, RGB(74, 80, 88), 1);
  stroke(sp, 24, 15, 26, 10, 1.1f, RGB(200, 180, 138), 1);
  stroke(sp, 26, 10, 30, 7, 1.1f, RGB(200, 180, 138), 1);
}

static const uint32_t crate_colours[3] = { RGB(104, 122, 64), RGB(154, 100, 52), RGB(82, 104, 122) };

static void draw_crate(Sprite *sp, int v) {
  uint32_t b = crate_colours[v];
  rrect(sp, 3, 3, 45, 45, 3.5f, RGB(28, 30, 22), 1);
  rrect2(sp, 4, 4, 44, 44, 3, scale_rgb(b, 1.12f), scale_rgb(b, 0.8f), 1);
  rrect(sp, 9, 9, 39, 39, 1.5f, scale_rgb(b, 0.74f), 1);
  stroke(sp, 10.5f, 10.5f, 37.5f, 37.5f, 2.3f, scale_rgb(b, 1.05f), 1);
  stroke(sp, 37.5f, 10.5f, 10.5f, 37.5f, 2.3f, scale_rgb(b, 1.05f), 1);
  rrect(sp, 5, 4.6f, 43, 6, 1, RGB(255, 255, 255), 0.2f);
  float c[4][2] = { { 4, 4 }, { 36, 4 }, { 4, 36 }, { 36, 36 } };
  for (int i = 0; i < 4; i++) {
    rrect(sp, c[i][0], c[i][1], c[i][0] + 8, c[i][1] + 8, 1.5f, RGB(154, 156, 150), 1);
    circle(sp, c[i][0] + 4, c[i][1] + 4, 1.3f, RGB(58, 60, 56), 1);
  }
  grain(sp, 9, 101u + (uint32_t)v);
}

static void draw_wall(Sprite *sp, int v) {
  static const uint32_t palette[7] = { RGB(154, 74, 36), RGB(126, 74, 48), RGB(174, 106, 52), RGB(94, 106, 120), RGB(72, 82, 94), RGB(184, 150, 46), RGB(110, 122, 74) };
  uint32_t r = 7919u * (uint32_t)(v + 1);
  rrect(sp, 1, 2, 47, 47, 4, RGB(40, 34, 30), 1);
  for (int i = 0; i < 6; i++) {
    float w = 18 + rnd_float(&r) * 18, h = 8 + rnd_float(&r) * 6;
    float x = 1 + rnd_float(&r) * (46 - w), y = 1 + (float)i * 7.4f + (rnd_float(&r) - 0.5f) * 3;
    if (y + h > 46.5f) y = 46.5f - h;
    uint32_t c = palette[rnd_next(&r) % 7];
    rrect(sp, x - 0.8f, y - 0.8f, x + w + 0.8f, y + h + 0.8f, 2.2f, scale_rgb(c, 0.35f), 1);
    rrect2(sp, x, y, x + w, y + h, 1.8f, scale_rgb(c, 1.16f), scale_rgb(c, 0.74f), 1);
    rrect(sp, x + 1.5f, y + 0.8f, x + w - 1.5f, y + 1.9f, 0.5f, RGB(255, 255, 255), 0.2f);
    circle(sp, x + 2.6f, y + h / 2, 1, scale_rgb(c, 0.5f), 1);
    circle(sp, x + w - 2.6f, y + h / 2, 1, scale_rgb(c, 0.5f), 1);
  }
  if (rnd_float(&r) < 0.45f) {
    float cx = 15 + rnd_float(&r) * 18, cy = 16 + rnd_float(&r) * 16;
    ring(sp, cx, cy, 9.5f, 4.5f, RGB(30, 30, 33), 1);
    ring(sp, cx, cy, 8.6f, 7.4f, RGB(52, 52, 56), 1);
    ring(sp, cx, cy, 5.6f, 4.5f, RGB(90, 92, 96), 1);
  }
  grain(sp, 10, 501u + (uint32_t)v);
}

static void draw_fence(Sprite *sp, int v) {
  uint32_t r = 3301u * (uint32_t)(v + 3);
  for (int y = 0; y < sp->h; y++)
    for (int x = 0; x < sp->w; x++) {
      float f = 0.7f + 0.3f * sinf((float)x * TAU / 8.0f);
      uint32_t c = scale_rgb(RGB(118, 126, 134), f);
      if (y < 5) c = scale_rgb(RGB(74, 78, 84), 0.9f + 0.1f * (float)y / 5);
      else if (y > 43) c = scale_rgb(RGB(74, 78, 84), 0.8f);
      sp->p[y * sp->w + x] = 0xff000000u | c;
    }
  for (int i = 0; i < 4; i++) {
    int x = (int)(rnd_float(&r) * 46), y0 = 5 + (int)(rnd_float(&r) * 10), len = 8 + (int)(rnd_float(&r) * 26);
    for (int y = y0; y < y0 + len && y < 44; y++) over(sp, x, y, RGB(140, 70, 30), 0.35f * (1 - (float)(y - y0) / (float)len));
  }
  circle(sp, 8, 2.5f, 1.2f, RGB(170, 172, 176), 1);
  circle(sp, 40, 2.5f, 1.2f, RGB(170, 172, 176), 1);
  grain(sp, 7, 901u + (uint32_t)v);
}

static void draw_floor(Sprite *sp, int v) {
  uint32_t r = 1237u * (uint32_t)(v + 11);
  uint32_t base = mix_rgb(RGB(92, 84, 72), RGB(78, 76, 70), (float)(v % 3) / 2);
  for (int i = 0; i < sp->w * sp->h; i++) sp->p[i] = 0xff000000u | base;
  if (v % 4 == 1) {
    float cx = 14 + rnd_float(&r) * 20, cy = 14 + rnd_float(&r) * 20;
    ellipse(sp, cx, cy, 11, 7, RGB(36, 34, 40), 0.32f);
    ellipse(sp, cx + 1, cy - 1, 6, 3.5f, RGB(30, 30, 38), 0.3f);
    ellipse(sp, cx - 2, cy - 2, 3, 1.2f, RGB(120, 110, 160), 0.18f);
  } else if (v % 4 == 2) {
    float x = 6 + rnd_float(&r) * 10, y = 6 + rnd_float(&r) * 10;
    for (int i = 0; i < 4; i++) {
      float nx = x + 4 + rnd_float(&r) * 8, ny = y + 2 + rnd_float(&r) * 8;
      stroke(sp, x, y, nx, ny, 0.5f, RGB(50, 46, 42), 0.8f);
      x = nx; y = ny;
    }
  } else if (v == 3 || v == 7) {
    float cx = 10 + rnd_float(&r) * 28, cy = 10 + rnd_float(&r) * 28;
    hexagon(sp, cx, cy, 2.8f, RGB(150, 152, 156), RGB(100, 102, 106), 1);
    circle(sp, cx, cy, 1.1f, RGB(50, 50, 52), 1);
  }
  for (int i = 0; i < 14; i++) {
    int x = (int)(rnd_float(&r) * 47), y = (int)(rnd_float(&r) * 47);
    over(sp, x, y, rnd_float(&r) < 0.5f ? RGB(130, 122, 108) : RGB(52, 48, 44), 0.8f);
  }
  grain(sp, 7, 301u + (uint32_t)v);
  for (int i = 0; i < 48; i++) {
    over(sp, 47, i, 0, 0.18f);
    over(sp, i, 47, 0, 0.18f);
  }
}

static const uint32_t powerup_colours[PU_KINDS] = { 0, RGB(206, 72, 52), RGB(226, 172, 40), RGB(60, 170, 214) };

static void draw_powerup(Sprite *sp, int kind) {
  uint32_t c = powerup_colours[kind], ink = RGB(255, 244, 220);
  ellipse(sp, 24, 42, 12, 3, 0, 0.3f);
  hexagon(sp, 24, 24, 18.5f, RGB(44, 46, 52), RGB(44, 46, 52), 1);
  hexagon(sp, 24, 24, 17, RGB(196, 200, 204), RGB(124, 128, 134), 1);
  hexagon(sp, 24, 24, 13, scale_rgb(c, 1.2f), scale_rgb(c, 0.72f), 1);
  if (kind == PU_CHARGE) {
    rrect(sp, 15, 21, 25, 33, 3, ink, 1);
    rrect(sp, 15, 25.5f, 25, 27.5f, 0, scale_rgb(c, 0.8f), 1);
    stroke(sp, 20, 21, 22.5f, 16.5f, 1, ink, 1);
    rrect(sp, 27, 18.7f, 35, 21.3f, 0.6f, ink, 1);
    rrect(sp, 29.7f, 16, 32.3f, 24, 0.6f, ink, 1);
  } else if (kind == PU_RANGE) {
    float xy[16];
    for (int i = 0; i < 8; i++) {
      float ang = TAU * (float)i / 8.0f, rad = i % 2 ? 3.6f : 11.0f;
      xy[2 * i] = 24 + cosf(ang) * rad;
      xy[2 * i + 1] = 24 + sinf(ang) * rad;
    }
    poly2(sp, 8, xy, ink, ink, 1);
    circle(sp, 24, 24, 2.2f, scale_rgb(c, 0.9f), 1);
  } else {
    const float xy[] = { 28.5f, 12, 17, 26.5f, 23.5f, 26.5f, 19.5f, 36, 31, 21.5f, 24.8f, 21.5f };
    poly2(sp, 6, xy, ink, ink, 1);
  }
  ellipse(sp, 18, 16, 5, 2.2f, RGB(255, 255, 255), 0.25f);
}

/* ---- The frame buffer ---- */

static void fill(uint32_t *fb, int x, int y, int w, int h, uint32_t c) {
  if (x < 0) { w += x; x = 0; }
  if (y < 0) { h += y; y = 0; }
  if (x + w > SCREEN_W) w = SCREEN_W - x;
  if (y + h > SCREEN_H) h = SCREEN_H - y;
  for (int j = 0; j < h; j++)
    for (int i = 0; i < w; i++) fb[(y + j) * SCREEN_W + x + i] = c;
}

static uint32_t blend_px(uint32_t d, uint32_t c, float a) {
  int ia = (int)(a * 256);
  if (ia >= 256) return c;
  int r = (int)((d >> 16) & 255), g = (int)((d >> 8) & 255), b = (int)(d & 255);
  r += ((int)((c >> 16) & 255) - r) * ia >> 8;
  g += ((int)((c >> 8) & 255) - g) * ia >> 8;
  b += ((int)(c & 255) - b) * ia >> 8;
  return RGB(r, g, b);
}

static void shade(uint32_t *fb, int x, int y, int w, int h, uint32_t c, float a) {
  if (x < 0) { w += x; x = 0; }
  if (y < 0) { h += y; y = 0; }
  if (x + w > SCREEN_W) w = SCREEN_W - x;
  if (y + h > SCREEN_H) h = SCREEN_H - y;
  for (int j = 0; j < h; j++)
    for (int i = 0; i < w; i++) {
      uint32_t *p = &fb[(y + j) * SCREEN_W + x + i];
      *p = blend_px(*p, c, a);
    }
}

static void disc(uint32_t *fb, float cx, float cy, float r, uint32_t c, float a) {
  if (r <= 0) return;
  int x0 = (int)floorf(cx - r - 1), x1 = (int)ceilf(cx + r + 1), y0 = (int)floorf(cy - r - 1), y1 = (int)ceilf(cy + r + 1);
  if (x0 < 0) x0 = 0;
  if (y0 < 0) y0 = 0;
  if (x1 > SCREEN_W) x1 = SCREEN_W;
  if (y1 > SCREEN_H) y1 = SCREEN_H;
  for (int y = y0; y < y1; y++)
    for (int x = x0; x < x1; x++) {
      float dx = (float)x + 0.5f - cx, dy = (float)y + 0.5f - cy;
      float cover = r + 0.5f - sqrtf(dx * dx + dy * dy);
      if (cover <= 0) continue;
      if (cover > 1) cover = 1;
      uint32_t *p = &fb[y * SCREEN_W + x];
      *p = blend_px(*p, c, cover * a);
    }
}

/* Draws a sprite, faded by alpha and washed toward a colour by wash. */
static void blit(uint32_t *fb, const Sprite *s, int dx, int dy, float alpha, uint32_t wash_c, float wash) {
  for (int y = 0; y < s->h; y++) {
    int fy = dy + y;
    if (fy < 0 || fy >= SCREEN_H) continue;
    for (int x = 0; x < s->w; x++) {
      int fx = dx + x;
      if (fx < 0 || fx >= SCREEN_W) continue;
      uint32_t p = s->p[y * s->w + x];
      uint32_t a8 = p >> 24;
      if (!a8) continue;
      uint32_t c = p & 0xffffff;
      if (wash > 0) c = blend_px(c, wash_c, wash);
      uint32_t *d = &fb[fy * SCREEN_W + fx];
      float a = (float)a8 / 255.0f * alpha;
      *d = a >= 1 ? c : blend_px(*d, c, a);
    }
  }
}

void art_dim(uint32_t *fb, float amount) {
  int k = (int)((1 - amount) * 256);
  for (int i = 0; i < SCREEN_W * SCREEN_H; i++) {
    uint32_t p = fb[i];
    fb[i] = RGB((int)((p >> 16) & 255) * k >> 8, (int)((p >> 8) & 255) * k >> 8, (int)(p & 255) * k >> 8);
  }
}

/* ---- Lettering: a 5 by 7 font of our own ---- */

static const struct { char c; const char *rows[7]; } glyphs[] = {
  { 'A', { " ### ", "#   #", "#   #", "#####", "#   #", "#   #", "#   #" } },
  { 'B', { "#### ", "#   #", "#   #", "#### ", "#   #", "#   #", "#### " } },
  { 'C', { " ### ", "#   #", "#    ", "#    ", "#    ", "#   #", " ### " } },
  { 'D', { "#### ", "#   #", "#   #", "#   #", "#   #", "#   #", "#### " } },
  { 'E', { "#####", "#    ", "#    ", "#### ", "#    ", "#    ", "#####" } },
  { 'F', { "#####", "#    ", "#    ", "#### ", "#    ", "#    ", "#    " } },
  { 'G', { " ### ", "#   #", "#    ", "# ###", "#   #", "#   #", " ####" } },
  { 'H', { "#   #", "#   #", "#   #", "#####", "#   #", "#   #", "#   #" } },
  { 'I', { " ### ", "  #  ", "  #  ", "  #  ", "  #  ", "  #  ", " ### " } },
  { 'J', { "  ###", "   # ", "   # ", "   # ", "   # ", "#  # ", " ##  " } },
  { 'K', { "#   #", "#  # ", "# #  ", "##   ", "# #  ", "#  # ", "#   #" } },
  { 'L', { "#    ", "#    ", "#    ", "#    ", "#    ", "#    ", "#####" } },
  { 'M', { "#   #", "## ##", "# # #", "# # #", "#   #", "#   #", "#   #" } },
  { 'N', { "#   #", "##  #", "# # #", "#  ##", "#   #", "#   #", "#   #" } },
  { 'O', { " ### ", "#   #", "#   #", "#   #", "#   #", "#   #", " ### " } },
  { 'P', { "#### ", "#   #", "#   #", "#### ", "#    ", "#    ", "#    " } },
  { 'Q', { " ### ", "#   #", "#   #", "#   #", "# # #", "#  # ", " ## #" } },
  { 'R', { "#### ", "#   #", "#   #", "#### ", "# #  ", "#  # ", "#   #" } },
  { 'S', { " ####", "#    ", "#    ", " ### ", "    #", "    #", "#### " } },
  { 'T', { "#####", "  #  ", "  #  ", "  #  ", "  #  ", "  #  ", "  #  " } },
  { 'U', { "#   #", "#   #", "#   #", "#   #", "#   #", "#   #", " ### " } },
  { 'V', { "#   #", "#   #", "#   #", "#   #", "#   #", " # # ", "  #  " } },
  { 'W', { "#   #", "#   #", "#   #", "# # #", "# # #", "# # #", " # # " } },
  { 'X', { "#   #", "#   #", " # # ", "  #  ", " # # ", "#   #", "#   #" } },
  { 'Y', { "#   #", "#   #", " # # ", "  #  ", "  #  ", "  #  ", "  #  " } },
  { 'Z', { "#####", "    #", "   # ", "  #  ", " #   ", "#    ", "#####" } },
  { '0', { " ### ", "#   #", "#  ##", "# # #", "##  #", "#   #", " ### " } },
  { '1', { "  #  ", " ##  ", "  #  ", "  #  ", "  #  ", "  #  ", " ### " } },
  { '2', { " ### ", "#   #", "    #", "   # ", "  #  ", " #   ", "#####" } },
  { '3', { "#####", "   # ", "  #  ", "   # ", "    #", "#   #", " ### " } },
  { '4', { "   # ", "  ## ", " # # ", "#  # ", "#####", "   # ", "   # " } },
  { '5', { "#####", "#    ", "#### ", "    #", "    #", "#   #", " ### " } },
  { '6', { "  ## ", " #   ", "#    ", "#### ", "#   #", "#   #", " ### " } },
  { '7', { "#####", "    #", "   # ", "  #  ", " #   ", " #   ", " #   " } },
  { '8', { " ### ", "#   #", "#   #", " ### ", "#   #", "#   #", " ### " } },
  { '9', { " ### ", "#   #", "#   #", " ####", "    #", "   # ", " ##  " } },
  { '.', { "     ", "     ", "     ", "     ", "     ", " ##  ", " ##  " } },
  { ',', { "     ", "     ", "     ", "     ", " ##  ", "  #  ", " #   " } },
  { ':', { "     ", " ##  ", " ##  ", "     ", " ##  ", " ##  ", "     " } },
  { '!', { "  #  ", "  #  ", "  #  ", "  #  ", "  #  ", "     ", "  #  " } },
  { '?', { " ### ", "#   #", "    #", "   # ", "  #  ", "     ", "  #  " } },
  { '-', { "     ", "     ", "     ", "#####", "     ", "     ", "     " } },
  { '\'', { "  #  ", "  #  ", " #   ", "     ", "     ", "     ", "     " } },
  { '/', { "    #", "    #", "   # ", "  #  ", " #   ", "#    ", "#    " } },
  { '(', { "   # ", "  #  ", " #   ", " #   ", " #   ", "  #  ", "   # " } },
  { ')', { " #   ", "  #  ", "   # ", "   # ", "   # ", "  #  ", " #   " } },
  { '+', { "     ", "  #  ", "  #  ", "#####", "  #  ", "  #  ", "     " } },
  { '<', { "   # ", "  #  ", " #   ", "#    ", " #   ", "  #  ", "   # " } },
  { '>', { " #   ", "  #  ", "   # ", "    #", "   # ", "  #  ", " #   " } },
  { '=', { "     ", "     ", "#####", "     ", "#####", "     ", "     " } },
};

static uint8_t font[128][7];

static void font_init(void) {
  for (size_t i = 0; i < sizeof glyphs / sizeof glyphs[0]; i++)
    for (int r = 0; r < 7; r++) {
      uint8_t bits = 0;
      for (int c = 0; c < 5; c++) bits = (uint8_t)(bits << 1 | (glyphs[i].rows[r][c] == '#'));
      font[(int)glyphs[i].c][r] = bits;
    }
}

int art_text_width(const char *s, int scale) {
  int n = (int)strlen(s);
  return n ? n * 6 * scale - scale : 0;
}

void art_draw_text(uint32_t *fb, int x, int y, int scale, const char *s, uint32_t rgb) {
  for (; *s; s++, x += 6 * scale) {
    int ch = *s >= 'a' && *s <= 'z' ? *s - 32 : *s;
    if (ch < 0 || ch >= 128) continue;
    for (int r = 0; r < 7; r++)
      for (int c = 0; c < 5; c++)
        if (font[ch][r] & (0x10 >> c)) fill(fb, x + c * scale, y + r * scale, scale, scale, rgb);
  }
}

/* Text with a dark edge round it, so it reads on anything. */
static void text_edged(uint32_t *fb, int x, int y, int scale, const char *s, uint32_t rgb) {
  int e = scale > 2 ? scale / 2 : 1;
  for (int dy = -e; dy <= e; dy += e)
    for (int dx = -e; dx <= e; dx += e)
      if (dx || dy) art_draw_text(fb, x + dx, y + dy + e, scale, s, RGB(16, 14, 16));
  art_draw_text(fb, x, y, scale, s, rgb);
}

static void text_centred(uint32_t *fb, int cy, int scale, const char *s, uint32_t rgb) {
  text_edged(fb, (SCREEN_W - art_text_width(s, scale)) / 2, cy, scale, s, rgb);
}

/* ---- The title ---- */

static void make_title_bg(void) {
  title_bg = new_sprite(SCREEN_W, SCREEN_H);
  uint32_t r = 4242;
  int horizon = 430;
  for (int y = 0; y < SCREEN_H; y++) {
    float t = (float)y / (float)horizon;
    uint32_t c = y < horizon ? mix_rgb(RGB(26, 18, 46), RGB(118, 60, 40), t * t) : RGB(26, 20, 22);
    for (int x = 0; x < SCREEN_W; x++) title_bg.p[y * SCREEN_W + x] = 0xff000000u | c;
  }
  for (int i = 0; i < 70; i++) {
    int x = (int)(rnd_float(&r) * SCREEN_W), y = (int)(rnd_float(&r) * 260);
    int b = 120 + (int)(rnd_float(&r) * 120);
    title_bg.p[y * SCREEN_W + x] = 0xff000000u | RGB(b, b, b);
  }
  /* The crane, far off. */
  uint32_t crane = RGB(40, 26, 34);
  K = 1;
  rrect(&title_bg, 556, 170, 566, 430, 0, crane, 1);
  for (int y = 180; y < 420; y += 20) {
    stroke(&title_bg, 556, (float)y, 566, (float)y + 20, 1, crane, 1);
    stroke(&title_bg, 566, (float)y, 556, (float)y + 20, 1, crane, 1);
  }
  rrect(&title_bg, 500, 166, 708, 174, 0, crane, 1);
  stroke(&title_bg, 561, 150, 510, 168, 1.2f, crane, 1);
  stroke(&title_bg, 561, 150, 700, 168, 1.2f, crane, 1);
  stroke(&title_bg, 670, 174, 670, 268, 0.8f, crane, 1);
  ellipse(&title_bg, 670, 274, 16, 7, crane, 1);
  /* Heaps of scrap: a far range and a near one, ragged along the top. */
  for (int layer = 0; layer < 2; layer++) {
    uint32_t c = layer ? RGB(30, 22, 26) : RGB(58, 40, 46);
    float jag = 0;
    for (int x = 0; x < SCREEN_W; x++) {
      if (x % 5 == 0) jag = (rnd_float(&r) - 0.5f) * (layer ? 10 : 14);
      float h = layer ? 478 - (34 + 28 * sinf((float)x * 0.017f + 2.5f) + 12 * sinf((float)x * 0.05f)) + jag
                      : 432 - (70 + 46 * sinf((float)x * 0.011f + 1) + 24 * sinf((float)x * 0.031f)) + jag;
      for (int y = (int)h; y < SCREEN_H; y++)
        if (y >= 0) title_bg.p[y * SCREEN_W + x] = 0xff000000u | c;
    }
  }
}

void art_draw_title(uint32_t *fb, float t, int humans, int computers) {
  memcpy(fb, title_bg.p, (size_t)SCREEN_W * SCREEN_H * 4);
  for (int i = 0; i < SCREEN_W * SCREEN_H; i++) fb[i] &= 0xffffff;
  /* The name, in rusty letters. */
  const char *name = "SCRAPYARD";
  int scale = 10, w = art_text_width(name, scale), x0 = (SCREEN_W - w) / 2, y0 = 52;
  for (int dy = -4; dy <= 4; dy += 2)
    for (int dx = -4; dx <= 4; dx += 2) art_draw_text(fb, x0 + dx, y0 + dy + 6, scale, name, RGB(18, 12, 14));
  for (int row = 0; row < 7; row++) {
    /* each row of the font in its own colour, light at the top to rust at the foot */
    uint32_t c = mix_rgb(RGB(255, 214, 110), RGB(176, 76, 30), (float)row / 6.0f);
    for (int i = 0; name[i]; i++) {
      uint8_t bits = font[(int)name[i]][row];
      for (int col = 0; col < 5; col++)
        if (bits & (0x10 >> col)) {
          int px = x0 + i * 6 * scale + col * scale, py = y0 + row * scale;
          fill(fb, px, py, scale, scale, c);
          fill(fb, px, py, scale, 2, scale_rgb(c, 1.15f));
          fill(fb, px, py + scale - 2, scale, 2, scale_rgb(c, 0.75f));
        }
    }
  }
  text_centred(fb, 136, 2, "SALVAGE ROBOTS - FIZZING CHARGES - LAST ONE RUNNING WINS", RGB(230, 210, 180));
  /* The four of them, bobbing. */
  for (int i = 0; i < MAX_ROBOTS; i++) {
    int in = i < humans + computers;
    float bob = in ? sinf(t * 3 + (float)i * 1.3f) * 4 : 0;
    blit(fb, &robots_big[i], 132 + i * 120, 168 + (int)bob, in ? 1 : 0.35f, 0, 0);
    const char *label = i < humans ? (i == 0 ? "PLAYER 1" : "PLAYER 2") : in ? "COMPUTER" : "-";
    text_edged(fb, 180 + i * 120 - art_text_width(label, 2) / 2, 270, 2, label, in ? team_rgb(i) : RGB(110, 110, 110));
  }
  shade(fb, 40, 302, SCREEN_W - 80, 360, RGB(10, 8, 12), 0.62f);
  char line[80];
  snprintf(line, sizeof line, "PLAYERS: %d   (LEFT / RIGHT)", humans);
  text_centred(fb, 318, 3, line, RGB(255, 240, 200));
  snprintf(line, sizeof line, "COMPUTER ROBOTS: %d   (UP / DOWN)", computers);
  text_centred(fb, 350, 3, line, RGB(255, 240, 200));
  if (fmodf(t, 1.2f) < 0.85f) text_centred(fb, 394, 3, "PRESS SPACE OR RETURN TO START", RGB(255, 196, 70));
  text_centred(fb, 440, 2, "PLAYER 1: ARROW KEYS, SPACE OR RETURN DROPS A CHARGE", RGB(210, 214, 220));
  text_centred(fb, 462, 2, "PLAYER 2: W A S D, LEFT CTRL OR TAB DROPS A CHARGE", RGB(210, 214, 220));
  text_centred(fb, 484, 2, "BLOW OPEN CRATES FOR PARTS. FIRST TO 3 ROUNDS WINS", RGB(210, 214, 220));
  static const char *const parts[3] = { "ANOTHER CHARGE", "LONGER BLAST", "FASTER TREADS" };
  for (int k = 1; k < PU_KINDS; k++) {
    int px = 20 + (k - 1) * 232;
    blit(fb, &powerups[k], px, 516, 1, 0, 0);
    text_edged(fb, px + 52, 534, 2, parts[k - 1], RGB(236, 230, 214));
  }
  text_centred(fb, 600, 2, "MENU BUTTON: OPTIONS    ESCAPE: PAUSE", RGB(160, 164, 172));
}

/* ---- The yard ---- */

static void put_sprite_on_board(const Sprite *s, int cx, int cy) {
  for (int y = 0; y < CELL; y++)
    for (int x = 0; x < CELL; x++) {
      uint32_t p = s->p[y * s->w + x], *d = &board[(cy * CELL + y) * SCREEN_W + cx * CELL + x];
      float a = (float)(p >> 24) / 255.0f;
      *d = a >= 1 ? (p & 0xffffff) : blend_px(*d, p & 0xffffff, a);
    }
}

static void board_shade(int x, int y, int w, int h, float a) {
  for (int j = y; j < y + h; j++)
    for (int i = x; i < x + w; i++)
      if (i >= 0 && j >= 0 && i < SCREEN_W && j < GH * CELL) board[j * SCREEN_W + i] = blend_px(board[j * SCREEN_W + i], 0, a);
}

void art_new_round(const Game *g) {
  for (int y = 0; y < GH; y++)
    for (int x = 0; x < GW; x++) {
      uint8_t t = g->tile[y][x];
      if (t == T_FENCE) put_sprite_on_board(&fences[g->wall_var[y][x] % 3], x, y);
      else {
        put_sprite_on_board(&floors[g->floor_var[y][x]], x, y);
        if (t == T_WALL) put_sprite_on_board(&walls[g->wall_var[y][x]], x, y);
      }
    }
  /* Shadows: scrap and fence fall on the floor below and to the right. */
  for (int y = 0; y < GH; y++)
    for (int x = 0; x < GW; x++) {
      if (g->tile[y][x] == T_WALL || g->tile[y][x] == T_FENCE) continue;
      int up = y > 0 && (g->tile[y - 1][x] == T_WALL || g->tile[y - 1][x] == T_FENCE);
      int left = x > 0 && (g->tile[y][x - 1] == T_WALL || g->tile[y][x - 1] == T_FENCE);
      if (up) for (int i = 0; i < 8; i++) board_shade(x * CELL, y * CELL + i, CELL, 1, 0.34f * (1 - (float)i / 8));
      if (left) for (int i = 0; i < 5; i++) board_shade(x * CELL + i, y * CELL, 1, CELL, 0.24f * (1 - (float)i / 5));
    }
}

/* A blast leaves soot where its flames were. */
static void scorch(int cx, int cy, uint32_t seed) {
  for (int i = 0; i < 26; i++) {
    float a = rnd_float(&seed) * TAU, d = rnd_float(&seed) * 17;
    int px = cx * CELL + 24 + (int)(cosf(a) * d), py = cy * CELL + 24 + (int)(sinf(a) * d);
    int s = 2 + (int)(rnd_float(&seed) * 4);
    board_shade(px - s / 2, py - s / 2, s, s, 0.16f);
  }
}

static void draw_flames(uint32_t *fb, const Game *g, int cx, int cy) {
  float left = g->flame[cy][cx] / FLAME_TIME;   /* 1 at the start, 0 when it is out */
  float size = left > 0.82f ? (1 - left) / 0.18f : left < 0.35f ? left / 0.35f : 1;
  size = 0.35f + 0.65f * size;
  uint8_t bits = g->flame_bits[cy][cx];
  float flick = 0.9f + 0.1f * sinf(g->clock * 41 + (float)cx * 3.1f + (float)cy * 5.3f);
  float w = 17 * size * flick;
  int ox = cx * CELL + 24, oy = cy * CELL + HUD + 24;
  shade(fb, cx * CELL, cy * CELL + HUD, CELL, CELL, RGB(255, 140, 40), 0.18f * size);
  static const uint32_t layers[3] = { RGB(236, 98, 26), RGB(255, 194, 60), RGB(255, 250, 210) };
  static const float widths[3] = { 1.0f, 0.66f, 0.34f };
  for (int l = 0; l < 3; l++) {
    float hw = w * widths[l];
    int h = (int)hw;
    if (h < 1) continue;
    if (bits & F_L) fill(fb, ox - 24, oy - h, 24, 2 * h, layers[l]);
    if (bits & F_R) fill(fb, ox, oy - h, 24, 2 * h, layers[l]);
    if (bits & F_U) fill(fb, ox - h, oy - 24, 2 * h, 24, layers[l]);
    if (bits & F_D) fill(fb, ox - h, oy, 2 * h, 24, layers[l]);
    disc(fb, (float)ox, (float)oy, hw * (bits & F_ORIGIN ? 1.3f : 1.0f), layers[l], 1);
  }
}

static void draw_hud(uint32_t *fb, const Game *g) {
  fill(fb, 0, 0, SCREEN_W, HUD, RGB(36, 38, 44));
  fill(fb, 0, 0, SCREEN_W, 1, RGB(64, 67, 76));
  fill(fb, 0, HUD - 2, SCREEN_W, 2, RGB(16, 17, 20));
  static const int slots[MAX_ROBOTS] = { 0, 150, 420, 570 };
  for (int i = 0; i < g->nrobots; i++) {
    const Robot *r = &g->robot[i];
    int x = slots[i];
    fill(fb, x + 4, 4, 142, 38, RGB(24, 25, 30));
    blit(fb, &robots[i][DIR_DOWN][0], x + 2, 2, r->alive ? 1 : 0.35f, 0, 0);
    uint32_t c = r->alive ? team_rgb(i) : RGB(110, 110, 116);
    art_draw_text(fb, x + 52, 9, 2, robot_names[i], c);
    if (r->human) art_draw_text(fb, x + 122, 9, 2, r->human == 1 ? "P1" : "P2", RGB(240, 240, 240));
    for (int k = 0; k < WINS_NEEDED; k++) {
      disc(fb, (float)(x + 58 + k * 16), 33, 5, RGB(70, 72, 80), 1);
      if (r->wins > k) disc(fb, (float)(x + 58 + k * 16), 33, 4, team_rgb(i), 1);
    }
    if (!r->alive) art_draw_text(fb, x + 110, 28, 2, "OUT", RGB(220, 70, 60));
  }
  int secs = (int)ceilf(g->time_left);
  char t[16];
  snprintf(t, sizeof t, "%d:%02d", secs / 60, secs % 60);
  uint32_t c = secs <= 30 && fmodf(g->clock, 1) < 0.5f ? RGB(255, 80, 64) : RGB(240, 236, 226);
  art_draw_text(fb, 360 - art_text_width(t, 3) / 2, 14, 3, t, c);
}

void art_draw_game(uint32_t *fb, Game *g) {
  for (int y = 0; y < GH; y++)
    for (int x = 0; x < GW; x++)
      if (g->scorch_new[y][x]) {
        g->scorch_new[y][x] = 0;
        if (g->tile[y][x] == T_FLOOR) scorch(x, y, (uint32_t)(y * 131 + x * 7 + g->round * 977) + (uint32_t)(g->clock * 10));
      }
  memcpy(fb + HUD * SCREEN_W, board, (size_t)SCREEN_W * GH * CELL * 4);
  uint32_t r = (uint32_t)(g->clock * 1000) + 1;
  for (int y = 0; y < GH; y++)
    for (int x = 0; x < GW; x++) {
      int px = x * CELL, py = y * CELL + HUD;
      if (g->tile[y][x] == T_CRATE) {
        const Sprite *s = &crates[g->wall_var[y][x] % 3];
        if (g->crumble[y][x] > 0) {
          float p = 1 - g->crumble[y][x] / CRUMBLE_TIME;
          int sx = (int)((rnd_float(&r) - 0.5f) * 4), sy = (int)((rnd_float(&r) - 0.5f) * 4);
          blit(fb, s, px + sx, py + sy, 1 - p * 0.9f, RGB(255, 120, 30), 0.3f + 0.5f * p);
          for (int k = 0; k < 8; k++) {
            float a = TAU * (float)k / 8 + 0.3f, d = 6 + p * 24;
            int sz = (int)(7 * (1 - p)) + 1;
            fill(fb, px + 24 + (int)(cosf(a) * d) - sz / 2, py + 24 + (int)(sinf(a) * d) - sz / 2, sz, sz, scale_rgb(crate_colours[g->wall_var[y][x] % 3], 0.9f));
          }
        } else {
          blit(fb, s, px, py, 1, 0, 0);
          if (y + 1 < GH && g->tile[y + 1][x] == T_FLOOR) shade(fb, px + 3, py + CELL, CELL - 3, 5, 0, 0.22f);
        }
      } else if (g->item[y][x]) {
        float bob = sinf(g->clock * 4 + (float)(x + y)) * 2;
        blit(fb, &powerups[g->item[y][x]], px, py - 2 + (int)bob, 1, 0, 0);
      }
    }
  for (int i = 0; i < MAX_CHARGES; i++) {
    const Charge *c = &g->charge[i];
    if (!c->live) continue;
    float rate = 4 + (FUSE_TIME - c->t) * 7;
    int glow = fmodf(g->clock * rate, 1) < 0.5f;
    int px = c->x * CELL, py = c->y * CELL + HUD;
    blit(fb, &charges[c->owner][glow], px, py, 1, 0, 0);
    float sr = 2 + rnd_float(&r) * 2;
    disc(fb, (float)px + 30, (float)py + 7, sr + 2, RGB(255, 150, 40), 0.5f);
    disc(fb, (float)px + 30, (float)py + 7, sr, RGB(255, 232, 130), 1);
    for (int k = 0; k < 4; k++)
      fill(fb, px + 30 + (int)((rnd_float(&r) - 0.5f) * 14), py + 7 + (int)((rnd_float(&r) - 0.5f) * 12), 2, 2, rnd_float(&r) < 0.5f ? RGB(255, 255, 255) : RGB(255, 214, 90));
  }
  for (int y = 0; y < GH; y++)
    for (int x = 0; x < GW; x++)
      if (g->flame[y][x] > 0) draw_flames(fb, g, x, y);
  /* Robots, the nearer (lower) over the farther. */
  int order[MAX_ROBOTS], n = g->nrobots;
  for (int i = 0; i < n; i++) order[i] = i;
  for (int i = 1; i < n; i++)
    for (int j = i; j > 0 && g->robot[order[j]].y < g->robot[order[j - 1]].y; j--) { int t = order[j]; order[j] = order[j - 1]; order[j - 1] = t; }
  for (int k = 0; k < n; k++) {
    int i = order[k];
    const Robot *rb = &g->robot[i];
    int px = (int)lroundf(rb->x * CELL), py = (int)lroundf(rb->y * CELL) + HUD - 6;
    if (rb->alive) {
      int frame = rb->moving ? ((int)(rb->walk * 6)) & 1 : 0;
      blit(fb, &robots[i][rb->facing][frame], px, py, 1, 0, 0);
    } else if (rb->dying > 0 && rb->dying < 1.0f) {
      float d = rb->dying;
      uint32_t sr = (uint32_t)(i * 7919) + (uint32_t)(d * 60) * 31u + 1;
      if (d < 0.35f) blit(fb, &robots[i][rb->facing][0], px + (int)((rnd_float(&sr) - 0.5f) * 4), py, 1, RGB(255, 255, 255), fmodf(d * 12, 1) < 0.5f ? 0.8f : 0.1f);
      else blit(fb, &robots[i][rb->facing][0], px, py + (int)((d - 0.35f) * 14), 1 - (d - 0.35f) / 0.65f, RGB(40, 30, 30), 0.5f);
      for (int s = 0; s < 3; s++) disc(fb, (float)px + 24 + (float)(s - 1) * 8, (float)py + 24 - d * 30 - (float)s * 4, 6 + d * 16, RGB(90, 90, 96), 0.35f * (1 - d));
      for (int s = 0; s < 10; s++) {
        float a = rnd_float(&sr) * TAU, dist = 6 + d * 40 * rnd_float(&sr);
        fill(fb, px + 24 + (int)(cosf(a) * dist), py + 24 + (int)(sinf(a) * dist), 2, 2, rnd_float(&sr) < 0.5f ? RGB(255, 240, 160) : team_rgb(i));
      }
    }
  }
  draw_hud(fb, g);
}

/* A box across the middle of the yard: a big line and up to two small ones. */
void art_draw_banner(uint32_t *fb, const char *big, const char *small, const char *smaller) {
  int bw = art_text_width(big, 5), sw = small ? art_text_width(small, 3) : 0, tw = smaller ? art_text_width(smaller, 2) : 0;
  int w = bw > sw ? bw : sw;
  if (tw > w) w = tw;
  w += 56;
  int h = 35 + 32 + (small ? 34 : 0) + (smaller ? 26 : 0);
  int x = (SCREEN_W - w) / 2, y = HUD + (GH * CELL - h) / 2;
  shade(fb, x, y, w, h, RGB(14, 12, 16), 0.78f);
  fill(fb, x, y, w, 2, RGB(236, 176, 48));
  fill(fb, x, y + h - 2, w, 2, RGB(236, 176, 48));
  text_centred(fb, y + 16, 5, big, RGB(255, 236, 190));
  int ly = y + 16 + 35 + 14;
  if (small) { text_centred(fb, ly, 3, small, RGB(240, 220, 180)); ly += 34; }
  if (smaller) text_centred(fb, ly, 2, smaller, RGB(190, 194, 200));
}

/* The match so far: each robot's name and rounds won. */
void art_draw_scores(uint32_t *fb, const Game *g, int y) {
  for (int i = 0; i < g->nrobots; i++) {
    int ry = y + i * 36;
    shade(fb, 200, ry - 4, 320, 32, RGB(14, 12, 16), 0.7f);
    blit(fb, &robots[i][DIR_DOWN][0], 206, ry - 16, 1, 0, 0);
    text_edged(fb, 260, ry + 4, 2, robot_names[i], team_rgb(i));
    for (int k = 0; k < WINS_NEEDED; k++) {
      disc(fb, (float)(400 + k * 30), (float)ry + 11, 10, RGB(60, 62, 70), 1);
      if (g->robot[i].wins > k) disc(fb, (float)(400 + k * 30), (float)ry + 11, 8, team_rgb(i), 1);
    }
  }
}

void art_init(void) {
  font_init();
  for (int t = 0; t < MAX_ROBOTS; t++) {
    K = 1;
    for (int f = 0; f < 4; f++)
      for (int fr = 0; fr < 2; fr++) {
        robots[t][f][fr] = new_sprite(CELL, CELL);
        draw_robot(&robots[t][f][fr], t, f, fr);
        grain(&robots[t][f][fr], 3, (uint32_t)(t * 8 + f * 2 + fr + 1));
      }
    for (int glow = 0; glow < 2; glow++) {
      charges[t][glow] = new_sprite(CELL, CELL);
      draw_charge(&charges[t][glow], t, glow);
    }
    K = 2;
    robots_big[t] = new_sprite(2 * CELL, 2 * CELL);
    draw_robot(&robots_big[t], t, DIR_DOWN, 0);
    K = 1;
  }
  for (int v = 0; v < 3; v++) { crates[v] = new_sprite(CELL, CELL); draw_crate(&crates[v], v); }
  for (int v = 0; v < 8; v++) { walls[v] = new_sprite(CELL, CELL); draw_wall(&walls[v], v); }
  for (int v = 0; v < 3; v++) { fences[v] = new_sprite(CELL, CELL); draw_fence(&fences[v], v); }
  for (int v = 0; v < 8; v++) { floors[v] = new_sprite(CELL, CELL); draw_floor(&floors[v], v); }
  for (int k = 1; k < PU_KINDS; k++) { powerups[k] = new_sprite(CELL, CELL); draw_powerup(&powerups[k], k); }
  board = calloc((size_t)SCREEN_W * GH * CELL, 4);
  make_title_bg();
}
