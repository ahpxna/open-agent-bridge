import {execFile, spawn} from 'node:child_process';
import {chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {openCodexAppServer, type CodexAppServer} from './codex-app-server.js';
import {codexHome, codexLiveRateLimits, codexReadingReset, parseCodexRateLimits, type CodexLiveReading} from './codex-quota.js';

/** A ChatGPT login Codex can use; id is the ChatGPT account (workspace) id. */
export interface CodexAccount {id:string;email:string|null;plan:string|null;}
export interface SavedCodexAccount extends CodexAccount {savedAt:number;}
export interface CodexAccountQuota {account:SavedCodexAccount;reading:CodexLiveReading|null;}
export interface CodexSwitchResult {switched:boolean;from:CodexAccount|null;to:SavedCodexAccount|null;reading:CodexLiveReading|null;candidates:CodexAccountQuota[];reason:string;}

const run=promisify(execFile);
// Throwaway homes keep the login in auth.json, whatever the default store is.
const FILE_STORE='cli_auth_credentials_store="file"';
/** Saved logins sit beside Codex's own login: owner-only, byte-for-byte copies of auth.json. */
const accountsDir=(home:string)=>join(home,'oab-accounts');
const slug=(id:string)=>id.replace(/[^A-Za-z0-9_-]/g,'_');
const loginPath=(home:string,id:string)=>join(accountsDir(home),slug(id)+'.auth.json');
const metaPath=(home:string,id:string)=>join(accountsDir(home),slug(id)+'.json');
function ensureDir(home:string){mkdirSync(accountsDir(home),{recursive:true,mode:0o700});chmodSync(accountsDir(home),0o700);}
/** Replaces a login file whole (copy, then rename), owner-only. */
function copyLogin(from:string,to:string){const tmp=`${to}.${process.pid}.tmp`;copyFileSync(from,tmp);chmodSync(tmp,0o600);renameSync(tmp,to);}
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
export async function saveActiveCodexAccount(binary:string,home=codexHome()):Promise<CodexAccount|null>{
  const s=await openCodexAppServer(binary,{home});if(!s)throw Error('Codex app-server could not start');
  let account:CodexAccount|null;try{account=await readCodexAccount(s);}finally{await s.close();}
  const login=join(home,'auth.json');
  if(account&&wholeLogin(login))remember(home,account,login);
  return account;
}
/** Asks Codex about a saved login in a throwaway CODEX_HOME, so the active login is untouched.
 * Tokens Codex refreshed while answering are kept in the saved copy. */
export async function probeSavedCodexAccount(binary:string,account:SavedCodexAccount,home=codexHome()):Promise<CodexLiveReading|null>{
  const saved=loginPath(home,account.id);ensureDir(home);
  const tmp=mkdtempSync(join(accountsDir(home),'.probe-')),login=join(tmp,'auth.json');
  try{
    copyLogin(saved,login);
    const s=await openCodexAppServer(binary,{home:tmp,config:[FILE_STORE]});if(!s)return null;
    let same=false,reading:CodexLiveReading|null=null;
    try{same=(await readCodexAccount(s))?.id===account.id;if(same)reading=parseCodexRateLimits(await s.call('account/rateLimits/read',null),Date.now());}
    catch{/* a login Codex cannot use counts as no quota */}
    finally{await s.close();}
    if(same&&wholeLogin(login)&&!sameBytes(login,saved))copyLogin(login,saved);
    return reading;
  }finally{rmSync(tmp,{recursive:true,force:true});}
}
export async function codexAccountQuotas(binary:string,home=codexHome(),except?:string):Promise<CodexAccountQuota[]>{
  const out:CodexAccountQuota[]=[];
  for(const account of savedCodexAccounts(home))if(account.id!==except)out.push({account,reading:await probeSavedCodexAccount(binary,account,home)});
  return out;
}
/** Points Codex at a saved login: the one target names (email part or id), else the one with
 * the most room that Codex itself allows now. Codex confirms the switch, or the old login returns. */
export async function switchCodexAccount(binary:string,target?:string,home=codexHome()):Promise<CodexSwitchResult>{
  const from=await saveActiveCodexAccount(binary,home);
  const others=savedCodexAccounts(home).filter(a=>a.id!==from?.id),q=target?.trim().toLowerCase();
  const wanted=q?others.filter(a=>a.id.toLowerCase()===q||(a.email??'').toLowerCase().includes(q)):others;
  const none=(reason:string,candidates:CodexAccountQuota[]=[]):CodexSwitchResult=>({switched:false,from,to:null,reading:null,candidates,reason});
  if(q&&wanted.length!==1)return none(wanted.length?`"${target}" matches ${wanted.length} saved accounts; be more specific`:`no other saved Codex account matches "${target}"`);
  const candidates:CodexAccountQuota[]=[];
  for(const account of wanted)candidates.push({account,reading:await probeSavedCodexAccount(binary,account,home)});
  const pick=q?candidates[0]:roomiest(candidates);
  if(!pick)return none(others.length?'no other saved Codex account has quota now':'no other Codex account is saved yet; add one with `oab codex account add`',candidates);
  const live=join(home,'auth.json');copyLogin(loginPath(home,pick.account.id),live);
  const s=await openCodexAppServer(binary,{home});let now:CodexAccount|null=null,reading:CodexLiveReading|null=null;
  if(s)try{now=await readCodexAccount(s);reading=parseCodexRateLimits(await s.call('account/rateLimits/read',null),Date.now());}catch{/* judged below */}finally{await s.close();}
  if(now?.id!==pick.account.id){
    if(from)copyLogin(loginPath(home,from.id),live);
    return none('Codex did not accept the saved login, so the previous login is back; sign in to that account again with `oab codex account add`',candidates);
  }
  return {switched:true,from,to:pick.account,reading,candidates,reason:'switched'};
}
/** Signs a ChatGPT account into Codex in a throwaway CODEX_HOME (the active login stays as it
 * is) and saves it. openUrl shows Codex's sign-in page. */
export async function addCodexAccount(binary:string,openUrl:(url:string)=>Promise<void>,home=codexHome(),waitMs=600_000):Promise<CodexAccount>{
  await saveActiveCodexAccount(binary,home).catch(()=>null);
  ensureDir(home);const tmp=mkdtempSync(join(accountsDir(home),'.login-'));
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
    remember(home,account,login);return account;
  }finally{rmSync(tmp,{recursive:true,force:true});}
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
async function quitCodexApp(){
  if(!await codexAppRunning())return true;
  await run('/usr/bin/osascript',['-e',`tell application id "${CODEX_APP}" to quit`]).catch(()=>{});
  for(let i=0;i<40;i++){if(!await codexAppRunning())return true;await new Promise(r=>setTimeout(r,500));}
  return false;
}
export async function restartCodexApp(){
  await quitCodexApp();
  await run('/usr/bin/open',['-b',CODEX_APP]).catch(()=>{});
}
/** Restarts the Codex app, which reads its login only at start, on one chat with a message ready to send. */
export async function openCodexAppChat(thread:string,prompt:string){
  if(!await quitCodexApp())throw Error('The Codex app did not quit; quit it, then run the same command again');
  await run('/usr/bin/open',['-b',CODEX_APP,`codex://threads/${thread}?prompt=${encodeURIComponent(prompt)}`]);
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
function takeLock(path:string,retry=true):boolean{
  try{writeFileSync(path,String(process.pid),{flag:'wx',mode:0o600});return true;}
  catch{
    let pid=0;try{pid=Number(readFileSync(path,'utf8'));}catch{/* unreadable lock */}
    try{if(pid){process.kill(pid,0);return false;}}catch{/* its holder is gone */}
    if(!retry)return false;rmSync(path,{force:true});return takeLock(path,false);
  }
}
/** What the user sees when Codex runs out: one button switches to the saved account with the
 * most room (or signs in another), then offers to restart the Codex app on it. Nothing shows
 * while Codex itself still allows usage. */
export async function promptCodexSwitch(binary:string,home=codexHome(),ui:CodexPromptUi=macPromptUi):Promise<string>{
  ensureDir(home);const lock=join(accountsDir(home),'.prompt.lock');
  if(!takeLock(lock))return 'another prompt is open';
  const finish=async(r:CodexSwitchResult)=>{
    if(!r.switched){await ui.notify('Codex account not switched',r.reason);return r.reason;}
    await ui.notify('Codex switched',`Codex now uses ${who(r.to)}: 5-hour ${pct(r.reading?.primary)} used${r.reading?.allowed===false?', but it is out of quota too':''}.`);
    if(await ui.appRunning()&&await ui.dialog(`Codex now uses ${who(r.to)}.\n\nThe open Codex app keeps the old account until it restarts. Restart the Codex app now? Codex chats that are working stop.`,['Later','Restart Codex'])==='Restart Codex')await ui.restartApp();
    return 'switched';
  };
  try{
    const live=await codexLiveRateLimits(binary,20_000,{home});
    if(live?.allowed===true)return 'Codex has quota; nothing to do';
    const active=await saveActiveCodexAccount(binary,home).catch(()=>null);
    const quotas=await codexAccountQuotas(binary,home,active?.id),best=roomiest(quotas);
    const head=`Codex (${who(active)}) is out of quota until ${until(codexReadingReset(live))}.`;
    if(best){
      const go='Switch account';
      if(await ui.dialog(`${head}\n\nSwitch Codex to ${who(best.account)}? It has room now: 5-hour ${pct(best.reading?.primary)} used, weekly ${pct(best.reading?.secondary)} used.`,['Later',go])!==go)return 'later';
      return await finish(await switchCodexAccount(binary,best.account.id,home));
    }
    const go='Sign in to another account';
    if(await ui.dialog(`${head}\n\n${quotas.length?'No other saved Codex account has quota now.':'No other Codex account is saved yet.'} Sign in to another ChatGPT account for Codex? The sign-in page opens in a private browser window.`,['Later',go])!==go)return 'later';
    const added=await addCodexAccount(binary,ui.openUrl,home);
    if(added.id===active?.id){await ui.notify('Codex account not switched','That is the account Codex already uses; sign in to a different ChatGPT account.');return 'same account';}
    return await finish(await switchCodexAccount(binary,added.id,home));
  }catch(e){await ui.notify('Codex account switch failed',String((e as Error)?.message??e).slice(0,180));return 'failed';}
  finally{rmSync(lock,{force:true});}
}
/** Runs the prompt in its own process, so the relay never waits on a dialog. */
export function launchCodexSwitchPrompt(binary:string,cli=process.argv[1]){
  if(process.env.OAB_CODEX_SWITCH_PROMPT==='0'||process.platform!=='darwin'||!cli)return;
  try{spawn(process.execPath,[cli,'codex','account','prompt','--codex-binary',binary],{detached:true,stdio:'ignore'}).unref();}catch{/* chat notices still go out */}
}
