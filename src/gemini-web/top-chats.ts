import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';

export interface WritingChat {
  provider:string; sessionId:string; title?:string; edits:number; lastActivity:string;
  /** Native Task exposes a bridge binding, rather than a native thread ID. */
  identityKind?:'binding';
}
export interface ProjectChats {projectFolder:string; area?:string; metric:'recorded-file-edits'; topChats:WritingChat[];}
const canonical=(p:string):string=>{try{return realpathSync(p);}catch{return resolve(p);}};
const inside=(root:string,p:string)=>p===root||p.startsWith(root+sep);
const ignored=new Set(['.git','node_modules','dist','.venv','venv','__pycache__','runtime','context-exports','edit-history','backups']);
const compact=(s:unknown)=>typeof s==='string'?s.replace(/[\r\n\t\x00-\x1f]/g,' ').slice(0,120):undefined;
/** A bridge envelope is not a thread title; its following paragraphs contain the request. */
export function writingChatTitle(value:unknown):string|undefined {
  if(typeof value!=='string')return;
  let text=value.trim();
  if(/^\[Agent Bridge\]/i.test(text))text=text.replace(/^.*?(?:\r?\n\s*\r?\n|$)/s,'').trim();
  text=text.replace(/^Claude[^\n]*?\bto Codex,[^\n]*?\bdirect request\.\s*/i,'');
  text=text.split(/\r?\n\s*\r?\n/).filter(p=>! /^(?:You are Codex\b|Sandbox note from Claude:|After each finished step,|Claude(?:\s+\([^)]*\))?\s+(?:here\b|to Codex\b))/i.test(p)).join('\n\n').trim();
  if(!text||/^(?:# AGENTS\.md|<environment_context>|<INSTRUCTIONS>|Your Claude partner can give you context)/i.test(text))return;
  return text.replace(/\s+/g,' ').slice(0,60);
}

/** Metadata only: no ledger blobs, transcripts, credentials, or background watcher. */
export class TopChats {
  private db:DatabaseSync;
  private roots=new Map<string,{root:string;main:string}|null>();
  constructor(private runtime=join(homedir(),'AgentBridge/runtime'),private ledger=join(runtime,'edit-history/ledger.jsonl')) {
    mkdirSync(runtime,{recursive:true,mode:0o700});
    this.db=new DatabaseSync(join(runtime,'top-chats.sqlite'));
    chmodSync(join(runtime,'top-chats.sqlite'),0o600);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS cursor(id INTEGER PRIMARY KEY,source TEXT NOT NULL,offset INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS edits(path TEXT NOT NULL,agent TEXT NOT NULL,session TEXT NOT NULL,title TEXT,kind TEXT,
        count INTEGER NOT NULL,last TEXT NOT NULL,PRIMARY KEY(path,agent,session));
      CREATE TABLE IF NOT EXISTS projects(path TEXT PRIMARY KEY,snapshot TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS edits_path ON edits(path);`);
  }
  close(){this.db.close();}
  /** Resolve linked worktrees without running git once per file. */
  private filePath(path:string,cwd:string):string {
    if(!this.roots.has(cwd)) {
      let found:{root:string;main:string}|null=null;
      for(let d=cwd;;d=dirname(d)) {
        try {
          const git=readFileSync(join(d,'.git'),'utf8');
          const ref=/^gitdir:\s*(.+)/m.exec(git);
          if(ref) {
            const gitdir=resolve(d,ref[1].trim()),common=readFileSync(join(gitdir,'commondir'),'utf8').trim();
            const commonDir=resolve(gitdir,common);
            if(commonDir.endsWith(sep+'.git'))found={root:d,main:canonical(dirname(commonDir))};
          }
          break;
        } catch {if(existsSync(join(d,'.git'))||dirname(d)===d)break;}
      }
      this.roots.set(cwd,found);
    }
    const worktree=this.roots.get(cwd);
    return canonical(worktree&&inside(worktree.root,path)?resolve(worktree.main,relative(worktree.root,path)):path);
  }
  private geminiPlan(id:unknown):{session:string;title?:string}|undefined {
    if(typeof id!=='string')return;
    const file=join(this.runtime,'gemini-web.sqlite.native.sqlite');
    if(!existsSync(file))return;
    let db:DatabaseSync|undefined;
    try {
      db=new DatabaseSync(file,{readOnly:true});
      const row=db.prepare('SELECT body FROM native_plans WHERE id=?').get(id);
      const route=row&&JSON.parse(String(row.body)).route;
      if(route?.title&&route?.folder) {
        // This is the same identifier the queue uses for the exact bound Task chat.
        return {session:'native-task:'+createHash('sha256').update(JSON.stringify(route)).digest('hex'),title:compact(route.title)};
      }
    } catch {/* Old attribution without its plan cannot identify the writing chat. */}
    finally {db?.close();}
  }
  private ingest(){
    if(!existsSync(this.ledger))return;
    const fd=openSync(this.ledger,'r');
    let transaction=false;
    try {
      this.db.exec('BEGIN IMMEDIATE');transaction=true;
      const stat=fstatSync(fd),source=`${canonical(this.ledger)}:${stat.dev}:${stat.ino}`;
      const cursor=this.db.prepare('SELECT source,offset FROM cursor WHERE id=1').get();
      let offset=Number(cursor?.offset??0);
      if(cursor&&(cursor.source!==source||offset>stat.size)) {this.db.exec('DELETE FROM edits');offset=0;}
      const upsert=this.db.prepare(`INSERT INTO edits VALUES(?,?,?,?,?,1,?) ON CONFLICT(path,agent,session)
        DO UPDATE SET count=count+1,last=MAX(last,excluded.last),title=COALESCE(excluded.title,title)`);
      const buffer=Buffer.alloc(64*1024);
      let carry=Buffer.alloc(0),position=offset;
      while(position<stat.size) {
        const n=readSync(fd,buffer,0,Math.min(buffer.length,stat.size-position),position);
        if(!n)break;
        position+=n;carry=Buffer.concat([carry,buffer.subarray(0,n)]);
        let start=0,end:number;
        while((end=carry.indexOf(10,start))>=0) {
          const line=carry.subarray(start,end).toString('utf8');offset+=end-start+1;start=end+1;
          let row:any;try{row=JSON.parse(line);}catch{continue;}
          const agent=row.authorAgent??row.agent;
          if(!['claude','codex','codex-cli','gemini','antigravity'].includes(agent)||!row.session||!Array.isArray(row.files))continue;
          let session=String(row.authorSession??row.session),title=compact(row.chatTitle),kind:string|null=null;
          if(agent==='gemini') {
            const bound=row.sessionKind==='binding'?{session,title}:this.geminiPlan(row.plan);
            if(!bound)continue; // Older rows name the applying Claude, not the Gemini author.
            session=bound.session;title=bound.title;kind='binding';
          }
          const cwd=canonical(typeof row.cwd==='string'?row.cwd:this.runtime);
          for(const file of new Set<string>(row.files.filter((f:any)=>f&&typeof f.path==='string'&&!f.skipped&&isAbsolute(f.path)).map((f:any)=>f.path))) {
            const path=this.filePath(file,cwd);
            if(path.split(sep).some(p=>ignored.has(p)))continue;
            const time=Date.parse(row.time);
            upsert.run(path,agent,session,title??null,kind,Number.isFinite(time)?new Date(time).toISOString():'');
          }
        }
        carry=Buffer.from(carry.subarray(start));
      }
      // An incomplete last line stays pending until its writer appends the newline.
      this.db.prepare('INSERT OR REPLACE INTO cursor VALUES(1,?,?)').run(source,offset);
      this.db.exec('COMMIT');
    } catch(e) {if(transaction)this.db.exec('ROLLBACK');throw e;}
    finally {closeSync(fd);}
  }
  private codexMetadata(ids:string[]):Map<string,{provider:string;title?:string}> {
    const result=new Map<string,{provider:string;title?:string}>();
    if(!ids.length)return result;
    for(const [home,provider] of [[join(homedir(),'.codex'),'codex-desktop'],[join(homedir(),'.codex-cli'),'codex-cli']]) {
      let db:DatabaseSync|undefined;
      try {
        const files=readdirSync(home).filter(f=>/^state_\d+\.sqlite$/.test(f)).sort((a,b)=>Number(b.match(/\d+/)![0])-Number(a.match(/\d+/)![0]));
        if(!files.length)continue;
        db=new DatabaseSync(join(home,files[0]),{readOnly:true});
        const columns=new Set(db.prepare('PRAGMA table_info(threads)').all().map(c=>String(c.name)));
        const query=db.prepare(`SELECT id,title,rollout_path,${columns.has('name')?'name':'NULL AS name'},${columns.has('first_user_message')?'first_user_message':'NULL AS first_user_message'} FROM threads WHERE id=?`);
        for(const id of ids) {
          const r=query.get(id);if(!r)continue;
          const origin=String(r.rollout_path??'');
          const title=writingChatTitle(r.name)||writingChatTitle(r.first_user_message)||writingChatTitle(r.title);
          if(!result.has(id)||origin.startsWith(home+sep))result.set(id,{provider,title});
        }
      } catch {/* Metadata is optional; unknown account remains explicitly labelled Codex. */}
      finally {db?.close();}
    }
    return result;
  }
  lookup(project:string,area?:string):ProjectChats {
    const projectFolder=canonical(project),requested=area?canonical(resolve(projectFolder,area)):projectFolder;
    if(!inside(projectFolder,requested))throw Error('Area must be inside the project folder');
    const scope=this.filePath(requested,projectFolder);
    this.ingest();
    const rows=this.db.prepare(`SELECT agent,session,MAX(title) title,MAX(kind) kind,SUM(count) edits,MAX(last) last
      FROM edits WHERE path=? OR (path>=? AND path<?) GROUP BY agent,session ORDER BY edits DESC,last DESC,agent,session`)
      .all(scope,scope+sep,scope+sep+'\uffff');
    const metadata=this.codexMetadata(rows.filter(r=>r.agent==='codex').map(r=>String(r.session)));
    const topChats=rows.slice(0,3).map(r=>({
      provider:metadata.get(String(r.session))?.provider??({'claude':'claude-code','gemini':'gemini-task'}[String(r.agent)]??String(r.agent)),
      sessionId:String(r.session),...(metadata.get(String(r.session))?.title||writingChatTitle(r.title)?{title:metadata.get(String(r.session))?.title??writingChatTitle(r.title)}:{}),
      edits:Number(r.edits),lastActivity:String(r.last),...(r.kind==='binding'?{identityKind:'binding' as const}:{})}));
    const snapshot:ProjectChats={projectFolder,...(area?{area:relative(projectFolder,requested)}:{}),metric:'recorded-file-edits',topChats};
    this.db.prepare('INSERT OR REPLACE INTO projects VALUES(?,?)').run(scope,JSON.stringify(snapshot));
    return snapshot;
  }
}

export function projectChats(project:string,runtime=join(homedir(),'AgentBridge/runtime'),area?:string):ProjectChats {
  const index=new TopChats(runtime);
  try{return index.lookup(project,area);}finally{index.close();}
}
