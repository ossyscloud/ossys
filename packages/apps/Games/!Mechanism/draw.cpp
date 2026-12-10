/* Mechanism: drawing into the frame (0xRRGGBB pixels, anti-aliased convex shapes, discs, rings and
   lines by their distance from each pixel's centre) and lettering through SDL_ttf with the DejaVu
   fonts the application carries. OSSys's own, BSD-3-Clause. */
#include <math.h>
#include <stdio.h>
#include <string.h>

#include <algorithm>
#include <map>
#include <vector>
#include <string>

#include "mechanism.h"

#ifndef MECH_NO_SDL
#include <SDL.h>
#include <SDL_ttf.h>
#endif

uint32_t shade(uint32_t c, float k) {
  int r = (int)(((c >> 16) & 255) * k), g = (int)(((c >> 8) & 255) * k), b = (int)((c & 255) * k);
  if (r > 255) r = 255;
  if (g > 255) g = 255;
  if (b > 255) b = 255;
  return RGB(r, g, b);
}

uint32_t mix(uint32_t a, uint32_t b, float t) {
  int r = (int)(((a >> 16) & 255) * (1 - t) + ((b >> 16) & 255) * t + 0.5f);
  int g = (int)(((a >> 8) & 255) * (1 - t) + ((b >> 8) & 255) * t + 0.5f);
  int bl = (int)((a & 255) * (1 - t) + (b & 255) * t + 0.5f);
  return RGB(r, g, bl);
}

static inline void blend(uint32_t *d, uint32_t c, float a) {
  if (a >= 0.999f) { *d = c; return; }
  if (a <= 0.002f) return;
  uint32_t x = *d;
  int ia = (int)(a * 256);
  int r = (int)((x >> 16) & 255), g = (int)((x >> 8) & 255), b = (int)(x & 255);
  r += ((int)((c >> 16) & 255) - r) * ia >> 8;
  g += ((int)((c >> 8) & 255) - g) * ia >> 8;
  b += ((int)(c & 255) - b) * ia >> 8;
  *d = (uint32_t)(r << 16 | g << 8 | b);
}

void fr_clip(Frame &f, int x0, int y0, int x1, int y1) {
  f.clip_x0 = x0 < 0 ? 0 : x0;
  f.clip_y0 = y0 < 0 ? 0 : y0;
  f.clip_x1 = x1 > f.w ? f.w : x1;
  f.clip_y1 = y1 > f.h ? f.h : y1;
}

void fr_unclip(Frame &f) { fr_clip(f, 0, 0, f.w, f.h); }

static bool bounds(const Frame &f, float fx0, float fy0, float fx1, float fy1, int &x0, int &y0, int &x1, int &y1) {
  x0 = (int)floorf(fx0);
  y0 = (int)floorf(fy0);
  x1 = (int)ceilf(fx1);
  y1 = (int)ceilf(fy1);
  if (x0 < f.clip_x0) x0 = f.clip_x0;
  if (y0 < f.clip_y0) y0 = f.clip_y0;
  if (x1 > f.clip_x1) x1 = f.clip_x1;
  if (y1 > f.clip_y1) y1 = f.clip_y1;
  return x0 < x1 && y0 < y1;
}

void fr_fill(Frame &f, int x, int y, int w, int h, uint32_t c, float a) {
  int x0, y0, x1, y1;
  if (!bounds(f, (float)x, (float)y, (float)(x + w), (float)(y + h), x0, y0, x1, y1)) return;
  for (int j = y0; j < y1; j++) {
    uint32_t *row = f.px + (size_t)j * f.w;
    if (a >= 0.999f) for (int i = x0; i < x1; i++) row[i] = c;
    else for (int i = x0; i < x1; i++) blend(row + i, c, a);
  }
}

void fr_vgrad(Frame &f, int x, int y, int w, int h, uint32_t top, uint32_t bottom) {
  int x0, y0, x1, y1;
  if (!bounds(f, (float)x, (float)y, (float)(x + w), (float)(y + h), x0, y0, x1, y1)) return;
  for (int j = y0; j < y1; j++) {
    uint32_t c = mix(top, bottom, h > 1 ? (float)(j - y) / (h - 1) : 0);
    uint32_t *row = f.px + (size_t)j * f.w;
    for (int i = x0; i < x1; i++) row[i] = c;
  }
}

