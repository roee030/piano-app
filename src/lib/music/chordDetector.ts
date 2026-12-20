/**
 * Names the chord or interval in a set of held keys. Pure and deterministic:
 * a table of interval patterns, no model and no network, so it can run on
 * every key press.
 *
 * - Octaves don't matter: C3 G3 E4 C5 is a C major chord. The lowest key is the bass.
 * - Every held pitch class is tried as the root. A reading counts when the
 *   held pitch classes are exactly one chord's tones.
 * - Readings are ranked: root in the bass first, then the more common chord.
 *   C–E–G–A over C is C6; the same keys over A are Am7.
 * - Notes are spelled from the root (A♭ major is A♭ C E♭, not G♯ C D♯).
 */
import { STEPS, STEP_SEMITONES, Step, accidentalSymbol } from '../../core/music/pitch';

export type AccidentalStyle = 'sharp' | 'flat' | 'auto';

export interface ChordOptions {
  accidentalStyle?: AccidentalStyle;
}

export interface ChordTone {
  pitchClass: number;
  /** Spelled name without octave, e.g. "Eb" */
  name: string;
  /** Degree above the root: "1", "b3", "5", "b7", "9"… */
  degree: string;
}

export interface DetectedChord {
  /** e.g. "Am7/G" */
  symbol: string;
  /** e.g. "A minor seventh" */
  name: string;
  root: string;
  rootPitchClass: number;
  /** Key of CHORD_QUALITIES, e.g. "m7" */
  quality: string;
  /** Suffix as written after the root, e.g. "m7" ("" for a major triad) */
  suffix: string;
  bass: string;
  /** "Root position", "1st inversion"… or e.g. "9th in the bass" */
  inversion: string;
  tones: ChordTone[];
  /** Lower is a more likely reading */
  rank: number;
}

export interface IntervalInfo {
  name: string;
  shortName: string;
  semitones: number;
}

export interface ChordNote {
  midi: number;
  /** Spelled to fit the chord when there is one, e.g. "Bb3" */
  name: string;
  degree?: string;
}

export interface Scale {
  name: string;
  pitchClasses: string[];
}

export interface ChordAnalysis {
  primary: DetectedChord | null;
  alternatives: DetectedChord[];
  interval?: IntervalInfo;
  /** Held keys, lowest first */
  notes: ChordNote[];
  suggestedScales: Scale[];
}

/** [semitones above the root, degree label, letters above the root's letter] */
type Tone = [number, string, number];

interface Quality {
  suffix: string;
  name: string;
  tones: Tone[];
  /** How common the chord is: lower wins ties */
  rank: number;
  scales: string[];
}

const R: Tone = [0, '1', 0];
const M3: Tone = [4, '3', 2];
const m3: Tone = [3, 'b3', 2];
const P5: Tone = [7, '5', 4];
const d5: Tone = [6, 'b5', 4];
const a5: Tone = [8, '#5', 4];
const M2: Tone = [2, '2', 1];
const P4: Tone = [5, '4', 3];
const M6: Tone = [9, '6', 5];
const m7: Tone = [10, 'b7', 6];
const M7: Tone = [11, '7', 6];
const d7: Tone = [9, 'bb7', 6];
const M9: Tone = [2, '9', 1];

