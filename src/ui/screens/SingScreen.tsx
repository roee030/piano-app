/**
 * "Play & Sing": pick a target note (on-screen piano, computer keys, a MIDI
 * keyboard, or an acoustic piano through the microphone), hear it, then sing
 * it back. A tuner meter, a rolling pitch graph and a sustain-lock ring show
 * how close the voice is.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Piano } from '../piano/Piano';
import { synth } from '../../lib/audio/synth';
import { FrameAnalyzer, MicPitchDetector, MicStatus, PitchFrame, synthVoiceBlock } from '../../lib/audio/pitchDetector';
import { SteadyPitchLock, TrainerSnapshot, VocalTrainer } from '../../lib/audio/vocalTrainer';
import { centsFromTarget, freqToMidiFloat, midiToFreq } from '../../lib/audio/pitchMath';
import { NoteInput, QWERTY_HINT, useWebMidi } from '../../lib/midi/useWebMidi';
import { KEY_OPTIONS, keyName, scalePitches } from '../../core/music/keys';
import { midiToName, pitchToMidi } from '../../core/music/pitch';
import type { KeySpec } from '../../core/music/keys';

const GRAPH_SECONDS = 5;
const REF_TONE_SEC = 1.1;
const NOTE_RANGE = Array.from({ length: 49 }, (_, i) => 36 + i); // C2..C6

interface HistoryPoint {
  t: number;
  /** Sung pitch as fractional MIDI, folded to the target octave when octave-agnostic */
  m: number | null;
}

function Meter({ snap }: { snap: TrainerSnapshot }) {
  const c = snap.cents === null ? 0 : Math.max(-50, Math.min(50, snap.cents));
  const angle = (c / 50) * 60; // ±50¢ maps to ±60°
  const label =
    snap.target === null ? 'Pick a note' :
    snap.zone === 'silent' ? 'Sing the note' :
    snap.zone === 'spot' ? 'Spot on' :
    snap.zone === 'close' ? (snap.direction === 'flat' ? 'Slightly flat ↑' : 'Slightly sharp ↓') :
    snap.direction === 'flat' ? 'Off pitch: too low ↑' : 'Off pitch: too high ↓';
  // Arc from -60° to +60° around (120, 120), radius 96
  const arc = (from: number, to: number) => {
    const p = (deg: number) => [120 + 96 * Math.sin((deg * Math.PI) / 180), 120 - 96 * Math.cos((deg * Math.PI) / 180)];
    const [x1, y1] = p(from);
    const [x2, y2] = p(to);
    return `M ${x1} ${y1} A 96 96 0 0 1 ${x2} ${y2}`;
  };
  const deg = (cents: number) => (cents / 50) * 60;
  return (
    <div className={`meter zone-${snap.target === null ? 'silent' : snap.zone}`}>
      <svg viewBox="0 0 240 140" role="img" aria-label={`Tuner: ${snap.cents === null ? 'no pitch' : `${Math.round(snap.cents)} cents`}`}>
        <path d={arc(-60, deg(-35))} className="arc off" />
        <path d={arc(deg(-35), deg(-15))} className="arc close" />
        <path d={arc(deg(-15), deg(15))} className="arc spot" />
        <path d={arc(deg(15), deg(35))} className="arc close" />
        <path d={arc(deg(35), 60)} className="arc off" />
        {[-50, -25, 0, 25, 50].map((v) => {
          const r = (deg(v) * Math.PI) / 180;
          return <text key={v} x={120 + 74 * Math.sin(r)} y={124 - 74 * Math.cos(r)} className="tick">{v > 0 ? `+${v}` : v}</text>;
        })}
        <g className="needle" style={{ transform: `rotate(${snap.zone === 'silent' ? 0 : angle}deg)`, opacity: snap.zone === 'silent' ? 0.25 : 1 }}>
          <line x1="120" y1="120" x2="120" y2="30" />
          <circle cx="120" cy="120" r="6" />
        </g>
      </svg>
      <div className="meter-read">
        <div className="meter-cents mono">{snap.cents === null || snap.target === null ? '—' : `${snap.cents > 0 ? '+' : ''}${Math.round(snap.cents)}¢`}</div>
        <div className="meter-label">{label}</div>
        <div className="muted" style={{ fontSize: 12 }}>{snap.reading ? `You: ${snap.reading.name} (${snap.reading.frequency.toFixed(1)} Hz)` : ' '}</div>
      </div>
    </div>
  );
}

