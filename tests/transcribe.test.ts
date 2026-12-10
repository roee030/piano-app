import { readFileSync } from 'node:fs';
import { outputToNotesPoly } from '@spotify/basic-pitch';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadBasicPitch, MODEL_SAMPLE_RATE, runBasicPitch } from '../src/lib/midi/basicPitch';
import { Activations, extractNotes, N_KEYS } from '../src/lib/midi/noteExtraction';
import { activationsToSong, arrange, AUDIO_FILE_PATTERN, notesToMidi, pickNotes, TranscribedNote } from '../src/lib/midi/audioToMidi';
import { estimateTempo } from '../src/lib/midi/tempo';
import { assignHands, defaultAssignment, parseMidi } from '../src/lib/midi/midiParser';
import { midiToFreq } from '../src/lib/audio/pitchMath';

/** Piano-like tones: decaying harmonics with a sharp attack. */
function renderPiano(notes: [midi: number, start: number, dur: number][], seconds: number): Float32Array {
  const out = new Float32Array(Math.round(seconds * MODEL_SAMPLE_RATE));
  for (const [m, start, dur] of notes) {
    const f = midiToFreq(m);
    const i0 = Math.round(start * MODEL_SAMPLE_RATE);
    for (let i = 0; i < (dur + 0.1) * MODEL_SAMPLE_RATE && i0 + i < out.length; i++) {
      const t = i / MODEL_SAMPLE_RATE;
      const env = Math.min(1, t / 0.005) * Math.exp(-t * 2.5) * (t > dur ? Math.exp(-(t - dur) * 40) : 1);
      for (const [h, a] of [[1, 1], [2, 0.45], [3, 0.2], [4, 0.1]]) out[i0 + i] += 0.16 * a * env * Math.sin(2 * Math.PI * f * h * t);
    }
  }
  return out;
}

const PLAYED: [number, number, number][] = [
  [48, 0.5, 0.95], [64, 0.5, 0.45], [67, 1, 0.45], [72, 1.5, 0.45], [53, 1.5, 0.95], [69, 2, 0.45],
  [55, 2.5, 0.95], [71, 2.5, 0.45], [74, 3, 0.45],
];

describe('Audio transcription with the real Basic Pitch model', () => {
  let a: Activations;
  const progress: number[] = [];
  beforeAll(async () => {
    const dir = 'node_modules/@spotify/basic-pitch/model/';
    const w = readFileSync(`${dir}group1-shard1of1.bin`);
    const bp = loadBasicPitch(JSON.parse(readFileSync(`${dir}model.json`, 'utf8')), w.buffer.slice(w.byteOffset, w.byteOffset + w.byteLength) as ArrayBuffer);
    a = await runBasicPitch(bp, renderPiano(PLAYED, 4), (p) => progress.push(p));
  }, 120_000);

  it('finds every played note at the right time, and little else', () => {
    const found = pickNotes(a, 'medium');
    for (const [m, start] of PLAYED) {
      expect(found.some((n) => n.midi === m && Math.abs(n.time - start) < 0.06), `midi ${m} at ${start}s`).toBe(true);
    }
    // No invented keys: a held note may at most be heard as struck twice
    const keys = new Set(PLAYED.map(([m]) => m));
    expect(found.filter((n) => !keys.has(n.midi))).toEqual([]);
    expect(found.length).toBeLessThanOrEqual(PLAYED.length + 3);
  });

  it('reports progress up to 100%', () => {
    expect(progress.at(-1)).toBe(1);
    expect(progress).toEqual([...progress].sort((x, y) => x - y));
  });

  it('higher sensitivity never finds fewer notes', () => {
    const [lo, mid, hi] = (['low', 'medium', 'high'] as const).map((s) => pickNotes(a, s).length);
    expect(lo).toBeLessThanOrEqual(mid);
    expect(mid).toBeLessThanOrEqual(hi);
  });

  it('extracts exactly the notes the library does', () => {
    const rows = (x: Float32Array) => Array.from({ length: a.nFrames }, (_, i) => Array.from(x.subarray(i * N_KEYS, (i + 1) * N_KEYS)));
    const key = (n: { startFrame: number; durationFrames: number; pitchMidi: number }) => `${n.startFrame}/${n.durationFrames}/${n.pitchMidi}`;
    for (const [on, fr] of [[0.5, 0.3], [0.3, 0.2], [0.65, 0.4], [0.2, 0.1]]) {
      const ours = extractNotes(a, on, fr);
      const theirs = outputToNotesPoly(rows(a.frames), rows(a.onsets), on, fr, 5);
      expect(ours.map(key).sort()).toEqual(theirs.map(key).sort());
    }
  });

  it('gives a song the duet engine can use, split at middle C', () => {
    const r = activationsToSong(a, 'Test take', { sensitivity: 'medium' });
    expect(r.song.name).toBe('Test take');
    expect(r.song.source).toBe('audio');
    expect(r.song.tracks.map((t) => t.name)).toEqual(['Right Hand', 'Left Hand']);
    const hands = assignHands(r.song, defaultAssignment(r.song));
    expect(hands.every((n) => (n.hand === 'R') === n.midi >= 60)).toBe(true);
    expect(hands).toHaveLength(r.noteCount);
    expect(hands[0].time).toBeLessThan(0.6); // the lead-in silence is trimmed
  });

  it('says what to do when there is nothing to transcribe', () => {
    const silent = { nFrames: 300, frames: new Float32Array(300 * N_KEYS), onsets: new Float32Array(300 * N_KEYS) };
    expect(() => activationsToSong(silent, 'x', { sensitivity: 'medium' })).toThrow(/No clear notes/);
  });
});

