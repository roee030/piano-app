/**
 * Built-in public-domain starter songs, so the duet mode works without a file.
 * They are written in the app's score shorthand, turned into real MIDI files
 * with @tonejs/midi, and loaded through the same parser as uploads.
 */
import { parseVoice } from '../../core/generator/predefined';
import { DURATION_TICKS, measureTicks, TimeSignature } from '../../core/model/types';
import { pitchToMidi } from '../../core/music/pitch';
import { parseMidi, Song, writeMidi } from './midiParser';

interface StarterDef {
  id: string;
  title: string;
  description: string;
  bpm: number;
  time: TimeSignature;
  right: string;
  left: string;
  /** Put both hands in one track (shows the split-point option) */
  singleTrack?: boolean;
}

const STARTERS: StarterDef[] = [
  {
    id: 'ode',
    title: 'Ode to Joy',
    description: 'Beethoven. Melody in the right hand over a simple bass. Two tracks.',
    bpm: 96,
    time: { beats: 4, beatType: 4 },
    right: 'E4 E4 F4 G4 | G4 F4 E4 D4 | C4 C4 D4 E4 | E4/qd D4/8 D4/h | E4 E4 F4 G4 | G4 F4 E4 D4 | C4 C4 D4 E4 | D4/qd C4/8 C4/h',
    left: 'C3/h G2/h | C3/h G2/h | C3/h E3/h | G2/h G2/h | C3/h G2/h | C3/h G2/h | C3/h E3/h | G2/h C3/h',
  },
  {
    id: 'minuet',
    title: 'Minuet in G (simplified)',
    description: 'From the Notebook for Anna Magdalena Bach (Petzold). 3/4, two tracks.',
    bpm: 100,
    time: { beats: 3, beatType: 4 },
    right: 'D5 G4/8 A4/8 B4/8 C5/8 | D5 G4 G4 | E5 C5/8 D5/8 E5/8 F#5/8 | G5 G4 G4 | C5 D5/8 C5/8 B4/8 A4/8 | B4 C5/8 B4/8 A4/8 G4/8 | F#4 G4/8 A4/8 B4/8 G4/8 | A4/hd',
    left: '[G3 B3]/h A3 | B3/hd | C4/hd | B3/hd | A3/hd | G3/hd | D4 B3 G3 | D4 D3 C4',
  },
  {
    id: 'twinkle',
    title: 'Twinkle, Twinkle, Little Star',
    description: 'Traditional. Both hands in one track, split at middle C.',
    bpm: 90,
    time: { beats: 4, beatType: 4 },
    right: 'C4 C4 G4 G4 | A4 A4 G4/h | F4 F4 E4 E4 | D4 D4 C4/h',
    left: 'C3/w | F3/h C3/h | F3/h C3/h | G2/h C3/h',
    singleTrack: true,
  },
];

function toNotes(text: string, hand: 'R' | 'L', time: TimeSignature): [number, number, number][] {
  const mTicks = measureTicks(time);
  return parseVoice(text, hand, time).flatMap((groups, mi) =>
    groups.flatMap((g) => g.pitches.map((p): [number, number, number] => [pitchToMidi(p), (mi * mTicks + g.startTick) / 4, DURATION_TICKS[g.duration] / 4])),
  );
}

export interface StarterSong {
  id: string;
  title: string;
  description: string;
  load: () => Song;
}

export const STARTER_SONGS: StarterSong[] = STARTERS.map((d) => ({
  id: d.id,
  title: d.title,
  description: d.description,
  load: () => {
    const right = toNotes(d.right, 'R', d.time);
    const left = toNotes(d.left, 'L', d.time);
    const tracks = d.singleTrack ? [{ name: 'Piano', notes: [...right, ...left] }] : [{ name: 'Right hand', notes: right }, { name: 'Left hand', notes: left }];
    const bytes = writeMidi({ name: d.title, bpm: d.bpm, timeSignature: [d.time.beats, d.time.beatType], tracks });
    return parseMidi(bytes, d.title, 'starter');
  },
}));
