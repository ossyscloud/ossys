/* Scrapyard: the window, the screens (title, the yard, a round won, the match won), the keys and
   the menu. One player against up to three computer robots, or two players at one keyboard with
   up to two; first to three rounds wins.

   SCRAPYARD_SEED fixes the yards (for tests); otherwise they differ every match. What it says goes
   to standard output, which !Run sends to the system log ("logread -e Scrapyard"). */
#define SDL_MAIN_HANDLED
#include <SDL.h>
#ifdef __has_include
#if __has_include(<SDL_ossys.h>)
#include <SDL_ossys.h>
#endif
#endif
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "scrapyard.h"

enum { S_TITLE, S_PLAY, S_ROUND_OVER, S_MATCH_OVER };

static SDL_Window *window;
static uint32_t *fb;
static Game game;
static int state = S_TITLE, paused, humans = 1, computers = 3, running = 1;
static float state_time, title_time;
static uint32_t base_seed;
static int fixed_seed;

/* Keys held, per player and direction (left, right, up, down): when each was pressed, 0 if it is not held. */
static unsigned held[2][4];
static unsigned presses;

static void settle_counts(void) {
  if (humans < 1) humans = 1;
  if (humans > 2) humans = 2;
  int least = humans == 1 ? 1 : 0, most = MAX_ROBOTS - humans;
  if (computers < least) computers = least;
  if (computers > most) computers = most;
}

static void new_match(void) {
  settle_counts();
  uint32_t seed = fixed_seed ? base_seed : base_seed ^ (uint32_t)SDL_GetPerformanceCounter() ^ (uint32_t)time(NULL);
  if (fixed_seed) base_seed = base_seed * 69069u + 1; /* the next match of a fixed run differs, but the same way every run */
  game_new_match(&game, humans, computers, seed);
  art_new_round(&game);
  memset(held, 0, sizeof held);
  state = S_PLAY;
  state_time = 0;
  paused = 0;
}

static void to_title(void) {
  state = S_TITLE;
  paused = 0;
  title_time = 0;
}

/* Which player a key steers, and which way (0-3), or -1; *drop is set for a drop key. */
static int key_player(SDL_Scancode k, int *dir, int *drop) {
  *dir = -1;
  *drop = 0;
  switch (k) {
  case SDL_SCANCODE_LEFT: *dir = 0; return 0;
  case SDL_SCANCODE_RIGHT: *dir = 1; return 0;
  case SDL_SCANCODE_UP: *dir = 2; return 0;
  case SDL_SCANCODE_DOWN: *dir = 3; return 0;
  case SDL_SCANCODE_SPACE: case SDL_SCANCODE_RETURN: case SDL_SCANCODE_KP_ENTER: *drop = 1; return 0;
  case SDL_SCANCODE_A: *dir = 0; break;
  case SDL_SCANCODE_D: *dir = 1; break;
  case SDL_SCANCODE_W: *dir = 2; break;
  case SDL_SCANCODE_S: *dir = 3; break;
  case SDL_SCANCODE_LCTRL: case SDL_SCANCODE_TAB: *drop = 1; break;
  default: return -1;
  }
  return game.humans >= 2 ? 1 : 0; /* one player may use either set */
}

static void steer(void) {
  static const int dx[4] = { -1, 1, 0, 0 }, dy[4] = { 0, 0, -1, 1 };
  for (int p = 0; p < 2; p++) {
    if (p >= game.humans) continue;
    Robot *r = &game.robot[p];
    int best = -1;
    unsigned when = 0;
    for (int d = 0; d < 4; d++)
      if (held[p][d] > when) { when = held[p][d]; best = d; }
    r->want_dx = best >= 0 ? dx[best] : 0;
    r->want_dy = best >= 0 ? dy[best] : 0;
  }
}

static int any_winner(void) {
  for (int i = 0; i < game.nrobots; i++)
    if (game.robot[i].wins >= WINS_NEEDED) return 1;
  return 0;
}