describe('Tempo and quantizing', () => {
  const note = (midi: number, time: number, duration = 0.3): TranscribedNote => ({ midi, time, duration, amplitude: 0.6 });

  it('estimates a steady tempo from slightly uneven onsets', () => {
    for (const bpm of [72, 96, 120, 133]) {
      const beat = 60 / bpm;
      const onsets = Array.from({ length: 120 }, (_, i) => ({ time: 0.4 + i * beat / 2 + 0.008 * Math.sin(i * 7), weight: i % 2 ? 0.6 : 1 }));
      const t = estimateTempo(onsets);
      expect(t.confidence).toBeGreaterThan(0.7);
      const ratio = Math.log2(t.bpm / bpm);
      expect(Math.abs(ratio - Math.round(ratio)), `${bpm} -> ${t.bpm}`).toBeLessThan(0.01); // the tempo, or half/double it
    }
  });

  it('snaps to sixteenths, or keeps the recorded timing', () => {
    const played = [note(60, 1.0), note(62, 1.27), note(64, 1.49), note(65, 1.76)]; // sixteenth = 0.125 s
    expect(arrange(played, 120, 1, 0.25).map((n) => n.time)).toEqual([0, 0.25, 0.5, 0.75]);
    expect(arrange(played, 120, 1, null).map((n) => +n.time.toFixed(2))).toEqual([0, 0.27, 0.49, 0.76]);
  });

  it('starts a rolled chord together, and a repeated key never overlaps itself', () => {
    const out = arrange([note(60, 1), note(64, 1.02), note(67, 1.04), note(60, 1.2)], 120, 1, null);
    expect(out.slice(0, 3).map((n) => n.time)).toEqual([0, 0, 0]);
    expect(out[0].time + out[0].duration).toBeLessThan(out[3].time);
  });

  it('writes a .mid file that reads back the same, with the tempo', () => {
    const song = parseMidi(notesToMidi([note(72, 0), note(48, 0.5)], 'Mine', 90), 'x.mid');
    expect(song.bpm).toBeCloseTo(90, 2);
    expect(song.tracks.map((t) => [t.name, t.notes[0].midi])).toEqual([['Right Hand', 72], ['Left Hand', 48]]);
  });

  it('keeps Hebrew song names intact', () => {
    expect(parseMidi(notesToMidi([note(72, 0)], 'הפיל הכחול - יסמין', 90), 'x.mid').name).toBe('הפיל הכחול - יסמין');
  });

  it('accepts the supported audio types only', () => {
    for (const f of ['a.mp3', 'b.WAV', 'c.m4a', 'd.ogg']) expect(AUDIO_FILE_PATTERN.test(f)).toBe(true);
    for (const f of ['a.mid', 'b.mp4', 'mp3']) expect(AUDIO_FILE_PATTERN.test(f)).toBe(false);
  });
});
