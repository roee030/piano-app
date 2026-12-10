/** Shapes shared by server/transcribe.ts and the import panel. */
import type { Song } from './midiParser';

export type SourceMode = 'piano_solo' | 'full_mix';

export interface StudioSettings {
  mode: SourceMode;
  /** 0 keeps the recorded timing, 1 snaps note starts and ends fully to sixteenths */
  quantize: number;
  /** Lengthen notes held by the sustain pedal, instead of keeping pedal events */
  bakePedal: boolean;
  /** full_mix: the right hand plays the sung melody, and the instruments' upper part moves to a track of its own */
  melody: boolean;
}

export interface StudioHealth {
  ready: boolean;
  missing: string[];
  python?: string;
  packages?: Record<string, string | null>;
  basicPitch?: string | null;
  ffmpeg?: boolean;
  pianoModel?: boolean;
}

/** What the worker heard, before cleaning and snapping. Sent back unchanged to rearrange it. */
export interface StudioAnalysis {
  version: 1;
  transcriber: 'piano' | 'basic-pitch';
  /** [midi, start, end, velocity] in seconds */
  notes: [number, number, number, number][];
  /** The singer's notes, in the same form. Empty without a singer, and for solo piano. */
  melody?: [number, number, number, number][];
  pedals: [number, number][];
  beats: number[];
}

export interface StudioResult {
  name: string;
  /** The .mid file, base64 */
  midi: string;
  song: Song;
  info: { notes: number; /** Sung notes in the right hand; 0 when it plays the instruments */ melody: number; bpm: number; steady: boolean; transcriber: 'piano' | 'basic-pitch'; pedals: number };
  analysis: StudioAnalysis;
}
