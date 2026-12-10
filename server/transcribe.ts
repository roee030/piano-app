/**
 * Studio-quality transcription: runs scripts/transcribe_worker.py on the
 * user's own computer.
 *
 *   GET  /api/transcribe/health    what is installed
 *   POST /api/transcribe           multipart: file, mode, quantize, bakePedal, melody
 *   POST /api/transcribe/arrange   { analysis, quantize, bakePedal, melody, name }:
 *                                  redo only the last, quick stage with new settings
 *
 * Both POSTs, and /api/youtube-to-midi with a `mode`, answer with Server-Sent
 * Events: `progress` { stage, progress }, then one `result` { name, midi
 * (base64), song, info, analysis } or one `error` { code, message }. Requests
 * refused before any work starts get a JSON error instead.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMidi } from '../src/lib/midi/midiParser';
import type { StudioHealth, StudioResult, StudioSettings } from '../src/lib/midi/studioTypes';
import { createGuard, HttpError, readBody } from './guard';
import { type Program, run } from './process';

const MAX_UPLOAD = 100 * 1024 * 1024;
const UPLOAD_NAME = /\.(mp3|wav|m4a|ogg)$/i;
/** Long enough for a full song on a computer without a graphics card */
const TIMEOUT_MS = 45 * 60_000;

const checkHealth = createGuard('setup check', 60, null);
const checkUpload = createGuard('transcription', 10, 'multipart/form-data');
const checkArrange = createGuard('arrange', 120);
/** One at a time: each job fills the graphics card or every CPU core */
let busy = false;

const SCRIPTS = fileURLToPath(new URL('../scripts/', import.meta.url));

function defaultWorker(): Program {
  const win = process.platform === 'win32';
  const venv = win ? join(SCRIPTS, '.venv', 'Scripts', 'python.exe') : join(SCRIPTS, '.venv', 'bin', 'python');
  const command = process.env.TRANSCRIBE_PYTHON || (existsSync(venv) ? venv : win ? 'python' : 'python3');
  return { command, args: [join(SCRIPTS, 'transcribe_worker.py')] };
}

export class TranscribeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** Validated settings from a request. `mode` is ignored when only rearranging. */
export function parseSettings(raw: { mode?: unknown; quantize?: unknown; bakePedal?: unknown; melody?: unknown }): StudioSettings {
  const mode = raw.mode ?? 'piano_solo';
  if (mode !== 'piano_solo' && mode !== 'full_mix') throw new HttpError(400, 'mode must be piano_solo or full_mix');
  const quantize = raw.quantize === undefined ? 0.75 : typeof raw.quantize === 'string' && raw.quantize.trim() ? Number(raw.quantize) : raw.quantize;
  if (typeof quantize !== 'number' || !(quantize >= 0 && quantize <= 1)) throw new HttpError(400, 'quantize must be between 0 and 1');
  const on = (value: unknown) => value === undefined || value === true || value === 'true';
  return { mode, quantize, bakePedal: on(raw.bakePedal), melody: on(raw.melody) };
}

type Source = { audio: string } | { analysis: string };

