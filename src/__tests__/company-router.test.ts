import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {autoSelectTools, CompanyRouter, matchStaffSlot} from '../gemini-web/company-router.js';

let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, {recursive: true, force: true});
  dir = '';
});

describe('CompanyRouter black-box routing', () => {
  it('auto-selects @github, @websearch, and @browser from task intent', () => {
    expect(autoSelectTools('Review PR #5 and fix TypeScript bug in src/relay.ts')).toContain('@github');
    expect(autoSelectTools('Tra cứu tài liệu mới nhất so sánh pricing')).toContain('@websearch');
    expect(autoSelectTools('Mở https://chatgpt.com kiểm tra DOM selector')).toContain('@browser');
    expect(autoSelectTools('Summarize these 3 bullets')).toEqual([]);
  });

  it('reuses the staff chat ID with matching project and topic context instead of spawning random chats', () => {
    const first = matchStaffSlot([], {
      project: '/Users/phanan/AgentBridge',
      topic: 'relay-wake',
      task: 'Fix gemini-web-wake quota retry in src/gemini-web/gemini-web-wake.ts',
      now: 1000,
    });
    expect(first.reused).toBe(false);
    expect(first.tools).toContain('@github');

    const second = matchStaffSlot([first.slot], {
      project: '/Users/phanan/AgentBridge',
      task: 'Add unit test for gemini-web-wake quota backoff',
      now: 2000,
    });
    expect(second.reused).toBe(true);
    expect(second.slot.staffId).toBe(first.slot.staffId);
    expect(second.slot.thread).toBe(first.slot.thread);

    const otherProject = matchStaffSlot([first.slot], {
      project: '/Users/phanan/HackPrinceton',
      task: 'Check lidar roof mesh',
      now: 3000,
    });
    expect(otherProject.reused).toBe(false);
    expect(otherProject.slot.staffId).not.toBe(first.slot.staffId);
  });

  it('switches chair in one call, respects resting bosses, and writes centralized debug logs', () => {
    dir = mkdtempSync(join(tmpdir(), 'company-router-'));
    const router = new CompanyRouter(dir, () => 10_000);
    expect(() => router.setChair('codex', '', '/Users/phanan/AgentBridge')).toThrow('explicit chat ID');
    router.setChair('claude', 'sess-claude-1', '/Users/phanan/AgentBridge');
    expect(router.resolveChair('/Users/phanan/AgentBridge')).toEqual({role: 'claude', id: 'sess-claude-1'});

    router.setResting('claude', true);
    expect(router.resolveChair('/Users/phanan/AgentBridge').role).toBe('gemini');

    const delegated = router.commitDelegation({
      project: '/Users/phanan/AgentBridge',
      task: 'Audit PR #6 in repo',
    });
    expect(delegated.tools).toContain('@github');
    const logs = router.recentDebug(10);
    expect(logs.map(l => l.action)).toEqual(['delegate', 'chair_rest', 'chair_set']);
  });
});
