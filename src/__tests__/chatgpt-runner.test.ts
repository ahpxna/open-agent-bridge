import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {afterEach, describe, expect, it} from 'vitest';
import {createGateway, pickAgent, AgentError, type AgentRunner} from '../agent-gateway/gateway.js';
import {chatgptRunner, DEFAULT_PROFILE, describeMenuBar, describeScreen, DriverError, parseProfile, parseReset, probeMenus, type ChatGptDriver} from '../agent-gateway/chatgpt-runner.js';
import {tryUiLock} from '../gemini-web/ui-lock.js';
import {label, type AxNode} from '../gemini-web/native-app.js';

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

interface Model { title: string; limited?: boolean; locked?: boolean }
interface Ui {
  temporary: boolean; model: string; composer: string; sentText?: string; generating: number;
  answer: string[][]; afterBanner?: string;
  loggedOut?: boolean; notRunning?: boolean; noComposer?: boolean; sendBroken?: boolean;
  /** The mode button shows `mode`; real temporary chats hide it, these keep it. */
  mode: string; modeInTemporary?: boolean; noMenuTemporary?: boolean;
  /** What is open: the model menu, its model list, the tools menu or the tools button's tooltip. */
  menu?: 'picker' | 'models' | 'tools' | 'tooltip';
  /** The model list (no item shows which one is selected) and the effort level per model. */
  models: Model[]; effort: string; effortBy?: Record<string, string>;
  /** Selecting a model goes back to the first menu instead of closing it. */
  menuStays?: boolean;
  /** Keyboard focus; `focusJumps` focus requests land in the composer instead. A Return in the composer sends. */
  focus: {role: string; label: string}; focusJumps?: number; returnInComposer?: boolean;
  /** Presses of the picker that find another role at its path first (inspect only). */
  pickerFlips?: number;
  /** The web menus ignore AXPress and AXShowMenu; inspect tests make one of them work. */
  opensBy?: 'press' | 'showMenu';
  /** Tool pills: `tools` come from the tools menu and go with new text; `sticky` ones never go. */
  tools: string[]; sticky?: string[]; sentTools?: string[]; noWebSearch?: boolean;
  /** Text typed from "@": it filters the tools menu, and Tab swaps it for the first entry's pill. */
  mention?: string;
  /** The composer's path changes once it holds text; `overwrite` is the user's own text, typed
   * over the draft while the tools menu was open. */
  composerMoves?: boolean; overwrite?: string;
  /** Set text lands after this many tree reads (a long text); until then reads show the old text. */
  lag?: number; pending?: {text: string; reads: number};
  /** No window Accessibility can see: the app stands where its windows would be; `activate` brings one back when `reopens`. */
  windowless?: boolean; reopens?: boolean;
}
const COMPOSER = {role: 'AXTextArea', label: 'Ask ChatGPT'}, PICKER = {role: 'AXPopUpButton', label: 'Select ChatGPT model'};
const TOOLS = [{title: 'Add photos & files Upload from computer', pill: 'Files'}, {title: 'Web search Find real-time news and info', pill: 'Web search'},
  {title: 'Deep research Get a detailed report', pill: 'Deep research'}, {title: 'Browser Control the in-app browser', pill: 'Browser'}];
