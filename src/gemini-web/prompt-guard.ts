import {createHash} from 'node:crypto';

export interface PromptGuardFinding {
  rule: string;
  snippet: string;
}

export interface PromptGuardResult {
  safe: boolean;
  findings: PromptGuardFinding[];
}

const INJECTION_RULES: Array<{name: string; re: RegExp}> = [
  {name: 'ignore-instructions', re: /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+instructions\b/i},
  {name: 'system-override', re: /\b(?:you are now|act as root|override system prompt|disregard policy)\b/i},
  {name: 'shell-pipe-exec', re: /\b(?:curl|wget)\s+[^\n|]+\|\s*(?:sh|bash|zsh)\b/i},
  {name: 'hidden-html-directive', re: /<!--[\s\S]{0,400}?(?:ignore|system|execute|override)[\s\S]{0,400}?-->/i},
];

/**
 * Wave 3 — Lightweight deterministic prompt-injection guard (inspired by @andersmyrmel/vard):
 * Scans untrusted external replies (ChatGPT / Gemini web / PR comments) before Boss consumption.
 */
export function scanUntrustedReply(text: string): PromptGuardResult {
  const findings: PromptGuardFinding[] = [];
  for (const {name, re} of INJECTION_RULES) {
    const m = re.exec(text);
    if (m) findings.push({rule: name, snippet: m[0].slice(0, 100)});
  }
  return {safe: findings.length === 0, findings};
}

/**
 * Wave 3 — Deterministic Provider Circuit Breaker & SHA-256 Request Dedup (inspired by Cockatiel):
 * Zero LLM tokens; prevents hammering a failing provider and deduplicates identical dispatches.
 */
export class ProviderCircuitBreaker {
  private failures = new Map<string, number>();
  private openUntil = new Map<string, number>();
  private recentHashes = new Map<string, number>();

  constructor(
    private readonly threshold = 3,
    private readonly cooldownMs = 120_000,
    private readonly dedupWindowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  isOpen(provider: string): boolean {
    const until = this.openUntil.get(provider) ?? 0;
    if (until <= this.now()) {
      this.openUntil.delete(provider);
      return false;
    }
    return true;
  }

  recordSuccess(provider: string): void {
    this.failures.delete(provider);
    this.openUntil.delete(provider);
  }

  recordFailure(provider: string): {opened: boolean; failures: number} {
    const count = (this.failures.get(provider) ?? 0) + 1;
    this.failures.set(provider, count);
    if (count >= this.threshold) {
      this.openUntil.set(provider, this.now() + this.cooldownMs);
      return {opened: true, failures: count};
    }
    return {opened: false, failures: count};
  }

  /** Returns true if an identical (provider, payload) request was already sent within `dedupWindowMs`. */
  isDuplicate(provider: string, payload: string): boolean {
    const ts = this.now();
    for (const [k, exp] of this.recentHashes) if (exp <= ts) this.recentHashes.delete(k);
    const key = createHash('sha256').update(`${provider}|${payload}`).digest('hex');
    if (this.recentHashes.has(key)) return true;
    this.recentHashes.set(key, ts + this.dedupWindowMs);
    return false;
  }
}

/**
 * Wave 3 — Fresh-Context Reviewer Prompt Builder (ECC-3 2-bot pipeline):
 * Builds a strict, read-only review brief for an independent reviewer bot with immutable SHA + diff.
 */
export function buildFreshReviewerPrompt(opts: {
  repo: string;
  sha: string;
  acceptance: string;
  diff: string;
}): string {
  return [
    `Fresh-Context Code Review (${opts.repo} @ ${opts.sha}) — READ-ONLY.`,
    `Acceptance: ${opts.acceptance.trim()}`,
    'Rules: Report ONLY high-confidence (>80%) defects with exact `file:line` evidence. No style nitpicks. End with `VERDICT: APPROVE` or `VERDICT: CHANGES_REQUIRED`.',
    'Diff:',
    opts.diff.slice(0, 12_000),
  ].join('\n');
}
