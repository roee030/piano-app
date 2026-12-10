/**
 * Standard MIDI File parsing with @tonejs/midi, plus hand assignment.
 *
 * A file becomes a `Song`: tracks of notes in seconds (tempo map applied),
 * bar and beat times for loops and the metronome. `assignHands` then maps
 * notes to the right or left hand, either per track or, for a single-track
 * file, by a split point.
 */
import * as toneMidi from '@tonejs/midi';

// The local server also parses files (server/transcribe.ts), and there Node
// offers this CommonJS package's exports only as `default`
const { Midi } = 'Midi' in toneMidi ? toneMidi : (toneMidi as { default: typeof toneMidi }).default;

export interface SongNote {
  midi: number;
  /** Start, seconds from the beginning at the file's tempo */
  time: number;
  duration: number;
  /** 0..1 */
  velocity: number;
  ticks: number;
  track: number;
}

export interface SongTrack {
  index: number;
  name: string;
  instrument: string;
  channel: number;
  isPercussion: boolean;
  notes: SongNote[];
  low: number;
  high: number;
  averagePitch: number;
}

export interface SongBeat {
  time: number;
  downbeat: boolean;
  bar: number;
}

export interface Song {
  name: string;
  durationSec: number;
  ppq: number;
  bpm: number;
  timeSignature: [number, number];
  tracks: SongTrack[];
  /** Start time of each bar, in seconds */
  bars: number[];
  beats: SongBeat[];
  source: 'upload' | 'starter' | 'audio';
}

export class MidiParseError extends Error {}

/**
 * MIDI text is bytes, and @tonejs/midi keeps only the low byte of each
 * character, which garbles Hebrew and other non-Latin names. Store names as
 * UTF-8, and read them back as UTF-8 when they are.
 */
export const encodeMidiText = (text: string): string => String.fromCharCode(...new TextEncoder().encode(text));
const decodeMidiText = (raw: string): string => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(raw, (c) => c.charCodeAt(0)));
  } catch {
    return raw; // an older file in some other encoding
  }
};

export const MIDI_FILE_PATTERN = /\.(mid|midi)$/i;

/** Parse a .mid/.midi file. Throws `MidiParseError` with a readable reason. */
export function parseMidi(data: ArrayBuffer | Uint8Array, fileName = 'Untitled', source: Song['source'] = 'upload'): Song {
  let midi: toneMidi.Midi;
  try {
    midi = new Midi(data);
  } catch (e) {
    throw new MidiParseError(`This doesn't look like a valid MIDI file (${e instanceof Error ? e.message : String(e)}).`);
  }
  const tracks: SongTrack[] = midi.tracks
    .map((t, index) => {
      const notes: SongNote[] = t.notes
        .map((n) => ({ midi: n.midi, time: n.time, duration: Math.max(0.05, n.duration), velocity: n.velocity, ticks: n.ticks, track: index }))
        .sort((a, b) => a.time - b.time || a.midi - b.midi);
      const pitches = notes.map((n) => n.midi);
      return {
        index,
        name: decodeMidiText(t.name ?? '').trim() || `Track ${index + 1}`,
        instrument: t.instrument?.name ?? '',
        channel: t.channel,
        isPercussion: t.channel === 9 || !!t.instrument?.percussion,
        notes,
        low: pitches.length ? Math.min(...pitches) : 0,
        high: pitches.length ? Math.max(...pitches) : 0,
        averagePitch: pitches.length ? pitches.reduce((a, b) => a + b, 0) / pitches.length : 0,
      };
    })
    .filter((t) => t.notes.length > 0);
  if (!tracks.some((t) => !t.isPercussion)) throw new MidiParseError('The file has no pitched notes to play.');

  const header = midi.header;
  const ts = header.timeSignatures[0]?.timeSignature ?? [4, 4];
  const timeSignature: [number, number] = [ts[0] || 4, ts[1] || 4];
  const bpm = header.tempos[0]?.bpm ?? 120;
  const endTicks = Math.max(...tracks.map((t) => Math.max(...t.notes.map((n) => n.ticks)))) + 1;

  // Walk the bars with any time-signature changes
  const bars: number[] = [];
  const beats: SongBeat[] = [];
  const sigs = [...header.timeSignatures].sort((a, b) => a.ticks - b.ticks);
  let tick = 0;
  let bar = 0;
  while (tick < endTicks || bars.length === 0) {
    const sig = [...sigs].reverse().find((s) => s.ticks <= tick)?.timeSignature ?? timeSignature;
    const [num, den] = [sig[0] || 4, sig[1] || 4];
    const beatTicks = (header.ppq * 4) / den;
    bars.push(header.ticksToSeconds(tick));
    for (let b = 0; b < num; b++) beats.push({ time: header.ticksToSeconds(tick + b * beatTicks), downbeat: b === 0, bar });
    tick += beatTicks * num;
    bar++;
    if (bar > 5000) break;
  }
  const durationSec = Math.max(...tracks.flatMap((t) => t.notes.map((n) => n.time + n.duration)));

  return {
    name: decodeMidiText(header.name ?? '').trim() || fileName.replace(MIDI_FILE_PATTERN, ''),
    durationSec,
    ppq: header.ppq,
    bpm,
    timeSignature,
    tracks,
    bars,
    beats,
    source,
  };
}

