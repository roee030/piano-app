/** Fetches a YouTube video's audio through the local endpoint (server/youtube.ts). */
import { AudioImportError } from './audioToMidi';

/** The GitHub Pages build has no server to download with. */
export const YOUTUBE_SUPPORTED = import.meta.env.VITE_STATIC_SITE !== '1';

const NO_SERVER = 'YouTube import only works when the app runs on your computer (npm run dev). Drop an .mp3 or .wav file below instead.';

export async function fetchYouTubeAudio(url: string, signal: AbortSignal): Promise<{ bytes: ArrayBuffer; title: string }> {
  let res: Response;
  try {
    res = await fetch('/api/youtube-to-midi', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }), signal });
  } catch (e) {
    if (signal.aborted) throw e;
    throw new AudioImportError("Couldn't reach the app's local server. Restart it, or drop an .mp3 or .wav file below instead.");
  }
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as { message?: string } | null;
    throw new AudioImportError(err?.message ?? NO_SERVER);
  }
  // A static host may answer any address with its HTML page
  if (!res.headers.get('content-type')?.startsWith('audio/')) throw new AudioImportError(NO_SERVER);
  let title = 'YouTube song';
  try { title = decodeURIComponent(res.headers.get('x-video-title') ?? '') || title; } catch { /* keep the default */ }
  return { bytes: await res.arrayBuffer(), title };
}
