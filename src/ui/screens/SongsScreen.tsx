/**
 * "Wait-For-Me" duet: load a MIDI file (or a starter song), choose which hand
 * you play, and the app plays the rest. Notes fall toward the keyboard; the
 * song stops at each of your notes until you play them.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Piano } from '../piano/Piano';
import { AudioImport } from '../songs/AudioImport';
import { synth } from '../../lib/audio/synth';
import { assignHands, defaultAssignment, HandAssignment, HandNote, MIDI_FILE_PATTERN, MidiParseError, parseMidi, Song, TrackRole } from '../../lib/midi/midiParser';
import { STARTER_SONGS } from '../../lib/midi/starterSongs';
import { DuetEngine, DuetEvent, DuetSnapshot, DuetSummary, PracticeRole } from '../../lib/midi/duetEngine';
import { NoteInput, QWERTY_HINT, useWebMidi } from '../../lib/midi/useWebMidi';
import { isBlackKey, midiToName } from '../../core/music/pitch';
import { fmtPct } from '../hooks';
import type { Hand } from '../../core/model/types';

const TEMPOS = [0.5, 0.75, 1, 1.25];
const LOOKAHEAD_SEC = 3; // real seconds of notes visible above the keyboard
const SPLIT_OPTIONS = Array.from({ length: 37 }, (_, i) => 42 + i); // F#2..F#5

/** Synthesia-style lane: notes fall onto the keyboard below, aligned key for key. */
function NoteLane({ engine, lo, hi, song }: { engine: DuetEngine; lo: number; hi: number; song: Song }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let raf = 0;
    const whites: number[] = [];
    for (let m = lo; m <= hi; m++) if (!isBlackKey(m)) whites.push(m);
    const whiteIndex = new Map(whites.map((m, i) => [m, i]));
    // Which step each note belongs to, for colouring played and skipped notes
    const stepOf = new Map<number, number>();
    engine.steps.forEach((s) => s.noteIndexes.forEach((i) => stepOf.set(i, s.index)));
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
        const snap = engine.getSnapshot();
        const now = engine.songTimeAt(performance.now());
        const windowSec = LOOKAHEAD_SEC * snap.options.tempo;
        const y = (t: number) => h - ((t - now) / windowSec) * h;
        const ww = w / whites.length;
        const keyX = (m: number) => {
          if (!isBlackKey(m)) return { x: whiteIndex.get(m)! * ww, width: ww };
          const left = whiteIndex.get(m - 1)!;
          return { x: (left + 1) * ww - ww * 0.3, width: ww * 0.6 };
        };

        // Black-key columns, bar lines and the loop
        ctx.fillStyle = col('--surface-2');
        for (let m = lo; m <= hi; m++) if (isBlackKey(m)) { const k = keyX(m); ctx.fillRect(k.x, 0, k.width, h); }
        if (snap.loop) {
          ctx.fillStyle = col('--accent') + '1a';
          ctx.fillRect(0, y(snap.loop.end), w, y(snap.loop.start) - y(snap.loop.end));
        }
        ctx.font = '10px ' + col('--font-mono');
        song.bars.forEach((t, i) => {
          const yy = y(t);
          if (yy < -2 || yy > h + 2) return;
          ctx.strokeStyle = col('--border-strong');
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(0, yy);
          ctx.lineTo(w, yy);
          ctx.stroke();
          ctx.fillStyle = col('--muted');
          ctx.fillText(String(i + 1), 4, yy - 3);
        });

        // Notes
        const role = snap.options.role;
        engine.notes.forEach((n: HandNote, i) => {
          const top = y(n.time + n.duration);
          const bottom = y(n.time);
          if (bottom < 0 || top > h + 40) return;
          const k = keyX(n.midi);
          if (!k || Number.isNaN(k.x)) return;
          const mine = role === 'both' || n.hand === role;
          const s = stepOf.get(i);
          const status = s === undefined ? null : snap.steps[s].status;
          const hand = n.hand === 'L' ? col('--hand-l') : col('--hand-r');
          const r = Math.min(5, k.width / 3);
          ctx.beginPath();
          ctx.roundRect(k.x + 1.5, top, k.width - 3, Math.max(6, bottom - top - 1), r);
          if (!mine) {
            ctx.fillStyle = hand + '30';
            ctx.fill();
            ctx.strokeStyle = hand + '90';
            ctx.lineWidth = 1;
            ctx.stroke();
          } else {
            ctx.fillStyle = status === 'done' ? col('--correct') : status === 'skipped' ? col('--muted') : hand;
            ctx.globalAlpha = status && status !== 'pending' ? 0.55 : 1;
            ctx.fill();
            ctx.globalAlpha = 1;
            if (snap.current && s === snap.current.index && snap.state === 'waiting') {
              ctx.strokeStyle = '#fff';
              ctx.lineWidth = 2;
              ctx.stroke();
            }
          }
        });

        // Hit line
        ctx.fillStyle = snap.state === 'waiting' ? col('--corrected') : col('--accent');
        ctx.fillRect(0, h - 3, w, 3);
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [engine, lo, hi, song]);
  return <canvas ref={ref} className="note-lane" aria-label="Falling notes" />;
}

