import type {Command} from 'commander';
import {readFileSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {antigravityRunner, claudeRepoRunner, claudeRunner, codexRunner, createGateway} from '../../agent-gateway/gateway.js';
import {findAgyBinary} from '../../gemini-web/antigravity-run.js';
import {geminiRunner} from '../../agent-gateway/gemini-runner.js';
import {screenLocked, uiIdleSec, userIdleSeconds} from '../../gemini-web/native-app.js';
import {tryUiLock} from '../../gemini-web/ui-lock.js';
import {chatgptAppDriver, chatgptRunner, describeMenuBar, describeScreen, loadProfile, probeMenus} from '../../agent-gateway/chatgpt-runner.js';
import {RepoSessions, ReviewSessions} from '../../agent-gateway/repo-sessions.js';
import {tracedDriver, writeEvent} from '../../shared/events.js';
import {codexLiveRateLimits} from '../../gemini-web/codex-quota.js';
import {twinHome} from '../../gemini-web/codex-twins.js';

const DEFAULT_CHATGPT_DRIVER = join(homedir(), 'AgentBridge/bin/ArgonChatGPTDriver.app');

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
    .option('--agy-binary <path>', 'Antigravity CLI (default: OAB_AGY_BINARY, PATH, or the Gemini/Antigravity app copy)')
    .option('--chatgpt-driver <app>', `Enables chatgpt / chatgpt:research through this ArgonChatGPTDriver.app (built by tools/gemini-driver/build-chatgpt.sh, e.g. ${DEFAULT_CHATGPT_DRIVER})`)
    .option('--chatgpt-profile <json>', 'Calibrated ChatGPT screen profile (see chatgpt-inspect)')
    .option('--max-concurrent <n>', 'Concurrent runs per agent', '2')
    .option('--timeout-sec <n>', 'CLI inactivity timeout (progress extends it)', '960')
    .option('--usage-state <path>', 'Durable per-caller five-hour usage ledger', join(homedir(), 'AgentBridge/runtime/gateway-usage.sqlite'))
    .option('--jobos-max-share <fraction>', 'Codex primary quota admission threshold (at most 0.6)', '0.6')
    .option('--jobos-codex-max-calls <n>', 'JobOS call ceiling per Codex account in the rolling window', '20')
    .option('--jobos-codex-window-sec <n>', 'Rolling Codex call window in seconds', '600')
    .option('--jobos-claude-max-calls <n>', 'JobOS call ceiling for the Claude account in the rolling window (one in flight)', '20')
    .option('--jobos-claude-window-sec <n>', 'Rolling Claude call window in seconds', '600')
    .action(o => {
      const repos = new RepoSessions();
      const agy = o.agyBinary ?? findAgyBinary();
      const server = createGateway({
        runners: {claude: claudeRunner(o.claudeBinary), codex: codexRunner(o.codexBinary, {statePath: resolve(o.geminiState)}),
          'codex-cli': codexRunner(o.codexBinary, {twin: 'cli', statePath: resolve(o.geminiState)}), repo: claudeRepoRunner(o.claudeBinary, new ReviewSessions()),
          ...(o.geminiChat && o.geminiFolder ? {gemini: geminiRunner(resolve(o.geminiState), {title: o.geminiChat, folder: resolve(o.geminiFolder), identity: o.geminiIdentity})} : {}),
          ...(agy ? {antigravity: antigravityRunner(agy, {statePath: resolve(o.geminiState)})} : {}),
          // The UI lock lives next to the relay's state so ChatGPT and Gemini automation never overlap.
          ...(o.chatgptDriver ? {chatgpt: chatgptRunner({driver: tracedDriver(chatgptAppDriver(resolve(o.chatgptDriver)), 'chatgpt_driver'), lockDir: dirname(resolve(o.geminiState)), profile: loadProfile(o.chatgptProfile), log: line => {
            const step = /step=(open|model|text|tools|send|answer)\b/.exec(line)?.[1];
            if (step) {
              const diagnostic = line.split('; ax=')[1] ?? 'AX metadata unavailable';
              // Event messages are capped at 500 chars; preserve the compact summary in chunks.
              for (let i = 0; i < Math.min(diagnostic.length, 2000); i += 400)
                writeEvent({component: 'chatgpt_driver', step, event: 'ui_check', outcome: 'error', error_code: 'chatgpt_ui_unrecognized', message: `AX ${Math.floor(i / 400) + 1}: ${diagnostic.slice(i, i + 400)}`});
            }
            try { console.error(line); } catch { /* diagnostics only */ }
          }})} : {})},
        repos, agentTimeoutMs: {repo: 960_000, gemini: 960_000, antigravity: 960_000, chatgpt: 960_000},
        token: (o.tokenFile ? readFileSync(o.tokenFile, 'utf8').trim() : process.env[o.tokenEnv]) || undefined,
        maxConcurrent: Number(o.maxConcurrent), timeoutMs: Number(o.timeoutSec) * 1000,
        callerQuota: {path: resolve(o.usageState), jobosShare: Number(o.jobosMaxShare), codexMaxCalls: Number(o.jobosCodexMaxCalls), codexWindowMs: Number(o.jobosCodexWindowSec) * 1000,
          claudeMaxCalls: Number(o.jobosClaudeMaxCalls), claudeWindowMs: Number(o.jobosClaudeWindowSec) * 1000, live: async account => {
          if (account === 'claude') return null;
          const r = await codexLiveRateLimits(o.codexBinary, 20_000, {home: twinHome(account === 'codex-cli' ? 'cli' : 'desktop')});
          if (!r || r.primary === null || r.primaryResetsAt === null) return null;
          // The primary window is the provider's five-hour quota, including desktop/worker use.
          return {usedPercent: r.allowed === false || r.reached ? 100 : r.primary, resetAt: Math.max(r.primaryResetsAt, (r.secondary ?? 0) >= 100 ? r.secondaryResetsAt ?? 0 : 0)};
        }},
      });
      server.listen(Number(o.port), '127.0.0.1', () => console.error(`[agent-gateway] listening on http://127.0.0.1:${o.port}/v1 (claude, codex, codex-cli${o.geminiChat && o.geminiFolder ? ', gemini' : ''}${agy ? ', antigravity' : ''}${o.chatgptDriver ? ', chatgpt' : ''})`));
      const stop = () => server.close(() => process.exit(0));
      process.on('SIGINT', stop); process.on('SIGTERM', stop);
    });
  program.command('chatgpt-inspect')
    .description('Open a verified Temporary Chat and report what the chatgpt profile recognizes (sends nothing)')
    .option('--driver <app>', 'ArgonChatGPTDriver.app', DEFAULT_CHATGPT_DRIVER)
    .option('--profile <json>', 'Profile to test (default: built-in guesses)')
    .option('--menubar', 'Also list the menu bar items with their check marks and shortcuts (not the Window, Help or recent-items menus)')
    .option('--open-menus', 'Also open the model picker and the tools menu (in the background, then with ChatGPT in front), list what appears, and close them again')
    .option('--controls', 'Also list every button and text box in the verified Temporary Chat')
    .option('--dump <file>', 'Write the Temporary Chat window and menu tree as JSON (mode 600)')
    .action(async o => {
      const d = chatgptAppDriver(resolve(o.driver)), p = loadProfile(o.profile);
      if (await screenLocked()) throw new Error('Unlock the Mac before inspecting ChatGPT');
      if (await userIdleSeconds() < uiIdleSec()) throw new Error('Wait for keyboard and mouse idle before inspecting ChatGPT');
      const release = tryUiLock(join(homedir(), 'AgentBridge/runtime'), 'chatgpt-inspect');
      if (!release) throw new Error('Another bridge automation is using the screen');
      const front = await d.frontApp();
      try {
        if (await screenLocked() || await userIdleSeconds() < uiIdleSec()) throw new Error('Wait for an unlocked, idle Mac before inspecting ChatGPT');
        await d.newTemporary!();
        const nodes = await d.tree(), menus = await d.menus();
        for (const line of describeScreen(nodes, menus, p, {controls: o.controls})) console.log(line);
        if (o.menubar) for (const line of describeMenuBar(menus)) console.log(line);
        if (o.openMenus) for (const line of await probeMenus(d, p)) console.log(line);
        if (o.dump) writeFileSync(resolve(o.dump), JSON.stringify({nodes, menus}, null, 1), {mode: 0o600});
      } finally {
        try { await d.restore(front); } finally { release(); }
      }
    });
}