/** The chord table. Order inside `tones` is the stacking order used for inversions. */
export const CHORD_QUALITIES: Record<string, Quality> = {
  maj: { suffix: '', name: 'major', tones: [R, M3, P5], rank: 0, scales: ['major', 'lydian', 'majorPentatonic'] },
  m: { suffix: 'm', name: 'minor', tones: [R, m3, P5], rank: 0, scales: ['naturalMinor', 'dorian', 'minorPentatonic'] },
  '7': { suffix: '7', name: 'dominant seventh', tones: [R, M3, P5, m7], rank: 1, scales: ['mixolydian', 'majorPentatonic'] },
  m7: { suffix: 'm7', name: 'minor seventh', tones: [R, m3, P5, m7], rank: 1, scales: ['dorian', 'naturalMinor', 'minorPentatonic'] },
  maj7: { suffix: 'maj7', name: 'major seventh', tones: [R, M3, P5, M7], rank: 1, scales: ['major', 'lydian'] },
  sus4: { suffix: 'sus4', name: 'suspended fourth', tones: [R, P4, P5], rank: 2, scales: ['mixolydian', 'major'] },
  sus2: { suffix: 'sus2', name: 'suspended second', tones: [R, M2, P5], rank: 2.1, scales: ['major', 'mixolydian'] },
  dim: { suffix: 'dim', name: 'diminished', tones: [R, m3, d5], rank: 2, scales: ['locrian', 'halfWholeDiminished'] },
  aug: { suffix: 'aug', name: 'augmented', tones: [R, M3, a5], rank: 2, scales: ['wholeTone'] },
  '6': { suffix: '6', name: 'major sixth', tones: [R, M3, P5, M6], rank: 2, scales: ['majorPentatonic', 'major'] },
  m6: { suffix: 'm6', name: 'minor sixth', tones: [R, m3, P5, M6], rank: 2, scales: ['dorian', 'melodicMinor'] },
  m7b5: { suffix: 'm7b5', name: 'half-diminished seventh', tones: [R, m3, d5, m7], rank: 2, scales: ['locrian'] },
  dim7: { suffix: 'dim7', name: 'diminished seventh', tones: [R, m3, d5, d7], rank: 2, scales: ['wholeHalfDiminished'] },
  add9: { suffix: 'add9', name: 'major add ninth', tones: [R, M3, P5, M9], rank: 2, scales: ['major', 'majorPentatonic'] },
  '9': { suffix: '9', name: 'dominant ninth', tones: [R, M3, P5, m7, M9], rank: 2, scales: ['mixolydian'] },
  maj9: { suffix: 'maj9', name: 'major ninth', tones: [R, M3, P5, M7, M9], rank: 2, scales: ['major', 'lydian'] },
  m9: { suffix: 'm9', name: 'minor ninth', tones: [R, m3, P5, m7, M9], rank: 2, scales: ['dorian', 'naturalMinor'] },
  '7sus4': { suffix: '7sus4', name: 'dominant seventh suspended fourth', tones: [R, P4, P5, m7], rank: 2.5, scales: ['mixolydian'] },
  mMaj7: { suffix: 'mMaj7', name: 'minor major seventh', tones: [R, m3, P5, M7], rank: 3, scales: ['melodicMinor', 'harmonicMinor'] },
  // Pianists often leave out the fifth
  '7no5': { suffix: '7(no5)', name: 'dominant seventh without fifth', tones: [R, M3, m7], rank: 3, scales: ['mixolydian'] },
  m7no5: { suffix: 'm7(no5)', name: 'minor seventh without fifth', tones: [R, m3, m7], rank: 3, scales: ['dorian'] },
  maj7no5: { suffix: 'maj7(no5)', name: 'major seventh without fifth', tones: [R, M3, M7], rank: 3, scales: ['major'] },
  '5': { suffix: '5', name: 'power chord', tones: [R, P5], rank: 0, scales: ['majorPentatonic', 'minorPentatonic'] },
};

