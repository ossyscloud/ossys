/* Mechanism: its few sounds, made here sample by sample: a bell struck, a switch's click, a soft
   knock when a part is put down, and a rising chime for a puzzle solved. Played through SDL's audio
   (on OSSys, /dev/dsp). OSSys's own, BSD-3-Clause. */
#ifndef MECH_NO_SDL
#include <SDL.h>
#endif
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "mechanism.h"

static bool enabled = true;
bool sound_enabled(void) { return enabled; }
void sound_set_enabled(bool on) { enabled = on; }

#ifdef MECH_NO_SDL
void sound_init(void) {}
void sound_play(int) {}
#else
#define VOICES 8
#define TAU 6.28318531f

struct Voice { int kind; bool live; float t, dur, phase[4]; };

static SDL_AudioDeviceID device;
static int rate = 22050;
static Voice voices[VOICES];

static float sample(Voice &v, float dt) {
  float t = v.t, s = 0;
  switch (v.kind) {
  case SND_BELL: {
    /* a bell's partials, the higher dying sooner */
    static const float f[4] = { 880.0f, 880.0f * 2.0f, 880.0f * 2.76f, 880.0f * 5.4f };
    static const float amp[4] = { 0.5f, 0.3f, 0.22f, 0.12f };
    for (int i = 0; i < 4; i++) {
      v.phase[i] += f[i] * dt;
      s += sinf(TAU * v.phase[i]) * amp[i] * expf(-t * (2.2f + i * 2.5f));
    }
    s *= t < 0.003f ? t / 0.003f : 1;
    break;
  }
  case SND_CLICK: {
    v.phase[0] += 2200 * dt;
    s = (v.phase[0] - floorf(v.phase[0]) < 0.5f ? 0.5f : -0.5f) * expf(-t * 90);
    v.phase[1] += 900 * dt;
    s += sinf(TAU * v.phase[1]) * expf(-t * 60) * 0.4f;
    break;
  }
  case SND_THUD: {
    float f = 180 - 120 * t;
    v.phase[0] += f * dt;
    s = sinf(TAU * v.phase[0]) * expf(-t * 30) * 0.6f;
    break;
  }
  case SND_SOLVED: {
    static const float notes[4] = { 523.25f, 659.25f, 783.99f, 1046.5f };
    for (int i = 0; i < 4; i++) {
      float start = i * 0.11f;
      if (t < start) continue;
      float u = t - start;
      v.phase[i] += notes[i] * dt;
      float ph = v.phase[i] - floorf(v.phase[i]);
      s += (sinf(TAU * ph) * 0.7f + (4 * fabsf(ph - 0.5f) - 1) * 0.3f) * expf(-u * 3.5f) * 0.28f * (u < 0.005f ? u / 0.005f : 1);
    }
    break;
  }
  default: break;
  }
  v.t += dt;
  if (v.t >= v.dur) v.live = false;
  return s;
}

static void SDLCALL mix(void *, Uint8 *stream, int len) {
  int16_t *out = (int16_t *)stream;
  int n = len / 2;
  float dt = 1.0f / (float)rate;
  for (int i = 0; i < n; i++) {
    float s = 0;
    for (int v = 0; v < VOICES; v++)
      if (voices[v].live) s += sample(voices[v], dt);
    s = s / (1.0f + fabsf(s)) * 0.9f;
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
    printf("Mechanism: no sound: %s\n", SDL_GetError());
    return;
  }
  rate = have.freq;
  SDL_PauseAudioDevice(device, 0);
}

void sound_play(int which) {
  if (!device || !enabled) return;
  SDL_LockAudioDevice(device);
  for (int bit = 1; bit <= SND_THUD; bit <<= 1) {
    if (!(which & bit)) continue;
    int slot = 0;
    float oldest = -1;
    for (int v = 0; v < VOICES; v++) {
      if (!voices[v].live) { slot = v; break; }
      if (voices[v].t > oldest) { oldest = voices[v].t; slot = v; }
    }
    Voice &v = voices[slot];
    memset(&v, 0, sizeof v);
    v.kind = bit;
    v.live = true;
    v.dur = bit == SND_BELL ? 2.2f : bit == SND_SOLVED ? 1.4f : bit == SND_THUD ? 0.2f : 0.08f;
  }
  SDL_UnlockAudioDevice(device);
}
#endif
