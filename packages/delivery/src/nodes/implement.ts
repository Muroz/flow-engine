import {
  adrBrief,
  adrIndex,
  adrTemplateGuide,
  allAdrs,
  relevantAdrs,
  loadDiff,
  loadJournal,
  logEntry,
  runDir,
  writeRunFile,
  writingRules,
  type AdrRef,
  type FlowDeps,
  type PriorFinding,
  docPaths,
  experimentsOf,
  hardwareSafety,
} from "@flows/core";
import { execFileSync } from "node:child_process";
import { join, relative } from "node:path";
import type { LangGraphRunnableConfig } from "@langchain/langgraph";
import { agentModel, agentTools, commandsBrief, ensureWorktree, runClaudeCode, snapshotTree, worktreeDiff } from "../agents/claude-code";
import { replayDiff } from "../agents/diff-file";
import { commentOnIssue, startComment } from "../issues";
import { plannedFiles } from "../overlap";
import type { DeliveryState, DeliveryUpdate } from "../state";
import { attemptLimit, bullets, roundOf, say } from "./shared";

/**
 * Generative. Writes the change in the task's worktree. With the diff-file
 * agent, or offline, it replays a diff; otherwise it runs Claude Code with
 * the prompt from `agentPrompt`. Each attempt adds to the worktree, so a
 * later round fixes the code an earlier one left. The agent's transcript
 * goes to run files, not state.
 *
 * Reads `task`, `plan`, `fixNotes`, `ledger`, `base` and `attempts`. Writes
 * `attempts`, `workdir`, `diff`, `tree`, `agentNote`, `blocked`, and `ledger`
 * entries for notes the agent declined or couldn't finish.
 */
