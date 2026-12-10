/** Runs a program for the local API endpoints, and stops its whole process tree on abort. */
import { spawn } from 'node:child_process';

/** A program plus fixed leading arguments; tests substitute their own. */
export interface Program {
  command: string;
  args: string[];
}

export interface ProcessResult {
  code: number | null;
  /** The last part of each stream */
  stdout: string;
  stderr: string;
}

/** Arguments go to the program as they are: there is no shell. */
export function run(p: Program, args: string[], signal: AbortSignal, onLine?: (line: string) => void): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const posix = process.platform !== 'win32';
    const child = spawn(p.command, [...p.args, ...args], {
      shell: false,
      windowsHide: true,
      detached: posix,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Otherwise Python on Windows prints titles in the system code page
      env: { ...process.env, PYTHONUTF8: '1' },
    });
    let stdout = '';
    let stderr = '';
    let partial = '';
    child.stdout.setEncoding('utf8').on('data', (c: string) => {
      stdout = (stdout + c).slice(-20_000);
      if (!onLine) return;
      const lines = (partial + c).split(/\r?\n/);
      partial = lines.pop()!;
      lines.forEach(onLine);
    });
    child.stderr.setEncoding('utf8').on('data', (c: string) => { stderr = (stderr + c).slice(-20_000); });
    // The program may start others (yt-dlp runs ffmpeg) or run under a launcher: stop them all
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
      if (partial) onLine?.(partial);
      resolve({ code, stdout, stderr });
    });
  });
}
