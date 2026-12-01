import {mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync} from 'node:fs';
import {createServer,type Server} from 'node:net';
import {tmpdir,userInfo} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {codexDaemonSocketPath,deliverViaCodexDaemon} from '../client/codex-daemon-socket.js';

// Keep the actual filesystem provenance checks; stub only the fake daemon's OS identity.
const provenance=vi.hoisted(()=>({home:'',socket:'',uid:0}));
vi.mock('node:child_process',async importOriginal=>{
  const actual=await importOriginal<typeof import('node:child_process')>();
  return {...actual,execFileSync:((file:string,args?:readonly string[])=>{
    if(file==='lsof')return `p${process.pid}\nccodex\nf3\nn${provenance.socket}\n`;
    if(file==='ps'&&args?.includes('ruid='))return `${provenance.uid} ${provenance.uid}`;
    if(file==='ps'&&args?.includes('eww'))return `codex CODEX_HOME=${provenance.home}`;
    return actual.execFileSync(file,args as string[]|undefined);
  }) as typeof actual.execFileSync};
});
vi.mock('node:fs',async importOriginal=>{
  const actual=await importOriginal<typeof import('node:fs')>();
  return {...actual,readFileSync:((path:unknown,options?:unknown)=>{
    if(String(path)===`/proc/${process.pid}/status`)return `Uid:\t${provenance.uid}\t${provenance.uid}\t${provenance.uid}\t${provenance.uid}\n`;
    if(String(path)===`/proc/${process.pid}/environ`)return `CODEX_HOME=${provenance.home}\0`;
    return actual.readFileSync(path as string,options as never);
  }) as typeof actual.readFileSync};
});

const daemon=vi.hoisted(()=>({mode:'accept',loaded:['exact'],starts:[] as Record<string,unknown>[]}));
vi.mock('ws',async()=>{
  const {EventEmitter}=await import('node:events');
  return {WebSocket:class extends EventEmitter{
    constructor(){super();queueMicrotask(()=>this.emit('open'));}
    send(raw:string){
      const m=JSON.parse(raw);if(m.id===undefined)return;
      const reply=(result:unknown,error?:unknown)=>queueMicrotask(()=>this.emit('message',JSON.stringify({id:m.id,result,error})));
      if(m.method==='initialize')reply({});
      else if(m.method==='thread/loaded/list')reply({data:daemon.loaded});
      else if(m.method==='thread/read')reply({thread:{id:m.params.threadId,cwd:'/project',status:{type:'idle'}}});
      else if(m.method==='turn/start'){
        daemon.starts.push(m.params);
        if(daemon.mode==='accept')reply({turn:{id:'turn'}});
        else if(daemon.mode==='refuse')reply(undefined,{message:'active writer'});
        else if(daemon.mode==='disconnect')this.close();
      }else throw Error(`Unexpected daemon RPC ${m.method}`);
    }
    close(){queueMicrotask(()=>this.emit('close'));}
  }};
});
let dir:string;
let listener:Server;
const deliver=()=>deliverViaCodexDaemon('message',{cwd:'/project',threadId:'exact',codexHome:provenance.home,idleWaitMs:50,discoveryTimeoutMs:50,rejectAmbiguous:true});
beforeEach(async()=>{
  daemon.mode='accept';daemon.loaded=['exact'];daemon.starts=[];
  dir=realpathSync(mkdtempSync(join(tmpdir(),'oab-ack-')));
  const home=join(dir,'desktop'),runtime=join(home,'app-server-control'),cli=join(dir,'cli');
  mkdirSync(home,{mode:0o700});
  mkdirSync(runtime,{mode:0o700});
  mkdirSync(cli,{mode:0o700});
  vi.stubEnv('CODEX_HOME',home);
  vi.stubEnv('OAB_CODEX_CLI_HOME',cli);
  provenance.home=home;
  provenance.uid=process.getuid?.()??userInfo().uid;
  provenance.socket=join(dir,'d.sock');
  listener=createServer();
  await new Promise<void>((resolve,reject)=>{
    listener.once('error',reject);
    listener.listen(provenance.socket,resolve);
  });
  const control=join(runtime,'app-server-control.sock');
  symlinkSync(provenance.socket,control);
  // Even the negative RPC case must pass provenance before exercising thread selection.
  expect(codexDaemonSocketPath(home)).toBe(control);
});
afterEach(async()=>{
  try{
    if(listener?.listening)await new Promise<void>((resolve,reject)=>listener.close(error=>error?reject(error):resolve()));
  }finally{
    if(dir)rmSync(dir,{recursive:true,force:true});
    vi.unstubAllEnvs();
  }
});
describe('journaled daemon acceptance',()=>{
  it('accepts only one turn on the exact loaded thread',async()=>{
    daemon.loaded=['other','exact'];await expect(deliver()).resolves.toBe(true);
    expect(daemon.starts).toEqual([{threadId:'exact',input:[{type:'text',text:'message'}]}]);
  });
  it('never substitutes a loaded thread from the same project',async()=>{
    daemon.loaded=['other'];await expect(deliver()).resolves.toBe(false);expect(daemon.starts).toEqual([]);
  });
  it('allows retry after an explicit turn/start refusal',async()=>{
    daemon.mode='refuse';await expect(deliver()).resolves.toBe(false);expect(daemon.starts).toHaveLength(1);
  });
  it.each(['disconnect','silent'])('rejects %s after turn/start so the journal cannot resend',async mode=>{
    daemon.mode=mode;await expect(deliver()).rejects.toThrow('acceptance is uncertain');expect(daemon.starts).toHaveLength(1);
  });
});
