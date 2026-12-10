/* Scrapyard: the sound effects, made here sample by sample (no recorded sound): the fizz of a
   charge set down, the blast, a power-up taken, a robot defeated, a menu blip and the fanfare for
   a round won. Played through SDL's audio (on OSSys, /dev/dsp). */
#include <SDL.h>
#include <math.h>
#include <stdio.h>

#include "scrapyard.h"

#define VOICES 16
#define TAU 6.28318531f

typedef struct { int kind, live; float t, dur, phase, lp, hp; uint32_t noise; } Voice;

static SDL_AudioDeviceID device;
static int rate = 22050, enabled = 1;
static Voice voices[VOICES];
static uint32_t seed = 12345;

static const float durations[SND_KINDS] = { 0.40f, 1.10f, 0.30f, 0.85f, 0.05f, 0.95f };

static float noise(Voice *v) {
  v->noise ^= v->noise << 13;
  v->noise ^= v->noise >> 17;
  v->noise ^= v->noise << 5;
  return (float)(v->noise >> 8) / 8388608.0f - 1.0f;
}

static float square(float phase) { return phase < 0.5f ? 1.0f : -1.0f; }
static float tri(float phase) { return 4.0f * fabsf(phase - 0.5f) - 1.0f; }

/* One sample of a voice, advancing it by dt seconds. */
static float sample(Voice *v, float dt) {
  float t = v->t, s = 0;
  switch (v->kind) {
  case SND_FUSE: { /* a soft thump as it lands, then fizzing crackle */
    float f = 150.0f - 90.0f * t;
    v->phase += f * dt;
    s += sinf(TAU * v->phase) * expf(-t * 28.0f) * 0.55f;
    float n = noise(v);
    v->hp = 0.6f * v->hp + 0.4f * n;
    float crackle = (n - v->hp) * ((v->noise & 0x1f) < 5 ? 1.0f : 0.25f);
    s += crackle * expf(-t * 5.0f) * 0.35f * (t > 0.03f);
    break;
  }
  case SND_BLAST: { /* noise whose brightness falls away, over a low thump */
    float k = 0.04f + 0.55f * expf(-t * 7.0f);
    v->lp += (noise(v) - v->lp) * k;
    s += v->lp * expf(-t * 3.6f) * 1.4f;
    float f = 72.0f - 34.0f * t;
    v->phase += f * dt;
    s += sinf(TAU * v->phase) * expf(-t * 7.0f) * 0.9f;
    break;
  }
  case SND_PICKUP: { /* three rising notes */
    static const float notes[3] = { 784.0f, 1046.5f, 1568.0f };
    int i = (int)(t / 0.08f);
    if (i > 2) i = 2;
    float local = t - 0.08f * (float)i;
    v->phase += notes[i] * dt;
    v->phase -= floorf(v->phase);
    s = square(v->phase) * expf(-local * 14.0f) * 0.20f;
    break;
  }
  case SND_DEFEAT: { /* a falling, wobbling whine and a crackle of shorting circuits */
    float f = 540.0f * expf(-t * 3.0f) + 55.0f;
    f *= 1.0f + 0.06f * sinf(TAU * 9.0f * t);
    v->phase += f * dt;
    v->phase -= floorf(v->phase);
    float env = 1.0f - t / v->dur;
    s = (2.0f * v->phase - 1.0f) * env * 0.24f;
    s += noise(v) * ((v->noise & 0x3f) < 4 ? 0.5f : 0.0f) * env;
    break;
  }
  case SND_BLIP:
    v->phase += 1250.0f * dt;
    v->phase -= floorf(v->phase);
    s = square(v->phase) * (1.0f - t / v->dur) * 0.12f;
    break;
  case SND_WIN: { /* up an arpeggio and hold the top */
    static const float notes[4] = { 523.3f, 659.3f, 784.0f, 1046.5f };
    int i = (int)(t / 0.13f);
    if (i > 3) i = 3;
    float local = t - 0.13f * (float)i;
    v->phase += notes[i] * dt;
    v->phase -= floorf(v->phase);
    float env = i < 3 ? expf(-local * 6.0f) : expf(-local * 2.5f);
    s = (tri(v->phase) * 0.8f + square(v->phase) * 0.12f) * env * 0.26f;
    break;
  }
  }
  v->t += dt;
  if (v->t >= v->dur) v->live = 0;
  return s;
}

static void mix(void *user, Uint8 *stream, int len) {
  (void)user;
  int16_t *out = (int16_t *)stream;
  int n = len / 2;
  float dt = 1.0f / (float)rate;
  for (int i = 0; i < n; i++) {
    float s = 0;
    for (int v = 0; v < VOICES; v++)
      if (voices[v].live) s += sample(&voices[v], dt);
    s = s / (1.0f + fabsf(s)) * 0.9f; /* soft limit: several blasts at once do not clip */
    out[i] = (int16_t)(s * 32000.0f);
  }
}

void sound_init(void) {
  SDL_AudioSpec want, have;
  SDL_zero(want);
  want.freq = 22050;
  want.format = AUDIO_S16SYS;
  want.channels = 1;
  want.samples = 512;
  want.callback = mix;
  device = SDL_OpenAudioDevice(NULL, 0, &want, &have, SDL_AUDIO_ALLOW_FREQUENCY_CHANGE);
  if (!device) {
    printf("no sound: %s\n", SDL_GetError());
    return;
  }
  rate = have.freq;
  SDL_PauseAudioDevice(device, 0);
}

void sound_play(int kind) {
  if (!device || !enabled || kind < 0 || kind >= SND_KINDS) return;
  SDL_LockAudioDevice(device);
  int slot = 0;
  float oldest = -1;
  for (int v = 0; v < VOICES; v++) {
    if (!voices[v].live) { slot = v; oldest = 1e9f; break; }
    if (voices[v].t > oldest) { oldest = voices[v].t; slot = v; }
  }
  Voice *v = &voices[slot];
  seed = seed * 1664525u + 1013904223u;
  *v = (Voice){ .kind = kind, .live = 1, .dur = durations[kind], .noise = seed | 1 };
  SDL_UnlockAudioDevice(device);
}

void sound_set_enabled(int on) { enabled = on; }
int sound_enabled(void) { return enabled; }
