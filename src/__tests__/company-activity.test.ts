import {afterEach, describe, expect, it} from 'vitest';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collectLiveOfficeState} from '../gemini-web/company-activity.js';
import type {CompanyState} from '../gemini-web/company-router.js';
import type {AgentRegistration, ChannelAck, ChannelMessage, ChannelConversationSnapshot} from '../types/messages.js';

const now = 1_800_000_000_000;
const state: CompanyState = {
  version: 1, poolSize: 100, defaultChair: {role: 'gemini', id: 'c_d49651caadc65d24'},
  projectChairs: {}, resting: [], staff: [],
};
const peer = 'client-chatgpt-test';
const roots: string[] = [];
function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'office-activity-')));
  roots.push(home);
  const runtimeDir = join(home, 'runtime');
  mkdirSync(runtimeDir);
  return {home, runtimeDir, state, clients: [], debugEvents: [], now};
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true}); });

function ask(project: string, thread: string, createdAt = now - 60_000, messageId = thread): ChannelMessage {
  return {conversationId: 'gpt-' + thread, messageId, fromAgentId: 'cli-gpt-shell', toAgentId: peer,
    kind: 'chat', content: 'private prompt', expectsResponse: true, createdAt,
    meta: {projectPath: project, thread}, identity: 'global'};
}
function ack(message: ChannelMessage, state: ChannelAck['state'], timestamp = now - 30_000, actorId = peer): ChannelAck {
  return {conversationId: message.conversationId, messageId: message.messageId, state, timestamp,
    actorId, actorType: actorId === peer ? 'bridge' : 'registry'};
}
function snapshot(message: ChannelMessage, acknowledgements: ChannelAck[] = []): ChannelConversationSnapshot {
  return {conversationId: message.conversationId, messages: [message], acknowledgements};
}
describe('live company activity', () => {
  it('projects one employee per ChatGPT thread with peer progress and terminal expiry', () => {
    const f = fixture(), project = join(f.home, 'repo');
    const queued = ask(project, 'queued');
    const working = ask(project, 'working');
    const done = ask(project, 'done');
    const failed = ask(project, 'failed');
    const old = ask(project, 'old', now - 20 * 60_000);
    const repeated = ask(project, 'working', now - 15_000, 'second');
    const doneReply: ChannelMessage = {...done, messageId: 'reply', fromAgentId: peer,
      toAgentId: done.fromAgentId, replyTo: done.messageId, expectsResponse: false, createdAt: now - 1_000};
    const chatgptConversations = [
      snapshot(queued, [ack(queued, 'delivered_to_bridge', now - 10_000, 'registry')]),
      {...snapshot(working, [ack(working, 'delivered_to_bridge')]), messages: [working, repeated]},
      {...snapshot(done), messages: [done, doneReply]},
      snapshot(failed, [ack(failed, 'failed')]),
      snapshot(old, [ack(old, 'answered', now - 10 * 60_000 - 1)]),
    ];
    const result = collectLiveOfficeState({...f, chatgptConversations});
    const staff = result.liveAgents.filter(a => a.provider === 'chatgpt');
    expect(staff.map(a => [a.name, a.status, a.busy, a.lastUpdate])).toEqual([
      ['queued', 'queued', true, now - 10_000],
      ['working', 'working', true, now - 30_000],
      ['done', 'done', false, now - 1_000],
      ['failed', 'failed', false, now - 30_000],
    ]);
    expect(result.activeProjects).toEqual(['/repo']);
    expect(result.liveActivity.filter(e => e.source === 'registry')).toHaveLength(4);
    expect(JSON.stringify(result)).not.toContain('private prompt');
    const after = collectLiveOfficeState({...f, chatgptConversations, now: now + 10 * 60_000});
    expect(after.liveAgents.filter(a => a.provider === 'chatgpt').map(a => a.name)).toEqual(['queued', 'working']);
  });

  it('groups linked worktrees without replacing exact routing paths, and removes stale offline clients', () => {
    const f = fixture(), main = join(f.home, 'main'), worktree = join(f.home, 'audit');
    const gitDir = join(main, '.git', 'worktrees', 'audit');
    mkdirSync(gitDir, {recursive: true});
    mkdirSync(worktree);
    writeFileSync(join(worktree, '.git'), 'gitdir: ' + gitDir + '\n');
    writeFileSync(join(gitDir, 'commondir'), '../..\n');
    const stale = {
      agentId: 'stale-claude', name: 'Claude', projectPath: join(f.home, 'stale'), identity: 'global',
      sessionContext: {provider: 'claude', sessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'},
      registeredAt: now - 25 * 3600_000, lastHeartbeat: now - 25 * 3600_000, offline: true,
    } as AgentRegistration;
    const result = collectLiveOfficeState({...f, clients: [stale],
      chatgptConversations: [snapshot(ask(main, 'main')), snapshot(ask(worktree, 'audit'))]});
    expect(result.activeProjects).toEqual(['/main']);
    expect(result.liveAgents.filter(a => a.provider === 'chatgpt').map(a => [a.projectPath, a.projectName]))
      .toEqual([[main, '/main'], [worktree, '/main']]);
    expect(result.liveAgents.some(a => a.agentId === 'stale-claude')).toBe(false);
  });
});
