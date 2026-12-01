#!/usr/bin/env python3
"""Install this built checkout as two per-user launchd services and global MCP entries.
No project/cwd is pinned in global MCP config. No auth keys or browser cookies are read.
"""
import argparse, datetime, json, os, pathlib, plistlib, shutil, subprocess, sys, time, shlex
p=argparse.ArgumentParser()
p.add_argument('--gemini-chat',required=True)
p.add_argument('--account-label',default='Personal Google account')
p.add_argument('--node',default=shutil.which('node'))
p.add_argument('--codex',default=shutil.which('codex'))
p.add_argument('--claude',default=str(pathlib.Path.home()/'.local/bin/claude'))
a=p.parse_args()
root=pathlib.Path(__file__).resolve().parent.parent
cli=root/'dist/cli/index.js'
if sys.platform!='darwin' or not cli.exists():raise SystemExit('Build the checkout first; this installer is macOS-only.')
for binary in [a.node,a.codex,a.claude]:
 if not binary or not pathlib.Path(binary).is_file():raise SystemExit('Missing executable: '+str(binary))
runtime=pathlib.Path.home()/'AgentBridge/runtime'
runtime.mkdir(parents=True,exist_ok=True,mode=0o700)
backup=runtime/'backups'/datetime.datetime.now().strftime('%Y%m%dT%H%M%S')
backup.mkdir(parents=True,mode=0o700)
for config in [pathlib.Path.home()/'.claude.json',pathlib.Path.home()/'.codex/config.toml',pathlib.Path.home()/'.claude/settings.json']:
 if config.exists():
  target=backup/(config.parent.name+'-'+config.name)
  shutil.copy2(config,target);target.chmod(0o600)
state=runtime/'gemini-web.sqlite'
subprocess.run([a.node,str(cli),'gemini-web','--state',str(state),'bind','--conversation','*','--chat-url',a.gemini_chat,'--account',a.account_label],check=True)
# Official CLI config writers preserve unrelated settings.
claude_config=pathlib.Path.home()/'.claude.json'
existing=json.loads(claude_config.read_text()).get('mcpServers',{}).get('open-agent-bridge') if claude_config.exists() else None
expected=[str(cli),'mcp','start','--no-auto']
if existing:
 if existing.get('command')!=a.node or existing.get('args')!=expected:raise SystemExit('Existing bridge points elsewhere; inspect backup before replacing it.')
else:
 subprocess.run([a.claude,'mcp','add','--scope','user','open-agent-bridge','--',a.node,*expected],check=True)
subprocess.run([a.codex,'mcp','add','open-agent-bridge','--env','OAB_SESSION_ROUTER=1','--env','OAB_CODEX_BINARY='+a.codex,'--',a.node,str(cli),'mcp','start','--no-auto'],check=True)
# Identity-only hooks supply stable chat IDs when the client omits them from MCP env.
settings_path=pathlib.Path.home()/'.claude/settings.json'
settings=json.loads(settings_path.read_text()) if settings_path.exists() else {}
hook_command=shlex.join([sys.executable,str(root/'scripts/record-claude-session.py')])
for event,matcher in [('SessionStart',''),('PreToolUse','mcp__.*open.agent.bridge.*')]:
 entries=settings.setdefault('hooks',{}).setdefault(event,[])
 if not any(any(h.get('command')==hook_command for h in e.get('hooks',[])) for e in entries):
  entries.append({'matcher':matcher,'hooks':[{'type':'command','command':hook_command,'timeout':5}]})
settings_path.parent.mkdir(parents=True,exist_ok=True)
settings_path.write_text(json.dumps(settings,indent=2)+'\n');settings_path.chmod(0o600)
guide=runtime/'WORKER.md'
source=(root/'docs/gemini-web-worker.md').read_text()
guide.write_text(source.replace('@CLI@',str(cli)).replace('@NODE@',a.node).replace('@STATE@',str(state)))
guide.chmod(0o600)
launch=pathlib.Path.home()/'Library/LaunchAgents';launch.mkdir(parents=True,exist_ok=True)
services={
 'io.ahpxna.agent-bridge.registry':[a.node,str(cli),'registry','start','--port','4999'],
 'io.ahpxna.agent-bridge.relay':[a.node,str(cli),'gemini-web','--state',str(state),'run','--allow-local-clients','--route-sessions','--codex-binary',a.codex,'--worker-guide',str(guide)],
}
for label,argv in services.items():
 path=launch/(label+'.plist')
 if path.exists():shutil.copy2(path,backup/path.name)
 settings={'Label':label,'ProgramArguments':argv,'WorkingDirectory':str(runtime),'RunAtLoad':True,'KeepAlive':True,'ThrottleInterval':30,'Umask':0o077,
  'EnvironmentVariables':{'PATH':str(pathlib.Path(a.node).parent)+':/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'},
  'StandardOutPath':str(runtime/(label+'.out.log')),'StandardErrorPath':str(runtime/(label+'.err.log'))}
 with path.open('wb') as f:plistlib.dump(settings,f)
 path.chmod(0o600)
 subprocess.run(['launchctl','bootout',f'gui/{os.getuid()}/{label}'],capture_output=True)
 for attempt in range(5):
  loaded=subprocess.run(['launchctl','bootstrap',f'gui/{os.getuid()}',str(path)],capture_output=True,text=True)
  if loaded.returncode==0:break
  time.sleep(1)
 else:raise SystemExit('Unable to load '+label+': '+loaded.stderr)
(runtime/'installation.json').write_text(json.dumps({'source':str(root),'state':str(state),'routing':'one Codex partner per source session','services':list(services),'backup':str(backup)},indent=2)+'\n')
print('Installed globally. Resume/reconnect existing Claude/Codex chats once to load the MCP server. Existing imported partners are reused; first calls from new source sessions create one persistent partner.')