export const implement =
  (deps: FlowDeps) =>
  async (s: DeliveryState, config?: LangGraphRunnableConfig): Promise<DeliveryUpdate> => {
    const attempt = s.attempts + 1;
    const round = roundOf(s) + 1;
    const max = attemptLimit(deps, s);
    const addressing = s.fixNotes.length ? `, addressing ${s.fixNotes.length} note(s)` : "";
    const details = s.fixNotes.map((n) => `addressing: ${n.split("\n")[0]}`);
    // The first attempt tells the task's issue that work started, with the task as delivery builds it.
    if (attempt === 1 && s.task.issue && !s.shadow && !deps.offline && deps.config.delivery.issueComments !== false) {
      details.push(commentOnIssue(s.task.issue, startComment(s.task), deps.config.repoDir));
    }

    // Offline runs always replay the diff: the mocks don't write code.
    if (deps.offline || deps.config.delivery.agent === "diff-file") {
      const replay = loadDiff(deps.config, s.diffSource);
      const note = `round ${round}, attempt ${attempt}/${max}${addressing} (diff-file)`;
      const done = (update: DeliveryUpdate, extra = "") => ({
        attempts: attempt,
        ...update,
        log: [logEntry("delivery.implement", { note: note + extra, details })],
      });
      if (deps.offline) return done({ diff: replay });
      try {
        // Apply the diff in the task's worktree, so the checks and the merge act on the change.
        const workdir = replayDiff(deps.config.repoDir, deps.config.project, s.task.id, s.base, replay, deps.config.delivery.copyToWorktree);
        return done({ workdir, diff: worktreeDiff(workdir, s.base), tree: snapshotTree(workdir) });
      } catch (e: any) {
        const why = String(e.message).split("\n")[0]!;
        // A diff that doesn't apply has nothing to check: the empty diff sends it to you, with the reason.
        if (why.startsWith("The diff doesn't apply")) return done({ diff: "", agentNote: why }, `: ${why}`);
        // No worktree is possible, for example outside a git repo: checks run in the repo as it is.
        return done({ diff: replay }, `, no worktree (${why}), so checks run in the repo as it is`);
      }
    }

    const workdir = ensureWorktree(deps.config.repoDir, deps.config.project, s.task.id, s.base, deps.config.delivery.copyToWorktree);
    // Before the agent's first edit the worktree's HEAD is the commit the task starts from; shadow deliveries start there too.
    const baseCommit = !s.baseCommit && !s.shadow && experimentsOf(deps.config).enabled ? headCommit(workdir) : undefined;
    const prompt = agentPrompt(s, deps);

    // The transcript goes to run files, not state. A failed agent run still
    // leaves whatever it changed, so checks and review decide what happens next.
    const tools = agentTools(deps.config.delivery);
    const model = agentModel(deps.config.models.implementer, deps.config.claudeCodeModel);
    const dir = runDir(deps.config, s.runId);
    let note = `round ${round}, attempt ${attempt}/${max}${addressing} (claude-code${model ? ` ${model}` : ""})`;
    // The agent's list price counts toward delivery.maxCostUsd like every other call.
    let costUsd: number | undefined;
    let declined: PriorFinding[] = [];
    let agentNote: string | undefined;
    // Always set, so a round that isn't blocked clears the last one's.
    let blocked: NonNullable<DeliveryState["blocked"]> = { items: [], denied: [] };
    let limited = "";
    try {
      const run = await runClaudeCode(workdir, prompt, tools, model, (step) => say(config, `      ${step}`));
      writeRunFile(dir, `agent-${round}.json`, run.result);
      writeRunFile(dir, `agent-${round}.jsonl`, run.events);
      costUsd = run.costUsd;
      if (run.costUsd !== undefined) note += `, agent list price $${run.costUsd.toFixed(2)}`;
      const reply = resultText(run.result);
      agentNote = reply;
      limited = usageLimit(reply) ?? "";
      if (limited) note += `: usage limit (${limited}), so this round uses no attempt`;
      const answers = parseNoteAnswers(reply);
      declined = mergeDeclines(parseDeclines(reply, s.ledger ?? [], round), answeredDeclines(answers, s.ledger ?? [], round));
      if (declined.length) note += `, declined ${declined.length}`;
      const lines = parseBlocked(reply);
      const items = [
        ...lines,
        ...answers.filter((a) => a.status === "blocked" && !lines.some((b) => sameTitle(b.title, a.title))).map((a) => ({ title: a.title, reason: a.evidence })),
        ...checkDeclines(answers, s.checks),
      ];
      const denied = deniedCommands(run.result);
      if (denied.length) note += `, ${denied.length} command(s) denied`;
      blocked = { items: items.map((b) => `${b.title} — ${b.reason}`), denied };
      if (items.length) {
        note += `, blocked on ${items.length}`;
        declined = [...declined, ...blockedEntries(items, s.ledger ?? [], round)];
      }
    } catch (e: any) {
      writeRunFile(dir, `agent-${round}.log`, String(e.message));
      note += `: agent failed (${String(e.message).split("\n")[0]})`;
      agentNote = String(e.message);
    }

    const diff = worktreeDiff(workdir, s.base);
    return {
      // A round the usage limit stopped did no work, so it costs no attempt.
      attempts: limited ? s.attempts : attempt,
      limited,
      workdir,
      diff,
      tree: snapshotTree(workdir),
      agentNote,
      blocked,
      ledger: declined,
      ...(baseCommit ? { baseCommit } : {}),
      log: [logEntry("delivery.implement", { note, costUsd, details: [...details, ...declined.map((d) => `declined: ${d.title} — ${d.note}`)] })],
    };
  };

