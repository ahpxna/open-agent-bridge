import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { verifyPr } from "../pipeline/verify-pr.js";

describe("verifyPr", () => {
  it("accepts fully identified baseline failures but rejects unexplained nonzero exits", async () => {
    const root = mkdtempSync(join(tmpdir(), "oab-verify-pr-"));
    const project = join(root, "repo");
    const bin = join(root, "bin");
    mkdirSync(project);
    mkdirSync(bin);

    const git = (args: string[]): string =>
      execFileSync("git", args, { cwd: project, encoding: "utf8" }).trim();

    try {
      git(["init", "--quiet"]);
      git(["config", "user.name", "OAB Test"]);
      git(["config", "user.email", "oab-test@example.invalid"]);
      writeFileSync(join(project, "base.txt"), "base\n");
      git(["add", "base.txt"]);
      git(["commit", "--quiet", "-m", "base"]);
      const base = git(["rev-parse", "HEAD"]);

      writeFileSync(join(project, "head.txt"), "head\n");
      git(["add", "head.txt"]);
      git(["commit", "--quiet", "-m", "head"]);
      const head = git(["rev-parse", "HEAD"]);
      git(["remote", "add", "origin", "https://github.com/ahpxna/open-agent-bridge.git"]);
      git(["checkout", "--quiet", "--detach", head]);

      const fakeOab = join(bin, "oab");
      writeFileSync(
        fakeOab,
        [
          "#!/usr/bin/env node",
          "const prompt = process.argv.at(-1) || \"\";",
          "const hash = /SHA-256 ([a-f0-9]{64})/.exec(prompt);",
          "if (!hash) process.exit(2);",
          "const message = JSON.stringify({ verdict: \"PASS\", findings: [], reviewed_diff_sha256: hash[1] });",
          "const events = [",
          "  { type: \"thread.started\", thread_id: \"11111111-1111-4111-8111-111111111111\" },",
          "  { type: \"turn.started\", turn_id: \"22222222-2222-4222-8222-222222222222\" },",
          "  { type: \"item.completed\", item: { id: \"3\", type: \"agent_message\", text: message } },",
          "  { type: \"turn.completed\", turn_id: \"22222222-2222-4222-8222-222222222222\" }",
          "];",
          "for (const event of events) process.stdout.write(JSON.stringify(event) + String.fromCharCode(10));",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      chmodSync(fakeOab, 0o755);
      const originalPath = process.env.PATH ?? "";
      vi.stubEnv("PATH", bin + delimiter + originalPath);

      const input = {
        cwd: project,
        repo: "ahpxna/open-agent-bridge",
        base,
        head,
        baselineFailures: ["tests/test_old.py::test_old"],
        testCommand: "printf 'OAB_FAIL tests/test_old.py::test_old\\n'; exit 1",
        reviewPrompt: "Review the exact change for actionable defects.",
      };
      const baselineResult = await verifyPr(input, () => undefined);
      expect(baselineResult).toMatchObject({
        testStatus: "passed",
        reviewStatus: "passed",
        newFailures: [],
        findings: [],
      });

      const runnerErrorCommand = [
        "printf '%s\\n' 'OAB_FAIL tests/test_old.py::test_old'",
        "printf '%s\\n' 'runner error: harness crashed'",
        "exit 1",
      ].join("; ");
      const unexplainedResult = await verifyPr(
        { ...input, testCommand: runnerErrorCommand },
        () => undefined,
      );
      expect(unexplainedResult.testStatus).toBe("error");
      expect(unexplainedResult.reviewStatus).toBe("passed");
      expect(unexplainedResult.error).toContain("runner or infrastructure failure");
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