/** [semitones above the tonic, letters above the tonic's letter] */
const SCALES: Record<string, { name: string; degrees: [number, number][] }> = {
  major: { name: 'Major (Ionian)', degrees: [[0, 0], [2, 1], [4, 2], [5, 3], [7, 4], [9, 5], [11, 6]] },
  dorian: { name: 'Dorian', degrees: [[0, 0], [2, 1], [3, 2], [5, 3], [7, 4], [9, 5], [10, 6]] },
  lydian: { name: 'Lydian', degrees: [[0, 0], [2, 1], [4, 2], [6, 3], [7, 4], [9, 5], [11, 6]] },
  mixolydian: { name: 'Mixolydian', degrees: [[0, 0], [2, 1], [4, 2], [5, 3], [7, 4], [9, 5], [10, 6]] },
  naturalMinor: { name: 'Natural minor (Aeolian)', degrees: [[0, 0], [2, 1], [3, 2], [5, 3], [7, 4], [8, 5], [10, 6]] },
  locrian: { name: 'Locrian', degrees: [[0, 0], [1, 1], [3, 2], [5, 3], [6, 4], [8, 5], [10, 6]] },
  harmonicMinor: { name: 'Harmonic minor', degrees: [[0, 0], [2, 1], [3, 2], [5, 3], [7, 4], [8, 5], [11, 6]] },
  melodicMinor: { name: 'Melodic minor', degrees: [[0, 0], [2, 1], [3, 2], [5, 3], [7, 4], [9, 5], [11, 6]] },
  majorPentatonic: { name: 'Major pentatonic', degrees: [[0, 0], [2, 1], [4, 2], [7, 4], [9, 5]] },
  minorPentatonic: { name: 'Minor pentatonic', degrees: [[0, 0], [3, 2], [5, 3], [7, 4], [10, 6]] },
  wholeTone: { name: 'Whole tone', degrees: [[0, 0], [2, 1], [4, 2], [6, 3], [8, 4], [10, 5]] },
  wholeHalfDiminished: { name: 'Diminished (whole–half)', degrees: [[0, 0], [2, 1], [3, 2], [5, 3], [6, 4], [8, 5], [9, 5], [11, 6]] },
  halfWholeDiminished: { name: 'Diminished (half–whole)', degrees: [[0, 0], [1, 1], [3, 2], [4, 2], [6, 3], [7, 4], [9, 5], [10, 6]] },
};

const INTERVALS: [string, string][] = [
  ['Unison', 'P1'], ['Minor 2nd', 'm2'], ['Major 2nd', 'M2'], ['Minor 3rd', 'm3'], ['Major 3rd', 'M3'], ['Perfect 4th', 'P4'],
  ['Tritone', 'TT'], ['Perfect 5th', 'P5'], ['Minor 6th', 'm6'], ['Major 6th', 'M6'], ['Minor 7th', 'm7'], ['Major 7th', 'M7'],
];
const COMPOUND: [string, string][] = [
  ['Octave', 'P8'], ['Minor 9th', 'm9'], ['Major 9th', 'M9'], ['Minor 10th', 'm10'], ['Major 10th', 'M10'], ['Perfect 11th', 'P11'],
  ['Augmented 11th', 'A11'], ['Perfect 12th', 'P12'], ['Minor 13th', 'm13'], ['Major 13th', 'M13'], ['Minor 14th', 'm14'], ['Major 14th', 'M14'],
];

/** Interval between two keys, by their distance in semitones. */
export function intervalName(semitones: number): IntervalInfo {
  const s = Math.abs(semitones);
  if (s < 12) return { name: INTERVALS[s][0], shortName: INTERVALS[s][1], semitones: s };
  if (s < 24) return { name: COMPOUND[s - 12][0], shortName: COMPOUND[s - 12][1], semitones: s };
  const octaves = Math.floor(s / 12);
  const rest = s % 12;
  return rest === 0
    ? { name: `${octaves} octaves`, shortName: `${octaves}×P8`, semitones: s }
    : { name: `${INTERVALS[rest][0]} + ${octaves} octaves`, shortName: `${INTERVALS[rest][1]}+${octaves}×P8`, semitones: s };
}

const pc = (m: number) => ((m % 12) + 12) % 12;
const SHARP_SPELL: [Step, number][] = [['C', 0], ['C', 1], ['D', 0], ['D', 1], ['E', 0], ['F', 0], ['F', 1], ['G', 0], ['G', 1], ['A', 0], ['A', 1], ['B', 0]];
const FLAT_SPELL: [Step, number][] = [['C', 0], ['D', -1], ['D', 0], ['E', -1], ['E', 0], ['F', 0], ['G', -1], ['G', 0], ['A', -1], ['A', 0], ['B', -1], ['B', 0]];

