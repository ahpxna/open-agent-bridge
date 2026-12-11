import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {
  closeSync, constants, existsSync, fsyncSync, fstatSync, lstatSync, mkdirSync,
  openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {askChatGPT, buildPrompt, type ChatGPTAsk} from '../client/chatgpt-ask.js';
import type {CallContext} from '../gemini-web/company-call.js';
import {appendLog, readRegularMeetingFile} from '../gemini-web/meeting-file.js';
import {companyRuntime} from '../gemini-web/company-roster.js';
import {enrichPromptWithAutoTool} from '../gemini-web/company-router.js';
import {requestTaskChairWake} from '../gemini-web/gemini-web-wake.js';
import {meetingRoom, parseMeetingFile} from '../gemini-web/meeting-watch.js';

export type PipelineState = 'READY' | 'STUCK' | 'QUEUED' | 'WAITING_PR' | 'TESTING' | 'REVIEWING' | 'WAITING_UPDATE';
export type GateStatus = 'pending' | 'passed' | 'failed' | 'error';
type SendState = 'not_sent' | 'sending' | 'sent' | 'pre_submit_failed' | 'unknown';
type WorkerRole = 'implementation' | 'verifier';

export interface PipelineManifestItem {
  thread: string;
  prompt: string;
  chatUrl?: string;
  branch: string;
  role?: WorkerRole;
}

interface PipelineConfig {
  repo: string;
  baseBranch: string;
  baseFailList: string[];
  testCommand: string;
  reviewPrompt: string;
  maxRounds: number;
  prWait?: {timeoutMs: number; pollIntervalMs: number};
}

interface PipelineEvidence {
  head: string;
  round: number;
  testStatus: GateStatus;
  reviewStatus: GateStatus;
  newFailures: string[];
  findings: string[];
  error?: string;
}

interface PipelinePiece {
  id: string;
  thread: string;
  branch: string;
  role: WorkerRole;
  round: number;
  state: PipelineState;
  testStatus: GateStatus;
  reviewStatus: GateStatus;
  sendState: SendState;
  sendAttempts: number;
  ask?: Pick<ChatGPTAsk, 'conversationId' | 'messageId' | 'peer'>;
  feedbackRound?: number;
  feedbackState?: 'sending' | 'sent' | 'unknown';
  feedbackAsk?: Pick<ChatGPTAsk, 'conversationId' | 'messageId' | 'peer'>;
  prUrl?: string;
  head?: string;
  checkedHead?: string;
  detail?: string;
  evidence: PipelineEvidence[];
}

export interface PipelineJournal {
  version: 1;
  id: string;
  fingerprint: string;
  configFingerprint: string;
  task: string;
  repo: string;
  baseBranch: string;
  baseSha: string;
  createdAt: string;
  updatedAt: string;
  pieces: PipelinePiece[];
  activeCheck?: {pieceId: string; head: string; round: number};
  notice: {logged: boolean; wakeAttempted: boolean};
}

export interface PipelineSummary {
  id: string;
  task: string;
  repo: string;
  baseBranch: string;
  state: PipelineState;
  createdAt: string;
  updatedAt: string;
  pieces: Array<{
    id: string;
    thread: string;
    branch: string;
    round: number;
    state: PipelineState;
    testStatus: GateStatus;
    reviewStatus: GateStatus;
    prUrl?: string;
    head?: string;
    detail?: string;
  }>;
}

export interface RunPrPipelineInput {
  items: unknown;
  task: string;
  file?: string;
  pipelinePath: string;
}

export interface RunPrPipelineResult {
  summary: PipelineSummary;
  summaryPath: string;
  resumed: boolean;
}

interface GhPullRequest {
  number: number;
  url: string;
  state: string;
  headRefName: string;
  headRefOid: string;
  headRepository?: {nameWithOwner?: string} | null;
  baseRefName: string;
  baseRefOid: string;
}

interface DiscoveredPr {url: string; head: string; branchHead: string}

interface VerifyPrResult {
  testStatus: Exclude<GateStatus, 'pending'>;
  reviewStatus: Exclude<GateStatus, 'pending'>;
  newFailures: string[];
  findings: string[];
  error?: string;
}

type VerifyPr = (
  input: {
    cwd: string;
    repo: string;
    base: string;
    head: string;
    baselineFailures: string[];
    testCommand: string;
    reviewPrompt: string;
  },
  onPhase: (phase: string, interim?: unknown) => void,
) => Promise<VerifyPrResult>;

class CheckerUnavailableError extends Error {}

const SHA_RE = /^[0-9a-f]{40}$/i;
const MAX_CONFIG_BYTES = 128_000;
const MAX_BASELINE_BYTES = 256_000;
const MAX_FINDINGS = 12;
const MAX_FINDING_CHARS = 600;
const MAX_FEEDBACK_CHARS = 6_000;

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function assertKeys(value: Record<string, unknown>, allowed: string[], label: string): void {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length) throw new Error(label + ' has unknown field(s): ' + unknown.join(', '));
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function readLocalText(path: string, maxBytes: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Local file is not a regular file or is too large: ' + path);
    return readFileSync(fd, 'utf8');
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Local file')) throw error;
    throw new Error('Cannot read local file: ' + path);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function validRef(value: string): boolean {
  return value.length > 0 && value.length <= 255 &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) &&
    !value.includes('..') && !value.includes('//') &&
    !value.endsWith('/') && !value.endsWith('.') && !value.startsWith('-');
}

function parseBaseline(value: unknown, configPath: string): string[] {
  let entries: unknown;
  if (Array.isArray(value)) {
    entries = value;
  } else if (typeof value === 'string' && value.trim()) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value.trim())) throw new Error('baseFailList must be an array or a local file path');
    const path = resolve(dirname(configPath), value);
    const raw = readLocalText(path, MAX_BASELINE_BYTES).trim();
    if (!raw) entries = [];
    else if (raw.startsWith('[')) {
      try { entries = JSON.parse(raw); }
      catch { throw new Error('baseFailList file contains invalid JSON'); }
    } else {
      entries = raw.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    }
  } else {
    throw new Error('baseFailList must be an array of IDs or a local file path');
  }
  if (!Array.isArray(entries)) throw new Error('baseFailList file must contain a JSON array or one ID per line');
  const result: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string' || !entry.trim() || entry.length > 500 || hasControlCharacters(entry)) {
      throw new Error('baseFailList contains an invalid test ID');
    }
    const id = entry.trim();
    if (!result.includes(id)) result.push(id);
    if (result.length > 5_000) throw new Error('baseFailList exceeds 5000 IDs');
  }
  return result;
}

