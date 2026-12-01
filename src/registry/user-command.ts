import { execFile } from "node:child_process";
import type { RegistryEntry } from "../types/index.js";

/** What `oab order` sends: the user's own words plus optional orchestration fields. */
export interface UserCommandInput { text: string; project?: string; to?: string; done?: string; scope?: string; worker?: string; }

const trim = (s?: string) => (s ?? "").replace(/\/+$/, "");

/** The project's live chat that owns the work: a Claude chat first, else a Codex chat. */
export function pickCommandTarget(entries: RegistryEntry[], project: string): RegistryEntry | undefined {
  const chats = entries.filter(e => e.entryType === "client" && e.healthy !== false && trim(e.projectPath) === trim(project));
  return chats.find(e => e.sessionContext?.provider === "claude") ?? chats.find(e => e.sessionContext?.provider === "codex");
}

/** The user's words in the standard orchestration form the chats already act on. */
export function formatUserCommand(c: UserCommandInput, project: string): string {
  return [
    `LỆNH USER (từ xa): ${c.text.trim()}`,
    `Project: ${project}`,
    c.done ? `Xong khi: ${c.done.trim()}` : "",
    c.scope ? `Phạm vi: ${c.scope.trim()}` : "",
    c.worker ? `Giao cho: ${c.worker.trim()}` : "",
    "Cách làm: theo argon-workflow (argon_project → argon_plan → argon_submit → argon_change); việc nhỏ thì tự làm. Báo kết quả về tracker.",
  ].filter(Boolean).join("\n");
}

/** A macOS dialog in the user's session: only a click there makes the text the user's command. */
export function confirmOnMac(prompt: string, timeoutSec = 120): Promise<boolean> {
  const script = ["on run argv", `display dialog (item 1 of argv) with title "Agent Bridge" buttons {"Huỷ", "Gửi"} default button "Gửi" cancel button "Huỷ" giving up after ${timeoutSec}`, "end run"];
  return new Promise(resolve => {
    execFile("osascript", [...script.flatMap(l => ["-e", l]), "--", prompt.slice(0, 1500)], { timeout: (timeoutSec + 10) * 1000 },
      (err, out) => resolve(!err && /button returned:Gửi/.test(out) && !/gave up:true/.test(out)));
  });
}
