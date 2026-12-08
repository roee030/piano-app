/** Frequency, MIDI and cents conversions (A4 = 440 Hz, equal temperament). */
import { midiToName } from '../../core/music/pitch';

export const A4_HZ = 440;

export function midiToFreq(midi: number): number {
  return A4_HZ * 2 ** ((midi - 69) / 12);
}

/** Fractional MIDI number of a frequency (69 = A4). */
export function freqToMidiFloat(f: number): number {
  return 69 + 12 * Math.log2(f / A4_HZ);
}

/** cents = 1200 · log2(f / fTarget) */
export function centsBetween(f: number, fTarget: number): number {
  return 1200 * Math.log2(f / fTarget);
}

export interface NoteReading {
  frequency: number;
  /** Nearest MIDI note */
  midi: number;
  /** e.g. "A4" */
  name: string;
  /** Offset from the nearest note, -50..+50 */
  cents: number;
}

export function readFrequency(f: number): NoteReading {
  const exact = freqToMidiFloat(f);
  const midi = Math.round(exact);
  return { frequency: f, midi, name: midiToName(midi), cents: (exact - midi) * 100 };
}

/**
 * Cents from the target. With `octaveAgnostic`, the sung pitch may be in any
 * octave: the offset is folded into -600..+600 around the nearest octave.
 */
export function centsFromTarget(f: number, targetMidi: number, octaveAgnostic: boolean): number {
  const c = centsBetween(f, midiToFreq(targetMidi));
  if (!octaveAgnostic) return c;
  const folded = ((c % 1200) + 1200) % 1200;
  return folded > 600 ? folded - 1200 : folded;
}
