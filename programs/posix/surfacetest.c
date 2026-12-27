// build: -Ipackages/c/include packages/c/ossys.c packages/c/wimp.c
/* Pixel surfaces and raw input, for tests/e2e/desktop.spec.ts. Opens two canvas
   windows: "Surface", which shows a surface with a known picture and has raw input with text, and
   "Plain", an ordinary canvas. Every event either receives is written to standard output, one to a
   line. The user resizing "Surface" gets a new surface of the new size. The program ends when
   "Surface" is closed.

   The picture: pixel (x, y) is red x mod 256, green y mod 256, blue 128 (given blue first, as X
   would, to try the BGRX order).

   `surfacetest bench W H N` instead presents to a W by H window for three seconds, each time
   waiting for the page to have taken the present before (as a game paced by the screen would),
   N rectangles of 64 by 64 a frame (0: the whole surface), and says how many frames a second
   were shown and how long the copy into the surface took. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <ossys/surface.h>
#include <ossys/wimp.h>

static uint32_t *picture;
static int width, height;
static int32_t surface;

static void draw(void) {
  free(picture);
  picture = malloc((size_t)width * height * 4);
  for (int y = 0; y < height; y++)
    for (int x = 0; x < width; x++) picture[y * width + x] = (uint32_t)((x & 255) << 16 | (y & 255) << 8 | 128);
}

static void show(ossys_handle win) {
  int32_t old = surface;
  surface = ossys_surface_create(width, height, OSSYS_SURFACE_BGRX);
  if (surface <= 0) { printf("surface failed %d\n", surface); fflush(stdout); exit(1); }
  if (ossys_surface_attach(win, surface) != 0) { printf("attach failed %s\n", ossys_error()); fflush(stdout); exit(1); }
  if (old > 0) ossys_surface_free(old);
  draw();
  /* Two presents: the top half, then the rest, as two rectangles of damage each. */
  ossys_rect_t top[] = { { 0, 0, width / 2, height / 2 }, { width / 2, 0, width - width / 2, height / 2 } };
  ossys_rect_t rest[] = { { 0, height / 2, width, height - height / 2 } };
  ossys_surface_present(surface, picture, width * 4, top, 2);
  int32_t n = ossys_surface_present(surface, picture, width * 4, rest, 1);
  int taken = ossys_surface_wait(surface, n, 5000);
  printf("surface %dx%d taken=%d state=%d\n", width, height, taken, ossys_surface_state(surface));
  fflush(stdout);
}

static const char *kind_name(ossys_desktop_event_kind_t kind) { return ossys_desktop_event_kind_name(kind); }

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

