import {chmodSync, lstatSync, mkdirSync, unlinkSync} from 'node:fs';
import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import {createConnection} from 'node:net';
import {dirname} from 'node:path';
import {geminiChatSocket, type GeminiChatInput} from '../client/gemini-chat-ask.js';
import type {GeminiChat} from './gemini-chat.js';

async function removeStaleSocket(path: string): Promise<void> {
  let stat;
  try { stat = lstatSync(path); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
  if (!stat.isSocket()) throw new Error('Gemini IPC path is not a socket: ' + path);
  const active = await new Promise<boolean>((resolve, reject) => {
    const client = createConnection(path);
    client.once('connect', () => { client.destroy(); resolve(true); });
    client.once('error', e => {
      if (['ECONNREFUSED', 'ENOENT'].includes((e as NodeJS.ErrnoException).code ?? '')) resolve(false);
      else reject(e);
    });
  });
  if (active) throw new Error('Gemini chat relay already running');
  try {
    const current = lstatSync(path);
    if (current.ino !== stat.ino || current.dev !== stat.dev) throw new Error('Gemini IPC socket changed during startup');
    unlinkSync(path);
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 600_000) throw new Error('Gemini IPC request too large');
    chunks.push(bytes);
  }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected JSON object');
  return data as Record<string, unknown>;
}
function respond(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {'content-type': 'application/json'});
  res.end(JSON.stringify(data));
}

/** Private Unix socket: no browser is launched by the CLI or another process. */
export async function serveGeminiChat(stateDir: string, driver: GeminiChat): Promise<() => Promise<void>> {
  const path = geminiChatSocket(stateDir);
  mkdirSync(dirname(path), {recursive: true, mode: 0o700});
  await removeStaleSocket(path);
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST') return respond(res, 405, {error: 'POST required'});
      const data = await body(req);
      if (req.url === '/ask') return respond(res, 200, await driver.ask(data as unknown as GeminiChatInput));
      if (req.url === '/poll') {
        if (typeof data.conversationId !== 'string' || typeof data.messageId !== 'string')
          throw new Error('conversationId and messageId required');
        return respond(res, 200, driver.poll({conversationId: data.conversationId, messageId: data.messageId}));
      }
      if (req.url === '/probe') return respond(res, 200, await driver.probe());
      respond(res, 404, {error: 'Unknown Gemini IPC route'});
    } catch (e) { respond(res, 400, {error: e instanceof Error ? e.message : String(e)}); }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => { server.off('error', reject); resolve(); });
  });
  try { chmodSync(path, 0o600); }
  catch (e) { server.close(); throw e; }
  return () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
}
