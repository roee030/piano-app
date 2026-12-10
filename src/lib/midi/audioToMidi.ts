/**
 * Audio recording -> playable song, entirely in the browser.
 *
 * 1. `decodeAudio`: file bytes -> 22,050 Hz mono samples.
 * 2. `detectNotes`: samples -> note probabilities (Basic Pitch, in a worker).
 *    This is the slow step, and its result can be kept.
 * 3. `activationsToSong`: probabilities + settings -> a `Song` and .mid bytes.
 *    Fast, so changing the sensitivity doesn't repeat steps 1 and 2.
 *
 * The model only writes the score, like someone transcribing by ear. Judging
 * what the student plays stays with the deterministic duet engine.
 */
import { Midi } from '@tonejs/midi';
import { noteFramesToTime } from '@spotify/basic-pitch/esm/toMidi';
import { Activations, extractNotes } from './noteExtraction';
import { estimateTempo, fitBeats } from './tempo';
import { encodeMidiText, parseMidi, Song } from './midiParser';
import type { WorkerReply } from './basicPitch.worker';

export const AUDIO_FILE_PATTERN = /\.(mp3|wav|m4a|ogg)$/i;
export const AUDIO_ACCEPT = '.mp3,.wav,.m4a,.ogg,audio/mpeg,audio/wav,audio/mp4,audio/ogg';
export const MAX_AUDIO_BYTES = 100 * 1024 * 1024;
export const MAX_AUDIO_SECONDS = 15 * 60;
const SAMPLE_RATE = 22050;

/** A problem the user can act on; the message is shown as is. */
export class AudioImportError extends Error {}

export type Sensitivity = 'low' | 'medium' | 'high';
/** Grid for note starts, in fractions of a beat; null keeps the recorded timing */
export type Grid = 0.25 | 0.5 | null;

/** `ghost`: an overtone quieter than this share of the note below it is dropped */
const THRESHOLDS: Record<Sensitivity, { onset: number; frame: number; minAmplitude: number; ghost: number }> = {
  low: { onset: 0.65, frame: 0.4, minAmplitude: 0.42, ghost: 0.72 },
  medium: { onset: 0.5, frame: 0.3, minAmplitude: 0.3, ghost: 0.65 },
  high: { onset: 0.3, frame: 0.2, minAmplitude: 0.2, ghost: 0.45 },
};

const MIN_DURATION = 0.08;
/** Notes this close together were meant as one chord */
const CHORD_SEC = 0.045;
/** Semitones from a note to its 2nd, 3rd and 4th harmonics */
const OVERTONES = [12, 19, 24];
const SPLIT = 60;
/** Below this the onsets follow no steady beat, and snapping would distort the rhythm */
const STEADY_CONFIDENCE = 0.5;

export interface TranscribedNote {
  midi: number;
  time: number;
  duration: number;
  /** 0..1 */
  amplitude: number;
}

export interface TranscribeOptions {
  sensitivity: Sensitivity;
  /** undefined: sixteenths when the recording has a steady beat, otherwise as recorded */
  grid?: Grid;
  /** undefined: estimated from the recording */
  bpm?: number;
}

export interface Transcription {
  song: Song;
  midi: Uint8Array;
  noteCount: number;
  bpm: number;
  grid: Grid;
  /** The beat was clear enough to trust the estimated tempo */
  steady: boolean;
}

export async function decodeAudio(bytes: ArrayBuffer): Promise<Float32Array> {
  let buf: AudioBuffer;
  try {
    // Decoding in a 22,050 Hz context also resamples the audio
    buf = await new OfflineAudioContext(1, 1, SAMPLE_RATE).decodeAudioData(bytes);
  } catch {
    throw new AudioImportError("This browser couldn't decode that audio. Try an .mp3 or .wav file.");
  }
  if (buf.duration > MAX_AUDIO_SECONDS) throw new AudioImportError(`That recording is ${Math.round(buf.duration / 60)} minutes long; the limit is ${MAX_AUDIO_SECONDS / 60}.`);
  const mono = new Float32Array(buf.length);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const ch = buf.getChannelData(c);
    for (let i = 0; i < mono.length; i++) mono[i] += ch[i] / buf.numberOfChannels;
  }
  return mono;
}

/** Run the model in a worker. Aborting terminates the worker, which frees its memory at once. */
export function detectNotes(pcm: Float32Array, onProgress: (fraction: number) => void, signal: AbortSignal): Promise<Activations> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const worker = new Worker(new URL('./basicPitch.worker.ts', import.meta.url), { type: 'module' });
    const onAbort = () => finish(() => reject(signal.reason));
    const finish = (settle: () => void) => {
      signal.removeEventListener('abort', onAbort);
      worker.terminate();
      settle();
    };
    signal.addEventListener('abort', onAbort);
    worker.onmessage = (e: MessageEvent<WorkerReply>) => {
      const m = e.data;
      if (m.type === 'progress') onProgress(m.fraction);
      else if (m.type === 'done') finish(() => resolve(m.activations));
      else finish(() => reject(new AudioImportError(`Note detection failed: ${m.message}`)));
    };
    worker.onerror = (e) => finish(() => reject(new AudioImportError(`Note detection couldn't start${e.message ? `: ${e.message}` : '.'}`)));
    worker.postMessage(pcm, [pcm.buffer]);
  });
}

