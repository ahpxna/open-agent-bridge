# Prepare sufficient context

Choose a bounded task first. Select entrypoints and dependencies needed to reason
about it, interfaces/data schemas, relevant tests, package/build files, and a
brief description of expected behavior. Include error output only after removing
secrets and personal data. Ask for missing context rather than accepting guesses.

The plugin includes `scripts/context_pack.py` (three directories above this
reference). Run it locally with explicit relative paths:

```sh
python3 /path/to/plugin/scripts/context_pack.py \
  --root /path/to/project \
  --include src/relevant-module --include tests/relevant.test.ts \
  --include package.json --task-file /path/to/task.txt \
  --output "$HOME/AgentBridge/context-exports/unique-task-snapshot"
```

It produces a filtered `folder/`, `context.zip`, and `local-manifest.json`.
Directory inputs are supported but must be task-scoped. It skips ignored/hidden
files, dependency/build folders and credential-like names, rejects symlinks,
binary/oversized files and common secret patterns, and records path/size/SHA256.
The scan is a backstop, not proof of privacy. Review the manifest and contents.
Do not bypass an exclusion to upload a secret; sanitize a copy instead.

Pass the `local-manifest.json` path as `contextBundle` to argon_submit. The worker
verifies the archive and uploads the reviewed files using approved browser tools.
The helper never uploads automatically. Browser attachment processing must finish
before Send. A local folder path in a prompt does not give Gemini filesystem access.

On this installation, the user approved `~/AgentBridge/context-exports` as the
dedicated export location. The shared Playwright server's working directory is
that location; unrestricted file access remains disabled. Generate reviewed packs
there from the start. If a tool denies a path, stop and report it; do not relocate
the denied content to evade the restriction. Follow explicit user-approved setup
changes before retrying. Keep browser login data under runtime, never in exports.

Ask Argon to identify what files it received, cite paths/symbols for findings,
state assumptions and list missing context. Require proposed diffs to apply to
this snapshot, not an invented tree. On return, check hashes against the current
files: if the project changed while the job ran, reconcile the diff or create a
new focused task with fresh context; do not blindly apply stale output.