static inline float clamp01(float v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

void px_poly(Frame &f, const float *xy, int n, uint32_t c, float a) {
  if (n < 3 || n > 16) return;
  float area = 0;
  for (int i = 0; i < n; i++) {
    int j = (i + 1) % n;
    area += xy[2 * i] * xy[2 * j + 1] - xy[2 * j] * xy[2 * i + 1];
  }
  if (fabsf(area) < 1e-3f) return;
  float s = area > 0 ? 1.f : -1.f;
  float nx[16], ny[16], nc[16];
  float minx = 1e9f, miny = 1e9f, maxx = -1e9f, maxy = -1e9f;
  for (int i = 0; i < n; i++) {
    int j = (i + 1) % n;
    float ex = xy[2 * j] - xy[2 * i], ey = xy[2 * j + 1] - xy[2 * i + 1];
    float len = sqrtf(ex * ex + ey * ey);
    if (len < 1e-6f) { nx[i] = ny[i] = 0; nc[i] = 1e9f; continue; }
    /* the inward normal, so that the distance is positive inside */
    nx[i] = -ey / len * s;
    ny[i] = ex / len * s;
    nc[i] = -(nx[i] * xy[2 * i] + ny[i] * xy[2 * i + 1]);
    minx = fminf(minx, xy[2 * i]);
    maxx = fmaxf(maxx, xy[2 * i]);
    miny = fminf(miny, xy[2 * i + 1]);
    maxy = fmaxf(maxy, xy[2 * i + 1]);
  }
  int x0, y0, x1, y1;
  if (!bounds(f, minx - 1, miny - 1, maxx + 1, maxy + 1, x0, y0, x1, y1)) return;
  for (int j = y0; j < y1; j++) {
    float py = j + 0.5f;
    uint32_t *row = f.px + (size_t)j * f.w;
    for (int i = x0; i < x1; i++) {
      float px = i + 0.5f, d = 1e9f;
      for (int k = 0; k < n; k++) {
        float e = nx[k] * px + ny[k] * py + nc[k];
        if (e < d) d = e;
      }
      if (d <= -0.5f) continue;
      blend(row + i, c, a * clamp01(d + 0.5f));
    }
  }
}

void px_disc(Frame &f, float cx, float cy, float r, uint32_t c, float a) {
  if (r <= 0) return;
  int x0, y0, x1, y1;
  if (!bounds(f, cx - r - 1, cy - r - 1, cx + r + 1, cy + r + 1, x0, y0, x1, y1)) return;
  float inner = r > 1 ? (r - 1) * (r - 1) : 0, outer = (r + 1) * (r + 1);
  for (int j = y0; j < y1; j++) {
    float dy = j + 0.5f - cy;
    uint32_t *row = f.px + (size_t)j * f.w;
    for (int i = x0; i < x1; i++) {
      float dx = i + 0.5f - cx, d2 = dx * dx + dy * dy;
      if (d2 >= outer) continue;
      if (d2 <= inner) { blend(row + i, c, a); continue; }
      blend(row + i, c, a * clamp01(r - sqrtf(d2) + 0.5f));
    }
  }
}

void px_ring(Frame &f, float cx, float cy, float r, float width, uint32_t c, float a) {
  float hw = width / 2;
  int x0, y0, x1, y1;
  if (!bounds(f, cx - r - hw - 1, cy - r - hw - 1, cx + r + hw + 1, cy + r + hw + 1, x0, y0, x1, y1)) return;
  for (int j = y0; j < y1; j++) {
    float dy = j + 0.5f - cy;
    uint32_t *row = f.px + (size_t)j * f.w;
    for (int i = x0; i < x1; i++) {
      float dx = i + 0.5f - cx;
      float d = fabsf(sqrtf(dx * dx + dy * dy) - r);
      if (d >= hw + 0.5f) continue;
      blend(row + i, c, a * clamp01(hw - d + 0.5f));
    }
  }
}

void px_line(Frame &f, float ax, float ay, float bx, float by, float width, uint32_t c, float a) {
  float hw = width / 2;
  if (hw < 0.5f) { a *= hw * 2; hw = 0.5f; } /* thinner than a pixel: fainter instead */
  int x0, y0, x1, y1;
  if (!bounds(f, fminf(ax, bx) - hw - 1, fminf(ay, by) - hw - 1, fmaxf(ax, bx) + hw + 1, fmaxf(ay, by) + hw + 1, x0, y0, x1, y1)) return;
  float ex = bx - ax, ey = by - ay, ll = ex * ex + ey * ey;
  for (int j = y0; j < y1; j++) {
    float py = j + 0.5f;
    uint32_t *row = f.px + (size_t)j * f.w;
    for (int i = x0; i < x1; i++) {
      float px = i + 0.5f;
      float t = ll > 0 ? ((px - ax) * ex + (py - ay) * ey) / ll : 0;
      t = clamp01(t);
      float dx = px - (ax + t * ex), dy = py - (ay + t * ey);
      float d = sqrtf(dx * dx + dy * dy);
      if (d >= hw + 0.5f) continue;
      blend(row + i, c, a * clamp01(hw - d + 0.5f));
    }
  }
}

void px_rrect(Frame &f, float x0f, float y0f, float x1f, float y1f, float r, uint32_t c, float a) {
  int x0, y0, x1, y1;
  if (!bounds(f, x0f, y0f, x1f, y1f, x0, y0, x1, y1)) return;
  float cx = (x0f + x1f) / 2, cy = (y0f + y1f) / 2, hx = (x1f - x0f) / 2 - r, hy = (y1f - y0f) / 2 - r;
  for (int j = y0; j < y1; j++) {
    float qy = fabsf(j + 0.5f - cy) - hy;
    uint32_t *row = f.px + (size_t)j * f.w;
    for (int i = x0; i < x1; i++) {
      float qx = fabsf(i + 0.5f - cx) - hx;
      float ox = qx > 0 ? qx : 0, oy = qy > 0 ? qy : 0;
      float d = sqrtf(ox * ox + oy * oy) + fminf(fmaxf(qx, qy), 0) - r;
      if (d >= 0.5f) continue;
      blend(row + i, c, a * clamp01(0.5f - d));
    }
  }
}

b2Vec2 to_screen(const Frame &f, b2Vec2 w) { return b2Vec2(f.ox + w.x * f.scale, f.oy - w.y * f.scale); }
b2Vec2 to_world(const Frame &f, float sx, float sy) { return b2Vec2((sx - f.ox) / f.scale, (f.oy - sy) / f.scale); }

void w_poly(Frame &f, const b2Vec2 *pts, int n, uint32_t c, float a) {
  float xy[32];
  if (n > 16) n = 16;
  for (int i = 0; i < n; i++) {
    b2Vec2 s = to_screen(f, pts[i]);
    xy[2 * i] = s.x;
    xy[2 * i + 1] = s.y;
  }
  px_poly(f, xy, n, c, a);
}

void w_disc(Frame &f, b2Vec2 c, float r, uint32_t col, float a) {
  b2Vec2 s = to_screen(f, c);
  px_disc(f, s.x, s.y, r * f.scale, col, a);
}

void w_ring(Frame &f, b2Vec2 c, float r, float width, uint32_t col, float a) {
  b2Vec2 s = to_screen(f, c);
  px_ring(f, s.x, s.y, r * f.scale, width * f.scale, col, a);
}

void w_line(Frame &f, b2Vec2 a, b2Vec2 b, float width, uint32_t col, float al) {
  b2Vec2 sa = to_screen(f, a), sb = to_screen(f, b);
  px_line(f, sa.x, sa.y, sb.x, sb.y, width * f.scale, col, al);
}

void w_box(Frame &f, const b2Transform &xf, float cx, float cy, float hx, float hy, float angle, uint32_t c, float a) {
  float co = cosf(angle), si = sinf(angle);
  b2Vec2 v[4];
  const float sx[4] = { -1, 1, 1, -1 }, sy[4] = { -1, -1, 1, 1 };
  for (int i = 0; i < 4; i++) {
    float lx = sx[i] * hx, ly = sy[i] * hy;
    v[i] = b2Mul(xf, b2Vec2(cx + co * lx - si * ly, cy + si * lx + co * ly));
  }
  w_poly(f, v, 4, c, a);
}

/* ---------------------------------------------------------------- lettering */

#ifdef MECH_NO_SDL
bool text_init(const std::string &) { return false; }
int text_width(const char *s, int size, int) { return (int)strlen(s) * size / 2; }
void text_draw(Frame &, int, int, const char *, int, int, uint32_t) {}
#else
static std::string font_dir;
static std::map<int, TTF_Font *> fonts;    /* size * 2 + style */
struct Cached { SDL_Surface *s; unsigned used; };
static std::map<std::string, Cached> cache;
static unsigned uses;

bool text_init(const std::string &dir) {
  if (TTF_Init() != 0) { printf("Mechanism: no lettering: %s\n", TTF_GetError()); return false; }
  font_dir = dir;
  return true;
}

static TTF_Font *font(int size, int style) {
  int key = size * 2 + (style ? 1 : 0);
  auto it = fonts.find(key);
  if (it != fonts.end()) return it->second;
  const char *name = style ? "DejaVuSans-Bold.ttf" : "DejaVuSans.ttf";
  TTF_Font *ft = TTF_OpenFont((font_dir + "/" + name).c_str(), size);
  if (!ft) ft = TTF_OpenFont((std::string("/usr/share/fonts/dejavu/") + name).c_str(), size);
  if (!ft) printf("Mechanism: no font %s: %s\n", name, TTF_GetError());
  fonts[key] = ft;
  return ft;
}

int text_width(const char *s, int size, int style) {
  TTF_Font *ft = font(size, style);
  int w = 0, h = 0;
  if (!ft || !*s) return 0;
  TTF_SizeUTF8(ft, s, &w, &h);
  return w;
}

void text_draw(Frame &f, int x, int y, const char *s, int size, int style, uint32_t c) {
  if (!*s) return;
  char key[24];
  snprintf(key, sizeof key, "%d.%d.%06x.", size, style, c & 0xffffff);
  std::string k = key;
  k += s;
  SDL_Surface *surf;
  auto it = cache.find(k);
  if (it != cache.end()) {
    it->second.used = ++uses;
    surf = it->second.s;
  } else {
    TTF_Font *ft = font(size, style);
    if (!ft) return;
    SDL_Color col = { (Uint8)(c >> 16), (Uint8)(c >> 8), (Uint8)c, 255 };
    SDL_Surface *made = TTF_RenderUTF8_Blended(ft, s, col);
    if (!made) return;
    surf = SDL_ConvertSurfaceFormat(made, SDL_PIXELFORMAT_ARGB8888, 0);
    SDL_FreeSurface(made);
    if (!surf) return;
    if (cache.size() >= 400) {
      /* let the least recently drawn half go */
      std::vector<unsigned> ages;
      for (auto &e : cache) ages.push_back(e.second.used);
      std::nth_element(ages.begin(), ages.begin() + ages.size() / 2, ages.end());
      unsigned cut = ages[ages.size() / 2];
      for (auto e = cache.begin(); e != cache.end();) {
        if (e->second.used <= cut) { SDL_FreeSurface(e->second.s); e = cache.erase(e); }
        else ++e;
      }
    }
    cache[k] = Cached{ surf, ++uses };
  }
  SDL_LockSurface(surf);
  for (int j = 0; j < surf->h; j++) {
    int yy = y + j;
    if (yy < f.clip_y0 || yy >= f.clip_y1) continue;
    const uint32_t *src = (const uint32_t *)((const uint8_t *)surf->pixels + j * surf->pitch);
    uint32_t *row = f.px + (size_t)yy * f.w;
    for (int i = 0; i < surf->w; i++) {
      int xx = x + i;
      if (xx < f.clip_x0 || xx >= f.clip_x1) continue;
      uint32_t p = src[i];
      uint32_t al = p >> 24;
      if (al) blend(row + xx, p & 0xffffff, al / 255.0f);
    }
  }
  SDL_UnlockSurface(surf);
}
#endif
