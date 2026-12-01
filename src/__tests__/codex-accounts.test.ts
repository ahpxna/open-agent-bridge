import {randomUUID} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {addCodexAccount, codexAccountQuotas, promptCodexSwitch, saveActiveCodexAccount, savedCodexAccounts, switchCodexAccount, type CodexPromptUi} from '../gemini-web/codex-accounts.js';
import {CodexResumeQueue} from '../gemini-web/codex-run.js';

// A stand-in for `codex app-server`: the account, quota and refresh behaviour come from the
// fake login in $CODEX_HOME/auth.json; a sign-in writes $FAKE_LOGIN there.
const FAKE=`#!${process.execPath}
const fs=require('fs'),path=require('path');
if(!process.argv.includes('app-server'))process.exit(2);
const file=path.join(process.env.CODEX_HOME,'auth.json');
const read=()=>{try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}};
const out=m=>process.stdout.write(JSON.stringify(m)+'\\n');
let buf='';
process.stdin.on('data',c=>{buf+=c;let i;while((i=buf.indexOf('\\n'))>=0){const m=JSON.parse(buf.slice(0,i));buf=buf.slice(i+1);handle(m);}});
function handle(m){
  if(m.id===undefined)return;
  const a=read();
  if(m.method==='initialize')return out({id:m.id,result:{}});
  if(m.method==='account/read'){
    if(a&&a.refresh)fs.writeFileSync(file,JSON.stringify(Object.assign({},a,{refresh:false,refreshed:true})));
    return out({id:m.id,result:a?{account:{type:'chatgpt',email:a.email,planType:'plus'},workspaceRouting:{chatgptAccountId:a.serveAs||a.id}}:{account:null}});
  }
  if(m.method==='account/rateLimits/read'){
    if(!a||a.broken)return out({id:m.id,error:{code:401,message:'unauthorized'}});
    const lim={limitId:'codex',primary:{usedPercent:a.primary,resetsAt:1900000000},secondary:{usedPercent:a.secondary==null?10:a.secondary,resetsAt:1900500000},rateLimitReachedType:a.primary>=100?'rateLimitReached':null};
    return out({id:m.id,result:{ordinaryUsageAllowed:a.allowed,rateLimits:lim,rateLimitsByLimitId:{codex:lim}}});
  }
  if(m.method==='account/login/start'){
    out({id:m.id,result:{type:'chatgpt',authUrl:'https://auth.example/oauth?state=x',loginId:'L1'}});
    setTimeout(()=>{fs.writeFileSync(file,process.env.FAKE_LOGIN);out({method:'account/login/completed',params:{success:true,loginId:'L1'}});},50);
    return;
  }
  out({id:m.id,error:{code:-32601,message:'unknown method'}});
}
`;
const clean:Array<()=>void>=[];
afterEach(()=>{vi.unstubAllEnvs();while(clean.length)clean.pop()!();});
const login=(id:string,o:Record<string,unknown>={})=>JSON.stringify({id,email:`${id}@example.com`,primary:10,allowed:true,...o});
const safeWriterProof=async()=>({status:'safe' as const,source:'isolated fake app-server fixture with no external process'});
function fixture(active:string){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'codex-accounts-'))),home=join(root,'codex'),bin=join(root,'fake-codex'),statePath=join(root,'gemini-web.sqlite');
  mkdirSync(home);writeFileSync(join(home,'auth.json'),active,{mode:0o600});writeFileSync(bin,FAKE);chmodSync(bin,0o755);
  vi.stubEnv('CODEX_HOME',home);vi.stubEnv('OAB_GEMINI_STATE',statePath);
  clean.push(()=>{const trash=join(homedir(),'.Trash');try{mkdirSync(trash,{recursive:true,mode:0o700});renameSync(root,join(trash,`AgentBridge-test-${process.pid}-${randomUUID()}`));}catch{/* Leave the fixture recoverable; never unlink it. */}});
  const dir=join(home,'oab-accounts');
  return {home,bin,dir,statePath,
    add:async(json:string)=>{vi.stubEnv('FAKE_LOGIN',json);const urls:string[]=[];const a=await addCodexAccount(bin,async u=>{urls.push(u);},home,5000);return {a,urls};},
    live:()=>readFileSync(join(home,'auth.json'),'utf8'),setLive:(json:string)=>writeFileSync(join(home,'auth.json'),json),
    saved:(id:string)=>readFileSync(join(dir,id+'.auth.json'),'utf8')};
}
function ui(answers:Array<string|null>){
  const calls={dialogs:[] as string[],notes:[] as string[],restarted:0,urls:[] as string[]};
  const u:CodexPromptUi={dialog:async(t,b)=>{calls.dialogs.push(`${t} [${b.join('|')}]`);return answers.shift()??null;},notify:async(t,x)=>{calls.notes.push(`${t}: ${x}`);},
    openUrl:async url=>{calls.urls.push(url);},appRunning:async()=>true,restartApp:async()=>{calls.restarted++;}};
  return {u,calls};
}

