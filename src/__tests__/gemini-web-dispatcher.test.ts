import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {it,expect} from 'vitest';
import {DeliveryJournal,codexQueue,codexResetAt} from '../gemini-web/dispatcher.js';
import {CODEX_MAX_OUTAGE_MS} from '../gemini-web/codex-quota.js';
it('does not requeue a possibly delivered wake after failure/restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'oab-dispatch-'));const file=join(dir,'state.sqlite');let j=new DeliveryJournal(file);let calls=0;
 try{
  await expect(j.once('one',async()=>{calls++;throw Error('connection lost after write');})).rejects.toThrow();
  j.close();j=new DeliveryJournal(file);expect(await j.once('one',async()=>{calls++;})).toBe(false);expect(calls).toBe(1);
  expect(j.list()).toMatchObject([{id:'one',state:'uncertain'}]);
 }finally{j.close();rmSync(dir,{recursive:true,force:true});}
});
it('requires an exact existing thread UUID for the shared receiver',()=>{
 expect(()=>codexQueue('codex','latest')).toThrow();expect(()=>codexQueue('codex','new')).toThrow();
});
it('keeps a Codex quota outage until the reset time Codex names, one more minute when that minute just passed, else 15 minutes',()=>{
 const now=new Date(2026,9,19,14,50).getTime(),at=(h:number,m:number,day=19)=>new Date(2026,9,day,h,m).getTime(),max=now+CODEX_MAX_OUTAGE_MS-120_000;
 expect(codexResetAt('You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at 3:14 PM.',now)).toBe(at(15,15));
 expect(codexResetAt('try again at 15:14',now)).toBe(at(15,15));
 expect(codexResetAt('try again in 2 hours',now)).toBe(now+2*3600_000+60_000);
 expect(codexResetAt('try again in 45 minutes',now)).toBe(now+46*60_000);
 expect(codexResetAt('usage limit reached',now)).toBe(now+900_000);
 expect(codexResetAt('try again at 12:30 AM',at(0,10))).toBe(at(0,31));
 // A time without a date that passed long ago is tomorrow; one that just passed is not.
 expect(codexResetAt('try again at 1:00 PM',now)).toBe(at(13,1,20));
 expect(codexResetAt('try again at 2:45 PM',now)).toBe(now+60_000);
 // Seen 2026-10-21: the record lapsed at 12:43:00, a retry at 12:43:09 was refused with "try again at 12:43 AM",
 // and the window really reopened at 12:43:27. That refusal is worth one more minute, not 15.
 const refusedAt=new Date(2026,9,21,0,43,9).getTime();
 expect(codexResetAt('You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 12:43 AM.',refusedAt)).toBe(refusedAt+60_000);
 expect(codexResetAt('try again at Oct 21st, 2026 12:43 AM',refusedAt)).toBe(refusedAt+60_000);
 // Dated resets, capped just under the store's 8-day quota limit.
 expect(codexResetAt('You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at Oct 20th, 2026 9:00 AM.',now)).toBe(at(9,1,20));
 expect(codexResetAt('or try again at Oct 24th, 2026 11:03 PM.',now)).toBe(at(23,4,24));
 expect(codexResetAt('try again at October 24, 2026 23:03',now)).toBe(at(23,4,24));
 expect(codexResetAt('try again in 3 days',now)).toBe(now+3*86_400_000+60_000);
 expect(codexResetAt('try again in 20 days',now)).toBe(max);
 expect(codexResetAt('try again at Oct 18th, 2026 1:00 PM',now)).toBe(now+900_000);
 expect(codexResetAt('try again at Foo 24th, 2026 1:00 PM',now)).toBe(now+900_000);
});
