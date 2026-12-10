/** Runs the note-detection model off the main thread, so the page stays responsive. */
import modelJson from '@spotify/basic-pitch/model/model.json';
import weightsUrl from '@spotify/basic-pitch/model/group1-shard1of1.bin?url';
import { loadBasicPitch, runBasicPitch } from './basicPitch';
import type { Activations } from './noteExtraction';

export type WorkerReply =
  | { type: 'progress'; fraction: number }
  | { type: 'done'; activations: Activations }
  | { type: 'error'; message: string };

const reply = (m: WorkerReply, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);

// TensorFlow.js 3 polls the GPU through `window.setTimeout`, which workers don't have
(globalThis as { window?: unknown }).window ??= globalThis;

// A failure inside TensorFlow.js may never reach the `catch` below
self.addEventListener('unhandledrejection', (e) => reply({ type: 'error', message: String((e.reason as Error)?.message ?? e.reason) }));

self.onmessage = async (e: MessageEvent<Float32Array>) => {
  try {
    const res = await fetch(weightsUrl);
    if (!res.ok) throw new Error(`Couldn't load the note-detection model (HTTP ${res.status}).`);
    const bp = loadBasicPitch(modelJson, await res.arrayBuffer());
    const activations = await runBasicPitch(bp, e.data, (fraction) => reply({ type: 'progress', fraction }));
    reply({ type: 'done', activations }, [activations.frames.buffer, activations.onsets.buffer]);
  } catch (err) {
    reply({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};
