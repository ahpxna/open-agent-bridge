#!/usr/bin/env python3
"""Edit ledger: who changed which file, the version before, and how to roll back.

Hook mode (PreToolUse, Claude Code and Codex): reads the hook JSON on stdin, snapshots
every file the tool is about to change into a content-addressed store, and appends one
line to the ledger. It never blocks or alters the tool call; failures go to errors.log.

    edit-ledger.py hook --agent claude|codex        (stdin: hook payload)
    edit-ledger.py list [--path P] [--agent A] [--session S] [--limit N]
    edit-ledger.py show ID
    edit-ledger.py diff ID [--file PATH]
    edit-ledger.py rollback ID [--file PATH] [--yes]

Rollback restores the "before" version of each file in entry ID (or deletes a file that
did not exist before). The current version is snapshotted first, as its own ledger entry,
so a rollback can itself be rolled back. Without --yes it only prints what it would do.

Covers edits made through the Edit/Write/MultiEdit/NotebookEdit tools (Claude) and
apply_patch (Codex). Shell commands that write files (sed -i, scripts) are not seen.
Store: ~/AgentBridge/runtime/edit-history (override with EDIT_LEDGER_HOME).
"""
from __future__ import annotations  # `str | None` hints on the macOS system python3 (3.9)

import argparse
import datetime as dt
import difflib
import hashlib
import json
import os
import re
import secrets
import shutil
import sys
import traceback

HOME = os.environ.get("EDIT_LEDGER_HOME") or os.path.expanduser("~/AgentBridge/runtime/edit-history")
LEDGER = os.path.join(HOME, "ledger.jsonl")
BLOBS = os.path.join(HOME, "blobs")
MAX_BYTES = 20 * 1024 * 1024
PATCH_FILE = re.compile(r"^\*\*\* (?:Add|Update|Delete) File: (.+?)\s*$|^\*\*\* Move to: (.+?)\s*$", re.M)


def now() -> str:
    return dt.datetime.now().astimezone().isoformat(timespec="seconds")


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def store_blob(data: bytes) -> str:
    digest = sha256(data)
    path = os.path.join(BLOBS, digest[:2], digest)
    if not os.path.exists(path):
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        tmp = f"{path}.{os.getpid()}.tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    return digest


def read_blob(digest: str) -> bytes:
    with open(os.path.join(BLOBS, digest[:2], digest), "rb") as f:
        return f.read()


def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for v in value.values():
            yield from strings(v)
    elif isinstance(value, list):
        for v in value:
            yield from strings(v)


def target_files(payload: dict) -> list:
    tool_input = payload.get("tool_input") or {}
    cwd = payload.get("cwd") or os.getcwd()
    found = []
    if isinstance(tool_input, dict):
        for key in ("file_path", "notebook_path", "path"):
            if isinstance(tool_input.get(key), str):
                found.append(tool_input[key])
    for text in strings(tool_input):
        if "*** Begin Patch" in text or "*** Update File:" in text or "*** Add File:" in text:
            for a, b in PATCH_FILE.findall(text):
                found.append(a or b)
    out = []
    for path in found:
        full = os.path.normpath(path if os.path.isabs(path) else os.path.join(cwd, path))
        if full not in out and not full.startswith(HOME + os.sep):
            out.append(full)
    return out


def snapshot(paths: list) -> list:
    files = []
    for path in paths:
        entry = {"path": path, "existed": os.path.isfile(path)}
        if entry["existed"]:
            size = os.path.getsize(path)
            if size > MAX_BYTES:
                entry["skipped"] = f"larger than {MAX_BYTES} bytes"
            else:
                with open(path, "rb") as f:
                    entry["sha256"] = store_blob(f.read())
        elif os.path.exists(path):
            entry["skipped"] = "not a regular file"
        files.append(entry)
    return files


def append(entry: dict) -> None:
    os.makedirs(HOME, mode=0o700, exist_ok=True)
    with open(LEDGER, "a", encoding="utf-8") as f:
        f.write(json.dumps(entry, ensure_ascii=False) + "\n")


def new_id() -> str:
    return dt.datetime.now().strftime("%Y%m%dT%H%M%S") + "-" + secrets.token_hex(3)


