/**
 * GitHub issues behind ad hoc tasks, through the `gh` command and your own
 * login: `flows deliver --issue 123` reads the issue, and delivery comments
 * on it when work starts and when it merges, naming the pull request when
 * one exists for the task's branch. A failed comment never stops a run;
 * the run's log says what went wrong.
 */
import { execFileSync } from "node:child_process";
import type { IssueRef, PlannedTask } from "@flows/core";

export type Issue = IssueRef & { title: string; body: string };

/** Runs `gh` in the repo, so it picks the repo's GitHub remote. */
type Gh = (args: string[], cwd: string, input?: string) => string;
const gh: Gh = (args, cwd, input) =>
  execFileSync("gh", args, { cwd, encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], timeout: 30_000 }).trim();

/** The issue `ref` names: a number, `#123` or a URL. Throws with gh's own message when it can't be read. */
export function readIssue(ref: string, repoDir: string, run: Gh = gh): Issue {
  const id = ref.replace(/^#/, "");
  let out: string;
  try {
    out = run(["issue", "view", id, "--json", "number,title,body,url"], repoDir);
  } catch (e: any) {
    throw new Error(`can't read issue ${ref} with gh: ${String(e?.stderr ?? e?.message ?? e).trim().split("\n")[0]}`);
  }
  const j = JSON.parse(out) as { number: number; title: string; body?: string; url: string };
  return { number: j.number, url: j.url, title: j.title, body: j.body ?? "" };
}

/** Posts a comment on the task's issue. Returns what happened, for the run's log. */
export function commentOnIssue(issue: IssueRef, body: string, repoDir: string, run: Gh = gh): string {
  try {
    run(["issue", "comment", issue.url || String(issue.number), "--body-file", "-"], repoDir, body);
    return `commented on issue #${issue.number}`;
  } catch (e: any) {
    return `couldn't comment on issue #${issue.number}: ${String(e?.stderr ?? e?.message ?? e).trim().split("\n")[0]}`;
  }
}

/** The open pull request for `branch`, if there is one. */
export function pullRequestFor(branch: string, repoDir: string, run: Gh = gh): string | undefined {
  try {
    const list = JSON.parse(run(["pr", "list", "--head", branch, "--state", "all", "--json", "url", "--limit", "1"], repoDir)) as { url: string }[];
    return list[0]?.url;
  } catch {
    return undefined;
  }
}

/**
 * Opens a pull request from `flows/<task>` into `base`, or returns the open
 * one the branch already has. The title is the task's; the body is yours to
 * pass, such as the walkthrough. A task from an issue closes it on merge.
 */
export function openPullRequest(task: PlannedTask, base: string, body: string, repoDir: string, run: Gh = gh): { url?: string; why?: string } {
  const branch = `flows/${task.id}`;
  try {
    const open = JSON.parse(run(["pr", "list", "--head", branch, "--state", "open", "--json", "url", "--limit", "1"], repoDir)) as { url: string }[];
    if (open[0]) return { url: open[0].url };
    const full = task.issue ? `${body}\n\nCloses #${task.issue.number}` : body;
    const url = run(["pr", "create", "--base", base, "--head", branch, "--title", `${task.id}: ${task.title}`, "--body-file", "-"], repoDir, full);
    return { url: url.split("\n").pop()!.trim() };
  } catch (e: any) {
    return { why: String(e?.stderr ?? e?.message ?? e).trim().split("\n")[0] };
  }
}

/** A pull request's state: OPEN, MERGED or CLOSED, or undefined when gh can't read it. */
export function pullRequestState(url: string, repoDir: string, run: Gh = gh): "OPEN" | "MERGED" | "CLOSED" | undefined {
  try {
    return (JSON.parse(run(["pr", "view", url, "--json", "state"], repoDir)) as { state: "OPEN" | "MERGED" | "CLOSED" }).state;
  } catch {
    return undefined;
  }
}

/** The comment when a pull request opens for the task. */
export const reviewComment = (task: PlannedTask, url: string) => `${task.id} is ready for review: ${url}`;

/** The comment when work starts: the task as delivery will build it, which may sharpen what the issue said. */
export function startComment(task: PlannedTask): string {
  return [
    `Work started on this as ${task.id}: ${task.title}.`,
    "",
    "It is done when:",
    ...task.acceptanceCriteria.map((c) => `- ${c}`),
    ...(task.outOfScope?.length ? ["", "Out of scope:", ...task.outOfScope.map((c) => `- ${c}`)] : []),
  ].join("\n");
}

/** The comment when the work merges. */
export function mergeComment(task: PlannedTask, commit: string | undefined, base: string, pullRequest?: string): string {
  return `${task.id} merged into ${base}${commit ? ` as ${commit.slice(0, 7)}` : ""}.${pullRequest ? ` Pull request: ${pullRequest}` : ""}`;
}

/** An ad hoc task from a request: the first sentence as its title, the whole request as its description. */
export function adHocTask(id: string, request: string, issue?: Issue): PlannedTask {
  const text = request.trim();
  const first = text.split(/(?<=[.!?])\s|\n/)[0]!.trim();
  const title = issue?.title ?? (first.length > 80 ? `${first.slice(0, 77)}...` : first);
  return {
    id,
    title,
    description: issue ? `${issue.title}\n\n${issue.body}`.slice(0, 4000).trim() : text,
    requirementIds: [],
    adrRefs: [],
    dependsOn: [],
    acceptanceCriteria: [],
    // A placeholder, not a judgment: shaping drafts the risk and the judge checks the plan,
    // and both may raise it. Medium here held every ad hoc plan at the gate.
    risk: "low",
    status: "todo",
    ...(issue ? { issue: { number: issue.number, url: issue.url } } : {}),
  };
}
