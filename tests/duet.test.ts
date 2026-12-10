import { describe, expect, it } from 'vitest';
import { assignHands, defaultAssignment, parseMidi, writeMidi, HandNote, MidiParseError } from '../src/lib/midi/midiParser';
import { STARTER_SONGS } from '../src/lib/midi/starterSongs';
import { buildSteps, DuetEngine, DuetEvent } from '../src/lib/midi/duetEngine';

const n = (midi: number, time: number, hand: 'R' | 'L', duration = 0.4): HandNote => ({ midi, time, duration, velocity: 0.8, ticks: 0, track: 0, hand });

/** Run the clock in 16 ms frames until `until` (ms) or the predicate holds. */
function run(e: DuetEngine, from: number, until: number, stop?: (ev: DuetEvent[]) => boolean) {
  const all: DuetEvent[] = [];
  let t = from;
  for (; t <= until; t += 16) {
    const ev = e.tick(t);
    all.push(...ev);
    if (stop?.(ev)) break;
  }
  return { t, events: all };
}

describe('MIDI parsing', () => {
  it('parses tracks, tempo, bars and beats from a real MIDI file', () => {
    const bytes = writeMidi({ name: 'Test', bpm: 120, timeSignature: [3, 4], tracks: [{ name: 'Melody', notes: [[72, 0, 1], [74, 1, 1], [76, 2, 1], [77, 3, 3]] }, { name: 'Bass', notes: [[48, 0, 3], [43, 3, 3]] }] });
    const song = parseMidi(bytes, 'test.mid');
    expect(song.name).toBe('Test');
    expect(song.bpm).toBeCloseTo(120, 3);
    expect(song.timeSignature).toEqual([3, 4]);
    expect(song.tracks.map((t) => t.name)).toEqual(['Melody', 'Bass']);
    expect(song.tracks[0].notes[1].time).toBeCloseTo(0.5, 3); // beat 2 at 120 bpm
    expect(song.bars.slice(0, 2).map((b) => +b.toFixed(3))).toEqual([0, 1.5]);
    expect(song.beats.filter((b) => b.downbeat)).toHaveLength(2);
  });

  it('rejects files that are not MIDI', () => {
    expect(() => parseMidi(new TextEncoder().encode('not a midi file at all'), 'x.mid')).toThrow(MidiParseError);
  });

  it('assigns the higher track to the right hand, or splits a single track at the split point', () => {
    const two = STARTER_SONGS.find((s) => s.id === 'ode')!.load();
    const a = defaultAssignment(two);
    expect(a).toEqual({ kind: 'tracks', roles: ['R', 'L'] });
    const notes = assignHands(two, a);
    expect(notes.filter((x) => x.hand === 'R').every((x) => x.midi >= 60)).toBe(true);
    expect(assignHands(two, { kind: 'tracks', roles: ['mute', 'L'] }).every((x) => x.hand === 'L')).toBe(true);

    const one = STARTER_SONGS.find((s) => s.id === 'twinkle')!.load();
    expect(one.tracks).toHaveLength(1);
    expect(defaultAssignment(one)).toEqual({ kind: 'split', splitPoint: 60 });
    const split = assignHands(one, { kind: 'split', splitPoint: 60 });
    expect(split.filter((x) => x.hand === 'L').map((x) => x.midi)).toEqual([48, 53, 48, 53, 48, 43, 48]);
    expect(assignHands(one, { kind: 'split', splitPoint: 70 }).filter((x) => x.hand === 'R').every((x) => x.midi >= 70)).toBe(true);
  });

  it('trusts tracks named as hands, even when another track sounds higher', () => {
    const file = (names: string[]) => parseMidi(writeMidi({ name: '', bpm: 90, tracks: names.map((name, i) => ({ name, notes: [[[64, 48, 80][i], 0, 1]] as [number, number, number][] })) }));
    expect(defaultAssignment(file(['Right Hand', 'Left Hand', 'Other Instruments']))).toEqual({ kind: 'tracks', roles: ['R', 'L', 'mute'] });
    expect(defaultAssignment(file(['Right Hand', 'Left Hand', 'Flute']))).toEqual({ kind: 'tracks', roles: ['L', 'mute', 'R'] });
  });

  it('every starter song loads', () => {
    for (const s of STARTER_SONGS) {
      const song = s.load();
      expect(song.tracks.length).toBeGreaterThan(0);
      expect(song.durationSec).toBeGreaterThan(5);
    }
  });
});

