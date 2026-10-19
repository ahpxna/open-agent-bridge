import type {Command} from 'commander';
import {readFileSync} from 'node:fs';
import {claudeRepoRunner, claudeRunner, codexRunner, createGateway} from '../../agent-gateway/gateway.js';
import {RepoSessions, ReviewSessions} from '../../agent-gateway/repo-sessions.js';

export function registerAgentGatewayCommand(program: Command): void {
  program.command('agent-gateway')
    .description('Local OpenAI-compatible endpoint backed by your logged-in Claude and Codex CLIs (models: claude, codex, claude:<model>, codex:<model>)')
    .option('--port <port>', 'Port on 127.0.0.1', '4997')
    .option('--claude-binary <path>', 'Claude Code CLI', 'claude')
    .option('--codex-binary <path>', 'Codex CLI', 'codex')
    .option('--token-env <name>', 'Env var holding a bearer token clients must send (optional)', 'AGENT_GATEWAY_TOKEN')
    .option('--token-file <path>', 'File holding the bearer token (preferred over the env var)')
    .option('--max-concurrent <n>', 'Concurrent runs per agent', '2')
    .option('--timeout-sec <n>', 'Per-request timeout', '300')
    .action(o => {
      const repos = new RepoSessions();
      const server = createGateway({
        runners: {claude: claudeRunner(o.claudeBinary), codex: codexRunner(o.codexBinary), repo: claudeRepoRunner(o.claudeBinary, new ReviewSessions())},
        repos, agentTimeoutMs: {repo: 600_000, gemini: 900_000},
        token: (o.tokenFile ? readFileSync(o.tokenFile, 'utf8').trim() : process.env[o.tokenEnv]) || undefined,
        maxConcurrent: Number(o.maxConcurrent), timeoutMs: Number(o.timeoutSec) * 1000,
      });
      server.listen(Number(o.port), '127.0.0.1', () => console.error(`[agent-gateway] listening on http://127.0.0.1:${o.port}/v1 (claude, codex)`));
      const stop = () => server.close(() => process.exit(0));
      process.on('SIGINT', stop); process.on('SIGTERM', stop);
    });
}
