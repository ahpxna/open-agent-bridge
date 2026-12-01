import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { matchProjectSelector } from "../mcp/adapter.js";

const session = (projectPath: string, projectName = "") => ({ projectPath, projectName });

describe("message_client_session project selector", () => {
  it("matches a path exactly, never a parent, child or sibling folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "oab-selector-"));
    try {
      const cha = join(dir, "2026-10-19", "cha");
      mkdirSync(join(cha, "sub"), { recursive: true });mkdirSync(join(dir, "2026-10-19", "chat"));
      symlinkSync(cha, join(dir, "link"));
      const tracker = session(cha, "cha"), parent = session(join(dir, "2026-10-19")), child = session(join(cha, "sub")), sibling = session(join(dir, "2026-10-19", "chat"));
      const all = [tracker, parent, child, sibling];
      expect(matchProjectSelector(all, cha)).toEqual([tracker]);
      expect(matchProjectSelector(all, cha + "/")).toEqual([tracker]);
      expect(matchProjectSelector(all, join(dir, "link"))).toEqual([tracker]);
      expect(matchProjectSelector(all, join(dir, "2026-10-19", "ch"))).toEqual([]);
      expect(matchProjectSelector([session(join(homedir(), "job-apply-os"))], "~/job-apply-os")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches a bare name against the project name or folder name, ignoring case, not as a substring", () => {
    const appos = session("/Users/example/job-apply-os", "job-apply-os"), source = session("/Users/example/AgentBridge/source", "Agent Bridge");
    expect(matchProjectSelector([appos, source], "JOB-APPLY-OS")).toEqual([appos]);
    expect(matchProjectSelector([appos, source], "agent bridge")).toEqual([source]);
    expect(matchProjectSelector([appos, source], "source")).toEqual([source]);
    expect(matchProjectSelector([appos, source], "apply")).toEqual([]);
    expect(matchProjectSelector([appos, session("", "")], " ")).toEqual([]);
  });
});
