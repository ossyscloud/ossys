// Types for audio-worklet.js, which is plain JavaScript because it runs in an AudioWorklet.
export const RING: { readonly WPOS: 0; readonly RPOS: 1; readonly FLAGS: 2; readonly VOLUME: 3; readonly UNDERRUNS: 4; readonly PEAK: 5; readonly CAPACITY: 6; readonly CHANNELS: 7; readonly RATE: 8; readonly FLUSH: 9 };
export const RING_FLAG: { readonly CLOSED: 1; readonly PAUSED: 2; readonly ENDING: 4 };
export const RING_HEADER_WORDS: number;
export function raisePeak(header: Int32Array, value: number): void;
export class RingReader {
  constructor(buffer: SharedArrayBuffer);
  readonly h: Int32Array;
  readonly capacity: number;
  readonly channels: number;
  readonly rate: number;
  readonly flags: number;
  discard(frames: number): number;
  render(left: Float32Array, right: Float32Array, outRate: number): boolean;
}
