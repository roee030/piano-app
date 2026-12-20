import { describe, expect, it } from 'vitest';
import { CHORD_QUALITIES, detectChord, intervalName, scaleNotes } from '../src/lib/music/chordDetector';
import { nameToMidi } from '../src/core/music/pitch';

const keys = (text: string) => text.split(' ').map(nameToMidi);
const chord = (text: string, style?: 'sharp' | 'flat' | 'auto') => detectChord(keys(text), { accidentalStyle: style });
const symbol = (text: string, style?: 'sharp' | 'flat' | 'auto') => chord(text, style)?.primary?.symbol ?? null;

describe('Chord detection: edge cases', () => {
  it('no keys, one key, and the same note in two octaves', () => {
    expect(detectChord([])).toBeNull();
    const one = chord('C4')!;
    expect(one.primary).toBeNull();
    expect(one.interval).toBeUndefined();
    expect(one.notes).toEqual([{ midi: 60, name: 'C4' }]);
    const octave = chord('C3 C4')!;
    expect(octave.primary).toBeNull();
    expect(octave.interval).toEqual({ name: 'Octave', shortName: 'P8', semitones: 12 });
  });

  it('two keys name the interval, and a fifth or fourth is a power chord', () => {
    expect(chord('C4 E4')!.interval!.name).toBe('Major 3rd');
    expect(chord('C4 E4')!.primary).toBeNull();
    expect(chord('A3 G4')!.interval!.name).toBe('Minor 7th');
    expect(chord('C4 F#4')!.interval!.name).toBe('Tritone');
    expect(chord('C3 E4')!.interval!.name).toBe('Major 10th');
    expect(symbol('C3 G3')).toBe('C5');
    expect(chord('C3 G3')!.interval!.shortName).toBe('P5');
    expect(symbol('G3 C4')).toBe('C5/G');
    expect(symbol('C3 G3 C4')).toBe('C5');
  });

  it('interval names', () => {
    expect([0, 1, 2, 5, 7, 11, 12, 14, 24].map((s) => intervalName(s).shortName)).toEqual(['P1', 'm2', 'M2', 'P4', 'P5', 'M7', 'P8', 'M9', '2×P8']);
    expect(intervalName(31).name).toBe('Perfect 5th + 2 octaves');
  });

  it('keys outside every chord in the table give no chord', () => {
    expect(chord('C4 C#4 D4')!.primary).toBeNull();
    expect(chord('C4 C#4 D4')!.suggestedScales).toEqual([]);
  });
});

describe('Chord detection: qualities', () => {
  const cases: [string, string][] = [
    ['C4 E4 G4', 'C'], ['C4 Eb4 G4', 'Cm'], ['C4 Eb4 Gb4', 'Cdim'], ['C4 E4 G#4', 'Caug'],
    ['C4 D4 G4', 'Csus2'], ['C4 F4 G4', 'Csus4'],
    ['C4 E4 G4 A4', 'C6'], ['C4 Eb4 G4 A4', 'Cm6'], ['C4 E4 G4 Bb4', 'C7'], ['C4 E4 G4 B4', 'Cmaj7'],
    ['C4 Eb4 G4 Bb4', 'Cm7'], ['C4 Eb4 Gb4 Bb4', 'Cm7b5'], ['C4 Eb4 Gb4 A4', 'Cdim7'], ['C4 Eb4 G4 B4', 'CmMaj7'],
    ['C4 F4 G4 Bb4', 'C7sus4'], ['C4 E4 G4 D5', 'Cadd9'], ['C4 E4 G4 B4 D5', 'Cmaj9'], ['C4 Eb4 G4 Bb4 D5', 'Cm9'],
    ['C4 E4 G4 Bb4 D5', 'C9'], ['C3 E4 Bb4', 'C7(no5)'],
  ];
  it.each(cases)('%s is %s', (text, expected) => expect(symbol(text)).toBe(expected));

  it('every quality in the table is found in root position from every root', () => {
    for (const [key, q] of Object.entries(CHORD_QUALITIES)) {
      for (let root = 48; root < 60; root++) {
        const notes = q.tones.map(([s]) => root + s + (s < 3 && q.tones.length > 4 ? 12 : 0));
        const found = detectChord(notes)!.primary!;
        // Symmetric chords (aug, dim7) may name another root; the root in the bass must still win
        expect(found.rootPitchClass, `${key} on ${root}`).toBe(root % 12);
        expect(found.quality, `${key} on ${root}`).toBe(key);
      }
    }
  });
});