def entries() -> list:
    if not os.path.exists(LEDGER):
        return []
    with open(LEDGER, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def find(entry_id: str) -> dict:
    matches = [e for e in entries() if e["id"] == entry_id or e["id"].startswith(entry_id)]
    if len(matches) != 1:
        sys.exit(f"{'No' if not matches else 'Ambiguous'} ledger entry: {entry_id}")
    return matches[0]


def cmd_hook(args) -> None:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        paths = target_files(payload)
        if not paths:
            return
        session = payload.get("session_id") or os.environ.get("CODEX_THREAD_ID") or os.environ.get("CLAUDE_CODE_SESSION_ID") or ""
        append({
            "id": new_id(), "time": now(), "agent": args.agent, "session": session,
            "cwd": payload.get("cwd") or os.getcwd(), "tool": payload.get("tool_name", ""),
            "files": snapshot(paths),
        })
    except Exception:  # never interfere with the tool call
        os.makedirs(HOME, mode=0o700, exist_ok=True)
        with open(os.path.join(HOME, "errors.log"), "a", encoding="utf-8") as f:
            f.write(now() + "\n" + traceback.format_exc() + "\n")


def describe(e: dict) -> str:
    files = ", ".join(f["path"] + ("" if f.get("existed") else " (new)") for f in e["files"])
    return f'{e["id"]}  {e["time"]}  {e["agent"]:<8} {e.get("session", "")[:8]:<8} {e.get("tool", ""):<12} {files}'


def cmd_list(args) -> None:
    rows = [e for e in entries()
            if (not args.agent or e["agent"] == args.agent)
            and (not args.session or e.get("session", "").startswith(args.session))
            and (not args.path or any(args.path in f["path"] for f in e["files"]))]
    for e in rows[-args.limit:]:
        print(describe(e))


def cmd_show(args) -> None:
    print(json.dumps(find(args.id), ensure_ascii=False, indent=2))


def selected(e: dict, only: str | None) -> list:
    files = [f for f in e["files"] if not only or f["path"] == os.path.abspath(only)]
    if not files:
        sys.exit("No matching file in that entry")
    return files


def cmd_diff(args) -> None:
    for f in selected(find(args.id), args.file):
        before = read_blob(f["sha256"]).decode("utf-8", "replace").splitlines(True) if f.get("sha256") else []
        current = open(f["path"], encoding="utf-8", errors="replace").read().splitlines(True) if os.path.isfile(f["path"]) else []
        sys.stdout.writelines(difflib.unified_diff(before, current, f["path"] + " (before)", f["path"] + " (now)"))


def cmd_rollback(args) -> None:
    e = find(args.id)
    files = [f for f in selected(e, args.file) if not f.get("skipped")]
    for f in files:
        action = "restore before-version of" if f["existed"] else "delete (did not exist before)"
        print(f"{'' if args.yes else '[dry run] '}{action} {f['path']}")
    if not args.yes:
        print("Re-run with --yes to apply. The current versions are snapshotted first.")
        return
    append({"id": new_id(), "time": now(), "agent": "rollback", "session": e["id"], "cwd": os.getcwd(),
            "tool": "rollback", "files": snapshot([f["path"] for f in files])})
    for f in files:
        if f["existed"]:
            os.makedirs(os.path.dirname(f["path"]), exist_ok=True)
            tmp = f"{f['path']}.rollback.{os.getpid()}"
            with open(tmp, "wb") as out:
                out.write(read_blob(f["sha256"]))
            if os.path.exists(f["path"]):
                shutil.copymode(f["path"], tmp)
            os.replace(tmp, f["path"])
        elif os.path.isfile(f["path"]):
            os.remove(f["path"])
    print("Rolled back. Undo with: edit-ledger.py list --agent rollback")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    h = sub.add_parser("hook"); h.add_argument("--agent", default="unknown"); h.set_defaults(fn=cmd_hook)
    l = sub.add_parser("list"); l.add_argument("--path"); l.add_argument("--agent"); l.add_argument("--session")
    l.add_argument("--limit", type=int, default=30); l.set_defaults(fn=cmd_list)
    s = sub.add_parser("show"); s.add_argument("id"); s.set_defaults(fn=cmd_show)
    d = sub.add_parser("diff"); d.add_argument("id"); d.add_argument("--file"); d.set_defaults(fn=cmd_diff)
    r = sub.add_parser("rollback"); r.add_argument("id"); r.add_argument("--file"); r.add_argument("--yes", action="store_true")
    r.set_defaults(fn=cmd_rollback)
    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
