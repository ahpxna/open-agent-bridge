import {dirname, join} from 'node:path';
import {GeminiWebStore} from './store.js';
import {interruptCodexRuns} from './dispatcher.js';

/**
 * User takeover of the pipeline for one project (its repository, all worktrees) or for
 * everything. While held, the relay sends nothing to that project's Codex chat or Gemini
 * chat; queued work waits. Running headless Codex runs there are interrupted at once (the
 * partial turn is saved) and re-run after the hold ends.
 */
export async function takeOver(statePath: string, path: string | 'all', minutes: number, by: string) {
  const s = new GeminiWebStore(statePath);
  let hold: {scope: string; until: number};
  try { hold = s.hold(path, minutes, by); } finally { s.close(); }
  const covers = (cwd: string) => {
    if (hold.scope === 'all') return true;
    const scope = GeminiWebStore.holdScope(cwd);
    return scope === hold.scope || scope.startsWith(hold.scope + '/');
  };
  const interrupted = await interruptCodexRuns(join(dirname(statePath), 'astra-runs'), statePath + '.dispatch.sqlite', covers);
  return {
    held: hold.scope, until: new Date(hold.until).toLocaleString(), interruptedCodexRuns: interrupted,
    note: 'You have the Codex and Gemini chats of this scope to yourself. The bridge queues its work and resumes it (including interrupted runs) when you run oab-release or the hold expires. Gemini: press Stop in its app yourself if you also want to stop a running Gemini task.',
  };
}
export function giveBack(statePath: string, path: string | 'all') {
  const s = new GeminiWebStore(statePath);
  try { return {released: s.release(path), scope: GeminiWebStore.holdScope(path), stillHeld: s.holds()}; } finally { s.close(); }
}
export function listHolds(statePath: string) {
  const s = new GeminiWebStore(statePath);
  try { return s.holds().map(h => ({...h, until: new Date(h.until).toLocaleString()})); } finally { s.close(); }
}
