import {appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, it} from 'vitest';
import {ChatReader, codexEvents, conversation, currentTurn} from '../gemini-web/chat-view.js';
import {buildInjectionPrompt} from '../client/injection-prompt.js';
import type {ChannelMessage} from '../types/messages.js';

const home = mkdtempSync(join(tmpdir(), 'chat-view-'));
afterEach(() => rmSync(home, {recursive: true, force: true}));
const id = '11111111-2222-3333-4444-555555555555', timestamp = '2026-12-25T10:00:00Z';
const user = (text: string) => ({type: 'user', timestamp, origin: {kind: 'human'}, message: {content: text}});
const assistant = (...content: object[]) => ({type: 'assistant', timestamp, message: {content}});
const lines = (...rows: object[]) => rows.map(r => JSON.stringify(r) + '\n').join('');

it('follows a Claude chat as it grows and keeps the user apart from other chats', () => {
  const dir = join(home, '.claude', 'projects', '-repo'), path = join(dir, id + '.jsonl');
  mkdirSync(dir, {recursive: true});
  writeFileSync(path, lines(
    user('Fix it'), assistant({type: 'text', text: 'Looking'}, {type: 'tool_use', name: 'Bash', input: {description: 'List files'}}),
    {type: 'user', timestamp, message: {content: [{type: 'tool_result', content: 'secret output'}]}}, assistant({type: 'text', text: 'Fixed'})));
  const reader = new ChatReader(home), read = () => reader.events('claude', id)!;
  expect(conversation(read(), false).map(e => e.text)).toEqual(['Fix it', 'Fixed']);
  expect(conversation(read(), true).map(e => e.text)).toEqual(['Fix it']);
  expect(JSON.stringify(read())).not.toContain('secret output');

  const next = lines({type: 'attachment', timestamp, attachment: {type: 'queued_command', prompt: 'x', origin: {kind: 'peer', name: 'Codex', body: 'Review?'}}},
    assistant({type: 'text', text: 'Reviewed'}));
  appendFileSync(path, next.slice(0, 40));
  expect(read()).toHaveLength(4);
  appendFileSync(path, next.slice(40));
  expect(currentTurn(read()).map(e => [e.kind, e.from, e.text])).toEqual([['in', 'Codex', 'Review?'], ['say', undefined, 'Reviewed']]);
  expect(conversation(read(), false).map(e => e.text)).toEqual(['Fix it', 'Fixed']);
  expect(reader.events('claude', '../../etc/passwd')).toBeUndefined();
});

it('names the chat behind a bridge message in a Codex transcript', () => {
  const content = buildInjectionPrompt({messageId: 'm', conversationId: 'c', fromAgentId: 'client-claude-1', fromAgentName: 'Claude (repo)',
    toAgentId: 'client-codex-1', kind: 'chat', content: 'Please check', createdAt: 1} as ChannelMessage);
  const row = (type: string, text: string) => ({type: 'event_msg', timestamp, payload: {type: 'item_completed', item: {type, content: [{type: 'text', text}]}}});
  expect(codexEvents(row('UserMessage', content))).toMatchObject([{kind: 'in', text: 'Please check'}]);
  expect(codexEvents(row('UserMessage', content))[0]!.from).toMatch(/^Claude/);
  expect(codexEvents(row('UserMessage', 'Hi'))).toMatchObject([{from: 'user', text: 'Hi'}]);
  expect(codexEvents(row('AgentMessage', 'Hello'))).toMatchObject([{kind: 'say', text: 'Hello'}]);
});
