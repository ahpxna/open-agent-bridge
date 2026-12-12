import {chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {addCodexAccount, promptCodexSwitch, saveActiveCodexAccount, savedCodexAccounts, switchCodexAccount, type CodexPromptUi} from '../gemini-web/codex-accounts.js';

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
function fixture(active:string){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'codex-accounts-'))),home=join(root,'codex'),bin=join(root,'fake-codex');
  mkdirSync(home);writeFileSync(join(home,'auth.json'),active,{mode:0o600});writeFileSync(bin,FAKE);chmodSync(bin,0o755);
  clean.push(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(home,'oab-accounts');
  return {home,bin,dir,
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

it.each([false,true])('account add only opens a browser with --default-browser (flag set: %s)',async(auto)=>{
  const {Command}=await import('commander');
  const accounts=await import('../gemini-web/codex-accounts.js');
  const {registerCodexCommand}=await import('../cli/commands/codex.js');
  const f=fixture(login('acct-a'));
  vi.stubEnv('CODEX_HOME',f.home);
  vi.stubEnv('FAKE_LOGIN',login('acct-b'));
  const open=vi.spyOn(accounts,'openSignIn').mockResolvedValue(undefined);
  const log=vi.spyOn(console,'log').mockImplementation(()=>{});
  try{
    const program=new Command();
    registerCodexCommand(program);
    await program.parseAsync(['codex','account','add','--codex-binary',f.bin,...(auto?['--default-browser']:[])],{from:'user'});
    const url='https://auth.example/oauth?state=x';
    expect(open.mock.calls).toEqual(auto?[[url,false]]:[]);
    expect(log.mock.calls.flat().join('\n').includes(url)).toBe(!auto);
    expect(f.live()).toBe(login('acct-a'));
    expect(f.saved('acct-b')).toBe(login('acct-b'));
  }finally{open.mockRestore();log.mockRestore();}
});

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
  const r=await switchCodexAccount(f.bin,undefined,f.home);
  expect(r).toMatchObject({switched:true,from:{id:'acct-a'},to:{id:'acct-c'},reading:{primary:5,secondary:20,allowed:true}});
  expect(f.live()).toBe(f.saved('acct-c'));
  expect(JSON.parse(f.saved('acct-a')).rotated).toBe(1);
  expect(JSON.parse(f.saved('acct-b'))).toMatchObject({refresh:false,refreshed:true});
  expect(readdirSync(f.dir).filter(n=>n.startsWith('.'))).toEqual([]);
});
it('leaves the login alone when no saved account has room, and switches by part of an email when asked',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100}));
  expect(await switchCodexAccount(f.bin,undefined,f.home)).toMatchObject({switched:false,reason:expect.stringContaining('no other Codex account is saved yet')});
  await f.add(login('acct-b',{allowed:false,primary:100}));await f.add(login('acct-bb',{broken:true}));
  const before=f.live(),r=await switchCodexAccount(f.bin,undefined,f.home);
  expect(r).toMatchObject({switched:false,reason:'no other saved Codex account has quota now'});
  expect(r.candidates.map(c=>[c.account.id,c.reading?.allowed??null])).toEqual([['acct-b',false],['acct-bb',null]]);
  expect(f.live()).toBe(before);
  expect(await switchCodexAccount(f.bin,'acct-b',f.home)).toMatchObject({switched:false,reason:expect.stringContaining('matches 2 saved accounts')});
  expect(await switchCodexAccount(f.bin,'nobody',f.home)).toMatchObject({switched:false,reason:expect.stringContaining('no other saved Codex account matches')});
  expect(await switchCodexAccount(f.bin,'ACCT-B@',f.home)).toMatchObject({switched:true,to:{id:'acct-b'}});
  expect(f.live()).toBe(f.saved('acct-b'));
});
it('puts the previous login back when Codex does not accept the saved one',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100}));await saveActiveCodexAccount(f.bin,f.home);
  writeFileSync(join(f.dir,'acct-x.auth.json'),login('acct-x',{serveAs:'acct-z'}),{mode:0o600});
  writeFileSync(join(f.dir,'acct-x.json'),JSON.stringify({id:'acct-x',email:'acct-x@example.com',plan:'plus',savedAt:1}));
  expect(await switchCodexAccount(f.bin,'acct-x',f.home)).toMatchObject({switched:false,reason:expect.stringContaining('previous login is back')});
  expect(f.live()).toBe(f.saved('acct-a'));
});
it('prompts only once Codex itself refuses, switches on one button, then offers to restart the Codex app',async()=>{
  const f=fixture(login('acct-a',{primary:3}));
  const quiet=ui([]);expect(await promptCodexSwitch(f.bin,f.home,quiet.u)).toBe('Codex has quota; nothing to do');expect(quiet.calls.dialogs).toEqual([]);
  f.setLive(login('acct-a',{allowed:false,primary:100}));await f.add(login('acct-b',{primary:12,secondary:30}));
  const later=ui(['Later']);expect(await promptCodexSwitch(f.bin,f.home,later.u)).toBe('later');
  expect(later.calls.dialogs[0]).toMatch(/^Codex \(acct-a@example\.com\) is out of quota until .+\n\nSwitch Codex to acct-b@example\.com\? It has room now: 5-hour 12% used, weekly 30% used\. \[Later\|Switch account\]$/);
  expect(JSON.parse(f.live()).id).toBe('acct-a');
  const go=ui(['Switch account','Restart Codex']);expect(await promptCodexSwitch(f.bin,f.home,go.u)).toBe('switched');
  expect(JSON.parse(f.live()).id).toBe('acct-b');expect(go.calls.notes).toEqual(['Codex switched: Codex now uses acct-b@example.com: 5-hour 12% used.']);
  expect(go.calls.dialogs[1]).toContain('Restart the Codex app now?');expect(go.calls.restarted).toBe(1);
  expect(existsSync(join(f.dir,'.prompt.lock'))).toBe(false);
});
it('offers a sign-in when no saved account has room, and never opens two prompts at once',async()=>{
  const f=fixture(login('acct-a',{allowed:false,primary:100}));vi.stubEnv('FAKE_LOGIN',login('acct-c',{primary:1}));
  const s=ui(['Sign in to another account','Later']);
  expect(await promptCodexSwitch(f.bin,f.home,s.u)).toBe('switched');
  expect(s.calls.dialogs[0]).toContain('No other Codex account is saved yet. Sign in to another ChatGPT account for Codex?');
  expect(s.calls.urls).toEqual(['https://auth.example/oauth?state=x']);expect(JSON.parse(f.live()).id).toBe('acct-c');expect(s.calls.restarted).toBe(0);
  writeFileSync(join(f.dir,'.prompt.lock'),String(process.pid));
  const busy=ui([]);expect(await promptCodexSwitch(f.bin,f.home,busy.u)).toBe('another prompt is open');expect(busy.calls.dialogs).toEqual([]);
});