/** Run the worker in `dir` and collect its result. */
export async function transcribe(source: Source, dir: string, name: string, s: StudioSettings, signal: AbortSignal, onProgress: (e: { stage: string; progress: number }) => void, worker = defaultWorker()): Promise<StudioResult> {
  const output = join(dir, 'song.mid');
  const analysisFile = 'analysis' in source ? source.analysis : join(dir, 'analysis.json');
  const args = [
    ...('audio' in source ? ['--input', source.audio, '--mode', s.mode, '--save-analysis', analysisFile] : ['--from-analysis', analysisFile]),
    '--output', output,
    '--quantize', String(s.quantize),
    ...(s.bakePedal ? ['--bake-pedal'] : []),
    ...(s.melody ? ['--melody'] : []),
  ];
  let done: Record<string, unknown> | null = null;
  let failure: TranscribeError | null = null;
  let res;
  try {
    res = await run(worker, args, signal, (line) => {
      let e: Record<string, unknown>;
      try { e = JSON.parse(line); } catch { return; }
      if (typeof e?.error === 'string') failure = new TranscribeError(e.error, String(e.message));
      else if (e?.stage === 'done') done = e;
      else if (typeof e?.stage === 'string' && typeof e.progress === 'number') onProgress({ stage: e.stage, progress: e.progress });
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new TranscribeError('MISSING_DEPENDENCY', "Python isn't installed on this computer.");
    throw e;
  }
  if (signal.aborted) throw new TranscribeError('TIMEOUT', 'The transcription took too long and was stopped.');
  if (failure) {
    if ((failure as TranscribeError).code === 'FAILED') console.error('Transcription failed:\n' + res.stderr);
    throw failure;
  }
  if (res.code !== 0 || !done) {
    console.error(`Transcription stopped (exit code ${res.code}):\n${res.stderr}`);
    throw new TranscribeError('FAILED', 'The transcription stopped unexpectedly. The terminal running the app has the details.');
  }
  const midi = await readFile(output);
  const info = done as unknown as StudioResult['info'];
  return {
    name,
    midi: midi.toString('base64'),
    song: parseMidi(midi, name, 'audio'),
    info: { notes: info.notes, melody: info.melody, bpm: info.bpm, steady: info.steady, transcriber: info.transcriber, pedals: info.pedals },
    analysis: JSON.parse(await readFile(analysisFile, 'utf8')),
  };
}

type Send = (event: 'progress' | 'result' | 'error', data: unknown) => void;

function openStream(res: ServerResponse): Send {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  return (event, data) => {
    if (!res.destroyed && !res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
}

/**
 * Transcribe the recording that `getAudio` hands to `use`, reporting to `res`.
 * Throws HttpError when another job is running; later problems go down the stream.
 */
export async function transcribeToStream(
  res: ServerResponse, settings: StudioSettings, signal: AbortSignal,
  getAudio: (send: Send, use: (file: string, title: string) => Promise<void>) => Promise<void>,
): Promise<void> {
  if (busy) throw new HttpError(429, 'Another recording is still being transcribed. Try again when it finishes.');
  busy = true;
  const send = openStream(res);
  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(tmpdir(), 'etude-midi-'));
    const work = dir;
    await getAudio(send, async (file, title) => {
      const limit = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
      send('result', await transcribe({ audio: file }, work, title, settings, limit, (e) => send('progress', e)));
    });
  } catch (e) {
    sendError(send, e, signal);
  } finally {
    if (dir) await removeDir(dir);
    busy = false;
    res.end();
  }
}

const removeDir = (dir: string) => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

function sendError(send: Send, e: unknown, signal: AbortSignal) {
  // YouTubeError and TranscribeError carry a code and a message for the user
  const code = (e as { code?: unknown }).code;
  if (e instanceof TranscribeError || (e instanceof Error && typeof code === 'string' && /^(YT_|INVALID_URL)/.test(code))) return send('error', { code, message: e.message });
  if (!signal.aborted) console.error('Transcription failed:', e);
  send('error', { code: 'FAILED', message: 'The transcription failed unexpectedly.' });
}

let pendingHealth: Promise<StudioHealth> | null = null;

export async function health(worker = defaultWorker()): Promise<StudioHealth> {
  try {
    const res = await run(worker, ['--check'], AbortSignal.timeout(20_000));
    return JSON.parse(res.stdout) as StudioHealth;
  } catch {
    return { ready: false, missing: ['Python 3.10 or newer'] };
  }
}

async function readUpload(req: IncomingMessage): Promise<FormData> {
  const tooLarge = () => new HttpError(413, 'That file is too large (over 100 MB).');
  const limit = MAX_UPLOAD + 100_000; // the other fields
  if (Number(req.headers['content-length'] ?? 0) > limit) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > limit) throw tooLarge();
    chunks.push(c);
  }
  try {
    return await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type']! } }).formData();
  } catch {
    throw new HttpError(400, 'That upload could not be read.');
  }
}

