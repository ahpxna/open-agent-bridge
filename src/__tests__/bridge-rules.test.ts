import {mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {rulesNoteForCodex, syncBridgeRules, type RulesPlaces} from '../shared/bridge-rules.js';

let root:string,p:RulesPlaces;
const T=Date.parse('2026-01-02T00:00:00Z'),MIN=60_000,RULES='## Rules\n- Use tool A. Keep logs short.\n- Ask first.';
const host=(own:string,block:string)=>`# Mine\n${own}\n<!-- argon-team:managed:start -->\n${block}\n<!-- argon-team:managed:end -->\n`;
const put=(path:string,text:string,at:number)=>{writeFileSync(path,text);utimesSync(path,at/1000,at/1000);};
const notes=()=>readFileSync(join(p.runtime,'hook-notes/chat-1'),'utf8');
beforeEach(()=>{
  root=mkdtempSync(join(tmpdir(),'rules-'));p={hosts:[join(root,'CLAUDE.md'),join(root,'AGENTS.md')],workflow:join(root,'WORKFLOW.md'),runtime:root};
  mkdirSync(join(root,'hook-status'));writeFileSync(join(root,'hook-status/chat-1'),'');
  put(p.hosts[0],host('claude only',RULES),T-MIN*5);put(p.hosts[1],host('codex only',RULES),T-MIN*5);writeFileSync(p.workflow,`${RULES}\n\n# Skill\n`);
  syncBridgeRules({places:p,now:T});
});
afterEach(()=>rmSync(root,{recursive:true,force:true}));

it('spreads a settled edit of either file to every copy and tells open chats only what changed',()=>{
  expect(syncBridgeRules({places:p,now:T+MIN}).state).toBe('unchanged');
  const next=RULES.replace('Use tool A.','Use tool B.');
  put(p.hosts[1],host('codex only',next),T+MIN);
  expect(syncBridgeRules({places:p,now:T+MIN+1000}).state).toBe('waiting');
  expect(syncBridgeRules({places:p,now:T+3*MIN})).toMatchObject({state:'published',chats:1,updated:[p.hosts[0],p.workflow]});
  expect(readFileSync(p.hosts[0],'utf8')).toBe(host('claude only',next));expect(readFileSync(p.workflow,'utf8')).toBe(`${next}\n\n# Skill\n`);
  expect(notes()).toContain('Use tool B.');expect(notes()).toContain('No longer: - Use tool A.');expect(notes()).not.toContain('Ask first');
  const chat=(at:number)=>{const h=at.toString(16).padStart(12,'0');return `${h.slice(0,8)}-${h.slice(8)}-7000-8000-000000000000`;};
  expect(rulesNoteForCodex(chat(T),p)).toContain('Use tool B.');expect(rulesNoteForCodex(chat(T),p)).toBeNull();
  expect(rulesNoteForCodex(chat(T+4*MIN),p)).toBeNull();
});
it('changes nothing when copies were edited differently or most rules vanished',()=>{
  put(p.hosts[0],host('claude only','## Rules'),T);
  expect(syncBridgeRules({places:p,now:T+5*MIN}).state).toBe('conflict');
  put(p.hosts[0],host('claude only',RULES+' X.'),T);put(p.hosts[1],host('codex only',RULES+' Y.'),T);
  expect(syncBridgeRules({places:p,now:T+5*MIN,force:true}).state).toBe('conflict');
  expect(readFileSync(p.hosts[1],'utf8')).toContain('Y.');
});
