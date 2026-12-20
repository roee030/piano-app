/**
 * Chord Explorer: free play with no song or exercise. Hold keys on a MIDI
 * keyboard, the on-screen piano or the computer keyboard, and the app names
 * the chord or interval at once, with its inversion, the degree of every key,
 * other ways to read it, and scales that fit.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Piano } from '../piano/Piano';
import { synth } from '../../lib/audio/synth';
import { NoteInput, QWERTY_HINT, useWebMidi } from '../../lib/midi/useWebMidi';
import { AccidentalStyle, ChordAnalysis, detectChord } from '../../lib/music/chordDetector';
import { nameToMidi } from '../../core/music/pitch';

const STYLES: [AccidentalStyle, string][] = [['auto', 'Auto'], ['sharp', '♯'], ['flat', '♭']];
const HISTORY = 8;

const pretty = (s: string) => s.replace(/(?<=[A-G])bb/g, '𝄫').replace(/(?<=[A-G])b/g, '♭').replace(/#/g, '♯');

/** The headline: a chord, an interval, one note, or a hint. */
function Reading({ a }: { a: ChordAnalysis | null }) {
  if (!a) return (
    <>
      <div className="chord-symbol muted">—</div>
      <div className="muted">Hold two or more keys.</div>
    </>
  );
  if (a.primary) return (
    <>
      <div className="chord-symbol" aria-live="polite">{pretty(a.primary.symbol)}</div>
      <div className="chord-name">{pretty(a.primary.name)}</div>
      <div className="muted">
        {a.primary.inversion}{a.primary.inversion !== 'Root position' && ` · ${pretty(a.primary.bass)} in the bass`}
        {a.interval && ` · ${a.interval.name}`}
      </div>
    </>
  );
  if (a.interval) return (
    <>
      <div className="chord-symbol" aria-live="polite">{a.interval.shortName}</div>
      <div className="chord-name">{a.interval.name}</div>
      <div className="muted">{a.interval.semitones} semitones</div>
    </>
  );
  if (a.notes.length === 1) return (
    <>
      <div className="chord-symbol" aria-live="polite">{pretty(a.notes[0].name)}</div>
      <div className="muted">A single note. Add another key.</div>
    </>
  );
  return (
    <>
      <div className="chord-symbol muted" aria-live="polite">?</div>
      <div className="muted">Not a chord in the table. Try removing a key.</div>
    </>
  );
}

