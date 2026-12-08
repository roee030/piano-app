/**
 * "Wait-For-Me" duet engine: the app plays its part of a song, and the song
 * clock stops at each of the student's notes until they play them.
 *
 * Deterministic and framework-free: callers pass `now` (ms, performance.now())
 * into every method, and the engine returns events to act on (sounds to play,
 * clicks, feedback). The UI calls `tick(now)` once per animation frame.
 *
 * - Wait steps: the student's notes whose starts fall within `groupMs` of the
 *   first note of a group become one step (a single note or a chord).
 * - A step completes when every key in it is held at the same time, and each
 *   was pressed after the step became current (a key still held from earlier
 *   doesn't count, so repeated notes need a fresh press).
 * - A key outside the current step is a mistake: it is reported and the clock
 *   doesn't move.
 */
import type { Hand, HandNote } from './midiParser';

export type PracticeRole = 'R' | 'L' | 'both';
export type DuetState = 'idle' | 'playing' | 'waiting' | 'paused' | 'finished';
export type StepStatus = 'pending' | 'done' | 'skipped';

export interface WaitStep {
  index: number;
  /** Song time in seconds */
  time: number;
  /** Required keys, sorted, unique */
  notes: number[];
  /** The hand for each required key (both when the hands share a key) */
  hands: Map<number, Hand[]>;
  /** Indexes into the note list, for drawing */
  noteIndexes: number[];
  status: StepStatus;
  mistakes: number;
  reactionMs: number | null;
}

export interface LoopRange {
  start: number;
  end: number;
}

export interface DuetOptions {
  role: PracticeRole;
  /** Playback speed: 0.5, 0.75, 1, 1.25 */
  tempo: number;
  /** Student notes starting within this window form one step */
  groupMs: number;
  metronome: boolean;
  /** Song seconds of lead-in before the first note */
  leadIn: number;
}

export const DEFAULT_DUET: DuetOptions = { role: 'R', tempo: 1, groupMs: 30, metronome: false, leadIn: 1.5 };

export type DuetEvent =
  | { type: 'appNote'; midi: number; velocity: number; durationSec: number; hand: Hand }
  | { type: 'click'; downbeat: boolean }
  | { type: 'wait'; step: WaitStep }
  | { type: 'stepDone'; step: WaitStep; reactionMs: number }
  | { type: 'wrong'; midi: number }
  | { type: 'skipped'; step: WaitStep }
  | { type: 'loop' }
  | { type: 'finished'; summary: DuetSummary };

export interface DuetSummary {
  steps: number;
  clean: number;
  completed: number;
  skipped: number;
  mistakes: number;
  /** Clean steps out of all steps played or skipped, 0..1 */
  accuracy: number;
  /** Mean time from the clock stopping to the step being played (only steps that made the song wait) */
  avgReactionMs: number | null;
  /** Steps played before the clock had to stop */
  onTime: number;
  loops: number;
}

export interface DuetSnapshot {
  state: DuetState;
  pausedFrom: 'playing' | 'waiting' | null;
  songTime: number;
  steps: WaitStep[];
  stepIndex: number;
  current: WaitStep | null;
  held: number[];
  /** Keys pressed for the current step so far */
  satisfied: number[];
  /** Wrong keys with the time they were pressed (for the red flash) */
  wrong: { midi: number; at: number }[];
  loop: LoopRange | null;
  options: DuetOptions;
  summary: DuetSummary | null;
  version: number;
}

interface Beat {
  time: number;
  downbeat: boolean;
}

export function buildSteps(notes: HandNote[], role: PracticeRole, groupMs: number): WaitStep[] {
  const window = groupMs / 1000;
  const steps: WaitStep[] = [];
  notes.forEach((n, i) => {
    if (role !== 'both' && n.hand !== role) return;
    const last = steps[steps.length - 1];
    if (last && n.time - last.time <= window) {
      if (!last.notes.includes(n.midi)) last.notes.push(n.midi);
      const hs = last.hands.get(n.midi) ?? [];
      if (!hs.includes(n.hand)) hs.push(n.hand);
      last.hands.set(n.midi, hs);
      last.noteIndexes.push(i);
    } else {
      steps.push({ index: steps.length, time: n.time, notes: [n.midi], hands: new Map([[n.midi, [n.hand]]]), noteIndexes: [i], status: 'pending', mistakes: 0, reactionMs: null });
    }
  });
  for (const s of steps) s.notes.sort((a, b) => a - b);
  return steps;
}

