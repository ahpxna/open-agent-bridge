import {mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, it} from 'vitest';
import {ArgonJobs} from '../gemini-web/jobs.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {decodeCursor, encodeCursor, pageContext, PAGE_BYTES, type FileEdit} from '../gemini-web/worker-io.js';
import type {AgentRegistration} from '../types/messages.js';

const clean: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (clean.length) await clean.pop()!(); });

// About 100 KB of code, like the AppOS files Gemini could not read past 32 KB.
const big = Array.from({length: 2600}, (_, i) => `def step_${i}(x):  # résumé ${i}\n    return x + ${i}\n`).join('');

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'worker-pages-'))), path = join(root, 'queue'), dir = join(root, 'AppOS'), home = join(root, 'home');
  mkdirSync(dir); mkdirSync(home);
  writeFileSync(join(dir, 'big.py'), big);
  writeFileSync(join(dir, 'small.txt'), 'small\n');
  writeFileSync(join(dir, 'CLAUDE.md'), Array.from({length: 300}, (_, i) => `- project rule ${i}: keep it exact\n`).join(''));
  const rulesHome = process.env.OAB_RULES_HOME;
  process.env.OAB_RULES_HOME = home;
  const n = new NativeWorkflow(path + '.native.sqlite'), s = new GeminiWebStore(path);
  clean.push(() => {
    s.close(); n.close(); rmSync(root, {recursive: true, force: true});
    if (rulesHome === undefined) delete process.env.OAB_RULES_HOME; else process.env.OAB_RULES_HOME = rulesHome;
  });
  n.enable();
  const claude = {agentId: 'claude-a', projectPath: dir, identity: 'global', sessionContext: {provider: 'claude', sessionId: '11111111-1111-4111-8111-111111111111'}} as AgentRegistration;
  const codex = {...claude, agentId: 'codex-a', sessionContext: {provider: 'codex', sessionId: '22222222-2222-4222-8222-222222222222'}} as AgentRegistration;
  n.bind({project: dir, folder: dir, title: 'AppOS', account: 'test', status: 'active', evidence: 'fixture'});
  const plan = n.create(claude, codex.sessionContext!.sessionId, 'docs-qa', {objective: 'Fix the docs QA bugs', acceptance: ['tests pass'], constraints: [], paths: ['big.py', 'small.txt', 'new.txt']});
  n.confirm(plan.id, claude, plan.hash);
  const {id} = await new ArgonJobs(s, claude, async m => m, n).submit('docs-qa', 'Use the existing context', undefined, plan.id) as {id: string};
  const lease = s.claim(900_000, id)!, grant = s.workerGrant(id, lease.token!);
  for (const st of ['submitting', 'submitted'] as const) s.checkpointNative(id, lease.token!, st, 'AppOS', dir, 'Task', 'Argon', 'not-exposed', 'test');
  const context = (paths: string[] = [], lean?: boolean, knownRulesHash?: string) =>
    s.workerContext(id, grant.capability, paths, lean, knownRulesHash);
  const complete = (summary: string, edits: FileEdit[], files: Array<{path: string; content: string}> = []) =>
    s.workerComplete(id, grant.capability, summary, files, [], [], edits);
  return {n, s, claude, dir, id, grant, context, complete};
}

it('pages a context larger than Gemini\'s 32 KB tool result, so every rule and byte of a 100 KB file arrives', async () => {
  const f = await fixture();
  const pages: Array<Record<string, any>> = [];
  const paths = ['big.py', 'small.txt'];
  let page = pageContext(f.context(paths) as Record<string, unknown>, paths);
  for (;;) {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(PAGE_BYTES);
    pages.push(page);
    if (!page.next) break;
    const cursor = decodeCursor((page.next as {cursor: string}).cursor);
    page = pageContext(f.context(cursor.paths, cursor.lean) as Record<string, unknown>, cursor.paths, cursor);
  }
  expect(pages.length).toBeGreaterThanOrEqual(4);
  expect(pages[0]).toMatchObject({objective: 'Fix the docs QA bugs', request: expect.stringContaining('Use the existing context')});
  expect(pages[0].workerRules.join(' ')).toContain('cursor=next.cursor');
  expect(pages.slice(1).every(p => p.objective === undefined && p.untrusted === true)).toBe(true);

  // Parts join back into the exact rule and file text, in order and without gaps.
  const files = pages.flatMap(p => p.files ?? []), rules = pages.flatMap(p => p.projectRules ?? []);
  const parts = files.filter((x: any) => x.path === 'big.py');
  expect(parts.length).toBeGreaterThan(3);
  expect(parts.map((x: any) => x.content).join('')).toBe(big);
  parts.forEach((x: any, i: number) => expect(x.startLine).toBe(i ? parts[i - 1].endLine + 1 : 1));
  expect(parts.at(-1).endLine).toBe(parts[0].totalLines);
  expect(files.find((x: any) => x.path === 'small.txt')).toEqual(expect.objectContaining({content: 'small\n'}));
  expect(rules.filter((x: any) => x.path.endsWith('CLAUDE.md')).map((x: any) => x.content).join('')).toContain('project rule 299: keep it exact');
  const knownRulesHash=pages[0].rulesHash;
  expect(knownRulesHash).toMatch(/^[a-f0-9]{64}$/);
  expect(pages[0].ruleRefs.every((ref:any)=>ref.path&&ref.sha256&&!('content' in ref))).toBe(true);
  const cachedPaths = ['big.py'];
  let cached = pageContext(f.context(cachedPaths, undefined, knownRulesHash) as Record<string, unknown>, cachedPaths);
  expect(cached.projectRules).toEqual([]);
  const cachedParts: unknown[] = [];
  for (;;) {
    expect(Buffer.byteLength(JSON.stringify(cached))).toBeLessThanOrEqual(PAGE_BYTES);
    cachedParts.push(...cached.files ?? []);
    expect(cached.projectRules ?? []).toEqual([]);
    if (!cached.next) break;
    const cursor = decodeCursor((cached.next as {cursor: string}).cursor);
    cached = pageContext(f.context(cursor.paths, cursor.lean, knownRulesHash) as Record<string, unknown>, cursor.paths, cursor);
  }
  expect(cachedParts.map((part: any) => part.content).join('')).toBe(big);
  expect((f.context([], undefined, '0'.repeat(64)) as {projectRules: unknown[]}).projectRules.length).toBeGreaterThan(0);
  expect(Buffer.byteLength('@argon-worker '+f.grant.prompt)).toBeLessThan(800);
  expect(() => decodeCursor('not-a-cursor')).toThrow('Invalid context cursor');
});

