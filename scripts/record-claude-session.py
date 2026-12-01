#!/usr/bin/env python3
"""Record hook-owned chat identity, never credentials or conversation content."""
import hashlib, json, os, pathlib, re, sys
try:
    event = json.load(sys.stdin)
    session = str(event.get('session_id', '')).removeprefix('local_')
    socket = os.environ.get('CLAUDE_CODE_MESSAGING_SOCKET')
    transcript = event.get('transcript_path')
    if not socket or not re.fullmatch(r'[a-fA-F0-9-]{36}', session):
        raise SystemExit(0)
    if transcript and pathlib.Path(transcript).stem != session:
        raise SystemExit(0)
    socket = str(pathlib.Path(socket).resolve(strict=True))
    directory = pathlib.Path.home() / 'AgentBridge/runtime/claude-identities'
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = directory / (hashlib.sha256(socket.encode()).hexdigest() + '.json')
    temporary = path.with_suffix('.'+str(os.getpid())+'.tmp')
    data = {'provider': 'claude', 'sessionId': session, 'transcriptPath': transcript,
            'title': os.environ.get('CLAUDE_CODE_SESSION_NAME')}
    with os.fdopen(os.open(temporary, os.O_WRONLY|os.O_CREAT|os.O_EXCL, 0o600), 'w') as f:
        json.dump(data, f)
    temporary.replace(path)
except (ValueError, OSError, TypeError, RuntimeError):
    # A failed identity recorder must never block unrelated Claude work.
    pass
