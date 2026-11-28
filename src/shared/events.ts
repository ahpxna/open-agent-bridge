import {AsyncLocalStorage} from 'node:async_hooks';
import {appendFileSync, chmodSync, mkdirSync, renameSync, rmSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';

export interface EventContext {request_id: string | null; application_id: string | null;}
export interface TrailEvent extends Partial<EventContext> {
  component: string; step: string; event: string; outcome: 'ok' | 'error' | 'wait' | 'skip';
  error_code?: string | null; message?: string; duration_ms?: number | null;
}
const context = new AsyncLocalStorage<EventContext>();
export const eventContext = (): EventContext => context.getStore() ?? {request_id: null, application_id: null};
export const withEventContext = <T>(value: EventContext, fn: () => T): T => context.run(value, fn);
export const eventId = (value: unknown): string | null => typeof value === 'string' && /^[\w][\w.:-]{0,127}$/.test(value) ? value : null;
export const applicationId = (value: unknown): string | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : eventId(value);
export function messageContext(message: {messageId: string; meta?: Record<string, unknown>}): EventContext {
  return {request_id: eventId(message.meta?.request_id) ?? eventId(message.messageId), application_id: applicationId(message.meta?.application_id)};
}

/** Defense in depth; call sites use fixed messages, never prompts, answers or raw errors. */
export function scrubEventText(value: string): string {
  return value.replace(/[a-z][a-z\d+.-]*:\/\/[^\s<>"']+/gi, '[url]')
    .replace(/\bwww\.[^\s<>"']+/gi, '[url]')
    .replace(/(?:\bBearer\s+)[^\s,"']+/gi, 'Bearer [redacted]')
    .replace(/(["']?\b(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|otp|cookie|capability)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/\b(?:sk-|ghp_|github_pat_|eyJ)[\w.-]+/g, '[redacted]')
    .replace(/(?:[~\w./-]*\/)?(?:auth\.json|credentials(?:\.json)?|\.env(?:\.[\w-]+)?)(?:\b|$)/gi, '[auth-file]')
    .replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 500);
}

/** Synchronous append is one bounded JSONL write. Rotate under a cross-process lock.
 * No persistent file handle: other bridge processes can rotate the same file safely.
 * A failed/missing/unwritable sink must never change the caller's result. */
export function writeEvent(e: TrailEvent): void {
  try {
    const path = process.env.OAB_EVENT_LOG_PATH || join(homedir(), 'AgentBridge/runtime/logs/events.jsonl');
    const positive = (raw: string | undefined, fallback: number) => Number.isFinite(Number(raw)) && Number(raw) >= 1 ? Math.floor(Number(raw)) : fallback;
    const max = positive(process.env.OAB_EVENT_LOG_MAX_BYTES, 5 * 1024 * 1024);
    const backups = Math.min(positive(process.env.OAB_EVENT_LOG_BACKUPS, 3), 20);
    const safe = (s: string) => scrubEventText(s).slice(0, 128);
    const inherited = eventContext();
    const row = {ts: new Date().toISOString(), system: 'agentbridge', component: safe(e.component), pid: process.pid,
      request_id: eventId(e.request_id === undefined ? inherited.request_id : e.request_id),
      application_id: applicationId(e.application_id === undefined ? inherited.application_id : e.application_id),
      step: safe(e.step), event: safe(e.event), outcome: e.outcome, error_code: e.error_code ? safe(e.error_code) : null,
      message: scrubEventText(e.message ?? ''), duration_ms: typeof e.duration_ms === 'number' && Number.isFinite(e.duration_ms) ? Math.max(0, Math.round(e.duration_ms)) : null};
    const line = JSON.stringify(row) + '\n';
    mkdirSync(dirname(path), {recursive: true, mode: 0o700});
    let size = 0; try { size = statSync(path).size; } catch { /* first event */ }
    if (size && size + Buffer.byteLength(line) > max) {
      const lock = path + '.rotate';
      let held = false;
      try {
        try { if (Date.now() - statSync(lock).mtimeMs > 30_000) rmSync(lock, {recursive: true, force: true}); } catch { /* no stale lock */ }
        mkdirSync(lock, {mode: 0o700}); held = true;
        // Another process may have rotated since the first size check.
        if (statSync(path).size + Buffer.byteLength(line) > max) {
          for (let i = backups; i > 0; i--) {
            try { renameSync(i === 1 ? path : path + '.' + (i - 1), path + '.' + i); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          }
        }
      } catch { /* rotation is best effort; still try to append */ }
      finally { if (held) try { rmSync(lock, {recursive: true, force: true}); } catch { /* never fail the request */ } }
    }
    appendFileSync(path, line, {mode: 0o600});
    chmodSync(path, 0o600);
  } catch { /* diagnostics must never break work */ }
}

export function eventError(error: unknown): string {
  const e = error as {code?: unknown; name?: unknown; message?: unknown} | null;
  const message = typeof e?.message === 'string' ? e.message : '';
  // Recognize fixed driver reasons without retaining any raw UI/error text.
  if (/^(?:Gemini driver: )?not-trusted\b/.test(message)) return 'accessibility_not_trusted';
  if (/^(?:Gemini driver: )?(?:chatgpt|gemini)-not-running\b/.test(message)) return 'app_not_running';
  if (/^(?:no-result|Gemini driver gave no result)\b/.test(message)) return 'driver_no_result';
  if (/^temporary-window-(?:unverified|required)\b/.test(message)) return 'temporary_window_unverified';
  const ui = /^(?:Gemini driver: )?(path-missing|role-mismatch|label-mismatch|press-failed|setvalue-failed|temporary-menu-required|temporary-open-failed|focus-outside-temporary)\b/.exec(message);
  if (ui) return 'driver_' + ui[1].replace(/-/g, '_');
  return eventId(e?.code) ?? (e?.name === 'ScreenInUse' ? 'screen_in_use' : 'operation_failed');
}
export async function eventStep<T>(component: string, step: string, fn: () => Promise<T>): Promise<T> {
  const started = Date.now();
  writeEvent({component, step, event: 'start', outcome: 'wait', duration_ms: 0});
  try {
    const result = await fn();
    writeEvent({component, step, event: 'end', outcome: 'ok', duration_ms: Date.now() - started});
    return result;
  } catch (error) {
    writeEvent({component, step, event: 'end', outcome: 'error', error_code: eventError(error), message: 'Operation failed', duration_ms: Date.now() - started});
    throw error;
  }
}

/** Trace only the fixed operation names. Never serialize arguments, UI labels or results. */
export function tracedDriver<T extends object>(driver: T, component: string): T {
  const steps: Record<string, string> = {activate: 'open', newTemporary: 'temporary', tree: 'read', menus: 'read_menu',
    press: 'press', type: 'text', setText: 'text', clear: 'clear', key: 'key', focus: 'focus', showMenu: 'menu', focused: 'read_focus', frontApp: 'read_front_app', restore: 'restore'};
  return new Proxy(driver, {get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);
    if (typeof property !== 'string' || typeof value !== 'function') return value;
    if (!steps[property]) return value.bind(target);
    return (...args: unknown[]) => {
      const step = property === 'key' && args[0] === 'return' ? 'send_or_confirm'
        : property === 'press' && typeof args[2] === 'string' && /^(send|send message|submit)$/i.test(args[2]) ? 'send' : steps[property];
      return eventStep(component, step, () => Reflect.apply(value, target, args));
    };
  }});
}
