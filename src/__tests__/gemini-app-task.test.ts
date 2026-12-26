import {describe, expect, it} from 'vitest';
import {resolveTaskFolder} from '../gemini-web/gemini-app-task.js';

const repos = ['cig-amf-main', 'cig_amf', 'job-apply-os', 'pki-sentinel'].map(n => '/Users/me/' + n);
const pick = (o: {folder?: string; meeting?: string; cwd?: string; prompt?: string}) => resolveTaskFolder({
  cwd: '/tmp', prompt: '', ...o, home: '/Users/me', repos: () => repos,
  isDir: p => ['/Users/me', '/Users/me/AgentBridge', '/Users/me/Documents', ...repos].includes(p),
});

describe('Gemini app task folder', () => {
  it('takes the explicit folder first, by path or by name under home', () => {
    expect(pick({folder: 'pki-sentinel', meeting: '/Users/me/job-apply-os/gemini.md'})).toBe('/Users/me/pki-sentinel');
    expect(pick({folder: '~/cig_amf'})).toBe('/Users/me/cig_amf');
    expect(() => pick({folder: 'missing'})).toThrow(/missing/);
  });
  it('then the TASK project, the current repo, and the one repo the prompt names', () => {
    expect(pick({meeting: '/Users/me/job-apply-os/gemini.md', cwd: '/Users/me/pki-sentinel'})).toBe('/Users/me/job-apply-os');
    expect(pick({cwd: '/Users/me/pki-sentinel/services/api'})).toBe('/Users/me/pki-sentinel');
    expect(pick({cwd: '/Users/me/Documents', prompt: 'Fix the tests in cig_amf, please'})).toBe('/Users/me/cig_amf');
  });
  it('refuses to guess between repos or to connect the whole home folder', () => {
    expect(() => pick({prompt: 'compare pki-sentinel with cig_amf'})).toThrow(/pki-sentinel/);
    expect(() => pick({prompt: 'fix the bug'})).toThrow(/--folder/);
    expect(() => pick({folder: '~'})).toThrow(/home/);
  });
});
