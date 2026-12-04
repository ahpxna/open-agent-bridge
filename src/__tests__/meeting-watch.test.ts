import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {chairTarget, meetingRoom, MeetingWatch, parseMeetingFile} from '../gemini-web/meeting-watch.js';
import type {AgentRegistration} from '../types/messages.js';

const SESSION='7c9caba7-f4d1-499b-9bfd-06a26a1db74a';
const file=(geminiLines:string[])=>[
  '# gemini.md · meeting room',
  'Gemini: add `- [MM-DD HH:MM] Gemini: …` lines to their Log.',
  '## TASK 20261125-0251-wake · status: open',
  `From: user → Claude chat "AgentBridge" (chair, session ${SESSION}) · 02:51`,
  'Split (proposed): Gemini (now): read the file',
  '### Result',
  '- [11-25 02:40] Gemini: not in the Log, not counted',
  '### Log',
  '- [11-25 02:51] Claude: mở họp',
  '```',
  '- [11-25 02:52] Gemini: example inside a code block, not counted',
  '```',
  '~~~',
  '- [11-25 02:52] Gemini: example inside a tilde block, not counted',
  '~~~',
  ...geminiLines,
  '## TASK 20261125-0140-other · status: done',
  'From: user → Codex chat "Optimixer" (chair) · 01:40',
  '### Log',
  '- [11-25 01:50] Gemini: xong việc khác',
].join('\n');
const client=(agentId:string,sessionId:string,projectPath='/x/source',title='AgentBridge'):AgentRegistration=>({agentId,name:agentId,url:'',wsUrl:'',port:0,projectPath,projectName:'',projectType:'',registeredAt:0,entryType:'client',
  card:{} as AgentRegistration['card'],sessionContext:{provider:'claude',sessionId,title}});

let dir='';
afterEach(()=>{if(dir)rmSync(dir,{recursive:true,force:true});dir='';});