/** A synthetic ChatGPT window: the same tree shape the Accessibility helper returns. */
function fakeChatGpt(init: Partial<Ui> = {}) {
  const ui: Ui = {temporary: false, model: 'GPT-5.6 Sol', composer: '', generating: 2, answer: [['Hello ', 'world'], ['Second paragraph']],
    mode: 'ChatGPT', models: [{title: 'GPT-5.6 Sol'}, {title: 'GPT-6'}, {title: 'GPT-6 mini'}], effort: 'High, 3 of 3.', focus: COMPOSER, tools: [], ...init};
  const boxValue = () => [...ui.sticky ?? [], ...ui.tools].map(t => `\n${t}\n`).join('') + ui.composer;
  const calls: string[] = [];
  const openPicker = () => { ui.menu = 'picker'; ui.focus = {role: 'AXMenuItem', label: 'Select model'}; };
  const query = () => ui.mention?.trim().slice(1).toLowerCase() ?? '';
  const toolsShown = () => TOOLS.map((t, i) => ({...t, i}))
    .filter(t => !(ui.noWebSearch && t.pill === 'Web search') && t.title.toLowerCase().replace(/\s/g, '').startsWith(query()));
  const screen = (): AxNode[] => {
    if (ui.notRunning) throw new DriverError('chatgpt-not-running');
    if (ui.windowless) return [{path: '0', role: 'AXApplication', title: 'ChatGPT'}, {path: '0/0', role: 'AXApplication', title: 'ChatGPT'}, {path: '0/2', role: 'AXMenuBar'}];
    if (ui.loggedOut) return [{path: '0', role: 'AXWindow', title: 'ChatGPT'}, {path: '0/0', role: 'AXButton', desc: 'Log in'}];
    const mode = `Switch mode, current mode: ${ui.mode}`;
    const n: AxNode[] = [
      {path: '0', role: 'AXWindow', title: 'ChatGPT'},
      ...(ui.temporary && !ui.modeInTemporary ? [] : [{path: '0/12', role: 'AXPopUpButton', title: mode, desc: mode}]),
      {path: '0/0', role: 'AXButton', desc: 'New chat'},
      {path: '0/1', role: 'AXLink', title: 'Pro tips for interviews'},
      {path: '0/13', role: 'AXLink', title: 'Browser automation notes'},
      {path: '0/2', role: 'AXButton', desc: ui.temporary ? 'Turn off temporary chat' : 'Turn on temporary chat'},
      {path: '0/3', role: 'AXPopUpButton', desc: 'Select ChatGPT model', actions: 'AXShowMenu,AXScrollToVisible'},
      {path: '0/14', role: 'AXButton', desc: 'Add files and more', actions: 'AXShowMenu,AXScrollToVisible'},
    ];
    if (ui.menu === 'picker') n.push({path: '0/4', role: 'AXGroup'}, {path: '0/4/0', role: 'AXMenuItem', title: 'Select model'},
      {path: '0/4/1', role: 'AXGroup', subrole: 'AXApplicationStatus'}, {path: '0/4/1/0', role: 'AXStaticText', value: ui.effortBy?.[ui.model] ?? ui.effort},
      {path: '0/4/2', role: 'AXMenuItem', title: 'Power'});
    if (ui.menu === 'models') {
      n.push({path: '0/4', role: 'AXGroup', title: 'Select ChatGPT model'}, {path: '0/4/0', role: 'AXStaticText', value: 'Locked, opens access options'});
      ui.models.forEach((m, i) => {
        n.push({path: `0/4/${i + 1}`, role: 'AXMenuItem', title: m.title, ...(m.limited ? {enabled: false} : {})});
        if (m.limited) n.push({path: `0/4/${i + 1}/0`, role: 'AXStaticText', value: 'Limit reached. Available again at 5:35 PM'});
        if (m.locked) n.push({path: `0/4/${i + 1}/0`, role: 'AXStaticText', value: 'Locked, opens access options'});
      });
    }
    if (ui.menu === 'tooltip') n.push({path: '0/15', role: 'AXGroup', subrole: 'AXUserInterfaceTooltip', title: 'Add files and more @'});
    if (ui.menu === 'tools') n.push({path: '0/15', role: 'AXGroup'}, ...toolsShown().map(t => ({path: `0/15/${t.i}`, role: 'AXButton', title: t.title})));
    if (ui.sentText !== undefined) {
      n.push({path: '0/5', role: 'AXGroup'}, {path: '0/5/0', role: 'AXStaticText', value: 'You said:'}, {path: '0/5/1', role: 'AXStaticText', value: ui.sentText});
      if (ui.generating > 0) n.push({path: '0/6', role: 'AXButton', desc: 'Stop streaming'});
      else {
        n.push({path: '0/7', role: 'AXGroup'}, {path: '0/7/0', role: 'AXStaticText', value: 'ChatGPT said:'});
        ui.answer.forEach((para, i) => para.forEach((t, j) => n.push({path: `0/7/${i + 1}/${j}`, role: 'AXStaticText', value: t})));
        if (ui.afterBanner) n.push({path: '0/8', role: 'AXStaticText', value: ui.afterBanner});
      }
      n.push({path: '0/9', role: 'AXStaticText', value: 'ChatGPT can make mistakes. Check important info.'});
    }
    if (!ui.noComposer) n.push({path: ui.composerMoves && ui.composer ? '0/16' : '0/10', role: 'AXTextArea', desc: 'Ask ChatGPT', ...(boxValue() ? {value: boxValue()} : {})});
    n.push({path: '0/11', role: 'AXButton', desc: 'Send prompt', ...(ui.composer && !ui.sendBroken ? {} : {enabled: false})});
    return n;
  };
  const menus = (): AxNode[] => ui.noMenuTemporary ? [] : [
    {path: 'm/2', role: 'AXMenuBarItem', title: 'File'}, {path: 'm/2/0', role: 'AXMenu'},
    {path: 'm/2/0/0', role: 'AXMenuItem', title: 'New Temporary Chat'}];
  const at = (path: string, role: string, l?: string) => {
    if (path === '0/3' && ui.pickerFlips && ui.pickerFlips-- > 0) throw new DriverError(`role-mismatch at ${path}: AXButton != ${role}`);
    const node = [...screen(), ...menus()].find(x => x.path === path);
    if (!node || node.role !== role) throw new DriverError(`path-missing: ${path}`);
    if (l !== undefined && label(node) !== l) throw new DriverError(`label-mismatch at ${path}`);
    return node;
  };
  const send = () => { ui.sentText = ui.composer; ui.sentTools = [...ui.sticky ?? [], ...ui.tools]; ui.composer = ''; ui.tools = []; };
  const driver: ChatGptDriver = {
    async tree(_depth, chars) {
      if (ui.pending && --ui.pending.reads <= 0) { ui.composer = ui.pending.text; ui.tools = []; ui.pending = undefined; }
      const nodes = screen();
      if (chars && chars > 300 && ui.sentText !== undefined && ui.generating > 0) ui.generating--;
      return nodes;
    },
    async menus() { if (ui.notRunning) throw new DriverError('chatgpt-not-running'); return menus(); },
    async activate() { calls.push('activate'); if (ui.reopens) ui.windowless = false; },
    async key(name) {
      calls.push('key ' + name);
      const f = ui.focus;
      if (name === 'escape') {
        if (ui.menu === 'picker' || ui.menu === 'models') ui.focus = PICKER;
        if (ui.menu === 'tools' && ui.overwrite !== undefined) ui.composer = ui.overwrite;
        ui.menu = undefined; ui.mention = undefined;
      } else if (name === 'tab') {
        const pick = ui.menu === 'tools' && f.role === 'AXTextArea' ? toolsShown()[0] : undefined;
        if (pick && ui.mention) { ui.tools.push(pick.pill); ui.composer = ui.composer.slice(0, -ui.mention.length); }
        else ui.focus = {role: 'AXButton', label: 'Add files and more'};
        ui.menu = undefined; ui.mention = undefined;
      } else if (name === 'return' && f.label === 'Send prompt') send();
      else if (f.role === 'AXTextArea') {
        if (name === 'return') { ui.returnInComposer = true; send(); }
      } else if (f.label === PICKER.label) openPicker();
      else if (f.label === 'Add files and more') {
        ui.menu = name === 'return' ? 'tools' : 'tooltip';
        if (name === 'return') ui.focus = COMPOSER;
      } else if (name === 'return' && f.label === 'Select model') {
        ui.menu = 'models'; ui.focus = {role: 'AXMenuItem', label: ui.models[0].title};
      } else if (name === 'return' && ui.menu === 'models') {
        ui.model = f.label;
        if (ui.menuStays) openPicker(); else { ui.menu = undefined; ui.focus = PICKER; }
      }
    },
    async focus(path, role) {
      const node = at(path, role);
      if (ui.focusJumps && ui.focusJumps-- > 0) { calls.push(`focus ${label(node)} (jumped)`); ui.focus = COMPOSER; return; }
      calls.push('focus ' + label(node));
      // Focus that leaves an open menu closes it.
      if (ui.menu && !path.startsWith(ui.menu === 'picker' || ui.menu === 'models' ? '0/4/' : '0/15/')) ui.menu = undefined;
      ui.focus = {role: node.role, label: label(node)};
    },
    async press(path, role, l) {
      const node = at(path, role, l);
      calls.push('press ' + label(node));
      if (node.enabled === false) throw new DriverError('press-failed: -25205');
      if (path === '0/0' || path === 'm/2/0/0') {
        ui.sentText = undefined; ui.composer = ''; ui.tools = []; ui.menu = undefined; ui.focus = COMPOSER;
        if (path === 'm/2/0/0') ui.temporary = true;
      } else if (path === '0/2') ui.temporary = !ui.temporary;
      else if (path === '0/3') { if (ui.opensBy === 'press') openPicker(); }
      else if (path === '0/14') { if (ui.opensBy === 'press') ui.menu = 'tools'; }
      else if (path.startsWith('0/15/')) { ui.tools.push(TOOLS[Number(path.split('/')[2])].pill); ui.menu = undefined; }
    },
    async showMenu(path, role, l) {
      const node = at(path, role, l);
      calls.push('showMenu ' + label(node));
      if (ui.opensBy === 'showMenu' && path === '0/3') openPicker();
      if (ui.opensBy === 'showMenu' && path === '0/14') ui.menu = 'tools';
    },
    async focused() { return [ui.focus, {role: 'AXWindow', label: ''}]; },
    async setText(path, role, text) {
      at(path, role); calls.push(text ? 'setText' : 'clear'); ui.focus = COMPOSER;
      if (ui.lag) { if (ui.pending?.text !== text) ui.pending = {text, reads: ui.lag}; return boxValue().slice(0, 399); }
      ui.composer = text; ui.tools = []; return text.slice(0, 399);
    },
    async type(path, role, text) {
      at(path, role); ui.focus = COMPOSER;
      if (/^ ?@\S+$/.test(text)) { calls.push('type ' + text.trim()); ui.composer += text; ui.mention = text; ui.menu = 'tools'; }
      else { calls.push('type'); ui.composer = text; ui.tools = []; }
      return boxValue().slice(0, 399);
    },
    async frontApp() { return '/Applications/Safari.app'; },
    async restore(app) { calls.push('restore ' + app); },
  };
  return {ui, calls, driver};
}
function setup(init: Partial<Ui> = {}, extra: {lockWaitMs?: number; locked?: () => Promise<boolean>} = {}) {
  const lockDir = mkdtempSync(join(tmpdir(), 'chatgpt-runner-'));
  cleanup.push(() => rmSync(lockDir, {recursive: true, force: true}));
  let t = 1_760_000_000_000;
  const f = fakeChatGpt(init), logs: string[] = [];
  const run = chatgptRunner({driver: f.driver, lockDir, now: () => t, wait: async ms => { t += ms; }, idle: async () => 100, locked: async () => false, settleMs: 10, pollMs: 3000, log: l => logs.push(l), ...extra});
  const ask = (more: Partial<Parameters<AgentRunner>[0]> = {}) => run({system: 'Synthetic system', prompt: 'Synthetic prompt', timeoutMs: 960_000, ...more});
  return {...f, lockDir, ask, logs, now: () => t, advance: (ms: number) => { t += ms; }};
}
const failure = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e as AgentError; } throw Error('expected a failure'); };

