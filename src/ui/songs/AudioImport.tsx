/**
 * "YouTube / Audio" import: turns a recording into a song for Wait-For-Me.
 *
 * Two converters: the studio one runs in Python on this computer (stem
 * separation, piano model, beat tracking), and the browser one needs no setup.
 * Either way the detected notes are kept, so changing the timing, pedal or
 * sensitivity rebuilds the song without analysing the recording again.
 */
import { useEffect, useRef, useState } from 'react';
import {
  activationsToSong, AUDIO_ACCEPT, AUDIO_FILE_PATTERN, AudioImportError, decodeAudio, detectNotes, Grid, MAX_AUDIO_BYTES, Sensitivity, TranscribeOptions, Transcription,
} from '../../lib/midi/audioToMidi';
import type { Activations } from '../../lib/midi/noteExtraction';
import type { Song } from '../../lib/midi/midiParser';
import { fetchYouTubeAudio, YOUTUBE_SUPPORTED } from '../../lib/midi/youtubeImport';
import { youtubeVideoId } from '../../lib/midi/youtubeUrl';
import { midiBytes, STUDIO_SUPPORTED, StudioError, studioFromFile, studioFromUrl, studioHealth, StudioProgress, studioRearrange } from '../../lib/midi/studio';
import type { SourceMode, StudioHealth, StudioResult, StudioSettings } from '../../lib/midi/studioTypes';

const LEVELS: Sensitivity[] = ['low', 'medium', 'high'];
const LEVEL_HINT: Record<Sensitivity, string> = {
  low: 'Only the clearest notes. Try this if extra notes appear.',
  medium: 'A good start for most recordings.',
  high: 'Quiet notes too. Try this if notes are missing.',
};
const GRIDS: [Grid, string][] = [[null, 'As played'], [0.25, '1/16'], [0.5, '1/8']];

const MODES: [SourceMode, string, string][] = [
  ['piano_solo', 'Solo Piano / Tutorial', 'Only a piano is playing. The fastest option.'],
  ['full_mix', 'Full Song Mix (With Vocals & Drums)', 'Separates the singer, drums and bass from the other instruments first, then writes down the singer and the instruments.'],
];
const STAGES: Record<string, string> = {
  downloading: 'Downloading from YouTube',
  preparing: 'Preparing the audio',
  downloading_model: 'Downloading the piano model (first time only)',
  separating: 'Separating the singer, drums and bass',
  transcribing: 'Detecting notes and pedal',
  following_voice: 'Following the sung melody',
  finding_beats: 'Finding the beat',
  arranging: 'Aligning rhythm and splitting hands',
};
const snapName = (q: number) => (q === 0 ? 'Off' : q <= 0.5 ? 'Light' : 'Tight');

type Engine = 'studio' | 'browser';
type Input = { file: File } | { url: string };

interface Progress {
  label: string;
  /** 0..1, or null while the length is unknown */
  fraction: number | null;
}

/** Let the browser paint the new progress before a blocking step. */
const paint = () => new Promise((r) => setTimeout(r, 30));

