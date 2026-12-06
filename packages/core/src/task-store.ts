/**
 * Tasks as GitHub issues, with `tasks.store: github` in `.flows.yaml`. Each
 * task is one issue in the repo's GitHub remote, labelled `flows:task`: the
 * title is "<id>: <title>", and the body shows the task for people, then
 * holds it whole in a fenced `flows-task` YAML block, which is what the
 * engine reads. An open issue is todo, a closed one done, and one closed
 * with `flows:dropped` dropped; `flows:in-review` marks a task whose pull
 * request is open.
 *
 * The engine reads tasks from a cache in `runs/<project>/issue-tasks.yaml`,
 * which `refreshTasks` rewrites from GitHub at the start of each command,
 * and writes through `saveTasks`, which edits the issues and then the cache.
 * Everything goes through `gh` and your own login.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import YAML from "yaml";
import { parseTasksText, tasksPath } from "./artifacts";
import type { ProjectConfig } from "./config";
import type { PlannedTask } from "./types";

export const TASK_LABEL = "flows:task";
export const DROPPED_LABEL = "flows:dropped";
export const REVIEW_LABEL = "flows:in-review";

/** Runs `gh` in the repo, so it picks the repo's GitHub remote. Tests pass a fake. */
export type GhRun = (args: string[], cwd: string, input?: string) => string;
export const ghRun: GhRun = (args, cwd, input) =>
  execFileSync("gh", args, { cwd, encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], timeout: 60_000 }).trim();

const FENCE = "```flows-task";

/** The issue body: the task for people to read, then the whole task as YAML for the engine. */
export function issueBody(task: PlannedTask): string {
  const { status: _s, issue: _i, ...rest } = task;
  const list = (xs: string[] | undefined) => (xs?.length ? xs.map((x) => `- ${x}`).join("\n") : "- (none)");
  return [
    task.description ?? "",
    "",
    "## Acceptance criteria",
    "",
    list(task.acceptanceCriteria),
    ...(task.outOfScope?.length ? ["", "## Out of scope", "", list(task.outOfScope)] : []),
    "",
    `Risk: ${task.risk}. Depends on: ${task.dependsOn.join(", ") || "nothing"}. Requirements: ${task.requirementIds.join(", ") || "none"}. Decisions: ${task.adrRefs.join(", ") || "none"}.`,
    "",
    "<!-- The engine reads the task from this block; edit it to change the task. -->",
    FENCE,
    YAML.stringify(rest).trim(),
    "```",
  ]
    .join("\n")
    .trim();
}

type GhIssue = { number: number; title: string; body: string; state: "OPEN" | "CLOSED"; url: string; labels: { name: string }[] };

/** The task an issue holds, or undefined when its body has no `flows-task` block. */
export function taskFromIssue(issue: GhIssue): PlannedTask | undefined {
  const block = issue.body.match(/```flows-task\n([\s\S]*?)\n```/)?.[1];
  if (!block) return undefined;
  const [task] = parseTasksText(YAML.stringify({ tasks: [YAML.parse(block)] }));
  if (!task) return undefined;
  const labels = new Set(issue.labels.map((l) => l.name));
  const status = issue.state === "OPEN" ? "todo" : labels.has(DROPPED_LABEL) ? "dropped" : "done";
  return { ...task, status, issue: { number: issue.number, url: issue.url } };
}

const byId = (a: PlannedTask, b: PlannedTask) => a.id.localeCompare(b.id, undefined, { numeric: true });

/** Rewrites the cache from the repo's `flows:task` issues. Returns the tasks. */
export function refreshTasks(config: ProjectConfig, gh: GhRun = ghRun): PlannedTask[] {
  const out = gh(["issue", "list", "--label", TASK_LABEL, "--state", "all", "--limit", "2000", "--json", "number,title,body,state,url,labels"], config.repoDir);
  const tasks = (JSON.parse(out) as GhIssue[]).map(taskFromIssue).filter((t): t is PlannedTask => !!t).sort(byId);
  const file = tasksPath(config);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, YAML.stringify({ tasks }));
  return tasks;
}

/**
 * Makes the issues match `text`, a whole task list: creates an issue for a
 * new task, edits one whose task changed, closes a done task's issue and
 * reopens a todo one, and closes a dropped task's issue as not planned.
 * Then rewrites the cache. Returns a line per change.
 */
export function saveTasks(config: ProjectConfig, text: string, gh: GhRun = ghRun): string[] {
  if (config.tasks?.store !== "github") {
    const file = tasksPath(config);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return [];
  }
  const cache = tasksPath(config);
  const current = new Map((existsSync(cache) ? parseTasksText(readFileSync(cache, "utf8")) : []).map((t) => [t.id, t]));
  const changes: string[] = [];
  ensureLabels(config, gh);
  for (const task of parseTasksText(text)) {
    const status = task.status ?? "todo";
    const was = current.get(task.id);
    const title = `${task.id}: ${task.title}`;
    const body = issueBody(task);
    let number = was?.issue?.number;
    if (!number) {
      const url = gh(["issue", "create", "--title", title, "--label", TASK_LABEL, "--body-file", "-"], config.repoDir, body);
      number = Number(url.trim().split("/").pop());
      changes.push(`created #${number} for ${task.id}`);
    } else if (issueBody(was!) !== body || `${was!.id}: ${was!.title}` !== title) {
      gh(["issue", "edit", String(number), "--title", title, "--body-file", "-"], config.repoDir, body);
      changes.push(`edited #${number} (${task.id})`);
    }
    const before = was?.status ?? "todo";
    if (status === before && was) continue;
    if (status === "done") {
      gh(["issue", "close", String(number), "--reason", "completed"], config.repoDir);
      changes.push(`closed #${number} (${task.id}) as done`);
    } else if (status === "dropped") {
      gh(["issue", "edit", String(number), "--add-label", DROPPED_LABEL], config.repoDir);
      gh(["issue", "close", String(number), "--reason", "not planned"], config.repoDir);
      changes.push(`closed #${number} (${task.id}) as dropped`);
    } else if (was && before !== "todo") {
      gh(["issue", "reopen", String(number)], config.repoDir);
      changes.push(`reopened #${number} (${task.id})`);
    }
  }
  refreshTasks(config, gh);
  return changes;
}

/** Marks a task's issue as in review, or no longer. */
export function markInReview(config: ProjectConfig, issue: number, on: boolean, gh: GhRun = ghRun): void {
  ensureLabels(config, gh);
  gh(["issue", "edit", String(issue), on ? "--add-label" : "--remove-label", REVIEW_LABEL], config.repoDir);
}

const made = new Set<string>();
function ensureLabels(config: ProjectConfig, gh: GhRun): void {
  if (made.has(config.repoDir)) return;
  for (const [name, color, about] of [
    [TASK_LABEL, "0e8a16", "A task the flow engine plans and delivers"],
    [DROPPED_LABEL, "cccccc", "A task an amendment dropped"],
    [REVIEW_LABEL, "fbca04", "A task whose pull request is open"],
  ]) {
    try {
      gh(["label", "create", name!, "--color", color!, "--description", about!, "--force"], config.repoDir);
    } catch {
      // A label that can't be made only costs the filter; the issues still work.
    }
  }
  made.add(config.repoDir);
}