function LockRing({ snap }: { snap: TrainerSnapshot }) {
  const r = 70;
  const len = 2 * Math.PI * r;
  return (
    <div className={`lock-ring ${snap.done ? 'done' : ''}`}>
      <svg viewBox="0 0 180 180" aria-hidden>
        <circle cx="90" cy="90" r={r} className="bg" />
        <circle cx="90" cy="90" r={r} className="fg" style={{ strokeDasharray: len, strokeDashoffset: len * (1 - snap.lock) }} />
      </svg>
      <div className="lock-center">
        <div className="lock-note display">{snap.target === null ? '?' : midiToName(snap.target)}</div>
        <div className="muted" style={{ fontSize: 12 }}>{snap.done ? 'Got it!' : snap.target === null ? 'No target' : 'Hold it in tune'}</div>
      </div>
    </div>
  );
}

function PitchGraph({ history, target, octaveAgnostic }: { history: React.MutableRefObject<HistoryPoint[]>; target: number | null; octaveAgnostic: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      const cv = ref.current;
      if (cv) {
        const dpr = window.devicePixelRatio || 1;
        const w = cv.clientWidth;
        const h = cv.clientHeight;
        if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
          cv.width = Math.round(w * dpr);
          cv.height = Math.round(h * dpr);
        }
        const ctx = cv.getContext('2d')!;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        const css = getComputedStyle(cv);
        const col = (v: string) => css.getPropertyValue(v).trim() || '#888';
        const now = performance.now();
        const center = target ?? 60;
        const span = 2.5; // semitones above and below the target
        const y = (m: number) => h / 2 - ((m - center) / span) * (h / 2);
        // Tolerance bands
        ctx.fillStyle = col('--corrected') + '22';
        ctx.fillRect(0, y(center + 0.35), w, y(center - 0.35) - y(center + 0.35));
        ctx.fillStyle = col('--correct') + '33';
        ctx.fillRect(0, y(center + 0.15), w, y(center - 0.15) - y(center + 0.15));
        // Semitone grid with names
        ctx.font = '11px ' + col('--font-mono');
        for (let m = Math.ceil(center - span); m <= center + span; m++) {
          ctx.strokeStyle = col('--border');
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(0, y(m));
          ctx.lineTo(w, y(m));
          ctx.stroke();
          ctx.fillStyle = col('--muted');
          ctx.fillText(midiToName(m), 6, y(m) - 3);
        }
        if (target !== null) {
          ctx.strokeStyle = col('--accent');
          ctx.lineWidth = 2;
          ctx.setLineDash([6, 5]);
          ctx.beginPath();
          ctx.moveTo(0, y(center));
          ctx.lineTo(w, y(center));
          ctx.stroke();
          ctx.setLineDash([]);
        }
        // The voice
        const pts = history.current.filter((p) => now - p.t <= GRAPH_SECONDS * 1000);
        ctx.lineWidth = 3;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        let prev: { x: number; y: number; m: number } | null = null;
        for (const p of pts) {
          if (p.m === null) {
            prev = null;
            continue;
          }
          const x = w - ((now - p.t) / (GRAPH_SECONDS * 1000)) * w;
          const pt = { x, y: Math.max(-4, Math.min(h + 4, y(p.m))), m: p.m };
          if (prev) {
            const cents = Math.abs(p.m - center) * 100;
            ctx.strokeStyle = target === null ? col('--text-2') : cents <= 15 ? col('--correct') : cents <= 35 ? col('--corrected') : col('--wrong');
            ctx.beginPath();
            ctx.moveTo(prev.x, prev.y);
            ctx.lineTo(pt.x, pt.y);
            ctx.stroke();
          }
          prev = pt;
        }
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [history, target, octaveAgnostic]);
  return <canvas ref={ref} className="pitch-graph" aria-label="Your pitch over the last 5 seconds" />;
}