const show = (step: Step, alter: number) => step + accidentalSymbol(alter);

/** The note `semis` and `letters` above a spelled root. Null past a double accidental. */
function spellAbove(root: [Step, number], semis: number, letters: number): [Step, number] | null {
  const i = STEPS.indexOf(root[0]);
  const step = STEPS[(i + letters) % 7];
  const target = pc(STEP_SEMITONES[root[0]] + root[1] + semis);
  let alter = target - STEP_SEMITONES[step];
  if (alter > 6) alter -= 12;
  if (alter < -6) alter += 12;
  return Math.abs(alter) > 2 ? null : [step, alter];
}

/** Ways to spell a root, in order of preference for the style. */
function rootSpellings(p: number, style: AccidentalStyle): [Step, number][] {
  const sharp = SHARP_SPELL[p];
  const flat = FLAT_SPELL[p];
  if (sharp[0] === flat[0] || style === 'sharp') return style === 'flat' ? [flat] : [sharp];
  if (style === 'flat') return [flat];
  // Auto: the usual names (Db, Eb, F#, Ab, Bb), the other kept as a fallback
  return p === 6 ? [sharp, flat] : [flat, sharp];
}

/** Spell every tone of a chord from its root, choosing the spelling with the fewest accidentals in auto mode. */
function spellChord(rootPc: number, tones: Tone[], style: AccidentalStyle): { root: [Step, number]; spelled: [Step, number][] } {
  let best: { root: [Step, number]; spelled: [Step, number][]; cost: number } | null = null;
  for (const root of rootSpellings(rootPc, style)) {
    const spelled = tones.map(([s, , l]) => spellAbove(root, s, l));
    if (spelled.some((x) => !x)) continue;
    const cost = spelled.reduce((a, x) => a + Math.abs(x![1]) + (Math.abs(x![1]) > 1 ? 3 : 0), 0);
    if (!best || cost < best.cost) best = { root, spelled: spelled as [Step, number][], cost };
  }
  if (best) return best;
  const root = rootSpellings(rootPc, style)[0];
  return { root, spelled: tones.map(([s]) => (style === 'flat' ? FLAT_SPELL : SHARP_SPELL)[pc(rootPc + s)]) };
}

const ORDINAL = ['Root position', '1st inversion', '2nd inversion', '3rd inversion'];

function inversionOf(tones: Tone[], bassSemis: number): string {
  const i = tones.findIndex(([s]) => s === bassSemis);
  // The ninth is added on top of the stack of thirds, so it isn't an inversion
  return tones[i][1] === '9' ? '9th in the bass' : ORDINAL[i];
}

function readings(pcs: number[], bassPc: number, style: AccidentalStyle): DetectedChord[] {
  const set = new Set(pcs);
  const out: DetectedChord[] = [];
  for (const rootPc of pcs) {
    for (const [key, q] of Object.entries(CHORD_QUALITIES)) {
      if (q.tones.length !== set.size || key === '5') continue;
      if (!q.tones.every(([s]) => set.has(pc(rootPc + s)))) continue;
      const { root, spelled } = spellChord(rootPc, q.tones, style);
      const bassSemis = pc(bassPc - rootPc);
      const bassIdx = q.tones.findIndex(([s]) => s === bassSemis);
      const rootName = show(...root);
      const bassName = show(...spelled[bassIdx]);
      out.push({
        symbol: rootName + q.suffix + (bassSemis ? `/${bassName}` : ''),
        name: `${rootName} ${q.name}`,
        root: rootName,
        rootPitchClass: rootPc,
        quality: key,
        suffix: q.suffix,
        bass: bassName,
        inversion: inversionOf(q.tones, bassSemis),
        tones: q.tones.map(([s, d], i) => ({ pitchClass: pc(rootPc + s), name: show(...spelled[i]), degree: d })),
        rank: q.rank + (bassSemis ? 3 : 0),
      });
    }
  }
  return out.sort((a, b) => a.rank - b.rank || a.symbol.length - b.symbol.length);
}

