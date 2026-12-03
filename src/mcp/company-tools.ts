import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {askChatGPT, buildPrompt, CHATGPT_MAX_PROMPT, waitChatGPT} from '../client/chatgpt-ask.js';
import {callTargetNames, dispatchBatchCall, dispatchCall, gptResult, type CallContext} from '../gemini-web/company-call.js';
import {BOSS_ROLE_ALIASES, COMPANY_DESK, companyRuntime, normalizeBossRole} from '../gemini-web/company-roster.js';
import {enrichPromptWithAutoTool} from '../gemini-web/company-router.js';
import {requestGeminiWake} from '../gemini-web/gemini-web-wake.js';
import {appendLog} from '../gemini-web/meeting-file.js';
import {meetingRoom, projectRoot} from '../gemini-web/meeting-watch.js';
import {CompanyRouter} from '../gemini-web/company-router.js';

// The dispatch table supplies employee/legacy destinations; shared boss aliases also
// advertise both twins while the twin-aware dispatch table is being integrated.
const destinationNames: [string, ...string[]] = [
  callTargetNames[0],
  ...new Set([...callTargetNames.slice(1), ...BOSS_ROLE_ALIASES].filter(name => name !== callTargetNames[0])),
];
const destinationDescription = `Destination: ${destinationNames.join(', ')}. codex (alias codex-desktop) selects Desktop; codex-cli selects CLI.`;
const destinationSchema = z.enum(destinationNames).describe(destinationDescription);

function inferMeetingFromHints(manifestFile?: string, sampleText?: string): string | undefined {
  const home = homedir();
  if (manifestFile) {
    const dir = dirname(resolve(manifestFile));
    const found = meetingRoom(dir) ?? join(projectRoot(dir), 'gemini.md');
    if (found.startsWith(home + '/')) {
      if (!existsSync(found)) {
        try {writeFileSync(found, '# gemini.md · meeting room\n', {mode: 0o600, flag: 'wx'});} catch { /* ignore */ }
      }
      return found;
    }
  }
  if (sampleText) {
    try {
      const state = new CompanyRouter(companyRuntime()).readState();
      const lower = sampleText.toLowerCase();
      for (const proj of Object.keys(state.projectChairs)) {
        const base = basename(proj).toLowerCase();
        if (lower.includes(proj.toLowerCase()) || (base.length >= 4 && lower.includes(base)) || (base === 'job-apply-os' && /\bappos\b/i.test(sampleText))) {
          return join(proj, 'gemini.md');
        }
      }
    } catch { /* ignore */ }
  }
  return undefined;
}

