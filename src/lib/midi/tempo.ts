/**
 * Tempo estimate from note onsets, for recordings that carry no tempo. It
 * looks for the sixteenth-note grid the onsets line up with best. It is an
 * estimate: half or double the real tempo fits the same grid, so the user can
 * correct the number.
 */
export interface Onset {
  time: number;
  weight: number;
}

export interface TempoEstimate {
  bpm: number;
  /** Seconds at which a beat falls */
  beatPhase: number;
  /** How well the onsets sit on the grid, 0..1. Low for free (rubato) playing. */
  confidence: number;
}

const MIN_BPM = 50;
const MAX_BPM = 190;
const WINDOW_SEC = 10;

/** Phase coherence of the onsets with a period: 1 when they are all multiples of it. */
function coherence(onsets: Onset[], period: number): { r: number; phase: number } {
  let x = 0;
  let y = 0;
  let w = 0;
  for (const o of onsets) {
    const a = (2 * Math.PI * o.time) / period;
    x += o.weight * Math.cos(a);
    y += o.weight * Math.sin(a);
    w += o.weight;
  }
  if (w === 0) return { r: 0, phase: 0 };
  const phase = (Math.atan2(y, x) / (2 * Math.PI)) * period;
  return { r: Math.hypot(x, y) / w, phase: phase < 0 ? phase + period : phase };
}

/** Phase and fit of the beat grid for a known tempo. */
export function fitBeats(onsets: Onset[], bpm: number): TempoEstimate {
  const beat = 60 / bpm;
  const six = coherence(onsets, beat / 4);
  // Which of the four sixteenths is the beat: the one carrying the most weight
  const totals = [0, 0, 0, 0];
  for (const o of onsets) {
    const k = Math.round((o.time - six.phase) / (beat / 4));
    totals[((k % 4) + 4) % 4] += o.weight;
  }
  const best = totals.indexOf(Math.max(...totals));
  return { bpm, beatPhase: six.phase + (best * beat) / 4, confidence: six.r };
}

export function estimateTempo(onsets: Onset[]): TempoEstimate {
  if (onsets.length < 8) return { ...fitBeats(onsets, 100), confidence: 0 };

  // Short windows tolerate a player who speeds up or slows down a little
  const windows = new Map<number, Onset[]>();
  for (const o of onsets) {
    const k = Math.floor(o.time / WINDOW_SEC);
    windows.set(k, [...(windows.get(k) ?? []), o]);
  }
  const groups = [...windows.values()].filter((g) => g.length >= 4).slice(0, 30);
  if (!groups.length) groups.push(onsets);

  let best = { bpm: 100, score: -1 };
  for (let bpm = MIN_BPM; bpm <= MAX_BPM; bpm += 0.25) {
    const beat = 60 / bpm;
    let s = 0;
    for (const g of groups) s += coherence(g, beat / 4).r + 0.6 * coherence(g, beat / 2).r + 0.5 * coherence(g, beat).r;
    // Prefer moderate tempos between equally good multiples
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 105) / 0.9) ** 2);
    const score = (s / groups.length) * prior;
    if (score > best.score) best = { bpm, score };
  }

  // Refine against the whole song, where a tiny error in tempo adds up
  let refined = { bpm: best.bpm, r: -1 };
  for (let bpm = best.bpm - 0.5; bpm <= best.bpm + 0.5; bpm += 0.01) {
    const { r } = coherence(onsets, 15 / bpm);
    if (r > refined.r) refined = { bpm, r };
  }
  return fitBeats(onsets, refined.bpm);
}
