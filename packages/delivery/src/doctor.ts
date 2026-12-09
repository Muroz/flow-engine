/**
 * `flows doctor`: what a repo needs before the engine can work in it, read
 * without changing anything. Each finding says what it costs (it blocks
 * delivery, it weakens review, or it is only for your information) and,
 * where one exists, the command that fixes it. A repo the engine didn't
 * plan usually lacks `.flows.yaml` and has no checks the agent can run, so
 * `detectChecks` drafts them from the repo's own manifests.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { adrDir, allAdrs, docPaths, prdPath, tasksPath, type ProjectConfig } from "@flows/core";
import { agentTools, shellCommands } from "./agents/claude-code";
import { conventionDocs } from "./doctor-fixes";
import { withChecksLock } from "./checks-lock";
import { oldLayout } from "./layout";
import { runCommand } from "./nodes/run-checks";

export type FindingCost = "blocks" | "weakens" | "info";

export type Finding = {
  /** Stable id, such as `checks.watch-mode`, for scripts and the dashboard. */
  id: string;
  cost: FindingCost;
  message: string;
  /** The command that fixes it, when one does. */
  fix?: string;
};

export type DoctorReport = {
  repo: string;
  findings: Finding[];
  detected: DetectedChecks;
  /** The branch delivery should use when the configured base doesn't exist: the one checked out. */
  suggestedBase?: string;
};

export type DetectedChecks = {
  /** The ecosystems found, such as `node (pnpm)` or `rust`. */
  ecosystems: string[];
  checks: string[];
  /** Commands to run after a merge, such as an install that keeps your checkout in step. */
  afterMerge: string[];
};

const read = (dir: string, name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : undefined);

/** A test command that starts a watcher and never exits on its own, and how to run it once instead. */
export function watchModeFix(script: string): string | undefined {
  const s = script.trim();
  if (/(^|\s|&&\s*)vitest(\s|$)/.test(s) && !/\bvitest\s+(run|--run)\b/.test(s) && !/--run\b/.test(s)) return s.replace(/\bvitest\b/, "vitest run");
  if (/\bjest\b.*--watch(All)?\b/.test(s)) return s.replace(/\s--watch(All)?\b(=\S+)?/, "");
  if (/\breact-scripts test\b/.test(s) && !/--watchAll=false/.test(s)) return `${s} --watchAll=false`;
  return undefined;
}