describe('Chord detection: voicings, inversions and ranking', () => {
  it('ignores octaves and doubled notes', () => {
    expect(symbol('C3 G3 E4 C5')).toBe('C');
    expect(chord('C3 G3 E4 C5')!.primary!.inversion).toBe('Root position');
  });

  it('names inversions and writes slash chords', () => {
    expect(chord('E3 G3 C4')!.primary).toMatchObject({ symbol: 'C/E', inversion: '1st inversion', bass: 'E' });
    expect(chord('G3 C4 E4')!.primary).toMatchObject({ symbol: 'C/G', inversion: '2nd inversion' });
    expect(chord('B2 D4 G4')!.primary).toMatchObject({ symbol: 'G/B', inversion: '1st inversion' });
    expect(chord('G3 A3 C4 E4')!.primary).toMatchObject({ symbol: 'Am7/G', inversion: '3rd inversion' });
    expect(chord('D3 C4 E4 G4')!.primary).toMatchObject({ symbol: 'Cadd9/D', inversion: '9th in the bass' });
  });

  it('ranks the root in the bass first, then the more common chord', () => {
    const c6 = chord('C4 E4 G4 A4')!;
    expect(c6.primary!.symbol).toBe('C6');
    expect(c6.alternatives.map((a) => a.symbol)).toEqual(['Am7/C']);
    expect(symbol('A3 C4 E4 G4')).toBe('Am7');
    expect(chord('A3 C4 E4 G4')!.alternatives[0].symbol).toBe('C6/A');
    expect(symbol('C4 D4 G4')).toBe('Csus2');
    expect(chord('C4 D4 G4')!.alternatives[0].symbol).toBe('Gsus4/C');
    // Without the root in the bass, the more common chord wins
    expect(symbol('E3 G3 A3 C4')).toBe('Am7/E');
  });

  it('symmetric chords: the bass decides the name, every other reading is an alternative', () => {
    const d = chord('B3 D4 F4 Ab4')!;
    expect(d.primary!.symbol).toBe('Bdim7');
    expect(d.alternatives).toHaveLength(3);
    expect(symbol('E4 G#4 C5')).toBe('Eaug');
  });
});

describe('Chord detection: spelling', () => {
  it('spells from the root', () => {
    const ab = chord('Ab3 C4 Eb4')!;
    expect(ab.primary!.symbol).toBe('Ab');
    expect(ab.primary!.tones.map((t) => t.name)).toEqual(['Ab', 'C', 'Eb']);
    expect(ab.notes.map((n) => n.name)).toEqual(['Ab3', 'C4', 'Eb4']);
    expect(chord('F#3 A#3 C#4')!.primary!.tones.map((t) => t.name)).toEqual(['F#', 'A#', 'C#']);
    expect(chord('C#4 E4 G#4')!.primary!.symbol).toBe('C#m');
    expect(chord('E4 G#4 B4 D5')!.primary!.tones.map((t) => [t.name, t.degree])).toEqual([['E', '1'], ['G#', '3'], ['B', '5'], ['D', 'b7']]);
  });

  it('follows the chosen accidental style', () => {
    expect(symbol('Eb4 G4 Bb4', 'sharp')).toBe('D#');
    expect(symbol('D#4 G4 A#4', 'flat')).toBe('Eb');
    expect(symbol('Bb3 D4 F4')).toBe('Bb');
  });

  it('keeps the octave right when a letter crosses C (B# and Cb)', () => {
    const gs = chord('G#3 B#3 D#4', 'sharp')!;
    expect(gs.notes.map((n) => n.name)).toEqual(['G#3', 'B#3', 'D#4']);
    expect(gs.notes[1].midi).toBe(60);
  });

  it('marks each key with its degree', () => {
    expect(chord('E3 C4 G4 Bb4')!.notes.map((n) => n.degree)).toEqual(['3', '1', '5', 'b7']);
  });
});

describe('Suggested scales', () => {
  it('follow the chord quality and its root', () => {
    expect(chord('D4 F4 A4 C5')!.suggestedScales[0]).toEqual({ name: 'Dorian', pitchClasses: ['D', 'E', 'F', 'G', 'A', 'B', 'C'] });
    expect(chord('G3 B3 D4 F4')!.suggestedScales[0].name).toBe('Mixolydian');
    expect(chord('Bb3 D4 F4')!.suggestedScales[0].pitchClasses).toEqual(['Bb', 'C', 'D', 'Eb', 'F', 'G', 'A']);
    expect(scaleNotes('minorPentatonic', 9)).toEqual({ name: 'Minor pentatonic', pitchClasses: ['A', 'C', 'D', 'E', 'G'] });
    expect(chord('C4 E4 G#4')!.suggestedScales[0].pitchClasses).toEqual(['C', 'D', 'E', 'F#', 'G#', 'A#']);
  });
});
