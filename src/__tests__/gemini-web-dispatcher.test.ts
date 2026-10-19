import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {it,expect} from 'vitest';
import {DeliveryJournal,codexQueue} from '../gemini-web/dispatcher.js';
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
