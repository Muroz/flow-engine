/**
 * Claude Code as the coding agent behind `implement`.
 *
 * Each task gets its own git worktree on branch `flows/<task>`, so attempts
 * never touch your main checkout. The agent runs headless with a fixed tool
 * allow-list; delivery reads the result back as a diff against the base.
 *
 * Any headless agent fits the same three functions. To use another one,
 * replace `runClaudeCode`.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { claudeCodeModel, ENGINE_ROOT, RUNS_ROOT, isClaudeCodeModel, spawnLimited } from "@flows/core";

/** git in every form the allow-list could otherwise reach: on its own, or through a package runner that can run any binary. */
export const DENIED_TOOLS = ["git", "pnpm exec git", "pnpm dlx git", "npm exec git", "npx git", "yarn exec git", "yarn dlx git", "bunx git", "bun run git", "uv run git"].map((c) => `Bash(${c}:*)`);

/** Read-only and edit tools the agent always gets. Checks are added per project. */
export const BASE_TOOLS = ["Read", "Edit", "Write", "Glob", "Grep"];

/**
 * The agent's tool allow-list: `delivery.agentTools`, or the base tools plus
 * one Bash prefix rule per check. A prefix lets the agent narrow a check,
 * such as one test file: an exact rule denied the chill-ui pilot's
 * `npx vitest run lib/components/Button/Button.test.tsx`.
 */
export function agentTools(delivery: { agentTools?: string[]; checks: string[] }): string[] {
  return delivery.agentTools ?? [...BASE_TOOLS, ...delivery.checks.map((c) => `Bash(${c}:*)`)];
}

/** The shell commands an allow-list permits, such as "pnpm test:*", without the `Bash(...)` wrapper. */
export function shellCommands(tools: string[]): string[] {
  return tools.flatMap((t) => t.match(/^Bash\((.+)\)$/)?.[1] ?? []);
}

/** Package runners that can run a script file, so a script covers what git, node or a shell would do. */
const RUNNERS = ["pnpm exec", "npm exec", "npx", "yarn exec", "yarn dlx", "bunx", "bun run", "uv run"];

/** The first allowed command that can run a script file, such as "pnpm exec", if any. */
export function scriptRunner(tools: string[]): string | undefined {
  for (const cmd of shellCommands(tools)) {
    const runner = RUNNERS.find((r) => cmd === r || cmd.startsWith(`${r} `) || cmd.startsWith(`${r}:`));
    if (runner) return runner;
  }
  return undefined;
}

/**
 * The tool allow-list as the agent and the planner read it. Every command
 * outside it is denied, and a headless run has nobody to approve one, so
 * they need to know the list up front.
 */
export function commandsBrief(tools: string[]): string {
  const shell = shellCommands(tools);
  const other = tools.filter((t) => !t.startsWith("Bash("));
  const runner = scriptRunner(tools);
  return [
    `Tools: ${other.join(", ") || "(none)"}.`,
    `Shell commands: ${shell.length ? shell.map((c) => `\`${c}\``).join(", ") : "none"}.`,
    runner
      ? `\`${runner}\` can run a script file, so a script can do what git, node or a shell would, such as building scratch repos.`
      : "No listed command can run a script file.",
  ].join("\n");
}

/**
 * Create (or reuse) the worktree for a task under the engine's `runs/` folder,
 * which is git-ignored and never inside the project repo.
 */
