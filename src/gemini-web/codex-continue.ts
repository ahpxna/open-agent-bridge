import {spawn} from 'node:child_process';
import {basename} from 'node:path';
import {codexLiveRateLimits, type CodexLiveReading} from './codex-quota.js';
import {CODEX_PREFLIGHT, CodexResumeQueue} from './codex-run.js';
import {openCodexAppChat, switchCodexAccount, type CodexSwitchResult} from './codex-accounts.js';
import {resolveCodexThreadOrigin} from './session-router.js';
import {findExactRollout, firstLine} from './codex-handoff.js';
import {configuredCodexHomes, type CodexTwin} from './codex-twins.js';

export const CONTINUE_PROMPT='Continue the work in this chat from where it stopped. Do not redo finished steps.';
export interface CodexContinueOptions {
  binary:string; statePath:string; email?:string; chat?:string; twin?:CodexTwin;
  /** True when this command owns a terminal, so a terminal chat can open in it. */
  terminal:boolean;
}
export interface CodexContinueUi {
  openApp:(thread:string,prompt:string)=>Promise<void>;
  openTerminal:(binary:string,thread:string,prompt:string,cwd:string,home:string)=>Promise<number>;
}
export interface CodexContinueResult {
  twin:CodexTwin; account:CodexSwitchResult; stayed:CodexLiveReading|null;
  background:{thread:string;cwd:string}[]; opened:'app'|'terminal'|null; command:string|null; code:number;
}
const ui:CodexContinueUi={
  openApp:openCodexAppChat,
  openTerminal:(binary,thread,prompt,cwd,home)=>new Promise((resolve,reject)=>{
    const child=spawn(binary,['resume',thread,prompt],{stdio:'inherit',cwd,env:{...process.env,CODEX_HOME:home}});
    child.on('error',reject);child.on('exit',code=>resolve(code??0));
  }),
};
const hasRoom=(r:CodexLiveReading|null)=>r?.allowed===true&&(r.primary??0)<CODEX_PREFLIGHT.primary&&(r.secondary??0)<CODEX_PREFLIGHT.secondary;
const quote=(s:string)=>`'${s.replace(/'/g,`'\\''`)}'`;

/** Which login a continuation needs: the one the named chat lives under, else the only one with waiting work. */
function targetTwin(o:CodexContinueOptions,homes:Record<CodexTwin,string>):CodexTwin{
  if(o.chat){
    const origin=resolveCodexThreadOrigin(o.chat);
    if(origin.status!=='resolved')throw Error(origin.reason);
    if(o.twin&&o.twin!==origin.twin)throw Error(`Chat ${o.chat} belongs to the other Codex login; leave out --${o.twin}`);
    return origin.twin;
  }
  const q=new CodexResumeQueue(o.statePath);
  let waiting:CodexTwin[],stopped:{thread:string;home:string;body:string;due:number}[];
  try{const rows=q.list().filter(r=>r.state==='pending');waiting=(['desktop','cli'] as const).filter(t=>rows.some(r=>r.home===homes[t]));
    stopped=q.list().filter(r=>r.state==='stopped'&&(!o.twin||r.home===homes[o.twin])&&Date.now()-r.due<7*86_400_000).slice(-5).reverse();}finally{q.close();}
  const nothingWaiting=()=>Error(['No Codex job is waiting for quota. Name the chat: oab codex switch --continue <chat id>',
    ...stopped.map(r=>`  stopped in ${basename((JSON.parse(r.body) as {cwd:string}).cwd)}: oab codex switch --continue ${r.thread}`)].join('\n'));
  if(o.twin){if(waiting.includes(o.twin))return o.twin;throw nothingWaiting();}
  if(waiting.length===1)return waiting[0];
  throw waiting.length?Error('Both Codex logins have waiting jobs; add --cli or --desktop'):nothingWaiting();
}

/** Switches the login a stopped chat uses, then continues that same chat (same id): a headless job
 * through the relay, an app chat in the Codex app, a terminal chat in this terminal. */
export async function switchAndContinue(o:CodexContinueOptions,actions:CodexContinueUi=ui):Promise<CodexContinueResult>{
  const homes=configuredCodexHomes(),twin=targetTwin(o,homes),home=homes[twin];
  const account=await switchCodexAccount(o.binary,o.email,home);
  const result:CodexContinueResult={twin,account,stayed:null,background:[],opened:null,command:null,code:0};
  if(!account.switched){
    // No other login is usable, but the current one may have room again.
    const live=o.email?null:await codexLiveRateLimits(o.binary,20_000,{home});
    if(!hasRoom(live))return {...result,code:1};
    result.stayed=live;
  }
  const q=new CodexResumeQueue(o.statePath);
  try{result.background=q.continueNow(home,o.chat);}finally{q.close();}
  if(result.background.length||!o.chat)return result;
  const rollout=findExactRollout(o.chat,home),meta=rollout?JSON.parse(firstLine(rollout)).payload:{};
  if(meta.source==='vscode'){await actions.openApp(o.chat,CONTINUE_PROMPT);return {...result,opened:'app'};}
  if(meta.source==='cli'){
    if(o.terminal)return {...result,opened:'terminal',code:await actions.openTerminal(o.binary,o.chat,CONTINUE_PROMPT,meta.cwd,home)};
    return {...result,command:`cd ${quote(meta.cwd)} && CODEX_HOME=${quote(home)} codex resume ${o.chat} ${quote(CONTINUE_PROMPT)}`};
  }
  // A headless run the queue never kept: its sandbox and model are unknown, so the caller restates them.
  return {...result,command:`cd ${quote(meta.cwd)} && oab codex run --oab-${twin} -- exec resume ${o.chat} ${quote(CONTINUE_PROMPT)}`};
}