function loadConfig(configPath: string): PipelineConfig {
  const path = resolve(configPath);
  const raw = readLocalText(path, MAX_CONFIG_BYTES);
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error('Pipeline config is not valid JSON'); }
  if (!isRecord(parsed)) throw new Error('Pipeline config must be a JSON object');
  assertKeys(parsed, ['repo', 'baseBranch', 'baseFailList', 'testCommand', 'reviewPrompt', 'maxRounds', 'prWait'], 'Pipeline config');

  const repo = parsed.repo;
  const baseBranch = parsed.baseBranch;
  const testCommand = parsed.testCommand;
  const reviewPrompt = parsed.reviewPrompt;
  if (typeof repo !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(repo)) {
    throw new Error('repo must be an exact owner/name');
  }
  if (typeof baseBranch !== 'string' || !validRef(baseBranch)) throw new Error('baseBranch is not a valid branch name');
  if (typeof testCommand !== 'string' || !testCommand.trim() || testCommand.length > 4_096 || testCommand.includes('\0')) {
    throw new Error('testCommand must be a non-empty local CLI command of at most 4096 characters');
  }
  if (typeof reviewPrompt !== 'string' || !reviewPrompt.trim() || reviewPrompt.length > 20_000) {
    throw new Error('reviewPrompt must be non-empty and at most 20000 characters');
  }

  const maxRounds = parsed.maxRounds === undefined ? 5 : parsed.maxRounds;
  if (!Number.isInteger(maxRounds) || (maxRounds as number) < 1 || (maxRounds as number) > 5) {
    throw new Error('maxRounds must be an integer from 1 through 5');
  }

  let prWait: PipelineConfig['prWait'];
  if (parsed.prWait !== undefined) {
    if (!isRecord(parsed.prWait)) throw new Error('prWait must be an object');
    assertKeys(parsed.prWait, ['timeoutMs', 'pollIntervalMs'], 'prWait');
    const timeoutMs = parsed.prWait.timeoutMs;
    const pollIntervalMs = parsed.prWait.pollIntervalMs === undefined ? 5_000 : parsed.prWait.pollIntervalMs;
    if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 1_000 || (timeoutMs as number) > 3_600_000) {
      throw new Error('prWait.timeoutMs must be between 1000 and 3600000');
    }
    if (!Number.isInteger(pollIntervalMs) || (pollIntervalMs as number) < 1_000 || (pollIntervalMs as number) > 30_000) {
      throw new Error('prWait.pollIntervalMs must be between 1000 and 30000');
    }
    prWait = {timeoutMs: timeoutMs as number, pollIntervalMs: pollIntervalMs as number};
  }

  return {
    repo, baseBranch, baseFailList: parseBaseline(parsed.baseFailList, path),
    testCommand: testCommand.trim(), reviewPrompt: reviewPrompt.trim(),
    maxRounds: maxRounds as number, ...(prWait ? {prWait} : {}),
  };
}

function validateManifest(value: unknown): PipelineManifestItem[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) {
    throw new Error('Pipeline manifest must be a non-empty array of at most 50 items');
  }
  const threads = new Set<string>();
  const branches = new Set<string>();
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new Error('Manifest item ' + index + ' must be an object');
    assertKeys(entry, ['thread', 'prompt', 'chatUrl', 'branch', 'role'], 'Manifest item ' + index);
    const thread = entry.thread;
    const prompt = entry.prompt;
    const branch = entry.branch;
    const role = entry.role === undefined ? 'implementation' : entry.role;
    const chatUrl = entry.chatUrl;
    if (typeof thread !== 'string' || !thread.trim() || thread.length > 160 || hasControlCharacters(thread)) {
      throw new Error('Manifest item ' + index + ' has an invalid thread alias');
    }
    const slug = thread.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!slug) throw new Error('Manifest item ' + index + ' has an empty ChatGPT thread alias');
    if (threads.has(slug)) throw new Error('Manifest thread aliases must be unique');
    threads.add(slug);
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 80_000) {
      throw new Error('Manifest item ' + index + ' has an invalid prompt');
    }
    if (typeof branch !== 'string' || !validRef(branch)) throw new Error('Manifest item ' + index + ' has an invalid PR head branch');
    if (branches.has(branch)) throw new Error('Manifest PR head branches must be unique');
    branches.add(branch);
    if (role !== 'implementation' && role !== 'verifier') throw new Error('Manifest role must be implementation or verifier');
    if (chatUrl !== undefined && (typeof chatUrl !== 'string' ||
      !/^https:\/\/chatgpt\.com\/c\/[0-9a-f-]{20,}(?:[/?#][^\s]*)?$/i.test(chatUrl))) {
      throw new Error('Manifest chatUrl must be an existing ChatGPT conversation URL');
    }
    return {
      thread: thread.trim(), prompt: prompt.trim(), branch,
      ...(chatUrl ? {chatUrl} : {}), role,
    };
  });
}

function ensureDirectory(path: string): void {
  mkdirSync(path, {recursive: true, mode: 0o700});
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Pipeline path is not a real directory: ' + path);
}

function assertContained(root: string, candidate: string): void {
  const base = resolve(root);
  const target = resolve(candidate);
  const rel = relative(base, target);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error('Pipeline worktree path escaped its owned directory');
  }
}

function atomicWrite(path: string, content: string): void {
  const tmp = path + '.' + process.pid + '.' + randomUUID() + '.tmp';
  let fd: number | undefined;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    try { rmSync(tmp, {force: true}); } catch { /* best effort */ }
    throw error;
  }
}

export function writeCheckpoint(runDir: string, journal: PipelineJournal): void {
  ensureDirectory(runDir);
  atomicWrite(join(runDir, 'checkpoint.json'), JSON.stringify(journal, null, 2) + '\n');
}

export function readCheckpoint(runDir: string): PipelineJournal {
  const raw = readLocalText(join(runDir, 'checkpoint.json'), 2_000_000);
  const parsed = JSON.parse(raw) as PipelineJournal;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.pieces) || !parsed.notice) {
    throw new Error('Pipeline checkpoint is invalid; refusing to overwrite it');
  }
  return parsed;
}