static void carry_on(void) {
  if (state == S_ROUND_OVER) {
    if (state_time < 0.6f) return;
    if (any_winner()) { state = S_MATCH_OVER; state_time = 0; sound_play(SND_WIN); printf("the match is over\n"); }
    else {
      game_start_round(&game);
      art_new_round(&game);
      memset(held, 0, sizeof held);
      state = S_PLAY;
      state_time = 0;
    }
  } else if (state == S_MATCH_OVER && state_time >= 0.6f) to_title();
}

/* ---- The menu (the desktop's, through SDL_ossys.h) ---- */

enum { M_NEW, M_PLAYERS, M_ONE, M_TWO, M_ROBOTS, M_R0, M_R1, M_R2, M_R3, M_SOUND, M_QUIT, M_COUNT };

static void show_menu(void) {
#ifdef SDL_OSSYS
  SDL_OSSYS_MenuEntry e[M_COUNT];
  memset(e, 0, sizeof e);
  static const char *const text[M_COUNT] = { "New game", "Players", "One player", "Two players", "Computer robots", "None", "One", "Two", "Three", "Sound", "Quit" };
  static const int parent[M_COUNT] = { -1, -1, M_PLAYERS, M_PLAYERS, -1, M_ROBOTS, M_ROBOTS, M_ROBOTS, M_ROBOTS, -1, -1 };
  for (int i = 0; i < M_COUNT; i++) { e[i].text = text[i]; e[i].parent = parent[i]; }
  e[M_NEW].separator = SDL_TRUE;
  e[M_ONE].ticked = humans == 1;
  e[M_TWO].ticked = humans == 2;
  for (int i = 0; i <= 3; i++) {
    e[M_R0 + i].ticked = computers == i;
    e[M_R0 + i].disabled = (humans == 1 && i == 0) || humans + i > MAX_ROBOTS;
  }
  e[M_SOUND].ticked = sound_enabled();
  e[M_SOUND].separator = SDL_TRUE;
  if (SDL_OSSYS_ShowMenu("Scrapyard", e, M_COUNT) != 0) printf("no menu: %s\n", SDL_GetError());
#endif
}

static void menu_chosen(int which) {
  switch (which) {
  case M_NEW: new_match(); break;
  case M_ONE: humans = 1; settle_counts(); break;
  case M_TWO: humans = 2; settle_counts(); break;
  case M_R0: case M_R1: case M_R2: case M_R3: computers = which - M_R0; settle_counts(); break;
  case M_SOUND: sound_set_enabled(!sound_enabled()); break;
  case M_QUIT: running = 0; break;
  default: break;
  }
  if (state == S_TITLE) sound_play(SND_BLIP);
}

/* ---- Events ---- */

static void key_down(SDL_Scancode k, int repeat) {
  if (state == S_TITLE) {
    if (repeat) return;
    int before_h = humans, before_c = computers;
    if (k == SDL_SCANCODE_LEFT || k == SDL_SCANCODE_1) humans = 1;
    else if (k == SDL_SCANCODE_RIGHT || k == SDL_SCANCODE_2) humans = 2;
    else if (k == SDL_SCANCODE_UP) computers++;
    else if (k == SDL_SCANCODE_DOWN) computers--;
    else if (k == SDL_SCANCODE_SPACE || k == SDL_SCANCODE_RETURN || k == SDL_SCANCODE_KP_ENTER) { new_match(); return; }
    settle_counts();
    if (humans != before_h || computers != before_c) sound_play(SND_BLIP);
    return;
  }
  if (state == S_ROUND_OVER || state == S_MATCH_OVER) {
    if (!repeat && (k == SDL_SCANCODE_SPACE || k == SDL_SCANCODE_RETURN || k == SDL_SCANCODE_KP_ENTER)) carry_on();
    if (k == SDL_SCANCODE_ESCAPE && state == S_MATCH_OVER) to_title();
    return;
  }
  if (k == SDL_SCANCODE_ESCAPE || k == SDL_SCANCODE_P) {
    if (!repeat) { paused = !paused; memset(held, 0, sizeof held); }
    return;
  }
  if (paused) {
    if (k == SDL_SCANCODE_Q) to_title();
    return;
  }
  int dir, drop, p = key_player(k, &dir, &drop);
  if (p < 0 || p >= game.humans) return;
  if (dir >= 0 && !held[p][dir]) held[p][dir] = ++presses;
  if (drop && !repeat) game_drop(&game, p);
}

