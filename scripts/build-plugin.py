#!/usr/bin/env python3
"""Build a portable plugin marketplace plus the runtime source bundle; no user state."""
import json,pathlib,shutil,tarfile
root=pathlib.Path(__file__).resolve().parent.parent
out=root/'dist-plugin'
if out.exists():shutil.rmtree(out)
market=out/'marketplace';market.mkdir(parents=True)
shutil.copytree(root/'plugins/argon-team',market/'plugins/argon-team',ignore=shutil.ignore_patterns('__pycache__','*.pyc'))
(market/'.claude-plugin').mkdir();shutil.copy2(root/'packaging/marketplace.json',market/'.claude-plugin/marketplace.json')
# Codex supports the legacy marketplace as well; one catalog for both hosts.
shutil.make_archive(str(out/'argon-team-portable'),'zip',market/'plugins/argon-team')
shutil.make_archive(str(out/'argon-worker-gemini'),'zip',root/'plugins/gemini-worker/skills/argon-worker')
plugin_archive=out/'argon-team-plugin.zip'
shutil.make_archive(str(plugin_archive.with_suffix('')),'zip',market)
with tarfile.open(out/'argon-team-source.tar.gz','w:gz') as tar:
 for name in ['src','plugins/argon-team','plugins/gemini-worker','scripts','packaging','docs','package.json','pnpm-lock.yaml','tsconfig.json','LICENSE','README.md']:
  path=root/name
  if path.exists():tar.add(path,arcname='argon-team/'+name,filter=lambda info:None if '__pycache__' in pathlib.PurePosixPath(info.name).parts or info.name.endswith('.pyc') else info)
print(json.dumps({'marketplace':str(market),'pluginArchive':str(plugin_archive),'sourceArchive':str(out/'argon-team-source.tar.gz')}))