/** The commit a worktree's HEAD names, or undefined when git can't say. */
function headCommit(workdir: string): string | undefined {
  try {
    return execFileSync("git", ["-C", workdir, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The usage-limit message when the agent stopped on one, such as "You've hit
 * your 5-hour limit · resets 7pm (America/Halifax)". In repo-dashboard, T-097,
 * T-098 and T-109 each lost an attempt to it and escalated as "changed nothing".
 */
export function usageLimit(reply: string): string | undefined {
  const line = reply.split("\n").find((l) => /\b(?:hit your|reached your)\b.*\blimit\b|\busage limit\b/i.test(l));
  return line && reply.trim().length < 400 ? line.trim() : undefined;
}

/**
 * A failing check the agent declined to fix, as a blocked item: it says the
 * failure isn't this task's to fix, so another round would answer the same.
 * Only while the checks that sent the round failed.
 */
export function checkDeclines(answers: NoteAnswer[], checks: DeliveryState["checks"]): { title: string; reason: string }[] {
  if (!checks || checks.passed) return [];
  return answers.filter((a) => a.status === "declined" && /\bfailed\b/i.test(a.title)).map((a) => ({ title: a.title, reason: `declined: ${a.evidence}` }));
}

/** The agent's final message, from Claude Code's result event. */
function resultText(resultLine: string): string {
  try {
    return String(JSON.parse(resultLine).result ?? "");
  } catch {
    return "";
  }
}

export type NoteAnswer = { title: string; status: "fixed" | "declined" | "already-done" | "blocked"; evidence: string };

/**
 * The agent's answer to each note, from the JSON block that ends its reply.
 * The engine reads decisions from this, not from prose: in T-051 of
 * repo-dashboard the agent wrote "no change was needed" twice, the engine
 * saw no decline, and the same false finding came back for three rounds.
 * The last block that holds a `notes` list wins; none gives an empty list,
 * and the `Declined:` and `Blocked:` lines still count.
 */
export function parseNoteAnswers(text: string): NoteAnswer[] {
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]!).reverse();
  for (const block of blocks) {
    let body: any;
    try {
      body = JSON.parse(block);
    } catch {
      continue;
    }
    if (!Array.isArray(body?.notes)) continue;
    return body.notes
      .map((n: any) => ({ title: String(n?.title ?? "").replace(/[*`]/g, "").trim(), status: String(n?.status ?? "").trim().toLowerCase(), evidence: String(n?.evidence ?? "").trim() }))
      .filter((n: any) => n.title && ["fixed", "declined", "already-done", "blocked"].includes(n.status));
  }
  return [];
}

/** Declined and already-done answers as ledger entries, matched to the note they answer. */
export function answeredDeclines(answers: NoteAnswer[], ledger: PriorFinding[], round: number): PriorFinding[] {
  return answers
    .filter((a) => a.status === "declined" || a.status === "already-done")
    .map((a) => {
      const reason = a.status === "already-done" ? `already done: ${a.evidence}` : a.evidence;
      const sent = [...ledger].reverse().find((p) => p.status === "sent" && sameTitle(p.title, a.title));
      return sent
        ? { ...sent, round, status: "declined" as const, note: reason }
        : { round, reviewer: "unknown", severity: "minor" as const, title: a.title, rationale: "", status: "declined" as const, note: reason };
    });
}

/** Both sources of declines, each note once: the JSON answer wins over a `Declined:` line. */
function mergeDeclines(lines: PriorFinding[], answered: PriorFinding[]): PriorFinding[] {
  return [...answered, ...lines.filter((l) => !answered.some((a) => sameTitle(a.title, l.title)))];
}

/**
 * The notes the agent refused, from lines such as
 * "Declined: Move the client under src/lib — ADR-0007 puts it in src/db".
 * Each is matched to the ledger entry it refers to, by title.
 */
export function parseDeclines(text: string, ledger: PriorFinding[], round: number): PriorFinding[] {
  const out: PriorFinding[] = [];
  for (const m of text.matchAll(/^\W*Declined:\s*(.+?)\s+(?:—|–|--|-)\s+(.+)$/gm)) {
    const title = m[1]!.replace(/^\[[^\]]*\]\s*/, "").replace(/[*`]/g, "").trim();
    const reason = m[2]!.trim();
    const sent = [...ledger].reverse().find((p) => p.status === "sent" && sameTitle(p.title, title));
    out.push(
      sent
        ? { ...sent, round, status: "declined", note: reason }
        : { round, reviewer: "unknown", severity: "minor", title, rationale: "", status: "declined", note: reason },
    );
  }
  return out;
}

/**
 * The work the agent couldn't finish because a command it needed was denied,
 * from lines such as "Blocked: Record the fixtures — git was denied".
 */
export function parseBlocked(text: string): { title: string; reason: string }[] {
  return [...text.matchAll(/^\W*Blocked:\s*(.+?)\s+(?:—|–|--|-)\s+(.+)$/gm)].map((m) => ({
    title: m[1]!.replace(/^\[[^\]]*\]\s*/, "").replace(/[*`]/g, "").trim(),
    reason: m[2]!.trim(),
  }));
}

/**
 * A blocked note as a ledger entry, so later reviews and the gates see it.
 * Only notes a review sent become entries; a blocked acceptance criterion
 * reaches you through `blocked` alone.
 */
function blockedEntries(items: { title: string; reason: string }[], ledger: PriorFinding[], round: number): PriorFinding[] {
  return items.flatMap(({ title, reason }) => {
    const sent = [...ledger].reverse().find((p) => p.status === "sent" && sameTitle(p.title, title));
    return sent ? [{ ...sent, round, status: "declined" as const, note: `blocked: ${reason}` }] : [];
  });
}

/** The shell commands Claude Code denied in a run, from its result event, one line each. */
export function deniedCommands(resultLine: string): string[] {
  try {
    const denials: any[] = JSON.parse(resultLine).permission_denials ?? [];
    return denials.map((d) => String(d.tool_input?.command ?? d.tool_input?.file_path ?? d.tool_name ?? "").split("\n")[0]!.slice(0, 160)).filter(Boolean);
  } catch {
    return [];
  }
}

const sameTitle = (a: string, b: string) => {
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return norm(a) === norm(b) || norm(a).startsWith(norm(b)) || norm(b).startsWith(norm(a));
};

/**
 * What the agent may run, and what to do when that isn't enough. The run is
 * headless, so a denied command can't be approved: in T-005 the agent spent
 * two rounds asking for git before it found it could run a script through
 * `pnpm exec`, and left a scratch script behind that failed the checks.
 */
export function commandsSection(tools: string[]): string {
  return [
    `What you can run. This session allows only the following; every other command is denied, and nobody can approve one while you work.\n${commandsBrief(tools)}`,
    "Run one command per call. The allow-list matches the start of the command line, so a line that starts with a variable, a loop or a `cd`, or chains commands with `;`, `&&` or `|`, is denied even when each part is allowed. Use the Read, Glob and Grep tools to look at files, not `cat` or `ls`.",
    "When you need a command that isn't listed, look for a listed one that can do the job, such as a script file run through a listed package runner. " +
      "Delete any scratch file before you finish, or keep it as a real project file the checks accept. The flow stages every file in the worktree, so you never need git to add or remove one. " +
      "Never run git, directly or through a package runner: your branch may lag behind the base while other tasks merge, and the merge gate brings the base in. Your change is measured from where your branch started, so files other tasks merged since don't show as yours.",
    "If no listed command can do what a note or an acceptance criterion needs, don't fake the result, for example by writing by hand what should be recorded or generated. " +
      "End your reply with one line per item, in the form `Blocked: <note title or criterion> — <the command that was denied and what it was for>`. The flow stops and a person decides.",
  ].join("\n\n");
}

/** Where the agent writes a new ADR, relative to its worktree. */
const adrDir = (deps: FlowDeps) => join(relative(deps.config.repoDir, deps.config.artifactsDir), docPaths(deps.config).adrs);

/** The follow-ups the journal lists for this task's dependencies. */
function inherited(s: DeliveryState, deps: FlowDeps): string[] {
  const from = new Set(s.task.dependsOn ?? []);
  if (!from.size || !deps.config.project) return [];
  return loadJournal(deps.config)
    .filter((e) => from.has(e.taskId))
    .flatMap((e) => e.followUps.map((f) => `${e.taskId}: ${f}`));
}

/**
 * The ADRs a task's planner and agent get in full: the ones it cites or its
 * text names, and the ones whose applies-to globs match a file it names.
 * The rest come as an index of titles and paths. A task citing none used to
 * get every ADR in full.
 */
export function taskAdrs(task: DeliveryState["task"], deps: FlowDeps): { adrs: AdrRef[]; others: string[] } {
  const all = allAdrs(deps.config);
  const text = [task.description ?? "", ...task.acceptanceCriteria].join("\n");
  const adrs = relevantAdrs(all, { cited: task.adrRefs, text, files: plannedFiles(task) });
  return { adrs, others: adrIndex(all, adrs, deps.config.artifactsDir) };
}

/** What the coding agent is told for one attempt. */
export function agentPrompt(s: DeliveryState, deps: FlowDeps): string {
  const { adrs, others } = taskAdrs(s.task, deps);
  const standards = deps.config.standards.map((ref) => ref.path);
  const openUpstream = inherited(s, deps);
  return [
    `Implement ${s.task.id}: ${s.task.title}${s.task.description ? `\n\n${s.task.description}` : ""}`,
    `Acceptance criteria:\n${bullets(s.task.acceptanceCriteria)}`,
    s.task.outOfScope?.length ? `Out of scope. Don't build these, even if a note asks for them; decline the note instead:\n${bullets(s.task.outOfScope)}` : "",
    `Plan:\n${bullets(s.plan?.steps ?? [])}`,
    standards.length ? `Read these project standards before you start, and follow them. Reviewers check against them, except sections still marked "Status: Proposed", which are suggestions:\n${bullets(standards)}` : "",
    adrs.length
      ? [
          `Decisions to respect, by clause:\n\n${adrs.map(adrBrief).join("\n\n")}`,
          `Never edit an existing ADR's Context, Decision or Consequences. If the task can't be built within a clause, write a new ADR in ${adrDir(deps)}/ that amends that clause, and add the matching amended-by entry to the relations in the front matter of the ADR it amends. ` +
            "Say so in your reply; a person approves it at the merge gate. Use this template:\n\n" +
            adrTemplateGuide(),
        ].join("\n\n")
      : "",
    others.length
      ? `Other decisions, by title. Read one only when your change touches its subject; reviewers hold you to the clauses of any decision whose applies-to files you change:\n${others.join("\n")}`
      : "",
    deps.config.conventions.length ? `Conventions:\n${bullets(deps.config.conventions)}` : "",
    openUpstream.length
      ? `Problems the tasks this one builds on left open. Reviewers may raise them again in this task's code. Fix one when your change touches that code and the fix is small; otherwise leave it:\n${bullets(openUpstream)}`
      : "",
    commandsSection(agentTools(deps.config.delivery)),
    s.planNotes?.trim() ? `The task owner approved the plan with these notes. Follow them:\n${s.planNotes.trim()}` : "",
    s.fixNotes.length
      ? [
          `This is a follow-up round. The code from earlier rounds is already in place. Fix these notes:\n${bullets(s.fixNotes)}`,
          "Fix each note's whole class, not only the case it names. When a note shows one input the code mishandles, find the other inputs of the same kind and handle them too. " +
            "Each fix comes with a test that fails without it; for a class of inputs, use one table-driven test. Change nothing the notes don't call for. " +
            "When a fix makes code reject or treat differently more input than before, the same table also shows that ordinary input still works: in one task, a fix that tightened a URL check also refused every plain https:// URL and cost two more rounds.",
          "When a note offers more than one fix, pick the smallest one that solves the problem, such as a depth cap over a new identity scheme. Every line you add is reviewed next round, and new machinery brings new findings. " +
            "A note marked \"beyond the task\" is a real problem the task doesn't ask you to solve. Apply it only when the fix is small and local; otherwise decline it, and a person will decide.",
          "If a note contradicts an ADR, a project standard, an acceptance criterion or a change an earlier round asked for, don't apply it. " +
            "If a note asks for something the code already has, change nothing for it, and cite the file and line that shows it.",
          "End your reply with a JSON code block that answers every note, in this form:\n" +
            "```json\n{\"notes\": [{\"title\": \"<the note's title>\", \"status\": \"fixed|declined|already-done|blocked\", \"evidence\": \"<file:line for fixed or already-done; the reason for declined or blocked>\"}]}\n```\n" +
            "`fixed` means you made the change the note asks for, or another change that removes the problem the note names. " +
            "When you keep your own approach instead, even with a test or a comment that defends it, answer `declined` and give your reason: a person then decides at once, instead of the reviewer raising the note again next round. " +
            "`declined` is a note you didn't apply, because it contradicts a rule or an earlier round or because you keep your approach; `already-done` one the code already met; `blocked` one a denied command stopped. A person decides every note you don't fix.",
        ].join("\n\n")
      : "",
    hardwareSafety(),
    "Build only what the acceptance criteria, the ADRs and the standards ask for. Add or update tests. Do not commit. " +
      "Files the flow's checks write, such as test reports and screenshots, stay out of the change on their own; don't delete or commit them.",
    "Don't cite plan task ids such as T-012 in code, comments or test names. Readers of the code don't have the plan, and the docs review flags each one. " +
      "Say what the code does or why instead. An ADR may be cited, since it lives in the repo.",
    "Before you finish, check your own work the way the reviewers will. Go through each acceptance criterion and name the test that shows it holds. " +
      "Go through each error path and branch you added, such as a failed git call or an event that arrives early or late, and make sure a test reaches it. " +
      "For a condition built from several terms, such as `a === 0 && b === 0`, make sure some test fails when any one term is dropped. " +
      "Test the wiring too: the code that connects your parts, such as a main entry point that passes events to a new module, or a bridge that maps calls to channel names. " +
      "A test that builds that wiring itself proves nothing about the real one, so test the real code or move it into a function the test can call. " +
      "Check each ADR clause above against the code you wrote, in particular what it says about trusting repo contents or paths. Fix any gap before you reply.",
    "Then reread every comment and doc comment you added or changed, and check each claim in it against the code: what a function sends, returns or rejects, when a callback runs, where a value appears, and why something is safe. " +
      "Cut or correct any claim the code doesn't bear out, such as \"only the realpath\" when the call also sends a list name, or \"text children only\" when the value also goes in a `title`. " +
      "In one batch of thirteen tasks, six reached the merge gate with one review comment left, and each was a comment the task itself had written that said more than its code did.",
    "Run every check again after your last edit, including the type checker, even when the edit only touched a test. " +
      "Report only what that last run printed; the flow runs the same checks after you, and a stale result costs a round.",
    `Any documentation or code comments you write follow these rules:\n\n${writingRules("developer")}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
