import {readFileSync} from 'node:fs';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {CHATGPT_MAX_PROMPT, waitChatGPT} from '../client/chatgpt-ask.js';
import {callTargetNames, dispatchBatchCall, dispatchCall, gptResult, type CallContext} from '../gemini-web/company-call.js';

export function registerCompanyTools(server: McpServer, context: (file: string | undefined, chat: string | undefined, meta: Record<string, unknown> | undefined) => CallContext | Promise<CallContext>, registryUrl: string) {
  server.registerTool('bridge_call', {
    description: 'Call a company chat; bosses log to a TASK or the standing company desk, GPT returns quickly with conversationId & messageId.',
    inputSchema: {to: z.enum(callTargetNames), prompt: z.string().min(1).max(CHATGPT_MAX_PROMPT),
      task: z.string().min(1).max(200).optional(), thread: z.string().min(1).max(80).optional(),
      chatUrl: z.string().max(256).optional(), file: z.string().min(1).max(1024).optional(), chat: z.string().max(64).optional(),
      waitSec: z.number().min(0).max(15).optional()},
    annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: true},
  }, async ({to, chat, ...input}, extra) => {
    try {
      const result = await dispatchCall(to, input, await context(input.file, chat, extra._meta));
      return {content: [{type: 'text' as const, text: result.text}], ...(result.isError ? {isError: true} : {})};
    } catch (error) {return {isError: true, content: [{type: 'text' as const, text: error instanceof Error ? error.message : String(error)}]};}
  });
  server.registerTool('bridge_batch', {
    description: 'Fan out multiple tasks in one call (pass inline items OR manifestFile path to a JSON array of {thread, prompt, to?, chatUrl?}); works from ANY project without touching ~/AgentBridge or network.',
    inputSchema: {
      items: z.array(z.object({
        to: z.enum(callTargetNames).optional(),
        thread: z.string().min(1).max(80),
        prompt: z.string().min(1).max(CHATGPT_MAX_PROMPT),
        chatUrl: z.string().max(256).optional(),
      })).min(1).max(50).optional(),
      manifestFile: z.string().min(1).max(1024).optional(),
      task: z.string().min(1).max(200).optional(),
      file: z.string().min(1).max(1024).optional(),
      chat: z.string().max(64).optional(),
    },
    annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: true},
  }, async ({items, manifestFile, task, file, chat}, extra) => {
    try {
      let list = items;
      if (!list && manifestFile) {
        const raw = JSON.parse(readFileSync(manifestFile, 'utf8'));
        list = Array.isArray(raw) ? raw : raw.items;
      }
      if (!list || list.length === 0) throw new Error('Provide non-empty items array or manifestFile');
      const result = await dispatchBatchCall(list, {task, file}, await context(file, chat, extra._meta));
      return {content: [{type: 'text' as const, text: JSON.stringify(result.dispatched)}]};
    } catch (error) {return {isError: true, content: [{type: 'text' as const, text: error instanceof Error ? error.message : String(error)}]};}
  });
  server.registerTool('bridge_wait', {description: 'Wait up to timeoutSec (default 15, max 20) for GPT.',
    inputSchema: {conversationId: z.string().min(1).max(200), messageId: z.string().min(1).max(100), timeoutSec: z.number().min(1).max(20).optional()},
    annotations: {readOnlyHint: true, openWorldHint: false}},
  async ({conversationId, messageId, timeoutSec}) => {
    const ids = {conversationId, messageId};
    return {content: [{type: 'text' as const, text: gptResult(await waitChatGPT(registryUrl, ids, Math.round((timeoutSec ?? 15) * 1000)), ids).text}]};
  });
}
