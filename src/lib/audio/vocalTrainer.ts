/**
 * Scoring for "Play & Sing": compares smoothed pitch frames with the target
 * note. Pure and time-driven (frames carry their own timestamps), so it is
 * unit-tested without a microphone.
 */
import { centsFromTarget, readFrequency, NoteReading } from './pitchMath';

export type PitchZone = 'spot' | 'close' | 'off' | 'silent';

export interface TrainerSettings {
  /** ±cents that count as "Spot On" (and for the sustain lock) */
  spotCents: number;
  /** ±cents for "Slightly flat / sharp" */
  closeCents: number;
  /** Continuous in-tune time needed to complete the ring */
  lockMs: number;
  /** Short dropouts (a breath, a consonant) shorter than this don't break the lock */
  graceMs: number;
  octaveAgnostic: boolean;
}

export const DEFAULT_TRAINER: TrainerSettings = { spotCents: 15, closeCents: 35, lockMs: 1200, graceMs: 150, octaveAgnostic: true };

export interface TrainerSnapshot {
  target: number | null;
  reading: NoteReading | null;
  /** Offset from the target in cents (folded to the nearest octave when octave-agnostic) */
  cents: number | null;
  zone: PitchZone;
  direction: 'flat' | 'sharp' | null;
  /** Sustain-lock ring, 0..1 */
  lock: number;
  /** True only on the frame that completed the lock */
  justHit: boolean;
  /** The current target has been completed */
  done: boolean;
  hits: number;
  streak: number;
  bestStreak: number;
}

export function zoneFor(cents: number | null, s: TrainerSettings): PitchZone {
  if (cents === null) return 'silent';
  const a = Math.abs(cents);
  return a <= s.spotCents ? 'spot' : a <= s.closeCents ? 'close' : 'off';
}

export class VocalTrainer {
  settings: TrainerSettings;
  private target: number | null = null;
  private lockStart: number | null = null;
  private lastGood: number | null = null;
  private done = false;
  private hits = 0;
  private streak = 0;
  private bestStreak = 0;
  private snap: TrainerSnapshot;

  constructor(settings: Partial<TrainerSettings> = {}) {
    this.settings = { ...DEFAULT_TRAINER, ...settings };
    this.snap = this.blank();
  }

  private blank(): TrainerSnapshot {
    return { target: this.target, reading: null, cents: null, zone: 'silent', direction: null, lock: 0, justHit: false, done: this.done, hits: this.hits, streak: this.streak, bestStreak: this.bestStreak };
  }

  /** A new target. Moving on without completing the previous one ends the streak. */
  setTarget(midi: number | null) {
    if (this.target !== null && !this.done && midi !== this.target) this.streak = 0;
    this.target = midi;
    this.done = false;
    this.lockStart = null;
    this.lastGood = null;
    this.snap = this.blank();
  }

  getTarget() {
    return this.target;
  }

  resetScore() {
    this.hits = 0;
    this.streak = 0;
    this.bestStreak = 0;
    this.snap = this.blank();
  }

  update(frame: { time: number; frequency: number | null }): TrainerSnapshot {
    const s = this.settings;
    const reading = frame.frequency ? readFrequency(frame.frequency) : null;
    const cents = reading && this.target !== null ? centsFromTarget(reading.frequency, this.target, s.octaveAgnostic) : null;
    const zone = zoneFor(cents, s);
    let justHit = false;

    if (this.target !== null && !this.done) {
      if (zone === 'spot') {
        if (this.lockStart === null) this.lockStart = frame.time;
        this.lastGood = frame.time;
      } else if (this.lastGood === null || frame.time - this.lastGood > s.graceMs) {
        this.lockStart = null;
        this.lastGood = null;
      }
      const held = this.lockStart !== null && this.lastGood !== null ? this.lastGood - this.lockStart : 0;
      if (held >= s.lockMs) {
        this.done = true;
        justHit = true;
        this.hits++;
        this.streak++;
        this.bestStreak = Math.max(this.bestStreak, this.streak);
      }
    }
    const held = this.lockStart !== null && this.lastGood !== null ? this.lastGood - this.lockStart : 0;
    this.snap = {
      target: this.target,
      reading,
      cents,
      zone,
      direction: cents === null || zone === 'spot' ? null : cents < 0 ? 'flat' : 'sharp',
      lock: this.done ? 1 : Math.min(1, held / s.lockMs),
      justHit,
      done: this.done,
      hits: this.hits,
      streak: this.streak,
      bestStreak: this.bestStreak,
    };
    return this.snap;
  }

  getSnapshot() {
    return this.snap;
  }
}

/**
 * "Listen to my piano": locks onto a note once the detected pitch has stayed
 * on the same semitone (within ±toleranceCents) for `steadyMs`.
 */
export class SteadyPitchLock {
  private candidate: number | null = null;
  private since = 0;

  constructor(private readonly steadyMs = 600, private readonly toleranceCents = 40) {}

  reset() {
    this.candidate = null;
  }

  /** Returns the MIDI note when it locks, otherwise null. Progress is 0..1. */
  update(frame: { time: number; frequency: number | null }): { locked: number | null; progress: number; candidate: number | null } {
    if (!frame.frequency) {
      this.candidate = null;
      return { locked: null, progress: 0, candidate: null };
    }
    const r = readFrequency(frame.frequency);
    if (this.candidate === null || r.midi !== this.candidate || Math.abs(r.cents) > this.toleranceCents) {
      this.candidate = Math.abs(r.cents) <= this.toleranceCents ? r.midi : null;
      this.since = frame.time;
      return { locked: null, progress: 0, candidate: this.candidate };
    }
    const progress = Math.min(1, (frame.time - this.since) / this.steadyMs);
    if (progress >= 1) {
      const m = this.candidate;
      this.candidate = null;
      return { locked: m, progress: 1, candidate: m };
    }
    return { locked: null, progress, candidate: this.candidate };
  }
}