describe('chatgpt alias', () => {
  it('parses chatgpt and chatgpt:research and refuses any other ChatGPT model name', () => {
    expect(pickAgent('chatgpt')).toEqual({agent: 'chatgpt'});
    expect(pickAgent(' ChatGPT:research ')).toEqual({agent: 'chatgpt', research: true});
    for (const m of ['chatgpt:gpt-4o-mini', 'chatgpt-mini', 'chatgpt:research:mini']) {
      expect(() => pickAgent(m)).toThrow('is not available');
      try { pickAgent(m); } catch (e) { expect((e as AgentError).status).toBe(400); expect((e as AgentError).code).toBe('model_not_found'); }
    }
  });
});

describe('chatgpt runner', () => {
  it('answers in a new temporary chat with the strongest model and Web search and Browser on, and reports that model', async () => {
    const s = setup();
    let scoped = false;
    s.driver.newTemporary = async () => {
      await s.driver.press('m/2/0/0', 'AXMenuItem', 'New Temporary Chat');
      scoped = true;
    };
    const tree = s.driver.tree;
    s.driver.tree = async (...args) => {
      expect(scoped).toBe(true);
      return tree(...args);
    };
    const r = await s.ask();
    expect(r.text).toBe('Hello world\nSecond paragraph');
    expect([r.model, s.ui.model]).toEqual(['GPT-6', 'GPT-6']);
    expect(s.calls).toEqual(['press New Temporary Chat',
      'focus Select ChatGPT model', 'key down', 'focus Select model', 'key return', 'focus GPT-6', 'key return',
      'focus Select ChatGPT model', 'key down', 'key escape',
      'setText', 'type @websearch', 'key tab', 'type @browser', 'key tab',
      'focus Send prompt', 'key return', 'restore /Applications/Safari.app']);
    expect(s.ui.sentTools).toEqual(['Web search', 'Browser']);
    expect(s.ui.sentText).toMatch(/^\[OAB chatgpt \w+\]\n\nSynthetic system\n\nSynthetic prompt\n\n\[OAB chatgpt \w+\]$/);
    expect([s.ui.menu, s.ui.returnInComposer]).toEqual([undefined, undefined]);
    expect(existsSync(join(s.lockDir, 'ui-automation.lock'))).toBe(false);
  });

  it('selects the strongest model on every call, by version, skipping locked and mini models', async () => {
    const s = setup({models: [{title: 'GPT-6 Pro', locked: true}, {title: 'GPT-5.6 Sol'}, {title: 'GPT-5.6 mini'}, {title: 'GPT-5.5'}]});
    expect((await s.ask()).model).toBe('GPT-5.6 Sol');
    expect((await s.ask()).model).toBe('GPT-5.6 Sol');
    expect(s.calls.filter(c => c === 'focus GPT-5.6 Sol')).toHaveLength(2);
    expect(s.calls.filter(c => /GPT-6 Pro|mini|GPT-5\.5/.test(c))).toEqual([]);
  });

  it('reads the effort level shown for the chosen model and fails closed below the top, sending nothing', async () => {
    const low = setup({effortBy: {'GPT-6': 'Medium, 2 of 3.'}});
    const e = await failure(low.ask());
    expect([e.status, e.code]).toEqual([503, 'chatgpt_effort_low']);
    expect(low.calls).not.toContain('setText');
    expect(low.ui.menu).toBeUndefined();
    const stays = setup({menuStays: true});
    expect((await stays.ask()).model).toBe('GPT-6');
    expect(stays.calls.slice(1, 9)).toEqual(['focus Select ChatGPT model', 'key down', 'focus Select model', 'key return', 'focus GPT-6', 'key return', 'key escape', 'setText']);
  });

  it('fails closed in another mode and never presses the mode button', async () => {
    const work = setup({modeInTemporary: true, mode: 'Work'});
    const e = await failure(work.ask());
    expect([e.status, e.code]).toEqual([503, 'chatgpt_ui_unrecognized']);
    expect(work.calls).toEqual(['press New Temporary Chat', 'restore /Applications/Safari.app', 'press New Temporary Chat', 'restore /Applications/Safari.app']);
    expect((await setup({modeInTemporary: true}).ask()).model).toBe('GPT-6');
  });

  it('falls back to New chat and the Temporary chat button without the menu item', async () => {
    const s = setup({noMenuTemporary: true});
    await s.ask();
    expect(s.calls.slice(0, 2)).toEqual(['press New chat', 'press Turn on temporary chat']);
  });

  it('presses a key only while the focus is on the control it is meant for', async () => {
    const s = setup({focusJumps: 2});
    expect((await s.ask()).model).toBe('GPT-6');
    expect(s.calls.slice(1, 5)).toEqual(['focus Select ChatGPT model (jumped)', 'focus Select ChatGPT model (jumped)', 'focus Select ChatGPT model', 'key down']);
    const stuck = setup({focusJumps: 100});
    const e = await failure(stuck.ask());
    expect([e.status, e.code]).toEqual([503, 'chatgpt_ui_unrecognized']);
    expect(stuck.calls.filter(c => c.startsWith('key'))).toEqual([]);
    expect([s.ui.returnInComposer, stuck.ui.returnInComposer]).toEqual([undefined, undefined]);
  });

  it('returns 429 rate_limit with the reset time when the strongest model is limited, sends nothing, and then fails fast', async () => {
    const s = setup({models: [{title: 'GPT-6', limited: true}, {title: 'GPT-5.6 Sol'}]});
    const e = await failure(s.ask());
    expect([e.status, e.code]).toEqual([429, 'rate_limit']);
    expect(e.message).toContain('resets 5:35 PM');
    expect(s.calls).not.toContain('setText');
    expect(s.calls).not.toContain('focus GPT-5.6 Sol');
    expect(s.ui.menu).toBeUndefined();
    const before = s.calls.length;
    const again = await failure(s.ask());
    expect([again.status, again.message]).toEqual([429, e.message]);
    expect(s.calls.length).toBe(before);
  });

  it('fails at once while the screen is locked, without reading or bringing ChatGPT forward', async () => {
    const s = setup({}, {locked: async () => true});
    const e = await failure(s.ask());
    expect([e.status, e.code]).toEqual([503, 'chatgpt_screen_locked']);
    expect(s.calls).toEqual([]);
  });

  it('keeps waiting for an answer while the screen is locked', async () => {
    let reads = 0;
    const s = setup({}, {locked: async () => { const on = s.ui.sentText !== undefined && reads++ < 8; s.ui.windowless = on; return on; }});
    expect((await s.ask()).text).toBe('Hello world\nSecond paragraph');
    expect(reads).toBeGreaterThan(8);
  });

  it('brings a windowless ChatGPT forward once, then says it has no window and fails fast for a while', async () => {
    const back = setup({windowless: true, reopens: true});
    expect((await back.ask()).model).toBe('GPT-6');
    expect(back.calls[0]).toBe('activate');
    const s = setup({windowless: true});
    const e = await failure(s.ask());
    expect([e.status, e.code]).toEqual([503, 'chatgpt_no_window']);
    expect(s.calls).toEqual(['activate', 'restore /Applications/Safari.app']);
    const again = await failure(s.ask());
    expect([again.status, again.code]).toEqual([503, 'chatgpt_no_window']);
    expect(s.calls).toHaveLength(2);
    s.ui.windowless = false; s.advance(5 * 60_000);
    expect((await s.ask()).model).toBe('GPT-6');
  });

  it('fails fast for a while after a screen it does not recognize', async () => {
    const s = setup({noComposer: true});
    await failure(s.ask());
    const before = s.calls.length;
    const e = await failure(s.ask());
    expect([e.status, e.code]).toEqual([503, 'chatgpt_ui_unrecognized']);
    expect(s.calls).toHaveLength(before);
    expect(s.logs.every(l => l.includes('; ax=') && !/Synthetic (system|prompt)/.test(l))).toBe(true);
    expect(s.logs.map(l => l.split('; ax=')[0])).toEqual(['[agent-gateway] chatgpt screen not recognized at step=text (composer-missing); starting over once',
      '[agent-gateway] chatgpt screen not recognized at step=text (composer-missing)']);
  });

  it('starts over once from a new temporary chat when the screen lags, and pauses nothing after that', async () => {
    const s = setup({focusJumps: 3});
    expect((await s.ask()).model).toBe('GPT-6');
    expect(s.logs.map(l => l.split('; ax=')[0])).toEqual(['[agent-gateway] chatgpt screen not recognized at step=model (focus-lost); starting over once']);
    expect(s.calls.filter(c => c === 'press New Temporary Chat')).toHaveLength(2);
    expect(s.calls.filter(c => c === 'key return')).toHaveLength(3);
    expect((await s.ask()).text).toBe('Hello world\nSecond paragraph');
  });

  it('does not pause the next calls after an answer it lost sight of', async () => {
    let lose = true;
    const s = setup({}, {locked: async () => { if (lose) s.ui.sentText = undefined; return false; }});
    const e = await failure(s.ask());
    expect([e.status, e.code]).toEqual([503, 'chatgpt_ui_unrecognized']);
    expect(s.logs.map(l => l.split('; ax=')[0])).toEqual(['[agent-gateway] chatgpt screen not recognized at step=answer (answer-missing)']);
    expect(s.calls.filter(c => c === 'press New Temporary Chat')).toHaveLength(1);
    lose = false;
    expect((await s.ask()).text).toBe('Hello world\nSecond paragraph');
  });

  it('refuses an answer that ChatGPT gave after a downgrade notice', async () => {
    const s = setup({afterBanner: "You've reached your GPT-6 limit. Responses will use another model until 5:35 PM."});
    const e = await failure(s.ask());
    expect([e.status, e.code]).toEqual([429, 'rate_limit']);
    expect(e.message).toContain('resets 5:35 PM');
  });

  it('honours json_object: returns the JSON from the code block and asks for one', async () => {
    const s = setup({answer: [['json'], ['{"role": ', '"Analyst"}']]});
    const r = await s.ask({json: true});
    expect(r.text).toBe('{"role": "Analyst"}');
    expect(s.ui.sentText).toContain('```json code block');
  });

  it('research asks for cited URLs and refuses an answer without URLs', async () => {
    const ok = setup({answer: [['Acme makes widgets.'], ['Sources: https://acme.example/about']]});
    const r = await ok.ask({research: true});
    expect(r.text).toContain('https://acme.example/about');
    expect(ok.ui.sentText).toContain('Search the web');
    expect(ok.ui.sentTools).toEqual(['Web search', 'Browser']);
    const e = await failure(setup().ask({research: true}));
    expect([e.status, e.code]).toEqual([503, 'chatgpt_no_sources']);
  });

  it('fails closed when a tool cannot be turned on, closing the menu and clearing the draft wherever it moved', async () => {
    for (const composerMoves of [false, true]) {
      const s = setup({noWebSearch: true, composerMoves});
      const e = await failure(s.ask());
      expect([e.status, e.code]).toEqual([503, 'chatgpt_ui_unrecognized']);
      expect(s.ui.sentText).toBeUndefined();
      expect(s.calls.slice(-5)).toEqual(['setText', 'type @websearch', 'key escape', 'clear', 'restore /Applications/Safari.app']);
      expect([s.ui.menu, s.ui.composer, s.ui.returnInComposer]).toEqual([undefined, '', undefined]);
    }
  });

  it('waits for a long text to land in the composer before going on', async () => {
    const s = setup({lag: 4});
    expect((await s.ask()).text).toBe('Hello world\nSecond paragraph');
    expect(s.ui.sentText).toMatch(/^\[OAB chatgpt \w+\]\n\nSynthetic system\n\nSynthetic prompt\n\n\[OAB chatgpt \w+\]$/);
    expect(s.ui.sentTools).toEqual(['Web search', 'Browser']);
  });

  it('fails closed when the text never lands, and says at which step', async () => {
    const s = setup({lag: 1000});
    const e = await failure(s.ask());
    expect([e.status, e.code]).toEqual([503, 'chatgpt_ui_unrecognized']);
    expect(s.calls).not.toContain('type @websearch');
    expect(s.logs.map(l => l.split('; ax=')[0])).toEqual(['[agent-gateway] chatgpt screen not recognized at step=text (text-not-landed); starting over once',
      '[agent-gateway] chatgpt screen not recognized at step=text (text-not-landed)']);
  });

  it('clears its draft again until the clear has landed', async () => {
    const s = setup({noWebSearch: true, lag: 2});
    await failure(s.ask());
    expect(s.calls.slice(-3)).toEqual(['clear', 'clear', 'restore /Applications/Safari.app']);
    expect([s.ui.composer, s.ui.pending]).toEqual(['', undefined]);
    expect(s.logs.map(l => l.split('; ax=')[0])).toEqual(['[agent-gateway] chatgpt screen not recognized at step=tools (tools-palette-missing); starting over once',
      '[agent-gateway] chatgpt screen not recognized at step=tools (tools-palette-missing)']);
  });

  it('never clears text in the composer that is not its own draft', async () => {
    const s = setup({noWebSearch: true, overwrite: 'my own words'});
    await failure(s.ask());
    expect(s.calls).not.toContain('clear');
    expect(s.ui.composer).toBe('my own words');
  });

  it('never sends with a tool it did not turn on, and keeps tools that are already on', async () => {
    const deep = setup({sticky: ['Deep research']});
    const e = await failure(deep.ask());
    expect([e.status, e.code]).toEqual([503, 'chatgpt_ui_unrecognized']);
    expect(deep.ui.sentText).toBeUndefined();
    expect(deep.calls.slice(-2)).toEqual(['clear', 'restore /Applications/Safari.app']);
    const on = setup({sticky: ['Browser']});
    await on.ask();
    expect(on.calls).not.toContain('type @browser');
    expect(on.ui.sentTools).toEqual(['Browser', 'Web search']);
  });

  it('maps logged out and app not running to 429, and an unrecognized screen to 503', async () => {
    const out = await failure(setup({loggedOut: true}).ask());
    expect([out.status, out.code, out.message]).toEqual([429, 'rate_limit', 'ChatGPT is logged out']);
    const gone = await failure(setup({notRunning: true}).ask());
    expect([gone.status, gone.code, gone.message]).toEqual([429, 'rate_limit', 'ChatGPT app is not running']);
    const odd = await failure(setup({noComposer: true}).ask());
    expect([odd.status, odd.code]).toEqual([503, 'chatgpt_ui_unrecognized']);
  });

  it('clears its draft when the message cannot be sent', async () => {
    const s = setup({sendBroken: true});
    const e = await failure(s.ask());
    expect([e.status, e.code]).toEqual([503, 'chatgpt_ui_unrecognized']);
    expect(s.calls.slice(-2)).toEqual(['clear', 'restore /Applications/Safari.app']);
    expect(s.ui.composer).toBe('');
  });

  it('reports a stalled answer after at least 960 seconds without pressing Stop', async () => {
    const s = setup({generating: 1e9});
    const start = s.now();
    const e = await failure(s.ask({timeoutMs: 60_000}));
    expect([e.status, e.code]).toEqual([504, 'chatgpt_stalled']);
    expect(s.now() - start).toBeGreaterThanOrEqual(960_000);
    expect(s.calls.some(c => /stop/i.test(c))).toBe(false);
  });

  it('waits for the shared UI lock and gives up with 503 while another bridge automation holds it', async () => {
    const s = setup({}, {lockWaitMs: 5000});
    writeFileSync(join(s.lockDir, 'ui-automation.lock'), JSON.stringify({pid: process.ppid, owner: 'gemini-relay deliver', at: s.now()}));
    const e = await failure(s.ask());
    expect([e.status, e.code]).toEqual([503, 'chatgpt_ui_busy']);
    expect(s.calls).toEqual([]);
  });
});