export async function handleTranscribe(path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const json = (status: number, body: unknown) => {
    if (res.headersSent || res.destroyed) return void res.destroy();
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(status === 413 ? { connection: 'close' } : {}) });
    res.end(JSON.stringify(body));
  };
  const abort = new AbortController();
  // The user cancelled or left the page: stop working
  res.on('close', () => { if (!res.writableFinished) abort.abort(); });
  try {
    if (path === '/api/transcribe/health' && req.method === 'GET') {
      checkHealth(req);
      pendingHealth ??= health().finally(() => { pendingHealth = null; });
      return json(200, await pendingHealth);
    }
    if (path === '/api/transcribe' && req.method === 'POST') {
      checkUpload(req);
      if (busy) throw new HttpError(429, 'Another recording is still being transcribed. Try again when it finishes.');
      const form = await readUpload(req);
      const file = form.get('file');
      const settings = parseSettings({ mode: form.get('mode') ?? undefined, quantize: form.get('quantize') ?? undefined, bakePedal: form.get('bakePedal') ?? undefined, melody: form.get('melody') ?? undefined });
      if (!(file instanceof File)) throw new HttpError(400, 'No audio file was sent.');
      const ext = UPLOAD_NAME.exec(file.name)?.[1].toLowerCase();
      if (!ext) throw new HttpError(400, 'Use an .mp3, .wav, .m4a or .ogg file.');
      return await transcribeToStream(res, settings, abort.signal, async (_send, use) => {
        const dir = await mkdtemp(join(tmpdir(), 'etude-upload-'));
        try {
          const audio = join(dir, `input.${ext}`);
          await writeFile(audio, Buffer.from(await file.arrayBuffer()));
          await use(audio, basename(file.name).replace(UPLOAD_NAME, '').slice(0, 200) || 'Recording');
        } finally {
          await removeDir(dir);
        }
      });
    }
    if (path === '/api/transcribe/arrange' && req.method === 'POST') {
      checkArrange(req);
      let body: { analysis?: { notes?: unknown; pedals?: unknown; beats?: unknown }; quantize?: unknown; bakePedal?: unknown; melody?: unknown; name?: unknown } | null = null;
      const raw = await readBody(req, 8_000_000);
      try { body = JSON.parse(raw); } catch { /* reported below */ }
      const a = body?.analysis;
      if (!body || !Array.isArray(a?.notes) || !Array.isArray(a.pedals) || !Array.isArray(a.beats)) throw new HttpError(400, 'Expected an analysis from an earlier conversion.');
      const settings = parseSettings({ quantize: body.quantize, bakePedal: body.bakePedal, melody: body.melody });
      const name = typeof body.name === 'string' ? body.name.slice(0, 200) : 'Recording';
      const send = openStream(res);
      const dir = await mkdtemp(join(tmpdir(), 'etude-midi-'));
      try {
        const file = join(dir, 'analysis.json');
        await writeFile(file, JSON.stringify(a));
        const limit = AbortSignal.any([abort.signal, AbortSignal.timeout(120_000)]);
        send('result', await transcribe({ analysis: file }, dir, name, settings, limit, (e) => send('progress', e)));
      } catch (e) {
        sendError(send, e, abort.signal);
      } finally {
        await removeDir(dir);
        res.end();
      }
      return;
    }
    json(404, { code: 'REJECTED', message: 'Not found' });
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { code: 'REJECTED', message: e.message });
    if (!abort.signal.aborted) console.error('Transcription request failed:', e);
    json(500, { code: 'FAILED', message: 'The transcription failed unexpectedly.' });
  }
}
