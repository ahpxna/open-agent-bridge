import {spawn, type ChildProcess} from 'node:child_process';
import {existsSync} from 'node:fs';

const APP_CODEX='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
/** The Codex the bridge asks: OAB_CODEX_BINARY, else the one inside the Codex app, else `codex` on PATH. */
export const defaultCodexBinary=(env:NodeJS.ProcessEnv=process.env)=>env.OAB_CODEX_BINARY||(existsSync(APP_CODEX)?APP_CODEX:'codex');

export interface CodexAppServer {
  call(method:string,params?:unknown,timeoutMs?:number):Promise<unknown>;
  /** The next notification with this method; one that already arrived counts. */
  notification(method:string,timeoutMs:number):Promise<unknown>;
  /** Stops the app-server and waits (up to 3 s) until it has exited, so its files are complete. */
  close():Promise<void>;
}
export interface CodexAppServerOptions {home?:string;config?:string[];timeoutMs?:number;}
const timed=<T>(p:Promise<T>,ms:number,what:string)=>new Promise<T>((resolve,reject)=>{
  const t=setTimeout(()=>reject(Error(`Codex app-server did not answer ${what} in time`)),ms);
  p.then(v=>{clearTimeout(t);resolve(v);},e=>{clearTimeout(t);reject(e);});
});
/** Starts `codex app-server` over stdio and completes its handshake. No model turn runs, so
 * account and quota requests cost no quota. home runs it on another CODEX_HOME; config adds
 * `-c` overrides. null when Codex cannot be started. */
export async function openCodexAppServer(binary:string,o:CodexAppServerOptions={}):Promise<CodexAppServer|null>{
  const timeoutMs=o.timeoutMs??20_000,args=[...(o.config??[]).flatMap(c=>['-c',c]),'app-server'];
  let child:ChildProcess;
  try{child=spawn(binary,args,{stdio:['pipe','pipe','ignore'],env:o.home?{...process.env,CODEX_HOME:o.home}:process.env});}catch{return null;}
  let nextId=1,buf='',closed=false;
  const pending=new Map<number,{resolve:(v:unknown)=>void;reject:(e:Error)=>void}>(),seen:Array<{method:string;params:unknown}>=[];
  const waiters:Array<{method:string;resolve:(v:unknown)=>void;reject:(e:Error)=>void}>=[];
  const exited=new Promise<void>(resolve=>{child.on('exit',()=>resolve());child.on('error',()=>resolve());});
  const fail=(e:Error)=>{closed=true;for(const p of pending.values())p.reject(e);pending.clear();for(const w of waiters.splice(0))w.reject(e);};
  child.on('error',e=>fail(e));child.on('exit',()=>fail(Error('Codex app-server exited')));child.stdin?.on('error',()=>{/* exit reports it */});
  child.stdout?.on('data',chunk=>{
    buf+=chunk;let i:number;
    while((i=buf.indexOf('\n'))>=0){
      const line=buf.slice(0,i);buf=buf.slice(i+1);let m:{id?:number;method?:string;params?:unknown;result?:unknown;error?:{message?:string}};
      try{m=JSON.parse(line);}catch{continue;}
      if(typeof m.id==='number'&&!m.method){
        const p=pending.get(m.id);pending.delete(m.id);
        if(m.error)p?.reject(Error(m.error.message??'Codex app-server error'));else p?.resolve(m.result);
      }else if(m.method&&m.id===undefined){
        const w=waiters.findIndex(x=>x.method===m.method);
        if(w>=0)waiters.splice(w,1)[0].resolve(m.params);else seen.push({method:m.method,params:m.params});
      }
    }
  });
  const write=(m:object)=>{if(!closed)child.stdin?.write(JSON.stringify(m)+'\n');};
  const server:CodexAppServer={
    call(method,params=null,ms=timeoutMs){
      if(closed)return Promise.reject(Error('Codex app-server is closed'));
      const id=nextId++,p=new Promise<unknown>((resolve,reject)=>pending.set(id,{resolve,reject}));
      write({id,method,params});return timed(p,ms,method);
    },
    notification(method,ms){
      const i=seen.findIndex(x=>x.method===method);if(i>=0)return Promise.resolve(seen.splice(i,1)[0].params);
      if(closed)return Promise.reject(Error('Codex app-server is closed'));
      return timed(new Promise((resolve,reject)=>waiters.push({method,resolve,reject})),ms,method);
    },
    async close(){closed=true;child.kill();await Promise.race([exited,new Promise(r=>setTimeout(r,3000))]);},
  };
  try{await server.call('initialize',{clientInfo:{name:'agent-bridge',version:'1'}});write({method:'initialized'});return server;}
  catch{await server.close();return null;}
}
