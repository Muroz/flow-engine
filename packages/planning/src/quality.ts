/**
 * Deterministic quality gates in a plan. An ADR clause a tool can check ends
 * with the check that enforces it, such as "(enforced by `lint:deps`)". The
 * plan then needs a task that adds each check the repo doesn't have yet, so
 * the flow runs it on every later task. Otherwise a reviewer judges the rule
 * again each round, and a coding agent writes its own checker inside a
 * feature task: T-035 in repo-dashboard spent three rounds on one.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PlannedTask } from "@flows/core";

const ENFORCED_BY = /\(enforced by:?\s*([^)]+)\)/i;
const BY_REVIEW = /^(the )?(review|reviewers?|a reviewer|code review)$/i;
const RUNNER = /^(pnpm|npm run|npm|yarn|npx|bun run|make)\s+/i;

/** The checks a clause's "(enforced by ...)" names: its backticked parts, or the whole text. Review alone names none. */
export function enforcers(clause: string): string[] {
  const named = clause.match(ENFORCED_BY)?.[1]?.trim();
  if (!named || BY_REVIEW.test(named)) return [];
  const ticked = [...named.matchAll(/`([^`]+)`/g)].map((m) => m[1]!.trim());
  return (ticked.length ? ticked : [named]).map((n) => n.replace(RUNNER, ""));
}

/** The repo's package.json scripts, as "name: command" lines. Empty when there is none. */
export function repoScripts(repoDir: string): string[] {
  const path = join(repoDir, "package.json");
  if (!existsSync(path)) return [];
  try {
    const scripts = JSON.parse(readFileSync(path, "utf8")).scripts ?? {};
    return Object.entries(scripts).map(([name, command]) => `${name}: ${command}`);
  } catch {
    return [];
  }
}

/**
 * The repo's checks for a planner's prompt: the commands delivery runs on
 * every task, then the scripts they can reach.
 */
export function checksText(checks: string[], scripts: string[]): string {
  const run = checks.length ? `The flow runs these on every task, in order: ${checks.map((c) => `\`${c}\``).join(", ")}.` : "The flow runs no checks yet.";
  return scripts.length ? `${run}\n\nScripts in package.json:\n${scripts.map((s) => `- ${s}`).join("\n")}` : run;
}

/**
 * One line per ADR clause whose enforcing check the repo doesn't have and no
 * task adds. `known` is what shows a check exists already: the repo's
 * scripts and file paths. A task adds a check when its text names it.
 */
export function gateGaps(adrs: { id: string; clauses: string[] }[], tasks: PlannedTask[], known: string[]): string[] {
  const have = known.join("\n").toLowerCase();
  const planned = tasks.map((t) => [t.title, t.description ?? "", ...t.acceptanceCriteria].join("\n").toLowerCase());
  return adrs.flatMap((a) =>
    a.clauses.flatMap((clause, i) =>
      enforcers(clause)
        .filter((name) => !have.includes(name.toLowerCase()) && !planned.some((t) => t.includes(name.toLowerCase())))
        .map((name) => `${a.id} clause ${i + 1} is enforced by \`${name}\`, which the repo doesn't have and no task adds`),
    ),
  );
}
