/** Request checks shared by the local API endpoints (AI tutor, YouTube import). */
import type { IncomingMessage } from 'node:http';

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function readBody(req: IncomingMessage, maxLength: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      data += c;
      if (data.length > maxLength) {
        done = true;
        req.removeAllListeners('data');
        req.pause();
        reject(new HttpError(413, 'Request too large'));
      }
    });
    req.on('end', () => { if (!done) resolve(data); });
    req.on('error', reject);
  });
}

const isLoopback = (addr: string | undefined) =>
  addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';

function hostnameOf(hostHeader: string): string {
  try { return new URL(`http://${hostHeader}`).hostname.toLowerCase(); } catch { return ''; }
}

/**
 * localhost and loopback addresses always; with TUTOR_ALLOW_REMOTE=1 also IP
 * literals (which DNS rebinding can't produce) and any names listed in
 * TUTOR_ALLOWED_HOSTS (comma-separated).
 */
function allowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const h = hostnameOf(hostHeader);
  if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]') return true;
  if (process.env.TUTOR_ALLOW_REMOTE !== '1') return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || /^\[[0-9a-f:.]+\]$/.test(h)) return true;
  const extra = (process.env.TUTOR_ALLOWED_HOSTS ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  return extra.includes(h);
}

/**
 * The endpoints spend this machine's API credentials, bandwidth and disk, so
 * only accept requests that come from the app itself: same-origin JSON (which
 * forces a CORS preflight for cross-site pages), from this machine unless
 * TUTOR_ALLOW_REMOTE=1, and within a simple rate limit per endpoint. `type` is
 * the expected body, or null for requests without one.
 */
export function createGuard(name: string, perMinute: number, type: 'application/json' | 'multipart/form-data' | null = 'application/json'): (req: IncomingMessage) => void {
  const recent: number[] = [];
  return (req) => {
    if (!isLoopback(req.socket.remoteAddress) && process.env.TUTOR_ALLOW_REMOTE !== '1') {
      throw new HttpError(403, 'This only accepts requests from this computer. Set TUTOR_ALLOW_REMOTE=1 to allow other devices.');
    }
    // Check hostnames against a fixed allowlist rather than comparing Origin to
    // Host: a DNS-rebinding page (evil.example resolving to 127.0.0.1) sends
    // matching Origin and Host headers.
    if (!allowedHost(req.headers.host)) throw new HttpError(403, 'Host not allowed');
    const origin = req.headers.origin;
    if (origin) {
      let host: string;
      try { host = new URL(origin).host; } catch { throw new HttpError(403, 'Bad origin'); }
      if (host !== req.headers.host || !allowedHost(host)) throw new HttpError(403, 'Cross-origin requests are not allowed');
    }
    // Browsers send forms to other sites without a preflight, but always with an Origin
    if (type === 'multipart/form-data' && !origin) throw new HttpError(403, 'Missing origin');
    if (type && !String(req.headers['content-type'] ?? '').startsWith(type)) throw new HttpError(415, `Expected ${type}`);
    const now = Date.now();
    while (recent.length && now - recent[0] > 60_000) recent.shift();
    if (recent.length >= perMinute) throw new HttpError(429, `Too many ${name} requests; wait a minute.`);
    recent.push(now);
  };
}
