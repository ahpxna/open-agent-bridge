#!/usr/bin/env python3
"""Install Argon Team in both hosts and preserve user rules with a managed block."""
import argparse,datetime,json,pathlib,shutil,subprocess
p=argparse.ArgumentParser();p.add_argument('--codex',required=True);p.add_argument('--claude',default=str(pathlib.Path.home()/'.local/bin/claude'))
a=p.parse_args();root=pathlib.Path(__file__).resolve().parent.parent
home=pathlib.Path.home();runtime=home/'AgentBridge/runtime'
if not (runtime/'installation.json').exists():raise SystemExit('Install the shared bridge runtime first with install-personal.py and install-shared-browser.py')
market=root/'dist-plugin/marketplace'
if not market.exists():raise SystemExit('Run scripts/build-plugin.py first')
start='<!-- argon-team:managed:start -->';end='<!-- argon-team:managed:end -->'
policy=(root/'packaging/account-policy.md').read_text().strip()
changes={}
for path in [home/'.claude/CLAUDE.md',home/'.codex/AGENTS.md']:
 text=path.read_text() if path.exists() else ''
 if text.count(start)!=text.count(end) or text.count(start)>1:raise SystemExit('Malformed managed block: '+str(path))
 if start in text:policy=text[text.index(start)+len(start):text.index(end)].strip() # the live rules win over the packaged ones
 else:text=text.rstrip()+'\n\n'+start+'\n'+policy+'\n'+end+'\n'
 changes[path]=text
backup=runtime/'backups'/('plugin-'+datetime.datetime.now().strftime('%Y%m%dT%H%M%S'));backup.mkdir(parents=True,mode=0o700)
for path in [*changes,home/'.claude/settings.json',home/'.codex/config.toml']:
 if path.exists():
  dest=backup/(path.parent.name+'-'+path.name);shutil.copy2(path,dest);dest.chmod(0o600)
# Official host installers handle cache, identity and enablement; no raw cache writes.
installed=json.loads(subprocess.run([a.claude,'plugin','list','--json'],capture_output=True,text=True,check=True).stdout)
if any(entry.get('id')=='argon-team@argon-team-local' for entry in installed):
 subprocess.run([a.claude,'plugin','update','argon-team@argon-team-local','--scope','user','--json'],check=True)
else:
 subprocess.run([a.claude,'plugin','install','argon-team','--marketplace',str(market),'--scope','user','--json'],check=True)
subprocess.run([a.codex,'plugin','marketplace','add',str(market),'--json'],check=True)
subprocess.run([a.codex,'plugin','add','argon-team@argon-team-local','--json'],check=True)
for path,text in changes.items():
 path.parent.mkdir(parents=True,exist_ok=True);tmp=path.with_suffix(path.suffix+'.argon-tmp');tmp.write_text(text);tmp.chmod(0o600);tmp.replace(path)
# Fallback only for clients which cannot refresh plugin discovery mid-chat.
skill=root/'plugins/argon-team/skills/argon-workflow'
workflow=runtime/'WORKFLOW.md';workflow.write_text(policy+'\n\n'+(skill/'SKILL.md').read_text()+f'\n\nReferences live at: {skill}/references\n');workflow.chmod(0o600)
installation=json.loads((runtime/'installation.json').read_text())
worker=(root/'docs/gemini-web-worker.md').read_text().replace('@NODE@',shutil.which('node') or '/opt/homebrew/bin/node').replace('@CLI@',str(root/'dist/cli/index.js')).replace('@STATE@',installation['state'])
(runtime/'WORKER.md').write_text(worker);(runtime/'WORKER.md').chmod(0o600)
(runtime/'plugin-installation.json').write_text(json.dumps({'plugin':'argon-team@argon-team-local','version':json.loads((root/'plugins/argon-team/.codex-plugin/plugin.json').read_text())['version'],'marketplace':str(market),'backup':str(backup),'policyFiles':[str(v) for v in changes],'runtimeManagedSeparately':True},indent=2)+'\n')
print('Installed Argon Team in Claude and Codex; account-wide policy saved. Existing chats need plugin/MCP reload; no new chats required.')
