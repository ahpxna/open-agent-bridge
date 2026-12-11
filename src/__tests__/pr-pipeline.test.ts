import {mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {
  readCheckpoint, recoverInterruptedPipeline, writeCheckpoint, type PipelineJournal,
} from '../pipeline/pr-coordinator.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, {recursive: true, force: true});
});

describe('PR pipeline checkpoint recovery', () => {
  it('does not replay an uncertain send or an interrupted check after restart', () => {
    const runDir = mkdtempSync(join(tmpdir(), 'oab-pr-pipeline-'));
    roots.push(runDir);
    const journal = {
      version: 1,
      id: 'prp-checkpoint-test',
      fingerprint: 'f'.repeat(64),
      configFingerprint: 'c'.repeat(64),
      task: 'task-2037',
      repo: 'owner/repo',
      baseBranch: 'main',
      baseSha: 'a'.repeat(40),
      createdAt: '2026-12-03T00:00:00.000Z',
      updatedAt: '2026-12-03T00:00:00.000Z',
      notice: {logged: false, wakeAttempted: false},
      activeCheck: {pieceId: 'p01', head: 'b'.repeat(40), round: 1},
      pieces: [
        {
          id: 'p01', thread: 'implementation', branch: 'feat/implementation', role: 'implementation',
          round: 1, state: 'REVIEWING', testStatus: 'passed', reviewStatus: 'pending',
          sendState: 'sent', sendAttempts: 1,
          ask: {conversationId: 'gpt-implementation', messageId: 'message-1', peer: 'client-chatgpt-1'},
          evidence: [],
        },
        {
          id: 'p02', thread: 'uncertain-send', branch: 'feat/uncertain-send', role: 'implementation',
          round: 0, state: 'QUEUED', testStatus: 'pending', reviewStatus: 'pending',
          sendState: 'sending', sendAttempts: 1, evidence: [],
        },
      ],
    } as unknown as PipelineJournal;

    writeCheckpoint(runDir, journal);
    expect(statSync(join(runDir, 'checkpoint.json')).mode & 0o777).toBe(0o600);
    const resumed = readCheckpoint(runDir);
    expect(recoverInterruptedPipeline(resumed)).toBe(true);
    expect(resumed.activeCheck).toBeUndefined();
    expect(resumed.pieces[0]).toMatchObject({
      state: 'STUCK', testStatus: 'error', reviewStatus: 'error', sendState: 'sent', round: 1,
    });
    expect(resumed.pieces[1]).toMatchObject({
      state: 'WAITING_PR', sendState: 'unknown', sendAttempts: 1,
    });

    writeCheckpoint(runDir, resumed);
    const secondResume = readCheckpoint(runDir);
    expect(recoverInterruptedPipeline(secondResume)).toBe(false);
    expect(secondResume.pieces[1]?.sendState).toBe('unknown');
    expect(secondResume.pieces[1]?.sendAttempts).toBe(1);
  });
});