export class DuetEngine {
  readonly notes: HandNote[];
  private beats: Beat[];
  private endTime: number;
  options: DuetOptions;
  steps: WaitStep[] = [];

  private state: DuetState = 'idle';
  private pausedFrom: 'playing' | 'waiting' | null = null;
  private songTime = 0;
  private lastNow = 0;
  private cursor = 0;
  /** Next note index the app hasn't played yet */
  private appCursor = 0;
  private beatCursor = 0;
  private waitStart = 0;
  /** Press counter value when the current step became current */
  private activeSince = 0;
  private pressSeq = 0;
  private held = new Map<number, number>(); // midi -> press sequence number
  private wrong: { midi: number; at: number }[] = [];
  private loop: LoopRange | null = null;
  private loops = 0;
  private summary: DuetSummary | null = null;
  private version = 0;
  private listeners = new Set<() => void>();

  constructor(notes: HandNote[], beats: Beat[], options: Partial<DuetOptions> = {}) {
    this.notes = notes;
    this.beats = beats;
    this.options = { ...DEFAULT_DUET, ...options };
    this.endTime = notes.length ? Math.max(...notes.map((n) => n.time + n.duration)) : 0;
    this.rebuild();
    this.reset(0);
  }

  // ---- setup -------------------------------------------------------------

  private rebuild() {
    this.steps = buildSteps(this.notes, this.options.role, this.options.groupMs);
  }

  private isUserNote(n: HandNote) {
    return this.options.role === 'both' || n.hand === this.options.role;
  }

  /** Go back to the start (or to the loop start) and clear progress. */
  private reset(now: number) {
    const start = this.loop ? this.loop.start : Math.min(0, (this.notes[0]?.time ?? 0)) - this.options.leadIn;
    for (const s of this.steps) {
      s.status = 'pending';
      s.mistakes = 0;
      s.reactionMs = null;
    }
    this.loops = 0;
    this.summary = null;
    this.seekTo(start, now);
  }

  private seekTo(t: number, now: number) {
    this.songTime = t;
    this.cursor = this.steps.findIndex((s) => s.time >= t - 1e-6 && s.status === 'pending');
    if (this.cursor < 0) this.cursor = this.steps.length;
    this.appCursor = this.notes.findIndex((n) => n.time >= t - 1e-6);
    if (this.appCursor < 0) this.appCursor = this.notes.length;
    this.beatCursor = this.beats.findIndex((b) => b.time >= t - 1e-6);
    if (this.beatCursor < 0) this.beatCursor = this.beats.length;
    this.activeSince = this.pressSeq;
    this.lastNow = now;
    this.wrong = [];
  }

  setOptions(patch: Partial<DuetOptions>, now: number) {
    const roleChanged = patch.role !== undefined && patch.role !== this.options.role;
    const groupChanged = patch.groupMs !== undefined && patch.groupMs !== this.options.groupMs;
    this.options = { ...this.options, ...patch };
    if (roleChanged || groupChanged) {
      this.rebuild();
      this.state = 'idle';
      this.pausedFrom = null;
      this.reset(now);
    } else {
      this.lastNow = now;
    }
    this.emit();
  }

  /** Set or clear the A–B loop (song seconds). The clock jumps to A. */
  setLoop(range: LoopRange | null, now: number) {
    this.loop = range && range.end > range.start ? range : null;
    if (this.loop) {
      for (const s of this.steps) if (s.time >= this.loop.start && s.time < this.loop.end) { s.status = 'pending'; s.mistakes = 0; s.reactionMs = null; }
      this.seekTo(this.loop.start, now);
      if (this.state === 'waiting' || this.state === 'finished') this.state = 'playing';
    }
    this.emit();
  }