it('saves the active login owner-only and signs another account in without touching the active one',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100}));
  expect(await saveActiveCodexAccount(f.bin,f.home)).toEqual({id:'acct-a',email:'acct-a@example.com',plan:'plus'});
  expect(f.saved('acct-a')).toBe(f.live());
  expect(statSync(f.dir).mode&0o777).toBe(0o700);expect(statSync(join(f.dir,'acct-a.auth.json')).mode&0o777).toBe(0o600);
  const {a,urls}=await f.add(login('acct-b'));
  expect(a).toEqual({id:'acct-b',email:'acct-b@example.com',plan:'plus'});expect(urls).toEqual(['https://auth.example/oauth?state=x']);
  expect(JSON.parse(f.live()).id).toBe('acct-a');
  expect(savedCodexAccounts(f.home).map(s=>s.id)).toEqual(['acct-a','acct-b']);
  expect(statSync(join(f.dir,'acct-b.auth.json')).mode&0o777).toBe(0o600);
  expect(readdirSync(f.dir).filter(n=>n.startsWith('.'))).toEqual([]);
});
it('switches to the saved account with the most room Codex allows, keeping refreshed tokens and the latest active login',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100}));
  await f.add(login('acct-b'));await f.add(login('acct-c',{primary:5,secondary:20}));await f.add(login('acct-d',{allowed:false,primary:100}));
  writeFileSync(join(f.dir,'acct-b.auth.json'),login('acct-b',{primary:60,refresh:true}));
  f.setLive(login('acct-a',{allowed:false,primary:100,rotated:1}));
  const r=await switchCodexAccount(f.bin,undefined,f.home,{writerProof:safeWriterProof});
  expect(r).toMatchObject({switched:true,from:{id:'acct-a'},to:{id:'acct-c'},reading:{primary:5,secondary:20,allowed:true}});
  expect(f.live()).toBe(f.saved('acct-c'));
  expect(JSON.parse(f.saved('acct-a')).rotated).toBe(1);
  expect(JSON.parse(f.saved('acct-b'))).toMatchObject({refresh:false,refreshed:true});
  expect(readdirSync(f.dir).filter(n=>n.startsWith('.'))).toEqual([]);
});
it('leaves the login alone when no saved account has room, and switches by part of an email when asked',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100}));
  expect(await switchCodexAccount(f.bin,undefined,f.home,{writerProof:safeWriterProof})).toMatchObject({switched:false,reason:expect.stringContaining('no other Codex account is saved yet')});
  await f.add(login('acct-b',{allowed:false,primary:100}));await f.add(login('acct-bb',{broken:true}));
  const before=f.live(),r=await switchCodexAccount(f.bin,undefined,f.home,{writerProof:safeWriterProof});
  expect(r).toMatchObject({switched:false,reason:'no other saved Codex account has quota now'});
  expect(r.candidates.map(c=>[c.account.id,c.reading?.allowed??null])).toEqual([['acct-b',false],['acct-bb',null]]);
  expect(f.live()).toBe(before);
  expect(await switchCodexAccount(f.bin,'acct-b',f.home,{writerProof:safeWriterProof})).toMatchObject({switched:false,reason:expect.stringContaining('matches 2 saved accounts')});
  expect(await switchCodexAccount(f.bin,'nobody',f.home,{writerProof:safeWriterProof})).toMatchObject({switched:false,reason:expect.stringContaining('no other saved Codex account matches')});
  expect(await switchCodexAccount(f.bin,'ACCT-B@',f.home,{writerProof:safeWriterProof})).toMatchObject({switched:true,to:{id:'acct-b'}});
  expect(f.live()).toBe(f.saved('acct-b'));
});
it('puts the previous login back when Codex does not accept the saved one',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100}));await saveActiveCodexAccount(f.bin,f.home);
  writeFileSync(join(f.dir,'acct-x.auth.json'),login('acct-x',{serveAs:'acct-z'}),{mode:0o600});
  writeFileSync(join(f.dir,'acct-x.json'),JSON.stringify({id:'acct-x',email:'acct-x@example.com',plan:'plus',savedAt:1}));
  expect(await switchCodexAccount(f.bin,'acct-x',f.home,{writerProof:safeWriterProof})).toMatchObject({switched:false,reason:expect.stringContaining('previous login is back')});
  expect(f.live()).toBe(f.saved('acct-a'));
});
it('defers the prompt quota probe while a Codex home writer lease is held',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100})),queue=new CodexResumeQueue(f.statePath);
  const token=queue.acquireHomeRun(f.home);expect(token).toBeTruthy();
  const promptUi=ui([]);
  try{
    const result=await promptCodexSwitch(f.bin,f.home,promptUi.u,{writerProof:safeWriterProof});
    expect(result).toContain('busy:');expect(promptUi.calls.dialogs).toEqual([]);expect(savedCodexAccounts(f.home)).toEqual([]);
  }finally{queue.releaseHomeRun(f.home,token!);queue.close();}
});
it('rejects a busy shared home lease before reading or saving auth',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100})),queue=new CodexResumeQueue(f.statePath);
  const token=queue.acquireHomeRun(f.home);expect(token).toBeTruthy();
  const before=f.live();
  try{
    const result=await switchCodexAccount(f.bin,undefined,f.home,{writerProof:safeWriterProof});
    expect(result).toMatchObject({switched:false,reason:expect.stringContaining('busy:')});
    expect(f.live()).toBe(before);expect(savedCodexAccounts(f.home)).toEqual([]);
  }finally{queue.releaseHomeRun(f.home,token!);queue.close();}
});
it('fails closed when no external-writer proof exists even if the daemon socket is absent',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100}));await f.add(login('acct-b'));
  const before=f.live(),result=await switchCodexAccount(f.bin,'acct-b',f.home);
  expect(result).toMatchObject({switched:false,reason:expect.stringContaining('no official external-writer idle/lock proof')});
  expect(f.live()).toBe(before);
});
it('requires manual daemon shutdown when the selected home has a control socket, even with injected proof',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100}));await f.add(login('acct-b'));
  const dir=join(f.home,'app-server-control');mkdirSync(dir);writeFileSync(join(dir,'app-server-control.sock'),'unresolved socket marker');
  const before=f.live(),result=await switchCodexAccount(f.bin,'acct-b',f.home,{writerProof:safeWriterProof});
  expect(result).toMatchObject({switched:false,reason:expect.stringContaining('restart_required:')});
  expect(f.live()).toBe(before);
});
it('rejects a home outside the configured Desktop/CLI pair without touching auth',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100})),before=f.live();
  const result=await switchCodexAccount(f.bin,undefined,join(f.home,'other-home'),{writerProof:safeWriterProof});
  expect(result).toMatchObject({switched:false,reason:expect.stringContaining('not a configured Desktop or CLI home')});
  expect(f.live()).toBe(before);expect(savedCodexAccounts(f.home)).toEqual([]);
});
it('does not hold the selected-home lease while the user completes isolated sign-in',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100}));vi.stubEnv('FAKE_LOGIN',login('acct-b'));
  let leaseWasFree=false;
  await addCodexAccount(f.bin,async()=>{
    const queue=new CodexResumeQueue(f.statePath),token=queue.acquireHomeRun(f.home);
    leaseWasFree=!!token;if(token)queue.releaseHomeRun(f.home,token);queue.close();
  },f.home,5000);
  expect(leaseWasFree).toBe(true);expect(savedCodexAccounts(f.home).map(a=>a.id)).toContain('acct-b');
});
it('keeps saved auth read-only during quota/list reads',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100}));await f.add(login('acct-b',{refresh:true}));
  const before=f.saved('acct-b'),quotas=await codexAccountQuotas(f.bin,f.home,'acct-a');
  expect(quotas).toHaveLength(1);expect(f.saved('acct-b')).toBe(before);
});
it('does not report success when official status is unavailable and restores the previous login',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100}));await f.add(login('acct-b',{broken:true}));
  const before=f.live(),result=await switchCodexAccount(f.bin,'acct-b',f.home,{writerProof:safeWriterProof});
  expect(result).toMatchObject({switched:false,reason:expect.stringContaining('previous login was restored and verified')});
  expect(f.live()).toBe(f.saved('acct-a'));expect(f.live()).toBe(before);
});
it('prompts only when Codex refuses, switches after the injected proof, and never restarts the app',async()=>{
  const f=fixture(login('acct-a',{primary:3}));
  const quiet=ui([]);expect(await promptCodexSwitch(f.bin,f.home,quiet.u,{writerProof:safeWriterProof})).toBe('Codex has quota; nothing to do');expect(quiet.calls.dialogs).toEqual([]);
  f.setLive(login('acct-a',{allowed:false,primary:100}));await f.add(login('acct-b',{primary:12,secondary:30}));
  const later=ui(['Later']);expect(await promptCodexSwitch(f.bin,f.home,later.u,{writerProof:safeWriterProof})).toBe('later');
  expect(later.calls.dialogs[0]).toMatch(/^Codex is out of quota until .+\n\nSwitch this configured Codex home to another saved account with the most room\? \[Later\|Switch account\]$/);
  expect(JSON.parse(f.live()).id).toBe('acct-a');
  const go=ui(['Switch account']);expect(await promptCodexSwitch(f.bin,f.home,go.u,{writerProof:safeWriterProof})).toBe('switched');
  expect(JSON.parse(f.live()).id).toBe('acct-b');expect(go.calls.notes[0]).toContain('A fresh Codex app-server verified acct-b@example.com');
  expect(go.calls.notes[0]).toContain('No cached daemon was changed or restarted');expect(go.calls.restarted).toBe(0);expect(go.calls.dialogs).toHaveLength(1);
  expect(existsSync(join(f.dir,'.prompt.lock'))).toBe(false);
});
it('does not start a sign-in from the switch prompt and never opens two prompts at once',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100}));
  const s=ui([]),result=await promptCodexSwitch(f.bin,f.home,s.u,{writerProof:safeWriterProof});
  expect(result).toContain('no saved Codex account is available');
  expect(s.calls.urls).toEqual([]);expect(JSON.parse(f.live()).id).toBe('acct-a');
  writeFileSync(join(f.dir,'.prompt.lock'),String(process.pid));
  const busy=ui([]);expect(await promptCodexSwitch(f.bin,f.home,busy.u,{writerProof:safeWriterProof})).toBe('another prompt is open');expect(busy.calls.dialogs).toEqual([]);
});