static void key_up(SDL_Scancode k) {
  int dir, drop, p = key_player(k, &dir, &drop);
  if (p >= 0 && dir >= 0) held[p][dir] = 0;
}

static void events(void) {
  SDL_Event e;
  while (SDL_PollEvent(&e)) {
    switch (e.type) {
    case SDL_QUIT: running = 0; break;
    case SDL_KEYDOWN: key_down(e.key.keysym.scancode, e.key.repeat); break;
    case SDL_KEYUP: key_up(e.key.keysym.scancode); break;
    case SDL_WINDOWEVENT:
      if (e.window.event == SDL_WINDOWEVENT_FOCUS_LOST) memset(held, 0, sizeof held);
      break;
    case SDL_MOUSEBUTTONDOWN:
      if (e.button.button == SDL_BUTTON_MIDDLE || e.button.button == SDL_BUTTON_RIGHT) show_menu();
      break;
    default:
#ifdef SDL_OSSYS
      if (e.type == SDL_OSSYS_MenuEventType()) {
        SDL_free(e.user.data1);
        menu_chosen(e.user.code);
      }
#endif
      break;
    }
  }
}

/* ---- Each frame ---- */

static void sounds(void) {
  if (game.ev_blast) sound_play(SND_BLAST);
  if (game.ev_drop) sound_play(SND_FUSE);
  if (game.ev_pickup) sound_play(SND_PICKUP);
  if (game.ev_defeat) sound_play(SND_DEFEAT);
  game.ev_blast = game.ev_drop = game.ev_pickup = game.ev_defeat = 0;
}

static void update(float dt) {
  state_time += dt;
  title_time += dt;
  if (state == S_TITLE || paused || state == S_MATCH_OVER) return;
  steer();
  game_update(&game, dt);
  sounds();
  if (state == S_PLAY && game.over) {
    state = S_ROUND_OVER;
    state_time = 0;
    if (game.winner >= 0) sound_play(SND_WIN);
  }
}

static void draw(void) {
  char big[64], small[64];
  if (state == S_TITLE) { art_draw_title(fb, title_time, humans, computers); return; }
  art_draw_game(fb, &game);
  if (state == S_PLAY) {
    if (paused) {
      art_dim(fb, 0.45f);
      art_draw_banner(fb, "PAUSED", "ESCAPE OR P: CARRY ON", "Q: BACK TO THE TITLE SCREEN");
    } else if (game.ready > GO_TIME) {
      snprintf(big, sizeof big, "ROUND %d", game.round);
      art_draw_banner(fb, big, "READY...", NULL);
    } else if (game.ready > 0) art_draw_banner(fb, "GO!", NULL, NULL);
  } else if (state == S_ROUND_OVER) {
    art_dim(fb, 0.35f);
    if (game.winner >= 0) snprintf(big, sizeof big, "%s WINS", robot_names[game.winner]);
    else snprintf(big, sizeof big, "NO WINNER");
    snprintf(small, sizeof small, "ROUND %d", game.round);
    art_draw_banner(fb, big, small, "SPACE OR RETURN: NEXT ROUND");
    art_draw_scores(fb, &game, SCREEN_H - 36 * game.nrobots - 14);
  } else {
    art_dim(fb, 0.5f);
    int w = 0;
    for (int i = 0; i < game.nrobots; i++)
      if (game.robot[i].wins >= WINS_NEEDED) w = i;
    snprintf(big, sizeof big, "%s WINS!", robot_names[w]);
    art_draw_banner(fb, big, "THE MATCH IS OVER", "SPACE OR RETURN: TITLE SCREEN");
    art_draw_scores(fb, &game, SCREEN_H - 36 * game.nrobots - 14);
  }
}

