/** Client for the local studio-quality converter (server/transcribe.ts). */
import { AudioImportError } from './audioToMidi';
import type { StudioAnalysis, StudioHealth, StudioResult, StudioSettings } from './studioTypes';

/** The GitHub Pages build has no server to run Python on. */
export const STUDIO_SUPPORTED = import.meta.env.VITE_STATIC_SITE !== '1';

/** A failed conversion. `canFallBack`: the browser's own converter may still manage it. */
export class StudioError extends AudioImportError {
  constructor(readonly code: string, message: string) {
    super(message);
  }
  get canFallBack() {
    return ['MISSING_DEPENDENCY', 'MODEL_DOWNLOAD', 'FAILED', 'TIMEOUT'].includes(this.code);
  }
}

export interface StudioProgress {
  stage: string;
  /** Overall percent, or null while unknown */
  progress: number | null;
}

/** null when this computer's server can't be asked. */
export async function studioHealth(signal?: AbortSignal): Promise<StudioHealth | null> {
  try {
    const res = await fetch('/api/transcribe/health', { signal });
    if (!res.ok || !res.headers.get('content-type')?.startsWith('application/json')) return null;
    return (await res.json()) as StudioHealth;
  } catch {
    return null;
  }
}

/** Splits a Server-Sent Events stream into events. Feed it text in pieces of any size. */
export function sseParser(onEvent: (event: string, data: string) => void): (text: string) => void {
  let buffer = '';
  return (text) => {
    buffer += text;
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const lines = buffer.slice(0, end).split('\n');
      buffer = buffer.slice(end + 2);
      const field = (name: string) => lines.filter((l) => l.startsWith(`${name}:`)).map((l) => l.slice(name.length + 1).trimStart()).join('\n');
      const data = field('data');
      if (data) onEvent(field('event') || 'message', data);
    }
  };
}

async function request(path: string, init: RequestInit, signal: AbortSignal, onProgress: (p: StudioProgress) => void): Promise<StudioResult> {
  let res: Response;
  try {
    res = await fetch(path, { method: 'POST', ...init, signal });
  } catch (e) {
    if (signal.aborted) throw e;
    throw new StudioError('SERVER', "Couldn't reach the app's local server. Restart it and try again.");
  }
  if (!res.ok || !res.body || !res.headers.get('content-type')?.startsWith('text/event-stream')) {
    const err = (await res.json().catch(() => null)) as { code?: string; message?: string } | null;
    throw new StudioError(err?.code ?? 'SERVER', err?.message ?? "The app's local server gave an unexpected answer.");
  }
  let result: StudioResult | null = null;
  let failure: StudioError | null = null;
  const feed = sseParser((event, data) => {
    const d = JSON.parse(data);
    if (event === 'progress') onProgress(d);
    else if (event === 'result') result = d;
    else if (event === 'error') failure = new StudioError(d.code, d.message);
  });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    feed(value);
  }
  if (failure) throw failure;
  if (!result) throw new StudioError('FAILED', 'The conversion stopped before it finished.');
  return result;
}

const json = (body: unknown): RequestInit => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export const studioFromUrl = (url: string, s: StudioSettings, signal: AbortSignal, onProgress: (p: StudioProgress) => void) =>
  request('/api/youtube-to-midi', json({ url, ...s }), signal, onProgress);

export function studioFromFile(file: File, s: StudioSettings, signal: AbortSignal, onProgress: (p: StudioProgress) => void) {
  const body = new FormData();
  body.set('mode', s.mode);
  body.set('quantize', String(s.quantize));
  body.set('bakePedal', String(s.bakePedal));
  body.set('melody', String(s.melody));
  body.set('file', file);
  return request('/api/transcribe', { body }, signal, onProgress);
}

/** Redo only the rhythm, pedal and hand step, which takes a second or two. */
export const studioRearrange = (analysis: StudioAnalysis, name: string, s: StudioSettings, signal: AbortSignal) =>
  request('/api/transcribe/arrange', json({ analysis, name, quantize: s.quantize, bakePedal: s.bakePedal, melody: s.melody }), signal, () => {});

export const midiBytes = (r: StudioResult): Uint8Array => Uint8Array.from(atob(r.midi), (c) => c.charCodeAt(0));
