import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import type {Command} from 'commander';
import {registerGptCommand} from './gpt.js';
import {pollChatGPT, type ChatGPTPoll} from '../../client/chatgpt-ask.js';
import {appendLog} from '../../gemini-web/meeting-file.js';
import {CALL_TARGETS, cliCaller, dispatchBatchCall, dispatchCall, type BatchCallItem} from '../../gemini-web/company-call.js';
import {companyRuntime} from '../../gemini-web/company-roster.js';
import {requestTaskChairWake} from '../../gemini-web/gemini-web-wake.js';
import {runPrPipeline} from '../../pipeline/pr-coordinator.js';

interface BatchManifest {
  batchId: string;
  task: string;
  meetingFile: string;
  registryUrl: string;
  items: Array<{thread: string; conversationId: string; messageId: string}>;
}

export function registerCallCommand(program: Command): void {
  const call = program.command('call').description('Call a company chat');
  registerGptCommand(call, true);
  call.command('batch <jsonFile>')
    .description('Fan out a JSON manifest; optionally run the persistent GitHub PR pipeline')
    .option('--task <id>', 'Meeting TASK id to log one consolidated summary when all finish')
    .option('--file <path>', 'Explicit gemini.md path')
    .option('--registry-url <url>', 'Registry URL', 'http://localhost:4999')
    .option('--pipeline <path>', 'Run the persistent PR coordinator with a local config JSON')
    .action(async (jsonFile: string, opts: {task?: string; file?: string; registryUrl: string; pipeline?: string}) => {
      try {
        const items = JSON.parse(readFileSync(jsonFile, 'utf8')) as BatchCallItem[];
        const caller = (() => { try { return cliCaller(); } catch { return {author: 'Gemini', caller: 'cli-batch'}; } })();
        const context = {
          ...caller, project: process.cwd(), identity: process.env.AGENT_BRIDGE_IDENTITY ?? 'global', registryUrl: opts.registryUrl,
        };
        if (opts.pipeline) {
          if (!opts.task?.trim()) throw new Error('--task <id> is required with --pipeline');
          const result = await runPrPipeline({items, task: opts.task, file: opts.file, pipelinePath: opts.pipeline}, context);
          console.log(JSON.stringify({summary: result.summary, summaryPath: result.summaryPath, resumed: result.resumed}, null, 2));
          if (result.summary.state === 'STUCK') process.exitCode = 1;
          return;
        }
        const result = await dispatchBatchCall(items, {task: opts.task, file: opts.file}, context);
        console.log(JSON.stringify(result.dispatched, null, 2));
        if (result.dispatched.some(d => d.isError)) process.exitCode = 1;
      } catch (err) {console.error('oab call batch: ' + (err instanceof Error ? err.message : String(err))); process.exitCode = 1;}
    });
  call.command('batch-wait <manifestFile>')
    .description('Internal single waiter for a batch: consolidates all replies into 1 summary file and wakes @chair ONCE')
    .option('--timeout-min <minutes>', 'Maximum minutes to wait for whole batch', '50')
    .action(async (manifestFile: string, opts: {timeoutMin: string}) => {
      try {
        const m = JSON.parse(readFileSync(manifestFile, 'utf8')) as BatchManifest;
        const deadline = Date.now() + Math.max(1, Number(opts.timeoutMin) || 50) * 60_000;
        const results = new Map<string, ChatGPTPoll>();
        while (results.size < m.items.length && Date.now() < deadline) {
          const remaining = m.items.filter(item => !results.has(item.messageId));
          const polled = await Promise.all(
            remaining.map(async item => ({
              item,
              poll: await pollChatGPT(m.registryUrl, {conversationId: item.conversationId, messageId: item.messageId}),
            })),
          );
          for (const {item, poll} of polled) {
            if (poll.state !== 'pending') results.set(item.messageId, poll);
          }
          if (results.size < m.items.length && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 2_000));
          }
        }
        const outDir = join(dirname(m.meetingFile), 'runtime', 'chatgpt-answers');
        mkdirSync(outDir, {recursive: true, mode: 0o700});
        const summaryPath = join(outDir, `${m.batchId}-summary.md`);
        let ok = 0, failed = 0, pending = 0;
        const sections: string[] = [`# Batch Summary: ${m.batchId}`, ''];
        for (const item of m.items) {
          const r = results.get(item.messageId);
          if (r?.state === 'answered') {
            ok++;
            sections.push(`## ${item.thread} (${item.conversationId}) — OK`, '', r.reply.trim(), '');
          } else if (r?.state === 'failed') {
            failed++;
            sections.push(`## ${item.thread} (${item.conversationId}) — FAILED`, '', `Error: ${r.error}`, '');
          } else {
            pending++;
            sections.push(`## ${item.thread} (${item.conversationId}) — STILL PENDING`, '', `messageId: ${item.messageId}`, '');
          }
        }
        writeFileSync(summaryPath, sections.join('\n') + '\n', {mode: 0o600});
        appendLog(
          m.meetingFile,
          m.task,
          'ChatGPT (batch)',
          `@chair batch done (${ok}/${m.items.length} ok, ${failed} failed, ${pending} pending; full summary: ${summaryPath})` +
            [...new Set([...results.values()].flatMap(r => r.state === 'failed' ? [r.error] : []))].map(e => `; ${e}`).join(''),
        );
        try {
          requestTaskChairWake(companyRuntime(), m.meetingFile, m.task);
        } catch { /* best-effort immediate wake */ }
      } catch (err) {
        console.error('oab call batch-wait: ' + (err instanceof Error ? err.message : String(err)));
        process.exitCode = 1;
      }
    });
  for (const target of Object.keys(CALL_TARGETS).filter(target => target !== 'chatgpt')) {
    call.command(target + ' <msg>')
      .description('Call ' + target)
      .option('--task <id>', 'Meeting TASK id (default: company-desk)')
      .option('--file <path>', 'Explicit gemini.md path')
      .option('--registry-url <url>', 'Registry URL', 'http://localhost:4999')
      .action(async (msg: string, opts: {task?: string; file?: string; registryUrl: string}) => {
        try {
          const result = await dispatchCall(target, {prompt: msg, task: opts.task, file: opts.file}, {
            ...cliCaller(), project: process.cwd(), identity: process.env.AGENT_BRIDGE_IDENTITY ?? 'global', registryUrl: opts.registryUrl,
          });
          console.log(result.text);
        } catch (err) {console.error('oab call ' + target + ': ' + (err instanceof Error ? err.message : String(err))); process.exitCode = 1;}
      });
  }
}
