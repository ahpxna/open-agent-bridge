#!/usr/bin/env python3
"""Build a task-scoped code snapshot. Never uploads anything or extracts credentials."""
import argparse, hashlib, json, os, pathlib, re, subprocess, zipfile

SKIP_DIRS={'.git','.hg','.svn','.aws','.ssh','.codex','.claude','.agents','node_modules','.venv','venv','__pycache__','dist','build','coverage','.next'}
SKIP_NAMES={'credentials','credentials.json','secrets.json','auth.json','.npmrc','.pypirc','id_rsa','id_ed25519'}
TEXT_SUFFIX={'.py','.ts','.tsx','.js','.mjs','.cjs','.jsx','.json','.md','.txt','.toml','.yaml','.yml','.ini','.cfg','.css','.scss','.html','.sql','.sh','.rs','.go','.java','.c','.h','.cpp','.hpp','.cs','.rb','.php','.vue','.svelte','.xml','.gradle','.kt','.swift','.proto'}
SECRET_PATTERNS=[rb'-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----',rb'\bAKIA[0-9A-Z]{16}\b',rb'\b(?:ghp_|github_pat_|sk-proj-)[A-Za-z0-9_\-]{20,}',rb'(?i)(?:api[_-]?key|client[_-]?secret|access[_-]?token|password)\s*[=:]\s*[\"\x27][A-Za-z0-9/+_=\-]{16,}[\"\x27]']

def denied(path):
    return any(part in SKIP_DIRS or part.startswith('.') for part in path.parts) or path.name.lower() in SKIP_NAMES or path.name.lower().startswith('.env') or path.suffix.lower() in {'.pem','.key','.p12','.pfx','.sqlite','.db','.zip','.log'}

def build(root, includes, output, task):
    root=pathlib.Path(root).resolve(strict=True)
    output=pathlib.Path(output).absolute()
    if output.exists(): raise ValueError('Output already exists; use a new task snapshot directory')
    selected={}; skipped=[]
    for value in includes:
        rel=pathlib.Path(value)
        if rel.is_absolute() or '..' in rel.parts: raise ValueError('Includes must stay relative to project root')
        source=root/rel
        resolved=source.resolve(strict=True)
        if not resolved.is_relative_to(root) or any(p.is_symlink() for p in [source,*source.parents] if p!=root and p.is_relative_to(root)):
            raise ValueError('Symlinks are not allowed in context packs')
        def walk():
            for directory, dirs, names in os.walk(source, followlinks=False):
                parent=pathlib.Path(directory)
                for name in list(dirs):
                    child=parent/name
                    if denied(child.relative_to(root)):
                        dirs.remove(name)
                        skipped.append({'path':child.relative_to(root).as_posix(),'reason':'excluded directory'})
                    elif child.is_symlink():
                        raise ValueError('Symlink in selected context: '+str(child.relative_to(root)))
                for name in names: yield parent/name
        if denied(rel):
            skipped.append({'path':rel.as_posix(),'reason':'excluded path'});continue
        candidates=walk() if source.is_dir() else [source]
        for file in candidates:
            relative=file.relative_to(root)
            if file.is_symlink(): raise ValueError('Symlink in selected context: '+str(relative))
            if not file.is_file(): continue
            if denied(relative): skipped.append({'path':str(relative),'reason':'excluded path'});continue
            if file.suffix.lower() not in TEXT_SUFFIX and file.name not in {'Dockerfile','Makefile','LICENSE'}:
                skipped.append({'path':str(relative),'reason':'not supported source text'});continue
            selected[relative.as_posix()]=file
    # Respect ignored files in repositories; ignore exit 128 only for a non-git root.
    is_git=subprocess.run(['git','-C',str(root),'rev-parse','--is-inside-work-tree'],capture_output=True).returncode==0
    if is_git and selected:
        check=subprocess.run(['git','-C',str(root),'check-ignore','-z','--stdin'],input='\0'.join(selected).encode()+b'\0',capture_output=True)
        if check.returncode not in (0,1): raise ValueError('Unable to inspect gitignore rules')
        for path in check.stdout.decode().strip('\0').split('\0'):
            if path in selected: selected.pop(path);skipped.append({'path':path,'reason':'gitignored'})
    if not selected or len(selected)>500: raise ValueError('Select 1–500 relevant source files')
    contents={};files=[];total=0
    for relative,file in sorted(selected.items()):
        if file.stat().st_size>2_000_000: raise ValueError('File exceeds 2 MB: '+relative)
        data=file.read_bytes();total+=len(data)
        if total>12_000_000: raise ValueError('Pack exceeds 12 MB; narrow the task context')
        try:data.decode('utf-8')
        except UnicodeDecodeError:raise ValueError('Non-UTF8 source requires a reviewed text conversion: '+relative)
        if b'\0' in data or any(re.search(pattern,data) for pattern in SECRET_PATTERNS):
            raise ValueError('Possible secret or binary in '+relative+'; prepare a sanitized copy, never bypass this check')
        contents[relative]=data
        files.append({'path':relative,'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest()})
    task_data=task.encode('utf-8')
    if any(re.search(pattern,task_data) for pattern in SECRET_PATTERNS):raise ValueError('Possible secret in task description')
    manifest={'task':task,'files':files,'totalBytes':total,'warning':'Automated screening is not proof that a pack contains no sensitive data; review selected files before upload.'}
    output.mkdir(parents=True,mode=0o700)
    stage=output/'folder';stage.mkdir(mode=0o700)
    for relative,data in contents.items():
        file=stage/'source'/relative;file.parent.mkdir(parents=True,exist_ok=True,mode=0o700);file.write_bytes(data);file.chmod(0o600)
    (stage/'CONTEXT_MANIFEST.json').write_text(json.dumps(manifest,indent=2)+'\n')
    (stage/'TASK.md').write_text(task+'\n\nUse only this task context. Cite file paths and symbols. Identify missing context instead of guessing. Do not claim tests ran unless evidence is supplied.\n')
    archive=output/'context.zip'
    with zipfile.ZipFile(archive,'w',zipfile.ZIP_DEFLATED) as z:
        for file in sorted(stage.rglob('*')):
            if file.is_file():z.write(file,file.relative_to(stage).as_posix())
    archive.chmod(0o600)
    local={'archive':str(archive),'folder':str(stage),'sha256':hashlib.sha256(archive.read_bytes()).hexdigest(),'manifest':manifest,'skipped':skipped}
    receipt=output/'local-manifest.json';receipt.write_text(json.dumps(local,indent=2)+'\n');receipt.chmod(0o600)
    return {'contextBundle':str(receipt),'archive':str(archive),'folder':str(stage),'files':len(files),'bytes':total,'skipped':len(skipped)}

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--root',required=True);p.add_argument('--include',action='append',required=True);p.add_argument('--output',required=True);p.add_argument('--task-file',required=True)
    a=p.parse_args();print(json.dumps(build(a.root,a.include,a.output,pathlib.Path(a.task_file).read_text()),indent=2))
