import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { docPaths, logEntry, markInReview, saveTasks, setTaskStatusText, tasksPath, totalCost, upsertTaskText, type FlowDeps, type PlannedTask } from "@flows/core";
import { commentOnIssue, mergeComment, openPullRequest, pullRequestFor, reviewComment } from "../issues";
import type { LangGraphRunnableConfig } from "@langchain/langgraph";
import { baseMoved, mergeWorktree, pushForReview, removeWorktree, removeWorktreeKeepBranch, snapshotWork, startBaseMerge } from "../agents/claude-code";
import type { DeliveryState, DeliveryUpdate } from "../state";
import { appendJournal } from "../walkthrough";
import { decisionNote, findingLabel, findingNote, openItems } from "./review";
import { describeCheck, runCommand } from "./run-checks";
import { gate, openDecisions, raisedLimit, roundOf, say } from "./shared";

/**
 * Which open comments a "fix" at the merge gate sends back. No notes: all of
 * them. Leading numbers, such as "1,3: also rename the helper": those, plus
 * the text. Text alone: just the text.
 */
export function pickComments(comments: string[], notes: string | undefined, asNote: (text: string) => string = (t) => t): string[] {
  const text = (notes ?? "").trim();
  if (!text) return comments;
  const m = text.match(/^([\d,\s]+)(?::\s*([\s\S]*))?$/) ?? text.match(/^([\d,\s]+):\s*([\s\S]*)$/);
  if (!m) return [asNote(text)];
  const picked = m[1]!.split(/[,\s]+/).filter(Boolean).map((n) => comments[Number(n) - 1]).filter((c): c is string => !!c);
  return m[2]?.trim() ? [...picked, asNote(m[2].trim())] : picked;
}

/**
 * The comments a fix sends. With no notes, all of them, except after a merge
 * that didn't land: then the fix is for the merge, and comments go only when
 * you pick them. In repo-dashboard, T-101's merge fix took its five minor
 * comments along, as a round's worth of work nobody asked for.
 */
export function fixComments(comments: string[], notes: string | undefined, mergeProblem: boolean, asNote: (text: string) => string = (t) => t): string[] {
  if (mergeProblem && !notes?.trim()) return [];
  return pickComments(comments, notes, asNote);
}

/**
 * The fix note after `startBaseMerge` ran: for a merge that didn't land, with
 * its problem, or for a base that moved on before a fix round, without one.
 */
export function mergeFixNote(base: string, conflicts: string[], problem?: string): string {
  const why = problem ? `The merge gate couldn't merge this branch: ${problem}.` : `${base} moved on since this task started, so it is merged in before this round.`;
  return conflicts.length
    ? `${why} ${base} is now being merged in, and these files have git conflict markers: ${conflicts.join(", ")}. ` +
        `Resolve every marker, keeping what both sides meant: ${base}'s side comes from tasks merged since this one started, so keep their changes and fit this task's work around them. ` +
        `Don't run git; the merge gate commits the result.`
    : `${why} ${base} is now merged in without conflicts; make the checks pass on the result.`;
}

/**
 * Merges the base into the worktree before a fix round, when the last merge
 * didn't land or the base has moved on since. One round then settles the
 * conflicts and the comments together, instead of the comments first and
 * the conflicts at the next merge. Returns the note for the agent and the
 * snapshot right after the merge, which the next review measures from, so
 * reviewers read the agent's resolution and edits and not what came in
 * from the base. Nothing when the base hasn't moved.
 */
export function mergeBaseForFix(
  s: Pick<DeliveryState, "workdir" | "base" | "mergeProblem" | "task">,
  git = { baseMoved, startBaseMerge, snapshotWork },
): { note: string; tree: string } | undefined {
  if (!s.workdir || !(s.mergeProblem || git.baseMoved(s.workdir, s.base))) return undefined;
  const conflicts = git.startBaseMerge(s.workdir, s.base, `${s.task.id}: ${s.task.title}`);
  return { note: mergeFixNote(s.base, conflicts, s.mergeProblem), tree: git.snapshotWork(s.workdir) };
}

