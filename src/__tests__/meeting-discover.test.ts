import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discoverMeetingFiles } from '../gemini-web/meeting-watch.js';

describe('discoverMeetingFiles', () => {
  it('finds gemini.md in home and project folders while skipping hidden and system dirs', () => {
    const root = mkdtempSync(join(tmpdir(), 'oab-discover-'));
    try {
      writeFileSync(join(root, 'gemini.md'), '# root\n');
      mkdirSync(join(root, 'AgentBridge'));
      writeFileSync(join(root, 'AgentBridge', 'gemini.md'), '# ab\n');
      mkdirSync(join(root, 'job-apply-os'));
      writeFileSync(join(root, 'job-apply-os', 'gemini.md'), '# job\n');
      mkdirSync(join(root, '.hidden'));
      writeFileSync(join(root, '.hidden', 'gemini.md'), '# skip\n');
      mkdirSync(join(root, 'Library'));
      writeFileSync(join(root, 'Library', 'gemini.md'), '# skip\n');

      const files = discoverMeetingFiles(root).sort();
      expect(files).toEqual([
        join(root, 'AgentBridge', 'gemini.md'),
        join(root, 'gemini.md'),
        join(root, 'job-apply-os', 'gemini.md'),
      ].sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
