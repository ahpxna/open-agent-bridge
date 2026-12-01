import {execFile, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {promisify} from 'node:util';
import {CodexResumeQueue} from './codex-run.js';
import {openCodexAppServer, type CodexAppServer} from './codex-app-server.js';
import {codexHome, codexLiveRateLimits, codexReadingReset, parseCodexRateLimits, type CodexLiveReading} from './codex-quota.js';
import {canonicalCodexHome, codexTwinForHome} from './codex-twins.js';

/** A ChatGPT login Codex can use; id is the ChatGPT account (workspace) id. */
export interface CodexAccount {id:string;email:string|null;plan:string|null;}
export interface SavedCodexAccount extends CodexAccount {savedAt:number;}
export interface CodexAccountQuota {account:SavedCodexAccount;reading:CodexLiveReading|null;}
export interface CodexSwitchResult {switched:boolean;from:CodexAccount|null;to:SavedCodexAccount|null;reading:CodexLiveReading|null;candidates:CodexAccountQuota[];reason:string;}

const run=promisify(execFile);
const FILE_STORE='cli_auth_credentials_store="file"';
/** Use the exact same resume-queue database as foreground and queued Codex writers. */
const homeStatePath=()=>process.env.OAB_GEMINI_STATE??join(homedir(),'AgentBridge/runtime/gemini-web.sqlite');
function configuredHome(home:string):string{
  const twin=codexTwinForHome(home);
  if(!twin)throw Error(`Codex home "${canonicalCodexHome(home)}" is not a configured Desktop or CLI home`);
  return canonicalCodexHome(home);
}
type HomeRunLease={queue:CodexResumeQueue;home:string;token:string};
function acquireHomeRun(home:string):HomeRunLease|null{
  const queue=new CodexResumeQueue(homeStatePath());
  try{
    const token=queue.acquireHomeRun(home);
    if(!token){queue.close();return null;}
    return {queue,home,token};
  }catch(error){queue.close();throw error;}
}
function releaseHomeRun(lease:HomeRunLease):void{
  try{lease.queue.releaseHomeRun(lease.home,lease.token);}finally{lease.queue.close();}
}
/** Move temporary material into the per-user/per-volume macOS Trash; never unlink it. */
function moveToTrash(path:string):boolean{
  let device:number;
  try{device=lstatSync(path).dev;}catch(error){return (error as NodeJS.ErrnoException).code==='ENOENT';}
  let trash:string;
  try{
    if(lstatSync(homedir()).dev===device)trash=join(homedir(),'.Trash');
    else{
      let volume=resolve(path);
      while(dirname(volume)!==volume&&lstatSync(dirname(volume)).dev===device)volume=dirname(volume);
      trash=join(volume,'.Trashes',String(process.getuid?.()??'unknown'));
    }
    mkdirSync(trash,{recursive:true,mode:0o700});
  }catch{return false;}
  try{renameSync(path,join(trash,`AgentBridge-${basename(path)}-${process.pid}-${randomUUID()}`));return true;}
  catch{return false;}
}
/** Saved logins sit beside Codex's own login: owner-only, byte-for-byte copies of auth.json. */
const accountsDir=(home:string)=>join(home,'oab-accounts');
const slug=(id:string)=>id.replace(/[^A-Za-z0-9_-]/g,'_');
const loginPath=(home:string,id:string)=>join(accountsDir(home),slug(id)+'.auth.json');
const metaPath=(home:string,id:string)=>join(accountsDir(home),slug(id)+'.json');
function ensureDir(home:string){mkdirSync(accountsDir(home),{recursive:true,mode:0o700});chmodSync(accountsDir(home),0o700);}
/** Replaces a login file whole (copy, then rename), owner-only. */
function copyLogin(from:string,to:string){
  const tmp=`${to}.${process.pid}.${randomUUID()}.tmp`;
  try{copyFileSync(from,tmp);chmodSync(tmp,0o600);renameSync(tmp,to);}
  catch(error){moveToTrash(tmp);throw error;}
}
const sameBytes=(a:string,b:string)=>{try{return readFileSync(a).equals(readFileSync(b));}catch{return false;}};
const wholeLogin=(path:string)=>{try{JSON.parse(readFileSync(path,'utf8'));return true;}catch{return false;}};
const used=(r:CodexLiveReading|null)=>r?Math.max(r.primary??0,r.secondary??0):Number.POSITIVE_INFINITY;
const roomiest=(q:CodexAccountQuota[])=>q.filter(c=>c.reading?.allowed===true).sort((a,b)=>used(a.reading)-used(b.reading))[0];

export async function readCodexAccount(s:CodexAppServer):Promise<CodexAccount|null>{
  const r=await s.call('account/read',{refreshToken:false}) as {account?:{type?:string;email?:string|null;planType?:string|null}|null;workspaceRouting?:{chatgptAccountId?:string|null}|null}|null;
  const id=r?.workspaceRouting?.chatgptAccountId;
  return r?.account?.type==='chatgpt'&&id?{id,email:r.account.email??null,plan:r.account.planType??null}:null;
}
export function savedCodexAccounts(home=codexHome()):SavedCodexAccount[]{
  home=configuredHome(home);
  let names:string[];try{names=readdirSync(accountsDir(home));}catch{return [];}
  const out:SavedCodexAccount[]=[];
  for(const name of names)if(name.endsWith('.json')&&!name.endsWith('.auth.json')){
    try{const a=JSON.parse(readFileSync(join(accountsDir(home),name),'utf8')) as SavedCodexAccount;if(a.id&&existsSync(loginPath(home,a.id)))out.push(a);}catch{/* skip a damaged entry */}
  }
  return out.sort((a,b)=>(a.email??a.id).localeCompare(b.email??b.id));
}
function remember(home:string,account:CodexAccount,login:string){
  ensureDir(home);copyLogin(login,loginPath(home,account.id));
  writeFileSync(metaPath(home,account.id),JSON.stringify({...account,savedAt:Date.now()}),{mode:0o600});
}
/** The account Codex uses now. Its saved copy is refreshed, so switching away never loses it. */
async function saveActiveCodexAccountUnderLease(binary:string,home:string):Promise<CodexAccount|null>{
  const s=await openCodexAppServer(binary,{home});if(!s)throw Error('Codex app-server could not start');
  let account:CodexAccount|null;try{account=await readCodexAccount(s);}finally{await s.close();}
  const login=join(home,'auth.json');
  if(account&&wholeLogin(login))remember(home,account,login);
  return account;
}
export async function saveActiveCodexAccount(binary:string,home=codexHome()):Promise<CodexAccount|null>{
  const selected=configuredHome(home),lease=acquireHomeRun(selected);
  if(!lease)throw Error('Codex home already has an active bridge writer');
  try{return await saveActiveCodexAccountUnderLease(binary,selected);}
  finally{releaseHomeRun(lease);}
}
/** Probes use a throwaway CODEX_HOME. GUI/list reads never write refreshed tokens back to saved auth. */
async function probeSavedCodexAccountUnderLease(binary:string,account:SavedCodexAccount,home:string,persistRefresh:boolean):Promise<CodexLiveReading|null>{
  const saved=loginPath(home,account.id);ensureDir(home);
  const tmp=mkdtempSync(join(accountsDir(home),'.probe-')),login=join(tmp,'auth.json');
  try{
    copyLogin(saved,login);
    const s=await openCodexAppServer(binary,{home:tmp,config:[FILE_STORE]});if(!s)return null;
    let same=false,reading:CodexLiveReading|null=null;
    try{same=(await readCodexAccount(s))?.id===account.id;if(same)reading=parseCodexRateLimits(await s.call('account/rateLimits/read',null),Date.now());}
    catch{/* a login Codex cannot use counts as no quota */}
    finally{await s.close();}
    if(persistRefresh&&same&&wholeLogin(login)&&!sameBytes(login,saved))copyLogin(login,saved);
    return reading;
  }finally{moveToTrash(tmp);}
}
export async function probeSavedCodexAccount(binary:string,account:SavedCodexAccount,home=codexHome()):Promise<CodexLiveReading|null>{
  const selected=configuredHome(home),lease=acquireHomeRun(selected);
  if(!lease)return null;
  try{return await probeSavedCodexAccountUnderLease(binary,account,selected,false);}
  finally{releaseHomeRun(lease);}
}
export async function codexAccountQuotas(binary:string,home=codexHome(),except?:string):Promise<CodexAccountQuota[]>{
  const selected=configuredHome(home),lease=acquireHomeRun(selected);
  if(!lease)return [];
  try{
    const out:CodexAccountQuota[]=[];
    for(const account of savedCodexAccounts(selected))if(account.id!==except)
      out.push({account,reading:await probeSavedCodexAccountUnderLease(binary,account,selected,false)});
    return out;
  }finally{releaseHomeRun(lease);}
}
export type CodexExternalWriterProof=
  | {status:'safe';source:string}
  | {status:'busy'|'restart_required'|'unknown';reason:string};
export interface CodexAccountSwitchOptions {writerProof?:(home:string)=>Promise<CodexExternalWriterProof>|CodexExternalWriterProof;}
/** The Codex Desktop daemon control socket is CODEX_HOME/app-server-control/app-server-control.sock.
 * Presence or an inspection error blocks. Codex exposes no official cross-process idle/lock API;
 * socket absence is not proof that a CLI, Desktop app, or other auth writer is absent. */
function daemonSocketBlock(home:string):CodexExternalWriterProof|null{
  try{lstatSync(join(home,'app-server-control','app-server-control.sock'));return {status:'restart_required',reason:'the selected home has a Codex daemon control socket; close its owning Codex app/daemon manually, then retry. The bridge will not stop it'};}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;return {status:'unknown',reason:'the Codex daemon control socket could not be inspected safely'};}
}
function defaultExternalWriterProof(_home:string):CodexExternalWriterProof{
  return {status:'unknown',reason:'Codex exposes no official external-writer idle/lock proof. A missing app-server-control socket does not rule out a running Codex CLI, Desktop app, or other auth.json writer; use Codex’s own account UI or supply a trusted writer proof. No authentication was changed'};
}
async function restoreActiveLogin(binary:string,home:string,from:CodexAccount):Promise<boolean>{
  try{
    const backup=loginPath(home,from.id),live=join(home,'auth.json');
    if(!wholeLogin(backup))return false;
    copyLogin(backup,live);
    const s=await openCodexAppServer(binary,{home});if(!s)return false;
    try{
      const account=await readCodexAccount(s),status=parseCodexRateLimits(await s.call('account/rateLimits/read',null),Date.now());
      const confirmed=await readCodexAccount(s);
      return account?.id===from.id&&confirmed?.id===from.id&&status!==null;
    }finally{await s.close();}
  }catch{return false;}
}
/** Switches only the selected configured home. The shared lease excludes bridge writers; a
 * named external-writer proof is also required before replacing auth.json. */
