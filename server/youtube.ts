/**
 * POST /api/youtube-to-midi { url } -> the video's audio as MP3 bytes, served
 * by the Vite dev/preview middleware on the user's own computer. The browser
 * does the transcription (src/lib/midi/audioToMidi.ts).
 *
 * Errors are JSON `{ code, message }`, so the page can suggest dropping an
 * audio file instead:
 *   INVALID_URL     not a YouTube video link
 *   YT_UNAVAILABLE  yt-dlp or ffmpeg is missing, or YouTube refused this computer
 *   YT_VIDEO        this particular video can't be used (private, live, too long)
 *   REJECTED        failed the same-origin, size or rate checks
 */
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Plugin } from 'vite';
import { youtubeVideoId } from '../src/lib/midi/youtubeUrl';
import { createGuard, HttpError, readBody } from './guard';

const MAX_SECONDS = 15 * 60;
const TIMEOUT_MS = 5 * 60_000;
const MAX_ACTIVE = 2;
const checkRequest = createGuard('YouTube', 10);
let active = 0;

export class YouTubeError extends Error {
  constructor(readonly code: 'INVALID_URL' | 'YT_UNAVAILABLE' | 'YT_VIDEO', readonly status: number, message: string) {
    super(message);
  }
}

/** The program to run; tests substitute their own. */
export interface Downloader {
  command: string;
  args: string[];
}
const defaultDownloader = (): Downloader => ({ command: process.env.YT_DLP_PATH || 'yt-dlp', args: [] });

/** Arguments for yt-dlp. Passed as an array to `spawn` without a shell; `id` is already validated. */
export function ytDlpArgs(id: string, dir: string, jsRuntime = true): string[] {
  return [
    '--ignore-config',
    '--no-playlist',
    ...(jsRuntime ? ['--js-runtimes', 'node'] : []),
    '--match-filters', `!is_live & duration<=${MAX_SECONDS}`,
    '--max-filesize', '200M',
    '--format', 'bestaudio/best',
    '--extract-audio', '--audio-format', 'mp3', '--audio-quality', '128K',
    '--postprocessor-args', 'ExtractAudio:-ac 1',
    '--encoding', 'utf-8',
    '--print', 'after_move:title',
    '--output', join(dir, 'audio.%(ext)s'),
    '--', `https://www.youtube.com/watch?v=${id}`,
  ];
}

const FALLBACK = 'Drop an .mp3 or .wav file here instead.';

/** Turn yt-dlp's error output into something the user can act on. */
export function classifyFailure(stderr: string): YouTubeError {
  if (/ffmpeg|ffprobe/i.test(stderr) && /not found|not installed/i.test(stderr)) {
    return new YouTubeError('YT_UNAVAILABLE', 503, `ffmpeg isn't installed on this computer, so the audio can't be extracted. ${FALLBACK}`);
  }
  if (/private video|video unavailable|has been removed|members-only|confirm your age|not available in your country|not a valid url|incomplete youtube id/i.test(stderr)) {
    return new YouTubeError('YT_VIDEO', 422, `YouTube won't play this video here (private, removed or restricted). Try another link, or drop an audio file.`);
  }
  if (/getaddrinfo|failed to resolve|timed out|unable to connect|connection (refused|reset)/i.test(stderr)) {
    return new YouTubeError('YT_UNAVAILABLE', 503, `Couldn't reach YouTube. Check your internet connection, or drop an .mp3 or .wav file here instead.`);
  }
  return new YouTubeError('YT_UNAVAILABLE', 503, `YouTube refused the download, or yt-dlp needs an update (yt-dlp -U). ${FALLBACK}`);
}

