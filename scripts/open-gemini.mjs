#!/usr/bin/env node
// Keep a real MCP client connected while the user signs in manually.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { GeminiWebStore } from '../dist/gemini-web/store.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

const store = new GeminiWebStore(join(homedir(), 'AgentBridge/runtime/gemini-web.sqlite'));
const busy = store.list().some(job => !['completed', 'cancelled'].includes(job.state));
store.close();
if (busy) throw new Error('Bridge has unfinished jobs. Resolve them before manually navigating the shared browser.');

const client = new Client({ name: 'gemini-login-keeper', version: '1.0' });
let timer;
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  await client.close().catch(() => {});
}
process.on('SIGINT', () => { void close().then(() => process.exit(0)); });
process.on('SIGTERM', () => { void close().then(() => process.exit(0)); });
try {
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:4998/mcp')));
  const result = await client.callTool({ name: 'browser_navigate', arguments: { url: 'https://gemini.google.com/app' } });
  if (result.isError) throw new Error(JSON.stringify(result.content));
  console.log('Gemini is open in the shared Playwright profile. Sign in manually.');
  console.log('Keep this Terminal open to retain the connection. Ctrl+C disconnects this keeper.');
  timer = setInterval(() => {
    client.ping().catch(error => {
      console.error('MCP connection lost:', error.message);
      void close().then(() => process.exit(1));
    });
  }, 30_000);
} catch (error) {
  console.error(error.message);
  await close();
  process.exitCode = 1;
}