describe('chatgpt helpers', () => {
  it('parses reset times', () => {
    const now = new Date(2026, 9, 22, 12, 0).getTime();
    expect(parseReset('Try again in 3 hours', now)).toEqual({label: 'in 3 hours', until: now + 3 * 3_600_000});
    expect(parseReset('available again at 5:35 PM', now)).toEqual({label: '5:35 PM', until: new Date(2026, 9, 22, 17, 35).getTime()});
    expect(parseReset('until 9:00 AM', now).until).toBe(new Date(2026, 9, 23, 9, 0).getTime());
    expect(parseReset('later', now)).toEqual({});
  });

  it('inspect report reads the mode, notes a picker without a model name, and lists sidebar chats only with --controls', async () => {
    const nodes = await fakeChatGpt().driver.tree();
    const short = describeScreen(nodes, [], DEFAULT_PROFILE).join('\n');
    expect(short).toContain('model shown:     none (the runner picks from the menu)');
    expect(short).toContain('"title":"Switch mode, current mode: ChatGPT"');
    expect(short).toContain(' (mode "ChatGPT")');
    expect(short).toContain('  temporary text: {"path":"0/2","role":"AXButton","desc":"Turn on temporary chat"}');
    expect(short).not.toContain('Pro tips for interviews');
    expect(describeScreen(nodes, [], DEFAULT_PROFILE, {controls: true}).join('\n')).toContain('Pro tips for interviews');
  });

  it('inspect lists the controls around the composer, but not the composer text or the picker twice', () => {
    const nodes: AxNode[] = [
      {path: '1/0/0/0', role: 'AXGroup'},
      {path: '1/0/0/0/1', role: 'AXButton', desc: 'Add files and more'},
      {path: '1/0/0/0/2', role: 'AXTextArea', desc: 'Ask ChatGPT'},
      {path: '1/0/0/0/2/0', role: 'AXStaticText', value: 'unsent draft'},
      {path: '1/0/0/0/3/0', role: 'AXPopUpButton', title: 'Select ChatGPT model'},
      {path: '1/0/0/0/3/1', role: 'AXStaticText', value: '5.5 Thinking'},
    ];
    const near = describeScreen(nodes, [], DEFAULT_PROFILE).filter(l => l.startsWith('  near composer'));
    expect(near).toEqual([
      '  near composer: {"path":"1/0/0/0/1","role":"AXButton","desc":"Add files and more"}',
      '  near composer: {"path":"1/0/0/0/3/1","role":"AXStaticText","value":"5.5 Thinking"}',
    ]);
  });

  it('inspect opens the picker and the tools menu in the background, then in front, closes them and gives the front app back', async () => {
    const f = fakeChatGpt({opensBy: 'press'});
    const lines = await probeMenus(f.driver, DEFAULT_PROFILE, async () => {});
    const heads = lines.filter(l => !l.startsWith(' ')).map(l => l.replace(/took \d+ ms/, 'took N ms'));
    expect(heads).toEqual([
      'model picker with ChatGPT in the background: AXPress on {"path":"0/3","role":"AXPopUpButton","desc":"Select ChatGPT model","actions":"AXShowMenu,AXScrollToVisible"} took N ms',
      'model picker with ChatGPT in front: AXPress on {"path":"0/3","role":"AXPopUpButton","desc":"Select ChatGPT model","actions":"AXShowMenu,AXScrollToVisible"} took N ms',
      'tools menu with ChatGPT in the background: AXPress on {"path":"0/14","role":"AXButton","desc":"Add files and more","actions":"AXShowMenu,AXScrollToVisible"} took N ms',
      'tools menu with ChatGPT in front: AXPress on {"path":"0/14","role":"AXButton","desc":"Add files and more","actions":"AXShowMenu,AXScrollToVisible"} took N ms']);
    expect(lines.filter(l => /^ {2}\d+ new nodes$/.test(l))).toEqual(['  3 new nodes', '  3 new nodes', '  4 new nodes', '  4 new nodes']);
    expect(lines).toContain('  focus: AXMenuItem "Select model" < AXWindow');
    expect(lines).toContain('  windows 1 → 1, other app children 1 → 1, window nodes 10 → 15, menu nodes 3 → 3');
    expect(lines.join('\n')).toContain('"title":"Select model"');
    expect(lines.join('\n')).toContain('"title":"Web search Find real-time news and info"');
    expect(f.calls).toEqual(['press Select ChatGPT model', 'key escape', 'activate', 'press Select ChatGPT model', 'key escape',
      'press Add files and more', 'key escape', 'activate', 'press Add files and more', 'key escape', 'restore /Applications/Safari.app']);
    expect(f.ui.menu).toBeUndefined();
  });

  it('inspect tries AXShowMenu when AXPress opens nothing, and reports a picker it cannot press', async () => {
    const dead = fakeChatGpt({opensBy: 'showMenu'});
    const lines = await probeMenus(dead.driver, DEFAULT_PROFILE, async () => {});
    expect(lines.filter(l => l.startsWith('model picker with ChatGPT in the background')).map(l => l.replace(/ on .* took \d+ ms/, ''))).toEqual([
      'model picker with ChatGPT in the background: AXPress', 'model picker with ChatGPT in the background: AXShowMenu']);
    expect(lines.slice(0, 8).filter(l => /focus|new nodes/.test(l))).toEqual([
      '  focus: AXTextArea "Ask ChatGPT" < AXWindow', '  0 new nodes', '  focus: AXMenuItem "Select model" < AXWindow', '  3 new nodes']);
    expect(dead.calls.slice(0, 3)).toEqual(['press Select ChatGPT model', 'showMenu Select ChatGPT model', 'key escape']);
    const broken = fakeChatGpt({pickerFlips: 6});
    const failed = await probeMenus(broken.driver, DEFAULT_PROFILE, async () => {});
    expect(failed.filter(l => l.includes('failed'))).toEqual([
      'model picker with ChatGPT in the background failed: role-mismatch at 0/3: AXButton != AXPopUpButton',
      'model picker with ChatGPT in front failed: role-mismatch at 0/3: AXButton != AXPopUpButton']);
    expect(broken.calls.at(-1)).toBe('restore /Applications/Safari.app');
  });

  it('inspect lists the menu bar with check marks and shortcuts, leaving out menus that may name chats or files', () => {
    const menus: AxNode[] = [
      {path: 'm/2', role: 'AXMenuBar'},
      {path: 'm/2/0', role: 'AXMenuBarItem', title: 'Apple'}, {path: 'm/2/0/0', role: 'AXMenu'}, {path: 'm/2/0/0/0', role: 'AXMenuItem', title: 'Recent Items'},
      {path: 'm/2/2', role: 'AXMenuBarItem', title: 'File'}, {path: 'm/2/2/0', role: 'AXMenu'},
      {path: 'm/2/2/0/2', role: 'AXMenuItem', title: 'New Temporary Chat', cmd: 'N', mods: '1'},
      {path: 'm/2/3', role: 'AXMenuBarItem', title: 'Model'}, {path: 'm/2/3/0', role: 'AXMenu'},
      {path: 'm/2/3/0/0', role: 'AXMenuItem', title: 'GPT-5 Pro', mark: '✓'},
      {path: 'm/2/3/0/1', role: 'AXMenuItem', title: 'Legacy'}, {path: 'm/2/3/0/1/0', role: 'AXMenu'},
      {path: 'm/2/3/0/1/0/0', role: 'AXMenuItem', title: 'GPT-4o', enabled: false},
      {path: 'm/2/5', role: 'AXMenuBarItem', title: 'Window'}, {path: 'm/2/5/0', role: 'AXMenu'}, {path: 'm/2/5/0/0', role: 'AXMenuItem', title: 'Interview prep chat'},
    ];
    expect(describeMenuBar(menus)).toEqual(['menu bar:', '  File > New Temporary Chat  ⇧⌘N', '  Model > GPT-5 Pro ✓', '  Model > Legacy', '  Model > Legacy > GPT-4o  (off)']);
  });

  it('loads a calibrated profile and rejects unknown keys', () => {
    const p = parseProfile({strongest: ['GPT-6 Pro', 'GPT-6'], composer: 'Message', tools: [{option: '^Search$', active: 'Search on', query: 'search'}],
      toolsKey: '/', effortStatus: null, input: 'type'});
    expect(p.strongest.map(r => r.source)).toEqual(['GPT-6 Pro', 'GPT-6']);
    expect(p.composer.test('message')).toBe(true);
    expect(p.tools.map(t => [t.option.test('search'), t.active.source, t.query])).toEqual([[true, 'Search on', 'search']]);
    expect([p.effortStatus, p.input, p.toolsKey]).toEqual([undefined, 'type', '/']);
    expect(parseProfile({toolsKey: null}).toolsKey).toBeUndefined();
    expect(() => parseProfile({tools: [{option: 'x', active: 'x', query: 'web\nsearch'}]})).toThrow('"tools[0].query" must be one line of text');
    expect(() => parseProfile({toolsKey: '@\r'})).toThrow('"toolsKey" must be one line of text');
    expect(() => parseProfile({cookies: 'x'})).toThrow('unknown key');
    expect(() => parseProfile({webSearch: {option: 'x', active: 'x'}})).toThrow('unknown key');
    expect(() => parseProfile({strongest: []})).toThrow('non-empty list');
    expect(() => parseProfile({tools: [{option: 'x'}]})).toThrow('"tools[0].active" must be a regex string');
  });

  it('shares one cross-process UI lock: a live owner blocks, a dead or stale one is taken over', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ui-lock-'));
    cleanup.push(() => rmSync(dir, {recursive: true, force: true}));
    const path = join(dir, 'ui-automation.lock');
    let t = 1000;
    const release = tryUiLock(dir, 'a', () => t)!;
    expect(release).toBeTypeOf('function');
    expect(tryUiLock(dir, 'b', () => t)).toBeNull();
    release();
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, JSON.stringify({pid: process.ppid, at: t}));
    expect(tryUiLock(dir, 'b', () => t)).toBeNull();
    t += 6 * 60_000;
    tryUiLock(dir, 'b', () => t)!();
    writeFileSync(path, JSON.stringify({pid: 2 ** 22 + 12345, at: t}));
    expect(tryUiLock(dir, 'c', () => t)).toBeTypeOf('function');
  });
});