/**
 * Human gate, always open at the end. merge commits the worktree on
 * flows/<task>, fast-forwards the base to it, removes the worktree and branch
 * and adds the walkthrough to the journal. A merge that doesn't land, such as
 * one that conflicts with a base that moved on, sets `mergeProblem` and
 * opens the gate again; nothing counts as merged until the base has it; fix sends the review comments you pick back to the agent for
 * `delivery.retryAttempts` more attempts, after merging in a base that moved on; reject ends the run.
 *
 * Reads `walkthrough`, `review`, `checks`, `ledger`, `workdir` and `log`.
 * Writes `outcome`, or `attemptLimit`, `budgetFrom` and `fixNotes` on a fix,
 * and `reviewedTree` when the fix merged the base in.
 */
export const approveMerge =
  (deps: FlowDeps) =>
  async (s: DeliveryState, config?: LangGraphRunnableConfig): Promise<DeliveryUpdate> => {
    // A shadow delivery stops here: its diff is the result, and nothing lands.
    if (s.shadow) return { outcome: "shadow", log: [logEntry("delivery.approveMerge", { note: "shadow delivery: not merged" })] };
    const comments = (s.review?.findings ?? []).map(findingNote);
    const finish = s.finish ?? deps.config.delivery.finish ?? "merge";
    const land = finish === "pr" ? "pr" : "merge";
    const d = gate({
      gate: "approve-merge",
      title: finish === "pr" ? `Open a pull request for ${s.task.id}?` : `Merge ${s.task.id}?`,
      detailPath: s.walkthrough?.path,
      summary: [
        ...(s.walkthrough?.gist ? [s.walkthrough.gist, ""] : []),
        ...(s.walkthrough?.howItWorks ? ["How it works:", "", s.walkthrough.howItWorks, ""] : []),
        `${s.task.title}: ${roundOf(s)} round(s), $${totalCost(s.log).toFixed(2)} in model calls`,
        `Checks: ${s.checks?.results.length ? s.checks.results.map(describeCheck).join("  ") : s.checks ? "skipped" : "not run"}`,
        `Review: ${s.review?.verdict ?? "not run"} (${s.review?.reason ?? ""})`,
        ...(s.workdir ? [`Branch: flows/${s.task.id} in ${s.workdir}`] : []),
        ...(comments.length ? ["", "Open review comments:", ...comments.map((c, i) => `  ${i + 1}. ${c}`)] : []),
        ...(openItems(s.ledger ?? []).length ? ["", "Declined or in conflict, from any round:", ...openItems(s.ledger ?? []).map((o) => `  ${o}`)] : []),
        ...(comments.length
          ? [
              "",
              s.mergeProblem
                ? `fix sends only the merge for ${deps.config.delivery.retryAttempts} more attempt(s); add "1,3" to send comments too, or your own text.`
                : `fix sends comments back for ${deps.config.delivery.retryAttempts} more attempt(s): no notes for all, "1,3" for some, or your own text.`,
            ]
          : []),
        ...(finish === "pr" ? ["", `pr pushes flows/${s.task.id} and opens a pull request into ${s.base}; the task is done once it merges (flows tasks --sync).`] : []),
        ...(s.mergeProblem
          ? [
              "",
              `The last ${finish === "pr" ? "pull request" : "merge"} didn't land: ${s.mergeProblem}.`,
              `${land} tries again, after you fix it in ${s.workdir ?? "the worktree"}. fix merges ${s.base} into the branch and sends the agent what's left to resolve.`,
            ]
          : []),
      ].join("\n"),
      options: comments.length || s.mergeProblem ? [land, "fix", "reject"] : [land, "reject"],
    });
    if (d.decision === "fix") {
      const baseMerge = mergeBaseForFix(s);
      const mergeNote = baseMerge ? [baseMerge.note] : [];
      const picked = fixComments(comments, d.notes, !!s.mergeProblem, (t) => decisionNote(s.ledger ?? [], t));
      return {
        mergeProblem: undefined,
        attemptLimit: raisedLimit(deps, s),
        budgetFrom: totalCost(s.log),
        fixNotes: [...mergeNote, ...picked],
        ...(baseMerge ? { reviewedTree: baseMerge.tree } : {}),
        // Kept, so explainWork can reuse it when the fix only touches comments.
        log: [logEntry("delivery.approveMerge", { note: baseMerge ? `fix, after merging in the newer ${s.base}` : "fix" })],
      };
    }
    const followUps = () => [
      ...(s.review?.findings ?? []).map((f) => `${findingLabel(f)} ${f.title}${f.file ? ` (\`${f.file}${f.line ? `:${f.line}` : ""}\`)` : ""}`),
      ...openDecisions(s.ledger ?? []),
      ...(s.flaky ?? []).map((f) => `[flaky check] ${f}`),
    ];
    if (d.decision === "pr") return openForReview(deps, s, followUps(), config);
    // merge commits the worktree on flows/<task> and fast-forwards the base to
    // it, merging in a base that moved on first. Pushing stays with you (see docs/wiring.md, step 5).
    const merged = d.decision === "merge";
    const notes = [d.decision];
    let landed = merged && !deps.offline;
    let problem: string | undefined;
    let mergedCommit: string | undefined;
    // A plan inside the repo gets the status in the merge commit itself.
    const statusFile = landed && s.workdir ? taskStatusFile(deps, s.workdir) : undefined;
    // A shaped or ad hoc task goes in whole, since the list has an older version of it or none.
    const rewrite = !!s.shape?.applied;
    if (statusFile?.inRepo && recordDone(statusFile.path, s.task, rewrite)) notes.push(`marked ${s.task.id} done`);
    if (landed && s.workdir) {
      // When the base moved on, the merged result is new code: the checks run on it again.
      const verify = async (dir: string) => {
        for (const command of deps.config.delivery.checks) {
          say(config, `      ${s.base} moved on; running ${command} on the merged result`);
          if ((await runCommand(command, dir)).code !== 0) return `${command} failed`;
        }
        return undefined;
      };
      const r = await mergeWorktree(deps.config.repoDir, s.workdir, s.task.id, s.base, `${s.task.id}: ${s.task.title}`, verify);
      landed = r.merged;
      mergedCommit = r.commit;
      if (!r.merged) problem = r.why ?? "the merge failed";
      const line = r.merged
        ? `committed ${r.commit?.slice(0, 7)} on flows/${s.task.id} and merged it into ${s.base}${r.caughtUp ? `, after merging in the newer ${s.base} and passing the checks again` : ""}`
        : `${r.commit ? `committed ${r.commit.slice(0, 7)} on flows/${s.task.id}, but ` : ""}not merged into ${s.base}: ${r.why}. ` +
          `The merge gate opens again: fix it in ${s.workdir} and merge, or choose fix to have the agent resolve it`;
      say(config, `      ${line}`);
      notes.push(line);
      if (r.merged) {
        const c = removeWorktree(deps.config.repoDir, s.workdir, s.task.id, s.base);
        const cleanup = c.removed
          ? `removed the worktree and branch flows/${s.task.id}`
          : `kept the worktree in ${s.workdir}: ${c.why}`;
        say(config, `      ${cleanup}`);
        notes.push(cleanup);
      }
    }
    if (landed && statusFile && !statusFile.inRepo) {
      if (deps.config.tasks?.store === "github") notes.push(...closeTaskIssue(deps, s.task, rewrite));
      else if (recordDone(statusFile.path, s.task, rewrite)) notes.push(`marked ${s.task.id} done`);
    }
    if (landed && s.task.issue && !deps.offline && deps.config.delivery.issueComments !== false) {
      const pr = pullRequestFor(`flows/${s.task.id}`, deps.config.repoDir);
      notes.push(commentOnIssue(s.task.issue, mergeComment(s.task, mergedCommit, s.base, pr), deps.config.repoDir));
    }
    if (landed) {
      const after = await runAfterMerge(deps.config.delivery.afterMerge, deps.config.repoDir, (line) => say(config, `      ${line}`));
      if (after) notes.push(after);
    }
    const journal = landed && s.walkthrough ? appendJournal(deps, s.task, s.walkthrough, s.runId, followUps()) : undefined;
    if (journal) notes.push("journal updated");
    const log = [logEntry("delivery.approveMerge", { note: notes.join(", ") })];
    // A merge that didn't land isn't an outcome: the gate opens again with the reason.
    if (problem) return { mergeProblem: problem, log };
    return { outcome: merged ? "merged" : "rejected", mergeProblem: undefined, log };
  };

/**
 * `pr` at the merge gate: commits the worktree, merges in a base that moved
 * on and runs the checks on the result, pushes `flows/<task>` and opens a
 * pull request whose body is the walkthrough. A plan inside the repo gets
 * the task marked done in the branch, so the status lands with the merge.
 * The worktree goes and the branch stays. A push or pull request that
 * fails opens the gate again with the reason, as a merge that didn't land does.
 */
async function openForReview(deps: FlowDeps, s: DeliveryState, followUps: string[], config?: LangGraphRunnableConfig): Promise<DeliveryUpdate> {
  const notes = ["pr"];
  if (deps.offline || !s.workdir) return { outcome: "pr-opened", log: [logEntry("delivery.approveMerge", { note: "pr, offline: nothing pushed" })] };
  const statusFile = taskStatusFile(deps, s.workdir);
  if (statusFile.inRepo && recordDone(statusFile.path, s.task, !!s.shape?.applied)) notes.push(`marked ${s.task.id} done in the branch`);
  const verify = async (dir: string) => {
    for (const command of deps.config.delivery.checks) {
      say(config, `      ${s.base} moved on; running ${command} on the merged result`);
      if ((await runCommand(command, dir)).code !== 0) return `${command} failed`;
    }
    return undefined;
  };
  const r = await pushForReview(deps.config.repoDir, s.workdir, s.task.id, s.base, `${s.task.id}: ${s.task.title}`, verify);
  if (!r.pushed) {
    const why = r.why ?? "the push failed";
    notes.push(`not pushed: ${why}`);
    return { mergeProblem: why, log: [logEntry("delivery.approveMerge", { note: notes.join(", ") })] };
  }
  notes.push(`pushed flows/${s.task.id}${r.caughtUp ? ` after merging in the newer ${s.base} and passing the checks again` : ""}`);
  const body = prBody(s, followUps);
  const pr = openPullRequest(s.task, s.base, body, deps.config.repoDir);
  if (!pr.url) {
    const why = `pushed flows/${s.task.id}, but couldn't open a pull request: ${pr.why}`;
    notes.push(why);
    return { mergeProblem: why, log: [logEntry("delivery.approveMerge", { note: notes.join(", ") })] };
  }
  say(config, `      opened ${pr.url}`);
  notes.push(`opened ${pr.url}`);
  if (s.task.issue && deps.config.delivery.issueComments !== false) notes.push(commentOnIssue(s.task.issue, reviewComment(s.task, pr.url), deps.config.repoDir));
  if (s.task.issue && deps.config.tasks?.store === "github") {
    try {
      markInReview(deps.config, s.task.issue.number, true);
      notes.push(`labelled #${s.task.issue.number} in review`);
    } catch (e: any) {
      notes.push(`couldn't label #${s.task.issue.number}: ${String(e?.stderr ?? e?.message).split("\n")[0]}`);
    }
  }
  if (s.walkthrough && appendJournal(deps, s.task, s.walkthrough, s.runId, [`[pull request] ${pr.url}`, ...followUps])) notes.push("journal updated");
  const c = removeWorktreeKeepBranch(deps.config.repoDir, s.workdir);
  notes.push(c.removed ? `removed the worktree, kept flows/${s.task.id} for the pull request` : `kept the worktree in ${s.workdir}: ${c.why}`);
  return { outcome: "pr-opened", pullRequest: pr.url, mergeProblem: undefined, log: [logEntry("delivery.approveMerge", { note: notes.join(", ") })] };
}

/** The pull request's body: the walkthrough, then what the review left open. */
export function prBody(s: Pick<DeliveryState, "walkthrough" | "task">, followUps: string[]): string {
  const walkthrough = s.walkthrough?.path && existsSync(s.walkthrough.path) ? readFileSync(s.walkthrough.path, "utf8").trim() : (s.walkthrough?.gist ?? s.task.title);
  return [walkthrough, ...(followUps.length ? ["", "## Left open by the review", "", ...followUps.map((f) => `- ${f}`)] : [])].join("\n");
}

/**
 * Where the merged task's status goes: the worktree's copy of
 * `plan/tasks.yaml` when the plan lives in the repo, so the merge commit
 * carries it, or the separate artifacts folder after the merge lands.
 */
export function taskStatusFile(deps: FlowDeps, workdir: string): { path: string; inRepo: boolean } {
  // Task issues hold the status; the cache only mirrors them.
  if (deps.config.tasks?.store === "github") return { path: tasksPath(deps.config), inRepo: false };
  const rel = relative(deps.config.repoDir, deps.config.artifactsDir);
  const inRepo = !rel.startsWith("..") && !isAbsolute(rel);
  return { path: inRepo ? join(workdir, rel, docPaths(deps.config).tasks) : tasksPath(deps.config), inRepo };
}

/**
 * Marks the task done in the task list. A task the list doesn't have yet,
 * such as an ad hoc one, is added; with `rewrite`, as for a shaped task, its
 * whole entry is replaced. The file is created when there is none. False
 * when it can't be written.
 */
export function recordDone(path: string, task: PlannedTask, rewrite = false): boolean {
  try {
    const next = doneText(existsSync(path) ? readFileSync(path, "utf8") : "tasks:\n", task, rewrite);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, next);
    return true;
  } catch {
    return false;
  }
}