function SummaryCard({ summary, onAgain, onClose }: { summary: DuetSummary; onAgain: () => void; onClose: () => void }) {
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal card card-pad grid" style={{ gap: 16, width: 'min(560px, calc(100vw - 40px))' }}>
        <div className="eyebrow">Song complete</div>
        <div className="stat-row">
          <div className="stat"><div className="k">Accuracy</div><div className="v">{fmtPct(summary.accuracy)}</div></div>
          <div className="stat"><div className="k">Mistakes</div><div className="v" style={{ color: summary.mistakes ? 'var(--wrong)' : 'var(--correct)' }}>{summary.mistakes}</div></div>
          <div className="stat"><div className="k">Avg reaction</div><div className="v">{summary.avgReactionMs === null ? '—' : `${(summary.avgReactionMs / 1000).toFixed(2)} s`}</div></div>
        </div>
        <div className="muted" style={{ fontSize: 13 }}>
          {summary.completed} of {summary.steps} notes or chords played, {summary.clean} without a mistake. {summary.onTime} were played before the song had to wait for you{summary.skipped ? `; ${summary.skipped} skipped` : ''}.
          {' '}Accuracy counts the notes and chords you played without a wrong key first; reaction time is measured from when the song stopped to wait.
        </div>
        <div className="row-wrap" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" onClick={onClose}>Close</button>
          <button className="btn primary" onClick={onAgain}>↻ Play again</button>
        </div>
      </div>
    </div>
  );
}

