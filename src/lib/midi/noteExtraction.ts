/**
 * Turns Basic Pitch's output (per-frame note and onset probabilities) into
 * note events. It gives the same notes as `outputToNotesPoly` in
 * @spotify/basic-pitch, which rescans the whole song for every note it finds
 * and takes many seconds on a full-length song. This version sorts the
 * candidates once, so changing the sensitivity is close to instant.
 */
export const N_KEYS = 88;
const LOWEST_MIDI = 21;

/** Model output for a whole recording: `nFrames` rows of 88 keys, row-major. */
export interface Activations {
  nFrames: number;
  frames: Float32Array;
  onsets: Float32Array;
}

export interface FrameNote {
  startFrame: number;
  durationFrames: number;
  pitchMidi: number;
  /** Mean note probability over the note, 0..1 */
  amplitude: number;
}

/** Onsets implied by a sudden rise in note energy, merged with the predicted ones. */
function inferOnsets({ nFrames, frames, onsets }: Activations): Float32Array {
  const rise = new Float32Array(frames.length);
  let riseMax = 0;
  let onsetMax = 0;
  for (const v of onsets) if (v > onsetMax) onsetMax = v;
  for (let i = 2 * N_KEYS; i < nFrames * N_KEYS; i++) {
    const d = Math.min(frames[i] - frames[i - N_KEYS], frames[i] - frames[i - 2 * N_KEYS]);
    if (d > 0) {
      rise[i] = d;
      if (d > riseMax) riseMax = d;
    }
  }
  const out = onsets.slice();
  if (riseMax > 0) {
    for (let i = 0; i < out.length; i++) out[i] = Math.max(out[i], (onsetMax * rise[i]) / riseMax);
  }
  return out;
}

export function extractNotes(a: Activations, onsetThresh: number, frameThresh: number, minNoteLen = 5, energyTolerance = 11): FrameNote[] {
  const { nFrames, frames } = a;
  const onsets = inferOnsets(a);
  const energy = frames.slice();
  const notes: FrameNote[] = [];

  /** Clear a key and its neighbours, so one note isn't found again a semitone away. */
  const clear = (frame: number, key: number) => {
    const i = frame * N_KEYS + key;
    energy[i] = 0;
    if (key < N_KEYS - 1) energy[i + 1] = 0;
    if (key > 0) energy[i - 1] = 0;
  };
  const add = (start: number, end: number, key: number) => {
    let sum = 0;
    for (let f = start; f < end; f++) sum += frames[f * N_KEYS + key];
    notes.push({ startFrame: start, durationFrames: end - start, pitchMidi: key + LOWEST_MIDI, amplitude: sum / (end - start) });
  };

  // 1. Notes that begin at an onset peak, from the last to the first
  for (let f = nFrames - 2; f >= 0; f--) {
    for (let key = N_KEYS - 1; key >= 0; key--) {
      const i = f * N_KEYS + key;
      const v = onsets[i];
      if (v <= onsetThresh) continue;
      if (f > 0 && onsets[i - N_KEYS] >= v) continue;
      if (onsets[i + N_KEYS] >= v) continue;
      let end = f + 1;
      let quiet = 0;
      while (end < nFrames - 1 && quiet < energyTolerance) {
        quiet = energy[end * N_KEYS + key] < frameThresh ? quiet + 1 : 0;
        end++;
      }
      end -= quiet;
      if (end - f <= minNoteLen) continue;
      for (let g = f; g < end; g++) clear(g, key);
      add(f, end, key);
    }
  }

  // 2. Strong energy left over without a clear onset, loudest first
  const left: number[] = [];
  for (let i = 0; i < energy.length; i++) if (energy[i] > frameThresh) left.push(i);
  const strength = energy.slice();
  left.sort((x, y) => strength[y] - strength[x] || x - y);
  for (const i of left) {
    if (energy[i] <= frameThresh) continue; // used by an earlier note
    const mid = Math.floor(i / N_KEYS);
    const key = i % N_KEYS;
    energy[i] = 0;
    let f = mid + 1;
    let quiet = 0;
    while (f < nFrames - 1 && quiet < energyTolerance) {
      quiet = energy[f * N_KEYS + key] < frameThresh ? quiet + 1 : 0;
      clear(f, key);
      f++;
    }
    const end = f - 1 - quiet;
    f = mid - 1;
    quiet = 0;
    while (f > 0 && quiet < energyTolerance) {
      quiet = energy[f * N_KEYS + key] < frameThresh ? quiet + 1 : 0;
      clear(f, key);
      f--;
    }
    const start = f + 1 + quiet;
    if (end - start > minNoteLen) add(start, end, key);
  }
  return notes;
}