/** A task list's text with the task marked done, added when the list doesn't have it, or rewritten whole with `rewrite`. */
export function doneText(text: string, task: PlannedTask, rewrite = false): string {
  const has = new RegExp(`^  - id: ["']?${task.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?\\s*$`, "m").test(text);
  return has && !rewrite ? setTaskStatusText(text, task.id, "done") : upsertTaskText(text, { ...task, status: "done" });
}

/** With task issues: closes the merged task's issue, creating it first for an ad hoc task. Returns what happened. */
export function closeTaskIssue(deps: FlowDeps, task: PlannedTask, rewrite = false): string[] {
  const cache = tasksPath(deps.config);
  try {
    return saveTasks(deps.config, doneText(existsSync(cache) ? readFileSync(cache, "utf8") : "tasks:\n", task, rewrite));
  } catch (e: any) {
    return [`couldn't close ${task.id}'s issue: ${String(e?.stderr ?? e?.message).split("\n")[0]}`];
  }
}

/** Sets the task's status to done. False when the file or the task isn't there. */
export function markDone(path: string, taskId: string): boolean {
  if (!existsSync(path)) return false;
  try {
    writeFileSync(path, setTaskStatusText(readFileSync(path, "utf8"), taskId, "done"));
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs `delivery.afterMerge` in the repo, in order, and stops at the first
 * failure. The merge already landed, so a failure doesn't undo it: the note
 * names the command and its last output line for you to fix by hand.
 * Returns undefined when there is nothing to run.
 */
export async function runAfterMerge(
  commands: string[],
  cwd: string,
  onLine: (line: string) => void = () => {},
  run: (command: string, cwd: string) => Promise<{ code: number; output: string }> = runCommand,
): Promise<string | undefined> {
  if (!commands.length) return undefined;
  for (const command of commands) {
    onLine(`running ${command}`);
    const { code, output } = await run(command, cwd);
    if (code !== 0) {
      const last = output.trim().split("\n").pop()?.trim() ?? "";
      return `after merge, ${command} failed (exit ${code})${last ? `: ${last.slice(0, 200)}` : ""}; run it in ${cwd}`;
    }
  }
  return `after merge, ran ${commands.join(", ")}`;
}