it('builds whole files from exact-text edits, so a large file never has to be sent back whole', async () => {
  const f = await fixture();
  f.context();
  const edits = [
    {path: 'big.py', oldText: 'def step_10(x):  # résumé 10\n    return x + 10\n', newText: 'def step_10(x):  # résumé 10\n    return x + 1000\n'},
    // Applied to the text as edited so far (step 1000 has the same return line, so the def line keeps it unique).
    {path: 'big.py', oldText: '# résumé 10\n    return x + 1000\n', newText: '# résumé 10\n    return x * 1000\n'},
  ];
  const fail = (e: FileEdit, why: string) => expect(() => f.complete('s', [e])).toThrow(why);
  fail({path: 'big.py', oldText: 'no such text', newText: 'x'}, 'was not found');
  fail({path: 'big.py', oldText: '    return x + 1', newText: 'x'}, 'occurs more than once');
  fail({path: 'new.txt', oldText: 'a', newText: 'b'}, 'does not exist yet');
  fail({path: 'other.py', oldText: 'a', newText: 'b'}, 'outside agreed scope');
  expect(() => f.complete('s', edits.slice(0, 1), [{path: 'big.py', content: 'x'}])).toThrow('in both files and edits');
  expect(f.s.get(f.id)?.state).toBe('submitted');

  writeFileSync(join(f.dir,'big.py'),'Concurrent newer source\n');
  renameSync(f.dir,f.dir+'-moved');
  expect(f.context(['small.txt'])).toMatchObject({stale: expect.stringContaining('pinned plan base')});
  const done = f.complete('Fixed step 10', edits, [{path: 'new.txt', content: 'new\n'}]);
  expect(done).toMatchObject({state: 'completed', queuedForReview: true,stale:true});
  const change = f.n.changes(f.claude).at(-1)!;
  expect(change.stale).toBe(true);
  expect(change.files).toEqual([{path: 'new.txt', content: 'new\n'}, {path: 'big.py', content: big.replace('# résumé 10\n    return x + 10\n', '# résumé 10\n    return x * 1000\n')}]);
  // The identical retry after a lost response is still safe.
  expect(f.complete('Fixed step 10', edits, [{path: 'new.txt', content: 'new\n'}])).toMatchObject({state: 'completed'});

  // Pre-snapshot plans cannot reconstruct an old base; keep the exact edits as review data.
  const legacy=await fixture();legacy.context();
  (legacy.n as any).db.exec('DELETE FROM native_base_files');
  writeFileSync(join(legacy.dir,'big.py'),'New source with no old snapshot\n');
  const kept=legacy.complete('Legacy stale edits',edits,[{path:'new.txt',content:'kept\n'}]);
  expect(kept).toMatchObject({state:'completed',queuedForReview:true,stale:true});
  const legacyChange=legacy.n.changes(legacy.claude).at(-1)!;
  expect(legacyChange).toMatchObject({stale:true,files:[{path:'new.txt',content:'kept\n'}]});
  expect(JSON.parse(legacyChange.result)).toMatchObject({unreconstructedEdits:edits,reconstructionError:expect.stringContaining('Source changed')});
  expect(legacy.complete('Legacy stale edits',edits,[{path:'new.txt',content:'kept\n'}])).toEqual(kept);
});

it('keeps the work Gemini attaches to a block as the job result, instead of only in its chat', async () => {
  const f = await fixture();
  f.context();
  const details = '--- a/big.py\n+++ b/big.py\n@@ -21 +21 @@\n-    return x + 10\n+    return x * 1000\n';
  expect(f.s.workerBlock(f.id, f.grant.capability, 'Could not submit', details)).toMatchObject({state: 'blocked', detailsKept: true});
  const job = f.s.get(f.id)!;
  expect(job.detail).toContain(`argon_job(action="result", id="${f.id}")`);
  expect(JSON.parse(job.result!)).toMatchObject({blocked: true, reason: 'Could not submit', details});
  expect(new ArgonJobs(f.s, f.claude, async m => m, f.n).result(f.id).text).toContain('return x * 1000');
});

it('always moves on, even when one line is larger than a page', () => {
  const text = 'x'.repeat(30_000) + '\nend\n';
  const ctx = {jobId: 'j', objective: 'o', files: [{path: 'min.js', content: text, sha256: 'h'}]};
  let page = pageContext(ctx, ['min.js'], undefined, 6_000), joined = '', turns = 0;
  for (;;) {
    joined += (page.files as Array<{content: string}>).map(x => x.content).join('');
    if (!page.next || ++turns > 50) break;
    page = pageContext(ctx, ['min.js'], decodeCursor((page.next as {cursor: string}).cursor), 6_000);
  }
  expect(joined).toBe(text);
  expect(() => decodeCursor(encodeCursor({paths: ['a'], item: 0, line: 0, page: 1}).slice(3))).toThrow('Invalid context cursor');
});
