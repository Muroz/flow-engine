import { existsSync } from "node:fs";
import { join } from "node:path";
import { logEntry, spawnLimited, type FlowDeps } from "@flows/core";
import type { LangGraphRunnableConfig } from "@langchain/langgraph";
import type { CheckResult, DeliveryState, DeliveryUpdate } from "../state";
import { recordGenerated, untrackedPaths } from "../agents/claude-code";
import { withChecksLock } from "../checks-lock";
import { say } from "./shared";

/**
 * Deterministic. Runs `delivery.checks` from .flows.yaml in the worktree, in
 * order, and stops at the first failure. A failure's last 2,000 characters
 * become a note for the agent. Offline, or with no checks set, it passes
 * without running anything.
 *
 * Files the checks write in the worktree, such as a test report or
 * screenshots, stay out of the change: in repo-dashboard, an e2e run's
 * `test-results/.last-run.json` reached the diff, and the review called it a
 * broken build.
 *
 * A check that fails runs once more before it counts. When the rerun
 * passes, the failure was the machine, not the change: the run goes on and
 * the journal lists the check as flaky, so it's fixed once in the project.
 * In repo-dashboard, T-102 and T-117 each spent a round raising the same
 * integration test's timeout, then collided at merge. `delivery.rerunChecks:
 * false` turns the rerun off.
 *
 * Reads `workdir`. Writes `checks`, `flaky` when a rerun passed, and
 * `fixNotes` on a failure.
 */
export const runChecks =
  (deps: FlowDeps) =>
  async (s: DeliveryState, config?: LangGraphRunnableConfig): Promise<DeliveryUpdate> => {
    const cmds = deps.config.delivery.checks;
    if (deps.offline || cmds.length === 0) {
      return { checks: { passed: true, output: "skipped", results: [] }, log: [logEntry("delivery.checks", { note: "skipped" })] };
    }
    const results: CheckResult[] = [];
    let failure: string | undefined;
    const flaky: string[] = [];
    // Only a git worktree can tell which files the checks wrote.
    const tracked = !!s.workdir && existsSync(join(s.workdir, ".git"));
    const before = tracked ? untrackedPaths(s.workdir!) : [];
    const suite = async () => {
      for (const command of cmds) {
        if (failure) {
          results.push({ command, status: "not run", seconds: 0 });
          continue;
        }
        say(config, `      running ${command}`);
        const started = Date.now();
        let { code, output } = await runCommand(command, s.workdir ?? deps.config.repoDir);
        let rerun = false;
        if (code !== 0 && deps.config.delivery.rerunChecks !== false) {
          say(config, `      ${command} failed; running it once more`);
          const first = output;
          ({ code, output } = await runCommand(command, s.workdir ?? deps.config.repoDir));
          rerun = true;
          if (code === 0) flaky.push(`${command} failed, then passed on a rerun: ${lastLines(first)}`);
        }
        const seconds = (Date.now() - started) / 1000;
        results.push({ command, status: code === 0 ? "passed" : "failed", seconds, ...(rerun ? { rerun } : {}) });
        if (code !== 0) failure = `${command} failed:\n${output.slice(-2000)}`;
      }
    };
    // Suites of the same project take turns, so one run's load can't fail another's timing test.
    if (deps.config.delivery.checksLock === false || !deps.config.project) await suite();
    else await withChecksLock(deps.config.project, s.task?.id ?? "another run", suite, (holder) => say(config, `      waiting for ${holder}'s checks to finish`));
    const passed = !failure;
    const generated = tracked ? recordGenerated(s.workdir!, before) : [];
    const left = generated.length ? [`left out of the change, since the checks wrote them: ${generated.join(", ")}`] : [];
    return {
      checks: { passed, output: failure ?? "ok", results },
      ...(failure ? { fixNotes: [failure] } : {}),
      ...(flaky.length ? { flaky } : {}),
      log: [
        logEntry("delivery.checks", {
          note: (passed ? `${cmds.length} passed` : `failed: ${results.find((r) => r.status === "failed")!.command}`) + (flaky.length ? `, ${flaky.length} only on a rerun` : ""),
          details: [...results.map(describeCheck), ...left],
        }),
      ],
    };
  };

/**
 * The merge gate's checks on the merged result, once a base that moved on
 * was merged into the task's branch. They take the project's checks lock, as
 * a round's checks do, and a failed command runs once more, so another run's
 * suite can't fail the merge. In repo-dashboard, T-126, T-133 and T-134 each
 * failed here while other runs' checks ran, and passed when run again alone.
 * A failure names the command and its last lines.
 */
export async function recheckMerged(
  deps: Pick<FlowDeps, "config">,
  owner: string,
  base: string,
  dir: string,
  log: (line: string) => void,
  run: (command: string, cwd: string) => Promise<{ code: number; output: string }> = runCommand,
): Promise<string | undefined> {
  const { project, delivery } = deps.config;
  let failed: string | undefined;
  const suite = async () => {
    for (const command of delivery.checks) {
      log(`${base} moved on; running ${command} on the merged result`);
      let { code, output } = await run(command, dir);
      if (code !== 0 && delivery.rerunChecks !== false) {
        log(`${command} failed; running it once more`);
        ({ code, output } = await run(command, dir));
      }
      if (code !== 0) {
        failed = `${command} failed: ${lastLines(output) || "no output"}`;
        return;
      }
    }
  };
  if (delivery.checksLock === false || !project) await suite();
  else await withChecksLock(project, owner, suite, (holder) => log(`waiting for ${holder}'s checks to finish`));
  return failed;
}

/** One check as a line, such as "✓ pnpm test (4.2s)". */
export const describeCheck = (r: CheckResult) =>
  `${{ passed: "✓", failed: "✗", "not run": "·" }[r.status]} ${r.command}${r.status === "not run" ? " (not run)" : ` (${r.seconds.toFixed(1)}s${r.rerun ? ", after a rerun" : ""})`}`;

/** The failure's last few non-empty lines, joined, for a one-line journal entry. */
const lastLines = (output: string) =>
  output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-3)
    .join(" / ")
    .slice(0, 300);

/**
 * Runs one shell command under the engine's CPU limits (`spawnLimited`), with
 * a ten-minute limit, and returns its exit code and combined output.
 */
export function runCommand(command: string, cwd: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const { child, stopped } = spawnLimited("/bin/sh", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"], timeoutMs: 10 * 60_000 });
    let output = "";
    child.stdout?.on("data", (d) => (output += d));
    child.stderr?.on("data", (d) => (output += d));
    child.on("close", (code) => {
      const why = stopped();
      resolve({ code: why ? 1 : (code ?? 1), output: why ? `${output}\n${command} ${why}` : output });
    });
    child.on("error", (e) => resolve({ code: 1, output: String(e) }));
  });
}
