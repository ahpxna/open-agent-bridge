import { ChannelTransport } from '../client/channel-transport.js';
import { RegistryClient } from '../client/registry-client.js';
import type { AgentRegistration, ChannelMessage } from '../types/messages.js';
import {appendFileSync, realpathSync, statSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {dirname, join, sep} from 'node:path';
import {digest, NativeWorkflow, type AvailabilityNotice} from './native-workflow.js';
import {codexAllowed, codexPolicyLoader, type CodexPolicy, type CodexPolicyLoader} from './codex-policy.js';
import {hasActiveMeetingWaiter} from './gemini-file-watch.js';
import {GeminiWebWake} from './gemini-web-wake.js';
import {ChatGPTTaskWake} from './chatgpt-task-wake.js';
import {archiveDone} from './meeting-file.js';
import {CompanyBell, type BellEvent} from './company-bell.js';
import {CompanyRouter} from './company-router.js';
import {bossTags, companyBoss, normalizeBossId, readCompany} from './company-roster.js';
import {normalizeBossRole, type BossRole} from './boss-roles.js';
import {classifyRegistrationBossRole} from './session-router.js';
import {findRollout, firstLine} from './codex-handoff.js';
import {chairTarget, discoverMeetingFiles, meetingRoom, MeetingWatch, meetingWakeText, projectRoot, transcriptOf} from './meeting-watch.js';
import {codexLiveRateLimits} from './codex-quota.js';
import {CodexResumeQueue} from './codex-run.js';
import {writeWorkerStatus} from './worker-status.js';
import {WorkerTakeover} from './worker-takeover.js';
import {ClaudeReviewer, type ReviewerOptions} from './claude-reviewer.js';
import type {AgentRunner} from '../agent-gateway/gateway.js';
import { GeminiWebStore } from './store.js';
import {eventError, eventStep, messageContext, withEventContext, writeEvent} from '../shared/events.js';

export interface RelayOptions {
  registryUrl: string; agentId: string; identity: string; allowedSenders: string[]; allowLocalClients?: boolean; projectPath: string; statePath?:string; codexBinary?:string;
  /** Called once per new Codex quota outage, after the chats are told (the CLI shows the account-switch prompt). */
  onCodexOutage?:(n:AvailabilityNotice)=>void;
  /** Enables the independent Claude reviewer for Codex quota outages (claude-reviewer.ts). */
  reviewRunner?:AgentRunner; reviewer?:ReviewerOptions;
}
export function localRegistry(value: string): string {
  const u = new URL(value);
  if (u.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) ||
      u.username || u.password || u.pathname !== '/' || u.search || u.hash) throw new Error('Registry must be a plain loopback HTTP URL');
  return u.origin;
}
type LiveClient=AgentRegistration&{healthy?:boolean};
const liveClients=(clients:LiveClient[],identity:string)=>clients.filter(a=>a.entryType==='client'&&a.healthy!==false&&(a.identity??'global')===identity);
/** Classify the actual registration, not its wire provider or display name. */
const wakeBinding=(a:AgentRegistration,role:BossRole)=>{
  const binding=classifyRegistrationBossRole(a);
  if(!binding.ok||binding.role!==role||!a.projectPath)return undefined;
  return {bossRole:binding.role,targetProvider:binding.provider,targetSessionId:binding.sessionId,
    targetProject:a.projectPath,...(binding.twin&&binding.home?{codexTwin:binding.twin,codexHome:binding.home}:{})};
};
const wakePool=(clients:LiveClient[],identity:string,role:BossRole,file?:string)=>clients.filter(a=>
  a.entryType==='client'&&(a.identity??'global')===identity&&a.agentId!=='codex-progress-tracker'&&
  (!file||(!!a.projectPath&&meetingRoom(a.projectPath)===file))&&!!wakeBinding(a,role));
const oncePerSession=()=>{const seen=new Set<string>();return (a:AgentRegistration)=>{const session=a.sessionContext?.sessionId??a.agentId;if(seen.has(session))return false;seen.add(session);return true;};};
/** The user's tracker chat (one client per session). */
export function trackerTargets(clients:LiveClient[],identity:string,policy:CodexPolicy){
  return liveClients(clients,identity).filter(a=>!!policy.trackerProject&&a.projectPath===policy.trackerProject&&(a.sessionContext?.provider==='codex'||(!a.sessionContext&&/codex/i.test(a.clientInfo?.clientName??'')))).filter(oncePerSession());
}
const sameProject=(a:string,b:string)=>{const x=projectRoot(a),y=projectRoot(b);return x===y||x.startsWith(y+sep)||y.startsWith(x+sep);};

/** Claim the fixed tracker destination in the same durable bell row. The shared
 * boss resolver intentionally excludes this service ID, so it cannot use pin(). */
