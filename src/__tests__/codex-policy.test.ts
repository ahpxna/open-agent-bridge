import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, expect, it} from 'vitest';
import {codexAllowed, codexEffort, codexPolicyLoader} from '../gemini-web/codex-policy.js';

describe('codex policy', () => {
  it('allows every project when the policy file is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oab-policy-'));
    try {
      const load = codexPolicyLoader(join(dir, 'missing.json'));
      const p = load();
      expect(p.allowProjects).toBeNull();
      expect(codexAllowed(p, '/Users/example/job-apply-os')).toBe(true);
      expect(codexAllowed(p, '/Users/example/other-project')).toBe(true);
      expect(p.effort).toEqual({confirm: 'medium', audit: 'high', default: 'high'});
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('matches exact allowlisted folder and subfolders, but rejects sibling prefixes and other folders', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oab-policy-'));
    try {
      const allowed = join(dir, 'job-apply-os');
      const sub = join(allowed, 'packages', 'worker');
      const sibling = join(dir, 'job-apply-os-x');
      const other = join(dir, 'agent-bridge');
      mkdirSync(sub, {recursive: true});
      mkdirSync(sibling, {recursive: true});
      mkdirSync(other, {recursive: true});
      const file = join(dir, 'codex-policy.json');
      writeFileSync(file, JSON.stringify({allowProjects: [allowed]}));
      const p = codexPolicyLoader(file)();
      expect(codexAllowed(p, allowed)).toBe(true);
      expect(codexAllowed(p, sub)).toBe(true);
      expect(codexAllowed(p, sibling)).toBe(false);
      expect(codexAllowed(p, other)).toBe(false);
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('fails closed (allows no project) on an invalid JSON file and picks up edits without re-creating the loader', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oab-policy-'));
    try {
      const file = join(dir, 'codex-policy.json');
      writeFileSync(file, '{not valid json');
      const load = codexPolicyLoader(file);
      expect(codexAllowed(load(), '/any/project')).toBe(false);
      expect(load().allowProjects).toEqual([]);

      // Edit file in place without re-creating `load`:
      writeFileSync(file, JSON.stringify({allowProjects: ['/allowed/one'], effort: {confirm: 'low', audit: 'xhigh', default: 'medium'}}));
      const updated = load();
      expect(codexAllowed(updated, '/allowed/one')).toBe(true);
      expect(codexAllowed(updated, '/allowed/one/nested')).toBe(true);
      expect(codexAllowed(updated, '/allowed/two')).toBe(false);
      expect(updated.effort).toEqual({confirm: 'low', audit: 'xhigh', default: 'medium'});
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it("accepts 'ultra' only when set explicitly; unknown values fall back to the defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), 'oab-policy-'));
    try {
      const file = join(dir, 'codex-policy.json');
      writeFileSync(file, JSON.stringify({
        allowProjects: ['/proj'],
        effort: {confirm: 'ULTRA', audit: 'ultra', default: 'maximum'},
      }));
      const p = codexPolicyLoader(file)();
      expect(p.effort).toEqual({confirm: 'medium', audit: 'ultra', default: 'high'});
      expect(codexEffort(p, 'confirm')).toBe('medium');
      expect(codexEffort(p, 'audit')).toBe('ultra');
      expect(codexEffort(p, 'default')).toBe('high');
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('reads the tracker thread as a lowercase id and fails closed on anything else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oab-policy-'));
    try {
      const file = join(dir, 'codex-policy.json'), load = codexPolicyLoader(file);
      writeFileSync(file, JSON.stringify({allowProjects: ['/proj'], trackerProject: '/proj/cha', trackerThread: '01A15485-E8FB-79F2-944E-FF9D49D36B13'}));
      expect(load()).toMatchObject({trackerProject: '/proj/cha', trackerThread: '01a15485-e8fb-79f2-944e-ff9d49d36b13'});
      writeFileSync(file, JSON.stringify({allowProjects: ['/proj']}));
      expect(codexPolicyLoader(file)().trackerThread).toBeNull();
      writeFileSync(file, JSON.stringify({allowProjects: ['/proj'], trackerThread: 'latest'}));
      expect(codexPolicyLoader(file)().allowProjects).toEqual([]);
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });
});
