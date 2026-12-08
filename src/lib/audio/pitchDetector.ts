/**
 * Monophonic pitch detection for singing and single piano notes.
 *
 * - `detectPitchYin` is the YIN algorithm (de Cheveigné & Kawahara, 2002):
 *   difference function, cumulative mean normalisation, absolute threshold,
 *   parabolic interpolation. Pure, so it is unit-tested on synthetic signals.
 * - `PitchSmoother` steadies the readings: a median over recent frames rejects
 *   one-frame octave jumps, then an exponential moving average smooths jitter.
 * - `MicPitchDetector` wires a microphone into an AnalyserNode (fftSize 2048)
 *   and runs the two on every animation frame. `stop()` releases everything.
 */
import { freqToMidiFloat, midiToFreq } from './pitchMath';

export interface YinOptions {
  /** CMND threshold; lower is stricter (fewer false pitches) */
  threshold?: number;
  minFreq?: number;
  maxFreq?: number;
}

export interface YinResult {
  frequency: number;
  /** 1 - CMND at the chosen lag: ~1 for a clean periodic tone */
  clarity: number;
}

export function rms(buf: Float32Array): number {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / buf.length);
}

export function detectPitchYin(buf: Float32Array, sampleRate: number, opts: YinOptions = {}): YinResult | null {
  const threshold = opts.threshold ?? 0.12;
  const minFreq = opts.minFreq ?? 60;
  const maxFreq = opts.maxFreq ?? 1500;
  const W = Math.floor(buf.length / 2);
  const tauMax = Math.min(W - 1, Math.floor(sampleRate / minFreq));
  const tauMin = Math.max(2, Math.floor(sampleRate / maxFreq));
  if (tauMax <= tauMin) return null;

  // 1–2. Difference function and its cumulative mean normalised form
  const d = new Float32Array(tauMax + 1);
  for (let tau = 1; tau <= tauMax; tau++) {
    let sum = 0;
    for (let j = 0; j < W; j++) {
      const diff = buf[j] - buf[j + tau];
      sum += diff * diff;
    }
    d[tau] = sum;
  }
  const cmnd = new Float32Array(tauMax + 1);
  cmnd[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= tauMax; tau++) {
    running += d[tau];
    cmnd[tau] = running > 0 ? (d[tau] * tau) / running : 1;
  }

  // 3. First dip under the threshold, followed down to its local minimum
  let tau = -1;
  for (let t = tauMin; t <= tauMax; t++) {
    if (cmnd[t] < threshold) {
      while (t + 1 <= tauMax && cmnd[t + 1] < cmnd[t]) t++;
      tau = t;
      break;
    }
  }
  if (tau < 0) return null; // unvoiced or too noisy

  // 4. Parabolic interpolation around the minimum
  let better = tau;
  if (tau > 1 && tau < tauMax) {
    const a = cmnd[tau - 1];
    const b = cmnd[tau];
    const c = cmnd[tau + 1];
    const denom = a + c - 2 * b;
    if (denom !== 0) better = tau + (a - c) / (2 * denom);
  }
  const frequency = sampleRate / better;
  if (frequency < minFreq || frequency > maxFreq) return null;
  return { frequency, clarity: 1 - cmnd[tau] };
}

/**
 * Median-then-EMA smoothing in the log-frequency (MIDI) domain.
 * A single frame an octave away is out-voted by the median; a real note
 * change moves the median and the average snaps to it.
 */
export class PitchSmoother {
  private window: number[] = [];
  private ema: number | null = null;
  private silent = 0;

  constructor(private readonly size = 5, private readonly alpha = 0.35, private readonly silenceFrames = 4) {}