describe('gemini.md meeting watch', () => {
  it('reads Gemini Log lines and the chair per TASK, and wakes only the named session', () => {
    const [wake,other]=parseMeetingFile(file(['- [11-25 03:00] Gemini: đã đọc file']));
    expect(wake).toMatchObject({id:'20261125-0251-wake',status:'open',provider:'claude',chair:'AgentBridge',session:SESSION});
    expect(wake.gemini).toHaveLength(1);
    expect(other).toMatchObject({provider:'codex',chair:'Optimixer',session:undefined});
    const geminiChair=parseMeetingFile('## TASK g · status: open\nFrom: user → Gemini task chat "AgentBridge" (acting chair, c_d49651caadc65d24; Claude 561cdda1 resting)\n### Log')[0];
    expect(geminiChair).toMatchObject({geminiChair:true,bossRole:'gemini',geminiSession:'d49651caadc65d24'});
    expect(geminiChair.provider).toBeUndefined();
    expect(parseMeetingFile(`## TASK t · status: open\n### Log\nFrom: user → Claude chat "X" (chair, session ${SESSION})`)[0].provider).toBeUndefined();
    const room=(p:string)=>p.startsWith('/x/')?'/x/gemini.md':undefined;
    const clients=[client('a',SESSION),client('b','11111111-1111-1111-1111-111111111111')];
    expect(chairTarget(clients,'global','/x/gemini.md',wake,room)?.agentId).toBe('a');
    expect(chairTarget(clients,'global','/x/gemini.md',{...wake,session:'22222222-2222-2222-2222-222222222222'},room)).toBeUndefined();
    expect(chairTarget([client('a',SESSION,'/y')],'global','/x/gemini.md',wake,room)).toBeUndefined();
    expect(chairTarget([client('wrong',SESSION,'/x/source','Different title')],'global','/x/gemini.md',wake,room)).toBeUndefined();
    expect(chairTarget([{...client('c',SESSION),sessionContext:undefined}],'global','/x/gemini.md',{id:'t',chair:'AgentBridge'},room)).toBeUndefined();
    // Without the exact session, two same-title chats are ambiguous; transcript authorship is not chair authority.
    const bare={...wake,session:undefined};
    expect(chairTarget(clients,'global','/x/gemini.md',bare,room,a=>a.agentId==='b')).toBeUndefined();
    expect(chairTarget(clients,'global','/x/gemini.md',bare,room,()=>false)).toBeUndefined();

    // A Gemini task participant may hand the TASK to its explicitly named Codex chair.
    const codexSession='01a21190-aac1-7990-a98c-fc443d30fd54';
    const handoffFrom='From: user → Gemini task chat "AgentBridge" (c_d49651caadc65d24) → Codex chair ('+codexSession+')';
    const handoffLog='- [12-01 08:20] ChatGPT: completed review @chair';
    const handoffText=['## TASK handoff · status: open',handoffFrom,'### Log',handoffLog].join('\n');
    const [handoff]=parseMeetingFile(handoffText);
    expect(handoff).toMatchObject({provider:'codex',geminiSession:'d49651caadc65d24',session:codexSession});
    expect(handoff.geminiChair).toBeUndefined();
    expect(handoff.bossRole).toBeUndefined();
    expect(handoff.chair).toBeUndefined();
    expect(handoff.gemini).toHaveLength(1);

    // A resting Claude mention is metadata, not a competing chair declaration.
    const resting=parseMeetingFile([
      '## TASK resting · status: open',
      'From: user → Gemini task chat "AgentBridge" (c_d49651caadc65d24; Claude resting)',
      '### Log',
    ].join('\n'))[0];
    expect(resting).toMatchObject({geminiSession:'d49651caadc65d24'});
    expect(resting.geminiChair).toBeUndefined();
    expect(resting.bossRole).toBeUndefined();
    expect(resting.provider).toBeUndefined();

    // Two explicit chair declarations are ambiguous and cannot produce a routable target.
    const ambiguous=parseMeetingFile([
      '## TASK ambiguous · status: open',
      handoffFrom+' → Claude chair ('+SESSION+')',
      '### Log',
    ].join('\n'))[0];
    expect(ambiguous.provider).toBeUndefined();
    expect(ambiguous.session).toBeUndefined();
    expect(ambiguous.geminiChair).toBeUndefined();

    const malformed=parseMeetingFile([
      '## TASK malformed · status: open',
      'From: user → Gemini task chat "AgentBridge" (c_d49651caadc65d24 → Codex chair ('+codexSession+')',
      '### Log',
    ].join('\n'))[0];
    expect(malformed.provider).toBeUndefined();
    expect(malformed.geminiChair).toBeUndefined();
    expect(malformed.geminiSession).toBe('d49651caadc65d24');

    // The real regression: ChatGPT @chair must persist a wake for the final Codex session.
    dir=mkdtempSync(join(tmpdir(),'meeting-handoff-'));
    const meetingPath=join(dir,'gemini.md'),statePath=join(dir,'state.json');
    let now=Date.now()+60_000;
    const watch=new MeetingWatch(statePath,0,0,()=>now);
    writeFileSync(meetingPath,['## TASK handoff · status: open',handoffFrom,'### Log'].join('\n'));
    watch.scan([meetingPath]);
    writeFileSync(meetingPath,['## TASK handoff · status: open',handoffFrom,'### Log',handoffLog].join('\n'));
    utimesSync(meetingPath,new Date(now),new Date(now-1_000));
    watch.scan([meetingPath]);
    expect(watch.pending()).toHaveLength(1);
    expect(watch.pending()[0]).toMatchObject({provider:'codex',session:codexSession,fresh:1,lines:[handoffLog],chatgptCompletion:true});
  });

  it('wakes once per settled Gemini write, never for the baseline, and keeps the wake until done', () => {
    dir=mkdtempSync(join(tmpdir(),'meeting-'));const path=join(dir,'gemini.md'),state=join(dir,'state.json');
    let now=Date.now()+60_000;
    const watch=new MeetingWatch(state,30_000,120_000,()=>now);
    writeFileSync(path,file([]));
    watch.scan([path]);
    expect(watch.pending()).toEqual([]);
    // Untagged progress line must NOT wake, and stays pending to ride along with the next wake.
    writeFileSync(path,file(['- [11-25 02:59] Gemini: đang kiểm tra']));
    now+=60_000;utimesSync(path,new Date(now),new Date(now-60_000));
    watch.scan([path]);
    expect(watch.pending()).toEqual([]);
    writeFileSync(path,file(['- [11-25 02:59] Gemini: đang kiểm tra','- [11-25 03:00] Gemini: đã đọc file @Claude']));
    utimesSync(path,new Date(now),new Date(now-5_000));
    watch.scan([path]);
    expect(watch.pending()).toEqual([]);
    now+=30_000;
    watch.scan([path]);watch.scan([path]);
    const [w,...rest]=new MeetingWatch(state,30_000,120_000,()=>now).pending();
    expect(rest).toEqual([]);
    expect(w).toMatchObject({key:'20261125-0251-wake',session:SESSION,fresh:2,lines:['- [11-25 02:59] Gemini: đang kiểm tra','- [11-25 03:00] Gemini: đã đọc file @Claude']});
    watch.done(w);
    expect(new MeetingWatch(state,30_000,120_000,()=>now).pending()).toEqual([]);
    // Gemini's own TASK never inherits the Claude chair of an unrelated TASK.
    writeFileSync(path,file(['- [11-25 02:59] Gemini: đang kiểm tra','- [11-25 03:00] Gemini: đã đọc file @Claude'])+'\n## TASK g-own · status: open\nFrom: user → Gemini chat (c_457f612352b3f7de)\n### Log\n- [11-25 04:00] Gemini: mở việc mới @Claude');
    now+=60_000;utimesSync(path,new Date(now),new Date(now-60_000));watch.scan([path]);
    expect(watch.pending()).toEqual([]);
    // Branch hint rate-limit persists in the same state file (once per 24 h per chat).
    expect(watch.branchHintDue(SESSION)).toBe(true);
    watch.markBranchHint(SESSION);
    expect(new MeetingWatch(state,30_000,120_000,()=>now).branchHintDue(SESSION)).toBe(false);
    now+=86_400_000;
    expect(new MeetingWatch(state,30_000,120_000,()=>now).branchHintDue(SESSION)).toBe(true);
    // A subfolder meets in the nearest real gemini.md above it; a link is never a room; a subproject with its own room keeps it.
    const tmp=realpathSync(tmpdir()),real=realpathSync(dir);
    mkdirSync(join(dir,'source'));symlinkSync(path,join(dir,'source','gemini.md'));mkdirSync(join(dir,'sub'));writeFileSync(join(dir,'sub','gemini.md'),'');
    expect(meetingRoom(join(dir,'source'),tmp)).toBe(join(real,'gemini.md'));
    expect(meetingRoom(join(dir,'sub'),tmp)).toBe(join(real,'sub','gemini.md'));
    expect(meetingRoom(join(dir,'source'),real)).toBeUndefined();
    // A repo in a plain folder meets there; a repo inside another repo never meets in the outer one's room.
    mkdirSync(join(dir,'repo','.git'),{recursive:true});mkdirSync(join(dir,'repo','inner','.git'),{recursive:true});writeFileSync(join(dir,'repo','gemini.md'),'');
    expect(meetingRoom(join(dir,'repo','inner'),tmp)).toBeUndefined();
    rmSync(join(dir,'repo','gemini.md'));
    expect(meetingRoom(join(dir,'repo'),tmp)).toBe(join(real,'gemini.md'));
    // Home itself a repo (dotfiles): ~/dev/inner, a repo, never meets in ~/dev/gemini.md.
    mkdirSync(join(dir,'.git'));mkdirSync(join(dir,'dev','inner','.git'),{recursive:true});writeFileSync(join(dir,'dev','gemini.md'),'');
    expect(meetingRoom(join(dir,'dev','inner'),real)).toBeUndefined();
    expect(meetingRoom('/','/')).toBeUndefined(); // ends at the filesystem root instead of looping
  });
  it('keeps callerless ChatGPT completions separate, accepts only marked first-scan lines, and migrates mixed pending wakes once', () => {
    dir=mkdtempSync(join(tmpdir(),'meeting-chatgpt-wake-'));
    const meetingPath=join(dir,'gemini.md'),statePath=join(dir,'state.json');
    const fakeCodex='01a23dff-1111-4111-8111-111111111111';
    const marker='a'.repeat(64), oldMarker='b'.repeat(64);
    const historical='- [12-04 01:00] ChatGPT (peer): @chair historical baseline';
    const callerless=`- [12-04 01:01] ChatGPT (peer): [wake ${marker}] @chair answer`;
    const direct=`- [12-04 01:02] ChatGPT (peer; direct wake): [wake ${oldMarker}] @chair direct`;
    const baseline=[
      '## TASK t-chatgpt · status: open',
      `From: user → Codex CLI chat "AgentBridge" (chair, session ${fakeCodex})`,
      '### Log',historical,direct,callerless,
    ].join('\n');
    let now=Date.now()+60_000;
    const watch=new MeetingWatch(statePath,0,0,()=>now);
    writeFileSync(meetingPath,baseline);
    watch.scan([meetingPath]);
    expect(watch.pending()).toHaveLength(1);
    expect(watch.pending()[0]).toMatchObject({chatgptCompletion:true,session:fakeCodex,lines:[callerless],event:`chatgpt-${marker}`});

    const freshChatGPT='- [12-04 01:03] ChatGPT (peer): @chair new unmarked completion';
    const freshGemini='- [12-04 01:04] Gemini: @Codex CLI review progress';
    writeFileSync(meetingPath,baseline+'\n'+freshChatGPT+'\n'+freshGemini);
    now+=1_000;utimesSync(meetingPath,new Date(now),new Date(now));
    watch.scan([meetingPath]);
    const pending=watch.pending();
    expect(pending.filter(w=>w.chatgptCompletion)).toHaveLength(2);
    expect(pending.find(w=>w.lines?.[0]===freshChatGPT)).toMatchObject({chatgptCompletion:true,session:fakeCodex});
    const geminiWake=pending.find(w=>w.lines?.[0]===freshGemini);
    expect(geminiWake?.chatgptCompletion).toBeUndefined();
    expect(geminiWake?.session).toBe(fakeCodex);

    const mixedState=join(dir,'mixed-state.json');
    const since=123456789;
    const mixed={
      files:{},
      branchHints:{},
      pending:[{
        event:'legacy-event',file:meetingPath,key:'t-chatgpt',id:'t-chatgpt',status:'open',provider:'codex',
        bossRole:'codex-cli',codexTwin:'cli',session:fakeCodex,fresh:2,lines:[freshGemini,freshChatGPT],since,
      }],
    };
    writeFileSync(mixedState,JSON.stringify(mixed));
    const migrated=new MeetingWatch(mixedState,0,0,()=>now);
    const split=migrated.pending();
    expect(split).toHaveLength(2);
    const geminiSplit=split.find(w=>w.event==='legacy-event:gemini');
    expect(geminiSplit?.lines).toEqual([freshGemini]);
    expect(geminiSplit?.since).toBe(since);
    expect(geminiSplit?.chatgptCompletion).toBeUndefined();
    const chatgptWake=split.find(w=>w.event==='legacy-event:chatgpt')!;
    expect(chatgptWake).toMatchObject({lines:[freshChatGPT],since,chatgptCompletion:true});
    expect(migrated.patchPending(chatgptWake.event,{heldNotified:true},'heldNotified')).toBe(true);
    expect(migrated.patchPending(chatgptWake.event,{heldNotified:true},'heldNotified')).toBe(false);
    expect(migrated.patchPending('missing-event',{heldLogged:true},'heldLogged')).toBe(false);
    const persisted=JSON.parse(readFileSync(mixedState,'utf8'));
    expect(persisted.pending.find((w:{event:string})=>w.event===chatgptWake.event)).toMatchObject({since,heldNotified:true});
  });


});
