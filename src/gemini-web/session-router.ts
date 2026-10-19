import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { AgentRegistration } from '../types/messages.js';
import { codexDaemonSocketPath } from '../client/codex-daemon-socket.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export interface SessionContext { provider: 'claude' | 'codex'; sessionId: string; transcriptPath?: string; title?: string; }
/** Child environment identifies the owning session. Never infer it from cwd or recency. */
export function sessionContext(env: NodeJS.ProcessEnv = process.env, provider?: 'claude' | 'codex'): SessionContext | undefined {
  const codex = env.CODEX_THREAD_ID ?? env.AGENT_BRIDGE_CODEX_THREAD_ID;
  if (provider!=='claude' && codex && uuid.test(codex)) return {provider:'codex',sessionId:codex};
  if(provider==='codex')return undefined;
  const log = env.CLAUDE_CODE_SESSION_LOG;
  const id = log && uuid.test(basename(log,'.jsonl')) ? basename(log,'.jsonl') : env.CLAUDE_CODE_SESSION_ID?.replace(/^local_/, '');
  if (id && uuid.test(id)) return {provider:'claude',sessionId:id,transcriptPath:log,title:env.CLAUDE_CODE_SESSION_NAME};
  const socket=env.CLAUDE_CODE_MESSAGING_SOCKET;
  if(socket){
    try{
      const file=join(homedir(),'AgentBridge/runtime/claude-identities',createHash('sha256').update(socket).digest('hex')+'.json');
      const recorded=JSON.parse(readFileSync(file,'utf8'));
      if(recorded.provider==='claude'&&uuid.test(recorded.sessionId))return recorded;
    }catch{/* The exact owning hook has not run; never guess by cwd. */}
  }
  return undefined;
}
export interface ImportRecord { source_path: string; imported_thread_id: string; imported_at: number; title?: string; }
export function readImports(path = join(process.env.CODEX_HOME ?? join(homedir(),'.codex'),'external_agent_session_imports.json')): ImportRecord[] {
  if (!existsSync(path)) return [];
  const data = JSON.parse(readFileSync(path,'utf8'));
  if (!Array.isArray(data.records)) throw Error('Unrecognized Codex import history; routing held');
  return data.records.filter((r:ImportRecord)=>typeof r.source_path==='string'&&uuid.test(r.imported_thread_id));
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
export interface ThreadApi {
  read(id:string):Promise<{id:string;cwd:string}>;
  create(cwd:string):Promise<string>;
  name(id:string,title:string):Promise<void>;
}
/** Official app-server JSON-RPC on its local control socket. No private DB writes. */
export async function daemonRpc(method:string,params:Record<string,unknown>,socketPath=codexDaemonSocketPath()):Promise<any> {
  if (!socketPath) throw Error('Codex app-server is not running');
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
export async function stdioRpc(binary:string,method:string,params:Record<string,unknown>):Promise<any>{
  return (await stdioCalls(binary,[[method,params]]))[0];
}
/** Several calls in ONE short-lived app-server, e.g. thread/resume then
 * thread/name/set: a fresh process has no thread loaded, so a lone
 * name/set fails with "thread not loaded". */
export async function stdioCalls(binary:string,calls:[string,Record<string,unknown>][]):Promise<any[]>{
  return new Promise((resolve,reject)=>{
    const child=spawn(binary,['app-server','--stdio'],{stdio:['pipe','pipe','ignore']});let settled=false;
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
  const rpc=(method:string,params:Record<string,unknown>)=>codexDaemonSocketPath()?daemonRpc(method,params):stdioRpc(binary,method,params);
  return {
    async read(threadId){return (await rpc('thread/read',{threadId,includeTurns:false})).thread;},
    async create(cwd){const r=await rpc('thread/start',{cwd,model:'gpt-6-astra',sandbox:'workspace-write',approvalPolicy:'on-request',ephemeral:false});return r.thread.id;},
    async name(threadId,name){
      if(codexDaemonSocketPath()){await daemonRpc('thread/name/set',{threadId,name});return;}
      await stdioCalls(binary,[['thread/resume',{threadId}],['thread/name/set',{threadId,name}]]);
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
  }
  close():void{this.db.close();}
  list():any[]{return this.db.prepare('SELECT * FROM session_routes').all();}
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
  async route(sender:AgentRegistration,conversation:string):Promise<string>{
    const source=sender.sessionContext;
    if(!source||!uuid.test(source.sessionId))throw Error('Missing exact source session ID; reconnect this chat MCP. No shared fallback.');
    const identity=sender.identity??'global';const cwd=canonical(sender.projectPath);
    if(source.provider==='codex'){
      const thread=await this.api.read(source.sessionId);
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
      const reservation=this.db.prepare('INSERT OR IGNORE INTO session_routes VALUES(?,?,?,?,?,?,?,NULL)').run(key,source.sessionId,cwd,imported?.imported_thread_id??null,imported?'bound':'creating',imported?'imported':'created',title);
      if(reservation.changes&&!imported){
        // Durable reservation BEFORE creation. A crash/timeout cannot create another chat on retry.
        try{
          const thread=await this.api.create(cwd);if(!uuid.test(thread))throw Error('Invalid created thread ID');
          this.db.prepare("UPDATE session_routes SET thread_id=?,state='bound' WHERE source_key=?").run(thread,key);
        }catch(error){this.db.prepare("UPDATE session_routes SET state='uncertain',detail=? WHERE source_key=? AND thread_id IS NULL").run(String(error),key);throw error;}
      }
      row=this.db.prepare('SELECT * FROM session_routes WHERE source_key=?').get(key) as any;
    }
    if(row.state!=='bound'||!row.thread_id)throw Error('Session creation unresolved; inspect route before retrying. No replacement chat created.');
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
