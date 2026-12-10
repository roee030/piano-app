import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeMidi } from '../src/lib/midi/midiParser';
import { sseParser } from '../src/lib/midi/studio';
import { handleTranscribe, health, parseSettings, transcribe } from '../server/transcribe';
import type { StudioSettings } from '../src/lib/midi/studioTypes';

const scratch = mkdtempSync(join(tmpdir(), 'studio-test-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A stand-in for the Python worker, run through node, so the real spawn code is tested. */
const fake = (name: string, body: string) => {
  const file = join(scratch, `${name}.cjs`);
  writeFileSync(file, `const fs = require('fs'); const args = process.argv.slice(2); const opt = (n) => args[args.indexOf(n) + 1]; const say = (o) => console.log(JSON.stringify(o));\n${body}`);
  return { command: process.execPath, args: [file] };
};
const settings: StudioSettings = { mode: 'full_mix', quantize: 0.5, bakePedal: true, melody: true };
const signal = () => new AbortController().signal;

describe('Studio transcription', () => {
  it('passes the settings, reports progress and returns the MIDI file with its tracks', async () => {
    const dir = mkdtempSync(join(scratch, 'job-'));
    const midi = Buffer.from(writeMidi({ name: '', bpm: 90, tracks: [{ name: 'Right Hand', notes: [[72, 0, 1]] }, { name: 'Left Hand', notes: [[48, 0, 2]] }] })).toString('base64');
    const worker = fake('ok', `
      fs.writeFileSync(${JSON.stringify(join(scratch, 'args.json'))}, JSON.stringify(args));
      console.log('not json'); say({ stage: 'separating', progress: 30 });
      fs.writeFileSync(opt('--output'), Buffer.from('${midi}', 'base64'));
      fs.writeFileSync(opt('--save-analysis'), '{"version":1,"notes":[],"pedals":[],"beats":[]}');
      say({ stage: 'done', progress: 100, notes: 2, bpm: 90, steady: true, transcriber: 'piano', pedals: 0, melody: 1 });`);
    const seen: unknown[] = [];
    // A name with shell characters stays one argument
    const r = await transcribe({ audio: 'a & b $(x).mp3' }, dir, 'שיר', settings, signal(), (e) => seen.push(e), worker);
    expect(seen).toEqual([{ stage: 'separating', progress: 30 }]);
    expect(r.song.name).toBe('שיר');
    expect(r.song.source).toBe('audio');
    expect(r.song.tracks.map((t) => t.name)).toEqual(['Right Hand', 'Left Hand']);
    expect(r.info).toEqual({ notes: 2, bpm: 90, steady: true, transcriber: 'piano', pedals: 0, melody: 1 });
    expect(r.midi).toBe(midi);
    const args = JSON.parse(readFileSync(join(scratch, 'args.json'), 'utf8')) as string[];
    expect(args.slice(0, 4)).toEqual(['--input', 'a & b $(x).mp3', '--mode', 'full_mix']);
    expect(args.join(' ')).toContain('--quantize 0.5 --bake-pedal --melody');
  });

  it('passes on the worker\'s own errors, and explains crashes and a missing Python', async () => {
    const go = (w: { command: string; args: string[] }) => transcribe({ analysis: 'x' }, scratch, 'x', settings, signal(), () => {}, w);
    await expect(go(fake('err', "say({ error: 'NO_NOTES', message: 'Nothing heard' }); process.exit(1);"))).rejects.toMatchObject({ code: 'NO_NOTES', message: 'Nothing heard' });
    await expect(go(fake('crash', 'process.exit(3);'))).rejects.toMatchObject({ code: 'FAILED' });
    await expect(go({ command: 'no-such-python', args: [] })).rejects.toMatchObject({ code: 'MISSING_DEPENDENCY' });
    expect(await health({ command: 'no-such-python', args: [] })).toMatchObject({ ready: false });
  });

  it('cancelling stops the worker', async () => {
    const c = new AbortController();
    setTimeout(() => c.abort(), 500);
    const started = Date.now();
    await expect(transcribe({ analysis: 'x' }, scratch, 'x', settings, c.signal, () => {}, fake('slow', 'setTimeout(() => {}, 60000);'))).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(8000);
  }, 15_000);

  it('validates settings', () => {
    expect(parseSettings({})).toEqual({ mode: 'piano_solo', quantize: 0.75, bakePedal: true, melody: true });
    expect(parseSettings({ mode: 'full_mix', quantize: '0', bakePedal: 'false', melody: 'false' })).toEqual({ mode: 'full_mix', quantize: 0, bakePedal: false, melody: false });
    for (const bad of [{ mode: 'x; rm' }, { quantize: 2 }, { quantize: 'abc' }, { quantize: NaN }, { quantize: '' }, { quantize: null }]) expect(() => parseSettings(bad), JSON.stringify(bad)).toThrow();
  });

  it('reads server-sent events split at any point', () => {
    const text = 'event: progress\ndata: {"a":1}\n\n: ping\n\nevent: result\ndata: "שלום"\n\n';
    const got: string[] = [];
    const feed = sseParser((e, d) => got.push(`${e}=${d}`));
    for (const c of text) feed(c);
    expect(got).toEqual(['progress={"a":1}', 'result="שלום"']);
  });
});

describe('Studio endpoint', () => {
  let server: Server;
  let base = '';
  beforeAll(async () => {
    server = createServer((req, res) => void handleTranscribe(req.url!, req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => server.close());
  const upload = (name: string, fields: Record<string, string>, origin: string | null) => {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    if (name) body.set('file', new File(['x'], name));
    return fetch(`${base}/api/transcribe`, { method: 'POST', body, headers: origin ? { origin } : {} });
  };

  it('refuses other sites, bad files and bad settings before starting anything', async () => {
    const temp = () => readdirSync(tmpdir()).filter((f) => f.startsWith('etude-')).length;
    const before = temp();
    expect((await upload('a.mp3', {}, 'https://evil.example')).status).toBe(403);
    expect((await upload('a.mp3', {}, null)).status).toBe(403);
    expect((await upload('a.exe', {}, base)).status).toBe(400);
    expect((await upload('', {}, base)).status).toBe(400);
    expect((await upload('a.mp3', { mode: 'other' }, base)).status).toBe(400);
    expect((await fetch(`${base}/api/transcribe/health`, { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    expect((await fetch(`${base}/api/transcribe/arrange`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"analysis":{}}' })).status).toBe(400);
    expect((await fetch(`${base}/api/transcribe/nothing`)).status).toBe(404);
    expect(temp()).toBe(before);
  });
});