/**
 * The model sometimes hears a note's overtones as extra, quieter notes an
 * octave or more up. Wait-For-Me would make the student play them, so drop a
 * note that starts with a clearly stronger note it is a harmonic of.
 */
function dropOvertones(notes: TranscribedNote[], ratio: number): TranscribedNote[] {
  return notes.filter((n, i) => {
    const isGhostOf = (low: TranscribedNote) => OVERTONES.includes(n.midi - low.midi) && n.amplitude < ratio * low.amplitude;
    for (let j = i - 1; j >= 0 && n.time - notes[j].time <= CHORD_SEC; j--) if (isGhostOf(notes[j])) return false;
    for (let j = i + 1; j < notes.length && notes[j].time - n.time <= CHORD_SEC; j++) if (isGhostOf(notes[j])) return false;
    return true;
  });
}

/** Threshold the model output and drop artifacts and low-confidence notes. */
export function pickNotes(a: Activations, sensitivity: Sensitivity): TranscribedNote[] {
  const t = THRESHOLDS[sensitivity];
  const notes = noteFramesToTime(extractNotes(a, t.onset, t.frame))
    .map((n) => ({ midi: n.pitchMidi, time: Math.max(0, n.startTimeSeconds), duration: n.durationSeconds, amplitude: n.amplitude }))
    .filter((n) => n.duration >= MIN_DURATION && n.amplitude >= t.minAmplitude)
    .sort((x, y) => x.time - y.time || x.midi - y.midi);
  return dropOvertones(notes, t.ghost);
}

/** Give notes that start almost together the same start, so a chord stays one chord. */
function alignChords(notes: TranscribedNote[]): TranscribedNote[] {
  const out: TranscribedNote[] = [];
  let start = -Infinity;
  for (const n of notes) {
    if (n.time - start > CHORD_SEC) start = n.time;
    out.push({ ...n, time: start, duration: n.duration + n.time - start });
  }
  return out;
}

/** Two tracks (right from middle C up, left below) as a standard MIDI file. */
export function notesToMidi(notes: TranscribedNote[], name: string, bpm: number): Uint8Array {
  const midi = new Midi();
  midi.header.setTempo(bpm);
  midi.header.timeSignatures.push({ ticks: 0, timeSignature: [4, 4] });
  midi.header.name = encodeMidiText(name);
  const hands: [string, TranscribedNote[]][] = [
    ['Right Hand', notes.filter((n) => n.midi >= SPLIT)],
    ['Left Hand', notes.filter((n) => n.midi < SPLIT)],
  ];
  for (const [trackName, list] of hands) {
    if (!list.length) continue;
    const track = midi.addTrack();
    track.name = trackName;
    track.channel = trackName === 'Right Hand' ? 0 : 1;
    for (const n of list) track.addNote({ midi: n.midi, time: n.time, duration: n.duration, velocity: Math.min(1, 0.35 + 0.65 * n.amplitude) });
  }
  return midi.toArray();
}

/** Shift to bar 1, optionally snap starts to the grid, and stop repeated keys from overlapping. */
export function arrange(notes: TranscribedNote[], bpm: number, beatPhase: number, grid: Grid): TranscribedNote[] {
  if (!notes.length) return [];
  const beat = 60 / bpm;
  // The last beat at or just after the first note becomes the start of bar 1
  const origin = beatPhase + beat * Math.floor((notes[0].time - beatPhase) / beat + 0.15);
  const step = grid === null ? 0 : beat * grid;
  const byKey = new Map<number, TranscribedNote>();
  const out: TranscribedNote[] = [];
  for (const n of alignChords(notes)) {
    const raw = Math.max(0, n.time - origin);
    const note = { ...n, time: step ? Math.round(raw / step) * step : raw };
    const prev = byKey.get(n.midi);
    if (prev) {
      const gap = note.time - prev.time;
      if (gap < 0.03) {
        // Snapped onto the same spot: one longer note
        prev.duration = Math.max(prev.duration, note.duration);
        continue;
      }
      prev.duration = Math.min(prev.duration, gap * 0.95);
    }
    byKey.set(n.midi, note);
    out.push(note);
  }
  return out;
}

export function activationsToSong(a: Activations, name: string, opts: TranscribeOptions): Transcription {
  const notes = pickNotes(a, opts.sensitivity);
  if (!notes.length) throw new AudioImportError('No clear notes found. Raise the note sensitivity, or try a solo piano recording.');
  // Bass notes mark the beat more reliably than melody notes
  const onsets = notes.map((n) => ({ time: n.time, weight: n.amplitude * (n.midi < SPLIT ? 1.5 : 1) }));
  const tempo = opts.bpm ? fitBeats(onsets, opts.bpm) : estimateTempo(onsets);
  const steady = tempo.confidence >= STEADY_CONFIDENCE;
  const grid = opts.grid === undefined ? (steady ? 0.25 : null) : opts.grid;
  const arranged = arrange(notes, tempo.bpm, tempo.beatPhase, grid);
  const midi = notesToMidi(arranged, name, tempo.bpm);
  return { song: parseMidi(midi, name, 'audio'), midi, noteCount: arranged.length, bpm: tempo.bpm, grid, steady };
}
