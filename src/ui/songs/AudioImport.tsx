/**
 * "YouTube / Audio" import: turns a recording into a song for Wait-For-Me.
 * The model's output is kept, so changing the sensitivity, timing or tempo
 * rebuilds the song at once, without downloading or analysing it again.
 */
import { useEffect, useRef, useState } from 'react';
import {
  activationsToSong, AUDIO_ACCEPT, AUDIO_FILE_PATTERN, AudioImportError, decodeAudio, detectNotes, Grid, MAX_AUDIO_BYTES, Sensitivity, TranscribeOptions, Transcription,
} from '../../lib/midi/audioToMidi';
import type { Activations } from '../../lib/midi/noteExtraction';
import type { Song } from '../../lib/midi/midiParser';
import { fetchYouTubeAudio, YOUTUBE_SUPPORTED } from '../../lib/midi/youtubeImport';
import { youtubeVideoId } from '../../lib/midi/youtubeUrl';

const LEVELS: Sensitivity[] = ['low', 'medium', 'high'];
const LEVEL_HINT: Record<Sensitivity, string> = {
  low: 'Only the clearest notes. Try this if extra notes appear.',
  medium: 'A good start for most recordings.',
  high: 'Quiet notes too. Try this if notes are missing.',
};
const GRIDS: [Grid, string][] = [[null, 'As played'], [0.25, '1/16'], [0.5, '1/8']];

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

  useEffect(() => () => job.current?.abort(), []);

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

  const convertFile = (file: File | undefined) => {
    if (!file) return;
    if (!AUDIO_FILE_PATTERN.test(file.name)) return setError(`"${file.name}" isn't a supported audio file. Use .mp3, .wav, .m4a or .ogg.`);
    if (file.size > MAX_AUDIO_BYTES) return setError('That file is too large (over 100 MB).');
    void convert(async () => ({ bytes: await file.arrayBuffer(), title: file.name.replace(AUDIO_FILE_PATTERN, '') }), 'Decoding audio');
  };

  const convertUrl = () => {
    if (!youtubeVideoId(url)) return setError("That isn't a YouTube video link. Paste one from youtube.com or youtu.be.");
    void convert((signal) => fetchYouTubeAudio(url, signal), 'Downloading from YouTube');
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

  const save = () => {
    if (!result) return;
    const href = URL.createObjectURL(new Blob([result.midi as BlobPart], { type: 'audio/midi' }));
    const a = document.createElement('a');
    a.href = href;
    a.download = `${result.song.name.replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').trim().slice(0, 120) || 'song'}.mid`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(href), 10_000);
  };

  const level = LEVELS.indexOf(options.sensitivity);

  return (
    <div className="grid" style={{ gap: 14 }}>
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

      {error && <div className="banner" role="alert">{error}</div>}

      <div className="field">
        <label htmlFor="note-sensitivity">Note sensitivity: {options.sensitivity[0].toUpperCase() + options.sensitivity.slice(1)}</label>
        <input id="note-sensitivity" type="range" min={0} max={2} step={1} value={level} disabled={!!progress} aria-valuetext={options.sensitivity} onChange={(e) => change({ sensitivity: LEVELS[Number(e.target.value)] })} />
        <div className="range-labels muted"><span>Low</span><span>Medium</span><span>High</span></div>
        <div className="muted" style={{ fontSize: 12 }}>{LEVEL_HINT[options.sensitivity]}</div>
      </div>

      {result && (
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
            <button className="btn" onClick={save}>Save .mid</button>
          </div>
          <div className="muted" style={{ fontSize: 12 }}>Transcription isn't perfect: expect a few missing or extra notes. Use Skip note when one is wrong.</div>
        </>
      )}
    </div>
  );
}