function beginTrackerDelivery(runtime: string, event: BellEvent): BellEvent | undefined {
  const db = new DatabaseSync(join(runtime, 'company-bell.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT body FROM events WHERE id=?').get(event.event);
      if (!row) {db.exec('ROLLBACK'); return undefined;}
      const body = String(row.body), current = JSON.parse(body) as BellEvent;
      if (current.identity !== event.identity || current.role !== 'tracker' ||
          (current.target !== undefined && current.target !== 'codex-progress-tracker') ||
          (current.delivery !== undefined && current.delivery !== 'queued')) {
        db.exec('ROLLBACK');
        return undefined;
      }
      const attempt: BellEvent = {...current, target: 'codex-progress-tracker', delivery: 'uncertain', attempt: randomUUID()};
      const changed = db.prepare('UPDATE events SET body=? WHERE id=? AND body=?')
        .run(JSON.stringify(attempt), event.event, body).changes;
      if (Number(changed) !== 1) {db.exec('ROLLBACK'); return undefined;}
      db.exec('COMMIT');
      return attempt;
    } catch (error) {
      try {db.exec('ROLLBACK');} catch {/* transaction already closed */}
      throw error;
    }
  } finally {db.close();}
}

/** Who hears about a provider outage or recovery: the tracker, and the Claude chats of the
 * project that hit it (worktrees included). A Codex outage seen with no reporting project
 * goes to the Codex-allowed projects. Every other chat reads the live worker status on its
 * next prompt, so it is not woken just to be told. Codex chats are never woken for it. */
export function availabilityNoticeTargets(clients:LiveClient[],identity:string,policy:CodexPolicy,notice:Pick<AvailabilityNotice,'provider'|'project'>){
  const concerned=(a:AgentRegistration)=>!!a.projectPath&&(notice.project
    ?sameProject(a.projectPath,notice.project)
    :(notice.provider??'codex')==='codex'&&codexAllowed(policy,a.projectPath));
  const claude=liveClients(clients,identity).filter(a=>a.sessionContext?.provider!=='codex'&&(a.sessionContext?.provider==='claude'||/claude/i.test(a.clientInfo?.clientName??''))&&concerned(a)).filter(oncePerSession());
  return {claude,tracker:trackerTargets(clients,identity,policy)};
}
/** Bridge notices are sent through the relay; this name keeps them from reading as Gemini's words. */
const NOTICE_SENDER='Agent Bridge (quota notice)';
const PROVIDER_TITLE={gemini:'Gemini',codex:'Codex','codex-cli':'Codex CLI',claude:'Claude',antigravity:'Antigravity'} as const;
const fallbackAdvice={gemini:'Claude does the work itself',codex:'use the labelled Claude self-review','codex-cli':'`oab codex run` work goes to Gemini or Claude, or to Codex desktop with --oab-desktop',claude:'other Claude chats may be out too; Gemini takes delegated work',antigravity:'give its work to Gemini or Claude'} as const;
const availabilityNoticeText=(n:AvailabilityNotice)=>{const p=n.provider??'codex',name=PROVIDER_TITLE[p];return n.kind==='recovered'
  ?`Agent Bridge: ${name} is available again (${n.evidence}). The outage record was cleared automatically; give ${name} work again as the policy says.${p==='codex'?' Codex still works only in Codex-allowed projects.':''} Informational, no reply needed.`
  :`Agent Bridge: ${name} is out of quota until ${new Date(n.expiresAt).toISOString()} (${n.evidence}); ${/resumes automatically at/.test(n.evidence)?'the same session and account will continue automatically':fallbackAdvice[p]}. The bridge announces the recovery automatically. Informational, no reply needed.`;};
/** The relay never opens a browser, reads cookies, or evaluates model output.
 * A worker uses its own approved browser tools and the durable lease protocol. */
