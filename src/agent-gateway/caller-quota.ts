import {DatabaseSync} from 'node:sqlite';
import {chmodSync, mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {randomUUID} from 'node:crypto';

export type QuotaAccount = 'claude' | 'codex' | 'codex-cli';
export type GatewayCaller = 'jobos' | 'worker';
export interface CallerQuotaOptions {
  path: string;
  /** Maximum observed provider primary usage at which JobOS may start a call. */
  jobosShare?: number;
  codexMaxCalls?: number;
  codexWindowMs?: number;
  claudeMaxCalls?: number;
  claudeWindowMs?: number;
  /** Provider account usage, including work outside this gateway. No model turn. */
  live?: (account: QuotaAccount) => Promise<{usedPercent: number; resetAt: number} | null>;
  now?: () => number;
}
export class CallerQuotaError extends Error {
  constructor(readonly code: string, readonly retryAfter: number, readonly account: QuotaAccount, message: string, readonly status = 429) { super(message); }
}
const WINDOW = 5 * 3600_000;
/** Admission guards never interrupt an admitted answer. Tokens are recorded separately
 * from provider percentages; external workers are included only in provider telemetry. */
export class CallerQuota {
  private db: DatabaseSync;
  private now: () => number;
  readonly share: number;
  private maxCalls: number;
  private rateWindow: number;
  private claudeMaxCalls: number;
  private claudeRateWindow: number;
  constructor(private o: CallerQuotaOptions) {
    this.share = o.jobosShare ?? 0.6;
    if (!(this.share > 0 && this.share <= 0.6)) throw Error('JobOS share must be above zero and at most 0.6 to reserve 40% for workers');
    this.maxCalls = o.codexMaxCalls ?? 20;
    this.rateWindow = o.codexWindowMs ?? 600_000;
    if (!Number.isSafeInteger(this.maxCalls) || this.maxCalls < 1 || !Number.isSafeInteger(this.rateWindow) || this.rateWindow < 1) throw Error('Codex rate limits must be positive integers');
    this.claudeMaxCalls = o.claudeMaxCalls ?? 20;
    this.claudeRateWindow = o.claudeWindowMs ?? 600_000;
    if (!Number.isSafeInteger(this.claudeMaxCalls) || this.claudeMaxCalls < 1 || !Number.isSafeInteger(this.claudeRateWindow) || this.claudeRateWindow < 1) throw Error('Claude rate limits must be positive integers');
    this.now = o.now ?? Date.now;
    mkdirSync(dirname(o.path), {recursive: true, mode: 0o700});
    this.db = new DatabaseSync(o.path);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS gateway_usage (
        id TEXT PRIMARY KEY, account TEXT NOT NULL, caller TEXT NOT NULL,
        started INTEGER NOT NULL, finished INTEGER, reserved INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'running', owner INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS gateway_usage_window ON gateway_usage(account,caller,started);
      CREATE TABLE IF NOT EXISTS gateway_account_quota(account TEXT PRIMARY KEY,used_percent REAL NOT NULL,reset_at INTEGER NOT NULL,observed_at INTEGER NOT NULL);`);
    chmodSync(o.path, 0o600);
    // Retain dead gateways' call receipts while releasing their in-flight admission lock.
    for (const row of this.db.prepare("SELECT DISTINCT owner FROM gateway_usage WHERE state='running'").all() as {owner: number}[]) {
      let dead = false;
      try { process.kill(row.owner, 0); } catch (e) { dead = (e as NodeJS.ErrnoException).code === 'ESRCH'; }
      if (dead) this.db.prepare("UPDATE gateway_usage SET state='failed',finished=? WHERE state='running' AND owner=?").run(this.now(), row.owner);
    }
  }
  close(): void { this.db.close(); }
  async begin(account: QuotaAccount, caller: GatewayCaller, inputTokens: number): Promise<string> {
    const guarded = caller === 'jobos';
    const reject = (code: string, seconds: number, message: string, status = 429): never => { throw new CallerQuotaError(code, Math.max(1, Math.ceil(seconds)), account, message, status); };
    if (guarded && account !== 'claude') {
      const live = await this.o.live?.(account).catch(() => null);
      if (!live || !Number.isFinite(live.usedPercent) || live.usedPercent < 0 || live.usedPercent > 100 || !Number.isFinite(live.resetAt) || live.resetAt <= this.now())
        reject('quota_telemetry_unavailable', 60, 'Codex account quota could not be checked; no call was started', 503);
      this.db.prepare('INSERT INTO gateway_account_quota VALUES(?,?,?,?) ON CONFLICT(account) DO UPDATE SET used_percent=excluded.used_percent,reset_at=excluded.reset_at,observed_at=excluded.observed_at')
        .run(account, live!.usedPercent, live!.resetAt, this.now());
      if (live!.usedPercent >= this.share * 100)
        reject('jobos_quota_exceeded', (live!.resetAt - this.now()) / 1000, 'JobOS is held to preserve the worker account reserve; retry after the account window resets');
    }
    const admittedAt = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM gateway_usage WHERE finished<?').run(admittedAt - 2 * Math.max(WINDOW, this.rateWindow, this.claudeRateWindow));
      if (guarded) {
        const rateWindow = account === 'claude' ? this.claudeRateWindow : this.rateWindow;
        const maxCalls = account === 'claude' ? this.claudeMaxCalls : this.maxCalls;
        const provider = account === 'claude' ? 'Claude' : 'Codex';
        const rate = this.db.prepare("SELECT COUNT(*) AS calls,MIN(started) AS first FROM gateway_usage WHERE account=? AND caller='jobos' AND started>?")
          .get(account, admittedAt - rateWindow) as {calls: number; first: number | null};
        if (rate.calls >= maxCalls) reject('jobos_rate_limit', (rate.first! + rateWindow - admittedAt) / 1000, `JobOS ${provider} call limit reached; retry when the rolling window has room`);
        const active = this.db.prepare("SELECT 1 FROM gateway_usage WHERE account=? AND caller='jobos' AND state='running' LIMIT 1").get(account);
        if (active) reject(account === 'claude' ? 'jobos_rate_limit' : 'jobos_quota_reserved', 60, `Another JobOS call is using this ${provider} account; wait for its full result before retrying`);
      }
      const id = randomUUID();
      this.db.prepare('INSERT INTO gateway_usage(id,account,caller,started,reserved,input_tokens,owner) VALUES(?,?,?,?,?,?,?)').run(id, account, caller, admittedAt, 0, inputTokens, process.pid);
      this.db.exec('COMMIT');
      return id;
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  finish(id: string, usage?: {inputTokens: number; outputTokens: number}): void {
    this.db.prepare('UPDATE gateway_usage SET finished=?,state=?,input_tokens=COALESCE(?,input_tokens),output_tokens=COALESCE(?,output_tokens) WHERE id=? AND state=\'running\'')
      .run(this.now(), usage ? 'complete' : 'failed', usage ? Math.max(0, Math.ceil(usage.inputTokens)) : null, usage ? Math.max(0, Math.ceil(usage.outputTokens)) : null, id);
  }
  summary(): unknown {
    return {window_seconds: WINDOW / 1000, jobos_max_share: this.share, codex_max_calls: this.maxCalls, codex_window_seconds: this.rateWindow / 1000,
      claude_max_calls: this.claudeMaxCalls, claude_window_seconds: this.claudeRateWindow / 1000,
      unit: 'tokens', coverage: 'gateway calls are JobOS; external workers are included in provider totals but cannot be attributed individually',
      provider_quota: this.db.prepare('SELECT account,used_percent,reset_at,observed_at FROM gateway_account_quota').all(),
      usage: this.db.prepare(`SELECT account,caller,COUNT(*) AS calls,
        SUM(input_tokens) AS input_tokens,SUM(output_tokens) AS output_tokens,
        SUM(CASE WHEN state='complete' THEN 0 ELSE reserved END) AS reserved_or_unmeasured_tokens,
        SUM(CASE WHEN state='running' THEN 1 ELSE 0 END) AS running
        FROM gateway_usage WHERE finished>? OR state='running' GROUP BY account,caller`).all(this.now() - WINDOW)};
  }
}