/** The package manager a Node repo uses, from its lockfile. */
function nodeRunner(repoDir: string): "pnpm" | "yarn" | "bun" | "npm" {
  if (existsSync(join(repoDir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(repoDir, "yarn.lock"))) return "yarn";
  if (existsSync(join(repoDir, "bun.lockb")) || existsSync(join(repoDir, "bun.lock"))) return "bun";
  return "npm";
}

/**
 * The checks a repo's own manifests suggest, in the order delivery runs
 * them: install, then typecheck, lint, test and build where the repo
 * defines them. A test script that would start a watcher runs once instead.
 */
export function detectChecks(repoDir: string): DetectedChecks {
  const ecosystems: string[] = [];
  const checks: string[] = [];
  const afterMerge: string[] = [];
  const pkgText = read(repoDir, "package.json");
  if (pkgText) {
    const pm = nodeRunner(repoDir);
    ecosystems.push(`node (${pm})`);
    let scripts: Record<string, string> = {};
    try {
      scripts = JSON.parse(pkgText).scripts ?? {};
    } catch {
      // An unreadable package.json gives no scripts; the doctor reports it.
    }
    const install = pm === "npm" ? "npm install" : `${pm} install`;
    checks.push(install);
    afterMerge.push(install);
    const run = (name: string) => (pm === "npm" ? `npm run ${name}` : `${pm} run ${name}`);
    for (const name of ["typecheck", "type-check", "tsc", "lint"]) if (scripts[name]) checks.push(run(name));
    // The repo's own extra checks, such as portfolio's lint:colors, but never a script that rewrites files.
    for (const name of Object.keys(scripts).sort()) {
      if ((/^lint:/.test(name) || /^(format|fmt|prettier):?check$/.test(name)) && !/fix|write/.test(name)) checks.push(run(name));
    }
    if (scripts.test && !/no test specified/.test(scripts.test)) {
      const fixed = watchModeFix(scripts.test);
      checks.push(fixed ? (pm === "npm" ? `npx ${fixed}` : `${pm} exec ${fixed}`) : pm === "npm" ? "npm test" : `${pm} test`);
    }
    if (scripts.build) checks.push(run("build"));
  }
  if (read(repoDir, "Cargo.toml")) {
    ecosystems.push("rust");
    checks.push("cargo build", "cargo test");
  }
  if (read(repoDir, "go.mod")) {
    ecosystems.push("go");
    checks.push("go build ./...", "go vet ./...", "go test ./...");
  }
  const pyproject = read(repoDir, "pyproject.toml");
  if (pyproject) {
    const uv = existsSync(join(repoDir, "uv.lock"));
    const poetry = existsSync(join(repoDir, "poetry.lock"));
    ecosystems.push(uv ? "python (uv)" : poetry ? "python (poetry)" : "python");
    const runner = uv ? "uv run " : poetry ? "poetry run " : "";
    checks.push(uv ? "uv sync" : poetry ? "poetry install" : "pip install -e .");
    if (/\bruff\b/.test(pyproject)) checks.push(`${runner}ruff check .`);
    if (/\bmypy\b/.test(pyproject)) checks.push(`${runner}mypy .`);
    checks.push(`${runner}pytest`);
  }
  const make = read(repoDir, "Makefile");
  if (make && !checks.length) {
    ecosystems.push("make");
    for (const target of ["lint", "check", "test", "build"]) if (new RegExp(`^${target}:`, "m").test(make)) checks.push(`make ${target}`);
  }
  return { ecosystems, checks, afterMerge };
}

/** True when an allow-list entry, such as `Bash(pnpm test:*)`, lets the agent run `command`. */
export function allows(entry: string, command: string): boolean {
  const pattern = entry.match(/^Bash\((.+)\)$/)?.[1];
  if (!pattern) return false;
  // Claude Code matches `prefix:*` as a prefix of the command line.
  return pattern.endsWith(":*") ? command.startsWith(pattern.slice(0, -2)) : command === pattern;
}

const onPath = (bin: string) => {
  try {
    execFileSync("which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** The branch the repo has checked out, or undefined when git can't say. */
function currentBranch(repoDir: string): string | undefined {
  try {
    return execFileSync("git", ["-C", repoDir, "symbolic-ref", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

const hasCommits = (repoDir: string) => {
  try {
    execFileSync("git", ["-C", repoDir, "rev-parse", "--verify", "--quiet", "HEAD"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** Paths with uncommitted changes, tracked or not, outside .gitignore. Files flows itself writes don't count. */
function uncommitted(repoDir: string): string[] {
  try {
    return execFileSync("git", ["-C", repoDir, "status", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .filter(Boolean)
      .map((l) => l.slice(3))
      .filter((p) => p !== ".flows.yaml" && !p.startsWith(".flows/"));
  } catch {
    return [];
  }
}

const branchExists = (repoDir: string, branch: string) => {
  try {
    execFileSync("git", ["-C", repoDir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/**
 * Every finding for a repo, from its config and files alone. Nothing runs
 * but git and `which`; the checks themselves are never run.
 */
export function diagnose(config: ProjectConfig, base = "main", onPathCheck: (bin: string) => boolean = onPath): DoctorReport {
  const repo = config.repoDir;
  const findings: Finding[] = [];
  const add = (f: Finding) => findings.push(f);
  let suggestedBase: string | undefined;
  const detected = detectChecks(repo);
  const hasConfig = existsSync(join(config.artifactsDir, ".flows.yaml"));
  const paths = docPaths(config);

  if (!existsSync(join(repo, ".git"))) add({ id: "git.none", cost: "blocks", message: "not a git repository: delivery works in git worktrees" });
  else if (!hasCommits(repo)) {
    add({ id: "git.empty", cost: "blocks", message: "the repo has no commits yet, so there is no base for a worktree to branch from", fix: "commit the current files first" });
  } else if (!branchExists(repo, base)) {
    const current = currentBranch(repo);
    suggestedBase = current;
    add({
      id: "git.base",
      cost: "blocks",
      message: `no branch ${base}; delivery branches from it and merges into it`,
      fix: current ? `flows doctor --fix config sets delivery.base: ${current}` : undefined,
    });
  }

  const dirty = existsSync(join(repo, ".git")) ? uncommitted(repo) : [];
  if (dirty.length) {
    add({
      id: "git.dirty",
      cost: "blocks",
      message: `the checkout has ${dirty.length} uncommitted change(s), such as ${dirty.slice(0, 3).join(", ")}; a merge won't land on a checkout with uncommitted work`,
      fix: "commit or stash them before you deliver",
    });
  }

  if (!hasConfig) {
    add({
      id: "config.missing",
      cost: "blocks",
      message: `no .flows.yaml${detected.ecosystems.length ? `; detected ${detected.ecosystems.join(", ")}` : ""}`,
      fix: "flows doctor --fix config",
    });
  }

  const checks = config.delivery.checks;
  if (!checks.length) {
    add({
      id: "checks.none",
      cost: "blocks",
      message: detected.checks.length
        ? `no delivery.checks, so nothing tests the agent's work; the repo suggests: ${detected.checks.join(", ")}`
        : "no delivery.checks, and none could be detected from the repo's manifests",
      fix: detected.checks.length ? "flows doctor --fix config" : undefined,
    });
  }
  // A check that starts a watcher never exits, so delivery would hang on it.
  const scripts = (() => {
    try {
      return JSON.parse(read(repo, "package.json") ?? "{}").scripts ?? {};
    } catch {
      add({ id: "node.package-json", cost: "blocks", message: "package.json is not valid JSON" });
      return {};
    }
  })() as Record<string, string>;
  for (const check of checks) {
    const script = check.match(/^(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+([\w:-]+)$/)?.[1];
    const body = script ? scripts[script] : check;
    const fixed = body ? watchModeFix(body) : undefined;
    if (fixed) add({ id: "checks.watch-mode", cost: "blocks", message: `\`${check}\` runs \`${body}\`, which starts a watcher and never exits`, fix: `run it once: \`${fixed}\`` });
  }
  if (!checks.length && scripts.test && watchModeFix(scripts.test)) {
    add({ id: "checks.watch-mode", cost: "blocks", message: `the test script \`${scripts.test}\` starts a watcher and never exits`, fix: `run it once: \`${watchModeFix(scripts.test)}\`` });
  }

  if (hasConfig && config.delivery.agent !== "claude-code") {
    add({ id: "agent.none", cost: "blocks", message: "delivery.agent isn't claude-code, so delivery can only replay a diff file", fix: "set delivery.agent: claude-code in .flows.yaml" });
  }
  if ((config.delivery.agent === "claude-code" || !hasConfig) && !onPathCheck("claude")) {
    add({ id: "agent.claude-missing", cost: "blocks", message: "the claude command isn't on PATH, so the coding agent can't start" });
  }
  if (config.delivery.agentTools) {
    for (const check of checks) {
      if (!config.delivery.agentTools.some((t) => allows(t, check))) {
        add({ id: "agent.check-denied", cost: "blocks", message: `delivery.agentTools doesn't allow \`${check}\`, so the agent can't rerun that check before it replies`, fix: `add Bash(${check}:*) to delivery.agentTools` });
      }
    }
  } else if (checks.length) {
    add({ id: "agent.tools", cost: "info", message: `the agent may run: ${shellCommands(agentTools(config.delivery)).join(", ")}` });
  }

  const adrsFolder = adrDir(config);
  const adrs = allAdrs(config);
  if (!existsSync(adrsFolder)) add({ id: "adrs.none", cost: "info", message: `no decision records; new ones go in ${paths.adrs}` });
  else {
    const off = adrs.filter((a) => a.formatProblems?.length);
    if (off.length) {
      add({
        id: "adrs.format",
        cost: "weakens",
        message: `${off.length} of ${adrs.length} ADRs in ${paths.adrs} aren't in the engine's format, so reviewers cite them whole rather than by clause: ${off
          .slice(0, 3)
          .map((a) => `${a.id} (${a.formatProblems![0]})`)
          .join("; ")}${off.length > 3 ? "; …" : ""}`,
        fix: "flows doctor --fix adrs",
      });
    } else add({ id: "adrs.ok", cost: "info", message: `${adrs.length} ADRs in ${paths.adrs}, all in the engine's format` });
    const unscoped = adrs.filter((a) => !a.appliesTo?.length && a.status !== "superseded" && a.status !== "deprecated");
    if (unscoped.length && adrs.length) {
      add({
        id: "adrs.scope",
        cost: "info",
        message: `${unscoped.length} of ${adrs.length} ADRs have no applies-to in their front matter, so a review gets them in full only when the task cites them or its criteria name them; add globs, such as "applies-to: [src/main/scan/**]", to the ones that govern part of the repo`,
      });
    }
  }

  if (!config.standards.length) {
    const docs = conventionDocs(repo);
    add({
      id: "standards.none",
      cost: "weakens",
      message: `no standards, so the repo's conventions can't block a merge; only criteria, regressions and ordinary bugs can${docs.length ? `. These docs may state conventions, and --fix standards cites them: ${docs.join(", ")}` : ""}`,
      fix: "flows doctor --fix standards",
    });
  }
  for (const s of config.standards) {
    if (!existsSync(join(config.artifactsDir, s.path))) add({ id: "standards.missing", cost: "weakens", message: `standard ${s.path} is listed but missing` });
  }

  // Task issues and pull requests both need a GitHub remote.
  if (config.tasks?.store === "github" || config.delivery.finish === "pr") {
    const uses = [config.tasks?.store === "github" ? "tasks.store: github" : "", config.delivery.finish === "pr" ? "delivery.finish: pr" : ""].filter(Boolean).join(" and ");
    let remote = "";
    try {
      remote = execFileSync("git", ["-C", repo, "remote", "get-url", "origin"], { encoding: "utf8", stdio: "pipe" }).trim();
    } catch {
      // No origin.
    }
    if (!remote) add({ id: "github.remote", cost: "blocks", message: `${uses} needs a GitHub remote named origin, and the repo has none`, fix: "git remote add origin <url>" });
    else if (!/github\.com/.test(remote)) add({ id: "github.remote", cost: "weakens", message: `${uses} needs GitHub, and origin is ${remote}` });
  }

  const old = oldLayout(repo, paths);
  if (old.length) add({ id: "layout.old", cost: "info", message: `engine documents outside docs/flow/: ${old.join(", ")}`, fix: "flows doctor --fix layout" });

  if (!existsSync(prdPath(config))) add({ id: "prd.none", cost: "info", message: "no PRD; planning works from the code and your requests" });
  if (!existsSync(tasksPath(config))) add({ id: "tasks.none", cost: "info", message: `no task list; delivery creates ${paths.tasks} when it first needs it` });

  return { repo, findings, detected, ...(suggestedBase ? { suggestedBase } : {}) };
}

const COST_ORDER: FindingCost[] = ["blocks", "weakens", "info"];
const HEADINGS: Record<FindingCost, string> = { blocks: "Blocks delivery", weakens: "Weakens review", info: "For your information" };

/** The report as the terminal shows it, grouped by cost. */
export function formatReport(report: DoctorReport, quiet = false): string {
  const groups = COST_ORDER.filter((c) => !(quiet && c === "info"))
    .map((cost) => [cost, report.findings.filter((f) => f.cost === cost)] as const)
    .filter(([, list]) => list.length);
  const lines = [`flows doctor: ${report.repo}`];
  if (report.detected.ecosystems.length) lines.push(`Detected: ${report.detected.ecosystems.join(", ")}`);
  for (const [cost, list] of groups) {
    lines.push("", `${HEADINGS[cost]} (${list.length})`);
    for (const f of list) lines.push(`  ${cost === "blocks" ? "✗" : cost === "weakens" ? "!" : "·"} ${f.message}${f.fix ? `\n      fix: ${f.fix}` : ""}`);
  }
  const blocking = report.findings.filter((f) => f.cost === "blocks").length;
  lines.push("", blocking ? `${blocking} finding(s) block delivery.` : "Nothing blocks delivery.");
  return lines.join("\n");
}

/**
 * `.flows.yaml` with what the doctor detected filled in: the agent, the
 * checks and the commands to run after a merge. An existing file keeps
 * every key and comment it has; only missing keys are added. Returns the
 * text and the keys it added.
 */
export function draftConfig(existing: string | undefined, config: ProjectConfig, detected: DetectedChecks, base?: string): { text: string; added: string[] } {
  const doc = YAML.parseDocument(existing ?? "");
  if (!doc.contents) doc.contents = doc.createNode({}) as never;
  const added: string[] = [];
  const setIfMissing = (path: string[], value: unknown) => {
    if (doc.hasIn(path)) return;
    doc.setIn(path, value);
    added.push(path.join("."));
  };
  setIfMissing(["project"], config.project);
  setIfMissing(["delivery", "agent"], "claude-code");
  if (base && base !== "main") setIfMissing(["delivery", "base"], base);
  if (detected.checks.length) setIfMissing(["delivery", "checks"], detected.checks);
  if (detected.afterMerge.length) setIfMissing(["delivery", "afterMerge"], detected.afterMerge);
  return { text: doc.toString(), added };
}

export type BaseCheck = { command: string; code: number; seconds: number; tail: string };

/**
 * Runs `delivery.checks` once on the base branch, in a scratch worktree the
 * function removes afterwards, and returns a finding for the first check
 * that fails. A check that fails before any change sends every attempt
 * back to the agent: the portfolio pilot's tests and its color lint both
 * failed on main, and only running them showed it. It stops at the first
 * failure, as delivery does. Files `delivery.copyToWorktree` names, such as
 * `.env`, are copied in. This runs the repo's own code, so the doctor does
 * it only with `--run-checks`.
 */
export async function runBaseChecks(
  config: ProjectConfig,
  base: string,
  run: (command: string, cwd: string) => Promise<{ code: number; output: string }> = runCommand,
): Promise<{ results: BaseCheck[]; findings: Finding[] }> {
  const dir = mkdtempSync(join(tmpdir(), "flows-doctor-checks-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", config.repoDir, ...args], { stdio: "pipe" });
  const results: BaseCheck[] = [];
  const removeScratch = () => {
    try {
      git("worktree", "remove", "--force", dir);
    } catch {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  // A stop, such as a cancel from the repo dashboard, still removes the scratch worktree.
  const onSignal = (signal: NodeJS.Signals) => {
    removeScratch();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  try {
    git("worktree", "add", "--detach", "--quiet", dir, base);
    for (const name of config.delivery.copyToWorktree ?? []) {
      if (existsSync(join(config.repoDir, name))) copyFileSync(join(config.repoDir, name), join(dir, name));
    }
    const suite = async () => {
      for (const command of config.delivery.checks) {
        const started = Date.now();
        const { code, output } = await run(command, dir);
        const tail = output.trim().split("\n").slice(-4).join("\n");
        results.push({ command, code, seconds: (Date.now() - started) / 1000, tail });
        if (code !== 0) break;
      }
    };
    if (config.delivery.checksLock === false) await suite();
    else await withChecksLock(config.project, "flows doctor", suite);
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    removeScratch();
  }
  const failed = results.find((r) => r.code !== 0);
  const findings: Finding[] = failed
    ? [
        {
          id: "checks.failing",
          cost: "blocks",
          message: `\`${failed.command}\` fails on ${base} before any change (exit ${failed.code}), so every attempt would fail it:\n${failed.tail.replace(/^/gm, "        ")}`,
          fix: `fix it on ${base}, or take it out of delivery.checks`,
        },
      ]
    : results.length
      ? [{ id: "checks.pass", cost: "info", message: `all ${results.length} checks pass on ${base}: ${results.map((r) => `${r.command} (${r.seconds.toFixed(1)}s)`).join(", ")}` }]
      : [];
  return { results, findings };
}