  // ---- transport ---------------------------------------------------------

  start(now: number) {
    if (this.state === 'finished') this.reset(now);
    if (this.state === 'paused') return this.resume(now);
    if (this.state === 'idle' || this.state === 'finished') {
      this.state = 'playing';
      this.lastNow = now;
      this.activeSince = this.pressSeq;
    }
    this.emit();
  }

  pause(now: number) {
    if (this.state !== 'playing' && this.state !== 'waiting') return;
    this.pausedFrom = this.state;
    this.state = 'paused';
    this.lastNow = now;
    this.emit();
  }

  resume(now: number) {
    if (this.state !== 'paused') return;
    this.state = this.pausedFrom ?? 'playing';
    if (this.state === 'waiting') this.waitStart = now;
    this.pausedFrom = null;
    this.lastNow = now;
    this.emit();
  }

  restart(now: number) {
    this.state = 'idle';
    this.pausedFrom = null;
    this.reset(now);
    this.emit();
  }

  /** Skip the current step: the app plays it, and the song moves on. */
  skip(now: number): DuetEvent[] {
    const step = this.steps[this.cursor];
    if (!step || (this.state !== 'waiting' && this.state !== 'playing')) return [];
    step.status = 'skipped';
    const events: DuetEvent[] = [{ type: 'skipped', step }];
    for (const i of step.noteIndexes) events.push(this.appNoteEvent(this.notes[i]));
    this.advanceCursor(now);
    if (this.state === 'waiting') {
      this.state = 'playing';
      this.lastNow = now;
    }
    this.emit();
    return events;
  }

  // ---- input -------------------------------------------------------------

  noteOn(midi: number, now: number): DuetEvent[] {
    this.held.set(midi, ++this.pressSeq);
    const events: DuetEvent[] = [];
    if (this.state !== 'playing' && this.state !== 'waiting') {
      this.emit();
      return events;
    }
    const step = this.steps[this.cursor];
    if (!step) {
      this.emit();
      return events;
    }
    if (!step.notes.includes(midi)) {
      step.mistakes++;
      this.wrong.push({ midi, at: now });
      if (this.wrong.length > 8) this.wrong.shift();
      events.push({ type: 'wrong', midi });
    } else if (this.isSatisfied(step)) {
      // Completing a step that the clock hasn't reached yet is fine (no waiting needed)
      events.push(...this.complete(step, now));
    }
    this.emit();
    return events;
  }

  noteOff(midi: number, _now: number) {
    this.held.delete(midi);
    this.emit();
  }

  /** Forget held keys (e.g. the input device disconnected). */
  releaseAll() {
    this.held.clear();
    this.emit();
  }

  private isSatisfied(step: WaitStep) {
    return step.notes.every((m) => {
      const t = this.held.get(m);
      return t !== undefined && t > this.activeSince;
    });
  }

  private complete(step: WaitStep, now: number): DuetEvent[] {
    const waited = this.state === 'waiting' && this.cursor === step.index;
    const reactionMs = waited ? Math.max(0, now - this.waitStart) : 0;
    step.status = 'done';
    step.reactionMs = waited ? reactionMs : 0;
    this.advanceCursor(now);
    if (waited) {
      this.state = 'playing';
      this.lastNow = now;
    }
    return [{ type: 'stepDone', step, reactionMs }];
  }

  private advanceCursor(_now: number) {
    let c = this.cursor + 1;
    while (c < this.steps.length && this.steps[c].status !== 'pending') c++;
    this.cursor = c;
    this.activeSince = this.pressSeq;
  }

  // ---- clock ---------------------------------------------------------------

