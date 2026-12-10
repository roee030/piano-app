/**
 * Runs Spotify's Basic Pitch model over a recording. Loaded lazily (TensorFlow.js
 * is large) inside a worker; see basicPitch.worker.ts.
 */
import * as tf from '@tensorflow/tfjs';
import { BasicPitch } from '@spotify/basic-pitch';
import { Activations, N_KEYS } from './noteExtraction';

export const MODEL_SAMPLE_RATE = 22050;
/** Samples between two model windows */
const HOP = MODEL_SAMPLE_RATE * 2 - 256 - 30 * 256;

/** Build the model from its two files, wherever they were loaded from. */
export function loadBasicPitch(modelJson: unknown, weights: ArrayBuffer): BasicPitch {
  const m = modelJson as { modelTopology: object; weightsManifest: { weights: tf.io.WeightsManifestEntry[] }[]; format?: string };
  return new BasicPitch(tf.loadGraphModel(tf.io.fromMemory({
    modelTopology: m.modelTopology,
    weightSpecs: m.weightsManifest.flatMap((g) => g.weights),
    weightData: weights,
  })));
}

/**
 * `BasicPitch.evaluateModel` keeps every intermediate tensor alive and drops
 * the last moments of long recordings, so the windows are run here one by one
 * with the library's own pre- and post-processing.
 */
export async function runBasicPitch(bp: BasicPitch, pcm: Float32Array, onProgress: (fraction: number) => void): Promise<Activations> {
  await bp.model;
  const [input] = await bp.prepareData(pcm);
  const windows = Math.max(1, Math.min(input.shape[0], Math.ceil(pcm.length / HOP)));
  const frameParts: Float32Array[] = [];
  const onsetParts: Float32Array[] = [];
  try {
    for (let i = 0; i < windows; i++) {
      const [f, o, c] = await bp.evaluateSingleFrame(input, i);
      const [uf, uo] = tf.tidy(() => [bp.unwrapOutput(f), bp.unwrapOutput(o)]);
      frameParts.push((await uf.data()) as Float32Array);
      onsetParts.push((await uo.data()) as Float32Array);
      tf.dispose([f, o, c, uf, uo]);
      onProgress((i + 1) / windows);
    }
  } finally {
    input.dispose();
  }
  const join = (parts: Float32Array[]) => {
    const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  };
  const frames = join(frameParts);
  return { nFrames: frames.length / N_KEYS, frames, onsets: join(onsetParts) };
}
