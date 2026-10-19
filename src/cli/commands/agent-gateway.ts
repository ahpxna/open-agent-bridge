import type {Command} from 'commander';
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {claudeRepoRunner, claudeRunner, codexRunner, createGateway} from '../../agent-gateway/gateway.js';
import {geminiRunner} from '../../agent-gateway/gemini-runner.js';
import {RepoSessions, ReviewSessions} from '../../agent-gateway/repo-sessions.js';

export function registerAgentGatewayCommand(program: Command): void {
  program.command('agent-gateway')
    .description('Local OpenAI-compatible endpoint backed by Claude/Codex CLIs and an explicitly bound native Gemini chat')
    .option('--port <port>', 'Port on 127.0.0.1', '4997')
    .option('--claude-binary <path>', 'Claude Code CLI', 'claude')
    .option('--codex-binary <path>', 'Codex CLI', 'codex')
    .option('--token-env <name>', 'Env var holding a bearer token clients must send (optional)', 'AGENT_GATEWAY_TOKEN')
    .option('--token-file <path>', 'File holding the bearer token (preferred over the env var)')
    .option('--gemini-chat <title>', 'Exact existing native Task chat title; must match an active native binding')
    .option('--gemini-folder <path>', 'Exact folder of that existing native chat binding')
    .option('--gemini-state <path>', 'SQLite state used by the native Gemini relay', join(homedir(), 'AgentBridge/runtime/gemini-web.sqlite'))
    .option('--gemini-identity <name>', 'Bridge namespace for Gemini availability', 'global')
    .option('--max-concurrent <n>', 'Concurrent runs per agent', '2')
    .option('--timeout-sec <n>', 'Per-request timeout', '300')
    .action(o => {
      const repos = new RepoSessions();
      const server = createGateway({
        runners: {claude: claudeRunner(o.claudeBinary), codex: codexRunner(o.codexBinary), repo: claudeRepoRunner(o.claudeBinary, new ReviewSessions()),
          ...(o.geminiChat && o.geminiFolder ? {gemini: geminiRunner(resolve(o.geminiState), {title: o.geminiChat, folder: resolve(o.geminiFolder), identity: o.geminiIdentity})} : {})},
        repos, agentTimeoutMs: {repo: 600_000, gemini: 900_000},
        token: (o.tokenFile ? readFileSync(o.tokenFile, 'utf8').trim() : process.env[o.tokenEnv]) || undefined,
        maxConcurrent: Number(o.maxConcurrent), timeoutMs: Number(o.timeoutSec) * 1000,
      });
      server.listen(Number(o.port), '127.0.0.1', () => console.error(`[agent-gateway] listening on http://127.0.0.1:${o.port}/v1 (claude, codex${o.geminiChat && o.geminiFolder ? ', gemini' : ''})`));
      const stop = () => server.close(() => process.exit(0));
      process.on('SIGINT', stop); process.on('SIGTERM', stop);
    });
}
