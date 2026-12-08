/**
 * A small piano-like synthesizer on the Web Audio API: a few detuned
 * harmonics per note through an ADSR envelope and a gentle low-pass filter.
 * It also makes the UI cues (confirmation chime, success cue, metronome click).
 *
 * One shared AudioContext is created lazily and must be unlocked from a user
 * gesture (browser autoplay policy): call `unlock()` in a click handler.
 */
import { midiToFreq } from './pitchMath';

/** Harmonic number -> relative amplitude, roughly a struck string's spectrum */
const PARTIALS: [number, number][] = [
  [1, 1],
  [2, 0.42],
  [3, 0.22],
  [4, 0.11],
  [5, 0.06],
  [6, 0.03],
];

export interface Adsr {
  attack: number;
  decay: number;
  sustain: number; // level 0..1
  release: number;
}

const PIANO_ENV: Adsr = { attack: 0.006, decay: 0.9, sustain: 0.22, release: 0.35 };

interface Voice {
  gain: GainNode;
  oscs: OscillatorNode[];
  stopAt: number | null;
}

export class PianoSynth {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private voices = new Map<number, Voice[]>();
  volume = 0.7;

  /** The shared context, created on first use. */
  context(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive' });
      const comp = this.ctx.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.ratio.value = 4;
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.master.connect(comp).connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    return this.ctx;
  }

  /** Call from a click/key handler so later sounds are allowed to play. */
  unlock() {
    this.context();
  }

  get now(): number {
    return this.context().currentTime;
  }

  setVolume(v: number) {
    this.volume = v;
    if (this.master) this.master.gain.value = v;
  }

  /** Start a note. `when` is in AudioContext seconds (default: now). */
  noteOn(midi: number, velocity = 90, when?: number) {
    const ctx = this.context();
    const t = Math.max(when ?? ctx.currentTime, ctx.currentTime);
    const f = midiToFreq(midi);
    const vel = Math.max(0.05, Math.min(1, velocity / 127));
    // Higher notes are brighter but shorter, like a real piano
    const decay = PIANO_ENV.decay * (1.6 - Math.min(1, (midi - 21) / 87));
    const peak = 0.32 * vel;

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(peak, t + PIANO_ENV.attack);
    gain.gain.setTargetAtTime(peak * PIANO_ENV.sustain, t + PIANO_ENV.attack, decay / 3);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(16000, f * (6 + 10 * vel)), t);
    filter.frequency.setTargetAtTime(Math.min(12000, f * 3), t + 0.02, 0.4);
    filter.connect(gain).connect(this.master!);

    const oscs: OscillatorNode[] = [];
    for (const [n, amp] of PARTIALS) {
      if (f * n > 18000) break;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      // Slight inharmonicity and detune give the tone some life
      osc.frequency.value = f * n * (1 + 0.0004 * n * n);
      osc.detune.value = (n % 2 ? 1 : -1) * 2;
      const g = ctx.createGain();
      g.gain.value = amp;
      osc.connect(g).connect(filter);
      osc.start(t);
      oscs.push(osc);
    }
    const list = this.voices.get(midi) ?? [];
    list.push({ gain, oscs, stopAt: null });
    this.voices.set(midi, list);
  }

  /** Release a note (all voices of that key that are still sounding). */
  noteOff(midi: number, when?: number) {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = Math.max(when ?? ctx.currentTime, ctx.currentTime);
    const list = this.voices.get(midi);
    if (!list) return;
    for (const v of list) {
      if (v.stopAt !== null) continue;
      v.gain.gain.cancelScheduledValues(t);
      v.gain.gain.setValueAtTime(v.gain.gain.value, t);
      v.gain.gain.setTargetAtTime(0, t, PIANO_ENV.release / 4);
      v.stopAt = t + PIANO_ENV.release * 1.5;
      for (const o of v.oscs) o.stop(v.stopAt);
      o0(v.oscs[0], () => {
        const cur = this.voices.get(midi);
        if (cur) this.voices.set(midi, cur.filter((x) => x !== v));
      });
    }
  }

  /** Play a note for a fixed length. */
  playNote(midi: number, durationSec: number, velocity = 90, when?: number) {
    const ctx = this.context();
    const t = when ?? ctx.currentTime;
    this.noteOn(midi, velocity, t);
    this.noteOff(midi, t + Math.max(0.08, durationSec));
  }

  allNotesOff() {
    for (const m of [...this.voices.keys()]) this.noteOff(m);
  }

  /** Short bell-like tone: "got it" */
  chime(when?: number) {
    this.blip(1568, 0.18, 0.12, when);
    this.blip(2093, 0.22, 0.09, (when ?? this.now) + 0.07);
  }

  /** Rising two-note cue for a completed goal */
  success(when?: number) {
    const t = when ?? this.now;
    this.blip(1046.5, 0.16, 0.12, t);
    this.blip(1318.5, 0.16, 0.12, t + 0.09);
    this.blip(1568, 0.3, 0.12, t + 0.18);
  }

  /** Metronome click; the downbeat is higher */
  click(accent: boolean, when?: number) {
    this.blip(accent ? 1800 : 1200, 0.035, accent ? 0.22 : 0.14, when, 'square');
  }

  private blip(freq: number, dur: number, level: number, when?: number, type: OscillatorType = 'sine') {
    const ctx = this.context();
    const t = Math.max(when ?? ctx.currentTime, ctx.currentTime);
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.value = freq;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(level, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g).connect(this.master!);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  }

  /** Stop everything and close the context. */
  async dispose() {
    this.voices.clear();
    const ctx = this.ctx;
    this.ctx = null;
    this.master = null;
    if (ctx && ctx.state !== 'closed') await ctx.close();
  }
}

function o0(osc: OscillatorNode | undefined, fn: () => void) {
  if (osc) osc.addEventListener('ended', fn, { once: true });
}

/** One synth shared by the screens, so only one AudioContext exists. */
export const synth = new PianoSynth();
