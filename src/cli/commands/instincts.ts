import type {Command} from 'commander';
import {companyRuntime} from '../../gemini-web/company-roster.js';
import {CompanyInstincts} from '../../gemini-web/company-instincts.js';

export function registerInstinctsCommand(program: Command): void {
  const cmd = program.command('instincts').description('Manage SQLite company instincts (zero-LLM habit memory)');

  cmd.command('list')
    .option('--project <name>', 'filter by project')
    .action((o: {project?: string}) => {
      const store = new CompanyInstincts(companyRuntime());
      try {
        const items = store.list(o.project);
        if (items.length === 0) {
          console.log('(no instincts recorded yet)');
          return;
        }
        for (const it of items) {
          const eff = store.effectiveConfidence(it).toFixed(2);
          console.log(`${it.id} [${eff}] (${it.project}, ${it.source}) ${it.trigger} -> ${it.action}`);
        }
      } finally {
        store.close();
      }
    });

  cmd.command('add <trigger> <action>')
    .option('--project <name>', 'project scope', '*')
    .action((trigger: string, action: string, o: {project: string}) => {
      const store = new CompanyInstincts(companyRuntime());
      try {
        const rec = store.upsert({project: o.project, trigger, action, source: 'manual', confidence: 0.6});
        console.log(`saved ${rec.id} [${rec.confidence.toFixed(2)}] ${rec.trigger} -> ${rec.action}`);
      } finally {
        store.close();
      }
    });

  cmd.command('confirm <id>').action((id: string) => {
    const store = new CompanyInstincts(companyRuntime());
    try {
      const rec = store.feedback(id, 'confirm');
      console.log(`confirmed ${rec.id} -> ${rec.confidence.toFixed(2)}`);
    } finally {
      store.close();
    }
  });

  cmd.command('contradict <id>').action((id: string) => {
    const store = new CompanyInstincts(companyRuntime());
    try {
      const rec = store.feedback(id, 'contradict');
      console.log(`contradicted ${rec.id} -> ${rec.confidence.toFixed(2)}`);
    } finally {
      store.close();
    }
  });

  cmd.command('hints <task>')
    .option('--project <name>', 'project scope', 'AgentBridge')
    .action((task: string, o: {project: string}) => {
      const store = new CompanyInstincts(companyRuntime());
      try {
        const hints = store.selectHints(o.project, task);
        console.log(hints.length ? hints.map(h => `- ${h.action}`).join('\n') : '(no matching hints)');
      } finally {
        store.close();
      }
    });
}