  /** Feed one reading (null = no pitch). Returns the smoothed frequency, or null when silent. */
  push(frequency: number | null): number | null {
    if (frequency === null) {
      if (++this.silent >= this.silenceFrames) this.reset();
      return this.ema === null ? null : midiToFreq(this.ema);
    }
    this.silent = 0;
    const m = freqToMidiFloat(frequency);
    this.window.push(m);
    if (this.window.length > this.size) this.window.shift();
    const med = [...this.window].sort((a, b) => a - b)[Math.floor(this.window.length / 2)];
    // A reading far from the median (an octave error) is replaced by the median
    const value = Math.abs(m - med) > 1 ? med : m;
    if (this.ema === null || Math.abs(med - this.ema) > 1) this.ema = med;
    else this.ema = this.ema + this.alpha * (value - this.ema);
    return midiToFreq(this.ema);
  }

  reset() {
    this.window = [];
    this.ema = null;
    this.silent = 0;
  }
}

export interface PitchFrame {
  /** performance.now() in ms */
  time: number;
  /** Smoothed frequency, or null when silent or unpitched */
  frequency: number | null;
  /** Unsmoothed YIN frequency for this frame */
  raw: number | null;
  rms: number;
  clarity: number;
}

export interface FrameAnalyzerOptions extends YinOptions {
  /** RMS below this is treated as silence (noise gate) */
  noiseGate?: number;
}

/** Turns raw sample blocks into smoothed frames. Shared by the mic and the simulator. */
export class FrameAnalyzer {
  readonly smoother = new PitchSmoother();
  constructor(public opts: FrameAnalyzerOptions = {}) {}

  analyze(buf: Float32Array, sampleRate: number, time: number): PitchFrame {
    const level = rms(buf);
    const gate = this.opts.noiseGate ?? 0.012;
    const res = level >= gate ? detectPitchYin(buf, sampleRate, this.opts) : null;
    const frequency = this.smoother.push(res ? res.frequency : null);
    return { time, frequency, raw: res?.frequency ?? null, rms: level, clarity: res?.clarity ?? 0 };
  }
}

/** A harmonic test tone, as a voice-like signal for the mic-free simulator and tests. */
export function synthVoiceBlock(frequency: number, sampleRate: number, length = 2048, phase = 0, amplitude = 0.3): Float32Array {
  const out = new Float32Array(length);
  const harmonics: [number, number][] = [[1, 1], [2, 0.5], [3, 0.25], [4, 0.12]];
  for (let i = 0; i < length; i++) {
    const t = (i + phase) / sampleRate;
    let s = 0;
    for (const [n, a] of harmonics) s += a * Math.sin(2 * Math.PI * frequency * n * t);
    out[i] = (s / 1.87) * amplitude;
  }
  return out;
}

export type MicStatus = 'idle' | 'requesting' | 'listening' | 'denied' | 'unsupported' | 'error';

/** Microphone → AnalyserNode → YIN, once per animation frame. */
export class MicPitchDetector {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private analyser: AnalyserNode | null = null;
  private raf = 0;
  private buf = new Float32Array(2048);
  readonly analyzer: FrameAnalyzer;

  constructor(opts: FrameAnalyzerOptions = {}) {
    this.analyzer = new FrameAnalyzer(opts);
  }

  static supported(): boolean {
    return typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof AudioContext !== 'undefined';
  }

  /** Ask for the microphone and start emitting frames. Throws on denial. */
  async start(onFrame: (f: PitchFrame) => void): Promise<void> {
    this.stop();
    if (!MicPitchDetector.supported()) throw new Error('unsupported');
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
    });
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.buf = new Float32Array(this.analyser.fftSize);
    src.connect(this.analyser);
    this.analyzer.smoother.reset();
    const loop = () => {
      if (!this.analyser || !this.ctx) return;
      this.analyser.getFloatTimeDomainData(this.buf);
      onFrame(this.analyzer.analyze(this.buf, this.ctx.sampleRate, performance.now()));
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  get active(): boolean {
    return this.stream !== null;
  }

  /** Stop the loop, the microphone tracks and the audio context. */
  stop() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.analyser?.disconnect();
    this.analyser = null;
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx && ctx.state !== 'closed') void ctx.close();
  }
}
