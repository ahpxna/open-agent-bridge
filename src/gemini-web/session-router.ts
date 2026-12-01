import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { AgentRegistration } from '../types/messages.js';
import { codexDaemonSocketPath } from '../client/codex-daemon-socket.js';
import { findRollout, firstLine } from './codex-handoff.js';
import { codexCliHome, codexDesktopHome } from './codex-quota.js';
import { canonicalCodexHome, codexTwinForHome, configuredCodexHomes, validateCodexTwinHome, type CodexTwin } from './codex-twins.js';
import { codexTwinToBossRole, type BossRole } from './boss-roles.js';

export type CodexThreadOrigin =
  | { status: 'resolved'; twin: CodexTwin; home: string; id: string; cwd: string }
  | { status: 'ambiguous'; homes: string[]; reason: string }
  | { status: 'not_found'; reason: string }
  | { status: 'mismatch'; reason: string };

const threadMetaCache = new Map<string, { id: string; cwd: string } | 'mismatch'>();

function readRolloutMetaInHome(thread: string, canonicalHome: string): { id: string; cwd: string } | 'mismatch' | undefined {
  const key = `${canonicalHome}\0${thread}`;
  if (threadMetaCache.has(key)) return threadMetaCache.get(key);
  const path = findRollout(thread, canonicalHome);
  if (!path) return undefined;
  try {
    const meta = JSON.parse(firstLine(path))?.payload;
    if (typeof meta?.id !== 'string' || typeof meta?.cwd !== 'string') return 'mismatch';
    if (meta.id.toLowerCase() !== thread.toLowerCase()) {
      threadMetaCache.set(key, 'mismatch');
      return 'mismatch';
    }
    const hit = { id: meta.id as string, cwd: meta.cwd as string };
    threadMetaCache.set(key, hit);
    return hit;
  } catch {
    return 'mismatch';
  }
}

/** Explicit, fail-closed rollout origin lookup across both configured Codex homes.
 *  Never prefers Desktop on collision; verifies payload.id === thread and caches by canonical home + sessionId. */
export function resolveCodexThreadOrigin(
  thread: string,
  opts: { env?: NodeJS.ProcessEnv; desktopHome?: string; cliHome?: string } = {},
): CodexThreadOrigin {
  const env = opts.env ?? process.env;
  let desktop: string;
  let cli: string;
  try {
    if (opts.desktopHome || opts.cliHome) {
      desktop = canonicalCodexHome(opts.desktopHome ?? codexDesktopHome(env));
      cli = canonicalCodexHome(opts.cliHome ?? codexCliHome(env));
      if (desktop === cli) {
        return { status: 'ambiguous', homes: [desktop], reason: `Codex desktop and CLI homes resolve to the same directory: ${desktop}` };
      }
    } else {
      ({ desktop, cli } = configuredCodexHomes(env));
    }
  } catch (error) {
    return { status: 'ambiguous', homes: [], reason: error instanceof Error ? error.message : String(error) };
  }
  const dMeta = readRolloutMetaInHome(thread, desktop);
  const cMeta = readRolloutMetaInHome(thread, cli);
  if (dMeta === 'mismatch' || cMeta === 'mismatch') {
    return { status: 'mismatch', reason: `Rollout payload.id does not match requested thread ${thread}` };
  }
  if (dMeta && cMeta) {
    return { status: 'ambiguous', homes: [desktop, cli], reason: `Thread ${thread} exists in both Desktop and CLI Codex homes` };
  }
  if (dMeta) return { status: 'resolved', twin: 'desktop', home: desktop, id: dMeta.id, cwd: dMeta.cwd };
  if (cMeta) return { status: 'resolved', twin: 'cli', home: cli, id: cMeta.id, cwd: cMeta.cwd };
  return { status: 'not_found', reason: `No verified rollout found for thread ${thread} in configured Codex homes` };
}