type Source = 'mic' | 'sim' | 'off';

export function SingScreen() {
  const trainer = useRef(new VocalTrainer());
  const [snap, setSnap] = useState<TrainerSnapshot>(() => trainer.current.getSnapshot());
  const [target, setTargetState] = useState<number | null>(null);
  const [octaveAgnostic, setOctaveAgnostic] = useState(true);
  const [autoAdvance, setAutoAdvance] = useState(true);
  const [key, setKey] = useState<KeySpec>({ fifths: 0, mode: 'major' });
  const [low, setLow] = useState(55); // G3
  const [high, setHigh] = useState(72); // C5
  const [listenPiano, setListenPiano] = useState(false);
  const [pianoLock, setPianoLock] = useState<{ progress: number; candidate: number | null }>({ progress: 0, candidate: null });
  const [source, setSource] = useState<Source>('off');
  const [micStatus, setMicStatus] = useState<MicStatus>(MicPitchDetector.supported() ? 'idle' : 'unsupported');
  const [sim, setSim] = useState({ voice: false, cents: 0, octave: 0, note: null as number | null, vibrato: true });
  const history = useRef<HistoryPoint[]>([]);
  const detector = useRef<MicPitchDetector | null>(null);
  const steady = useRef(new SteadyPitchLock());
  /** Ignore the microphone until this time (our own reference tone is playing) */
  const blockUntil = useRef(0);
  /** ...and until the pitch has gone silent once (a piano note still ringing) */
  const needSilence = useRef(false);
  const advanceTimer = useRef(0);
  const settingsRef = useRef({ octaveAgnostic, listenPiano, autoAdvance, key, low, high });
  settingsRef.current = { octaveAgnostic, listenPiano, autoAdvance, key, low, high };

  useEffect(() => {
    trainer.current.settings.octaveAgnostic = octaveAgnostic;
  }, [octaveAgnostic]);

  const playRef = useCallback((midi: number) => {
    synth.playNote(midi, REF_TONE_SEC, 90);
    blockUntil.current = performance.now() + REF_TONE_SEC * 1000 + 250;
  }, []);

  const setTarget = useCallback((midi: number | null, play = true) => {
    window.clearTimeout(advanceTimer.current);
    trainer.current.setTarget(midi);
    setTargetState(midi);
    setSnap(trainer.current.getSnapshot());
    if (midi !== null && play) playRef(midi);
  }, [playRef]);

  const scaleNotes = useMemo(() => scalePitches(key, 'diatonic', Math.min(low, high), Math.max(low, high)).map(pitchToMidi), [key, low, high]);

  const nextRandom = useCallback(() => {
    const pool = scaleNotes.filter((m) => m !== trainer.current.getTarget());
    if (!pool.length) return;
    setTarget(pool[Math.floor(Math.random() * pool.length)]);
  }, [scaleNotes, setTarget]);
  const nextRef = useRef(nextRandom);
  nextRef.current = nextRandom;

  /** Every pitch frame, from the microphone or the simulator */
  const onFrame = useCallback((f: PitchFrame) => {
    const s = settingsRef.current;
    if (s.listenPiano) {
      const res = steady.current.update(f);
      setPianoLock({ progress: res.progress, candidate: res.candidate });
      if (res.locked !== null) {
        synth.chime();
        setListenPiano(false);
        steady.current.reset();
        setTarget(res.locked, false);
        needSilence.current = true; // let the piano note die away before scoring the voice
        blockUntil.current = performance.now() + 300;
      }
      history.current.push({ t: f.time, m: f.frequency ? freqToMidiFloat(f.frequency) : null });
      if (history.current.length > 600) history.current.splice(0, history.current.length - 600);
      return;
    }
    let frame = f;
    if (f.time < blockUntil.current) frame = { ...f, frequency: null };
    else if (needSilence.current) {
      if (f.frequency === null) needSilence.current = false;
      else frame = { ...f, frequency: null };
    }
    const t = trainer.current.getTarget();
    const m = frame.frequency === null ? null : t !== null && s.octaveAgnostic ? t + centsFromTarget(frame.frequency, t, true) / 100 : freqToMidiFloat(frame.frequency);
    history.current.push({ t: f.time, m });
    if (history.current.length > 600) history.current.splice(0, history.current.length - 600);
    const res = trainer.current.update(frame);
    setSnap(res);
    if (res.justHit) {
      synth.success();
      if (s.autoAdvance) advanceTimer.current = window.setTimeout(() => nextRef.current(), 1100);
    }
  }, [setTarget]);

  // Input: MIDI keyboard, on-screen piano and computer keys all set the target
  const held = useRef(new Set<number>());
  const onNote = useCallback((e: NoteInput) => {
    if (e.type === 'on') {
      synth.unlock();
      held.current.add(e.midi);
      if (e.source === 'midi') {
        // A digital piano sounds by itself: don't score until it's quiet again
        trainer.current.setTarget(e.midi);
        setTargetState(e.midi);
        setSnap(trainer.current.getSnapshot());
        blockUntil.current = performance.now() + 400;
        needSilence.current = true;
      } else {
        setTarget(e.midi);
      }
    } else {
      held.current.delete(e.midi);
    }
  }, [setTarget]);
  const input = useWebMidi(onNote, { qwerty: true });

  // Microphone
  const startMic = async () => {
    synth.unlock();
    setMicStatus('requesting');
    const d = detector.current ?? new MicPitchDetector();
    detector.current = d;
    try {
      await d.start(onFrame);
      setMicStatus('listening');
      setSource('mic');
    } catch (e) {
      const name = e instanceof DOMException ? e.name : '';
      setMicStatus(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : e instanceof Error && e.message === 'unsupported' ? 'unsupported' : 'error');
      setSource('off');
    }
  };
  const stopMic = () => {
    detector.current?.stop();
    setMicStatus(MicPitchDetector.supported() ? 'idle' : 'unsupported');
    setSource('off');
  };

  // Simulator: a synthetic voice through the real analysis pipeline
  const simRef = useRef(sim);
  simRef.current = sim;
  useEffect(() => {
    if (source !== 'sim') return;
    const analyzer = new FrameAnalyzer();
    const sr = 48000;
    let raf = 0;
    let phase = 0;
    const silence: Float32Array = new Float32Array(2048);
    const loop = () => {
      const s = simRef.current;
      const now = performance.now();
      const st = settingsRef.current;
      const base = st.listenPiano ? s.note ?? 60 : s.note ?? trainer.current.getTarget();
      let block: Float32Array = silence;
      if (s.voice && base !== null) {
        const vib = s.vibrato ? 6 * Math.sin(now / 160) : 0;
        const f = midiToFreq(base + s.octave * 12) * 2 ** ((s.cents + vib) / 1200);
        block = synthVoiceBlock(f, sr, 2048, phase);
        phase += 800;
      }
      onFrame(analyzer.analyze(block, sr, now));
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [source, onFrame]);

  // Clean up everything on unmount
  useEffect(() => () => {
    detector.current?.stop();
    window.clearTimeout(advanceTimer.current);
    void synth.dispose();
  }, []);

  const lo = Math.min(...NOTE_RANGE);
  const hi = Math.max(...NOTE_RANGE);
  const expected = useMemo(() => (target === null ? undefined : new Map([[target, ['R' as const]]])), [target]);

  return (
    <div className="page sing" style={{ maxWidth: 1400 }}>
      <div className="page-head">
        <h1>Play &amp; Sing</h1>
        <p>Play a note, then sing it back. Hold it in tune (within ±15 cents) for 1.2 seconds to fill the ring.</p>
      </div>

      {source === 'sim' && <div className="sim-banner">Simulated voice: this is not your microphone. Turn the simulator off to sing.</div>}

      <div className="sing-grid">
        <section className="card card-pad grid sing-main" style={{ gap: 16 }}>
          <div className="sing-top">
            <LockRing snap={snap} />
            <Meter snap={snap} />
          </div>
          <div className="row-wrap">
            <button className="btn" disabled={target === null} onClick={() => target !== null && playRef(target)}>🔊 Replay target note</button>
            <button className="btn" onClick={() => { synth.unlock(); nextRandom(); }}>🎲 Random note</button>
            <label className="check"><input type="checkbox" checked={octaveAgnostic} onChange={(e) => setOctaveAgnostic(e.target.checked)} /> Octave-agnostic matching</label>
            <label className="check"><input type="checkbox" checked={autoAdvance} onChange={(e) => setAutoAdvance(e.target.checked)} /> Next note automatically</label>
          </div>
          <div className="stat-row">
            <div className="stat"><div className="k">Hits</div><div className="v">{snap.hits}</div></div>
            <div className="stat"><div className="k">Streak</div><div className="v" style={{ color: snap.streak ? 'var(--correct)' : undefined }}>{snap.streak}</div></div>
            <div className="stat"><div className="k">Best streak</div><div className="v">{snap.bestStreak}</div></div>
          </div>
        </section>

        <section className="card card-pad grid" style={{ gap: 14 }}>
          <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
            <h2>Your pitch</h2>
            <span className="muted" style={{ fontSize: 12 }}>Last 5 seconds · green ±15¢ · amber ±35¢</span>
          </div>
          <PitchGraph history={history} target={target} octaveAgnostic={octaveAgnostic} />

          <div className="field">
            <label>Microphone</label>
            <div className="row-wrap">
              {source === 'mic' ? (
                <button className="btn" onClick={stopMic}>■ Stop listening</button>
              ) : (
                <button className="btn primary" disabled={micStatus === 'unsupported' || micStatus === 'requesting'} onClick={startMic}>🎤 Start listening</button>
              )}
              <span className="muted" style={{ fontSize: 12.5 }}>
                {micStatus === 'listening' ? 'Listening.' : micStatus === 'requesting' ? 'Waiting for permission…' : micStatus === 'denied' ? 'Microphone access was blocked. Allow it in the address bar, then try again.' : micStatus === 'unsupported' ? 'This browser has no microphone access here (it needs HTTPS).' : micStatus === 'error' ? 'No microphone was found.' : 'Headphones help: the app ignores its own reference tone, but speakers can still leak into the mic.'}
              </span>
            </div>
          </div>

          <div className="field">
            <label className="check"><input type="checkbox" checked={listenPiano} onChange={(e) => { setListenPiano(e.target.checked); steady.current.reset(); setPianoLock({ progress: 0, candidate: null }); }} /> Listen to my piano</label>
            <div className="muted" style={{ fontSize: 12 }}>
              {listenPiano
                ? source === 'off'
                  ? 'Start the microphone (or the simulator), then play one note on your piano.'
                  : pianoLock.candidate !== null
                    ? `Hearing ${midiToName(pianoLock.candidate)}… ${Math.round(pianoLock.progress * 100)}%`
                    : 'Play one note on your acoustic or digital piano. It locks after 0.6 s of steady pitch.'
                : 'Set the target by playing a real piano into the microphone.'}
            </div>
            {listenPiano && <div className="progress-bar"><div style={{ width: `${pianoLock.progress * 100}%` }} /></div>}
          </div>

          <div className="form-grid">
            <div className="field">
              <label>Random notes from</label>
              <select className="input" value={KEY_OPTIONS.findIndex((k) => k.fifths === key.fifths && k.mode === key.mode)} onChange={(e) => setKey(KEY_OPTIONS[Number(e.target.value)])}>
                {KEY_OPTIONS.map((k, i) => <option key={i} value={i}>{keyName(k)}</option>)}
              </select>
            </div>
            <div className="field">
              <label>Vocal range</label>
              <div className="row-wrap" style={{ flexWrap: 'nowrap' }}>
                <select className="input" value={low} onChange={(e) => setLow(Number(e.target.value))}>{NOTE_RANGE.map((m) => <option key={m} value={m}>{midiToName(m)}</option>)}</select>
                <span className="muted">to</span>
                <select className="input" value={high} onChange={(e) => setHigh(Number(e.target.value))}>{NOTE_RANGE.map((m) => <option key={m} value={m}>{midiToName(m)}</option>)}</select>
              </div>
            </div>
          </div>

          <details className="sim-panel" open={source === 'sim'}>
            <summary>Mic-free simulator (for testing without a microphone)</summary>
            <div className="grid" style={{ gap: 10, marginTop: 10 }}>
              <label className="check"><input type="checkbox" checked={source === 'sim'} onChange={(e) => { if (e.target.checked) { detector.current?.stop(); setMicStatus(MicPitchDetector.supported() ? 'idle' : 'unsupported'); synth.unlock(); setSource('sim'); } else setSource('off'); }} /> Use the simulator instead of the microphone</label>
              <div className="row-wrap">
                <button className={`btn ${sim.voice ? 'primary' : ''}`} disabled={source !== 'sim'} onClick={() => setSim((s) => ({ ...s, voice: !s.voice }))}>{sim.voice ? '■ Stop singing' : '▶ Sing'}</button>
                <label className="check"><input type="checkbox" checked={sim.vibrato} onChange={(e) => setSim((s) => ({ ...s, vibrato: e.target.checked }))} /> Vibrato</label>
                <select className="input" style={{ width: 'auto' }} value={sim.octave} onChange={(e) => setSim((s) => ({ ...s, octave: Number(e.target.value) }))}>
                  <option value={-1}>An octave lower</option>
                  <option value={0}>Same octave</option>
                  <option value={1}>An octave higher</option>
                </select>
                <select className="input" style={{ width: 'auto' }} value={sim.note ?? ''} onChange={(e) => setSim((s) => ({ ...s, note: e.target.value === '' ? null : Number(e.target.value) }))}>
                  <option value="">Sing the target</option>
                  {NOTE_RANGE.map((m) => <option key={m} value={m}>Sing {midiToName(m)}</option>)}
                </select>
              </div>
              <label className="sim-cents">
                <span>Detune: <b className="mono">{sim.cents > 0 ? '+' : ''}{sim.cents}¢</b></span>
                <input type="range" min={-100} max={100} value={sim.cents} onChange={(e) => setSim((s) => ({ ...s, cents: Number(e.target.value) }))} />
              </label>
            </div>
          </details>
        </section>
      </div>

      <div className="piano-dock">
        <div className="muted" style={{ fontSize: 12, margin: '0 0 6px' }}>
          Click a key, use your MIDI keyboard{input.connected ? ` (${input.deviceName})` : ''}, or the computer keys ({QWERTY_HINT}, octave {input.octave}).
          {!input.connected && input.supported && input.status === 'idle' && <> <button className="link" onClick={input.connect}>Connect a MIDI keyboard</button></>}
        </div>
        <Piano low={lo} high={hi} held={[...input.activeNotes]} expected={expected} labels="c-only" onPress={input.press} onRelease={input.release} />
      </div>
    </div>
  );
}
