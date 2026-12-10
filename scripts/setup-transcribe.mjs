/**
 * `npm run transcribe:setup`: installs the Python side of the studio-quality
 * converter into scripts/.venv (several GB with GPU support). Safe to re-run.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const venv = join(here, '.venv');
const win = process.platform === 'win32';
const python = win ? join(venv, 'Scripts', 'python.exe') : join(venv, 'bin', 'python');

const run = (cmd, args) => {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: false });
  if (r.error || r.status !== 0) {
    console.error(`\nSetup stopped: ${r.error?.message ?? `that command failed (exit code ${r.status})`}`);
    process.exit(1);
  }
};
const works = (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore', shell: false }).status === 0;

if (!existsSync(python)) {
  const supported = 'import sys; sys.exit(0 if (3, 10) <= sys.version_info[:2] else 1)';
  const base = [process.env.PYTHON, 'python3', 'python'].find((p) => p && works(p, ['-c', supported]));
  if (!base) {
    console.error('Python 3.10 or newer is needed. Install it from https://www.python.org/downloads/ and run this again.');
    process.exit(1);
  }
  run(base, ['-m', 'venv', venv]);
}

const pip = ['-m', 'pip', '--disable-pip-version-check', 'install', '--no-cache-dir'];
run(python, [...pip, '--upgrade', 'pip']);
// On Windows, PyPI only has the CPU build of PyTorch
if (win && works('nvidia-smi', [])) run(python, [...pip, 'torch', '--index-url', 'https://download.pytorch.org/whl/cu126']);
run(python, [...pip, '-r', join(here, 'requirements.txt')]);
run(python, [...pip, '--no-deps', 'basic-pitch==0.4.0']);
run(python, [join(here, 'transcribe_worker.py'), '--download-models']);
// Really import everything: installed packages can still be broken
run(python, ['-c', 'import torch, demucs.api, piano_transcription_inference, librosa, pretty_midi, soundfile, onnxruntime']);
run(python, [join(here, 'transcribe_worker.py'), '--check']);
if (!works('ffmpeg', ['-version'])) console.warn('\nffmpeg is missing. Install it from https://ffmpeg.org and put it on your PATH.');
console.log('\nDone. Press "Check again" in the app, or restart it.');
