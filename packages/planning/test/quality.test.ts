/**
 * Quality gates in a plan: the checks ADR clauses name, and whether the repo
 * or a task provides each one.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PlannedTask } from "@flows/core";
import { checksText, enforcers, gateGaps, repoScripts } from "../src/quality";
import { taskWarnings, unenforcedRules } from "../src/summaries";

const task = (over: Partial<PlannedTask>): PlannedTask => ({
  id: "T-1",
  title: "Thing",
  requirementIds: ["R-1"],
  adrRefs: [],
  dependsOn: [],
  acceptanceCriteria: ["works"],
  risk: "low",
  ...over,
});

test("enforcers reads the checks a clause names, and none for review alone", () => {
  assert.deepEqual(enforcers("Route handlers never import `pg` (enforced by `no-restricted-imports`)."), ["no-restricted-imports"]);
  assert.deepEqual(enforcers("Layers import downwards only (enforced by `pnpm lint:deps` and `tsc`)"), ["lint:deps", "tsc"]);
  assert.deepEqual(enforcers("No literal colours (enforced by stylelint)"), ["stylelint"]);
  assert.deepEqual(enforcers("Errors name the file (enforced by review)"), []);
  assert.deepEqual(enforcers("Route handlers never import `pg`."), []);
});

test("gateGaps lists a check that neither the repo nor any task provides", () => {
  const adrs = [
    { id: "ADR-0001", title: "", clauses: ["Never import `pg` in routes (enforced by `no-restricted-imports`)", "Layers (enforced by `lint:deps`)", "Tokens only (enforced by `no-literal-style-values`)"] },
  ];
  const tasks = [task({ acceptanceCriteria: ["`eslint.config.js` adds a `no-restricted-imports` rule for `pg`, and `pnpm lint` fails on a sample import"] })];
  const known = ["lint:deps: depcruise src", "tools/stylelint/other-rule.mjs"];
  assert.deepEqual(gateGaps(adrs, tasks, known), [
    "ADR-0001 clause 3 is enforced by `no-literal-style-values`, which the repo doesn't have and no task adds",
  ]);
  assert.deepEqual(gateGaps(adrs, tasks, [...known, "tools/stylelint/no-literal-style-values.mjs"]), [], "a file with the rule's name counts");
});

test("repoScripts and checksText tell a planner which checks exist", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "flows-quality-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(repoScripts(dir), [], "no package.json");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest run && pnpm lint:styles", "lint:styles": "stylelint 'src/**/*.css'" } }));
  const scripts = repoScripts(dir);
  assert.deepEqual(scripts, ["test: vitest run && pnpm lint:styles", "lint:styles: stylelint 'src/**/*.css'"]);
  assert.match(checksText(["pnpm test"], scripts), /runs these on every task, in order: `pnpm test`[\s\S]*- lint:styles: stylelint/);
  assert.equal(checksText([], []), "The flow runs no checks yet.");
});

test("a rule over many files must name what enforces it", () => {
  // From T-035 in repo-dashboard: the first sentence cost three review rounds on the agent's own checker.
  assert.deepEqual(unenforcedRules(["No rule sets `outline: none` or `outline: 0` without a matching `:focus-visible` ring. An e2e test tabs through the toolbar."]), [
    "No rule sets `outline: none` or `outline: 0` without a matching `:focus-visible` ring.",
  ]);
  assert.deepEqual(unenforcedRules(["No other file under `src/renderer` contains `@font-face`."]), ["No other file under `src/renderer` contains `@font-face`."]);
  assert.deepEqual(unenforcedRules(["No file under `src/renderer` imports `electron`, and `pnpm lint:deps` fails on one that does."]), [], "names a script");
  assert.deepEqual(unenforcedRules(["A unit test asserts that no module but `remoteUrl.ts` parses a remote URL."]), [], "names a test");
  assert.deepEqual(unenforcedRules(["New files `FolderOpenIcon.tsx`, `TerminalIcon.tsx` and `GearIcon.tsx` each export a component that returns an inline `<svg>`."]), [], "each of the files it names");
  assert.deepEqual(unenforcedRules(["Each component under `src/renderer` uses `IconButton` for an icon-only control."]), ["Each component under `src/renderer` uses `IconButton` for an icon-only control."], "each of a kind, not of named files");
  assert.deepEqual(unenforcedRules(["It does not report the declaration when, for each selector of that rule, the same stylesheet has a `:focus-visible` rule."]), [], "describes what the task's own check reports");
  assert.deepEqual(unenforcedRules(["It cancels every request whose scheme is not file:."]), [], "about behaviour, not files");
  // False positives from repo-dashboard's plan: a one-off migration and a scenario's outcome.
  assert.deepEqual(unenforcedRules(["Any file still holding a literal value when this task starts is converted to tokens in this diff."]), [], "a migration");
  assert.deepEqual(unenforcedRules(["Any stylesheet the rule reports at the start of this task gains a `:focus-visible` rule set."]), [], "a migration");
  assert.deepEqual(unenforcedRules(["It then shows that mtimes are unchanged and that no file was created under the repo."]), [], "a scenario's outcome");
  assert.deepEqual(unenforcedRules(["HEAD then equals the upstream, status is clean and no marker file exists."]), [], "a scenario's outcome");
  const warnings = taskWarnings([task({ id: "T-9", description: "Adds focus rings.", acceptanceCriteria: ["No rule sets `outline: none`."] })], []);
  assert.deepEqual(warnings, ['T-9: "No rule sets `outline: none`." names no check; say which lint rule, script or test enforces it']);
});

test("a size L task is flagged for splitting", () => {
  // In repo-dashboard an L task cost about 2.6 times an S one and looped more.
  const t = (id: string, estimate: "S" | "M" | "L") => ({ id, title: "t", description: "d", requirementIds: ["R-1"], adrRefs: [], dependsOn: [], acceptanceCriteria: ["works"], outOfScope: [], risk: "low" as const, estimate });
  const warnings = taskWarnings([t("T-1", "L"), t("T-2", "M")], []);
  assert.deepEqual(warnings, ["T-1: size L; split it into S or M tasks, with any new test harness in its own task first"]);
});
