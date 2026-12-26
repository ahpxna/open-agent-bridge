// What an employee must know about the repo a job is about: it sees neither the Mac nor the chat that asks.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { jobsDir } from "../shared/job-log.js";

const KEEP_CHATS = 500;

function git(folder: string, ...args: string[]): string {
  try { return execFileSync("git", ["-C", folder, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }).trim(); }
  catch { return ""; }
}

/** The repository of a folder, or the only one directly inside it. */
function repoOf(folder: string): string | undefined {
  const own = git(folder, "rev-parse", "--show-toplevel");
  if (own) return own === homedir() ? undefined : own;
  if (folder === homedir()) return undefined;
  try {
    const inside = readdirSync(folder).filter(n => !n.startsWith(".") && existsSync(join(folder, n, ".git")));
    return inside.length === 1 ? join(folder, inside[0]) : undefined;
  } catch { return undefined; }
}

function description(repo: string): string {
  const read = (name: string) => { try { return readFileSync(join(repo, name), "utf8"); } catch { return ""; } };
  let text = "";
  try { text = String((JSON.parse(read("package.json")) as { description?: string }).description ?? ""); } catch { /* no package.json */ }
  text ||= /^description\s*=\s*"([^"]+)"/m.exec(read("pyproject.toml"))?.[1] ?? "";
  text ||= read("README.md").split(/\n\s*\n/).find(p => /^[\p{L}*_]/u.test(p.trim())) ?? "";
  return text.replace(/[*_`]/g, "").replace(/\s+/g, " ").trim().slice(0, 200);
}

/** `about` stays the same between jobs; `now` is the state of the working copy. */
export function projectBrief(folder: string): { about: string; now: string } | undefined {
  const repo = repoOf(folder);
  if (!repo) return folder === homedir() ? undefined : { about: `Project: ${basename(folder)} (not on GitHub; you see only what is in this message).`, now: "" };
  // Only owner/name leaves the Mac: a remote URL can hold a token.
  const slug = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(git(repo, "remote", "get-url", "origin"))?.[1];
  const branch = git(repo, "branch", "--show-current"), what = description(repo);
  const top = git(repo, "ls-tree", "-d", "--name-only", "HEAD").split("\n").filter(n => n && !n.startsWith(".")).slice(0, 16).join(", ");
  const lines = (where: string) => [`Project: ${slug?.split("/")[1] ?? basename(repo)} (${where}).${what ? ` ${what}` : ""}`, ...(top ? [`Folders: ${top}`] : [])].join("\n");
  if (!slug) return { about: lines("not on GitHub; you see only what is in this message"), now: "" };
  const pushed = !!branch && !!git(repo, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`);
  const ahead = pushed && Number(git(repo, "rev-list", "--count", `origin/${branch}..HEAD`)) > 0;
  return {
    about: lines(`GitHub: ${slug}${branch ? `, branch: ${branch}${pushed ? "" : " (only on the user's Mac, not pushed)"}` : ""}`),
    now: ahead || git(repo, "status", "--porcelain") ? "The user's Mac has newer changes than GitHub: if a file looks missing or old there, say so instead of guessing." : "",
  };
}

/** Puts the brief in front of a job, once per chat and again only when the project or branch changes. */
export function withBrief(chat: string, prompt: string, folder: string, file = join(dirname(jobsDir()), "project-briefs.json")): string {
  const brief = projectBrief(folder);
  if (!brief) return prompt;
  let seen: Record<string, string> = {};
  try { seen = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>; } catch { /* first job */ }
  const mark = createHash("sha256").update(brief.about).digest("hex").slice(0, 16);
  if (seen[chat] === mark) return prompt;
  delete seen[chat];
  const next = Object.fromEntries([...Object.entries(seen), [chat, mark]].slice(-KEEP_CHATS));
  try {
    writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(next), { mode: 0o600 });
    renameSync(`${file}.${process.pid}.tmp`, file);
  } catch { /* the next job repeats the brief */ }
  // A first line like "@github" picks ChatGPT's tool and has to stay first.
  const tool = /^@\w+[ \t]*\n/.exec(prompt)?.[0] ?? "";
  return `${tool}${[brief.about, brief.now].filter(Boolean).join("\n")}\n\n${prompt.slice(tool.length)}`;
}
