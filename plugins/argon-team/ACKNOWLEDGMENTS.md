# Design provenance

This is a personal Open Agent Bridge fork, not an OpenAI/Anthropic/Google plugin.
Microsoft maintains the Playwright MCP browser engine; this fork maintains routing
and job policy.

The workflow design was informed by OpenAI's codex-plugin-cc v1.0.6, commit
`db52e28f4d9ded852ab3942cea316258ae4ef346`:
https://github.com/openai/codex-plugin-cc

Patterns adopted independently: SessionStart guidance, session-scoped job status,
result/cancel operations, persistent resume, and separating review from mutation.
No OpenAI source files were copied into this plugin. Existing fork code handles
exact imported-thread reuse. The upstream plugin's Agent rescue wrapper,
latest-repo fallback, SessionEnd cleanup of tracking, and automatic Stop review
gate are intentionally not part of this workflow.