  /** Advance the song clock. Call once per animation frame. */
  tick(now: number): DuetEvent[] {
    const events: DuetEvent[] = [];
    if (this.state !== 'playing') {
      this.lastNow = now;
      return events;
    }
    const stateBefore = this.state;
    const dt = Math.max(0, now - this.lastNow) / 1000;
    this.lastNow = now;
    let target = this.songTime + dt * this.options.tempo;

    // The gate: stop at the next step the student hasn't played
    const step = this.steps[this.cursor];
    let stopAt: number | null = null;
    if (step && step.time <= target && (!this.loop || step.time < this.loop.end)) {
      stopAt = step.time;
      target = step.time;
    }

    this.emitUpTo(target, events);
    this.songTime = target;

    if (stopAt !== null && step) {
      if (this.isSatisfied(step)) {
        events.push(...this.complete(step, now));
      } else {
        this.state = 'waiting';
        this.waitStart = now;
        events.push({ type: 'wait', step });
      }
    } else if (this.loop && this.songTime >= this.loop.end) {
      this.loops++;
      for (const s of this.steps) if (s.time >= this.loop.start && s.time < this.loop.end) { s.status = 'pending'; s.reactionMs = null; }
      this.seekTo(this.loop.start, now);
      events.push({ type: 'loop' });
    } else if (!this.loop && this.cursor >= this.steps.length && this.songTime >= this.endTime) {
      this.state = 'finished';
      this.summary = this.computeSummary();
      events.push({ type: 'finished', summary: this.summary });
    }
    // Only notify on changes; drawing reads songTimeAt() every frame instead
    if (events.length || this.state !== stateBefore) this.emit();
    return events;
  }

  /** App notes and metronome beats between the last time and `t` */
  private emitUpTo(t: number, events: DuetEvent[]) {
    while (this.appCursor < this.notes.length && this.notes[this.appCursor].time <= t + 1e-9) {
      const n = this.notes[this.appCursor++];
      if (!this.isUserNote(n)) events.push(this.appNoteEvent(n));
    }
    while (this.beatCursor < this.beats.length && this.beats[this.beatCursor].time <= t + 1e-9) {
      const b = this.beats[this.beatCursor++];
      if (this.options.metronome && b.time >= 0) events.push({ type: 'click', downbeat: b.downbeat });
    }
  }

  private appNoteEvent(n: HandNote): DuetEvent {
    return { type: 'appNote', midi: n.midi, velocity: Math.round(n.velocity * 127), durationSec: n.duration / this.options.tempo, hand: n.hand };
  }

  // ---- results -------------------------------------------------------------

  computeSummary(): DuetSummary {
    const played = this.steps.filter((s) => s.status !== 'pending');
    const completed = played.filter((s) => s.status === 'done');
    const waited = completed.filter((s) => (s.reactionMs ?? 0) > 0);
    const mistakes = this.steps.reduce((a, s) => a + s.mistakes, 0);
    const clean = completed.filter((s) => s.mistakes === 0).length;
    return {
      steps: this.steps.length,
      clean,
      completed: completed.length,
      skipped: played.length - completed.length,
      mistakes,
      accuracy: played.length ? clean / played.length : 0,
      avgReactionMs: waited.length ? waited.reduce((a, s) => a + (s.reactionMs ?? 0), 0) / waited.length : null,
      onTime: completed.length - waited.length,
      loops: this.loops,
    };
  }

  // ---- observation -----------------------------------------------------------

  getSnapshot(): DuetSnapshot {
    const current = this.steps[this.cursor] ?? null;
    return {
      state: this.state,
      pausedFrom: this.pausedFrom,
      songTime: this.songTime,
      steps: this.steps,
      stepIndex: this.cursor,
      current,
      held: [...this.held.keys()],
      satisfied: current ? current.notes.filter((m) => (this.held.get(m) ?? -1) > this.activeSince) : [],
      wrong: this.wrong,
      loop: this.loop,
      options: this.options,
      summary: this.summary,
      version: this.version,
    };
  }

  /** Song time now, between ticks (for smooth drawing) */
  songTimeAt(now: number): number {
    if (this.state !== 'playing') return this.songTime;
    const t = this.songTime + (Math.max(0, now - this.lastNow) / 1000) * this.options.tempo;
    const step = this.steps[this.cursor];
    return step ? Math.min(t, step.time) : t;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    this.version++;
    for (const l of this.listeners) l();
  }
}