export async function switchCodexAccount(binary:string,target?:string,home=codexHome(),options:CodexAccountSwitchOptions={}):Promise<CodexSwitchResult>{
  let from:CodexAccount|null=null;
  const candidates:CodexAccountQuota[]=[];
  const none=(reason:string):CodexSwitchResult=>({switched:false,from,to:null,reading:null,candidates,reason});
  let selected:string;
  try{selected=configuredHome(home);}catch(error){return none(`unknown: ${error instanceof Error?error.message:String(error)}`);}
  let lease:HomeRunLease|null;
  try{lease=acquireHomeRun(selected);}catch{return none('busy/unknown: the shared Codex home writer lease could not be acquired; no authentication was changed');}
  if(!lease)return none('busy: this Codex home already has an active bridge writer; no authentication was changed');
  let replaced=false;
  try{
    const socketBlock=daemonSocketBlock(selected);
    if(socketBlock)return none(`${socketBlock.status}: ${socketBlock.reason}; no authentication was changed`);
    let proof:CodexExternalWriterProof;
    try{proof=await (options.writerProof??defaultExternalWriterProof)(selected);}
    catch{return none('unknown: the external-writer safety check failed; no authentication was changed');}
    if(proof.status!=='safe')return none(`${proof.status}: ${proof.reason}; no authentication was changed`);
    if(typeof proof.source!=='string'||!proof.source.trim())return none('unknown: the external-writer proof did not identify its source; no authentication was changed');
    try{from=await saveActiveCodexAccountUnderLease(binary,selected);}
    catch{return none('unknown: the active account could not be read and backed up; no authentication was changed');}
    if(!from)return none('unknown: Codex did not identify the active ChatGPT account; no authentication was changed');
    const backup=loginPath(selected,from.id);
    if(!wholeLogin(backup))return none('unknown: the active login has no verified saved rollback copy; no authentication was changed');
    const others=savedCodexAccounts(selected).filter(a=>a.id!==from!.id),q=target?.trim().toLowerCase();
    const wanted=q?others.filter(a=>a.id.toLowerCase()===q||(a.email??'').toLowerCase().includes(q)):others;
    if(q&&wanted.length!==1)return none(wanted.length?`"${target}" matches ${wanted.length} saved accounts; be more specific`:`no other saved Codex account matches "${target}"`);
    for(const account of wanted)candidates.push({account,reading:await probeSavedCodexAccountUnderLease(binary,account,selected,true)});
    const pick=q?candidates[0]:roomiest(candidates);
    if(!pick)return none(others.length?'no other saved Codex account has quota now':'no other Codex account is saved yet; add one with `oab codex account add`');
    const targetLogin=loginPath(selected,pick.account.id),live=join(selected,'auth.json');
    if(!wholeLogin(targetLogin))return none('unknown: the selected saved login is not a valid auth.json; no authentication was changed');
    copyLogin(targetLogin,live);replaced=true;
    let reading:CodexLiveReading|null=null,verified=false;
    const s=await openCodexAppServer(binary,{home:selected});
    if(s)try{
      const account=await readCodexAccount(s);
      reading=parseCodexRateLimits(await s.call('account/rateLimits/read',null),Date.now());
      const confirmed=await readCodexAccount(s);
      verified=account?.id===pick.account.id&&confirmed?.id===pick.account.id&&reading!==null;
    }finally{await s.close();}
    if(!verified){
      const restored=await restoreActiveLogin(binary,selected,from);replaced=false;
      return none(restored
        ?'Codex did not officially verify the selected account and status; the previous login was restored and verified'
        :'Codex did not officially verify the selected account, and restoration of the previous login could not be verified; inspect the selected home before using Codex');
    }
    return {switched:true,from,to:pick.account,reading,candidates,reason:`switched; fresh stdio app-server account/read and rateLimits/read verified the selected account; external-writer proof: ${proof.source}; no cached daemon was changed`};
  }catch(error){
    if(replaced&&from){const restored=await restoreActiveLogin(binary,selected,from);return none(restored
      ?`switch failed: ${error instanceof Error?error.message:String(error)}; the previous login was restored and verified`
      :`switch failed: ${error instanceof Error?error.message:String(error)}; previous-login restoration could not be verified`);}
    return none(`unknown: ${error instanceof Error?error.message:String(error)}; no authentication was changed`);
  }finally{releaseHomeRun(lease);}
}
/** Signs a ChatGPT account into Codex in a throwaway CODEX_HOME (the active login stays as it
 * is) and saves it. openUrl shows Codex's sign-in page. */
