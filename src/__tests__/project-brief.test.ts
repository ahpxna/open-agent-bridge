import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { withBrief } from "../client/project-brief.js";

it("tells an employee the project once per chat, again after a branch change, and never a token in the remote", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-")), repo = join(dir, "app"), file = join(dir, "seen.json");
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { stdio: "ignore" });
  try {
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "a.ts"), "1");
    writeFileSync(join(repo, "package.json"), '{"description":"Photo storage"}');
    git("init", "-b", "main"); git("add", "."); git("commit", "-m", "x");
    git("remote", "add", "origin", "https://user:secret123@github.com/acme/photos.git");
    const first = withBrief("c1", "@github\nFix the bug", repo, file);
    expect(first).toBe("@github\nProject: photos (GitHub: acme/photos, branch: main (only on the user's Mac, not pushed)). Photo storage\nFolders: src\n\nFix the bug");
    expect(withBrief("c1", "Next", repo, file)).toBe("Next");
    expect(withBrief("c2", "Other chat", repo, file)).toContain("acme/photos");
    git("checkout", "-b", "fix");
    expect(withBrief("c1", "Next", repo, file)).toContain("branch: fix");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