static int bench(int w, int h, int n) {
  ossys_handle win;
  ossys_desktop_error_t error;
  if (ossys_desktop_wimp_create_canvas(ossys_wimp(), "Bench", (uint32_t)w, (uint32_t)h, &win, &error) != 0) return 1;
  width = w;
  height = h;
  draw();
  int32_t s = ossys_surface_create(w, h, OSSYS_SURFACE_RGBX);
  if (s <= 0 || ossys_surface_attach(win, s) != 0) return 1;
  ossys_rect_t rects[64];
  int32_t last = 0, frames = 0, first = ossys_surface_frames(s);
  double copying = 0, start = now_ms();
  while (now_ms() - start < 3000) {
    if (last > 0) ossys_surface_wait(s, last, 100);
    for (int i = 0; i < n && i < 64; i++) rects[i] = (ossys_rect_t){ (i * 97 + frames * 13) % (w - 64), (i * 53 + frames * 7) % (h - 64), 64, 64 };
    picture[(frames * 7919) % (w * h)] ^= 0x10101;
    double t0 = now_ms();
    last = ossys_surface_present(s, picture, w * 4, rects, n);
    copying += now_ms() - t0;
    frames++;
  }
  ossys_surface_wait(s, last, 100);
  double secs = (now_ms() - start) / 1e3;
  printf("bench %dx%d %s: %.1f presents/s, %.1f frames shown/s, copy %.2f ms a present\n", w, h, n ? "partial" : "full", frames / secs, (ossys_surface_frames(s) - first) / secs, copying / frames);
  fflush(stdout);
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 5 && strcmp(argv[1], "bench") == 0) return bench(atoi(argv[2]), atoi(argv[3]), atoi(argv[4]));
  ossys_handle wimp = ossys_wimp(), win, plain;
  ossys_desktop_error_t error;
  width = 160;
  height = 120;
  if (ossys_desktop_wimp_create_canvas(wimp, "Plain", 120, 80, &plain, &error) != 0) return 1;
  if (ossys_desktop_wimp_create_canvas(wimp, "Surface", (uint32_t)width, (uint32_t)height, &win, &error) != 0) return 1;
  uint32_t raw_id, plain_id;
  ossys_desktop_window_id(win, &raw_id);
  ossys_desktop_window_id(plain, &plain_id);
  ossys_desktop_window_set_input(win, true, true);
  if (getenv("FIT")) { bool fitted; ossys_desktop_window_set_fit(win, true, &fitted); }
  ossys_desktop_window_set_pointer(win, "crosshair");
  show(win);
  /* FIT=shape: then a picture of 320 by 200 shown 4 to 3, smoothed, in the window as it is (desktop 0.40.0). */
  if (getenv("FIT") && strcmp(getenv("FIT"), "shape") == 0) {
    bool shaped = false;
    ossys_desktop_window_set_fit_shape(win, 4, 3, true, &shaped);
    width = 320;
    height = 200;
    ossys_desktop_window_set_size(win, 320, 200);
    show(win);
    printf("shape %d\n", shaped);
    fflush(stdout);
  }
  for (;;) {
    ossys_desktop_input_event_list_t list;
    ossys_release();
    if (ossys_desktop_wimp_poll_input(wimp, -1, 64, &list, &error) != 0) continue;
    for (uint32_t i = 0; i < list.len; i++) {
      const ossys_desktop_input_event_t *e = &list.items[i];
      const ossys_desktop_event_t *ev = &e->event;
      const char *who = ev->target == raw_id ? "raw" : ev->target == plain_id ? "plain" : "other";
      if (ev->kind == OSSYS_DESKTOP_EVENT_KIND_KEY_DOWN || ev->kind == OSSYS_DESKTOP_EVENT_KIND_KEY_UP)
        printf("%s %s code=%s key=%s loc=%u mods=%u repeat=%d\n", who, kind_name(ev->kind), e->code, e->key, e->location, e->modifiers, e->repeat);
      else if (ev->kind == OSSYS_DESKTOP_EVENT_KIND_TEXT_INPUT || ev->kind == OSSYS_DESKTOP_EVENT_KIND_KEY_PRESS || ev->kind == OSSYS_DESKTOP_EVENT_KIND_POINTER_LOCK)
        printf("%s %s text=%s\n", who, kind_name(ev->kind), ev->text);
      else if (ev->kind == OSSYS_DESKTOP_EVENT_KIND_WHEEL)
        printf("%s wheel x=%d y=%d dx=%.2f dy=%.2f\n", who, ev->x, ev->y, e->dx, e->dy);
      else if (ev->kind == OSSYS_DESKTOP_EVENT_KIND_POINTER_DOWN || ev->kind == OSSYS_DESKTOP_EVENT_KIND_POINTER_UP || ev->kind == OSSYS_DESKTOP_EVENT_KIND_POINTER_MOVE)
        printf("%s %s button=%u clicks=%d x=%d y=%d buttons=%u mods=%u\n", who, kind_name(ev->kind), ev->button, ev->index, ev->x, ev->y, e->buttons, e->modifiers);
      else if (ev->kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_RESIZED) {
        printf("%s resized %dx%d\n", who, ev->x, ev->y);
        if (ev->target == raw_id) {
          width = ev->x;
          height = ev->y;
          show(win);
        }
      } else printf("%s %s\n", who, kind_name(ev->kind));
      fflush(stdout);
      if (ev->target == raw_id && ev->kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED) return 0;
    }
  }
}