export function ChordsScreen() {
  const [style, setStyle] = useState<AccidentalStyle>('auto');
  const [latch, setLatch] = useState(true);
  const [latched, setLatched] = useState<Set<number>>(() => new Set());
  const [soundMidi, setSoundMidi] = useState(false);
  const [scaleIdx, setScaleIdx] = useState<number | null>(null);
  const [history, setHistory] = useState<string[]>([]);

  const soundMidiRef = useRef(soundMidi);
  soundMidiRef.current = soundMidi;
  const onNote = useCallback((e: NoteInput) => {
    if (e.source === 'midi' && !soundMidiRef.current) return;
    if (e.type === 'on') {
      synth.unlock();
      synth.noteOn(e.midi, e.velocity);
    } else synth.noteOff(e.midi);
  }, []);
  const input = useWebMidi(onNote, { qwerty: true });
  useEffect(() => () => void synth.dispose(), []);

  const held = useMemo(() => [...new Set([...input.activeNotes, ...latched])].sort((a, b) => a - b), [input.activeNotes, latched]);
  const analysis = useMemo(() => detectChord(held, { accidentalStyle: style }), [held, style]);
  const symbol = analysis?.primary?.symbol ?? null;

  // Recent chords; a chord counts once it has been held for a moment
  useEffect(() => {
    setScaleIdx(null);
    if (!symbol) return;
    const id = window.setTimeout(() => setHistory((h) => (h[0] === symbol ? h : [symbol, ...h.filter((s) => s !== symbol)].slice(0, HISTORY))), 250);
    return () => window.clearTimeout(id);
  }, [symbol]);

  const toggleLatched = (m: number) => {
    synth.unlock();
    setLatched((s) => {
      const next = new Set(s);
      if (next.has(m)) next.delete(m);
      else {
        next.add(m);
        synth.playNote(m, 1.2, 90);
      }
      return next;
    });
  };
  const clear = () => {
    setLatched(new Set());
    synth.allNotesOff();
  };
  const playChord = () => {
    synth.unlock();
    held.forEach((m, i) => synth.playNote(m, 1.6, 85, synth.now + i * 0.04));
  };

  // The keyboard covers C2–C7, widened if a key outside it is held
  const lo = Math.min(nameToMidi('C2'), ...held);
  const hi = Math.max(nameToMidi('C7'), ...held);

  const scale = scaleIdx !== null ? analysis?.suggestedScales[scaleIdx] : undefined;
  const scaleKeys = useMemo(() => {
    if (!scale) return undefined;
    const pcs = new Set(scale.pitchClasses.map((n) => ((nameToMidi(`${n}4`) % 12) + 12) % 12));
    const out = new Set<number>();
    for (let m = lo; m <= hi; m++) if (pcs.has(m % 12)) out.add(m);
    return out;
  }, [scale, lo, hi]);
  const degrees = useMemo(() => new Map(analysis?.notes.map((n) => [n.midi, n.name]) ?? []), [analysis]);

  return (
    <div className="page" style={{ maxWidth: 1400 }}>
      <div className="page-head">
        <h1>Chord Explorer</h1>
        <p>Hold any keys: the chord or interval is named at once, with its inversion and scales that fit. No song, nothing to score.</p>
      </div>

      <div className="chords-grid">
        <section className="card card-pad grid chord-card" style={{ gap: 14 }}>
          <Reading a={analysis} />

          {analysis && analysis.notes.length > 0 && (
            <div className="chips" aria-label="Held keys">
              {analysis.notes.map((n) => (
                <span key={n.midi} className="chip">{pretty(n.name)}{n.degree && <span className="muted"> · {pretty(n.degree)}</span>}</span>
              ))}
            </div>
          )}

          {analysis && analysis.alternatives.length > 0 && (
            <div className="muted" style={{ fontSize: 13 }}>
              Also read as: {analysis.alternatives.slice(0, 4).map((c) => pretty(c.symbol)).join(' · ')}
            </div>
          )}

          {analysis && analysis.suggestedScales.length > 0 && (
            <div className="grid" style={{ gap: 6 }}>
              <div className="eyebrow">Scales that fit</div>
              <div className="lib-list">
                {analysis.suggestedScales.map((s, i) => (
                  <button key={s.name} className="lib-item" style={scaleIdx === i ? { borderColor: 'var(--accent)' } : undefined} onClick={() => setScaleIdx(scaleIdx === i ? null : i)} aria-pressed={scaleIdx === i}>
                    <span className="t">{pretty(analysis.primary!.root)} {s.name}</span>
                    <span className="d">{s.pitchClasses.map(pretty).join(' ')}</span>
                  </button>
                ))}
              </div>
              <div className="muted" style={{ fontSize: 12 }}>Click a scale to light up its keys.</div>
            </div>
          )}
        </section>

        <aside className="grid" style={{ gap: 14, alignContent: 'start' }}>
          <section className="card card-pad grid" style={{ gap: 12 }}>
            <div className="field">
              <label>Accidentals</label>
              <div className="seg" role="group" aria-label="Accidentals">
                {STYLES.map(([s, label]) => <button key={s} className={style === s ? 'active' : ''} onClick={() => setStyle(s)}>{label}</button>)}
              </div>
            </div>
            <label className="check"><input type="checkbox" checked={latch} onChange={(e) => { setLatch(e.target.checked); if (!e.target.checked) setLatched(new Set()); }} /> Clicked keys stay down</label>
            <label className="check" title="A digital piano makes its own sound, so this is off by default"><input type="checkbox" checked={soundMidi} onChange={(e) => setSoundMidi(e.target.checked)} /> Sound my MIDI keyboard</label>
            <div className="row-wrap">
              <button className="btn" disabled={!held.length} onClick={playChord}>▶ Hear it</button>
              <button className="btn" disabled={!latched.size} onClick={clear}>Clear</button>
            </div>
          </section>

          <section className="card card-pad grid" style={{ gap: 8 }}>
            <h2>Recent chords</h2>
            {history.length ? <div className="chips">{history.map((s) => <span key={s} className="chip">{pretty(s)}</span>)}</div> : <div className="muted" style={{ fontSize: 12.5 }}>Chords you play appear here.</div>}
          </section>
        </aside>
      </div>

      <section className="card" style={{ padding: 12 }}>
        <Piano
          low={lo}
          high={hi}
          held={held}
          names={degrees}
          upcoming={scaleKeys}
          labels="c-only"
          onPress={latch ? toggleLatched : input.press}
          onRelease={latch ? undefined : input.release}
        />
        <div className="muted" style={{ fontSize: 12, padding: '10px 4px 0' }}>
          Input: {input.connected ? `MIDI keyboard (${input.deviceName})` : input.supported ? 'no MIDI keyboard connected' : 'Web MIDI is not available in this browser'}
          {!input.connected && input.supported && input.status === 'idle' && <> · <button className="link" onClick={input.connect}>Connect</button></>}
          {' '}· click the keys, or use the computer keys ({QWERTY_HINT}, octave {input.octave}).
        </div>
      </section>
    </div>
  );
}
