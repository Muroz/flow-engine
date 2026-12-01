import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { logEntry, setTaskStatusText, tasksPath, totalCost, type FlowDeps } from "@flows/core";
import type { LangGraphRunnableConfig } from "@langchain/langgraph";
import { mergeWorktree, removeWorktree } from "../agents/claude-code";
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
 * Human gate, always open at the end. merge commits the worktree on
 * flows/<task>, fast-forwards the base to it, removes the worktree and branch
 * and adds the walkthrough to the journal; fix sends the review comments you pick back to the agent for
 * `delivery.retryAttempts` more attempts; reject ends the run.
 *
 * Reads `walkthrough`, `review`, `checks`, `ledger`, `workdir` and `log`.
 * Writes `outcome`, or `attemptLimit`, `budgetFrom` and `fixNotes` on a fix.
 */
export const approveMerge =
  (deps: FlowDeps) =>
  async (s: DeliveryState, config?: LangGraphRunnableConfig): Promise<DeliveryUpdate> => {
    const comments = (s.review?.findings ?? []).map(findingNote);
    const d = gate({
      gate: "approve-merge",
      title: `Merge ${s.task.id}?`,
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
          ? ["", `fix sends comments back for ${deps.config.delivery.retryAttempts} more attempt(s): no notes for all, "1,3" for some, or your own text.`]
          : []),
      ].join("\n"),
      options: comments.length ? ["merge", "fix", "reject"] : ["merge", "reject"],
    });
    if (d.decision === "fix") {
      return {
        attemptLimit: raisedLimit(deps, s),
        budgetFrom: totalCost(s.log),
        fixNotes: pickComments(comments, d.notes, (t) => decisionNote(s.ledger ?? [], t)),
        // Kept, so explainWork can reuse it when the fix only touches comments.
        log: [logEntry("delivery.approveMerge", { note: "fix" })],
      };
    }
    // merge commits the worktree on flows/<task> and fast-forwards the base to
    // it, merging in a base that moved on first. Pushing stays with you (see docs/wiring.md, step 5).
    const merged = d.decision === "merge";
    const notes = [d.decision];
    let landed = merged && !deps.offline;
    // A plan inside the repo gets the status in the merge commit itself.
    const statusFile = landed && s.workdir ? taskStatusFile(deps, s.workdir) : undefined;
    if (statusFile?.inRepo && markDone(statusFile.path, s.task.id)) notes.push(`marked ${s.task.id} done`);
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
      const line = r.merged
        ? `committed ${r.commit?.slice(0, 7)} on flows/${s.task.id} and merged it into ${s.base}${r.caughtUp ? `, after merging in the newer ${s.base} and passing the checks again` : ""}`
        : `${r.commit ? `committed ${r.commit.slice(0, 7)} on flows/${s.task.id}, but ` : ""}not merged into ${s.base}: ${r.why}. ` +
          `Fix it in ${s.workdir}, then finish with: git -C ${deps.config.repoDir} merge flows/${s.task.id}`;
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
    const followUps = [
      ...(s.review?.findings ?? []).map((f) => `${findingLabel(f)} ${f.title}${f.file ? ` (\`${f.file}${f.line ? `:${f.line}` : ""}\`)` : ""}`),
      ...openDecisions(s.ledger ?? []),
    ];
    if (landed && statusFile && !statusFile.inRepo && markDone(statusFile.path, s.task.id)) notes.push(`marked ${s.task.id} done`);
    if (landed) {
      const after = await runAfterMerge(deps.config.delivery.afterMerge, deps.config.repoDir, (line) => say(config, `      ${line}`));
      if (after) notes.push(after);
    }
    const journal = landed && s.walkthrough ? appendJournal(deps, s.task, s.walkthrough, s.runId, followUps) : undefined;
    if (journal) notes.push("journal updated");
    return {
      outcome: merged ? "merged" : "rejected",
      log: [logEntry("delivery.approveMerge", { note: notes.join(", ") })],
    };
  };

/**
 * Where the merged task's status goes: the worktree's copy of
 * `plan/tasks.yaml` when the plan lives in the repo, so the merge commit
 * carries it, or the separate artifacts folder after the merge lands.
 */
export function taskStatusFile(deps: FlowDeps, workdir: string): { path: string; inRepo: boolean } {
  const rel = relative(deps.config.repoDir, deps.config.artifactsDir);
  const inRepo = !rel.startsWith("..") && !isAbsolute(rel);
  return { path: inRepo ? join(workdir, rel, "plan", "tasks.yaml") : tasksPath(deps.config), inRepo };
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
