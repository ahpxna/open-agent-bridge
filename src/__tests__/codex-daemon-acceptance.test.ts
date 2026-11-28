import {beforeEach,describe,expect,it,vi} from 'vitest';
import {deliverViaCodexDaemon} from '../client/codex-daemon-socket.js';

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
const deliver=()=>deliverViaCodexDaemon('message',{cwd:'/project',threadId:'exact',socketPath:'/fake',idleWaitMs:50,discoveryTimeoutMs:50,rejectAmbiguous:true});
beforeEach(()=>{daemon.mode='accept';daemon.loaded=['exact'];daemon.starts=[];});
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