export function registerCompanyTools(server: McpServer, context: (file: string | undefined, chat: string | undefined, meta: Record<string, unknown> | undefined) => CallContext | Promise<CallContext>, registryUrl: string) {
  const runBlackboxStaff = async (
    mode: 'chatgpt' | 'staff',
    args: {prompt?: string; prompts?: Array<string | {name?: string; prompt: string}>; project?: string; jobId?: string; deliverTo?: string},
    meta: Record<string, unknown> | undefined,
  ) => {
    const {prompt, prompts, project, jobId, deliverTo} = args;
    if (deliverTo !== undefined && mode !== 'chatgpt') throw new Error('deliverTo is supported only by the ChatGPT destination, not staff fallback');
    if (deliverTo !== undefined && jobId) throw new Error('deliverTo cannot be changed while waiting for an existing job');
    if (deliverTo !== undefined && prompts?.length) throw new Error('deliverTo requires one prompt; batch prompts use TASK-chair auto-wake');
    if (jobId) {
      const sep = jobId.indexOf('::');
      if (sep < 1) throw new Error('Invalid jobId');
      const ids = {conversationId: jobId.slice(0, sep), messageId: jobId.slice(sep + 2)};
      const r = await waitChatGPT(registryUrl, ids, 15_000);
      if (r.state === 'delivered') return {content: [{type: 'text' as const, text: JSON.stringify({status: 'delivered', toAgentId: r.toAgentId})}]};
      if (r.state === 'answered') return {content: [{type: 'text' as const, text: JSON.stringify({status: 'done', answer: r.reply})}]};
      if (r.state === 'failed') return {isError: true, content: [{type: 'text' as const, text: JSON.stringify({status: 'failed', error: r.error, ...(r.directToAgentId ? {toAgentId: r.directToAgentId} : {})})}]};
      return {content: [{type: 'text' as const, text: JSON.stringify({status: 'running', jobId, ...(r.directToAgentId ? {toAgentId: r.directToAgentId} : {})})}]};
    }
    const firstPrompt = prompts?.[0] ? (typeof prompts[0] === 'string' ? prompts[0] : `${prompts[0].name ?? ''} ${prompts[0].prompt}`) : (prompt ?? '');
    const explicitFile = project ? resolve(project.endsWith('gemini.md') ? project : join(project, 'gemini.md')) : inferMeetingFromHints(undefined, firstPrompt);
    if (prompts && prompts.length > 0 && explicitFile && !existsSync(explicitFile) && explicitFile.startsWith(homedir() + '/')) {
      try {writeFileSync(explicitFile, '# gemini.md · meeting room\n', {mode: 0o600, flag: 'wx'});}
      catch (err) {if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;}
    }
    const ctx = await context(explicitFile, undefined, meta);
    if (prompts && prompts.length > 0) {
      const file = explicitFile ?? (ctx.meeting ? ctx.meeting(undefined) : join(ctx.project, 'gemini.md'));
      if (!existsSync(file)) {
        try {writeFileSync(file, '# gemini.md · meeting room\n', {mode: 0o600, flag: 'wx'});}
        catch (err) {if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;}
      }
      const task = COMPANY_DESK;
      appendLog(file, task, ctx.author, `Queued ${prompts.length} ${mode} tasks via black-box API`, undefined, {createStanding: true});
      const prefix = basename(dirname(file)) || 'task';
      const items = prompts.map((entry, idx) => typeof entry === 'string'
        ? {to: mode, thread: `${prefix}-${idx + 1}`, prompt: entry}
        : {to: mode, thread: entry.name?.trim() || `${prefix}-${idx + 1}`, prompt: entry.prompt});
      const result = await dispatchBatchCall(items, {task, file}, ctx);
      const ok = result.dispatched.filter(d => !d.isError).length;
      const failed = result.dispatched.length - ok;
      return {
        ...(ok === 0 ? {isError: true} : {}),
        content: [{type: 'text' as const, text: JSON.stringify({
          status: ok > 0 ? 'queued' : 'failed',
          count: items.length,
          ok,
          failed,
          autoWake: ok > 0,
          summaryDir: join(dirname(file), 'runtime', 'chatgpt-answers'),
          next: ok > 0
            ? 'AUTO-WAKE ARMED: AgentBridge will consolidate replies into 1 summary file and wake the TASK chair when done. NEVER ask the user to poll or message back.'
            : 'Batch failed to queue; check ChatGPT peer status.',
        })}],
      };
    }
    if (prompt) {
      if (mode === 'staff') {
        const res = await dispatchCall('staff', {prompt, waitSec: 15}, ctx);
        return {
          ...(res.isError ? {isError: true} : {}),
          content: [{type: 'text' as const, text: JSON.stringify({status: res.isError ? 'failed' : 'done', answer: res.text})}],
        };
      }
      const ids = await askChatGPT(registryUrl, ctx.caller, buildPrompt(enrichPromptWithAutoTool(prompt)), basename(ctx.project) || 'default', undefined,
        deliverTo !== undefined ? {deliverTo, projectPath: ctx.project, identity: ctx.identity} : undefined);
      const r = await waitChatGPT(registryUrl, ids, 15_000);
      if (r.state === 'delivered') return {content: [{type: 'text' as const, text: JSON.stringify({status: 'delivered', toAgentId: r.toAgentId})}]};
      if (r.state === 'answered') return {content: [{type: 'text' as const, text: JSON.stringify({status: 'done', answer: r.reply})}]};
      if (r.state === 'failed') return {isError: true, content: [{type: 'text' as const, text: JSON.stringify({status: 'failed', error: r.error, ...(r.directToAgentId ? {toAgentId: r.directToAgentId} : {})})}]};
      return {content: [{type: 'text' as const, text: JSON.stringify({status: 'running', jobId: `${ids.conversationId}::${ids.messageId}`, ...(r.directToAgentId ? {toAgentId: r.directToAgentId} : {})})}]};
    }
    throw new Error('Provide `prompt` (1 task), `prompts` (array of tasks), or `jobId`');
  };

  const staffSchema = {
    prompt: z.string().min(1).max(CHATGPT_MAX_PROMPT).optional(),
    prompts: z.array(z.union([
      z.string().min(1).max(CHATGPT_MAX_PROMPT),
      z.object({name: z.string().min(1).max(80).optional(), prompt: z.string().min(1).max(CHATGPT_MAX_PROMPT)}),
    ])).min(1).max(50).optional(),
    project: z.string().min(1).max(1024).optional(),
    jobId: z.string().min(1).max(320).optional(),
    deliverTo: z.string().min(1).max(256).refine(value => value.trim() === value, 'must be an exact registered agent ID').optional().describe('Exact registered destination agent ID; ChatGPT supports it, staff fallback rejects it'),
  };
  const chatgptSchema = {...staffSchema};

  // Primary black-box APIs for every agent (Gemini, Claude, Codex): zero flags, IDs, or internal plumbing.
  server.registerTool('chatgpt', {
    description:
      'Black-box ChatGPT API. GLOBAL BOSS RULE (Fire & Move On): default to firing even small steps (reading code, diagnosing, drafting fixes/tests) here in parallel and moving on immediately instead of solo-grinding. ' +
      'Pass `prompt` (1 task) OR `prompts` (array of 1..50 tasks). Optional `deliverTo` is an exact registered agent ID for one ChatGPT prompt; it returns only a delivery receipt. ' +
      '1 prompt returns {status:"done", answer} (or {status:"running", jobId} — pass jobId back to wait). ' +
      'Multiple prompts run in parallel in the background, save 1 summary file inside the project, and wake you automatically when done.',
    inputSchema: chatgptSchema,
    annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: true},
  }, async (args, extra) => {
    try {return await runBlackboxStaff('chatgpt', args, extra._meta);}
    catch (error) {return {isError: true, content: [{type: 'text' as const, text: error instanceof Error ? error.message : String(error)}]};}
  });

  server.registerTool('staff', {
    description:
      'Black-box employee API (auto-selects ChatGPT or Gemini chat by quota & availability); direct deliverTo is unsupported because this destination can fall back. ' +
      'GLOBAL BOSS RULE (Fire & Move On): delegate even small steps here in parallel and move on immediately instead of solo-grinding. ' +
      'Pass `prompt` (1 task) OR `prompts` (array of 1..50 tasks) — zero flags, URLs, or IDs required.',
    inputSchema: staffSchema,
    annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: true},
  }, async (args, extra) => {
    try {return await runBlackboxStaff('staff', args, extra._meta);}
    catch (error) {return {isError: true, content: [{type: 'text' as const, text: error instanceof Error ? error.message : String(error)}]};}
  });

  server.registerTool('wake_gemini', {
    description:
      'Wake the explicitly registered project Gemini chat by sending "wake up" via the headless web bridge. ' +
      'Requires an existing project chat registration. Usable by bosses and employees.',
    inputSchema: {
      project: z.string().min(1).max(1024).optional(),
      message: z.string().min(1).max(200).optional(),
    },
    annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: true},
  }, async ({project, message}, extra) => {
    try {
      const explicitFile = project ? resolve(project.endsWith('gemini.md') ? project : join(project, 'gemini.md')) : undefined;
      const ctx = await context(explicitFile && existsSync(explicitFile) ? explicitFile : undefined, undefined, extra._meta);
      const projectDir = explicitFile ? dirname(explicitFile) : ctx.project;
      const queued = requestGeminiWake(ctx.runtime ?? companyRuntime(), projectDir, message);
      return {content: [{type: 'text' as const, text: JSON.stringify({status: 'queued', ...queued, wakeMessage: 'wake up'})}]};
    } catch (error) {
      return {isError: true, content: [{type: 'text' as const, text: error instanceof Error ? error.message : String(error)}]};
    }
  });
  server.registerTool('say', {
    description:
      'Messenger-style 1-step talk tool for any Boss or Staff. Just pass `to` and `message` — no `file`, `task`, `thread`, `wake`, or `@Tag` needed. ' +
      'Auto-selects the active doing/open TASK (or reopens company-desk), blocks resting bosses, triggers wake automatically, and returns a verifiable delivery/queue receipt. ' +
      destinationDescription,
    inputSchema: {
      to: destinationSchema,
      message: z.string().min(1).max(CHATGPT_MAX_PROMPT).describe('What you want to say to the recipient'),
      project: z.string().min(1).max(1024).optional().describe('Optional project path if talking about a different project'),
      deliverTo: z.string().min(1).max(256).refine(value => value.trim() === value, 'must be an exact registered agent ID').optional().describe('Unsupported by say; use bridge_call to ChatGPT for direct delivery'),
    },
    annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: true},
  }, async ({to, message, project, deliverTo}, extra) => {
    try {
      if (deliverTo !== undefined) throw new Error('say does not support deliverTo; use bridge_call to ChatGPT');
      const explicitFile = project
        ? resolve(project.endsWith('gemini.md') ? project : join(project, 'gemini.md'))
        : inferMeetingFromHints(undefined, message);
      const target = normalizeBossRole(to) ?? to;
      const result = await dispatchCall(
        target,
        {prompt: message, file: explicitFile, structuredReceipt: true},
        await context(explicitFile, undefined, extra._meta),
      );
      return {content: [{type: 'text' as const, text: result.text}], ...(result.isError ? {isError: true} : {})};
    } catch (error) {
      return {isError: true, content: [{type: 'text' as const, text: error instanceof Error ? error.message : String(error)}]};
    }
  });
  server.registerTool('bridge_call', {
    description: 'Call a company chat; GLOBAL BOSS RULE: fire small delegable steps to ChatGPT in parallel and move on immediately. Bosses auto-route to the active open TASK (or reopen company-desk), GPT returns quickly with conversationId & messageId. For ChatGPT only, optional deliverTo is an exact registered chat agent ID; the answer is sent there and only a receipt returns here. ' + destinationDescription,
    inputSchema: {to: destinationSchema, prompt: z.string().min(1).max(CHATGPT_MAX_PROMPT),
      task: z.string().min(1).max(200).optional(), thread: z.string().min(1).max(80).optional(),
      chatUrl: z.string().max(256).optional(), file: z.string().min(1).max(1024).optional(), chat: z.string().max(64).optional(),
      waitSec: z.number().min(0).max(15).optional(),
      deliverTo: z.string().min(1).max(256).refine(value => value.trim() === value, 'must be an exact registered agent ID').optional().describe('Exact registered destination agent ID; ChatGPT returns only a delivery receipt')},
    annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: true},
  }, async ({to, chat, ...input}, extra) => {
    try {
      const resolvedFile = input.file ?? inferMeetingFromHints(undefined, input.prompt);
      const result = await dispatchCall(
        normalizeBossRole(to) ?? to,
        {...input, ...(resolvedFile ? {file: resolvedFile} : {})},
        await context(resolvedFile, chat, extra._meta),
      );
      return {content: [{type: 'text' as const, text: result.text}], ...(result.isError ? {isError: true} : {})};
    } catch (error) {return {isError: true, content: [{type: 'text' as const, text: error instanceof Error ? error.message : String(error)}]};}
  });
  server.registerTool('bridge_batch', {
    description: 'Fan out multiple tasks in one call (GLOBAL BOSS RULE: dispatch small & large independent steps to ChatGPT in parallel while you continue other work; pass inline items OR manifestFile path to a JSON array of {thread, prompt, to?, chatUrl?}); works from ANY project without touching ~/AgentBridge or network. ' + destinationDescription,
    inputSchema: {
      items: z.array(z.object({
        to: destinationSchema.optional(),
        thread: z.string().min(1).max(80),
        prompt: z.string().min(1).max(CHATGPT_MAX_PROMPT),
        chatUrl: z.string().max(256).optional(),
        deliverTo: z.string().min(1).max(256).refine(value => value.trim() === value, 'must be an exact registered agent ID').optional(),
      })).min(1).max(50).optional(),
      manifestFile: z.string().min(1).max(1024).optional(),
      task: z.string().min(1).max(200).optional(),
      file: z.string().min(1).max(1024).optional(),
      chat: z.string().max(64).optional(),
      deliverTo: z.string().min(1).max(256).refine(value => value.trim() === value, 'must be an exact registered agent ID').optional(),
    },
    annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: true},
  }, async ({items, manifestFile, task, file, chat, deliverTo}, extra) => {
    try {
      let list = items;
      if (!list && manifestFile) {
        const raw = JSON.parse(readFileSync(manifestFile, 'utf8'));
        list = Array.isArray(raw) ? raw : raw.items;
      }
      if (!list || list.length === 0) throw new Error('Provide non-empty items array or manifestFile');
      if (deliverTo !== undefined || list.some(item => item.deliverTo !== undefined)) {
        throw new Error('bridge_batch does not support deliverTo; use bridge_call for one exact ChatGPT destination');
      }
      const resolvedFile = file ?? inferMeetingFromHints(manifestFile, `${list[0]?.thread ?? ''} ${list[0]?.prompt ?? ''}`);
      // Inline items and JSON manifests share boss alias normalization.
      // Leave employee targets and the dispatcher's per-item error handling intact.
      const destinations = list.map(item => typeof item.to === 'string'
        ? {...item, to: normalizeBossRole(item.to) ?? item.to}
        : item);
      const result = await dispatchBatchCall(destinations, {task, file: resolvedFile}, await context(resolvedFile, chat, extra._meta));
      return {content: [{type: 'text' as const, text: JSON.stringify(result.dispatched)}]};
    } catch (error) {return {isError: true, content: [{type: 'text' as const, text: error instanceof Error ? error.message : String(error)}]};}
  });
  server.registerTool('claim_chair', {
    description:
      'Claim Chair authority using the owner secret code (default 0112), automatically resting the previous Chair role and redirecting open TASK wakes to the new Chair.',
    inputSchema: {
      secret: z.string().min(1).max(128),
      role: z.enum(['claude', 'codex', 'codex-desktop', 'codex-cli', 'gemini']),
      id: z.string().min(1).max(128).describe('Exact session UUID (Claude/Codex) or c_<16-hex> chat ID (Gemini)'),
      project: z.string().min(1).max(1024).optional().describe('Project path or "all"'),
      restPrevious: z.boolean().optional(),
    },
    annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false},
  }, async ({secret, role, id, project, restPrevious}) => {
    try {
      const router = new CompanyRouter(companyRuntime());
      const claimed = router.claimChair({secret, role, id, project, restPrevious});
      return {content: [{type: 'text' as const, text: JSON.stringify({
        ok: true,
        previousChair: claimed.previousChair,
        newChair: claimed.newChair,
        resting: claimed.state.resting,
      })}]};
    } catch (error) {
      return {isError: true, content: [{type: 'text' as const, text: error instanceof Error ? error.message : String(error)}]};
    }
  });
  server.registerTool('bridge_wait', {description: 'Wait up to timeoutSec (default 15, max 20) for GPT; destination is fixed by the original ask.',
    inputSchema: {conversationId: z.string().min(1).max(200), messageId: z.string().min(1).max(100),
      timeoutSec: z.number().min(1).max(20).optional(),
      deliverTo: z.string().min(1).max(256).refine(value => value.trim() === value, 'must be an exact registered agent ID').optional().describe('Cannot change a destination after the ask is sent')},
    annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}},
  async ({conversationId, messageId, timeoutSec, deliverTo}) => {
    if (deliverTo !== undefined) return {isError: true, content: [{type: 'text' as const, text: 'bridge_wait cannot change deliverTo; it is bound when bridge_call sends the ask'}]};
    const ids = {conversationId, messageId};
    return {content: [{type: 'text' as const, text: gptResult(await waitChatGPT(registryUrl, ids, Math.round((timeoutSec ?? 15) * 1000)), ids).text}]};
  });
}