function run(d: Downloader, args: string[], signal: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const posix = process.platform !== 'win32';
    const child = spawn(d.command, [...d.args, ...args], {
      shell: false,
      windowsHide: true,
      detached: posix,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Otherwise Python on Windows prints titles in the system code page
      env: { ...process.env, PYTHONUTF8: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout = (stdout + c).slice(-20_000); });
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr = (stderr + c).slice(-20_000); });
    // yt-dlp starts ffmpeg, and may itself run under a launcher: stop them all
    const kill = () => {
      if (!child.pid) return;
      if (posix) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      } else {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
      }
    };
    signal.addEventListener('abort', kill, { once: true });
    if (signal.aborted) kill();
    child.on('error', (e) => {
      signal.removeEventListener('abort', kill);
      reject(e);
    });
    child.on('close', (code) => {
      signal.removeEventListener('abort', kill);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Download a video's audio into a temporary folder, hand the file to `use`,
 * and delete the folder whatever happens.
 */
export async function withYouTubeAudio(id: string, use: (file: string, title: string) => Promise<void>, signal: AbortSignal, downloader = defaultDownloader()): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'etude-yt-'));
  try {
    let res: Awaited<ReturnType<typeof run>>;
    try {
      res = await run(downloader, ytDlpArgs(id, dir), signal);
      // Versions before late 2025 don't know this option (and don't need it)
      if (res.code !== 0 && /no such option.*js-runtimes/i.test(res.stderr)) res = await run(downloader, ytDlpArgs(id, dir, false), signal);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new YouTubeError('YT_UNAVAILABLE', 503, `yt-dlp isn't installed on this computer. ${FALLBACK}`);
      throw e;
    }
    if (signal.aborted) throw new YouTubeError('YT_UNAVAILABLE', 504, `The download took too long. ${FALLBACK}`);
    if (res.code !== 0) throw classifyFailure(res.stderr);
    const file = join(dir, 'audio.mp3');
    if (!(await stat(file).catch(() => null))) {
      // yt-dlp exits normally when a filter skips the video
      throw new YouTubeError('YT_VIDEO', 422, `That video is live or longer than ${MAX_SECONDS / 60} minutes. Try a shorter one.`);
    }
    await use(file, res.stdout.trim().split('\n').pop()?.trim() || 'YouTube song');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const fail = (status: number, code: string, message: string) => {
    if (res.headersSent || res.destroyed) return void res.destroy();
    res.writeHead(status, { 'content-type': 'application/json', ...(status === 413 ? { connection: 'close' } : {}) });
    res.end(JSON.stringify({ code, message }));
  };
  if (req.method !== 'POST') return fail(405, 'REJECTED', 'Use POST');

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  // The user cancelled or left the page: stop downloading
  res.on('close', () => { if (!res.writableFinished) abort.abort(); });
  let counted = false;
  try {
    checkRequest(req);
    let url: unknown;
    const body = await readBody(req, 5_000);
    try { url = (JSON.parse(body) as { url?: unknown } | null)?.url; } catch { /* reported below */ }
    const id = typeof url === 'string' ? youtubeVideoId(url) : null;
    if (!id) throw new YouTubeError('INVALID_URL', 400, "That isn't a YouTube video link. Paste one like https://www.youtube.com/watch?v=… or https://youtu.be/…");
    if (active >= MAX_ACTIVE) throw new HttpError(429, 'Another video is still downloading; try again in a moment.');
    active++;
    counted = true;
    await withYouTubeAudio(id, async (file, title) => {
      res.writeHead(200, {
        'content-type': 'audio/mpeg',
        'content-length': (await stat(file)).size,
        'cache-control': 'no-store',
        'x-video-title': encodeURIComponent(title.slice(0, 200)),
      });
      await pipeline(createReadStream(file), res);
    }, abort.signal);
  } catch (e) {
    if (e instanceof YouTubeError) fail(e.status, e.code, e.message);
    else if (e instanceof HttpError) fail(e.status, 'REJECTED', e.message);
    else {
      if (!abort.signal.aborted) console.error('YouTube import failed:', e);
      fail(500, 'YT_UNAVAILABLE', `The YouTube import failed. ${FALLBACK}`);
    }
  } finally {
    clearTimeout(timer);
    if (counted) active--;
  }
}

export function youtubePlugin(): Plugin {
  const mw = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (req.url?.split('?')[0] !== '/api/youtube-to-midi') return next();
    void handle(req, res);
  };
  return {
    name: 'piano-youtube-audio',
    configureServer(server) {
      server.middlewares.use(mw);
    },
    configurePreviewServer(server) {
      server.middlewares.use(mw);
    },
  };
}
