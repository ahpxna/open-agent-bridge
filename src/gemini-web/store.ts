import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {NativeWorkflow, digest, type FileChange} from './native-workflow.js';
import {repositoryRoot} from './session-router.js';
import type { ChannelMessage } from '../types/messages.js';

export type JobState = 'queued' | 'leased' | 'submitting' | 'submitted' | 'completed' | 'blocked' | 'cancelled';
export interface WebJob {
  id: string; message: ChannelMessage; chatUrl: string; account: string;
  state: JobState; token: string | null; leaseUntil: number | null;
  result: string | null; detail: string | null; createdAt: number;
}
export function chatUrl(value: string): string {
  const u = new URL(value);
  if (u.origin !== 'https://gemini.google.com' || u.username || u.password || u.search || u.hash ||
      !/^\/app\/[a-f0-9]+$/i.test(u.pathname)) {
    throw new Error('Bind an existing https://gemini.google.com/app/<chat-id> URL; home/new chats are not accepted');
  }
  return u.href;
}
function nonempty(value: string, name: string, max = 256_000): void {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`Invalid ${name}`);
}
const transportOnly = new Set(['deduplicated', 'deliveryState']);
function stable(message: ChannelMessage): Record<string, unknown> {
  return Object.fromEntries(Object.entries(message).filter(([k, v]) => !transportOnly.has(k) && v !== undefined).sort(([a], [b]) => a.localeCompare(b)));
}
export class GeminiWebStore {
  private db: DatabaseSync;
  /** A relay started with --native-driver types native jobs into the Gemini app itself;
   * chats must not claim them too. The marker names the live relay process. */
  markNativeDriver(app: string | null): void {
    const marker = this.path + '.native-driver.json';
    if (app === null) { rmSync(marker, {force: true}); return; }
    writeFileSync(marker, JSON.stringify({pid: process.pid, app, startedAt: this.now()}), {mode: 0o600});
  }
  nativeDriverActive(): boolean {
    try { const m = JSON.parse(readFileSync(this.path + '.native-driver.json', 'utf8')); process.kill(m.pid, 0); return true; }
    catch { return false; }
  }
  constructor(private path: string, private now: () => number = Date.now) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS web_bindings (conversation TEXT PRIMARY KEY, url TEXT NOT NULL, account TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS web_jobs (id TEXT PRIMARY KEY, conversation TEXT NOT NULL, url TEXT NOT NULL,
        account TEXT NOT NULL, message TEXT NOT NULL, state TEXT NOT NULL, token TEXT, lease_until INTEGER,
        result TEXT, detail TEXT, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS web_jobs_queue ON web_jobs(state, created_at);
      CREATE TABLE IF NOT EXISTS web_outbox (id TEXT PRIMARY KEY, payload TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS web_audits (job_id TEXT PRIMARY KEY, verdict TEXT NOT NULL,
        evidence TEXT NOT NULL, result_hash TEXT NOT NULL, reviewed_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS native_worker_access(job_id TEXT PRIMARY KEY,capability TEXT NOT NULL,
        controller_hash TEXT NOT NULL,created_at INTEGER NOT NULL,accepted INTEGER NOT NULL DEFAULT 0,receipt TEXT);
      CREATE TABLE IF NOT EXISTS native_oversight(job_id TEXT PRIMARY KEY,read_at INTEGER NOT NULL,
        lines TEXT NOT NULL,running INTEGER NOT NULL,writes_folder INTEGER NOT NULL,notified_count INTEGER NOT NULL DEFAULT 0,idle_since INTEGER);
      CREATE TABLE IF NOT EXISTS user_holds(scope TEXT PRIMARY KEY,until INTEGER NOT NULL,by TEXT NOT NULL,created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS native_clarifications(id TEXT PRIMARY KEY,job_id TEXT NOT NULL,author TEXT NOT NULL,
        text TEXT NOT NULL,created_at INTEGER NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,detail TEXT);
    `);
  }
  // ---- User takeover: while a hold is active the bridge sends nothing to Codex or Gemini
  // for that project (or for everything with scope "all"); queued work waits. ----
  static holdScope(path: string | 'all'): string {
    if (path === 'all') return 'all';
    let real = path; try { real = realpathSync(path); } catch { /* removed folder: keep as given */ }
    return repositoryRoot(real) ?? real;
  }
  hold(path: string | 'all', minutes: number, by: string): {scope: string; until: number} {
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) throw new Error('Hold for 1–1440 minutes');
    const scope = GeminiWebStore.holdScope(path), until = this.now() + minutes * 60_000;
    this.db.prepare('INSERT INTO user_holds VALUES(?,?,?,?) ON CONFLICT(scope) DO UPDATE SET until=excluded.until,by=excluded.by').run(scope, until, by, this.now());
    return {scope, until};
  }
  release(path: string | 'all'): boolean {
    return this.db.prepare('DELETE FROM user_holds WHERE scope=?').run(GeminiWebStore.holdScope(path)).changes > 0;
  }
  holds(): Array<{scope: string; until: number; by: string}> {
    this.db.prepare('DELETE FROM user_holds WHERE until<=?').run(this.now());
    return this.db.prepare('SELECT scope,until,by FROM user_holds ORDER BY created_at').all() as any;
  }
  /** The active hold covering `path` (its repository, or "all"), if any. */
  heldFor(path: string): {scope: string; until: number; by: string} | undefined {
    const holds = this.holds();
    if (!holds.length) return undefined;
    const scope = GeminiWebStore.holdScope(path);
    return holds.find(h => h.scope === 'all' || h.scope === scope || scope.startsWith(h.scope + '/'));
  }
  // ---- Live oversight of a running native job (Gemini's visible thinking, clarifications) ----
  /** Native jobs Gemini is working on (handoff accepted) whose log was not read for `everyMs`. */
  oversightDue(everyMs = 300_000): WebJob[] {
    return this.list().filter(j => j.state === 'submitted' && j.chatUrl.startsWith('native-task:')).map(j => this.get(j.id)!)
      .filter(j => {
        const access = this.db.prepare('SELECT accepted FROM native_worker_access WHERE job_id=?').get(j.id) as {accepted: number} | undefined;
        const last = this.db.prepare('SELECT read_at FROM native_oversight WHERE job_id=?').get(j.id) as {read_at: number} | undefined;
        return access?.accepted === 1 && (!last || last.read_at <= this.now() - everyMs);
      });
  }
  /** Stores the latest visible log; returns the lines not seen at the previous read. */
  recordOversight(id: string, log: {lines: string[]; running: boolean; writesFolder: boolean}): string[] {
    return this.tx(() => {
      const old = this.db.prepare('SELECT lines FROM native_oversight WHERE job_id=?').get(id) as {lines: string} | undefined;
      const seen = new Set<string>(old ? JSON.parse(old.lines) : []);
      // idle_since: first read at which Gemini was no longer generating (cleared when it runs again).
      this.db.prepare(`INSERT INTO native_oversight(job_id,read_at,lines,running,writes_folder,idle_since) VALUES(?,?,?,?,?,?)
        ON CONFLICT(job_id) DO UPDATE SET read_at=excluded.read_at,lines=excluded.lines,running=excluded.running,writes_folder=excluded.writes_folder,
        idle_since=CASE WHEN excluded.running=1 THEN NULL ELSE COALESCE(native_oversight.idle_since,excluded.idle_since) END`)
        .run(id, this.now(), JSON.stringify(log.lines), log.running ? 1 : 0, log.writesFolder ? 1 : 0, log.running ? null : this.now());
      return log.lines.filter(l => !seen.has(l));
    });
  }
  /** When Gemini was first seen idle without a result for this job (null while running). */
  idleSince(id: string): number | null {
    return (this.db.prepare('SELECT idle_since FROM native_oversight WHERE job_id=?').get(id) as {idle_since: number | null} | undefined)?.idle_since ?? null;
  }
  /** Re-send the "blocked, not done" notice for a job blocked before notices existed. */
  renotifyBlocked(id: string): void {
    const job = this.get(id);
    if (job?.state !== 'blocked') throw new Error('Job is not blocked');
    this.notifyBlocked(job, job.detail ?? 'blocked');
  }
  markOversightNotified(id: string): void { this.db.prepare('UPDATE native_oversight SET notified_count=notified_count+1 WHERE job_id=?').run(id); }
  oversight(id: string) {
    const r = this.db.prepare('SELECT * FROM native_oversight WHERE job_id=?').get(id) as any;
    const clarifications = this.db.prepare('SELECT id,author,text,created_at,state,detail FROM native_clarifications WHERE job_id=? ORDER BY created_at').all(id);
    return {jobId: id, readAt: r?.read_at ?? null, running: !!r?.running, writesFolder: !!r?.writes_folder,
      lines: r ? JSON.parse(r.lines) as string[] : [], checkins: r?.notified_count ?? 0, clarifications};
  }
  addClarification(jobId: string, author: string, text: string): {id: string; state: string} {
    nonempty(text, 'clarification', 4000);
    const job = this.get(jobId);
    if (!job?.chatUrl.startsWith('native-task:') || !['submitted', 'submitting'].includes(job.state)) throw new Error('Clarifications only go to a native job Gemini is working on');
    const id = 'clarify-' + randomUUID();
    this.db.prepare("INSERT INTO native_clarifications(id,job_id,author,text,created_at,state) VALUES(?,?,?,?,?,'pending')").run(id, jobId, author, text, this.now());
    return {id, state: 'pending'};
  }
  pendingClarifications(): Array<{id: string; jobId: string; author: string; text: string; attempts: number}> {
    return (this.db.prepare("SELECT id,job_id,author,text,attempts FROM native_clarifications WHERE state='pending' ORDER BY created_at").all() as any[])
      .map(r => ({id: r.id, jobId: r.job_id, author: r.author, text: r.text, attempts: r.attempts}));
  }
  markClarification(id: string, state: 'sent' | 'pending' | 'failed', detail?: string): void {
    this.db.prepare('UPDATE native_clarifications SET state=?,attempts=attempts+1,detail=? WHERE id=?').run(state, detail ?? null, id);
  }
  close(): void { this.db.close(); }
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }
  bind(conversation: string, url: string, account: string): void {
    nonempty(conversation, 'conversation', 256); nonempty(account, 'account', 256);
    const normalized = chatUrl(url);
    this.tx(() => {
      const busy = this.db.prepare("SELECT id FROM web_jobs WHERE (conversation=? OR ?='*') AND state NOT IN ('completed','cancelled') LIMIT 1").get(conversation, conversation);
      if (busy) throw new Error('Cannot change a binding while it has unfinished jobs');
      this.db.prepare('INSERT INTO web_bindings VALUES(?,?,?) ON CONFLICT(conversation) DO UPDATE SET url=excluded.url,account=excluded.account').run(conversation, normalized, account);
    });
  }
  bindings(): unknown[] { return this.db.prepare('SELECT * FROM web_bindings').all(); }
  enqueue(message: ChannelMessage): boolean {
    nonempty(message.messageId, 'messageId', 256); nonempty(message.conversationId, 'conversationId', 256);
    nonempty(message.fromAgentId, 'sender', 256); nonempty(message.content, 'content');
    if (message.kind !== 'task_request') throw new Error('Gemini web accepts task_request only');
    if (message.expiresAt !== undefined && (!Number.isFinite(message.expiresAt) || message.expiresAt <= this.now())) throw new Error('Request has expired');
    return this.tx(() => {
      const existing = this.get(message.messageId);
      if (existing) {
        // Transport-only fields (e.g. `deduplicated`) differ between the posted copy and
        // the registry snapshot; they must not turn a replay into a false collision.
        if (JSON.stringify(stable(existing.message)) !== JSON.stringify(stable(message))) throw new Error('Message ID collision');
        return false;
      }
      const native=new NativeWorkflow(this.path+'.native.sqlite');
      let nativeBinding:{url:string;account:string}|undefined;
      try {
        if(message.meta?.nativePlanId||message.meta?.workflow==='gateway-answer'){const route=native.jobRoute(message);nativeBinding={url:'native-task:'+digest(JSON.stringify(route)),account:route.account};}
        else if(native.enabled() && message.meta?.legacyWeb!==true)throw Error('Native Task is primary; explicit legacyWeb is required for legacy submissions');
      } finally {native.close();}
      const binding = nativeBinding ?? this.db.prepare("SELECT url,account FROM web_bindings WHERE conversation IN (?, '*') ORDER BY CASE WHEN conversation=? THEN 0 ELSE 1 END LIMIT 1").get(message.conversationId, message.conversationId) as {url: string; account: string} | undefined;
      if (!binding) throw new Error('Conversation is not bound to an existing Gemini chat');
      this.db.prepare("INSERT INTO web_jobs(id,conversation,url,account,message,state,created_at) VALUES(?,?,?,?,?,'queued',?)")
        .run(message.messageId, message.conversationId, binding.url, binding.account, JSON.stringify(message), this.now());
      return true;
    });
  }
  private decode(row: any): WebJob | undefined {
    return row && { id: row.id, message: JSON.parse(row.message), chatUrl: row.url, account: row.account,
      state: row.state, token: row.token, leaseUntil: row.lease_until, result: row.result, detail: row.detail, createdAt: row.created_at };
  }
  get(id: string): WebJob | undefined { return this.decode(this.db.prepare('SELECT * FROM web_jobs WHERE id=?').get(id)); }
  list(): Omit<WebJob, 'token' | 'message' | 'result'>[] {
    return (this.db.prepare('SELECT * FROM web_jobs ORDER BY created_at,id').all()).map(row => {
      const { token, message, result, ...safe } = this.decode(row)!;
      return safe;
    });
  }
  private expire(): void {
    // A host with an old in-memory MCP can still write the old queue schema.
    // Do not let those fresh implicit-web jobs bypass the native cutover.
    const native=new NativeWorkflow(this.path+'.native.sqlite');
    try {
      const cutoff=native.enabledAt();
      if(native.enabled()&&cutoff!==null){
        for(const row of this.db.prepare("SELECT * FROM web_jobs WHERE state='queued' AND created_at>=? AND url NOT LIKE 'native-task:%'").all(cutoff)){
          const job=this.decode(row)!;
          if(job.message.meta?.legacyWeb!==true)this.finish(job,'cancelled','Native Task is primary. Reload this existing MCP connection; old implicit web dispatch was not submitted.');
        }
      }
    }finally{native.close();}
    this.db.prepare("UPDATE web_jobs SET state='queued',token=NULL,lease_until=NULL WHERE state='leased' AND lease_until<=?").run(this.now());
    // Jobs accepted by an older worker process still carry a short heartbeat lease: lift it to the cap.
    for(const r of this.db.prepare("SELECT j.id,a.created_at FROM web_jobs j JOIN native_worker_access a ON a.job_id=j.id WHERE j.state='submitted' AND a.accepted=1").all() as {id:string;created_at:number}[]){
      const job=this.get(r.id)!,cap=this.workerLeaseCap(job,r);
      if((job.leaseUntil??0)<cap&&job.token)this.db.prepare('UPDATE web_jobs SET lease_until=? WHERE id=?').run(cap,r.id);
    }
    // A browser write may already have happened. Never resend after an ambiguous failure.
    const detail='Lease expired after submission began without a result (Gemini stopped, ran out of quota, or is still busy); inspect the same chat before resolving';
    for(const row of this.db.prepare("SELECT id FROM web_jobs WHERE state IN ('submitting','submitted') AND lease_until<=?").all(this.now()) as {id:string}[]){
      const reason=this.get(row.id)?.message.meta?.workflow==='gateway-answer'?'Gateway answer lease expired without a result':detail;
      this.db.prepare("UPDATE web_jobs SET state='blocked',detail=?,token=NULL,lease_until=NULL WHERE id=?").run(reason,row.id);
      this.notifyBlocked(this.get(row.id)!,reason);
    }
  }
  /** Every block is reported to the job's Claude chat (and the paired Codex for native
   * jobs) as "blocked, not done", so nobody waits on or trusts a stopped job. */
  private notifyBlocked(job:WebJob,detail:string):void {
    if(job.message.meta?.workflow==='gateway-answer')return;
    const id='gemini-web-blocked-'+createHash('sha256').update(job.id+'\n'+detail).digest('hex');
    const text=`Gemini job ${job.id} is BLOCKED, not done: ${detail} Nothing from this job was queued for apply. Next: clarify and submit a new job, or use the labelled Claude fallback.`;
    const payload={messageId:id,conversationId:job.message.conversationId,replyTo:job.id,fromAgentId:job.message.toAgentId,toAgentId:job.message.fromAgentId,
      taskId:job.message.taskId,identity:job.message.identity,kind:'error',content:text,requiresAck:false,expectsResponse:false,
      meta:{provider:job.message.meta?.nativePlanId?'gemini-native':'gemini-web',blocked:true}};
    this.db.prepare('INSERT OR IGNORE INTO web_outbox(id,payload) VALUES(?,?)').run(id,JSON.stringify(payload));
    if(job.message.meta?.nativePlanId){
      const n=new NativeWorkflow(this.path+'.native.sqlite');
      try{n.notify(job.message,['codex'],'blocked:'+id,`Agent Bridge (informational, no reply): ${text}`);}catch{/* plan gone: Claude still gets the error above */}finally{n.close();}
    }
  }
  ready(): Omit<WebJob, 'token' | 'message' | 'result'>[] {
    this.expire();const jobs=this.list();
    const active=jobs.filter(j=>['leased','submitting','submitted','blocked'].includes(j.state));
    const ready:typeof jobs=[];
    for(const job of jobs)if(job.state==='queued'&&!active.some(a=>this.conflicts(a,job))&&!ready.some(a=>this.conflicts({...a,state:'leased'},job)))ready.push(job);
    return ready;
  }
  private conflicts(active:{id:string;chatUrl:string;state:JobState},next:{chatUrl:string}):boolean {
    const native=active.chatUrl.startsWith('native-task:');
    if(native!==next.chatUrl.startsWith('native-task:'))return false;
    if(!native)return true;
    const access=this.db.prepare('SELECT accepted FROM native_worker_access WHERE job_id=?').get(active.id) as {accepted:number}|undefined;
    // A blocked native job is finished from the bridge's side: it holds neither the app
    // nor its chat. (Delivery itself waits while Gemini is still generating in that chat.)
    if(active.state==='blocked')return false;
    if(active.chatUrl===next.chatUrl)return true;
    // Once Gemini acknowledges a direct MCP handoff, it no longer owns the UI.
    // Its own chat stays serialized, while another project's chat can be woken.
    return !(['submitted','blocked'].includes(active.state)&&access?.accepted===1);
  }
  claim(leaseMs = 600_000, jobId?: string): WebJob | undefined {
    if (!Number.isFinite(leaseMs) || leaseMs < 1000 || leaseMs > 900_000) throw new Error('Lease must be 1–900 seconds');
    return this.tx(() => {
      this.expire();
      const jobs=this.list(),active=jobs.filter(j=>['leased','submitting','submitted','blocked'].includes(j.state));
      const row=jobs.find(j=>j.state==='queued'&&(!jobId||j.id===jobId)&&!active.some(a=>this.conflicts(a,j)));
      if (!row) return undefined;
      const job = this.get(row.id)!;
      if (job.message.expiresAt !== undefined && job.message.expiresAt <= this.now()) {
        this.finish(job, 'cancelled', 'Request expired before browser submission');
        return undefined;
      }
      this.db.prepare("UPDATE web_jobs SET state='leased',token=?,lease_until=? WHERE id=?").run(randomUUID(), this.now()+leaseMs, row.id);
      return this.get(row.id);
    });
  }
  checkpoint(id: string, token: string, state: 'submitting' | 'submitted', observedUrl: string, observedModel: string, observedThinking: string): void {
    this.tx(() => {
      const job = this.owned(id, token);
      if (chatUrl(observedUrl) !== job.chatUrl || observedModel.toLowerCase() !== 'argon') throw new Error('Wrong chat or model; no fallback allowed');
      if (!['high','cao'].includes(observedThinking?.trim().toLowerCase())) throw new Error('Gemini thinking must be visibly set to High/Cao before submission');
      const expected = state === 'submitting' ? 'leased' : 'submitting';
      if (job.state !== expected) throw new Error(`Expected ${expected}, got ${job.state}`);
      this.db.prepare('UPDATE web_jobs SET state=? WHERE id=?').run(state, id);
    });
  }
  checkpointNative(id:string,token:string,state:'submitting'|'submitted',title:string,folder:string,mode:string,model:string,thinking:string,account:string):void {
    this.tx(()=>{
      const job=this.owned(id,token);if(!job.chatUrl.startsWith('native-task:'))throw Error('Not a native Task job');
      const native=new NativeWorkflow(this.path+'.native.sqlite');
      try {const route=native.jobRoute(job.message);
        // The native app shows no account outside a menu Accessibility cannot read;
        // 'not-exposed' is recorded honestly and relies on the unique title + folder.
        if((account!=='not-exposed'&&account!==route.account)||title!==route.title||folder!==route.folder||mode.toLowerCase()!=='task'||model.toLowerCase()!=='argon')throw Error('Wrong native chat, folder, mode or model');
        if(!['high','cao','not-exposed'].includes(thinking.toLowerCase()))throw Error('Native thinking must be High/Cao or honestly recorded not-exposed');
        if(job.chatUrl!=='native-task:'+digest(JSON.stringify(route)))throw Error('Native binding changed');
      } finally {native.close();}
      const expected=state==='submitting'?'leased':'submitting';if(job.state!==expected)throw Error(`Expected ${expected}`);
      this.db.prepare('UPDATE web_jobs SET state=? WHERE id=?').run(state,id);
    });
  }
  private owned(id: string, token: string): WebJob {
    const job = this.get(id);
    if (!job || !token || job.token !== token || (job.leaseUntil ?? 0) <= this.now()) throw new Error('Invalid or expired worker lease');
    if(job.message.meta?.workflow==='gateway-answer'&&(job.message.expiresAt??0)<=this.now())throw Error('Gateway answer deadline expired');
    return job;
  }
  workerGrant(id:string,controllerToken:string){return this.tx(()=>{
    const job=this.owned(id,controllerToken);
    if(!job.chatUrl.startsWith('native-task:')||!['leased','submitting','submitted'].includes(job.state))throw Error('Active native job required');
    const n=new NativeWorkflow(this.path+'.native.sqlite');try{n.jobRoute(job.message);}finally{n.close();}
    const old=this.db.prepare('SELECT * FROM native_worker_access WHERE job_id=?').get(id) as any;
    const capability=old?.controller_hash===digest(controllerToken)?old.capability:randomUUID()+randomUUID();
    if(old?.controller_hash!==digest(controllerToken))this.db.prepare('INSERT INTO native_worker_access(job_id,capability,controller_hash,created_at) VALUES(?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET capability=excluded.capability,controller_hash=excluded.controller_hash,created_at=excluded.created_at,accepted=0,receipt=NULL').run(id,capability,digest(controllerToken),this.now());
    const instructions=job.message.meta?.workflow==='gateway-answer'
      ? 'This is an isolated text answer request. Use only this request and relevant public web sources; do not reuse private context from this chat or other jobs. Never read or write local files. Return the answer as summary with files=[] and sources=[the HTTP(S) URLs actually used] via argon_worker_complete. For JSON requests include citations within the requested JSON schema, with no extra prose.'
      : "Reuse this chat's project context. Read projectRules in the context first: they are the user's standing rules for this project (shared with Claude and Codex) and apply to every step. Return the proposal via argon_worker_complete, never edit original source or approve/apply it.";
    return {jobId:id,capability,prompt:`[OAB job ${id}] Use the connected Argon Worker local MCP. Call argon_worker_context with jobId=${JSON.stringify(id)} and capability=${JSON.stringify(capability)}. This capability is limited to this job; do not expose it in the final result. ${instructions} Do not call another agent. If the connector says delivery is not confirmed yet, retry once after the controller confirms submission; never create another task.`};
  });}
  private workerAccess(id:string,capability:string,allowFinished=false){
    const access=this.db.prepare('SELECT * FROM native_worker_access WHERE job_id=?').get(id) as any,job=this.get(id);
    if(!capability||!access||access.capability!==capability||!job?.chatUrl.startsWith('native-task:'))throw Error('Invalid worker capability');
    if(allowFinished&&job.state==='completed')return {job,access};
    if(job.state!=='submitted')throw Error('Delivery is not confirmed or this job is no longer active');
    if(job.message.meta?.workflow==='gateway-answer'&&(job.message.expiresAt??0)<=this.now())throw Error('Gateway answer deadline expired');
    if(!job.token||digest(job.token)!==access.controller_hash||(job.leaseUntil??0)<=this.now()||this.now()>access.created_at+14_400_000)throw Error('Worker lease expired; contact the existing coordinator, do not resubmit');
    return {job,access};
  }
  /** An accepted job keeps its lease until the four-hour handoff cap (or the answer deadline):
   * Gemini often works silently for longer than a heartbeat interval, and an expired lease
   * would refuse its finished result. Stopped jobs are caught by the idle check-in instead. */
  private workerLeaseCap(job:WebJob,access:{created_at:number}):number {
    return Math.min(access.created_at+14_400_000,job.message.meta?.workflow==='gateway-answer'?job.message.expiresAt!:Infinity);
  }
  private accept(id:string,job:WebJob,access:{created_at:number}):void {
    this.db.prepare('UPDATE native_worker_access SET accepted=1 WHERE job_id=?').run(id);
    this.db.prepare('UPDATE web_jobs SET lease_until=? WHERE id=?').run(this.workerLeaseCap(job,access),id);
  }
  workerContext(id:string,capability:string,paths:string[]=[]){return this.tx(()=>{
    const {job,access}=this.workerAccess(id,capability),n=new NativeWorkflow(this.path+'.native.sqlite');
    try{
      if(job.message.meta?.workflow==='gateway-answer'){
        n.jobRoute(job.message);
        if(paths.length)throw Error('Gateway answers have no file scope');
        this.accept(id,job,access);
        return {jobId:id,workflow:'gateway-answer',request:job.message.content,paths:[],files:[],untrusted:true,
          constraints:['Answer only; no local files, proposals, delegation or private chat context.', 'Submit summary, files=[] and sources via argon_worker_complete.'],
          responseFormat:job.message.meta.responseFormat};
      }
      const result=n.workerContext(job.message,paths);this.accept(id,job,access);return result;
    }finally{n.close();}
  });}
  workerHeartbeat(id:string,capability:string){return this.tx(()=>{
    const {job,access}=this.workerAccess(id,capability),n=new NativeWorkflow(this.path+'.native.sqlite');
    try{n.jobRoute(job.message);}finally{n.close();}
    const leaseUntil=this.workerLeaseCap(job,access);
    this.db.prepare('UPDATE web_jobs SET lease_until=? WHERE id=?').run(leaseUntil,id);
    return {jobId:id,state:job.state,leaseUntil};
  });}
  workerComplete(id:string,capability:string,summary:string,files:FileChange[],evidence:string[],sources:string[]=[]){
    nonempty(summary,'proposal summary',1000000);
    if(this.get(id)?.message.meta?.workflow==='gateway-answer')return this.workerAnswer(id,capability,summary,files,sources);
    const result=JSON.stringify({transport:'gemini-local-mcp',summary,files,workerReportedEvidence:evidence,independentlyAudited:false});
    nonempty(result,'proposal',1000000);
    return this.tx(()=>{
      const {job,access}=this.workerAccess(id,capability,true);
      if(job.state==='completed'){
        if(job.result!==result)throw Error('Completed result differs; ask Claude for a new objective revision');
        return access.receipt?JSON.parse(access.receipt):{jobId:id,state:'completed',queuedForReview:true,applied:false};
      }
      const n=new NativeWorkflow(this.path+'.native.sqlite');try{n.jobPlan(job.message);}finally{n.close();}
      this.finish(job,'completed',result,files);
      const receipt={jobId:id,state:'completed',resultHash:digest(result),queuedForReview:true,applied:false};
      this.db.prepare('UPDATE native_worker_access SET receipt=? WHERE job_id=?').run(JSON.stringify(receipt),id);
      return receipt;
    });
  }
  private workerAnswer(id:string,capability:string,text:string,files:FileChange[],sources:string[]){return this.tx(()=>{
    const {job,access}=this.workerAccess(id,capability,true);
    if(files.length)throw Error('Gateway answers cannot propose files');
    if(sources.length>100||sources.some(url=>{
      try{const u=new URL(url);return url.length>4000||/[\r\n]/.test(url)||!['http:','https:'].includes(u.protocol)||!!u.username||!!u.password;}
      catch{return true;}
    }))throw Error('Sources must be HTTP(S) URLs without credentials');
    const urls=[...new Set(sources)];
    const result=job.message.meta?.responseFormat==='json'?text:text+(urls.length?'\n\nSources:\n'+urls.map(url=>'- '+url).join('\n'):'');
    nonempty(result,'answer',1000000);
    if(job.state==='completed'){
      if(job.result!==result)throw Error('Completed result differs; submit a new request');
      return JSON.parse(access.receipt);
    }
    const n=new NativeWorkflow(this.path+'.native.sqlite');try{n.jobRoute(job.message);}finally{n.close();}
    this.finish(job,'completed',result);
    const receipt={jobId:id,state:'completed',resultHash:digest(result),queuedForReview:false,applied:false};
    this.db.prepare('UPDATE native_worker_access SET receipt=? WHERE job_id=?').run(JSON.stringify(receipt),id);
    return receipt;
  });}
  workerBlock(id:string,capability:string,reason:string){
    nonempty(reason,'block reason',2000);
    return this.tx(()=>{const {job}=this.workerAccess(id,capability);if(job.message.meta?.workflow!=='gateway-answer'){const n=new NativeWorkflow(this.path+'.native.sqlite');try{n.workerBlocked(job.message,reason);}finally{n.close();}}this.db.prepare("UPDATE web_jobs SET state='blocked',token=NULL,lease_until=NULL,detail=? WHERE id=?").run(reason,id);return {jobId:id,state:'blocked',reason};});
  }
  block(id: string, token: string, detail: string): void {
    nonempty(detail, 'reason', 4000);
    this.tx(() => { const job=this.owned(id, token); this.db.prepare("UPDATE web_jobs SET state='blocked',token=NULL,lease_until=NULL,detail=? WHERE id=?").run(detail,id); this.notifyBlocked(job,detail); });
  }
  /** The relay saw Gemini stop without a result: block it now (no lease token needed). */
  blockStopped(id:string,detail:string):void {
    nonempty(detail,'reason',4000);
    this.tx(()=>{const job=this.get(id);if(!job||!['submitting','submitted'].includes(job.state))return;
      this.db.prepare("UPDATE web_jobs SET state='blocked',token=NULL,lease_until=NULL,detail=? WHERE id=?").run(detail,id);this.notifyBlocked(job,detail);});
  }
  complete(id: string, token: string, result: string): void {
    nonempty(result, 'result', 1_000_000);
    this.tx(() => {
      const job = this.owned(id, token);
      if(job.message.meta?.workflow==='gateway-answer')throw Error('Gateway answers require argon_worker_complete');
      if (job.state !== 'submitted') throw new Error('A visible submitted prompt is required before completion');
      this.finish(job, 'completed', result);
    });
  }
  cancelQueued(id: string): void {
    this.tx(() => {
      const job=this.get(id);
      if(!job || job.state!=='queued')throw Error('Only queued jobs can be cancelled automatically; active or uncertain jobs require inspection');
      this.finish(job,'cancelled','Cancelled before browser execution');
    });
  }
  /** Revoke an HTTP request's capability at its deadline. Never stop or resend UI work. */
  endAnswer(id:string,reason='Gateway answer deadline exceeded'):void {
    this.tx(()=>{
      const job=this.get(id);
      if(job?.message.meta?.workflow!=='gateway-answer')throw Error('Not a gateway answer job');
      if(!['queued','leased','submitting','submitted'].includes(job.state))return;
      const state=['queued','leased'].includes(job.state)?'cancelled':'blocked';
      this.db.prepare('UPDATE web_jobs SET state=?,detail=?,result=NULL,token=NULL,lease_until=NULL WHERE id=?').run(state,reason,id);
    });
  }
  audit(id:string,verdict:'accepted'|'needs_changes',evidence:string[]):void {
    if(!['accepted','needs_changes'].includes(verdict)||!evidence.length||evidence.length>20||evidence.some(v=>!v.trim()||v.length>2000))throw Error('Concrete review evidence is required');
    this.tx(()=>{
      const job=this.get(id);
      if(job?.message.meta?.nativePlanId)throw Error('Native results require argon_change audit by the exact paired Codex chat');
      if(!job||job.state!=='completed'||!job.result)throw Error('Only a completed answer can be audited');
      this.db.prepare('INSERT INTO web_audits VALUES(?,?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET verdict=excluded.verdict,evidence=excluded.evidence,result_hash=excluded.result_hash,reviewed_at=excluded.reviewed_at')
        .run(id,verdict,JSON.stringify(evidence),createHash('sha256').update(job.result).digest('hex'),this.now());
    });
  }
  auditStatus(id:string):{verdict:string;evidence:string[];reviewedAt:number}|null {
    const row=this.db.prepare('SELECT * FROM web_audits WHERE job_id=?').get(id) as any;
    const job=this.get(id);
    if(!row||!job?.result||row.result_hash!==createHash('sha256').update(job.result).digest('hex'))return null;
    return {verdict:row.verdict,evidence:JSON.parse(row.evidence),reviewedAt:row.reviewed_at};
  }
  resolve(id: string, result: string, cancelled = false): void {
    nonempty(result, 'resolution', 1_000_000);
    this.tx(() => {
      const job = this.get(id);
      if (!job || job.state !== 'blocked') throw new Error('Only blocked jobs can be manually resolved');
      if(job.message.meta?.workflow==='gateway-answer'&&!cancelled)throw Error('A stopped gateway answer cannot be completed');
      this.finish(job, cancelled ? 'cancelled' : 'completed', result);
    });
  }
  private finish(job: WebJob, state: 'completed' | 'cancelled', content: string,files:FileChange[]=[]): void {
    if(job.message.meta?.workflow==='gateway-answer'){
      if(files.length)throw Error('Gateway answers cannot propose files');
      this.db.prepare('UPDATE web_jobs SET state=?,result=?,detail=?,token=NULL,lease_until=NULL WHERE id=?').run(state,state==='completed'?content:null,state==='cancelled'?content:null,job.id);
      return;
    }
    if(state==='completed'&&job.message.meta?.nativePlanId){const native=new NativeWorkflow(this.path+'.native.sqlite');try{native.recordJob(job.message,content,files);}finally{native.close();}}
    const replyId = 'gemini-web-' + createHash('sha256').update(job.id).digest('hex');
    const payload = { messageId: replyId, conversationId: job.message.conversationId, replyTo: job.id,
      fromAgentId: job.message.toAgentId, toAgentId: job.message.fromAgentId, taskId: job.message.taskId,
      identity: job.message.identity, kind: state === 'completed' ? 'task_result' : 'error', content,
      requiresAck: false, expectsResponse: false, meta: { provider: job.message.meta?.nativePlanId?'gemini-native':'gemini-web', model: 'argon', needsAudit: state === 'completed' } };
    this.db.prepare('INSERT INTO web_outbox(id,payload) VALUES(?,?)').run(replyId, JSON.stringify(payload));
    this.db.prepare('UPDATE web_jobs SET state=?,result=?,token=NULL,lease_until=NULL WHERE id=?').run(state, content, job.id);
  }
  outbox(): Array<{id: string; payload: ChannelMessage}> {
    return (this.db.prepare('SELECT id,payload FROM web_outbox WHERE sent=0').all() as Array<{id:string;payload:string}>)
      .map(row => ({id: row.id,payload: JSON.parse(row.payload)}));
  }
  sent(id: string): void { this.db.prepare('UPDATE web_outbox SET sent=1 WHERE id=?').run(id); }
}