export function ensureWorktree(repo: string, project: string, taskId: string, base: string, copy: string[] = []): string {
  const top = execFileSync("git", ["-C", repo, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  if (realpathSync(top) !== realpathSync(repo)) {
    throw new Error(`--repo must be the root of a git repository (got ${repo}, root is ${top}).`);
  }
  const dir = worktreePath(project, taskId);
  if (!existsSync(dir)) {
    execFileSync("git", ["-C", repo, "worktree", "add", "-B", `flows/${taskId}`, dir, base], { stdio: "pipe" });
  }
  // Untracked files such as .env never reach a new worktree, so the checks would run without them.
  // An existing copy is kept, since the agent may have added variables to it.
  for (const file of copy) {
    const from = join(repo, file);
    const to = join(dir, file);
    if (existsSync(from) && !existsSync(to)) {
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
    }
  }
  return dir;
}

/**
 * The `--model` value for the agent: the part after `claude-code/` in
 * `models.implementer`, or else `claudeCode.model`. "default" leaves the
 * choice to Claude Code.
 */
export function agentModel(implementer: string | undefined, fallback = "default"): string | undefined {
  // The agent takes only the model; an `@effort` suffix applies to completions.
  const alias = implementer && isClaudeCodeModel(implementer) ? claudeCodeModel(implementer).alias : fallback;
  return alias && alias !== "default" ? alias : undefined;
}

export function worktreePath(project: string, taskId: string): string {
  return join(RUNS_ROOT, project, "worktrees", taskId);
}

export type AgentRun = {
  /** Claude Code's final result message, as JSON. */
  result: string;
  /** Every event Claude Code streamed, one JSON object per line. */
  events: string;
  costUsd?: number;
};

/**
 * Runs Claude Code headless in `workdir` and calls `onStep` with a short line
 * for each tool it uses, such as "Edit src/app/page.tsx", so you can follow along.
 */
export function runClaudeCode(
  workdir: string,
  prompt: string,
  allowedTools: string[],
  model: string | undefined,
  onStep: (line: string) => void = () => {},
): Promise<AgentRun> {
  const args = [
    "-p", prompt,
    "--output-format", "stream-json",
    "--verbose",
    "--permission-mode", "acceptEdits",
    "--allowedTools", allowedTools.join(","),
    // The agent never runs git: the flow stages, commits and merges. In one run it reached git through
    // the `pnpm exec` allowance and fast-forwarded its branch; deny git through every runner too.
    "--disallowedTools", DENIED_TOOLS.join(","),
    ...(model ? ["--model", model] : []),
  ];
  // Claude Code reports absolute paths, sometimes through /private on macOS.
  const roots = [workdir, realpathSync(workdir)];
  return new Promise((resolve, reject) => {
    // Clamped, in its own process group: whatever the agent runs, such as a load script, stays within the CPU limits and dies with it.
    const { child, stopped } = spawnLimited("claude", args, { cwd: workdir, stdio: ["ignore", "pipe", "pipe"], timeoutMs: 30 * 60_000 });
    let events = "";
    let pending = "";
    let result = "";
    let stderr = "";
    child.stdout!.on("data", (chunk) => {
      events += chunk;
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const event = parseEvent(line);
        if (event?.type === "result") result = line;
        for (const step of describeEvent(event, roots)) onStep(step);
      }
    });
    child.stderr!.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (!result) return reject(new Error(`claude ${stopped() ?? `exited with ${code}`} and no result: ${stderr.slice(0, 500)}`));
      resolve({ result, events, costUsd: parseEvent(result)?.total_cost_usd });
    });
  });
}