export async function addCodexAccount(binary:string,openUrl:(url:string)=>Promise<void>,home=codexHome(),waitMs=600_000):Promise<CodexAccount>{
  const selected=configuredHome(home);
  await saveActiveCodexAccount(binary,selected).catch(()=>null);
  ensureDir(selected);const tmp=mkdtempSync(join(accountsDir(selected),'.login-'));
  try{
    const s=await openCodexAppServer(binary,{home:tmp,config:[FILE_STORE]});if(!s)throw Error('Codex app-server could not start');
    let account:CodexAccount|null=null;
    try{
      const start=await s.call('account/login/start',{type:'chatgpt'}) as {authUrl?:string}|null;
      if(!start?.authUrl)throw Error('Codex did not return a sign-in link');
      await openUrl(start.authUrl);
      const done=await s.notification('account/login/completed',waitMs) as {success?:boolean;error?:string|null}|null;
      if(!done?.success)throw Error(`sign-in did not finish${done?.error?`: ${done.error}`:''}`);
      account=await readCodexAccount(s);
    }finally{await s.close();}
    if(!account)throw Error('Codex signed in but reported no ChatGPT account');
    const login=join(tmp,'auth.json');if(!wholeLogin(login))throw Error('Codex did not write the new login to auth.json');
    const lease=acquireHomeRun(selected);
    if(!lease)throw Error('Codex home became busy before saving the new account; retry after the active writer finishes');
    try{remember(selected,account,login);}finally{releaseHomeRun(lease);}
    return account;
  }finally{moveToTrash(tmp);}
}

