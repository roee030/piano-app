/**
 * AI Tutor endpoint, served by Vite dev/preview middleware.
 * The Anthropic API key stays on the server and never reaches the browser.
 * It isn't used for note recognition or evaluation; those stay deterministic in the client.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { Plugin } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createGuard, HttpError, readBody } from './guard';
import { MODEL, streamTutor, tutorErrorMessage, type ChatMessage } from '../src/tutor/claude';

const MAX_BODY = 200_000;
const checkRequest = createGuard('tutor', 20);

interface TutorRequest {
  messages: ChatMessage[];
  context?: string;
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  if (req.method === 'GET' && req.url?.endsWith('/status')) {
    const configured = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ configured, model: MODEL }));
    return;
  }
  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.end();
    return;
  }
  let body: TutorRequest;
  try {
    checkRequest(req);
    body = JSON.parse(await readBody(req, MAX_BODY));
    if (!Array.isArray(body.messages) || body.messages.length === 0) throw new Error('messages required');
  } catch (e) {
    res.statusCode = e instanceof HttpError ? e.status : 400;
    res.setHeader('content-type', 'application/json');
    if (res.statusCode === 413) res.setHeader('connection', 'close');
    res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
    if (res.statusCode === 413) req.destroy();
    return;
  }

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  const abort = new AbortController();
  req.on('close', () => abort.abort());
  try {
    await streamTutor(new Anthropic(), body.messages, body.context, { onText: (text) => send({ text }), onError: (error) => send({ error }) }, abort.signal);
    send({ done: true });
  } catch (err) {
    send({ error: tutorErrorMessage(err, Anthropic, 'The AI tutor is not configured: set ANTHROPIC_API_KEY (or run `ant auth login`) and restart the dev server.') });
  }
  res.end();
}

export function tutorPlugin(): Plugin {
  const mw = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (!req.url?.startsWith('/api/tutor')) return next();
    handle(req, res).catch((e) => {
      res.statusCode = 500;
      res.end(String(e));
    });
  };
  return {
    name: 'piano-ai-tutor',
    configureServer(server) {
      server.middlewares.use(mw);
    },
    configurePreviewServer(server) {
      server.middlewares.use(mw);
    },
  };
}