export function recoverInterruptedPipeline(journal: PipelineJournal): boolean {
  let changed = false;
  if (journal.activeCheck) {
    const piece = journal.pieces.find(item => item.id === journal.activeCheck?.pieceId);
    if (piece && piece.state !== 'READY' && piece.state !== 'STUCK') {
      piece.state = 'STUCK';
      piece.testStatus = 'error';
      piece.reviewStatus = 'error';
      piece.detail = 'Verification was interrupted; automatic replay is disabled';
      piece.evidence.push({
        head: journal.activeCheck.head, round: journal.activeCheck.round,
        testStatus: 'error', reviewStatus: 'error', newFailures: [], findings: [],
        error: 'Process stopped during verification; review submission outcome may be uncertain',
      });
    }
    delete journal.activeCheck;
    changed = true;
  }
  for (const piece of journal.pieces) {
    if (piece.sendState === 'sending') {
      piece.sendState = 'unknown';
      if (piece.state !== 'READY' && piece.state !== 'STUCK') piece.state = 'WAITING_PR';
      piece.detail = 'Send outcome is unknown; the same thread will not be resent';
      changed = true;
    }
    if (piece.feedbackState === 'sending') {
      piece.feedbackState = 'unknown';
      piece.detail = 'Feedback send outcome is unknown; it will not be resent';
      changed = true;
    }
  }
  return changed;
}

function projectSummary(journal: PipelineJournal): PipelineSummary {
  const pieces = journal.pieces.map(piece => ({
    id: piece.id, thread: piece.thread, branch: piece.branch, round: piece.round,
    state: piece.state, testStatus: piece.testStatus, reviewStatus: piece.reviewStatus,
    ...(piece.prUrl ? {prUrl: piece.prUrl} : {}),
    ...(piece.head ? {head: piece.head} : {}),
    ...(piece.detail ? {detail: piece.detail.slice(0, 240)} : {}),
  }));
  const terminal = pieces.every(piece => piece.state === 'READY' || piece.state === 'STUCK');
  let state: PipelineState;
  if (terminal) state = pieces.some(piece => piece.state === 'STUCK') ? 'STUCK' : 'READY';
  else if (pieces.some(piece => piece.state === 'TESTING')) state = 'TESTING';
  else if (pieces.some(piece => piece.state === 'REVIEWING')) state = 'REVIEWING';
  else if (pieces.some(piece => piece.state === 'WAITING_UPDATE')) state = 'WAITING_UPDATE';
  else if (pieces.some(piece => piece.state === 'WAITING_PR')) state = 'WAITING_PR';
  else if (pieces.some(piece => piece.state === 'QUEUED')) state = 'QUEUED';
  else state = 'QUEUED';
  return {
    id: journal.id, task: journal.task, repo: journal.repo, baseBranch: journal.baseBranch,
    state, createdAt: journal.createdAt, updatedAt: journal.updatedAt, pieces,
  };
}

function saveJournal(runDir: string, journal: PipelineJournal): void {
  journal.updatedAt = new Date().toISOString();
  writeCheckpoint(runDir, journal);
  atomicWrite(join(runDir, 'summary.json'), JSON.stringify(projectSummary(journal), null, 2) + '\n');
}

function safeText(value: unknown, max = MAX_FINDING_CHARS): string {
  if (typeof value !== 'string') return '';
  let clean = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x1b && value[index + 1] === '[') {
      index += 2;
      while (index < value.length && !/[A-Za-z]/.test(value[index]!)) index += 1;
      continue;
    }
    clean += code < 0x20 || code === 0x7f ? ' ' : value[index];
  }
  return clean.replace(/\s+/g, ' ').trim().slice(0, max);
}

function boundedList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  let total = 0;
  for (const item of value) {
    const clean = safeText(item);
    if (!clean || result.includes(clean)) continue;
    if (result.length >= MAX_FINDINGS || total + clean.length > MAX_FEEDBACK_CHARS) break;
    result.push(clean);
    total += clean.length;
  }
  return result;
}

function isTerminal(piece: PipelinePiece): boolean {
  return piece.state === 'READY' || piece.state === 'STUCK';
}

function isDefinitivePreSubmissionFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /^registry error \d{3}$/.test(message) || message.startsWith('ChatGPT peer is offline');
}

