import { defineConfig } from "vitest/config";

// Without an explicit exclude, vitest also picked up the COMPILED tests in
// dist/__tests__: every suite ran twice, and stale tests from an older build
// kept passing long after their source was deleted — which made the reported
// test count drift with whatever happened to be in dist/.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["**/node_modules/**", "dist/**", "dashboard/**"],
    // Tests never see this machine's Codex CLI twin (~/.codex-cli); twin tests stub their own.
    // Nor the Claude chat that ran them: an inherited messaging socket let an adapter under test
    // push its fixture messages into that real chat as new turns.
    env: { OAB_GEMINI_MODEL_WATCH_SEC: "0.001", OAB_CODEX_CLI_HOME: "/nonexistent/oab-test-codex-cli", CLAUDE_CODE_MESSAGING_SOCKET: "", CLAUDE_CODE_MESSAGING_TOKEN: "" },
  },
});