export function AudioImport({ onSong }: { onSong: (song: Song) => void }) {
  const [url, setUrl] = useState('');
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [source, setSource] = useState<{ activations: Activations; name: string } | null>(null);
  const [options, setOptions] = useState<TranscribeOptions>({ sensitivity: 'medium' });
  const [result, setResult] = useState<Transcription | null>(null);
  const [bpmText, setBpmText] = useState('');
  const job = useRef<AbortController | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  /** undefined while checking, null when there is no local server to ask */
  const [health, setHealth] = useState<StudioHealth | null | undefined>(STUDIO_SUPPORTED ? undefined : null);
  const [preferred, setPreferred] = useState<Engine>('studio');
  const [studio, setStudio] = useState<StudioSettings>({ mode: 'piano_solo', quantize: 0.75, bakePedal: true, melody: true });
  const [studioResult, setStudioResult] = useState<StudioResult | null>(null);
  const [rearranging, setRearranging] = useState(false);
  /** What to offer the browser converter after the studio one failed */
  const [retry, setRetry] = useState<Input | null>(null);
  const rearrangeJob = useRef<{ timer: ReturnType<typeof setTimeout>; ctrl: AbortController } | null>(null);
  const engine: Engine = health?.ready && preferred === 'studio' ? 'studio' : 'browser';

  const stopRearranging = () => {
    if (!rearrangeJob.current) return;
    clearTimeout(rearrangeJob.current.timer);
    rearrangeJob.current.ctrl.abort();
    rearrangeJob.current = null;
    setRearranging(false);
  };
  const checkHealth = async () => {
    setHealth(undefined);
    setHealth(await studioHealth());
  };
  useEffect(() => {
    if (STUDIO_SUPPORTED) void checkHealth();
    return () => {
      job.current?.abort();
      stopRearranging();
    };
  }, []);

  const convertStudio = async (input: Input) => {
    job.current?.abort();
    stopRearranging();
    const ctrl = new AbortController();
    job.current = ctrl;
    const onProgress = (p: StudioProgress) => {
      if (!ctrl.signal.aborted) setProgress({ label: STAGES[p.stage] ?? 'Working', fraction: p.progress === null ? null : p.progress / 100 });
    };
    setError(null);
    setRetry(null);
    setProgress({ label: 'url' in input ? STAGES.downloading : STAGES.preparing, fraction: null });
    try {
      const r = 'url' in input
        ? await studioFromUrl(input.url, studio, ctrl.signal, onProgress)
        : await studioFromFile(input.file, studio, ctrl.signal, onProgress);
      if (ctrl.signal.aborted) return;
      setStudioResult(r);
      onSong(r.song);
    } catch (e) {
      if (ctrl.signal.aborted) return;
      setError(e instanceof AudioImportError ? e.message : `The conversion failed: ${e instanceof Error ? e.message : String(e)}`);
      if (e instanceof StudioError && e.canFallBack) setRetry(input);
    } finally {
      if (job.current === ctrl) {
        job.current = null;
        setProgress(null);
      }
    }
  };

  /** Timing and pedal changes reuse the detected notes; wait until the slider rests. */
  const changeStudio = (patch: Partial<StudioSettings>) => {
    const next = { ...studio, ...patch };
    setStudio(next);
    if (!studioResult || patch.mode) return;
    stopRearranging();
    const ctrl = new AbortController();
    setRearranging(true);
    const timer = setTimeout(async () => {
      try {
        const r = await studioRearrange(studioResult.analysis, studioResult.name, next, ctrl.signal);
        if (ctrl.signal.aborted) return;
        setStudioResult(r);
        setError(null);
        onSong(r.song);
      } catch (e) {
        if (!ctrl.signal.aborted) setError(e instanceof AudioImportError ? e.message : "Couldn't apply that setting.");
      } finally {
        if (rearrangeJob.current?.ctrl === ctrl) {
          rearrangeJob.current = null;
          setRearranging(false);
        }
      }
    }, 350);
    rearrangeJob.current = { timer, ctrl };
  };

  const build = (activations: Activations, name: string, opts: TranscribeOptions) => {
    setOptions(opts);
    try {
      const r = activationsToSong(activations, name, opts);
      setResult(r);
      setBpmText(String(Math.round(r.bpm)));
      setError(null);
      onSong(r.song);
    } catch (e) {
      setResult(null);
      setError(e instanceof AudioImportError ? e.message : "Couldn't turn those notes into a song.");
    }
  };

  const convert = async (getAudio: (signal: AbortSignal) => Promise<{ bytes: ArrayBuffer; title: string }>, first: string) => {
    job.current?.abort();
    const ctrl = new AbortController();
    job.current = ctrl;
    const step = (label: string, fraction: number | null) => { if (!ctrl.signal.aborted) setProgress({ label, fraction }); };
    setError(null);
    setRetry(null);
    step(first, null);
    try {
      const { bytes, title } = await getAudio(ctrl.signal);
      step('Decoding audio', 0.02);
      const pcm = await decodeAudio(bytes);
      if (ctrl.signal.aborted) return;
      step('Detecting notes', 0.05);
      const activations = await detectNotes(pcm, (f) => step('Detecting notes', 0.05 + 0.9 * f), ctrl.signal);
      step('Splitting hands', 0.97);
      await paint();
      if (ctrl.signal.aborted) return;
      setSource({ activations, name: title });
      build(activations, title, { sensitivity: options.sensitivity });
    } catch (e) {
      if (!ctrl.signal.aborted) setError(e instanceof AudioImportError ? e.message : `The conversion failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (job.current === ctrl) {
        job.current = null;
        setProgress(null);
      }
    }
  };

  const convertInBrowser = (input: Input) => {
    if ('url' in input) void convert((signal) => fetchYouTubeAudio(input.url, signal), 'Downloading from YouTube');
    else void convert(async () => ({ bytes: await input.file.arrayBuffer(), title: input.file.name.replace(AUDIO_FILE_PATTERN, '') }), 'Decoding audio');
  };
  const start = (input: Input) => (engine === 'studio' ? void convertStudio(input) : convertInBrowser(input));

  const convertFile = (file: File | undefined) => {
    if (!file) return;
    if (!AUDIO_FILE_PATTERN.test(file.name)) return setError(`"${file.name}" isn't a supported audio file. Use .mp3, .wav, .m4a or .ogg.`);
    if (file.size > MAX_AUDIO_BYTES) return setError('That file is too large (over 100 MB).');
    start({ file });
  };

  const convertUrl = () => {
    if (!youtubeVideoId(url)) return setError("That isn't a YouTube video link. Paste one from youtube.com or youtu.be.");
    start({ url });
  };

  const change = (patch: Partial<TranscribeOptions>) => {
    if (source) build(source.activations, source.name, { ...options, ...patch });
    else setOptions({ ...options, ...patch });
  };

  const commitBpm = () => {
    if (!result) return;
    const bpm = Number(bpmText);
    if (bpm === Math.round(result.bpm)) return;
    if (bpm >= 30 && bpm <= 260) change({ bpm });
    else setBpmText(String(Math.round(result.bpm)));
  };

  const save = (midi: Uint8Array, name: string) => {
    const href = URL.createObjectURL(new Blob([midi as BlobPart], { type: 'audio/midi' }));
    const a = document.createElement('a');
    a.href = href;
    a.download = `${name.replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').trim().slice(0, 120) || 'song'}.mid`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(href), 10_000);
  };

  const level = LEVELS.indexOf(options.sensitivity);

  return (
    <div className="grid" style={{ gap: 14 }}>
      {STUDIO_SUPPORTED && (
        <div className="field">
          <label>Converter</label>
          <div className="seg import-tabs" role="group" aria-label="Converter">
            <button className={engine === 'studio' ? 'active' : ''} disabled={!!progress || !health?.ready} onClick={() => setPreferred('studio')}>Studio quality</button>
            <button className={engine === 'browser' ? 'active' : ''} disabled={!!progress} onClick={() => { stopRearranging(); setPreferred('browser'); }}>In browser</button>
          </div>
          {health === undefined && <div className="muted" style={{ fontSize: 12 }}>Checking the studio converter…</div>}
          {health && !health.ready && (
            <details className="sim-panel">
              <summary>Studio quality needs a one-time setup</summary>
              <div className="grid" style={{ gap: 8, marginTop: 8, fontSize: 12.5 }}>
                <div>Missing: {health.missing.join(', ')}.</div>
                <ol style={{ margin: 0, paddingLeft: 18 }}>
                  <li>Install <b>Python 3.10+</b> and <b>ffmpeg</b>.</li>
                  <li>In the app's folder, run <span className="mono">npm run transcribe:setup</span>. It downloads several GB.</li>
                </ol>
                <button className="btn" style={{ justifySelf: 'start' }} onClick={() => void checkHealth()}>Check again</button>
              </div>
            </details>
          )}
        </div>
      )}

      {engine === 'studio' && (
        <div className="field">
          <label htmlFor="source-type">Source type</label>
          <select id="source-type" className="input" value={studio.mode} disabled={!!progress} onChange={(e) => changeStudio({ mode: e.target.value as SourceMode })}>
            {MODES.map(([m, label]) => <option key={m} value={m}>{label}</option>)}
          </select>
          <div className="muted" style={{ fontSize: 12 }}>{MODES.find(([m]) => m === studio.mode)![2]}</div>
        </div>
      )}

      {YOUTUBE_SUPPORTED ? (
        <form className="field" onSubmit={(e) => { e.preventDefault(); convertUrl(); }}>
          <label htmlFor="yt-url">YouTube link</label>
          <input id="yt-url" className="input" type="text" inputMode="url" autoComplete="off" spellCheck={false} placeholder="https://www.youtube.com/watch?v=…" value={url} disabled={!!progress} onChange={(e) => setUrl(e.target.value)} />
          <button className="btn primary" type="submit" disabled={!!progress || !url.trim()}>Convert &amp; Load</button>
          <div className="muted" style={{ fontSize: 12 }}>Tip: Works best with solo piano covers or tutorials. Use videos you have the right to copy.</div>
        </form>
      ) : (
        <div className="muted" style={{ fontSize: 12.5 }}>
          YouTube links need the app running on your own computer (<span className="mono">npm run dev</span>), because this website has no server to download with. Audio files work right here.
        </div>
      )}

      <div
        className={`dropzone inner ${dragging ? 'over' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); if (!progress) convertFile(e.dataTransfer.files[0]); }}
      >
        <div style={{ fontWeight: 600 }}>Drop an audio file here</div>
        <div className="muted" style={{ fontSize: 12 }}>.mp3, .wav, .m4a or .ogg · stays on this device</div>
        <button className="btn" disabled={!!progress} onClick={() => fileInput.current?.click()}>Choose audio…</button>
        <input ref={fileInput} type="file" accept={AUDIO_ACCEPT} hidden onChange={(e) => { convertFile(e.target.files?.[0]); e.target.value = ''; }} />
      </div>

      {progress && (
        <div className="grid" style={{ gap: 6 }} role="status">
          <div className="import-step">
            <span>{progress.label}…</span>
            <span className="muted">{progress.fraction === null ? '' : `${Math.round(progress.fraction * 100)}%`}</span>
          </div>
          <div className={`progress-bar ${progress.fraction === null ? 'busy' : ''}`}><div style={{ width: progress.fraction === null ? '35%' : `${progress.fraction * 100}%` }} /></div>
          <button className="link" style={{ justifySelf: 'start' }} onClick={() => { job.current?.abort(); job.current = null; setProgress(null); }}>Cancel</button>
        </div>
      )}

      {error && (
        <div className="banner" role="alert">
          {error}
          {retry && <button className="link" style={{ display: 'block', marginTop: 6 }} onClick={() => { setPreferred('browser'); convertInBrowser(retry); }}>Convert it in the browser instead</button>}
        </div>
      )}

      {engine === 'studio' && (
        <>
          <div className="field">
            <label htmlFor="rhythm-snap">Rhythm snap (quantize): {snapName(studio.quantize)}{studio.quantize > 0 && ` · ${Math.round(studio.quantize * 100)}%`}</label>
            <input id="rhythm-snap" type="range" min={0} max={100} step={25} value={studio.quantize * 100} disabled={!!progress} aria-valuetext={`${snapName(studio.quantize)}, ${Math.round(studio.quantize * 100)}%`} onChange={(e) => changeStudio({ quantize: Number(e.target.value) / 100 })} />
            <div className="range-labels muted"><span>Off</span><span>Light</span><span>Tight</span></div>
          </div>
          <label className="check">
            <input type="checkbox" checked={studio.bakePedal} disabled={!!progress} onChange={(e) => changeStudio({ bakePedal: e.target.checked })} />
            Bake sustain pedal into note length
          </label>
          {studio.mode === 'full_mix' && (
            <div>
              <label className="check">
                <input type="checkbox" checked={studio.melody} disabled={!!progress} onChange={(e) => changeStudio({ melody: e.target.checked })} />
                Right hand plays the sung melody
              </label>
              <div className="muted" style={{ fontSize: 12 }}>The instruments' upper notes move to a muted track, which you can turn on under Hands.</div>
            </div>
          )}
          {studioResult && (
            <>
              <div className="import-done">
                <span role="status">{rearranging ? 'Updating…' : <><b>{studioResult.info.notes}</b> notes{studioResult.info.melody > 0 && `, ${studioResult.info.melody} of them sung`} · {Math.round(studioResult.info.bpm)} BPM</>}</span>
                <button className="btn" disabled={rearranging} onClick={() => save(midiBytes(studioResult), studioResult.name)}>Save .mid</button>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                {studio.mode === 'full_mix' && studio.melody && !rearranging && studioResult.analysis.melody?.length === 0 && 'No singing was found, so the right hand plays the instruments. '}
                {studioResult.info.transcriber === 'basic-pitch' && "This didn't sound like a piano, so a general-purpose model found the notes. "}
                {!studioResult.info.steady && 'The beat is not steady, so the bars follow the player. '}
                Transcription isn't perfect: use Skip note when a note is wrong.
              </div>
            </>
          )}
        </>
      )}

      {engine === 'browser' && <div className="field">
        <label htmlFor="note-sensitivity">Note sensitivity: {options.sensitivity[0].toUpperCase() + options.sensitivity.slice(1)}</label>
        <input id="note-sensitivity" type="range" min={0} max={2} step={1} value={level} disabled={!!progress} aria-valuetext={options.sensitivity} onChange={(e) => change({ sensitivity: LEVELS[Number(e.target.value)] })} />
        <div className="range-labels muted"><span>Low</span><span>Medium</span><span>High</span></div>
        <div className="muted" style={{ fontSize: 12 }}>{LEVEL_HINT[options.sensitivity]}</div>
      </div>}

      {engine === 'browser' && result && (
        <>
          <div className="field">
            <label>Note timing</label>
            <div className="seg" role="group" aria-label="Note timing">
              {GRIDS.map(([g, label]) => <button key={label} className={result.grid === g ? 'active' : ''} disabled={!!progress} onClick={() => change({ grid: g })}>{label}</button>)}
            </div>
          </div>
          <div className="field">
            <label htmlFor="import-bpm">Tempo (BPM)</label>
            <input id="import-bpm" className="input" type="number" min={30} max={260} value={bpmText} disabled={!!progress} onChange={(e) => setBpmText(e.target.value)} onBlur={commitBpm} onKeyDown={(e) => { if (e.key === 'Enter') commitBpm(); }} />
            <div className="muted" style={{ fontSize: 12 }}>
              {options.bpm ? 'Set by you.' : result.steady ? 'Estimated from the recording.' : 'A rough estimate: the beat is not steady.'} It sets the bar lines, not the speed.
            </div>
          </div>
          <div className="import-done">
            <span><b>{result.noteCount}</b> notes found</span>
            <button className="btn" onClick={() => save(result.midi, result.song.name)}>Save .mid</button>
          </div>
          <div className="muted" style={{ fontSize: 12 }}>Transcription isn't perfect: expect a few missing or extra notes. Use Skip note when one is wrong.</div>
        </>
      )}
    </div>
  );
}