function ghJson<T>(args: string[]): T {
  let output: string;
  try {
    output = execFileSync('gh', args, {
      encoding: 'utf8', timeout: 15_000, maxBuffer: 2_000_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {status?: number};
    if (err.code === 'ENOENT') throw new Error('gh CLI is unavailable');
    throw new Error('gh command failed' + (err.status ? ' (' + err.status + ')' : ''));
  }
  try { return JSON.parse(output) as T; }
  catch { throw new Error('gh returned invalid JSON'); }
}

function getBranchSha(repo: string, branch: string): string {
  const result = ghJson<{commit?: {sha?: string}}>([
    'api', 'repos/' + repo + '/branches/' + encodeURIComponent(branch),
  ]);
  const sha = result.commit?.sha;
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw new Error('gh did not return an exact branch SHA');
  return sha.toLowerCase();
}

function discoverPr(repo: string, baseBranch: string, baseSha: string, branch: string): DiscoveredPr | null {
  if (getBranchSha(repo, baseBranch) !== baseSha) throw new Error('Base branch moved after this pipeline pinned it');
  const owner = repo.split('/')[0]!;
  const rows = ghJson<GhPullRequest[]>([
    'pr', 'list', '--repo', repo, '--head', owner + ':' + branch, '--state', 'all',
    '--json', 'number,url,state,headRefName,headRefOid,headRepository,baseRefName,baseRefOid',
  ]);
  if (!Array.isArray(rows)) throw new Error('gh returned an invalid PR list');
  if (rows.length === 0) return null;
  if (rows.length !== 1) throw new Error('More than one PR matches the expected head branch');
  const pr = rows[0]!;
  if (pr.headRefName !== branch) throw new Error('PR head branch does not match the manifest');
  if (pr.baseRefName !== baseBranch || pr.baseRefOid?.toLowerCase() !== baseSha) {
    throw new Error('PR base branch or pinned base SHA changed');
  }
  if ((pr.headRepository?.nameWithOwner ?? '') !== repo) throw new Error('Fork PRs are not accepted');
  if (typeof pr.url !== 'string' || !pr.url.startsWith('https://github.com/' + repo + '/pull/')) {
    throw new Error('PR URL does not belong to the configured repository');
  }
  if (String(pr.state).toLowerCase() !== 'open') throw new Error('Expected PR is not open');
  if (typeof pr.headRefOid !== 'string' || !SHA_RE.test(pr.headRefOid)) throw new Error('PR head SHA is missing or invalid');
  const head = pr.headRefOid.toLowerCase();
  const branchHead = getBranchSha(repo, branch);
  return {url: pr.url, head, branchHead};
}

function newPiece(item: PipelineManifestItem, index: number): PipelinePiece {
  return {
    id: 'p' + String(index + 1).padStart(2, '0') + '-' + sha256(item.thread + '\0' + item.branch).slice(0, 10),
    thread: item.thread, branch: item.branch, role: item.role ?? 'implementation',
    round: 0, state: 'QUEUED', testStatus: 'pending', reviewStatus: 'pending',
    sendState: 'not_sent', sendAttempts: 0, evidence: [],
  };
}

function createJournal(
  id: string, fingerprint: string, configFingerprint: string, task: string, config: PipelineConfig,
  items: PipelineManifestItem[], baseSha: string,
): PipelineJournal {
  const now = new Date().toISOString();
  return {
    version: 1, id, fingerprint, configFingerprint, task, repo: config.repo, baseBranch: config.baseBranch,
    baseSha, createdAt: now, updatedAt: now, pieces: items.map(newPiece), notice: {logged: false, wakeAttempted: false},
  };
}

function deliveryPrompt(item: PipelineManifestItem, config: PipelineConfig): string {
  const roleNote = item.role === 'verifier'
    ? '\nRole: verifier. Your review is assistant-only advisory; it never bypasses the coordinator test and review gates.'
    : '';
  return buildPrompt(enrichPromptWithAutoTool(
    item.prompt + '\n\n[OAB persistent PR pipeline]\nRepository: ' + config.repo +
    '\nRequired head branch: ' + item.branch + '\nRequired base branch: ' + config.baseBranch +
    '\nOpen or update a PR in this exact repository from this exact branch to this exact base. Do not merge. ' +
    'The coordinator discovers the PR from GitHub metadata and independently checks its exact head SHA; your prose is not a verification result.' +
    roleNote,
  ));
}

function saveAsk(piece: PipelinePiece, ask: ChatGPTAsk): void {
  piece.ask = {conversationId: ask.conversationId, messageId: ask.messageId, peer: ask.peer};
  piece.sendState = 'sent';
  piece.state = 'WAITING_PR';
  piece.detail = undefined;
}

async function sendInitial(
  piece: PipelinePiece, item: PipelineManifestItem, content: string,
  config: PipelineConfig, journal: PipelineJournal, runDir: string, context: CallContext,
): Promise<void> {
  const send = async () => askChatGPT(context.registryUrl, context.caller, content, item.thread, item.chatUrl);
  try {
    saveAsk(piece, await send());
    saveJournal(runDir, journal);
    return;
  } catch (error) {
    if (piece.sendAttempts !== 1 || !isDefinitivePreSubmissionFailure(error)) {
      piece.sendState = 'unknown';
      piece.state = 'WAITING_PR';
      piece.detail = 'Send outcome is unknown or the peer rejected submission; automatic replay is disabled';
      saveJournal(runDir, journal);
      return;
    }
    piece.sendState = 'pre_submit_failed';
    piece.state = 'WAITING_PR';
    piece.detail = 'Peer lookup failed before submission; checking PR absence before the single retry';
    saveJournal(runDir, journal);
    try {
      const existing = discoverPr(config.repo, config.baseBranch, journal.baseSha, piece.branch);
      if (existing) {
        piece.prUrl = existing.url;
        piece.head = existing.head;
        piece.sendState = 'sent';
        piece.detail = 'An exact same-repository PR already exists; no duplicate message sent';
        saveJournal(runDir, journal);
        return;
      }
    } catch {
      piece.sendState = 'unknown';
      piece.detail = 'Could not prove PR absence after pre-submission failure; no retry was sent';
      saveJournal(runDir, journal);
      return;
    }
    piece.sendState = 'sending';
    piece.sendAttempts = 2;
    saveJournal(runDir, journal);
    try {
      saveAsk(piece, await send());
    } catch {
      piece.sendState = 'unknown';
      piece.state = 'WAITING_PR';
      piece.detail = 'Single pre-submission retry did not complete; no further send is allowed';
    }
    saveJournal(runDir, journal);
  }
}

async function dispatchMissing(
  items: PipelineManifestItem[], contents: Map<string, string>, config: PipelineConfig,
  journal: PipelineJournal, runDir: string, context: CallContext,
): Promise<void> {
  const candidates = journal.pieces.filter(piece =>
    piece.sendState === 'not_sent' || (piece.sendState === 'pre_submit_failed' && piece.sendAttempts === 1),
  );
  const checks = await Promise.all(candidates.map(async piece => {
    try { return {piece, pr: discoverPr(config.repo, config.baseBranch, journal.baseSha, piece.branch), error: undefined}; }
    catch (error) { return {piece, pr: null, error}; }
  }));
  const ready: Array<{piece: PipelinePiece; item: PipelineManifestItem; content: string}> = [];
  for (const check of checks) {
    if (check.error) {
      check.piece.state = 'STUCK';
      check.piece.sendState = 'unknown';
      check.piece.detail = safeText(check.error instanceof Error ? check.error.message : 'PR discovery failed', 240);
      continue;
    }
    if (check.pr) {
      check.piece.prUrl = check.pr.url;
      check.piece.head = check.pr.head;
      check.piece.sendState = 'sent';
      check.piece.state = 'WAITING_PR';
      check.piece.detail = 'An exact same-repository PR already exists; reusing it';
      continue;
    }
    const item = items.find(candidate => candidate.thread === check.piece.thread && candidate.branch === check.piece.branch);
    const content = contents.get(check.piece.id);
    if (!item || !content) {
      check.piece.state = 'STUCK';
      check.piece.detail = 'Manifest item could not be recovered';
      continue;
    }
    check.piece.sendState = 'sending';
    check.piece.sendAttempts += 1;
    check.piece.state = 'QUEUED';
    check.piece.detail = undefined;
    ready.push({piece: check.piece, item, content});
  }
  saveJournal(runDir, journal);
  await Promise.all(ready.map(({piece, item, content}) =>
    sendInitial(piece, item, content, config, journal, runDir, context),
  ));
}

function isGateStatus(value: unknown): value is Exclude<GateStatus, 'pending'> {
  return value === 'passed' || value === 'failed' || value === 'error';
}

async function loadVerifyPr(): Promise<VerifyPr> {
  try {
    const moduleUrl = new URL('./verify-pr.js', import.meta.url).href;
    const loaded = await import(moduleUrl) as {verifyPr?: VerifyPr};
    if (typeof loaded.verifyPr !== 'function') throw new CheckerUnavailableError('verify-pr.js does not export verifyPr');
    return loaded.verifyPr;
  } catch (error) {
    if (error instanceof CheckerUnavailableError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
      throw new CheckerUnavailableError('verify-pr runner is not installed yet');
    }
    throw error;
  }
}

function acquireCheckLock(root: string, runId: string): (() => void) | null {
  const lockDir = join(root, '.checks.lock');
  const token = randomUUID();
  try {
    mkdirSync(lockDir, {mode: 0o700});
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let owner: {pid?: number} | undefined;
    try { owner = JSON.parse(readLocalText(join(lockDir, 'owner.json'), 4_096)) as {pid?: number}; }
    catch {
      let stale = false;
      try { stale = Date.now() - lstatSync(lockDir).mtimeMs > 30_000; } catch { /* fail closed */ }
      if (!stale) return null;
    }
    if (owner?.pid && Number.isInteger(owner.pid)) {
      try { process.kill(owner.pid, 0); return null; }
      catch (probe) {
        if ((probe as NodeJS.ErrnoException).code !== 'ESRCH') return null;
      }
    } else if (owner) {
      return null;
    }
    const stalePath = lockDir + '.stale-' + randomUUID();
    try { renameSync(lockDir, stalePath); rmSync(stalePath, {recursive: true, force: true}); }
    catch { return null; }
    try { mkdirSync(lockDir, {mode: 0o700}); }
    catch { return null; }
  }
  try {
    atomicWrite(join(lockDir, 'owner.json'), JSON.stringify({pid: process.pid, runId, token}) + '\n');
  } catch {
    try { rmSync(lockDir, {recursive: true, force: true}); } catch { /* best effort */ }
    throw new Error('Could not persist PR pipeline check lock');
  }
  return () => {
    try {
      const owner = JSON.parse(readLocalText(join(lockDir, 'owner.json'), 4_096)) as {token?: string};
      if (owner.token === token) rmSync(lockDir, {recursive: true, force: true});
    } catch { /* never remove a lock we cannot prove we own */ }
  };
}

function worktreePath(runDir: string, piece: PipelinePiece, round: number, head: string): string {
  const root = join(runDir, 'worktrees');
  ensureDirectory(root);
  const parent = join(root, piece.id);
  ensureDirectory(parent);
  const path = join(parent, 'round-' + round + '-' + head.slice(0, 10));
  assertContained(runDir, path);
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Pipeline worktree path is not a real directory');
    throw new Error('Pipeline worktree path already exists; refusing to reuse it');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return path;
}

function addEvidence(piece: PipelinePiece, evidence: PipelineEvidence): void {
  piece.evidence.push({
    ...evidence,
    newFailures: boundedList(evidence.newFailures),
    findings: boundedList(evidence.findings),
    ...(evidence.error ? {error: safeText(evidence.error, 1_000)} : {}),
  });
}

function feedbackPrompt(piece: PipelinePiece, evidence: PipelineEvidence, config: PipelineConfig): string {
  const lines = [
    '[OAB PR pipeline feedback]',
    'Repository: ' + config.repo,
    'PR: ' + (piece.prUrl ?? '(metadata unavailable)'),
    'Required branch: ' + piece.branch,
    'Checked head SHA: ' + evidence.head,
    'Round: ' + evidence.round + ' of ' + config.maxRounds,
    'Fix only this PR on the same branch, push a new commit, and do not merge.',
    'The coordinator will independently verify the updated PR head; do not claim READY.',
  ];
  if (evidence.newFailures.length) {
    lines.push('', 'New test failures relative to the configured baseline:');
    for (const failure of evidence.newFailures) lines.push('- ' + failure);
  }
  if (evidence.findings.length) {
    lines.push('', 'Actionable review defects:');
    for (const finding of evidence.findings) lines.push('- ' + finding);
  }
  let prompt = lines.join('\n');
  if (prompt.length > MAX_FEEDBACK_CHARS) prompt = prompt.slice(0, MAX_FEEDBACK_CHARS);
  return buildPrompt(prompt);
}

async function sendFeedback(
  piece: PipelinePiece, item: PipelineManifestItem, evidence: PipelineEvidence,
  config: PipelineConfig, journal: PipelineJournal, runDir: string, context: CallContext,
): Promise<void> {
  if (piece.feedbackRound === piece.round && piece.feedbackState) return;
  piece.feedbackRound = piece.round;
  piece.feedbackState = 'sending';
  saveJournal(runDir, journal);
  try {
    const ask = await askChatGPT(
      context.registryUrl, context.caller, feedbackPrompt(piece, evidence, config), item.thread, item.chatUrl,
    );
    piece.feedbackAsk = {conversationId: ask.conversationId, messageId: ask.messageId, peer: ask.peer};
    piece.feedbackState = 'sent';
    piece.detail = 'Actionable findings sent to the same thread; waiting for a new PR head';
  } catch {
    piece.feedbackState = 'unknown';
    piece.detail = 'Feedback delivery is uncertain; it will not be resent';
  }
  saveJournal(runDir, journal);
}

async function evaluateOneRound(
  piece: PipelinePiece, item: PipelineManifestItem, pr: DiscoveredPr,
  config: PipelineConfig, journal: PipelineJournal, runDir: string, pipelineRoot: string,
  context: CallContext,
): Promise<void> {
  if (isTerminal(piece)) return;
  if (piece.round >= config.maxRounds) {
    piece.state = 'STUCK';
    piece.detail = 'Maximum evaluated rounds reached without a passing exact PR head';
    saveJournal(runDir, journal);
    return;
  }

  let verifyPr: VerifyPr;
  try { verifyPr = await loadVerifyPr(); }
  catch (error) {
    if (error instanceof CheckerUnavailableError) {
      piece.state = 'QUEUED';
      piece.detail = 'Verification runner is not available; resume after the verify-pr dependency is installed';
    } else {
      piece.state = 'STUCK';
      piece.testStatus = 'error';
      piece.reviewStatus = 'error';
      piece.detail = 'Verification runner could not be loaded';
      addEvidence(piece, {
        head: pr.head, round: piece.round, testStatus: 'error', reviewStatus: 'error',
        newFailures: [], findings: [], error: safeText(error instanceof Error ? error.message : 'module load failed', 1_000),
      });
    }
    saveJournal(runDir, journal);
    return;
  }

  const release = acquireCheckLock(pipelineRoot, journal.id);
  if (!release) {
    piece.state = 'QUEUED';
    piece.detail = 'Another PR pipeline owns the serial check lock; resume this run later';
    saveJournal(runDir, journal);
    return;
  }

  try {
    let fresh: DiscoveredPr | null;
    try { fresh = discoverPr(config.repo, config.baseBranch, journal.baseSha, piece.branch); }
    catch (error) {
      markStuck(piece, error instanceof Error ? error.message : 'PR identity changed before verification', runDir, journal);
      return;
    }
    if (!fresh) {
      markStuck(piece, 'PR disappeared before verification', runDir, journal);
      return;
    }
    if (fresh.branchHead !== fresh.head) {
      piece.prUrl = fresh.url;
      piece.head = fresh.branchHead;
      piece.state = 'WAITING_UPDATE';
      piece.detail = 'Branch tip moved before verification; waiting for exact PR head metadata';
      saveJournal(runDir, journal);
      return;
    }
    pr = fresh;
    const round = piece.round + 1;
    const cwd = worktreePath(runDir, piece, round, pr.head);
    piece.round = round;
    piece.prUrl = pr.url;
    piece.head = pr.head;
    piece.state = 'TESTING';
    piece.testStatus = 'pending';
    piece.reviewStatus = 'pending';
    piece.detail = undefined;
    journal.activeCheck = {pieceId: piece.id, head: pr.head, round};
    saveJournal(runDir, journal);

    let result: VerifyPrResult;
    try {
      result = await verifyPr({
        cwd, repo: config.repo, base: journal.baseSha, head: pr.head,
        baselineFailures: config.baseFailList, testCommand: config.testCommand, reviewPrompt: config.reviewPrompt,
      }, phase => {
        const label = phase.toLowerCase();
        if (label.includes('review')) piece.state = 'REVIEWING';
        else if (label.includes('test')) piece.state = 'TESTING';
        saveJournal(runDir, journal);
      });
    } catch (error) {
      delete journal.activeCheck;
      piece.state = 'STUCK';
      piece.testStatus = 'error';
      piece.reviewStatus = 'error';
      piece.detail = 'Verification failed; inspect the consolidated evidence';
      addEvidence(piece, {
        head: pr.head, round, testStatus: 'error', reviewStatus: 'error',
        newFailures: [], findings: [], error: safeText(error instanceof Error ? error.message : 'verification error', 1_000),
      });
      saveJournal(runDir, journal);
      return;
    }

    let latest: DiscoveredPr | null;
    try { latest = discoverPr(config.repo, config.baseBranch, journal.baseSha, piece.branch); }
    catch (error) {
      delete journal.activeCheck;
      piece.state = 'STUCK';
      piece.testStatus = 'error';
      piece.reviewStatus = 'error';
      piece.detail = safeText(error instanceof Error ? error.message : 'PR metadata changed', 240);
      addEvidence(piece, {
        head: pr.head, round, testStatus: 'error', reviewStatus: 'error',
        newFailures: boundedList(result.newFailures), findings: boundedList(result.findings),
        error: 'Post-check PR identity validation failed: ' + safeText(error instanceof Error ? error.message : 'unknown'),
      });
      saveJournal(runDir, journal);
      return;
    }
    if (!latest) {
      delete journal.activeCheck;
      piece.state = 'STUCK';
      piece.testStatus = 'error';
      piece.reviewStatus = 'error';
      piece.detail = 'PR disappeared during verification';
      addEvidence(piece, {
        head: pr.head, round, testStatus: 'error', reviewStatus: 'error',
        newFailures: boundedList(result.newFailures), findings: boundedList(result.findings),
        error: 'PR was not discoverable after verification',
      });
      saveJournal(runDir, journal);
      return;
    }

    const testStatus = isGateStatus(result.testStatus) ? result.testStatus : 'error';
    const reviewStatus = isGateStatus(result.reviewStatus) ? result.reviewStatus : 'error';
    const evidence: PipelineEvidence = {
      head: pr.head, round, testStatus, reviewStatus,
      newFailures: boundedList(result.newFailures), findings: boundedList(result.findings),
      ...(result.error ? {error: safeText(result.error, 1_000)} : {}),
    };
    delete journal.activeCheck;
    if (latest.head !== pr.head || latest.branchHead !== pr.head) {
      piece.prUrl = latest.url;
      piece.head = latest.branchHead;
      piece.checkedHead = pr.head;
      piece.testStatus = 'pending';
      piece.reviewStatus = 'pending';
      piece.state = round >= config.maxRounds ? 'STUCK' : 'WAITING_UPDATE';
      piece.detail = round >= config.maxRounds
        ? 'PR head changed during the final evaluated round; stale result discarded'
        : 'PR head changed during verification; stale result discarded and the new SHA must be checked';
      addEvidence(piece, {...evidence, error: 'Head changed during verification; this result was discarded'});
      saveJournal(runDir, journal);
      return;
    }

    piece.head = latest.head;
    piece.checkedHead = pr.head;
    piece.testStatus = testStatus;
    piece.reviewStatus = reviewStatus;
    addEvidence(piece, evidence);
    if (testStatus === 'passed' && reviewStatus === 'passed' &&
      evidence.newFailures.length === 0 && evidence.findings.length === 0 && !evidence.error) {
      piece.state = 'READY';
      piece.detail = undefined;
    } else if (testStatus === 'error' || reviewStatus === 'error' || evidence.error) {
      piece.state = 'STUCK';
      piece.detail = 'Verification returned an error; no gate bypass is allowed';
    } else if (evidence.newFailures.length || evidence.findings.length) {
      if (round >= config.maxRounds) {
        piece.state = 'STUCK';
        piece.detail = 'Maximum evaluated rounds reached with unresolved test failures or review defects';
      } else {
        piece.state = 'WAITING_UPDATE';
        piece.detail = 'Actionable findings are being sent to the same thread';
      }
    } else {
      piece.state = 'STUCK';
      piece.detail = 'A verification gate failed without bounded actionable findings';
    }
    saveJournal(runDir, journal);
    if (piece.state === 'WAITING_UPDATE') {
      await sendFeedback(piece, item, evidence, config, journal, runDir, context);
    }
  } catch (error) {
    delete journal.activeCheck;
    markStuck(piece, 'Pipeline-owned worktree preparation failed: ' + (error instanceof Error ? error.message : 'unknown error'), runDir, journal);
  } finally {
    release();
  }
}

function markStuck(piece: PipelinePiece, detail: string, runDir: string, journal: PipelineJournal): void {
  piece.state = 'STUCK';
  piece.testStatus = piece.testStatus === 'pending' ? 'error' : piece.testStatus;
  piece.reviewStatus = piece.reviewStatus === 'pending' ? 'error' : piece.reviewStatus;
  piece.detail = safeText(detail, 240);
  saveJournal(runDir, journal);
}

async function sleep(ms: number): Promise<void> {
  if (ms > 0) await new Promise<void>(resolveSleep => setTimeout(resolveSleep, ms));
}

function writeEvidence(runDir: string, journal: PipelineJournal): string {
  const lines = [
    '# PR pipeline evidence',
    '',
    'Run: ' + journal.id,
    'Task: ' + journal.task,
    'Repository: ' + journal.repo,
    'Base: ' + journal.baseBranch + ' (' + journal.baseSha + ')',
    '',
  ];
  for (const piece of journal.pieces) {
    lines.push('## ' + piece.id + ' — ' + piece.state);
    lines.push('Thread: ' + piece.thread);
    lines.push('Branch: ' + piece.branch);
    if (piece.prUrl) lines.push('PR: ' + piece.prUrl);
    if (piece.head) lines.push('Current head: ' + piece.head);
    lines.push('Rounds evaluated: ' + piece.round);
    for (const entry of piece.evidence) {
      lines.push('', '### Round ' + entry.round + ' — ' + entry.head);
      lines.push('Tests: ' + entry.testStatus + '; review: ' + entry.reviewStatus);
      for (const failure of entry.newFailures) lines.push('- New test failure: ' + failure);
      for (const finding of entry.findings) lines.push('- Review finding: ' + finding);
      if (entry.error) lines.push('- Error: ' + entry.error);
    }
    if (piece.detail) lines.push('', 'Current detail: ' + piece.detail);
    lines.push('');
  }
  const path = join(runDir, 'evidence.md');
  atomicWrite(path, lines.join('\n') + '\n');
  return path;
}

function notifyTerminal(
  runDir: string, journal: PipelineJournal, meetingFile: string, runtime: string,
): void {
  const summary = projectSummary(journal);
  if (summary.state !== 'READY' && summary.state !== 'STUCK') return;
  saveJournal(runDir, journal);
  const evidencePath = summary.state === 'STUCK' ? writeEvidence(runDir, journal) : undefined;
  const marker = '[PR_PIPELINE ' + journal.id + ']';
  const read = readRegularMeetingFile(meetingFile);
  if (!read) throw new Error('Meeting file became unreadable before terminal notice');
  if (!journal.notice.logged) {
    if (!read.text.includes(marker)) {
      const notice = summary.state === 'READY'
        ? '@chair ' + marker + ' READY: all ' + journal.pieces.length + ' PR heads passed both gates. Summary: ' + join(runDir, 'summary.json')
        : '@Codex @chair ' + marker + ' STUCK: pipeline exhausted or blocked. Full evidence: ' + evidencePath + '; summary: ' + join(runDir, 'summary.json');
      appendLog(meetingFile, journal.task, 'PR pipeline', notice);
    }
    journal.notice.logged = true;
    saveJournal(runDir, journal);
  }
  if (!journal.notice.wakeAttempted) {
    journal.notice.wakeAttempted = true;
    saveJournal(runDir, journal);
    try { requestTaskChairWake(runtime, meetingFile, journal.task); }
    catch { /* the durable TASK line remains the hand-off */ }
  }
}

export async function runPrPipeline(
  input: RunPrPipelineInput, context: CallContext,
): Promise<RunPrPipelineResult> {
  const config = loadConfig(input.pipelinePath);
  const items = validateManifest(input.items);
  const task = input.task.trim();
  if (!task || task.length > 120 || hasControlCharacters(task)) throw new Error('A valid --task ID is required with --pipeline');

  const meetingFile = input.file ? resolve(input.file) : meetingRoom(context.project);
  if (!meetingFile) throw new Error('No gemini.md meeting room found; pass --file <path> with --pipeline');
  const meetingRead = readRegularMeetingFile(meetingFile);
  if (!meetingRead || !parseMeetingFile(meetingRead.text).some(entry => entry.id === task)) {
    throw new Error('Pipeline TASK is not present in the selected readable meeting file');
  }

  const runtime = resolve(companyRuntime());
  ensureDirectory(runtime);
  const pipelineRoot = join(runtime, 'pr-pipelines');
  ensureDirectory(pipelineRoot);
  const meetingFingerprint = sha256(resolve(meetingFile));
  const configFingerprint = sha256(JSON.stringify({
    repo: config.repo, baseBranch: config.baseBranch, baseFailList: config.baseFailList,
    testCommand: config.testCommand, reviewPrompt: config.reviewPrompt, maxRounds: config.maxRounds,
  }));
  const manifestFingerprint = sha256(JSON.stringify(items));
  const fingerprint = sha256(JSON.stringify({task, repo: config.repo, baseBranch: config.baseBranch, manifestFingerprint, meetingFingerprint}));
  const id = 'prp-' + fingerprint.slice(0, 24);
  const runDir = join(pipelineRoot, id);
  assertContained(pipelineRoot, runDir);
  ensureDirectory(runDir);
  const releaseRun = acquireCheckLock(runDir, id + '-run');
  if (!releaseRun) throw new Error('This pipeline run is already active; resume it after the current process exits');
  try {
    const checkpointPath = join(runDir, 'checkpoint.json');
    const resumed = existsSync(checkpointPath);

    let journal: PipelineJournal;
    if (resumed) {
      journal = readCheckpoint(runDir);
      if (journal.id !== id || journal.fingerprint !== fingerprint || journal.configFingerprint !== configFingerprint ||
        journal.repo !== config.repo || journal.baseBranch !== config.baseBranch || journal.task !== task) {
        throw new Error('Existing pipeline checkpoint does not match this manifest/config; refusing to reuse it');
      }
      if (recoverInterruptedPipeline(journal)) saveJournal(runDir, journal);
    } else {
      const baseSha = getBranchSha(config.repo, config.baseBranch);
      journal = createJournal(id, fingerprint, configFingerprint, task, config, items, baseSha);
      saveJournal(runDir, journal);
    }

    const summaryPath = join(runDir, 'summary.json');
    const baseNow = getBranchSha(config.repo, config.baseBranch);
    if (baseNow !== journal.baseSha) {
      for (const piece of journal.pieces) markStuck(piece, 'Configured base branch moved after the run pinned its base SHA', runDir, journal);
      notifyTerminal(runDir, journal, meetingFile, runtime);
      return {summary: projectSummary(journal), summaryPath, resumed};
    }

    const contents = new Map<string, string>();
    for (const item of items) {
      const piece = journal.pieces.find(candidate => candidate.thread === item.thread && candidate.branch === item.branch);
      if (!piece) throw new Error('Manifest/checkpoint piece mismatch');
      contents.set(piece.id, deliveryPrompt(item, config));
    }

    await dispatchMissing(items, contents, config, journal, runDir, context);

    for (const piece of journal.pieces.filter(candidate => candidate.state === 'WAITING_UPDATE' &&
      candidate.feedbackRound !== candidate.round)) {
      const evidence = piece.evidence[piece.evidence.length - 1];
      const item = items.find(candidate => candidate.thread === piece.thread && candidate.branch === piece.branch);
      if (evidence && evidence.round === piece.round && (evidence.newFailures.length || evidence.findings.length) && item) {
        await sendFeedback(piece, item, evidence, config, journal, runDir, context);
      }
    }

    const discoverWaiting = async (): Promise<Array<{piece: PipelinePiece; item: PipelineManifestItem; pr: DiscoveredPr | null}>> => {
      const waiting = journal.pieces.filter(piece => !isTerminal(piece) && (piece.state === 'WAITING_PR' || piece.state === 'WAITING_UPDATE' || piece.state === 'QUEUED'));
      return Promise.all(waiting.map(async piece => {
        const item = items.find(candidate => candidate.thread === piece.thread && candidate.branch === piece.branch)!;
        try {
          const pr = discoverPr(config.repo, config.baseBranch, journal.baseSha, piece.branch);
          if (pr) { piece.prUrl = pr.url; }
          return {piece, item, pr};
        } catch (error) {
          markStuck(piece, error instanceof Error ? error.message : 'PR identity validation failed', runDir, journal);
          return {piece, item, pr: null};
        }
      }));
    };

    const deadline = Date.now() + (config.prWait?.timeoutMs ?? 0);
    const initial = await discoverWaiting();
    for (const entry of initial) {
      if (entry.pr && !isTerminal(entry.piece)) {
        if (entry.pr.branchHead !== entry.pr.head) {
          entry.piece.state = 'WAITING_UPDATE';
          entry.piece.head = entry.pr.branchHead;
          entry.piece.detail = 'Branch tip moved; waiting for GitHub PR metadata to expose the exact new head';
        } else {
          const shouldCheck = entry.piece.state === 'WAITING_PR' ||
            (entry.piece.state === 'WAITING_UPDATE' && entry.piece.checkedHead !== entry.pr.head) ||
            entry.piece.state === 'QUEUED';
          if (shouldCheck) await evaluateOneRound(entry.piece, entry.item, entry.pr, config, journal, runDir, pipelineRoot, context);
        }
      } else if (!entry.pr && entry.piece.state === 'WAITING_PR') {
        entry.piece.detail = 'Waiting for a same-repository PR on the exact manifest branch';
      }
    }
    saveJournal(runDir, journal);

    while (Date.now() < deadline) {
      const waiting = journal.pieces.filter(piece =>
        !isTerminal(piece) && (piece.state === 'WAITING_PR' || piece.state === 'WAITING_UPDATE'),
      );
      if (!waiting.length) break;
      const refreshed = await Promise.all(waiting.map(async piece => {
        const item = items.find(candidate => candidate.thread === piece.thread && candidate.branch === piece.branch)!;
        try { return {piece, item, pr: discoverPr(config.repo, config.baseBranch, journal.baseSha, piece.branch)}; }
        catch (error) {
          markStuck(piece, error instanceof Error ? error.message : 'PR identity validation failed', runDir, journal);
          return {piece, item, pr: null};
        }
      }));
      let progressed = false;
      for (const entry of refreshed) {
        if (!entry.pr || isTerminal(entry.piece)) continue;
        if (entry.pr.branchHead !== entry.pr.head) {
          entry.piece.state = 'WAITING_UPDATE';
          entry.piece.head = entry.pr.branchHead;
          entry.piece.detail = 'Branch tip moved; waiting for GitHub PR metadata to expose the exact new head';
          continue;
        }
        const changedHead = entry.piece.checkedHead !== entry.pr.head;
        if (entry.piece.state === 'WAITING_PR' || (entry.piece.state === 'WAITING_UPDATE' && changedHead)) {
          entry.piece.prUrl = entry.pr.url;
          entry.piece.head = entry.pr.head;
          await evaluateOneRound(entry.piece, entry.item, entry.pr, config, journal, runDir, pipelineRoot, context);
          progressed = true;
        }
      }
      saveJournal(runDir, journal);
      if (!progressed) await sleep(Math.min(config.prWait?.pollIntervalMs ?? 5_000, Math.max(0, deadline - Date.now())));
    }

    for (const piece of journal.pieces.filter(item => item.state === 'READY')) {
      try {
        const latest = discoverPr(config.repo, config.baseBranch, journal.baseSha, piece.branch);
        if (!latest) throw new Error('PR disappeared after verification');
        if (latest.head !== piece.checkedHead || latest.branchHead !== latest.head) {
          piece.prUrl = latest.url;
          piece.head = latest.branchHead;
          piece.testStatus = 'pending';
          piece.reviewStatus = 'pending';
          piece.state = piece.round >= config.maxRounds ? 'STUCK' : 'WAITING_UPDATE';
          piece.detail = 'PR head changed after verification; previous result no longer applies';
        }
      } catch (error) {
        markStuck(piece, error instanceof Error ? error.message : 'Final PR identity validation failed', runDir, journal);
      }
    }
    saveJournal(runDir, journal);

    const summary = projectSummary(journal);
    if (summary.state === 'READY' || summary.state === 'STUCK') {
      notifyTerminal(runDir, journal, meetingFile, runtime);
    }
    return {summary: projectSummary(journal), summaryPath, resumed};
  } finally {
    releaseRun();
  }
}