const esc=(s:string)=>s.replace(/\\/g,'\\\\').replace(/"/g,'\\"').replace(/\n/g,'\\n');
/** A macOS dialog: the button pressed, or null when it was dismissed, timed out or cannot show. */
export async function macDialog(text:string,buttons:string[],givingUpSec=1800):Promise<string|null>{
  const list=buttons.map(b=>`"${esc(b)}"`).join(', ');
  const script=`display dialog "${esc(text)}" with title "Agent Bridge" buttons {${list}} default button "${esc(buttons[buttons.length-1])}" cancel button "${esc(buttons[0])}" with icon caution giving up after ${givingUpSec}`;
  try{
    const {stdout}=await run('/usr/bin/osascript',['-e',script],{timeout:(givingUpSec+30)*1000});
    const m=/button returned:([^,\n]*)(?:, gave up:(true|false))?/.exec(stdout);return m&&m[2]!=='true'&&m[1].trim()?m[1].trim():null;
  }catch{return null;}
}
export async function macNotify(title:string,text:string){
  try{await run('/usr/bin/osascript',['-e',`display notification "${esc(text)}" with title "${esc(title)}" sound name "Glass"`]);}catch{/* best effort */}
}
const CODEX_APP='com.openai.codex';
export async function codexAppRunning(){
  try{return (await run('/usr/bin/osascript',['-e',`application id "${CODEX_APP}" is running`])).stdout.trim()==='true';}catch{return false;}
}
export async function restartCodexApp(){
  await run('/usr/bin/osascript',['-e',`tell application id "${CODEX_APP}" to quit`]).catch(()=>{});
  for(let i=0;i<40&&await codexAppRunning();i++)await new Promise(r=>setTimeout(r,500));
  await run('/usr/bin/open',['-b',CODEX_APP]).catch(()=>{});
}
/** Opens Codex's sign-in page; a private Chrome window shows the account picker instead of the
 * account the browser is already signed in to. */
export async function openSignIn(url:string,privateWindow=true){
  const chrome='/Applications/Google Chrome.app';
  if(privateWindow&&existsSync(chrome))await run('/usr/bin/open',['-na',chrome,'--args','--incognito',url]);
  else await run('/usr/bin/open',[url]);
}
export interface CodexPromptUi {
  dialog:(text:string,buttons:string[])=>Promise<string|null>;notify:(title:string,text:string)=>Promise<void>;
  openUrl:(url:string)=>Promise<void>;appRunning:()=>Promise<boolean>;restartApp:()=>Promise<void>;
}
export const macPromptUi:CodexPromptUi={dialog:(t,b)=>macDialog(t,b),notify:macNotify,openUrl:u=>openSignIn(u),appRunning:codexAppRunning,restartApp:restartCodexApp};

const pct=(v:number|null|undefined)=>v==null?'?':`${v}%`;
const who=(a:{email:string|null}|null|undefined)=>a?.email??'the current account';
function until(t:number|null,now=Date.now()){
  if(t===null)return 'its reset';
  const d=new Date(t),time=d.toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'});
  return t-now<20*3_600_000?time:`${d.toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric'})} ${time}`;
}
function takeLock(path:string):boolean{
  try{writeFileSync(path,String(process.pid),{flag:'wx',mode:0o600});return true;}
  catch{
    let pid:number;try{pid=Number(readFileSync(path,'utf8'));}catch{return false;}
    if(!Number.isSafeInteger(pid)||pid<=0)return false;
    try{process.kill(pid,0);return false;}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')return false;}
    if(!moveToTrash(path))return false;
    try{writeFileSync(path,String(process.pid),{flag:'wx',mode:0o600});return true;}catch{return false;}
  }
}
/** The prompt never probes or saves accounts before the switch guard is held, and never restarts
 * a Codex app or daemon. A switch still requires the same explicit external-writer proof. */
export async function promptCodexSwitch(binary:string,home=codexHome(),ui:CodexPromptUi=macPromptUi,options:CodexAccountSwitchOptions={}):Promise<string>{
  let selected:string;
  try{selected=configuredHome(home);}catch(error){return `unknown: ${error instanceof Error?error.message:String(error)}`;}
  ensureDir(selected);const lock=join(accountsDir(selected),'.prompt.lock');
  if(!takeLock(lock))return 'another prompt is open';
  const finish=async(r:CodexSwitchResult)=>{
    if(!r.switched){await ui.notify('Codex account not switched',r.reason);return r.reason;}
    await ui.notify('Codex account file switched',`A fresh Codex app-server verified ${who(r.to)} (5-hour ${pct(r.reading?.primary)} used). No cached daemon was changed or restarted; start Codex yourself when ready.`);
    return 'switched';
  };
  try{
    const statusLease=acquireHomeRun(selected);
    if(!statusLease){const reason='busy: this Codex home already has an active bridge writer; the quota check was deferred';await ui.notify('Codex account switch deferred',reason);return reason;}
    let live:CodexLiveReading|null;
    try{live=await codexLiveRateLimits(binary,20_000,{home:selected});}
    finally{releaseHomeRun(statusLease);}
    if(live?.allowed===true)return 'Codex has quota; nothing to do';
    const accounts=savedCodexAccounts(selected);
    if(!accounts.length){
      const reason='no saved Codex account is available; add one with `oab codex account add`, then retry after an external-writer safety proof is available';
      await ui.notify('No saved Codex account',reason);return reason;
    }
    const head=`Codex is out of quota until ${until(codexReadingReset(live))}.`;
    if(await ui.dialog(`${head}\n\nSwitch this configured Codex home to another saved account with the most room?`,['Later','Switch account'])!=='Switch account')return 'later';
    return await finish(await switchCodexAccount(binary,undefined,selected,options));
  }catch(e){await ui.notify('Codex account switch failed',String((e as Error)?.message??e).slice(0,180));return 'failed';}
  finally{moveToTrash(lock);}
}
/** Runs the prompt in its own process, so the relay never waits on a dialog. */
export function launchCodexSwitchPrompt(binary:string,cli=process.argv[1],home=codexHome()){
  if(process.env.OAB_CODEX_SWITCH_PROMPT==='0'||process.platform!=='darwin'||!cli)return;
  try{
    const selected=configuredHome(home);
    spawn(process.execPath,[cli,'codex','account','prompt','--codex-binary',binary],{detached:true,stdio:'ignore',env:{...process.env,CODEX_HOME:selected}}).unref();
  }catch{/* chat notices still go out */}
}
