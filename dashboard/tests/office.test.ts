import { describe, expect, it } from "vitest";
import { BOSS_SLOTS, STAFF_SLOTS, nearestFloor, officeRoster, walkingPath, type LiveOfficeAgent } from "../src/components/company/office";

function agent(id: string, twin: "cli" | "desktop", project = "a"): LiveOfficeAgent {
  return {
    id, kind: "boss", name: "Codex", provider: "codex", roleLabel: "Boss",
    codexTwin: twin, bossRole: twin === "cli" ? "codex-cli" : "codex",
    projectName: project, projectPath: "/" + project, chatId: "chat-" + id,
    online: true, busy: false, resting: false, currentTask: "",
  };
}

describe("office floor", () => {
  it("groups Codex across projects while retaining the exact chosen session", () => {
    const old = { ...agent("old", "desktop"), online: false };
    const first = agent("one", "cli");
    const second = { ...agent("two", "cli", "b"), busy: true };
    const desktop = agent("desktop", "desktop");
    const agents = [old, first, second, desktop];
    const all = officeRoster(agents, "", false, "", []);
    expect(all.sessions).toHaveLength(3);
    expect(all.representatives).toEqual([second, desktop]);
    expect(officeRoster(agents, "", false, first.id, []).representatives).toEqual([first, second, desktop]);
    expect(officeRoster(agents, "b", true, "", []).sessions).toEqual([second]);
    expect(officeRoster(agents, "", true, old.id, []).representatives).toContain(old);
  });

  it("never promotes an ambiguous ID and keeps assigned staff separate from old sessions", () => {
    const same = agent("same", "desktop");
    const staff = { ...agent("bot", "cli"), kind: "staff" as const, provider: "chatgpt" as const,
      online: false, assigned: true };
    expect(officeRoster([same, same, staff], "", false, "", []).sessions).toEqual([staff]);
  });

  it("connects every workstation to the lounge through the doors", () => {
    const goal = { c: 34, r: 26 };
    for (const desk of [...BOSS_SLOTS, ...STAFF_SLOTS]) {
      const path = walkingPath(desk, goal);
      expect(path.at(-1)).toEqual(goal);
      let previous = desk;
      for (const point of path) {
        expect(Math.hypot(point.c - previous.c, point.r - previous.r)).toBe(1);
        if (point.r === 10 || point.r === 20) expect(point.c).toBeGreaterThan(15);
        if (point.r === 10 || point.r === 20) expect(point.c).toBeLessThan(20);
        expect(nearestFloor(point)).toEqual(point);
        previous = point;
      }
    }
  });

  it("rejects off-map drops and finds clear space around desks and occupied seats", () => {
    expect(nearestFloor({ c: -1, r: 1 })).toBeUndefined();
    const chair = { c: 12, r: 5 };
    const desk = { c: 12, r: 4 };
    const target = nearestFloor(desk, [chair]);
    expect(target).toBeDefined();
    expect(target).not.toEqual(chair);
    expect(target).not.toEqual(desk);
  });
});
