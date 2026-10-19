// PreToolUse hook for repo reviews: node review-guard-hook.js <review folder> <original repo>
// Denies Read/Grep/Glob outside the review folder or on secret files. Fails closed.
import {guardDecision} from './review-guard.js';

const [root, origin] = process.argv.slice(2);
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
let decision: ReturnType<typeof guardDecision>;
try { decision = guardDecision(JSON.parse(raw), root, origin); } catch { decision = {deny: true, reason: 'The review guard could not check this path.'}; }
if (decision.deny) process.stdout.write(JSON.stringify({hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.reason}}));