/** Compatibility wrapper: returns CLI thread metadata only when uniquely resolved to CLI home. */
export function cliThreadMeta(thread: string): { id: string; cwd: string } | undefined {
  const origin = resolveCodexThreadOrigin(thread);
  return origin.status === 'resolved' && origin.twin === 'cli' ? { id: origin.id, cwd: origin.cwd } : undefined;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export interface SessionContext {
  provider: 'claude' | 'codex';
  sessionId: string;
  transcriptPath?: string;
  title?: string;
  codexTwin?: CodexTwin;
  codexHome?: string;
}

export type RegistrationBossClassification =
  | { ok: true; role: BossRole; provider: 'claude' | 'codex'; twin?: CodexTwin; home?: string; sessionId: string }
  | {
      ok: false;
      reason:
        | 'missing_session'
        | 'unsupported_provider'
        | 'invalid_codex_twin'
        | 'unknown_codex_home'
        | 'twin_home_mismatch'
        | 'codex_home_collision'
        | 'ambiguous_codex_twin'
        | 'unresolved_codex_twin';
      detail: string;
    };

/** Shared fail-closed classifier turning a registration into a canonical BossRole (or explicit unresolved reason). */
export function classifyRegistrationBossRole(
  reg: Pick<AgentRegistration, 'sessionContext'>,
  opts: { env?: NodeJS.ProcessEnv; desktopHome?: string; cliHome?: string } = {},
): RegistrationBossClassification {
  const ctx = reg.sessionContext;
  if (!ctx?.sessionId) {
    return { ok: false, reason: 'missing_session', detail: 'Registration has no sessionContext.sessionId' };
  }
  if (ctx.provider === 'claude') {
    return { ok: true, role: 'claude', provider: 'claude', sessionId: ctx.sessionId };
  }
  if (ctx.provider !== 'codex') {
    return { ok: false, reason: 'unsupported_provider', detail: `Unsupported provider: ${String(ctx.provider)}` };
  }
  if (ctx.codexTwin !== undefined || ctx.codexHome !== undefined) {
    const checked = validateCodexTwinHome(ctx.codexTwin, ctx.codexHome, opts.env);
    if (!checked.ok) return { ok: false, reason: checked.reason, detail: checked.detail };
    if (checked.twin && checked.home) {
      return {
        ok: true,
        role: codexTwinToBossRole(checked.twin),
        provider: 'codex',
        twin: checked.twin,
        home: checked.home,
        sessionId: ctx.sessionId,
      };
    }
  }
  // Legacy Codex registration without twin/home metadata: verify exact thread in configured homes (fail-closed).
  const origin = resolveCodexThreadOrigin(ctx.sessionId, opts);
  if (origin.status === 'resolved') {
    return {
      ok: true,
      role: codexTwinToBossRole(origin.twin),
      provider: 'codex',
      twin: origin.twin,
      home: origin.home,
      sessionId: ctx.sessionId,
    };
  }
  if (origin.status === 'ambiguous') {
    return { ok: false, reason: 'ambiguous_codex_twin', detail: origin.reason };
  }
  return { ok: false, reason: 'unresolved_codex_twin', detail: origin.reason };
}

/** Child environment identifies the owning session. Never infer it from cwd or recency. */
export function sessionContext(env: NodeJS.ProcessEnv = process.env, provider?: 'claude' | 'codex'): SessionContext | undefined {
  const codex = env.CODEX_THREAD_ID ?? env.AGENT_BRIDGE_CODEX_THREAD_ID;
  if (provider !== 'claude' && codex && uuid.test(codex)) {
    if (env.CODEX_HOME?.trim()) {
      const home = canonicalCodexHome(env.CODEX_HOME);
      let twin: CodexTwin | undefined;
      try { twin = codexTwinForHome(home, env); } catch { twin = undefined; }
      return { provider: 'codex', sessionId: codex, codexHome: home, ...(twin ? { codexTwin: twin } : {}) };
    }
    const origin = resolveCodexThreadOrigin(codex, { env });
    if (origin.status === 'resolved') {
      return { provider: 'codex', sessionId: codex, codexTwin: origin.twin, codexHome: origin.home };
    }
    return { provider: 'codex', sessionId: codex };
  }
  if(provider==='codex')return undefined;
  const log = env.CLAUDE_CODE_SESSION_LOG;
  const id = log && uuid.test(basename(log,'.jsonl')) ? basename(log,'.jsonl') : env.CLAUDE_CODE_SESSION_ID?.replace(/^local_/, '');
  if (id && uuid.test(id)) return {provider:'claude',sessionId:id,transcriptPath:log,title:env.CLAUDE_CODE_SESSION_NAME};
  const socket=env.CLAUDE_CODE_MESSAGING_SOCKET;
  if(socket){
    let canonicalSocket=socket;
    try{canonicalSocket=realpathSync(socket);}catch{/* Preserve exact legacy lookup if resolution fails. */}
    let recorded:SessionContext|undefined;
    // Only the canonical socket and its exact legacy spelling may supply identity.
    for(const path of new Set([canonicalSocket,socket])){
      try{
        const file=join(homedir(),'AgentBridge/runtime/claude-identities',createHash('sha256').update(path).digest('hex')+'.json');
        const candidate=JSON.parse(readFileSync(file,'utf8')) as SessionContext;
        if(candidate?.provider!=='claude'||typeof candidate.sessionId!=='string'||!uuid.test(candidate.sessionId))return undefined;
        if(recorded&&recorded.sessionId!==candidate.sessionId)return undefined;
        recorded??=candidate;
      }catch(error){
        if((error as NodeJS.ErrnoException).code!=='ENOENT')return undefined;
      }
    }
    return recorded;
  }
  return undefined;
}
export interface ImportRecord { source_path: string; imported_thread_id: string; imported_at: number; title?: string; }
export function readImports(path?:string): ImportRecord[] {
  const file=path??join(process.env.CODEX_HOME ?? join(homedir(),'.codex'),'external_agent_session_imports.json');
  let records:ImportRecord[]=[];
  if(existsSync(file)){
    const data=JSON.parse(readFileSync(file,'utf8'));
    if(!Array.isArray(data.records))throw Error('Unrecognized Codex import history; routing held');
    records=data.records.filter((r:ImportRecord)=>typeof r.source_path==='string'&&uuid.test(r.imported_thread_id));
  }
  // Explicit bridge bindings are recorded in our DB, never written into Codex's
  // private import file. A caller supplying an import fixture gets that file only.
  const routes=(process.env.OAB_GEMINI_STATE??join(homedir(),'AgentBridge/runtime/gemini-web.sqlite'))+'.routes.sqlite';
  if(!path&&existsSync(routes)){
    const db=new DatabaseSync(routes,{readOnly:true});
    try{
      const cols=db.prepare('PRAGMA table_info(session_routes)').all() as {name:string}[];
      if(cols.some(c=>c.name==='source_path')){
        const bound=db.prepare("SELECT source_path,thread_id,title FROM session_routes WHERE state='bound' AND source_path IS NOT NULL").all() as {source_path:string;thread_id:string;title:string}[];
        const explicit=new Set(bound.map(r=>canonical(r.source_path)));
        records=records.filter(r=>!explicit.has(canonical(r.source_path)));
        records.push(...bound.filter(r=>uuid.test(r.thread_id)).map(r=>({source_path:r.source_path,imported_thread_id:r.thread_id,imported_at:Date.now(),title:r.title})));
      }
    }finally{db.close();}
  }
  return records;
}
function canonical(path:string):string { return existsSync(path) ? realpathSync(path) : path; }
/** Main checkout of the repository containing `dir` (via the shared git common dir). */
export function repositoryRoot(dir:string):string|undefined {
  if(!existsSync(dir))return undefined;
  try{
    const common=execFileSync('git',['-C',dir,'rev-parse','--path-format=absolute','--git-common-dir'],{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:5000}).trim();
    return basename(common)==='.git'?canonical(dirname(common)):canonical(common);
  }catch{return undefined;}
}
/** The same folder in the main checkout when `dir` lies in a linked git worktree; undefined in
 * the main checkout itself, outside git, or for a bare repository's worktrees. */
export function worktreeOrigin(dir:string):string|undefined {
  if(!existsSync(dir))return undefined;
  try{
    const [top,gitDir,common]=execFileSync('git',['-C',dir,'rev-parse','--path-format=absolute','--show-toplevel','--git-dir','--git-common-dir'],{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:5000}).trim().split('\n');
    if(!top||!gitDir||!common||canonical(gitDir)===canonical(common)||basename(common)!=='.git')return undefined;
    return join(canonical(dirname(common)),relative(canonical(top),canonical(dir)));
  }catch{return undefined;}
}
/** True when both folders are worktrees (or the main checkout) of one git repository.
 * A worktree folder that was since removed counts if it sat inside that main checkout. */
export function sameRepository(a:string,b:string):boolean {
  const ra=repositoryRoot(a),rb=repositoryRoot(b);
  if(ra&&rb)return ra===rb;
  const root=ra??rb,other=ra?b:a;
  return !!root&&(other===root||other.startsWith(root+'/'));
}
export function sourcePath(source:SessionContext,cwd:string):string {
  if (source.transcriptPath) {
    if (basename(source.transcriptPath,'.jsonl')!==source.sessionId) throw Error('Transcript/session ID mismatch');
    return canonical(source.transcriptPath);
  }
  return join(homedir(),'.claude','projects',cwd.replace(/[^a-zA-Z0-9]/g,'-'),source.sessionId+'.jsonl');
}
/** Reverse lookup uses only the exact import record, never a project/title guess. */
export function pairedClaude(sender:AgentRegistration,agents:AgentRegistration[],imports=readImports()):AgentRegistration {
  if(sender.sessionContext?.provider!=='codex')throw Error('Exact Codex session required');
  const paths=[...new Set(imports.filter(r=>r.imported_thread_id===sender.sessionContext!.sessionId).map(r=>canonical(r.source_path)))];
  if(paths.length!==1)throw Error('Missing or ambiguous imported Claude counterpart; routing held');
  const matches=agents.filter(a=>a.sessionContext?.provider==='claude'
    &&(a.identity??'global')===(sender.identity??'global')
    &&(canonical(a.projectPath)===canonical(sender.projectPath)||sameRepository(a.projectPath,sender.projectPath))
    &&sourcePath(a.sessionContext,a.projectPath)===paths[0]);
  if(matches.length!==1)throw Error('Exact imported Claude registration missing or ambiguous; routing held');
  return matches[0];
}
/** Optional metadata from an already-bound target. A path is only a consistency
 * check against configured homes, never a new home supplied by the caller. */
export interface CodexRpcContext {
  codexTwin?: CodexTwin;
  codexHome?: string;
}
export interface ThreadApi {
  read(id:string,context?:CodexRpcContext):Promise<{id:string;cwd:string}>;
  create(cwd:string,context?:CodexRpcContext):Promise<string>;
  name(id:string,title:string,context?:CodexRpcContext):Promise<void>;
}
type RpcCall = [string,Record<string,unknown>];
type ResolvedRpcContext = { codexTwin: CodexTwin; codexHome: string };

/** Resolve once per batch, before connecting or spawning. Legacy calls must
 * identify an exact persisted thread; a new thread requires an explicit twin. */
function resolveRpcContext(calls:RpcCall[],context?:CodexRpcContext):ResolvedRpcContext {
  const checked=validateCodexTwinHome(context?.codexTwin,context?.codexHome);
  if(!checked.ok)throw Error(`Codex RPC routing held: ${checked.detail}`);
  const ids=new Set<string>();
  for(const [,params] of calls){
    if(params.threadId===undefined)continue;
    if(typeof params.threadId!=='string'||!uuid.test(params.threadId))throw Error('Codex RPC routing held: invalid thread ID');
    ids.add(params.threadId);
  }
  if(checked.twin&&checked.home){
    for(const id of ids){
      if(readRolloutMetaInHome(id,checked.home)==='mismatch')throw Error(`Codex RPC routing held: rollout mismatch for ${id}`);
    }
    return {codexTwin:checked.twin,codexHome:checked.home};
  }
  let resolved:ResolvedRpcContext|undefined;
  for(const id of ids){
    const origin=resolveCodexThreadOrigin(id);
    if(origin.status!=='resolved')throw Error(`Codex RPC routing held: ${origin.reason}`);
    if(resolved&&resolved.codexHome!==origin.home)throw Error('Codex RPC routing held: batch spans Codex homes');
    resolved={codexTwin:origin.twin,codexHome:origin.home};
  }
  if(!resolved)throw Error('Codex RPC routing held: explicit twin required without a verified thread');
  return resolved;
}
function rpcSocket(context:ResolvedRpcContext):string|null {
  return codexDaemonSocketPath(context.codexHome);
}
/** Official app-server JSON-RPC on its exact local control socket. The old
 * socket argument remains accepted only if it matches the resolved home. */
export async function daemonRpc(method:string,params:Record<string,unknown>,contextOrSocket?:CodexRpcContext|string|null,context?:CodexRpcContext):Promise<any> {
  const resolved=resolveRpcContext([[method,params]],typeof contextOrSocket==='object'&&contextOrSocket!==null?contextOrSocket:context);
  const socketPath=rpcSocket(resolved);
  if(typeof contextOrSocket==='string'&&contextOrSocket!==socketPath)throw Error('Codex RPC routing held: socket/home mismatch');
  if(contextOrSocket===null||!socketPath)throw Error('Codex app-server is not running for the resolved home');
  return new Promise((resolve,reject)=>{
    const ws=new WebSocket(`ws+unix://${socketPath}:/`);let settled=false;
    const finish=(error?:Error,result?:unknown)=>{if(settled)return;settled=true;clearTimeout(timer);ws.close();error?reject(error):resolve(result);};
    const timer=setTimeout(()=>finish(Error('Codex RPC timed out; outcome may be uncertain')),15000);
    ws.on('error',err=>finish(err));ws.on('close',()=>finish(Error('Codex RPC connection closed')));
    ws.on('open',()=>ws.send(JSON.stringify({id:1,method:'initialize',params:{clientInfo:{name:'open-agent-bridge-router',version:'0.1.0'}}})));
    ws.on('message',raw=>{
      let m:any;try{m=JSON.parse(String(raw));}catch{return;}
      if(m.id!==1&&m.id!==2)return;
      if(m.error)return finish(Error(JSON.stringify(m.error)));
      if(m.id===1){ws.send(JSON.stringify({method:'initialized'}));ws.send(JSON.stringify({id:2,method,params}));}
      else finish(undefined,m.result);
    });
  });
}
/** Metadata operations may use a short-lived stdio app-server when Desktop owns
 * the runtime without exposing the CLI daemon socket. Inference goes through
 * `codex exec resume` on the exact persisted chat (dispatcher codexExec). */
export async function stdioRpc(binary:string,method:string,params:Record<string,unknown>,context?:CodexRpcContext):Promise<any>{
  return (await stdioCalls(binary,[[method,params]],context))[0];
}
/** Several calls in ONE short-lived app-server, e.g. thread/resume then
 * thread/name/set: a fresh process has no thread loaded, so a lone
 * name/set fails with "thread not loaded". */
export async function stdioCalls(binary:string,calls:RpcCall[],context?:CodexRpcContext):Promise<any[]>{
  const resolved=resolveRpcContext(calls,context);
  return new Promise((resolve,reject)=>{
    const child=spawn(binary,['app-server','--stdio'],{env:{...process.env,CODEX_HOME:resolved.codexHome},stdio:['pipe','pipe','ignore']});let settled=false;
    const lines=createInterface({input:child.stdout});const results:any[]=[];
    const finish=(error?:Error)=>{if(settled)return;settled=true;clearTimeout(timer);lines.close();child.stdin.end();child.kill();error?reject(error):resolve(results);};
    const timer=setTimeout(()=>finish(Error('Codex metadata RPC timed out; outcome may be uncertain')),30000);
    child.on('error',e=>finish(e));child.on('exit',()=>finish(Error('Codex metadata process exited')));child.stdin.on('error',e=>finish(e));
    const next=(index:number)=>{
      if(index>calls.length)return finish();
      const [method,params]=calls[index-1];child.stdin.write(JSON.stringify({id:index+1,method,params})+'\n');
    };
    lines.on('line',line=>{
      let m:any;try{m=JSON.parse(line);}catch{return;}
      if(typeof m.id!=='number'||m.id<1||m.id>calls.length+1)return;
      if(m.error)return finish(Error(JSON.stringify(m.error)));
      if(m.id===1){child.stdin.write(JSON.stringify({method:'initialized'})+'\n');return next(1);}
      results.push(m.result);next(m.id);
    });
    child.stdin.write(JSON.stringify({id:1,method:'initialize',params:{clientInfo:{name:'open-agent-bridge-router',version:'0.1.0'}}})+'\n');
  });
}
export function localThreads(binary='codex'):ThreadApi {
  const rpc=async(method:string,params:Record<string,unknown>,context?:CodexRpcContext)=>{
    const resolved=resolveRpcContext([[method,params]],context);
    const socket=rpcSocket(resolved);
    return socket?daemonRpc(method,params,socket,resolved):stdioRpc(binary,method,params,resolved);
  };
  return {
    async read(threadId,context){
      const thread=(await rpc('thread/read',{threadId,includeTurns:false},context)).thread;
      if(!thread||thread.id!==threadId||typeof thread.cwd!=='string')throw Error('Codex RPC routing held: thread response mismatch');
      return thread;
    },
    async create(cwd,context){
      const r=await rpc('thread/start',{cwd,model:'gpt-6-astra',sandbox:'workspace-write',approvalPolicy:'on-request',ephemeral:false},context);
      return r.thread.id;
    },
    async name(threadId,name,context){
      const calls:RpcCall[]=[['thread/resume',{threadId}],['thread/name/set',{threadId,name}]];
      const resolved=resolveRpcContext(calls,context);
      const socket=rpcSocket(resolved);
      if(socket){await daemonRpc('thread/name/set',{threadId,name},socket,resolved);return;}
      await stdioCalls(binary,calls,resolved);
    },
  };
}
export class SessionRouter {
  private db:DatabaseSync;
  constructor(path:string,private api:ThreadApi=localThreads(),private imports:()=>ImportRecord[]=readImports){
    mkdirSync(dirname(path),{recursive:true,mode:0o700});this.db=new DatabaseSync(path);chmodSync(path,0o600);
    this.db.exec(`PRAGMA journal_mode=WAL;PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS session_routes(source_key TEXT PRIMARY KEY,source_id TEXT NOT NULL,cwd TEXT NOT NULL,thread_id TEXT,state TEXT NOT NULL,origin TEXT NOT NULL,title TEXT,detail TEXT);
      CREATE TABLE IF NOT EXISTS conversation_routes(conversation TEXT NOT NULL,identity TEXT NOT NULL,source_key TEXT NOT NULL,thread_id TEXT NOT NULL,PRIMARY KEY(conversation,identity));`);
    const cols=this.db.prepare('PRAGMA table_info(session_routes)').all() as {name:string}[];
    if(!cols.some(c=>c.name==='source_path'))this.db.exec('ALTER TABLE session_routes ADD COLUMN source_path TEXT');
  }
  close():void{this.db.close();}
  list():any[]{return this.db.prepare('SELECT * FROM session_routes').all();}
  partner(sender:AgentRegistration):{threadId:string;cwd:string;state:string;origin:string}|null{
    if(sender.sessionContext?.provider!=='claude')return null;
    const path=sourcePath(sender.sessionContext,canonical(sender.projectPath));
    const key=createHash('sha256').update(JSON.stringify([sender.identity??'global',path,sender.sessionContext.sessionId])).digest('hex');
    const row=this.db.prepare('SELECT * FROM session_routes WHERE source_key=?').get(key) as any;
    return row?{threadId:row.thread_id,cwd:row.cwd,state:row.state,origin:row.origin}:null;
  }
  /** An operator explicitly repairs this exact source chat's broken/missing/stale
   * partner. Old chats are untouched. Reservation precedes external creation. */
  async pair(sender:AgentRegistration,options:{thread?:string;fresh?:boolean;reason:string} & CodexRpcContext):Promise<any>{
    const source=sender.sessionContext;
    if(source?.provider!=='claude'||!uuid.test(source.sessionId))throw Error('Exact Claude session required');
    if(!options.reason.trim()||!!options.thread===!!options.fresh)throw Error('Choose --thread or --fresh and supply a reason');
    const cwd=canonical(sender.projectPath),path=sourcePath(source,cwd);
    const key=createHash('sha256').update(JSON.stringify([sender.identity??'global',path,source.sessionId])).digest('hex');
    if(options.thread){
      if(!uuid.test(options.thread))throw Error('Invalid Codex thread ID');
      const thread=await this.api.read(options.thread);
      if(thread.id!==options.thread||canonical(thread.cwd)!==cwd)throw Error('Codex chat belongs to a different folder');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const row=this.db.prepare('SELECT * FROM session_routes WHERE source_key=?').get(key) as any;
      if(row?.state==='pairing'||row?.state==='creating')throw Error('Partner creation is already in progress; inspect it before retrying');
      if(options.thread&&this.list().some(r=>r.source_key!==key&&r.thread_id===options.thread))throw Error('Codex chat already paired');
      this.db.prepare("INSERT INTO session_routes(source_key,source_id,cwd,thread_id,state,origin,title,detail,source_path) VALUES(?,?,?,NULL,'pairing','created',?,?,?) ON CONFLICT(source_key) DO UPDATE SET state='pairing',source_path=excluded.source_path,cwd=excluded.cwd,detail=excluded.detail")
        .run(key,source.sessionId,cwd,source.title??`${sender.projectName} · Claude ${source.sessionId.slice(0,8)}`,JSON.stringify({reason:options.reason,previousThread:row?.thread_id??null}),path);
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
    try{
      const thread=options.thread??await this.api.create(cwd,{codexTwin:options.codexTwin,codexHome:options.codexHome});
      if(!uuid.test(thread))throw Error('Invalid created thread ID');
      this.db.exec('BEGIN IMMEDIATE');try{
        if(this.list().some(r=>r.source_key!==key&&r.thread_id===thread))throw Error('Codex chat already paired');
        const result=this.db.prepare("UPDATE session_routes SET thread_id=?,state='bound',origin=? WHERE source_key=? AND state='pairing'").run(thread,options.fresh?'created':'explicit',key);
        if(!result.changes)throw Error('Pair changed while creating its partner');
        this.db.prepare('UPDATE conversation_routes SET thread_id=? WHERE source_key=?').run(thread,key);
        this.db.exec('COMMIT');
      }catch(e){this.db.exec('ROLLBACK');throw e;}
      return this.list().find(r=>r.source_key===key);
    }catch(e){this.db.prepare("UPDATE session_routes SET state='uncertain',detail=detail||? WHERE source_key=? AND state='pairing'").run('; '+String(e),key);throw e;}
  }
  async userPair(key:string,threadId:string,expectedThread:string,detail:string|null='user-ui manually paired this chat'){
    if(!uuid.test(threadId))throw Error('Invalid Codex thread ID');
    const row=this.list().find(r=>r.source_key===key);
    if(!row||row.thread_id!==expectedThread||row.state!=='bound')throw Error('Pair changed or is unresolved');
    const thread=await this.api.read(threadId);
    if(thread.id!==threadId||canonical(thread.cwd)!==canonical(row.cwd))throw Error('Codex chat belongs to a different folder');
    this.db.exec('BEGIN IMMEDIATE');
    try{
      if(this.list().some(r=>r.source_key!==key&&r.thread_id===threadId))throw Error('Codex chat already paired');
      const result=this.db.prepare("UPDATE session_routes SET thread_id=?,detail=? WHERE source_key=? AND thread_id=? AND state='bound' AND cwd=? AND detail IS ? AND origin=?").run(threadId,detail,key,expectedThread,row.cwd,row.detail,row.origin);
      if(!result.changes)throw Error('Pair changed');
      this.db.prepare('UPDATE conversation_routes SET thread_id=? WHERE source_key=?').run(threadId,key);
      this.db.exec('COMMIT');return this.list().find(r=>r.source_key===key);
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  cwdOf(thread:string):string|undefined{return (this.db.prepare("SELECT cwd FROM session_routes WHERE thread_id=? AND state='bound'").get(thread) as any)?.cwd;}
  /** A created partner Codex never persisted (no turn yet) is replaced once by the chat
   * Codex actually saved for the same source route. Imported partners are never rebound. */
  rebind(from:string,to:string):void{
    const rows=this.db.prepare("SELECT source_key FROM session_routes WHERE thread_id=? AND origin LIKE 'created%'").all(from) as {source_key:string}[];
    if(rows.length!==1)throw Error('Rebind refused: not exactly one created partner route');
    this.db.exec('BEGIN');
    try{
      this.db.prepare("UPDATE session_routes SET thread_id=?,origin='created',detail=? WHERE source_key=?").run(to,'replaced unpersisted '+from,rows[0].source_key);
      this.db.prepare('UPDATE conversation_routes SET thread_id=? WHERE thread_id=? AND source_key=?').run(to,from,rows[0].source_key);
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  conversation(id:string,identity='global'):string|undefined{return (this.db.prepare('SELECT thread_id FROM conversation_routes WHERE conversation=? AND identity=?').get(id,identity) as any)?.thread_id;}
  private remember(conversation:string,identity:string,key:string,thread:string):void{
    this.db.prepare('INSERT OR IGNORE INTO conversation_routes VALUES(?,?,?,?)').run(conversation,identity,key,thread);
    if(this.conversation(conversation,identity)!==thread)throw Error('Conversation belongs to a different source session; routing held');
  }
  async route(sender:AgentRegistration,conversation:string,createContext?:CodexRpcContext):Promise<string>{
    const source=sender.sessionContext;
    if(!source||!uuid.test(source.sessionId))throw Error('Missing exact source session ID; reconnect this chat MCP. No shared fallback.');
    const identity=sender.identity??'global';const cwd=canonical(sender.projectPath);
    if(source.provider==='codex'){
      const thread=await this.api.read(source.sessionId,{codexTwin:source.codexTwin,codexHome:source.codexHome});
      if(thread.id!==source.sessionId||canonical(thread.cwd)!==cwd)throw Error('Codex source identity/cwd mismatch');
      this.remember(conversation,identity,'codex:'+source.sessionId,source.sessionId);return source.sessionId;
    }
    const path=sourcePath(source,cwd);
    const key=createHash('sha256').update(JSON.stringify([identity,path,source.sessionId])).digest('hex');
    const existingConversation=this.db.prepare('SELECT source_key FROM conversation_routes WHERE conversation=? AND identity=?').get(conversation,identity) as {source_key:string}|undefined;
    if(existingConversation&&existingConversation.source_key!==key)throw Error('Conversation belongs to a different source session; routing held');
    let row=this.db.prepare('SELECT * FROM session_routes WHERE source_key=?').get(key) as any;
    if(!row){
      const candidates=this.imports().filter(r=>canonical(r.source_path)===path).sort((a,b)=>b.imported_at-a.imported_at);
      const imported=candidates[0];
      const title=source.title||imported?.title||`${sender.projectName} · Claude ${source.sessionId.slice(0,8)}`;
      const reservation=this.db.prepare('INSERT OR IGNORE INTO session_routes(source_key,source_id,cwd,thread_id,state,origin,title,detail,source_path) VALUES(?,?,?,?,?,?,?,NULL,?)').run(key,source.sessionId,cwd,imported?.imported_thread_id??null,imported?'bound':'creating',imported?'imported':'created',title,path);
      if(reservation.changes&&!imported){
        // Durable reservation BEFORE creation. A crash/timeout cannot create another chat on retry.
        try{
          const thread=await this.api.create(cwd,createContext);if(!uuid.test(thread))throw Error('Invalid created thread ID');
          this.db.prepare("UPDATE session_routes SET thread_id=?,state='bound' WHERE source_key=?").run(thread,key);
        }catch(error){this.db.prepare("UPDATE session_routes SET state='uncertain',detail=? WHERE source_key=? AND thread_id IS NULL").run(String(error),key);throw error;}
      }
      row=this.db.prepare('SELECT * FROM session_routes WHERE source_key=?').get(key) as any;
    }
    if(row.state!=='bound'||!row.thread_id)throw Error('Session creation unresolved; inspect route before retrying. No replacement chat created.');
    this.db.prepare('UPDATE session_routes SET source_path=? WHERE source_key=? AND source_path IS NULL').run(path,key);
    let thread:{id:string;cwd:string}|undefined;
    try{thread=await this.api.read(row.thread_id);}
    catch(error){
      // A created partner has no rollout until its first turn, so a fresh app-server
      // cannot load it. Delivery starts it once in the recorded cwd and rebinds this
      // same route. Imported partners must still be readable.
      if(!String(row.origin).startsWith('created')||!/not loaded|no rollout/i.test(String(error)))throw error;
    }
    if(thread&&thread.id!==row.thread_id)throw Error('Bound thread missing; no replacement chat created');
    // The same Claude session can move between git worktrees of one repository (e.g.
    // .claude/worktrees/a → .claude/worktrees/b). Keep its existing Codex partner and
    // its history; Codex then works in the chat's current folder. A different
    // repository is still refused.
    for(const old of new Set([thread?canonical(thread.cwd):cwd,canonical(row.cwd)])){
      if(old!==cwd&&!sameRepository(old,cwd))throw Error('Bound thread belongs to a different project; no replacement chat created');
    }
    if(canonical(row.cwd)!==cwd)this.db.prepare('UPDATE session_routes SET cwd=?,detail=? WHERE source_key=?').run(cwd,'moved from '+row.cwd,key);
    // Naming is cosmetic: never block delivery on it. A created chat Codex has not
    // persisted yet cannot be named; retry after its first turn persists it.
    if(thread&&row.origin==='created'&&row.title){
      try{await this.api.name(row.thread_id,row.title);this.db.prepare("UPDATE session_routes SET origin='created-named' WHERE source_key=?").run(key);}
      catch(error){this.db.prepare('UPDATE session_routes SET detail=? WHERE source_key=?').run('name pending: '+String(error).slice(0,300),key);}
    }
    this.remember(conversation,identity,key,row.thread_id);return row.thread_id;
  }
}