static void present(void) {
  SDL_Surface *s = SDL_GetWindowSurface(window);
  if (!s) return;
  if (SDL_MUSTLOCK(s)) SDL_LockSurface(s);
  int w = s->w < SCREEN_W ? s->w : SCREEN_W, h = s->h < SCREEN_H ? s->h : SCREEN_H;
  const SDL_PixelFormat *f = s->format;
  if (f->BytesPerPixel == 4) {
    if (f->Rshift == 16 && f->Gshift == 8 && f->Bshift == 0) {
      for (int y = 0; y < h; y++) memcpy((uint8_t *)s->pixels + y * s->pitch, fb + y * SCREEN_W, (size_t)w * 4);
    } else {
      uint32_t amask = f->Amask;
      for (int y = 0; y < h; y++) {
        uint32_t *row = (uint32_t *)((uint8_t *)s->pixels + y * s->pitch), *src = fb + y * SCREEN_W;
        for (int x = 0; x < w; x++) {
          uint32_t p = src[x];
          row[x] = ((p >> 16) & 255) << f->Rshift | ((p >> 8) & 255) << f->Gshift | (p & 255) << f->Bshift | amask;
        }
      }
    }
  }
  if (SDL_MUSTLOCK(s)) SDL_UnlockSurface(s);
  SDL_UpdateWindowSurface(window);
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  SDL_SetMainReady();
  for (int i = 1; i + 1 < argc; i++) {
    if (!strcmp(argv[i], "--players")) humans = atoi(argv[++i]);
    else if (!strcmp(argv[i], "--robots")) computers = atoi(argv[++i]);
  }
  settle_counts();
  const char *s = getenv("SCRAPYARD_SEED");
  if (s && *s) { base_seed = (uint32_t)strtoul(s, NULL, 10); fixed_seed = 1; }
  else base_seed = (uint32_t)time(NULL);
  if (SDL_Init(SDL_INIT_VIDEO | SDL_INIT_AUDIO) != 0 && SDL_Init(SDL_INIT_VIDEO) != 0) {
    printf("Scrapyard: SDL would not start: %s\n", SDL_GetError());
    return 1;
  }
  window = SDL_CreateWindow("Scrapyard", SDL_WINDOWPOS_CENTERED, SDL_WINDOWPOS_CENTERED, SCREEN_W, SCREEN_H, 0);
  if (!window) {
    printf("Scrapyard: no window: %s\n", SDL_GetError());
    return 1;
  }
  fb = calloc((size_t)SCREEN_W * SCREEN_H, 4);
  art_init();
  if (SDL_WasInit(SDL_INIT_AUDIO)) sound_init();
  printf("Scrapyard: video %s, %s\n", SDL_GetCurrentVideoDriver(), SDL_GetCurrentAudioDriver() ? SDL_GetCurrentAudioDriver() : "no sound");
  const float step = 1.0f / 120.0f;
  float pending = 0;
  Uint64 freq = SDL_GetPerformanceFrequency(), last = SDL_GetPerformanceCounter(), counted_from = last;
  int frames = 0;
  while (running) {
    events();
    Uint64 now = SDL_GetPerformanceCounter();
    float dt = (float)(now - last) / (float)freq;
    last = now;
    pending += dt > 0.25f ? 0.25f : dt;
    while (pending >= step) { update(step); pending -= step; }
    draw();
    present();
    frames++;
    double span = (double)(now - counted_from) / (double)freq;
    if (span >= 10) {
      printf("%.1f frames a second\n", frames / span);
      frames = 0;
      counted_from = now;
    }
    /* (A present waits for the page to have shown the last; this only keeps a hidden window from spinning.) */
    Uint64 took = SDL_GetPerformanceCounter() - now;
    if ((double)took / (double)freq < 0.008) SDL_Delay(8 - (Uint32)((double)took * 1000 / (double)freq));
  }
  printf("Scrapyard: goodbye\n");
  SDL_Quit();
  return 0;
}
