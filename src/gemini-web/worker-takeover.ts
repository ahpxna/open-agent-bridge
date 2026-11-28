import {DatabaseSync} from 'node:sqlite';
import {chmodSync, mkdirSync, readFileSync, statSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {digest, NativeWorkflow, type Plan, type Provider} from './native-workflow.js';
import {findWorkspaceChanges} from './task-workspace.js';
import type {ChannelMessage} from '../types/messages.js';

/** What a stopped job left behind, so the next worker continues it instead of starting over. */
export interface TakeoverCheckpoint {
  id:string; jobId:string; planId:string; revisionPlanId:string|null; stopReason:string; stoppedWorker:Provider;
  state:'dispatched'|'waiting-for-worker'|'dropped'; assignedWorker:Provider|null;
  /** Scope files that differ from the plan's base, with their current content (null when deleted or too large). */
  partialDiff:Array<{path:string;baseDigest:string|null;currentDigest:string|null;currentContent:string|null}>;
  /** A stopped Gemini's own working copy (Gemini never writes the real folder): where it is and which scope files differ from the base. */
  workspace?:{dir:string;changed:string[]};
  progressLines:string[]; reportedTests:string[]; messageIds:string[]; createdAt:number; updatedAt:number;
}
export interface TakeoverReport {id:string; jobId:string; identity:string; content:string;}
const KEEP_CONTENT_MAX=200_000,LINES_MAX=20;
/** A takeover nobody could pick up for this long is dropped; the blocked notice and tracker report still stand. */
export const TAKEOVER_WAIT_MS=24*3_600_000;
/** Stop reasons that mean the worker ran out of quota or tokens (the lease-expiry block names that cause too). */
export const isQuotaStopReason=(r:string)=>/\b(usage|rate) limit|\b(out of|exceeded|exhausted|hit) (your |the )?(quota|tokens)\b|\bquota (exceeded|exhausted|limit|reached)|insufficient credits|limit reached|try again (later|at|in)\b|ran out of quota/i.test(r);
export const TAKEOVER_QUEUE_SQL='CREATE TABLE IF NOT EXISTS native_takeover_queue(job_id TEXT PRIMARY KEY,reason TEXT NOT NULL,stopped TEXT NOT NULL,queued_at INTEGER NOT NULL,done INTEGER NOT NULL DEFAULT 0)';

/** Hands a native job that stopped on quota (or on a stale plan) to the next worker:
 * Claude (labelled claude-fallback), then Codex in Codex-allowed projects, else waits until
 * one recovers. The store queues candidates when it blocks a job; the relay runs this. */
export class WorkerTakeover {
  private db:DatabaseSync;
  constructor(private statePath:string,private now:()=>number=()=>Date.now(),private tasksDir?:string){
    mkdirSync(dirname(statePath),{recursive:true,mode:0o700});this.db=new DatabaseSync(statePath);chmodSync(statePath,0o600);
    this.db.exec(`PRAGMA journal_mode=WAL;PRAGMA busy_timeout=5000;${TAKEOVER_QUEUE_SQL};
      CREATE TABLE IF NOT EXISTS native_takeovers(job_id TEXT PRIMARY KEY,state TEXT NOT NULL,body TEXT NOT NULL,updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS native_takeover_reports(id TEXT PRIMARY KEY,job_id TEXT NOT NULL,identity TEXT NOT NULL,content TEXT NOT NULL,sent INTEGER NOT NULL DEFAULT 0);`);
  }
  close(){this.db.close();}
  checkpoint(jobId:string):TakeoverCheckpoint|null{const r=this.db.prepare('SELECT body FROM native_takeovers WHERE job_id=?').get(jobId);return r?JSON.parse(String(r.body)):null;}
  /** Progress reports for the user's tracker chat, sent by the relay. */
  reports():TakeoverReport[]{return this.db.prepare('SELECT id,job_id,identity,content FROM native_takeover_reports WHERE sent=0 ORDER BY rowid').all().map(r=>({id:String(r.id),jobId:String(r.job_id),identity:String(r.identity),content:String(r.content)}));}
  reportSent(id:string){this.db.prepare('UPDATE native_takeover_reports SET sent=1 WHERE id=?').run(id);}
  /** Handles newly queued stops; with `retry`, also re-tries jobs still waiting for a worker. */
  run(retry=false):TakeoverCheckpoint[]{
    const out:TakeoverCheckpoint[]=[];
    for(const q of this.db.prepare('SELECT job_id,reason,stopped FROM native_takeover_queue WHERE done=0 ORDER BY queued_at').all()){
      let cp:TakeoverCheckpoint|null=null;try{cp=this.takeOverJob(String(q.job_id),String(q.reason),String(q.stopped) as Provider);}catch{/* plan gone: the blocked notice already went out */}
      this.db.prepare('UPDATE native_takeover_queue SET done=1 WHERE job_id=?').run(String(q.job_id));if(cp)out.push(cp);
    }
    if(retry)for(const r of this.db.prepare("SELECT job_id FROM native_takeovers WHERE state='waiting-for-worker' ORDER BY updated_at").all()){
      const prev=this.checkpoint(String(r.job_id))!;try{const cp=this.takeOverJob(prev.jobId,prev.stopReason,prev.stoppedWorker);if(cp)out.push(cp);}catch{/* retried on the next sweep */}
    }
    return out;
  }
  takeOverJob(jobId:string,stopReason:string,stoppedWorker:Provider='gemini'):TakeoverCheckpoint|null{
    const job=this.db.prepare('SELECT state,message FROM web_jobs WHERE id=?').get(jobId) as {state:string;message:string}|undefined;
    const prev=this.checkpoint(jobId);
    if(prev?.state==='dispatched')return prev;
    if(!job)return null;
    const msg=JSON.parse(job.message) as ChannelMessage,planId=msg.meta?.nativePlanId;
    if(typeof planId!=='string'||msg.meta?.workflow==='gateway-answer')return null;
    const now=this.now();
    // Finished some other way, or waited a day for a free worker: stop retrying.
    if(job.state!=='blocked'||(prev&&now-prev.createdAt>=TAKEOVER_WAIT_MS)){if(prev){prev.state='dropped';prev.updatedAt=now;this.save(prev);}return prev;}
    const n=new NativeWorkflow(this.statePath+'.native.sqlite',this.now);
    try{
      const old=n.planById(planId),root=n.planRoot(old),next=this.selectWorker(n,old,stoppedWorker);
      const partialDiff=old.paths.flatMap(rel=>{
        const baseDigest=old.base[rel]??null;let currentDigest:string|null=null,currentContent:string|null=null;
        try{const dest=join(root,rel);if(statSync(dest).isFile()){const b=readFileSync(dest);currentDigest=digest(b);currentContent=b.length<=KEEP_CONTENT_MAX?b.toString('utf8'):null;}}catch{/* deleted */}
        return currentDigest===baseDigest?[]:[{path:rel,baseDigest,currentDigest,currentContent}];
      });
      const hb=this.db.prepare('SELECT notes FROM native_heartbeats WHERE job_id=?').get(jobId),ov=this.db.prepare('SELECT lines FROM native_oversight WHERE job_id=?').get(jobId);
      const progressLines=[...(hb?JSON.parse(String(hb.notes)) as string[]:[]),...(ov?JSON.parse(String(ov.lines)) as string[]:[])].slice(-LINES_MAX);
      const cp:TakeoverCheckpoint={id:prev?.id??'checkpoint-'+digest(jobId),jobId,planId:old.id,revisionPlanId:null,stopReason,stoppedWorker,
        state:next?'dispatched':'waiting-for-worker',assignedWorker:next,partialDiff,progressLines,
        reportedTests:progressLines.filter(l=>/\b(tests?|vitest|tsc|biome|passed|failed)\b/i.test(l)),messageIds:[],createdAt:prev?.createdAt??now,updatedAt:now};
      const ws=stoppedWorker==='gemini'?findWorkspaceChanges(old,this.tasksDir):null;
      if(ws?.files.length)cp.workspace={dir:ws.dir,changed:ws.files.map(f=>f.path)};
      if(!next){this.save(cp);return cp;}
      // The revision is made at dispatch, so its base is the tree the next worker actually starts from.
      const rev=n.createTakeoverRevision(old.id,next);cp.revisionPlanId=rev.id;
      const changed=partialDiff.map(d=>d.path).join(', ')||'none';
      const notes=progressLines.length?` The stopped worker's last progress notes (its own words, unverified): ${progressLines.slice(-5).map(l=>JSON.stringify(l.slice(0,300))).join('; ')}.`:'';
      const head=`Agent Bridge takeover: ${stoppedWorker} job ${jobId} stopped (${stopReason.replace(/\s+/g,' ').slice(0,400)}). Revision plan ${rev.id} (revisionOf ${old.id}; confirmations carried over because only the base changed) keeps the same objective on the current tree. Scope files already changed on disk (kept, never discarded): ${changed}.${cp.workspace?` Gemini's own working copy ${cp.workspace.dir} has unsubmitted edits to ${cp.workspace.changed.join(', ')} (untrusted): continue from them, or if they are complete queue them for review with argon_change(action="stage_workspace", planId="${old.id}").`:''}${notes}`;
      const meta={takeover:true,jobId,planId:rev.id,revisionOf:old.id,worker:next,checkpointId:cp.id};
      if(next==='claude')cp.messageIds=n.notifyPlan(rev,['claude'],`takeover:${jobId}:${rev.id}`,`${head} Take it over yourself: read argon_plan(action="get", id="${rev.id}") and only the changed files the remaining work needs; the objective stays confirmed and finished parts need no second review. Finish the objective, run the tests, then queue it with argon_change(action="stage_local", planId="${rev.id}", text, files) (origin claude-fallback) for the usual audit, approve and apply.`,meta);
      else cp.messageIds=[...n.notifyPlan(rev,['codex'],`takeover:${jobId}:${rev.id}`,`${head} Claude is unavailable, so take it over in ${root}: finish the objective within the plan's paths, run the tests, and report the result and test evidence to the paired Claude chat. Do not touch files outside the plan.`,meta),
        ...n.notifyPlan(rev,['claude'],`takeover-info:${jobId}:${rev.id}`,`${head} Claude is unavailable, so the paired Codex took it over. Informational, no reply needed.`,{...meta,informational:true})];
      this.db.prepare('INSERT OR IGNORE INTO native_takeover_reports(id,job_id,identity,content) VALUES(?,?,?,?)').run('takeover-report-'+digest(JSON.stringify([jobId,rev.id])),jobId,old.identity,
        `Agent Bridge takeover: job ${jobId} in ${old.route.title} (${old.route.project}) stopped (${stopReason.replace(/\s+/g,' ').slice(0,200)}); handed to ${next==='claude'?'Claude (claude-fallback)':'Codex'} as revision plan ${rev.id}. Changed files kept: ${changed}. Informational, no reply needed.`);
      this.save(cp);return cp;
    }finally{n.close();}
  }
  /** Claude first; Codex only where the user's policy allows it. */
  private selectWorker(n:NativeWorkflow,p:Plan,stopped:Provider):Provider|null{
    if(stopped!=='claude'&&!n.unavailable(p.claude,'claude'))return 'claude';
    if(stopped!=='codex'&&n.codexAllowedFor(p.route.project)&&!n.unavailable(p.claude,'codex'))return 'codex';
    return null;
  }
  private save(cp:TakeoverCheckpoint){this.db.prepare('INSERT INTO native_takeovers VALUES(?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET state=excluded.state,body=excluded.body,updated_at=excluded.updated_at').run(cp.jobId,cp.state,JSON.stringify(cp),cp.updatedAt);}
}
