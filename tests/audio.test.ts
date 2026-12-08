import { describe, expect, it } from 'vitest';
import { detectPitchYin, FrameAnalyzer, PitchSmoother, rms, synthVoiceBlock } from '../src/lib/audio/pitchDetector';
import { centsBetween, centsFromTarget, midiToFreq, readFrequency } from '../src/lib/audio/pitchMath';
import { SteadyPitchLock, VocalTrainer, zoneFor, DEFAULT_TRAINER } from '../src/lib/audio/vocalTrainer';

const SR = 48000;

describe('Pitch math', () => {
  it('converts between frequency, note and cents', () => {
    expect(midiToFreq(69)).toBeCloseTo(440, 6);
    expect(midiToFreq(60)).toBeCloseTo(261.626, 2);
    expect(centsBetween(880, 440)).toBeCloseTo(1200, 6);
    const r = readFrequency(445);
    expect(r.name).toBe('A4');
    expect(r.cents).toBeCloseTo(19.56, 1);
  });

  it('folds octaves when octave-agnostic', () => {
    expect(centsFromTarget(midiToFreq(48) * 2 ** (10 / 1200), 60, true)).toBeCloseTo(10, 6); // C3 + 10¢ vs C4
    expect(centsFromTarget(midiToFreq(48), 60, false)).toBeCloseTo(-1200, 6);
  });
});

describe('YIN pitch detection', () => {
  it('finds the pitch of voice-like tones within 3 cents (E2..C6)', () => {
    for (const midi of [40, 48, 55, 60, 64, 69, 72, 79, 84]) {
      const f = midiToFreq(midi);
      const res = detectPitchYin(synthVoiceBlock(f, SR), SR);
      expect(res, `midi ${midi}`).not.toBeNull();
      expect(Math.abs(centsBetween(res!.frequency, f)), `midi ${midi}`).toBeLessThan(3);
    }
  });

  it('measures small detuning (A4 +23¢)', () => {
    const f = 440 * 2 ** (23 / 1200);
    const res = detectPitchYin(synthVoiceBlock(f, SR), SR)!;
    expect(centsBetween(res.frequency, 440)).toBeCloseTo(23, 0);
  });

  it('returns nothing for noise, and the noise gate silences quiet input', () => {
    let seed = 7;
    const noise = new Float32Array(2048).map(() => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.6);
    expect(detectPitchYin(noise, SR)).toBeNull();
    const quiet = synthVoiceBlock(440, SR, 2048, 0, 0.004);
    expect(rms(quiet)).toBeLessThan(0.012);
    expect(new FrameAnalyzer().analyze(quiet, SR, 0).frequency).toBeNull();
  });
});

describe('Pitch smoothing', () => {
  it('ignores a one-frame octave jump', () => {
    const s = new PitchSmoother();
    let out = 0;
    for (const f of [220, 220, 221, 440, 220, 219]) out = s.push(f)!;
    expect(Math.abs(centsBetween(out, 220))).toBeLessThan(10);
  });

  it('follows a real note change, and goes silent after a few empty frames', () => {
    const s = new PitchSmoother();
    for (let i = 0; i < 6; i++) s.push(220);
    let out = 0;
    for (let i = 0; i < 6; i++) out = s.push(330)!;
    expect(Math.abs(centsBetween(out, 330))).toBeLessThan(5);
    for (let i = 0; i < 4; i++) s.push(null);
    expect(s.push(null)).toBeNull();
  });
});

describe('Vocal trainer', () => {
  const frames = (trainer: VocalTrainer, f: number | null, from: number, to: number, step = 16) => {
    let last = trainer.getSnapshot();
    for (let t = from; t <= to; t += step) last = trainer.update({ time: t, frequency: f });
    return last;
  };

  it('classifies cents into zones', () => {
    expect(zoneFor(0, DEFAULT_TRAINER)).toBe('spot');
    expect(zoneFor(-15, DEFAULT_TRAINER)).toBe('spot');
    expect(zoneFor(20, DEFAULT_TRAINER)).toBe('close');
    expect(zoneFor(-40, DEFAULT_TRAINER)).toBe('off');
    expect(zoneFor(null, DEFAULT_TRAINER)).toBe('silent');
  });

  it('completes the ring after 1.2 s within ±15¢, and counts the streak', () => {
    const t = new VocalTrainer();
    t.setTarget(60);
    const f = midiToFreq(60) * 2 ** (8 / 1200);
    let s = frames(t, f, 0, 1100);
    expect(s.done).toBe(false);
    expect(s.lock).toBeGreaterThan(0.85);
    s = frames(t, f, 1116, 1300);
    expect(s.done).toBe(true);
    expect(s.hits).toBe(1);
    expect(s.streak).toBe(1);
  });

  it('a drift out of tune resets the lock; a short dropout does not', () => {
    const t = new VocalTrainer();
    t.setTarget(69);
    frames(t, 440, 0, 800);
    t.update({ time: 850, frequency: null }); // 34 ms gap, under the grace time
    expect(frames(t, 440, 880, 1250).done).toBe(true);

    t.setTarget(71);
    const b = midiToFreq(71);
    frames(t, b, 0, 800);
    const off = frames(t, b * 2 ** (30 / 1200), 816, 1100); // amber zone for 300 ms
    expect(off.zone).toBe('close');
    expect(off.direction).toBe('sharp');
    expect(off.lock).toBe(0);
  });

  it('octave-agnostic matching accepts the same note an octave lower', () => {
    const t = new VocalTrainer({ octaveAgnostic: true });
    t.setTarget(72);
    expect(frames(t, midiToFreq(60), 0, 1300).done).toBe(true);
    const strict = new VocalTrainer({ octaveAgnostic: false });
    strict.setTarget(72);
    expect(frames(strict, midiToFreq(60), 0, 1300).zone).toBe('off');
  });

  it('moving on without finishing ends the streak', () => {
    const t = new VocalTrainer();
    t.setTarget(60);
    frames(t, midiToFreq(60), 0, 1300);
    t.setTarget(62);
    expect(t.getSnapshot().streak).toBe(1);
    t.setTarget(64);
    expect(t.getSnapshot().streak).toBe(0);
  });
});

describe('Listen to my piano', () => {
  it('locks after 600 ms on one steady note, not before', () => {
    const lock = new SteadyPitchLock();
    let res = lock.update({ time: 0, frequency: midiToFreq(67) });
    for (let t = 16; t < 590; t += 16) res = lock.update({ time: t, frequency: midiToFreq(67) * 1.003 });
    expect(res.locked).toBeNull();
    res = lock.update({ time: 610, frequency: midiToFreq(67) });
    expect(res.locked).toBe(67);
  });

  it('a pitch change restarts the timer', () => {
    const lock = new SteadyPitchLock();
    for (let t = 0; t < 500; t += 16) lock.update({ time: t, frequency: midiToFreq(60) });
    let res = lock.update({ time: 500, frequency: midiToFreq(62) });
    for (let t = 516; t < 1000; t += 16) res = lock.update({ time: t, frequency: midiToFreq(62) });
    expect(res.locked).toBeNull();
    expect(lock.update({ time: 1110, frequency: midiToFreq(62) }).locked).toBe(62);
  });
});