export type Hand = 'R' | 'L';
export type TrackRole = Hand | 'mute';

export type HandAssignment =
  | { kind: 'tracks'; roles: TrackRole[] }
  | { kind: 'split'; splitPoint: number };

export interface HandNote extends SongNote {
  hand: Hand;
}

const playable = (song: Song) => song.tracks.filter((t) => !t.isPercussion);

/** Track names the studio converter writes. A sung melody can lie lower than the instruments, so pitch alone won't do. */
const NAMED: Record<string, TrackRole> = { 'right hand': 'R', 'left hand': 'L', 'other instruments': 'mute' };

/**
 * Tracks named as hands get those hands. Otherwise, two or more pitched tracks: the highest-sounding track is the right hand,
 * the next the left hand, the rest muted. One pitched track: split at middle C.
 */
export function defaultAssignment(song: Song): HandAssignment {
  const pitched = playable(song);
  const named = song.tracks.map((t) => (t.isPercussion ? 'mute' : NAMED[t.name.toLowerCase()]));
  if (named.every((r) => r) && named.includes('R')) return { kind: 'tracks', roles: named };
  if (pitched.length < 2) return { kind: 'split', splitPoint: 60 };
  const ranked = [...pitched].sort((a, b) => b.averagePitch - a.averagePitch);
  const roles: TrackRole[] = song.tracks.map((t) => (t.index === ranked[0].index ? 'R' : t.index === ranked[1].index ? 'L' : 'mute'));
  return { kind: 'tracks', roles };
}

/** Notes with a hand, in time order. Muted tracks and percussion are dropped. */
export function assignHands(song: Song, a: HandAssignment): HandNote[] {
  const out: HandNote[] = [];
  song.tracks.forEach((t, i) => {
    if (t.isPercussion) return;
    for (const n of t.notes) {
      let hand: Hand | null;
      if (a.kind === 'split') hand = n.midi >= a.splitPoint ? 'R' : 'L';
      else hand = a.roles[i] === 'mute' ? null : (a.roles[i] as Hand);
      if (hand) out.push({ ...n, hand });
    }
  });
  return out.sort((x, y) => x.time - y.time || x.midi - y.midi);
}

/** Build a MIDI file (bytes) from tracks of [midi, startBeat, beats] notes. Used for the starter songs and tests. */
export function writeMidi(opts: { name: string; bpm: number; timeSignature?: [number, number]; tracks: { name: string; notes: [number, number, number][] }[] }): Uint8Array {
  const midi = new Midi();
  midi.header.setTempo(opts.bpm);
  midi.header.timeSignatures.push({ ticks: 0, timeSignature: opts.timeSignature ?? [4, 4] });
  midi.header.name = encodeMidiText(opts.name);
  const ppq = midi.header.ppq;
  for (const tr of opts.tracks) {
    const track = midi.addTrack();
    track.name = encodeMidiText(tr.name);
    for (const [m, start, len] of tr.notes) track.addNote({ midi: m, ticks: Math.round(start * ppq), durationTicks: Math.round(len * ppq * 0.95), velocity: 0.75 });
  }
  return midi.toArray();
}