describe('Wait steps', () => {
  it('groups notes starting within 30 ms into one chord step', () => {
    const notes = [n(60, 0, 'R'), n(64, 0.02, 'R'), n(67, 0.029, 'R'), n(62, 0.5, 'R'), n(48, 0, 'L')];
    const steps = buildSteps(notes.sort((a, b) => a.time - b.time), 'R', 30);
    expect(steps.map((s) => s.notes)).toEqual([[60, 64, 67], [62]]);
    expect(buildSteps(notes, 'both', 30)[0].notes).toEqual([48, 60, 64, 67]);
  });
});

describe('Wait-For-Me engine', () => {
  const song = () => [n(48, 0, 'L', 1), n(60, 0, 'R'), n(62, 0.5, 'R'), n(64, 1, 'R'), n(67, 1, 'R'), n(65, 1.5, 'L')];

  it('plays the accompaniment and stops the clock at my note', () => {
    const e = new DuetEngine(song(), [], { role: 'R', leadIn: 0.5 });
    e.start(0);
    const { events } = run(e, 16, 2000, (ev) => ev.some((x) => x.type === 'wait'));
    expect(events.find((x) => x.type === 'appNote')).toMatchObject({ midi: 48, hand: 'L' });
    expect(e.getSnapshot().state).toBe('waiting');
    expect(e.getSnapshot().current!.notes).toEqual([60]);
    // Time passes, the clock stays
    const t0 = e.getSnapshot().songTime;
    run(e, 600, 1500);
    expect(e.getSnapshot().songTime).toBe(t0);
  });

  it('a wrong note is flagged and does not advance; the right note resumes playback', () => {
    const e = new DuetEngine(song(), [], { role: 'R', leadIn: 0 });
    e.start(0);
    run(e, 0, 100);
    expect(e.noteOn(61, 200)).toEqual([{ type: 'wrong', midi: 61 }]);
    e.noteOff(61, 250);
    expect(e.getSnapshot().state).toBe('waiting');
    const ev = e.noteOn(60, 700);
    expect(ev[0]).toMatchObject({ type: 'stepDone', reactionMs: 700 });
    expect(e.getSnapshot().state).toBe('playing');
    expect(e.getSnapshot().current!.notes).toEqual([62]);
  });

  it('a chord completes only when all its keys are held together', () => {
    const e = new DuetEngine([n(60, 0, 'R'), n(64, 0.01, 'R'), n(67, 0.02, 'R')], [], { role: 'R', leadIn: 0 });
    e.start(0);
    run(e, 0, 50);
    e.noteOn(60, 100);
    e.noteOn(64, 120);
    e.noteOff(60, 130); // let go too soon
    expect(e.noteOn(67, 140)).toEqual([]);
    expect(e.getSnapshot().state).toBe('waiting');
    expect(e.noteOn(60, 160)[0]).toMatchObject({ type: 'stepDone' });
  });

  it('a held key does not count for the next step: repeated notes need a fresh press', () => {
    const e = new DuetEngine([n(60, 0, 'R'), n(60, 0.5, 'R')], [], { role: 'R', leadIn: 0 });
    e.start(0);
    run(e, 0, 50);
    e.noteOn(60, 100);
    run(e, 116, 1200);
    expect(e.getSnapshot().state).toBe('waiting');
    e.noteOff(60, 1210);
    expect(e.noteOn(60, 1300)[0]).toMatchObject({ type: 'stepDone' });
  });

  it('playing a note before the clock reaches it means no wait', () => {
    const e = new DuetEngine(song(), [], { role: 'R', leadIn: 0 });
    e.start(0);
    run(e, 0, 50);
    e.noteOn(60, 60);
    e.noteOff(60, 100);
    e.noteOn(62, 300); // 0.5 s step, played early at 0.3 s
    const { events } = run(e, 316, 700);
    expect(events.some((x) => x.type === 'wait')).toBe(false);
    expect(e.steps[1].status).toBe('done');
    expect(e.steps[1].reactionMs).toBe(0);
  });

  it('tempo scales the clock and the length of the app notes', () => {
    const e = new DuetEngine([n(48, 0, 'L', 1), n(60, 2, 'R')], [], { role: 'R', leadIn: 0, tempo: 0.5 });
    e.start(0);
    const { events } = run(e, 0, 1000);
    expect(events.find((x) => x.type === 'appNote')).toMatchObject({ durationSec: 2 });
    expect(e.getSnapshot().songTime).toBeCloseTo(0.5, 1);
  });

  it('left-hand role: the app plays the right hand and waits for the left', () => {
    const e = new DuetEngine(song(), [], { role: 'L', leadIn: 0 });
    expect(e.steps.map((s) => s.notes)).toEqual([[48], [65]]);
    e.start(0);
    const { events } = run(e, 0, 100);
    expect(events.some((x) => x.type === 'appNote' && x.midi === 60)).toBe(true);
    expect(e.getSnapshot().state).toBe('waiting');
  });

  it('pause keeps the position, skip plays the note for me, and the summary adds up', () => {
    const e = new DuetEngine(song(), [], { role: 'R', leadIn: 0 });
    e.start(0);
    run(e, 0, 50);
    e.pause(60);
    expect(e.noteOn(61, 70)).toEqual([]);
    e.noteOff(61, 80);
    e.resume(100);
    expect(e.getSnapshot().state).toBe('waiting');
    e.noteOn(59, 150); // a mistake
    e.noteOff(59, 160);
    e.noteOn(60, 400); // completed after a 300 ms wait
    e.noteOff(60, 450);
    run(e, 466, 1100, (ev) => ev.some((x) => x.type === 'wait'));
    const skip = e.skip(1200);
    expect(skip[0]).toMatchObject({ type: 'skipped' });
    expect(skip.some((x) => x.type === 'appNote' && x.midi === 62)).toBe(true);
    run(e, 1216, 2000, (ev) => ev.some((x) => x.type === 'wait'));
    e.noteOn(64, 2100);
    e.noteOn(67, 2110);
    const { events } = run(e, 2126, 5000, (ev) => ev.some((x) => x.type === 'finished'));
    const fin = events.find((x) => x.type === 'finished');
    expect(fin).toBeDefined();
    const s = (fin as Extract<DuetEvent, { type: 'finished' }>).summary;
    expect(s).toMatchObject({ steps: 3, completed: 2, skipped: 1, mistakes: 1, clean: 1 });
    expect(s.accuracy).toBeCloseTo(1 / 3, 5);
    expect(s.avgReactionMs).toBeGreaterThan(0);
  });

  it('A–B loop repeats the section and resets its steps', () => {
    const e = new DuetEngine(song(), [], { role: 'R', leadIn: 0 });
    e.setLoop({ start: 0.4, end: 0.9 }, 0);
    e.start(0);
    run(e, 0, 200, (ev) => ev.some((x) => x.type === 'wait'));
    expect(e.getSnapshot().current!.notes).toEqual([62]);
    e.noteOn(62, 300);
    e.noteOff(62, 350);
    const { events } = run(e, 366, 1200, (ev) => ev.some((x) => x.type === 'loop'));
    expect(events.some((x) => x.type === 'loop')).toBe(true);
    expect(e.steps[1].status).toBe('pending');
    expect(e.getSnapshot().songTime).toBeCloseTo(0.4, 5);
  });

  it('metronome clicks follow the beats, with the downbeat marked', () => {
    const beats = [0, 0.5, 1, 1.5].map((time, i) => ({ time, downbeat: i % 4 === 0 }));
    const e = new DuetEngine([n(48, 0, 'L', 2)], beats, { role: 'R', leadIn: 0, metronome: true });
    e.start(0);
    const { events } = run(e, 0, 1700);
    expect(events.filter((x) => x.type === 'click').map((x) => (x as { downbeat: boolean }).downbeat)).toEqual([true, false, false, false]);
  });
});