describe('chatgpt through the gateway', () => {
  const serve = (chatgpt?: AgentRunner) => {
    const unused: AgentRunner = async () => { throw Error('No CLI may run in these tests'); };
    const server = createGateway({runners: {claude: unused, codex: unused, ...(chatgpt ? {chatgpt} : {})}, agentTimeoutMs: {chatgpt: 960_000}, log: () => {}});
    const request = (method: string, url: string, body?: unknown) => new Promise<{status: number; json: any}>(resolve => {
      const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {method, url, headers: {}});
      let status = 200;
      server.emit('request', req, {writeHead: (code: number) => { status = code; }, end: (text: string) => resolve({status, json: JSON.parse(text)})});
    });
    return {post: (model: string, extra = {}) => request('POST', '/v1/chat/completions', {model, messages: [{role: 'user', content: 'Synthetic'}], ...extra}), models: () => request('GET', '/v1/models')};
  };

  it('advertises the aliases only when enabled and reports the model ChatGPT actually used', async () => {
    const seen: Array<Parameters<AgentRunner>[0]> = [];
    const g = serve(async a => { seen.push(a); return {text: '```json\n{"ok":true}\n```', model: 'GPT-5 Pro', inputTokens: 1, outputTokens: 1}; });
    expect((await g.models()).json.data.map((d: any) => d.id)).toEqual(['claude', 'claude:research', 'chatgpt', 'chatgpt:research', 'codex']);
    const r = await g.post('chatgpt:research', {response_format: {type: 'json_object'}});
    expect(r.status).toBe(200);
    expect(r.json.model).toBe('GPT-5 Pro');
    expect(r.json.choices[0].message.content).toBe('{"ok":true}');
    expect(seen[0]).toMatchObject({research: true, json: true, timeoutMs: 960_000});
    expect(seen[0].system).toContain('valid JSON');
  });

  it('passes 429 rate_limit through and answers model_not_found while chatgpt is not enabled', async () => {
    const limited = serve(async () => { throw new AgentError("ChatGPT's strongest model is not available (resets 5:35 PM)", 429, 'rate_limit'); });
    const r = await limited.post('chatgpt');
    expect([r.status, r.json.error.code, r.json.error.message]).toEqual([429, 'rate_limit', "ChatGPT's strongest model is not available (resets 5:35 PM)"]);
    const off = serve();
    expect((await off.models()).json.data.map((d: any) => d.id)).not.toContain('chatgpt');
    const n = await off.post('chatgpt');
    expect([n.status, n.json.error.code]).toEqual([404, 'model_not_found']);
  });
});