const PEER_WORKER_IDS = new Set(['antigravity-worker', 'chatgpt-worker', 'gemini-worker']);
const ALLOWED_LOCAL_CLIENT = /claude|codex|antigravity|^(?:chatgpt|gemini)-worker$/i;
function isInternalNotice(m: ChannelMessage): boolean {
  const meta = m.meta;
  return !!(meta?.codexAvailability || meta?.takeoverReport || meta?.nativeWorkflow || meta?.stuck || meta?.heartbeat || meta?.blocked);
}
export class GeminiWebRelay {
  private transport: ChannelTransport;
  private registry: RegistryClient;
  private localSenders = new Set<string>();
  private knownAgents = new Map<string, AgentRegistration>();
  private codexSweptAt:number|undefined;
  private heavyCheckedAt:number|undefined;
  private codexAskAt={codex:0,'codex-cli':0};
  private statusWritten:string|undefined;
  private codexPolicy:CodexPolicyLoader;
  private reviewer?:ClaudeReviewer;
  private healthy: boolean | null = null;
  private meetingWatch?:MeetingWatch;
  private chairless=new Set<string>();
  private expiredBellEvents=new Set<string>();
  private meetingClients?:{at:number;list:LiveClient[]};
  private discoveredMeetings?:{at:number;list:string[]};
  private meetingArchivedAt?:number;
  private webWake?:GeminiWebWake;
  /** The IPC chat service and the wake must use this same owner and browser mutex. */
  geminiWebWake(): GeminiWebWake {
    if (!this.options.statePath) throw new Error('Gemini relay has no state path');
    return this.webWake ??= new GeminiWebWake(dirname(this.options.statePath));
  }
  private webWakeErrored=false;
  private webWakeRun?:Promise<void>;
  private gptWake?:ChatGPTTaskWake;
  private gptWakeRun?:Promise<void>;
  /** The review the last tick started, if any. */
  reviewInFlight:Promise<void>|null=null;
  constructor(private store: GeminiWebStore, private options: RelayOptions) {
    const registryUrl = localRegistry(options.registryUrl);
    if (!options.allowedSenders.length && !options.allowLocalClients) throw new Error('At least one exact sender ID must be allowed');
    this.transport = new ChannelTransport({registryUrl});
    this.registry = new RegistryClient(registryUrl);
    this.codexPolicy=codexPolicyLoader(join(dirname(options.statePath??'.'),'codex-policy.json'));
    // A reviewed candidate's held Codex audit request is closed, so Codex is not woken for it after the reset.
    if(options.statePath&&options.reviewRunner)this.reviewer=new ClaudeReviewer(options.statePath,options.reviewRunner,async(requests,detail)=>{
      for(const r of requests)await this.ack({messageId:r.messageId,conversationId:r.conversationId,state:'failed',actorId:options.agentId,actorType:'bridge',detail});
    },options.reviewer);
  }
  private allowedSender(agentId: string): boolean {
    if (agentId === this.options.agentId) return false;
    return this.options.allowedSenders.includes(agentId) || this.localSenders.has(agentId) ||
      (!!this.options.allowLocalClients && PEER_WORKER_IDS.has(agentId));
  }
  accepts(m: ChannelMessage): boolean {
    if (m.toAgentId !== this.options.agentId || (m.identity ?? 'global') !== this.options.identity) return false;
    if (!this.allowedSender(m.fromAgentId)) return false;
    if (m.kind === 'task_request') return true;
    // A reply to someone else's message is not a new request for Gemini.
    return m.kind === 'chat' && !m.replyTo && !isInternalNotice(m);
  }
  private eventOrigin(id: unknown): ChannelMessage | undefined {
    try { return typeof id === 'string' ? this.store.get(id)?.message : undefined; }
    catch { return undefined; } // Correlation lookup must not block delivery.
  }
  private deliver(message: ChannelMessage) {
    const id = message.replyTo ?? message.meta?.jobId;
    const origin = this.eventOrigin(id);
    return withEventContext(messageContext(origin ?? message), () => eventStep('relay', 'deliver', () => this.transport.postChannelMessage(message)));
  }
  private ack(payload: Parameters<ChannelTransport['postChannelAck']>[0]) {
    const origin = this.eventOrigin(payload.messageId);
    return withEventContext(messageContext(origin ?? {messageId: payload.messageId}), () => eventStep('relay', 'ack', () => this.transport.postChannelAck(payload)));
  }
  async tick(): Promise<void> {
    const started = Date.now();
    try {
      await this.tickOnce();
      if (this.healthy !== true) writeEvent({component: 'relay', step: 'poll', event: this.healthy === false ? 'recovered' : 'started', outcome: 'ok', duration_ms: Date.now() - started});
      this.healthy = true;
    } catch (error) {
      if (this.healthy !== false) writeEvent({component: 'relay', step: 'poll', event: 'outage', outcome: 'error', error_code: eventError(error), message: 'Relay poll failed', duration_ms: Date.now() - started});
      this.healthy = false;
      throw error;
    }
  }
  private chairTranscriptSize(chair:LiveClient,role:BossRole):number|undefined{
    const binding=wakeBinding(chair,role);
    if(!binding)return undefined;
    try{
      if(binding.targetProvider==='codex'){
        if(!binding.codexHome)return undefined;
        // Never search the other twin's sessions or share a session-only transcript cache.
        const path=chair.sessionContext?.transcriptPath??findRollout(binding.targetSessionId,binding.codexHome);
        if(!path)return undefined;
        const real=realpathSync(path),root=realpathSync(join(binding.codexHome,'sessions'));
        if(!real.startsWith(root+sep))return undefined;
        const meta=JSON.parse(firstLine(real))?.payload;
        if(typeof meta?.id!=='string'||meta.id.toLowerCase()!==binding.targetSessionId.toLowerCase()||
          typeof meta.cwd!=='string'||projectRoot(meta.cwd)!==projectRoot(chair.projectPath))return undefined;
        return statSync(real).size;
      }
      const path=transcriptOf(chair);
      return path?statSync(path).size:undefined;
    }catch{return undefined;}
  }
  /** Gemini works from gemini.md files, not bridge messages: when it writes in a TASK's Log, wake
   * that TASK's chair the same way Gemini results used to reach chats. Chats list refreshes each minute. */
  private async wakeMeetingChairs(statePath:string){
    const o=this.options;
    this.meetingWatch??=new MeetingWatch(statePath+'.meeting-watch.json',Number(process.env.OAB_MEETING_SETTLE_MS)||5_000);
    if(!this.meetingClients||Date.now()-this.meetingClients.at>=15_000)this.meetingClients={at:Date.now(),list:await this.registry.listAgents()};
    const watch=this.meetingWatch;
    if(!this.discoveredMeetings||Date.now()-this.discoveredMeetings.at>=60_000)this.discoveredMeetings={at:Date.now(),list:discoverMeetingFiles()};
    const candidates=[...new Set([...MeetingWatch.candidates(liveClients(this.meetingClients.list,o.identity)),...this.discoveredMeetings.list])];
    const runtime = dirname(statePath), roster = readCompany(runtime);
    const routed = (_file: string, line: string) => bossTags(line).some(role => role !== 'gemini' || !!companyBoss(roster, dirname(_file), role));
    const resting = new Set(new CompanyRouter(runtime).readState().resting.map(normalizeBossRole));
    const bell = new CompanyBell(runtime);
    try {
      for (const file of new Set([...candidates, ...bell.files(o.identity)])) {
        try {bell.scan(file, o.identity);} catch (error) {console.error('[company bell] ' + String(error));}
      }
      const events = bell.pending(o.identity);
      const active = events.filter(event => {
        if (Date.now() - event.since < 24 * 3_600_000) return true;
        if (!this.expiredBellEvents.has(event.event)) {
          this.expiredBellEvents.add(event.event);
          console.error(`[company bell] expired undelivered event ${event.event} (${event.role}: ${event.target ?? 'unregistered'})`);
        }
        return false;
      });
      const needsOffline = active.some(event => {
        const role = normalizeBossRole(event.role);
        return role === 'codex' || role === 'codex-cli';
      });
      const offline = needsOffline ? await this.registry.listOfflineClients(o.identity) : [];
      const livePool = liveClients(this.meetingClients.list, o.identity);
      const clients = [...livePool, ...offline.filter(a => !livePool.some(l => l.agentId === a.agentId))];

      // Pin every resolvable Codex destination before applying rest or online/offline policy.
      // The outbox persists the exact identity/project/room/agent/twin/home/session binding.
      const pinned = new Map<string, Awaited<ReturnType<CompanyBell['pin']>>>();
      for (const event of active) {
        const role = normalizeBossRole(event.role);
        if (role !== 'codex' && role !== 'codex-cli') continue;
        try {
          const resolved = bell.pin(event, clients);
          const destination = resolved?.event.destination;
          if (resolved && destination && destination.agentId === resolved.target.agentId &&
              destination.identity === o.identity && destination.bossRole === role &&
              destination.provider === 'codex' && destination.codexTwin && destination.codexHome) {
            pinned.set(event.event, resolved);
          }
        } catch (error) {console.error('[company bell] pin ' + event.event + ': ' + String(error));}
      }

      for (const event of active) {
        try {
          if (event.role === 'tracker') {
            const attempt = beginTrackerDelivery(runtime, event);
            if (!attempt?.target) continue;
            try {
              await this.deliver({
                messageId: 'company-' + attempt.event,
                conversationId: 'company-' + attempt.event,
                fromAgentId: o.agentId,
                fromAgentName: 'Agent Bridge (company)',
                toAgentId: attempt.target,
                identity: attempt.identity,
                kind: 'chat',
                createdAt: attempt.since,
                requiresAck: false,
                expectsResponse: false,
                content: attempt.file
                  ? 'gemini.md TASK ' + attempt.task + ' (' + attempt.file + '): ' + attempt.line
                  : attempt.line,
                meta: {meetingWatch: true, file: attempt.file, taskId: attempt.task, tracker: true},
              });
              bell.done(attempt);
            } catch (error) {
              console.error('[company bell] uncertain tracker delivery ' + attempt.event + ': ' + String(error));
            }
            continue;
          }
          const role = normalizeBossRole(event.role);
          if (role === 'gemini') {
            if (resting.has(role) || !event.target || !event.file || !event.task) continue;
            // enqueueCompanyWake commits the existing headless wake before the outbox is completed.
            this.geminiWebWake().enqueueCompanyWake(normalizeBossId(role, event.target).slice(2), event.task, event.file);
            bell.done(event);
            continue;
          }
          // Claude and non-boss/tracker events are deliberately not woken by this relay.
          if (role !== 'codex' && role !== 'codex-cli') continue;
          const resolved = pinned.get(event.event);
          if (!resolved || resting.has(role)) continue;
          const attempt = bell.beginDelivery(resolved.event, clients);
          if (!attempt) continue;
          const destination = attempt.event.destination;
          if (!destination || destination.agentId !== attempt.target.agentId ||
              destination.identity !== o.identity || destination.bossRole !== role) continue;
          const sleeping = !livePool.some(a => a.agentId === attempt.target.agentId);
          const message: ChannelMessage = {
            messageId: 'company-' + attempt.event.event,
            conversationId: 'company-' + attempt.event.event,
            fromAgentId: o.agentId,
            fromAgentName: 'Agent Bridge (company)',
            toAgentId: attempt.target.agentId,
            identity: destination.identity,
            kind: 'chat',
            createdAt: attempt.event.since,
            requiresAck: false,
            expectsResponse: false,
            content: attempt.event.file
              ? 'gemini.md TASK ' + attempt.event.task + ' (' + attempt.event.file + '): ' + attempt.event.line
              : attempt.event.line,
            meta: {
              meetingWatch: true,
              file: attempt.event.file,
              taskId: attempt.event.task,
              bossRole: destination.bossRole,
              targetProvider: destination.provider,
              targetSessionId: destination.sessionId,
              targetProject: destination.projectPath,
              ...(destination.codexTwin ? {codexTwin: destination.codexTwin} : {}),
              ...(destination.codexHome ? {codexHome: destination.codexHome} : {}),
              ...(sleeping ? {wakeIfOffline: true} : {}),
            },
          };
          try {
            await this.deliver(message);
            // A resolved POST is the registry's durable acceptance; complete this exact attempt only.
            bell.done(attempt.event);
          } catch (error) {
            // Transport errors are ambiguous (the registry may already have persisted the message).
            // Keep the attempt uncertain; never retryRejected without a proven non-acceptance signal.
            console.error('[company bell] uncertain delivery ' + attempt.event.event + ': ' + String(error));
          }
        } catch (error) {console.error('[company bell] ' + String(error));}
      }
    } finally {bell.close();}
    watch.scan(candidates, routed);
    const waiting=watch.pending();
    const now=Date.now();
    if(this.meetingArchivedAt===undefined||now-this.meetingArchivedAt>=600_000){
      this.meetingArchivedAt=now;
      const pendingFiles=new Set(waiting.map(w=>w.file)),stateDir=dirname(statePath);
      for(const file of candidates){
        if(pendingFiles.has(file))continue;
        let real=file;try{real=realpathSync(file);}catch{/* keep raw */}
        if(hasActiveMeetingWaiter(stateDir,real,now))continue;
        try{archiveDone(file,now,2*3_600_000);}catch(e){console.error(`[gemini.md archive] ${file}: ${String(e)}`);}
      }
    }
    if(waiting.length){
      // A chair that is offline keeps its wake until it is back; a wake a day old is dropped, sent or not.
      const clients=await this.registry.listAgents();
      for(const w of waiting){
        if(watch.expired(w)){writeEvent({component:'relay',step:'meeting-watch',event:'wake_expired',outcome:'skip',message:`${w.file} TASK ${w.id}`,duration_ms:0});watch.done(w);continue;}
        if(!watch.current(w)){watch.done(w);continue;}
        const role=normalizeBossRole(w.provider);
        if(!role||role==='gemini'||role==='claude'||resting.has(role))continue;
        const pool=wakePool(clients.filter(a=>a.healthy!==false),o.identity,role,w.file);
        const selected=chairTarget(pool,o.identity,w.file,w);
        const binding=selected?wakeBinding(selected,role):undefined;
        const chair=binding&&pool.filter(a=>a.sessionContext?.sessionId.toLowerCase()===binding.targetSessionId.toLowerCase()).length===1?selected:undefined;
        if(!chair||!binding){
          // Said once per wake: a TASK whose From line lacks `session <chat id>` and whose chat can't be told apart.
          if(!this.chairless.has(w.event)){this.chairless.add(w.event);writeEvent({component:'relay',step:'meeting-watch',event:'no_chair',outcome:'skip',message:`${w.file} TASK ${w.id}: no live ${w.provider} chat matches (add session <chat id> to From)`,duration_ms:0});console.error(`[gemini.md watch] ${w.file} TASK ${w.id}: no chair chat found; waiting`);}
          continue;
        }
        // One failed delivery stays queued without holding up the others.
        try{
          let content=meetingWakeText(w);
          const threshold=Number(process.env.OAB_BRANCH_BYTES)||3_000_000;
          const chatKey=JSON.stringify([o.identity,binding.targetProject,role,binding.codexHome??null,binding.targetSessionId]);
          const bytes=this.chairTranscriptSize(chair,role);
          const hintMb=bytes!==undefined&&bytes>=threshold&&watch.branchHintDue(chatKey)?Math.max(1,Math.round(bytes/1_000_000)):undefined;
          if(hintMb!==undefined)content+=`\nYour chat is long (~${hintMb} MB): branch now per policy (handoff in the TASK, fresh chat, new id in From).`;
          await this.deliver({messageId:'meeting-wake-'+digest(w.event).slice(0,12),conversationId:'meeting-watch',fromAgentId:o.agentId,fromAgentName:'Agent Bridge (gemini.md)',toAgentId:chair.agentId,identity:o.identity,kind:'chat',createdAt:w.since,requiresAck:false,expectsResponse:false,meta:{meetingWatch:true,file:w.file,taskId:w.id,...binding},content});
          if(hintMb!==undefined){watch.markBranchHint(chatKey);writeEvent({component:'relay',step:'meeting-watch',event:'branch_hint',outcome:'ok',message:`${w.file} TASK ${w.id} (${chatKey}, ~${hintMb} MB)`,duration_ms:0});}
          watch.done(w);
        }catch(e){console.error(`[gemini.md watch] ${w.file} TASK ${w.id}: ${String(e)}`);}
      }
    }
    // A headless send can take a minute: it runs beside the relay tick, one at a time.
    const webErr=(e:unknown)=>{if(!this.webWakeErrored){this.webWakeErrored=true;console.error(`[gemini-web-wake] ${String(e)}`);}};
    try{
      if(!resting.has('gemini')){
      const wake = this.geminiWebWake();
      wake.scan(candidates, routed);
      this.webWakeRun??=wake.flush().catch(webErr).finally(()=>{this.webWakeRun=undefined;});
      }
    }catch(e){webErr(e);}
    // A TASK with a `ChatGPT:` line hands its new Log lines to the ChatGPT peer; the answer is logged and wakes the chair.
    const gptErr=(e:unknown)=>console.error(`[chatgpt-task-wake] ${String(e)}`);
    try{
      this.gptWake??=new ChatGPTTaskWake(dirname(statePath),localRegistry(o.registryUrl));
      this.gptWake.scan(candidates);
      this.gptWakeRun??=this.gptWake.flush().catch(gptErr).finally(()=>{this.gptWakeRun=undefined;});
    }catch(e){gptErr(e);}
  }
  private async tickOnce(): Promise<void> {
    const o = this.options;
    if(o.statePath){
      const resumes=new CodexResumeQueue(o.statePath);
      try{await resumes.tick(Date.now(),cwd=>!!this.store.heldFor(cwd));}finally{resumes.close();}
    }
    const registration: AgentRegistration = {
      agentId: o.agentId, name: 'Gemini web (Argon)', url: '', wsUrl: '', port: 0,
      projectPath: o.projectPath, projectName: 'Gemini web relay', projectType: 'browser',
      registeredAt: Date.now(), entryType: 'client', identity: o.identity,
      clientInfo: {clientName: 'gemini-web', clientVersion: '0.1.0'},
      card: {name: 'Gemini web (Argon)', description: 'Existing-chat browser worker; requires an approved browser tool and explicit conversation binding.',
        url: '', version: '0.1.0', protocolVersion: '0.3.0',
        capabilities: {streaming: false, pushNotifications: false, stateTransitionHistory: true},
        defaultInputModes: ['text'], defaultOutputModes: ['text'], skills: []},
    };
    await this.transport.registerClient(registration);
    // A fault here must not stop Gemini jobs or notices: it is logged and tried again next tick.
    if(o.statePath)await this.wakeMeetingChairs(o.statePath).catch(e=>console.error(`[gemini.md watch] ${String(e)}`));
    if (o.allowLocalClients || this.store.pendingOutboundConversations().length > 0) {
      const agents = await this.registry.listAgents();
      this.store.syncPeers(agents, o.agentId, o.registryUrl);
      this.knownAgents = new Map(agents.filter(a => (a.identity ?? 'global') === o.identity).map(a => [a.agentId, a]));
      if (o.allowLocalClients) {
        this.localSenders = new Set(agents.filter(a =>
          a.agentId !== o.agentId && (a.identity ?? 'global') === o.identity &&
          (PEER_WORKER_IDS.has(a.agentId) ||
            (a.entryType === 'client' && (ALLOWED_LOCAL_CLIENT.test(a.clientInfo?.clientName ?? '') || ALLOWED_LOCAL_CLIENT.test(a.sessionContext?.provider ?? ''))))
        ).map(a => a.agentId));
      }
    }
    const convIds = new Set<string>((await this.registry.listChannelConversations({pendingOnly: true})).map(c => c.conversationId));
    for (const cid of this.store.pendingOutboundConversations()) convIds.add(cid);
    // Reconcile persisted snapshots, including requests posted while this process was down.
    for (const conversationId of convIds) {
      const snapshot = await this.registry.getChannelConversation(conversationId);
      if (!snapshot) continue;
      for (const message of snapshot.messages) {
        if (message.toAgentId === o.agentId && (message.identity ?? 'global') === o.identity && message.fromAgentId !== o.agentId) {
          const sender = this.knownAgents.get(message.fromAgentId);
          const reply = this.store.receivePeerReply(message, sender);
          if (reply) {
            if (!reply.duplicate && !snapshot.acknowledgements.some(a => a.messageId === message.messageId && ['answered', 'failed'].includes(a.state))) {
              await this.ack({messageId: message.messageId, conversationId: message.conversationId,
                state: 'answered', actorId: o.agentId, actorType: 'bridge', detail: `Queued peer reply for Gemini job ${reply.jobId}`});
            }
            continue;
          }
        }
        if (!this.accepts(message)) continue;
        if (snapshot.acknowledgements.some(a => a.messageId === message.messageId && ['answered','failed'].includes(a.state))) continue;
        try {
          let toEnqueue = message;
          if (message.kind !== 'task_request') {
            const sender = this.knownAgents.get(message.fromAgentId);
            const senderName = sender?.name || message.fromAgentName || message.fromAgentId;
            const senderProject = sender?.projectPath || (typeof message.meta?.project === 'string' ? message.meta.project : '') || (typeof message.meta?.senderProject === 'string' ? message.meta.senderProject : '');
            const senderType = sender?.clientInfo?.clientName || sender?.sessionContext?.provider || (PEER_WORKER_IDS.has(message.fromAgentId) ? message.fromAgentId : 'peer');
            toEnqueue = {
              ...message,
              meta: {
                ...message.meta,
                workflow: 'peer-message',
                peerSender: {agentId: message.fromAgentId, name: senderName, project: senderProject, agentType: senderType},
              },
            };
          }
          const fresh = this.store.enqueue(toEnqueue);
          if (fresh) await this.ack({messageId: message.messageId, conversationId: message.conversationId,
            state: 'delivered_to_bridge', actorId: o.agentId, actorType: 'bridge', detail: 'Durably queued; not yet sent to Gemini'});
        } catch (err) {
          writeEvent({...messageContext(message), component: 'relay', step: 'enqueue', event: 'delivery_failed', outcome: 'error',
            error_code: err instanceof Error && /Message ID collision/.test(err.message) ? 'message_id_collision' : 'enqueue_failed',
            message: 'Incoming message could not be queued', duration_ms: 0});
          // Unbound conversations stay pending: binding later must not require a new request.
          const r = message.meta?.nativeRoute as {title?:string;project?:string}|undefined;
          const label = r?.title ? `${r.title} (${r.project ?? o.projectPath})` : (r?.project || o.projectPath || message.conversationId);
          console.error(`[Gemini web] [${label}] ${message.messageId}: ${String(err)}`);
        }
      }
    }
    if(o.statePath){const native=new NativeWorkflow(o.statePath+'.native.sqlite');try{
      let swept=false;
      // While a Codex quota outage is recorded, Codex itself is asked (no model turn), so
      // its recovery is announced within seconds of the real reset.
      // Each Codex twin (desktop, CLI) is its own account: asked with its own home.
      for(const p of ['codex','codex-cli'] as const){
        if(!o.codexBinary||!native.codexQuotaRecorded(p))this.codexAskAt[p]=0;
        else if(Date.now()>=this.codexAskAt[p]){this.codexAskAt[p]=native.codexLiveCheck(await codexLiveRateLimits(o.codexBinary,20_000,{home:native.codexHomeOf(p)}),p);swept=true;}
      }
      if(this.codexSweptAt===undefined||Date.now()-this.codexSweptAt>=60_000){native.availabilitySweep();native.codexReadingOutage(o.identity);native.codexReadingOutage(o.identity,'codex-cli');this.codexSweptAt=Date.now();swept=true;}
      const notices=native.availabilityNotices();
      if(notices.length){const clients=await this.registry.listAgents(),policy=this.codexPolicy();
        for(const n of notices){
          const targets=availabilityNoticeTargets(clients,n.identity,policy,n),content=availabilityNoticeText(n),name=PROVIDER_TITLE[n.provider??'codex'];
          const report=`Agent Bridge: ${name} ${n.kind==='recovered'?'available again; outage cleared automatically':`out of quota until ${new Date(n.expiresAt).toISOString()}; ${fallbackAdvice[n.provider??'codex']}`} (${n.evidence.replace(/[\r\n]+/g,' ')}). Informational, no reply needed.`;
          for(const a of [...targets.claude,...targets.tracker])await this.deliver({messageId:'codex-availability-'+digest(JSON.stringify([n.id,a.agentId])),conversationId:'codex-availability',fromAgentId:o.agentId,fromAgentName:NOTICE_SENDER,toAgentId:a.agentId,identity:n.identity,kind:'chat',createdAt:Date.now(),requiresAck:false,expectsResponse:false,meta:{codexAvailability:true,provider:n.provider??'codex',quiet:true},content:targets.tracker.includes(a)?report:content});
          if(!targets.tracker.length)appendFileSync(join(dirname(o.statePath),'progress-inbox.md'),`\n## ${new Date().toISOString()}\n${report}\n`,{mode:0o600});
          native.availabilityNoticeSent(n.id);
          if(n.kind==='outage'&&(n.provider??'codex')==='codex')o.onCodexOutage?.(n);
        }
      }
      // The status file is what every new prompt sees; rewrite it when an outage starts or ends, and each sweep so labels stay current.
      const outages=native.availabilityStatus(o.identity),key=JSON.stringify(outages);
      if(swept||notices.length||key!==this.statusWritten){writeWorkerStatus(o.statePath,outages);this.statusWritten=key;}
      // Jobs that stopped on quota go to the next worker; waiting ones are retried each sweep and when a provider recovers.
      const takeover=new WorkerTakeover(o.statePath);try{
        takeover.run(swept||notices.some(n=>n.kind==='recovered'));
        const reports=takeover.reports();
        if(reports.length){const clients=await this.registry.listAgents(),policy=this.codexPolicy();
          for(const r of reports){
            const tracker=trackerTargets(clients,r.identity,policy);
            for(const a of tracker)await this.deliver({messageId:'takeover-report-'+digest(JSON.stringify([r.id,a.agentId])),conversationId:'codex-availability',fromAgentId:o.agentId,fromAgentName:'Agent Bridge (takeover report)',toAgentId:a.agentId,identity:r.identity,kind:'chat',createdAt:Date.now(),requiresAck:false,expectsResponse:false,content:r.content,meta:{takeoverReport:true,jobId:r.jobId}});
            if(!tracker.length)appendFileSync(join(dirname(o.statePath),'progress-inbox.md'),`\n## ${new Date().toISOString()}\n${r.content}\n`,{mode:0o600});
            takeover.reportSent(r.id);
          }
        }
      }finally{takeover.close();}
      // A bound Gemini chat that grew heavy is reported once to the tracker, so a new chat replaces it.
      if(this.heavyCheckedAt===undefined||Date.now()-this.heavyCheckedAt>=3600_000){
        this.heavyCheckedAt=Date.now();
        const heavy=this.store.heavyChats();
        if(heavy.length){const tracker=trackerTargets(await this.registry.listAgents(),o.identity,this.codexPolicy());
          for(const h of heavy){
            const next=/-(\d+)$/.test(h.title)?h.title.replace(/-(\d+)$/,(_,d)=>'-'+(Number(d)+1)):h.title+'-2';
            const content=`Agent Bridge: Gemini chat "${h.title}" (${h.folder}) is heavy: ${h.handoffs} bridge handoffs since ${new Date(h.since).toISOString().slice(0,10)}, and every turn re-reads the whole chat. Next: create a new Gemini Task chat "${next}" in that same folder and bind it as the route (as done for job-apply-os-2). Informational, no reply needed.`;
            for(const a of tracker)await this.deliver({messageId:'heavy-chat-'+digest(JSON.stringify([h.chatUrl,a.agentId])),conversationId:'codex-availability',fromAgentId:o.agentId,fromAgentName:NOTICE_SENDER,toAgentId:a.agentId,identity:o.identity,kind:'chat',createdAt:Date.now(),requiresAck:false,expectsResponse:false,meta:{heavyChat:true,quiet:true},content});
            if(!tracker.length)appendFileSync(join(dirname(o.statePath),'progress-inbox.md'),`\n## ${new Date().toISOString()}\n${content}\n`,{mode:0o600});
            this.store.heavyChatReported(h.chatUrl);
          }
        }
      }
      for(const e of native.outbox()){await this.deliver(e.payload);native.sent(e.id);}
    }finally{native.close();}}
    // While Codex is out of quota its audits go to the independent Claude reviewer, one at a time in the background.
    try{const review=this.reviewer?.tick(o.identity);if(review)this.reviewInFlight=review.catch(e=>console.error(`[Claude reviewer] ${String(e)}`));}
    catch(e){console.error(`[Claude reviewer] ${String(e)}`);}
    for (const item of this.store.outbox()) {
      // Stable messageId makes a retry after a lost HTTP response idempotent in the registry.
      await this.deliver(item.payload);
      if (item.payload.replyTo) {
        await this.ack({messageId: item.payload.replyTo, conversationId: item.payload.conversationId,
          state: item.payload.kind === 'error' ? 'failed' : 'answered', actorId: o.agentId, actorType: 'bridge'});
      }
      this.store.sent(item.id);
    }
  }
}
