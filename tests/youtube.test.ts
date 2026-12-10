import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { youtubeVideoId } from '../src/lib/midi/youtubeUrl';
import { classifyFailure, withYouTubeAudio, ytDlpArgs } from '../server/youtube';

const ID = 'jNQXAC9IVRw';

describe('YouTube links', () => {
  it('accepts the usual link forms', () => {
    for (const u of [
      `https://www.youtube.com/watch?v=${ID}`, `https://youtube.com/watch?list=PL1&v=${ID}&t=10s`, `http://m.youtube.com/watch?v=${ID}`,
      `https://youtu.be/${ID}?si=abc`, `youtu.be/${ID}`, `www.youtube.com/watch?v=${ID}`, `https://www.youtube.com/shorts/${ID}`,
      `  https://music.youtube.com/watch?v=${ID}  `,
    ]) expect(youtubeVideoId(u), u).toBe(ID);
  });

  it('rejects everything else', () => {
    for (const u of [
      '', 'hello', 'https://vimeo.com/123', `https://youtube.com.evil.example/watch?v=${ID}`, `https://evil.example/youtube.com/watch?v=${ID}`,
      `https://youtube.com@evil.example/watch?v=${ID}`, `file:///watch?v=${ID}`, `javascript:alert("${ID}")`, 'https://www.youtube.com/@channel',
      'https://www.youtube.com/playlist?list=PL123', 'https://youtu.be/$(calc.exe)', 'https://www.youtube.com/watch?v=--exec=calc', `https://youtu.be/${ID};rm`,
      '--exec calc', 'http://127.0.0.1/watch?v=' + ID,
    ]) expect(youtubeVideoId(u), u).toBeNull();
  });
});

describe('YouTube download', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'yt-test-'));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  /** A stand-in for yt-dlp, run through node, so the real spawn and cleanup code is tested. */
  const fake = (name: string, body: string) => {
    const file = join(scratch, `${name}.cjs`);
    writeFileSync(file, `const args = process.argv.slice(2);\nconst out = args[args.indexOf('--output') + 1].replace('%(ext)s', 'mp3');\nconst fs = require('fs');\nfs.writeFileSync(${JSON.stringify(join(scratch, `${name}.txt`))}, out);\n${body}`);
    return { command: process.execPath, args: [file] };
  };
  const leftovers = (name: string) => {
    const dir = join(readFileSync(join(scratch, `${name}.txt`), 'utf8'), '..');
    try { return readdirSync(dir); } catch { return null; }
  };
  const never = async () => { throw new Error('should not be called'); };
  const signal = () => new AbortController().signal;

  it('puts the link after "--", as its own argument', () => {
    const args = ytDlpArgs(ID, '/tmp/x');
    expect(args.slice(-2)).toEqual(['--', `https://www.youtube.com/watch?v=${ID}`]);
    expect(args).toContain('--js-runtimes');
  });

  it('hands over the audio and title, then deletes the temp folder', async () => {
    let got = '';
    await withYouTubeAudio(ID, async (file, title) => { got = `${title}:${readFileSync(file, 'utf8')}`; }, signal(), fake('ok', "fs.writeFileSync(out, 'mp3 data'); console.log(process.env.PYTHONUTF8 === '1' ? 'שיר יפה' : 'no utf-8');"));
    expect(got).toBe('שיר יפה:mp3 data');
    expect(leftovers('ok')).toBeNull();
  });

  it('deletes the temp folder when the download or the hand-over fails', async () => {
    const d = fake('bad', "fs.writeFileSync(out + '.part', 'x'); console.error('ERROR: Sign in to confirm you are not a bot'); process.exit(1);");
    await expect(withYouTubeAudio(ID, never, signal(), d)).rejects.toMatchObject({ code: 'YT_UNAVAILABLE' });
    expect(leftovers('bad')).toBeNull();
    await expect(withYouTubeAudio(ID, never, signal(), fake('ok2', "fs.writeFileSync(out, 'x')"))).rejects.toThrow('should not be called');
    expect(leftovers('ok2')).toBeNull();
  });

  it('retries without --js-runtimes on an older yt-dlp', async () => {
    let title = '';
    await withYouTubeAudio(ID, async (_f, t) => { title = t; }, signal(), fake('old', "if (args.includes('--js-runtimes')) { console.error('yt-dlp: error: no such option: --js-runtimes'); process.exit(2); } fs.writeFileSync(out, 'x'); console.log('Old');"));
    expect(title).toBe('Old');
  });

  it('cancelling stops the process and cleans up', async () => {
    const c = new AbortController();
    const started = Date.now();
    setTimeout(() => c.abort(), 700);
    await expect(withYouTubeAudio(ID, never, c.signal, fake('slow', 'setTimeout(() => {}, 60000);'))).rejects.toBeDefined();
    expect(Date.now() - started).toBeLessThan(8000);
    expect(leftovers('slow')).toBeNull();
  }, 15_000);

  it('explains a missing yt-dlp, a skipped video and common failures', async () => {
    await expect(withYouTubeAudio(ID, never, signal(), { command: 'no-such-program-xyz', args: [] })).rejects.toMatchObject({ code: 'YT_UNAVAILABLE', message: expect.stringContaining("isn't installed") });
    await expect(withYouTubeAudio(ID, never, signal(), fake('skip', ''))).rejects.toMatchObject({ code: 'YT_VIDEO' });
    expect(classifyFailure('ERROR: Postprocessing: ffprobe and ffmpeg not found').message).toContain('ffmpeg');
    expect(classifyFailure('ERROR: [youtube] x: Private video. Sign in').code).toBe('YT_VIDEO');
    expect(classifyFailure('HTTP Error 403: Forbidden').code).toBe('YT_UNAVAILABLE');
  });
});
