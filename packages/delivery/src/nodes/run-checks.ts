import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { logEntry, type FlowDeps } from "@flows/core";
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
 * Reads `workdir`. Writes `checks`, and `fixNotes` on a failure.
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
        const { code, output } = await runCommand(command, s.workdir ?? deps.config.repoDir);
        const seconds = (Date.now() - started) / 1000;
        results.push({ command, status: code === 0 ? "passed" : "failed", seconds });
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
      log: [
        logEntry("delivery.checks", {
          note: passed ? `${cmds.length} passed` : `failed: ${results.find((r) => r.status === "failed")!.command}`,
          details: [...results.map(describeCheck), ...left],
        }),
      ],
    };
  };

/** One check as a line, such as "✓ pnpm test (4.2s)". */
export const describeCheck = (r: CheckResult) =>
  `${{ passed: "✓", failed: "✗", "not run": "·" }[r.status]} ${r.command}${r.status === "not run" ? " (not run)" : ` (${r.seconds.toFixed(1)}s)`}`;

/** Runs one shell command, with a ten-minute limit, and returns its exit code and combined output. */
export function runCommand(command: string, cwd: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, stdio: ["ignore", "pipe", "pipe"], timeout: 10 * 60_000 });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
    child.on("error", (e) => resolve({ code: 1, output: String(e) }));
  });
}