function parseEvent(line: string): any {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** One line per tool call in an assistant message, with paths relative to the worktree. */
export function describeEvent(event: any, roots: string[] = []): string[] {
  if (event?.type !== "assistant") return [];
  return (event.message?.content ?? [])
    .filter((c: any) => c.type === "tool_use")
    .map((c: any) => {
      const target = c.input?.file_path ?? c.input?.command ?? c.input?.pattern ?? c.input?.path ?? "";
      const short = roots.reduce((t, root) => t.split(`${root}/`).join(""), String(target));
      return `${c.name} ${short}`.trim();
    });
}

/**
 * The untracked files and folders in `workdir` that git doesn't ignore. A
 * folder that holds nothing tracked shows as one entry, such as `test-results/`.
 */
export function untrackedPaths(workdir: string): string[] {
  return execFileSync("git", ["-C", workdir, "status", "--porcelain", "-z", "--untracked-files=normal"], { encoding: "utf8" })
    .split("\0")
    .filter((e) => e.startsWith("?? "))
    .map((e) => e.slice(3));
}

/** The list of what the checks wrote, kept in the worktree's own git folder, so it goes when the worktree goes. */
const generatedList = (workdir: string) =>
  join(execFileSync("git", ["-C", workdir, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim(), "flows-generated");

/** Paths the checks wrote in `workdir`, which stay out of the change. */
export function generatedPaths(workdir: string): string[] {
  const list = generatedList(workdir);
  return existsSync(list) ? readFileSync(list, "utf8").split("\n").filter(Boolean) : [];
}

/**
 * Records the untracked paths that appeared since `before`, such as a test
 * report or screenshots, as written by the checks. The agent's own files are
 * already staged by then, so only the checks can have made these. Returns the
 * new ones.
 */
export function recordGenerated(workdir: string, before: string[]): string[] {
  const known = new Set([...before, ...generatedPaths(workdir)]);
  const fresh = untrackedPaths(workdir).filter((p) => !known.has(p));
  if (fresh.length) appendFileSync(generatedList(workdir), fresh.map((p) => `${p}\n`).join(""));
  return fresh;
}

/** Stages everything in `workdir` except what the checks wrote. */
function stageWork(workdir: string): void {
  execFileSync("git", ["-C", workdir, "add", "-A"]);
  const generated = generatedPaths(workdir);
  // reset puts each path back as HEAD has it, which for a new file means out of the index.
  if (generated.length) execFileSync("git", ["-C", workdir, "reset", "-q", "--", ...generated], { stdio: "pipe" });
}

/**
 * What a task's change is measured from: the commit its branch shares with
 * `base`, not the base as it is now. Measured from a base that moved on, the
 * diff showed every task merged since as deleted: T-103, a README change,
 * drew a blocking finding for "removing" the plugin guards T-107 had just
 * merged. While the merge gate's fix is merging the base in, the base
 * itself is the starting point, since its changes are part of the merge.
 */
export function diffBase(workdir: string, base: string): string {
  const git = (...args: string[]) => execFileSync("git", ["-C", workdir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    if (existsSync(git("rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"))) return base;
    return git("merge-base", base, "HEAD") || base;
  } catch {
    return base;
  }
}

/** Everything the agent changed in `workdir`, staged, as a diff from `diffBase`. Files the checks wrote stay out. */
export function worktreeDiff(workdir: string, base: string): string {
  stageWork(workdir);
  return execFileSync("git", ["-C", workdir, "diff", "--cached", diffBase(workdir, base)], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

export type MergeResult = {
  commit?: string;
  merged: boolean;
  why?: string;
  /** The base had moved on, so the branch merged it in, and the checks ran again, before the fast-forward. */
  caughtUp?: boolean;
};

/**
 * Commits the task's worktree on `flows/<task>`, then fast-forwards `base` in
 * `repo` to it. When the base moved on during the run, the branch first
 * merges the base in, and `verify` runs on the merged worktree, so the base
 * only ever moves to code the checks passed. A conflict, a failed check or a
 * dirty checkout of the base stops short of the merge and says why; the
 * commits stay on the branch either way.
 */
export async function mergeWorktree(
  repo: string,
  workdir: string,
  taskId: string,
  base: string,
  message: string,
  verify?: (workdir: string) => Promise<string | undefined>,
): Promise<MergeResult> {
  const branch = `flows/${taskId}`;
  const run = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  const succeeds = (cwd: string, ...args: string[]) => {
    try {
      run(cwd, ...args);
      return true;
    } catch {
      return false;
    }
  };
  let commit: string | undefined;
  let caughtUp = false;
  try {
    stageWork(workdir);
    if (run(workdir, "diff", "--cached", "--name-only")) run(workdir, "commit", "-q", "-m", message);
    commit = run(workdir, "rev-parse", "HEAD");
    const checkedOut = run(repo, "branch", "--show-current") === base;
    if (checkedOut && run(repo, "status", "--porcelain", "--untracked-files=no")) {
      return { commit, merged: false, why: `${base} is checked out in ${repo} with uncommitted changes` };
    }
    if (!succeeds(workdir, "merge-base", "--is-ancestor", base, "HEAD")) {
      if (!succeeds(workdir, "merge", "-q", "--no-ff", "-m", `Merge ${base} into ${branch}`, base)) {
        const conflicts = run(workdir, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
        succeeds(workdir, "merge", "--abort");
        return { commit, merged: false, why: `${base} moved on and conflicts with ${branch} in ${conflicts.join(", ") || "the merge"}` };
      }
      caughtUp = true;
      commit = run(workdir, "rev-parse", "HEAD");
      const failed = await verify?.(workdir);
      if (failed) return { commit, merged: false, caughtUp, why: `${base} moved on, and after merging it in, ${failed}` };
    }
    if (checkedOut) run(repo, "merge", "-q", "--ff-only", branch);
    // Fetching into a local branch only ever fast-forwards it.
    else run(repo, "fetch", "-q", ".", `${branch}:${base}`);
    return { commit, merged: true, ...(caughtUp ? { caughtUp } : {}) };
  } catch (e: any) {
    const why = String(e.stderr || e.message).trim().split("\n")[0];
    return { commit, merged: false, ...(caughtUp ? { caughtUp } : {}), why };
  }
}

export type PushResult = { commit?: string; pushed: boolean; why?: string; caughtUp?: boolean };

/**
 * Commits the task's worktree on `flows/<task>` and pushes the branch to
 * `remote` for a pull request. When the base moved on, the branch merges it
 * in first and `verify` runs on the result, as for a merge, so the pull
 * request opens on code the checks passed and without conflicts. The base
 * itself doesn't move.
 */
export async function pushForReview(
  repo: string,
  workdir: string,
  taskId: string,
  base: string,
  message: string,
  verify?: (workdir: string) => Promise<string | undefined>,
  remote = "origin",
): Promise<PushResult> {
  const branch = `flows/${taskId}`;
  const run = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  const succeeds = (cwd: string, ...args: string[]) => {
    try {
      run(cwd, ...args);
      return true;
    } catch {
      return false;
    }
  };
  let commit: string | undefined;
  let caughtUp = false;
  try {
    stageWork(workdir);
    if (run(workdir, "diff", "--cached", "--name-only")) run(workdir, "commit", "-q", "-m", message);
    commit = run(workdir, "rev-parse", "HEAD");
    if (!succeeds(workdir, "merge-base", "--is-ancestor", base, "HEAD")) {
      if (!succeeds(workdir, "merge", "-q", "--no-ff", "-m", `Merge ${base} into ${branch}`, base)) {
        const conflicts = run(workdir, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
        succeeds(workdir, "merge", "--abort");
        return { commit, pushed: false, why: `${base} moved on and conflicts with ${branch} in ${conflicts.join(", ") || "the merge"}` };
      }
      caughtUp = true;
      commit = run(workdir, "rev-parse", "HEAD");
      const failed = await verify?.(workdir);
      if (failed) return { commit, pushed: false, caughtUp, why: `${base} moved on, and after merging it in, ${failed}` };
    }
    run(repo, "push", "-q", "-u", remote, `${branch}:${branch}`);
    return { commit, pushed: true, ...(caughtUp ? { caughtUp } : {}) };
  } catch (e: any) {
    const why = String(e.stderr || e.message).trim().split("\n")[0];
    return { commit, pushed: false, ...(caughtUp ? { caughtUp } : {}), why };
  }
}

/** Removes the task's worktree and keeps its branch, which a pull request still needs. */
export function removeWorktreeKeepBranch(repo: string, workdir: string): { removed: boolean; why?: string } {
  try {
    execFileSync("git", ["-C", repo, "worktree", "remove", workdir], { stdio: "pipe" });
    return { removed: true };
  } catch (e: any) {
    return { removed: false, why: String(e.stderr || e.message).trim().split("\n")[0] };
  }
}

/**
 * Starts merging `base` into the worktree's branch without committing, so a
 * fix round can resolve what stopped the merge gate. Conflicted files keep
 * git's markers; the next merge at the gate commits the result as the merge.
 * Returns the conflicted files, empty when the merge applied cleanly or
 * `base` was already in. Work in the worktree is committed first, as the
 * merge gate does, so the merge starts from a clean tree.
 */
export function startBaseMerge(workdir: string, base: string, message: string): string[] {
  const run = (...args: string[]) => execFileSync("git", ["-C", workdir, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  stageWork(workdir);
  if (run("diff", "--cached", "--name-only")) run("commit", "-q", "-m", message);
  try {
    run("merge", "-q", "--no-commit", "--no-ff", base);
  } catch {
    // A conflict exits non-zero and leaves the markers for the fix round.
  }
  return run("diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
}

export type RemoveResult = { removed: boolean; why?: string };

/**
 * Removes a merged task's worktree and deletes `flows/<task>`, so a later run
 * of the task starts fresh from the base. It keeps both when the branch isn't
 * in `base` yet, or when the worktree holds uncommitted work: git refuses to
 * remove a worktree with modified or untracked files, though ignored ones
 * such as node_modules go with it, and so do files only the checks wrote.
 */
export function removeWorktree(repo: string, workdir: string, taskId: string, base: string): RemoveResult {
  const branch = `flows/${taskId}`;
  const run = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  try {
    try {
      run("merge-base", "--is-ancestor", branch, base);
    } catch {
      return { removed: false, why: `${branch} is not merged into ${base}` };
    }
    // Files only the checks wrote, such as a test report, don't count as work to keep.
    const left = execFileSync("git", ["-C", workdir, "status", "--porcelain", "-z", "--untracked-files=normal"], { encoding: "utf8" }).split("\0").filter(Boolean);
    const generated = new Set(generatedPaths(workdir));
    const onlyGenerated = left.length > 0 && left.every((e) => e.startsWith("?? ") && generated.has(e.slice(3)));
    run("worktree", "remove", ...(onlyGenerated ? ["--force"] : []), workdir);
    // -D, since -d compares with the checked-out branch, which need not be the base.
    run("branch", "-D", branch);
    return { removed: true };
  } catch (e: any) {
    return { removed: false, why: String(e.stderr || e.message).trim().split("\n")[0] };
  }
}

/**
 * Why each of the task's dependencies is not yet in `base`, if any is not.
 * A dependency is missing when its worktree still holds uncommitted work, or
 * when its `flows/<dep>` branch is not an ancestor of `base`. One with
 * neither a worktree nor a branch is missing unless `done` names it: the plan
 * marks it done or the journal records its merge. A task never started has
 * neither either, and T-039 in repo-dashboard ran before two of its
 * dependencies that way.
 */
export function unmetDependencies(repo: string, project: string, dependsOn: string[], base: string, done: ReadonlySet<string>): string[] {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" });
  const ok = (cwd: string, ...args: string[]) => {
    try {
      git(cwd, ...args);
      return true;
    } catch {
      return false;
    }
  };
  const unmet: string[] = [];
  for (const dep of dependsOn) {
    const dir = worktreePath(project, dep);
    if (existsSync(dir) && git(dir, "status", "--porcelain").trim()) {
      unmet.push(`${dep}: its worktree has uncommitted work (${dir})`);
    } else if (ok(repo, "rev-parse", "--verify", "-q", `refs/heads/flows/${dep}`)) {
      if (!ok(repo, "merge-base", "--is-ancestor", `flows/${dep}`, base)) unmet.push(`${dep}: branch flows/${dep} is not merged into ${base}`);
    } else if (!done.has(dep)) {
      unmet.push(`${dep}: not delivered yet; the plan doesn't mark it done and the journal has no merge for it`);
    }
  }
  return unmet;
}

/**
 * The git tree of everything `worktreeDiff` staged. Writing a tree object
 * leaves the worktree, the index and the branch as they are.
 */
export function snapshotTree(workdir: string): string {
  return execFileSync("git", ["-C", workdir, "write-tree"], { encoding: "utf8" }).trim();
}

/**
 * Stages the worktree as `worktreeDiff` does and returns its tree. Taken right
 * after `startBaseMerge`, it holds the merged base and any conflict markers,
 * so the next round's review measures only what the agent changed from there.
 */
export function snapshotWork(workdir: string): string {
  stageWork(workdir);
  return snapshotTree(workdir);
}

/** True when `base` has commits the worktree's branch doesn't have yet. False when git can't tell. */
export function baseMoved(workdir: string, base: string): boolean {
  try {
    execFileSync("git", ["-C", workdir, "merge-base", "--is-ancestor", base, "HEAD"], { stdio: "pipe" });
    return false;
  } catch (e: any) {
    return e?.status === 1;
  }
}

/** What changed between two snapshots. */
export function treeDiff(workdir: string, from: string, to: string): string {
  return execFileSync("git", ["-C", workdir, "diff", from, to], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}