function powerChord(root: number, bassPc: number, style: AccidentalStyle): DetectedChord {
  const q = CHORD_QUALITIES['5'];
  const { root: r, spelled } = spellChord(root, q.tones, style);
  const rootName = show(...r);
  const inverted = bassPc !== root;
  return {
    symbol: rootName + '5' + (inverted ? `/${show(...spelled[1])}` : ''),
    name: `${rootName} ${q.name}`,
    root: rootName,
    rootPitchClass: root,
    quality: '5',
    suffix: '5',
    bass: show(...spelled[inverted ? 1 : 0]),
    inversion: inverted ? '1st inversion' : 'Root position',
    tones: q.tones.map(([s, d], i) => ({ pitchClass: pc(root + s), name: show(...spelled[i]), degree: d })),
    rank: inverted ? 3 : 0,
  };
}

export function scaleNotes(scaleKey: string, rootPc: number, style: AccidentalStyle = 'auto'): Scale {
  const s = SCALES[scaleKey];
  const tones: Tone[] = s.degrees.map(([semis, letters]) => [semis, '', letters]);
  const { spelled } = spellChord(rootPc, tones, style);
  return { name: s.name, pitchClasses: spelled.map((x) => show(...x)) };
}

/** Name the chord or interval in the held keys. Null when no key is held. */
export function detectChord(midiNotes: number[], options: ChordOptions = {}): ChordAnalysis | null {
  const style = options.accidentalStyle ?? 'auto';
  const keys = [...new Set(midiNotes)].sort((a, b) => a - b);
  if (!keys.length) return null;
  const bass = keys[0];
  const pcs = [...new Set(keys.map(pc))];
  const octaveName = (step: Step, alter: number, midi: number) => `${show(step, alter)}${Math.floor((midi - alter - STEP_SEMITONES[step]) / 12) - 1}`;
  const plain = (m: number): ChordNote => {
    const [step, alter] = (style === 'flat' ? FLAT_SPELL : SHARP_SPELL)[pc(m)];
    return { midi: m, name: octaveName(step, alter, m) };
  };

  let primary: DetectedChord | null = null;
  let alternatives: DetectedChord[] = [];
  let interval: IntervalInfo | undefined;

  if (pcs.length === 2) {
    const other = keys.find((m) => pc(m) !== pc(bass))!;
    interval = intervalName(other - bass);
    const up = pc(other - bass);
    if (up === 7) primary = powerChord(pc(bass), pc(bass), style);
    else if (up === 5) primary = powerChord(pc(other), pc(bass), style);
  } else if (keys.length === 2) {
    interval = intervalName(keys[1] - keys[0]); // the same note in two octaves
  }
  if (pcs.length >= 3) {
    const all = readings(pcs, pc(bass), style);
    primary = all[0] ?? null;
    alternatives = all.slice(1);
  }

  const notes = keys.map((m): ChordNote => {
    const tone = primary?.tones.find((t) => t.pitchClass === pc(m));
    if (!tone) return plain(m);
    const step = tone.name[0] as Step;
    const alter = tone.name.length > 1 ? (tone.name.includes('#') ? 1 : -1) * (tone.name.length - 1) : 0;
    return { midi: m, name: octaveName(step, alter, m), degree: tone.degree };
  });

  const suggestedScales = primary
    ? CHORD_QUALITIES[primary.quality].scales.map((k) => scaleNotes(k, primary!.rootPitchClass, style === 'auto' ? (primary!.root.includes('b') ? 'flat' : primary!.root.includes('#') ? 'sharp' : 'auto') : style))
    : [];
  return { primary, alternatives, interval, notes, suggestedScales };
}
