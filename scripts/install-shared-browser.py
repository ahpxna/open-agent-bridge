#!/usr/bin/env python3
"""Install ONE Microsoft Playwright MCP HTTP service. Does not call browser tools.
The dedicated profile is created on first approved use; the user logs in manually.
"""
import argparse, datetime, json, os, pathlib, plistlib, shutil, socket, subprocess, sys, time

p = argparse.ArgumentParser()
p.add_argument('--node', default=shutil.which('node'))
p.add_argument('--codex', required=True)
p.add_argument('--claude', default=str(pathlib.Path.home()/'.local/bin/claude'))
a = p.parse_args()
root = pathlib.Path(__file__).resolve().parent.parent
entry = root/'node_modules/@playwright/mcp/cli.js'
if sys.platform != 'darwin' or not entry.is_file():
    raise SystemExit('Requires macOS and the pinned @playwright/mcp dependency.')
for binary in [a.node, a.codex, a.claude]:
    if not binary or not pathlib.Path(binary).is_file():
        raise SystemExit('Missing executable: '+str(binary))
runtime = pathlib.Path.home()/'AgentBridge/runtime'
runtime.mkdir(parents=True, exist_ok=True, mode=0o700)
profile = runtime/'gemini-browser-profile'
output = runtime/'browser-output'
exports = pathlib.Path.home()/'AgentBridge/context-exports'
for directory in [profile, output, exports]:
    directory.mkdir(exist_ok=True, mode=0o700)
    directory.chmod(0o700)
endpoint = 'http://127.0.0.1:4998/mcp'
label = 'io.ahpxna.agent-bridge.browser'
service = f'gui/{os.getuid()}/{label}'
loaded = subprocess.run(['launchctl', 'print', service], capture_output=True).returncode == 0
if not loaded:
    with socket.socket() as sock:
        try: sock.bind(('127.0.0.1',4998))
        except OSError: raise SystemExit('Port 4998 belongs to another process; refusing to replace it.')
claude_config = pathlib.Path.home()/'.claude.json'
existing = json.loads(claude_config.read_text()).get('mcpServers',{}).get('gemini-browser') if claude_config.exists() else None
if existing and (existing.get('type') != 'http' or existing.get('url') != endpoint):
    raise SystemExit('Existing gemini-browser configuration points elsewhere; leaving it intact.')
backup = runtime/'backups'/('shared-browser-'+datetime.datetime.now().strftime('%Y%m%dT%H%M%S'))
backup.mkdir(parents=True,mode=0o700)
launch = pathlib.Path.home()/'Library/LaunchAgents'/f'{label}.plist'
for path in [claude_config,pathlib.Path.home()/'.codex/config.toml',launch]:
    if path.exists():
        target=backup/(path.parent.name+'-'+path.name)
        shutil.copy2(path,target);target.chmod(0o600)
if not existing:
    subprocess.run([a.claude,'mcp','add','--scope','user','--transport','http','gemini-browser',endpoint],check=True)
subprocess.run([a.codex,'mcp','add','gemini-browser','--url',endpoint],check=True)
argv=[a.node,'--title=AgentBridge browser',str(entry),'--host','127.0.0.1','--port','4998',
      '--allowed-hosts','127.0.0.1:4998,localhost:4998','--browser','chrome',
      '--shared-browser-context','--user-data-dir',str(profile),
      '--output-dir',str(output),'--no-webmcp']
settings={'Label':label,'ProgramArguments':argv,'WorkingDirectory':str(exports),
          'RunAtLoad':True,'KeepAlive':True,'ThrottleInterval':30,'Umask':0o077,
          'EnvironmentVariables':{'PATH':str(pathlib.Path(a.node).parent)+':/usr/bin:/bin:/usr/sbin:/sbin'},
          'StandardOutPath':str(runtime/(label+'.out.log')),
          'StandardErrorPath':str(runtime/(label+'.err.log'))}
if loaded:
    # Do not restart a live shared browser and interrupt an active job or login.
    if not launch.exists() or plistlib.loads(launch.read_bytes()).get('ProgramArguments') != argv or plistlib.loads(launch.read_bytes()).get('WorkingDirectory') != str(exports):
        raise SystemExit('Live browser has different arguments. Stop it explicitly while jobs are idle before reinstalling.')
else:
    launch.parent.mkdir(parents=True,exist_ok=True)
    launch.write_bytes(plistlib.dumps(settings));launch.chmod(0o600)
    for attempt in range(5):
        result=subprocess.run(['launchctl','bootstrap',f'gui/{os.getuid()}',str(launch)],capture_output=True,text=True)
        if result.returncode == 0: break
        time.sleep(1)
    else: raise SystemExit(result.stderr)
(runtime/'shared-browser.json').write_text(json.dumps({
    'endpoint':endpoint,'profile':str(profile),'service':label,'uploadRoot':str(exports),
    'packageVersion':json.loads((entry.parent/'package.json').read_text())['version'],
    'browserToolsExecutedByInstaller':False,
    'status':'MCP configured; manual login and approved browser verification still required'
},indent=2)+'\n')
print('Configured shared gemini-browser MCP at '+endpoint+'. No browser tools were executed. Reconnect MCP and approve this connection in the calling app; sign in manually once on first use.')
