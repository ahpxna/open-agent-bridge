import type {NativeWorkflow} from './native-workflow.js';
import type {GeminiWebStore} from './store.js';
import type {AgentRegistration} from '../types/messages.js';

/**
 * Full ids pass through unchanged. A short form "<plan|argon|change>-<8+ hex>" resolves to the
 * one id this chat may see that starts with it; no match leaves it as is (the caller's normal
 * not-found error), more than one is refused.
 */
export function resolveId(id:string,all:()=>Iterable<string>,visible:(id:string)=>boolean=()=>true):string {
  if(!/^(plan|argon|change)-[0-9a-f]{8,63}$/i.test(id))return id;
  const prefix=id.toLowerCase(),hits=[...new Set([...all()].filter(v=>v.startsWith(prefix)))].filter(visible);
  if(hits.length>1)throw Error(`Ambiguous id prefix ${id} (${hits.length} matches); use the full id`);
  return hits[0]??id;
}
/** A job this chat may address: it owns the job, or it may see the job's native plan. */
export function jobVisible(store:GeminiWebStore,native:NativeWorkflow,agent:AgentRegistration,id:string):boolean {
  const job=store.get(id);if(!job)return false;
  if(job.message.fromAgentId===agent.agentId&&(job.message.identity??'global')===(agent.identity??'global'))return true;
  const planId=job.message.meta?.nativePlanId;if(typeof planId!=='string')return false;
  try{native.plan(planId,agent);return true;}catch{return false;}
}
