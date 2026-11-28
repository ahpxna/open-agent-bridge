import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {expect, it} from 'vitest';
import {z} from 'zod';
import {lenientInput, runArgonCall} from '../mcp/argon-tools.js';
import {installCompactToolHelp} from '../mcp/tool-help.js';

it('lets a chat started on an older build pass actions that only the newer build knows', async () => {
  let stale = false;
  const seen: unknown[] = [];
  const server = new McpServer({name: 'old-bridge', version: '1'});
  const help=installCompactToolHelp(server);
  server.registerTool('argon_job', {description: 'd', inputSchema: lenientInput({id: z.string(), action: z.enum(['status', 'clarify'])}, () => stale)},
    async input => { seen.push(input); return {content: [{type: 'text' as const, text: 'ok'}]}; });
  const client = new Client({name: 't', version: '1'}), [tc, ts] = InMemoryTransport.createLinkedPair();
  await server.connect(ts); await client.connect(tc);

  // The chat still sees the schema it started with.
  const {tools} = await client.listTools();
  expect(tools[0].description).toContain('agent_bridge_guide');
  expect(help('argon_job')).toEqual({tool:'argon_job',description:'d'});
  expect((tools[0].inputSchema.properties as Record<string, {enum?: string[]}>).action.enum).toEqual(['status', 'clarify']);

  // Same build: the old schema is enforced as before.
  const old = await client.callTool({name: 'argon_job', arguments: {id: 'j', action: 'revise'}}).catch((e: Error) => ({isError: true, content: [{type: 'text', text: e.message}]}));
  expect(old.isError).toBe(true);
  expect(JSON.stringify(old.content)).toContain('Invalid enum value');
  expect(seen).toEqual([]);

  // After a rebuild, the call reaches the handler (which forwards it to the new build) untouched.
  stale = true;
  const fresh = await client.callTool({name: 'argon_job', arguments: {id: 'j', action: 'revise', text: 'note'}});
  expect(fresh.isError).toBeFalsy();
  expect(seen).toEqual([{id: 'j', action: 'revise', text: 'note'}]);
  await client.close(); await server.close();
});

it('checks the arguments against the current build in the fresh process', async () => {
  const prev = process.env.OAB_ARGON_CHILD;
  process.env.OAB_ARGON_CHILD = '1';
  try {
    const out = await runArgonCall(JSON.stringify({name: 'argon_job', input: {id: 'j', action: 'bogus'}, agent: {agentId: 'a'}, registryUrl: 'http://127.0.0.1:9'}));
    const r = JSON.parse(out.slice(out.indexOf(' ') + 1)) as {isError?: boolean; content: Array<{text: string}>};
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^Input validation error: Invalid arguments for tool argon_job: action: Invalid enum value/);
  } finally {
    if (prev === undefined) delete process.env.OAB_ARGON_CHILD; else process.env.OAB_ARGON_CHILD = prev;
  }
});