export function SongsScreen() {
  const [song, setSong] = useState<Song | null>(null);
  const [assignment, setAssignment] = useState<HandAssignment | null>(null);
  const [role, setRole] = useState<PracticeRole>('R');
  const [tempo, setTempo] = useState(1);
  const [metronome, setMetronome] = useState(false);
  const [soundMidi, setSoundMidi] = useState(false);
  const [loopOn, setLoopOn] = useState(false);
  const [loopBars, setLoopBars] = useState<[number, number]>([1, 2]);
  const [error, setError] = useState<string | null>(null);
  const [importTab, setImportTab] = useState<'midi' | 'audio'>('midi');
  const [dragging, setDragging] = useState(false);
  const [summary, setSummary] = useState<DuetSummary | null>(null);
  const [flash, setFlash] = useState<Map<number, number>>(() => new Map());
  const [, setVersion] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback((s: Song) => {
    setSong(s);
    setAssignment(defaultAssignment(s));
    setError(null);
    setSummary(null);
    setLoopOn(false);
    setLoopBars([1, Math.min(2, s.bars.length)]);
  }, []);

  useEffect(() => {
    if (!song) load(STARTER_SONGS[0].load());
  }, [song, load]);

  const openFile = async (file: File | undefined) => {
    if (!file) return;
    if (!MIDI_FILE_PATTERN.test(file.name)) {
      setError(`"${file.name}" isn't a .mid or .midi file.`);
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setError('That file is too large for a MIDI song (over 5 MB).');
      return;
    }
    try {
      load(parseMidi(await file.arrayBuffer(), file.name, 'upload'));
    } catch (e) {
      setError(e instanceof MidiParseError ? e.message : `Couldn't read "${file.name}".`);
    }
  };

  const notes = useMemo(() => (song && assignment ? assignHands(song, assignment) : []), [song, assignment]);

  // A new engine whenever the song or the hand split changes
  const engine = useMemo(() => new DuetEngine(notes, song?.beats ?? [], { role, tempo, metronome }), [notes, song]); // options are applied by the effects below
  useEffect(() => engine.subscribe(() => setVersion((v) => v + 1)), [engine]);
  useEffect(() => engine.setOptions({ role }, performance.now()), [engine, role]);
  useEffect(() => engine.setOptions({ tempo }, performance.now()), [engine, tempo]);
  useEffect(() => engine.setOptions({ metronome }, performance.now()), [engine, metronome]);
  useEffect(() => {
    if (!song) return;
    const [a, b] = loopBars;
    const start = song.bars[Math.max(0, Math.min(a, b) - 1)] ?? 0;
    const end = song.bars[Math.max(a, b)] ?? song.durationSec;
    engine.setLoop(loopOn ? { start, end } : null, performance.now());
  }, [engine, song, loopOn, loopBars]);

  const handleEvents = useCallback((events: DuetEvent[]) => {
    for (const ev of events) {
      if (ev.type === 'appNote') synth.playNote(ev.midi, ev.durationSec, ev.velocity);
      else if (ev.type === 'click') synth.click(ev.downbeat);
      else if (ev.type === 'wrong') setFlash((f) => new Map(f).set(ev.midi, performance.now()));
      else if (ev.type === 'finished') setSummary(ev.summary);
    }
  }, []);

  // The clock
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      handleEvents(engine.tick(performance.now()));
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      synth.allNotesOff();
    };
  }, [engine, handleEvents]);

  // Clear red flashes after their animation
  useEffect(() => {
    if (!flash.size) return;
    const id = window.setTimeout(() => setFlash((f) => new Map([...f].filter(([, t]) => performance.now() - t < 450))), 500);
    return () => window.clearTimeout(id);
  }, [flash]);

  const soundMidiRef = useRef(soundMidi);
  soundMidiRef.current = soundMidi;
  const onNote = useCallback((e: NoteInput) => {
    const now = performance.now();
    if (e.type === 'on') {
      synth.unlock();
      if (e.source !== 'midi' || soundMidiRef.current) synth.noteOn(e.midi, e.velocity);
      handleEvents(engine.noteOn(e.midi, now));
    } else {
      if (e.source !== 'midi' || soundMidiRef.current) synth.noteOff(e.midi);
      engine.noteOff(e.midi, now);
    }
  }, [engine, handleEvents]);
  const input = useWebMidi(onNote, { qwerty: true });

  // A device that disconnects can leave keys "down"
  useEffect(() => {
    if (!input.connected) engine.releaseAll();
  }, [input.connected, engine]);

  useEffect(() => () => void synth.dispose(), []);

  const snap: DuetSnapshot = engine.getSnapshot();
  const playing = snap.state === 'playing' || snap.state === 'waiting';
  const toggle = () => {
    synth.unlock();
    const now = performance.now();
    if (playing) engine.pause(now);
    else if (snap.state === 'paused') engine.resume(now);
    else {
      setSummary(null);
      engine.start(now);
    }
  };

  // Space plays and pauses
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat) return;
      const t = e.target as HTMLElement;
      if (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(t.tagName)) return;
      e.preventDefault();
      toggleRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Keyboard range: the song's notes, at least two octaves, whole white keys
  const [lo, hi] = useMemo(() => {
    if (!notes.length) return [48, 84];
    let a = Math.min(...notes.map((n) => n.midi)) - 2;
    let b = Math.max(...notes.map((n) => n.midi)) + 2;
    while (b - a < 24) { a--; b++; }
    while (isBlackKey(a)) a--;
    while (isBlackKey(b)) b++;
    return [Math.max(21, a), Math.min(108, b)];
  }, [notes]);

  const current = snap.current;
  const expected = useMemo(() => {
    const m = new Map<number, Hand[]>();
    if (current && snap.state !== 'finished') for (const k of current.notes) m.set(k, current.hands.get(k) ?? ['R']);
    return m;
  }, [current, snap.state]);
  const heldNow = [...input.activeNotes];
  const wrongHeld = new Set(heldNow.filter((m) => !expected.has(m)));
  const lastWrong = snap.wrong[snap.wrong.length - 1];
  const doneCount = snap.steps.filter((s) => s.status !== 'pending').length;

  const status =
    !song ? 'Load a song to begin.' :
    snap.state === 'idle' ? `Press Play (or Space). The app plays the ${role === 'R' ? 'left' : role === 'L' ? 'right' : 'no'} hand; you play the ${role === 'both' ? 'both hands' : role === 'R' ? 'right hand' : 'left hand'}.` :
    snap.state === 'paused' ? 'Paused. Press Play to continue.' :
    snap.state === 'finished' ? 'Finished!' :
    snap.state === 'waiting' && current ? `Your turn: ${current.notes.map((m) => midiToName(m)).join(' ')}${lastWrong && performance.now() - lastWrong.at < 1500 ? ` · that was ${midiToName(lastWrong.midi)}` : ''}` :
    current ? `Coming up: ${current.notes.map((m) => midiToName(m)).join(' ')}` : 'Playing…';

  const pitchedTracks = song?.tracks.filter((t) => !t.isPercussion) ?? [];

  return (
    <div className="page songs" style={{ maxWidth: 1500 }}>
      <div className="page-head">
        <h1>Songs: Wait-For-Me</h1>
        <p>Upload a MIDI file, convert a recording, or pick a starter. The app plays its part, and the song waits for you at every one of your notes.</p>
      </div>

      <div className="songs-grid">
        <aside className="grid" style={{ gap: 14, alignContent: 'start' }}>
          <section className="card card-pad grid" style={{ gap: 14 }}>
            <div className="seg import-tabs" role="group" aria-label="Import from">
              <button className={importTab === 'midi' ? 'active' : ''} onClick={() => setImportTab('midi')}>MIDI file</button>
              <button className={importTab === 'audio' ? 'active' : ''} onClick={() => setImportTab('audio')}>YouTube / Audio → MIDI</button>
            </div>
            {importTab === 'midi' && (
              <div
                className={`dropzone inner ${dragging ? 'over' : ''}`}
                onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => { e.preventDefault(); setDragging(false); void openFile(e.dataTransfer.files[0]); }}
              >
                <div className="display" style={{ fontSize: 18 }}>Drop a .mid file here</div>
                <div className="muted" style={{ fontSize: 12.5 }}>or</div>
                <button className="btn" onClick={() => fileInput.current?.click()}>Choose a file…</button>
                <input ref={fileInput} type="file" accept=".mid,.midi,audio/midi,audio/x-midi" hidden onChange={(e) => { void openFile(e.target.files?.[0]); e.target.value = ''; }} />
                {error && <div className="banner" style={{ marginTop: 8 }}>{error}</div>}
              </div>
            )}
            {/* Stays mounted, so switching tabs doesn't lose a running or finished conversion */}
            <div hidden={importTab !== 'audio'}><AudioImport onSong={load} /></div>
          </section>

          <section className="card card-pad grid" style={{ gap: 8 }}>
            <h2>Starter songs</h2>
            <div className="lib-list">
              {STARTER_SONGS.map((s) => (
                <button key={s.id} className="lib-item" style={song?.name === s.title ? { borderColor: 'var(--accent)' } : undefined} onClick={() => load(s.load())}>
                  <span className="t">{s.title}</span>
                  <span className="d">{s.description}</span>
                </button>
              ))}
            </div>
          </section>

          {song && assignment && (
            <section className="card card-pad grid" style={{ gap: 10 }}>
              <h2>Hands</h2>
              {assignment.kind === 'tracks' ? (
                <>
                  <div className="muted" style={{ fontSize: 12 }}>Choose what each track is.</div>
                  {song.tracks.map((t, i) => (
                    <div key={t.index} className="track-row">
                      <div>
                        <div style={{ fontWeight: 600 }}>{t.name}</div>
                        <div className="muted" style={{ fontSize: 11.5 }}>{t.isPercussion ? 'Drums (always muted)' : `${t.notes.length} notes · ${midiToName(t.low)}–${midiToName(t.high)}${t.instrument ? ` · ${t.instrument}` : ''}`}</div>
                      </div>
                      {!t.isPercussion && (
                        <div className="seg">
                          {(['R', 'L', 'mute'] as TrackRole[]).map((r) => (
                            <button key={r} className={assignment.roles[i] === r ? 'active' : ''} onClick={() => setAssignment({ kind: 'tracks', roles: assignment.roles.map((x, j) => (j === i ? r : x)) })}>{r === 'R' ? 'Right' : r === 'L' ? 'Left' : 'Mute'}</button>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                  {pitchedTracks.length >= 1 && <button className="link" onClick={() => setAssignment({ kind: 'split', splitPoint: 60 })}>Split by pitch instead</button>}
                </>
              ) : (
                <>
                  <div className="muted" style={{ fontSize: 12 }}>{pitchedTracks.length > 1 ? 'All tracks are split by pitch.' : 'This file has one track, so the hands are split by pitch.'}</div>
                  <div className="field">
                    <label>Right hand from</label>
                    <select className="input" value={assignment.splitPoint} onChange={(e) => setAssignment({ kind: 'split', splitPoint: Number(e.target.value) })}>
                      {SPLIT_OPTIONS.map((m) => <option key={m} value={m}>{midiToName(m)}{m === 60 ? ' (middle C)' : ''} and up</option>)}
                    </select>
                  </div>
                  {pitchedTracks.length >= 2 && <button className="link" onClick={() => setAssignment(defaultAssignment(song))}>Assign by track instead</button>}
                </>
              )}
            </section>
          )}
        </aside>

        <section className="card songs-stage">
          <div className="songs-head">
            <div>
              <div className="eyebrow">{song?.source === 'upload' ? 'Your file' : song?.source === 'audio' ? 'Transcribed from audio' : 'Starter song'} · {song ? `${Math.round(song.bpm)} BPM · ${song.timeSignature[0]}/${song.timeSignature[1]} · ${song.bars.length} bars` : ''}</div>
              <div className="display" style={{ fontSize: 22 }}>{song?.name ?? '—'}</div>
            </div>
            <div className="seg" role="group" aria-label="Which hand you play">
              {(['R', 'L', 'both'] as PracticeRole[]).map((r) => (
                <button key={r} className={role === r ? 'active' : ''} onClick={() => { setRole(r); setSummary(null); }}>
                  {r !== 'both' && <span className={`hand-chip ${r.toLowerCase()}`} />} {r === 'R' ? 'Play right hand' : r === 'L' ? 'Play left hand' : 'Play both hands'}
                </button>
              ))}
            </div>
          </div>

          <div className={`duet-status ${snap.state}`}>
            <span className="dot" /> {status}
            <span className="muted" style={{ marginLeft: 'auto' }}>{doneCount} / {snap.steps.length}</span>
          </div>

          {song && <NoteLane engine={engine} lo={lo} hi={hi} song={song} />}
          <Piano low={lo} high={hi} held={heldNow} expected={expected} satisfied={new Set(snap.satisfied)} wrong={wrongHeld} flash={flash} labels="c-only" onPress={input.press} onRelease={input.release} />

          <div className="transport duet-transport">
            <button className="btn primary lg" style={{ minWidth: 110 }} onClick={toggle} disabled={!song}>{playing ? '❚❚ Pause' : snap.state === 'paused' ? '▶ Resume' : '▶ Play'}</button>
            <button className="btn" onClick={() => { setSummary(null); engine.restart(performance.now()); synth.allNotesOff(); }}>↺ Restart</button>
            <button className="btn" disabled={!playing || !current} onClick={() => handleEvents(engine.skip(performance.now()))} title="The app plays this note for you">⏭ Skip note</button>
            <span className="sep" />
            <div className="seg" role="group" aria-label="Tempo">
              {TEMPOS.map((t) => <button key={t} className={tempo === t ? 'active' : ''} onClick={() => setTempo(t)}>{t * 100}%</button>)}
            </div>
            <span className="sep" />
            <label className="check"><input type="checkbox" checked={loopOn} onChange={(e) => setLoopOn(e.target.checked)} /> Loop bars</label>
            <select className="input mini" value={loopBars[0]} onChange={(e) => setLoopBars([Number(e.target.value), Math.max(Number(e.target.value), loopBars[1])])} aria-label="Loop from bar (A)">
              {song?.bars.map((_, i) => <option key={i} value={i + 1}>A: {i + 1}</option>)}
            </select>
            <select className="input mini" value={loopBars[1]} onChange={(e) => setLoopBars([Math.min(loopBars[0], Number(e.target.value)), Number(e.target.value)])} aria-label="Loop to bar (B)">
              {song?.bars.map((_, i) => <option key={i} value={i + 1}>B: {i + 1}</option>)}
            </select>
            <span className="sep" />
            <label className="check"><input type="checkbox" checked={metronome} onChange={(e) => setMetronome(e.target.checked)} /> Metronome</label>
            <label className="check" title="A digital piano makes its own sound, so this is off by default"><input type="checkbox" checked={soundMidi} onChange={(e) => setSoundMidi(e.target.checked)} /> Sound my MIDI keyboard</label>
          </div>
          <div className="muted" style={{ fontSize: 12, padding: '0 16px 14px' }}>
            Input: {input.connected ? `MIDI keyboard (${input.deviceName})` : input.supported ? 'no MIDI keyboard connected' : 'Web MIDI is not available in this browser'}
            {!input.connected && input.supported && input.status === 'idle' && <> · <button className="link" onClick={input.connect}>Connect</button></>}
            {' '}· click the keys, or use the computer keys ({QWERTY_HINT}, octave {input.octave}).
          </div>
        </section>
      </div>

      {summary && <SummaryCard summary={summary} onClose={() => setSummary(null)} onAgain={() => { setSummary(null); engine.restart(performance.now()); engine.start(performance.now()); }} />}
    </div>
  );
}
