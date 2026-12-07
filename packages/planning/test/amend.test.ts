/**
 * Amend mode: reading the plan, numbering, building the files, the checks,
 * the routing and one offline run through both gates.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ENGINE_ROOT, MockJudge, MockModelClient, renderAdr, type FlowDeps, type PlannedTask, type ProjectConfig } from "@flows/core";
import { Command } from "@langchain/langgraph";
import {
  afterCheck,
  buildAmendGraph,
  buildFiles,
  checkAmend,
  findCycle,
  loadCurrentPlan,
  numbering,
  parseAdrVerdicts,
  parseRequirements,
  registerPlanningMocks,
  renumber,
  type AmendInput,
  type AmendState,
  type CurrentPlan,
} from "../src";
import { mapPath, problemsText } from "../src/amend/nodes";

const PRD = `# PRD

## Requirements
- R-1: The list shows every item.
- R-2: Items can be edited.

## Later
- R-3 (now R-9, as export): Export the list.

## Architecture
One page.
`;

const TASKS = `tasks:
  - id: T-001
    status: done
    title: List items
    requirementIds:
      - R-1
    adrRefs:
      - ADR-0001
    dependsOn: []
    acceptanceCriteria:
      - Shows every item
    risk: low
  - id: T-002
    title: Edit items
    requirementIds:
      - R-2
    adrRefs: []
    dependsOn:
      - T-001
    acceptanceCriteria:
      - Saves an edit
    risk: low
  - id: T-003
    title: "Search items, a title long enough that the YAML writer would fold it onto
      a second line"
    requirementIds:
      - R-1
    adrRefs: []
    dependsOn:
      - T-001
    acceptanceCriteria:
      - Filters by name
    risk: low
`;

const adr = (id: string, title: string, clauses: string[]) =>
  renderAdr({ id, title, date: "2026-11-01", context: "Why.", clauses, consequences: "What follows." });

const project = `amend-test-${process.pid}`;
const journalDir = join(ENGINE_ROOT, "runs", project);
const dirs: string[] = [];
after(() => {
  for (const d of [...dirs, journalDir]) rmSync(d, { recursive: true, force: true });
});

/** A project with T-001 done, T-002 merged per the journal but unmarked, T-003 todo, and ADR-0002 written by T-002's delivery. */
function fixture(): { config: ProjectConfig; runsDir: string } {
  const root = mkdtempSync(join(tmpdir(), "amend-"));
  dirs.push(root);
  mkdirSync(join(root, "docs", "adr"), { recursive: true });
  mkdirSync(join(root, "plan"), { recursive: true });
  writeFileSync(join(root, "docs", "prd.md"), PRD);
  writeFileSync(join(root, "plan", "tasks.yaml"), TASKS);
  writeFileSync(join(root, "docs", "adr", "0001-items-live-in-one-json-file.md"), adr("ADR-0001", "Items live in one JSON file", ["Items are saved to items.json.", "Writes are atomic."]));
  writeFileSync(join(root, "docs", "adr", "0002-edits-are-debounced.md"), adr("ADR-0002", "Edits are debounced", ["An edit saves 500 ms after typing stops."]));
  mkdirSync(journalDir, { recursive: true });
  writeFileSync(join(journalDir, "journal.md"), "# journal\n\n## T-001: List items (2026-11-02)\n\nDone.\n\n## T-002: Edit items (2026-11-03)\n\nDone.\n\nFollow-ups the review left open:\n\n- [docs: minor] Reword the save comment\n");
  const runsDir = join(root, "runs");
  const run = join(runsDir, "2026-11-03T10-00-00-000Z-deliver-T-002");
  mkdirSync(run, { recursive: true });
  const diff = "diff --git a/docs/adr/0002-edits-are-debounced.md b/docs/adr/0002-edits-are-debounced.md\nnew file mode 100644\n--- /dev/null\n+++ b/docs/adr/0002-edits-are-debounced.md\n+# ADR-0002\n";
  writeFileSync(join(run, "state.json"), JSON.stringify({ outcome: "merged", diff }));
  const config = { project, repoDir: root, artifactsDir: root, models: { default: "m" }, conventions: [], standards: [] } as unknown as ProjectConfig;
  return { config, runsDir };
}

const task = (over: Partial<PlannedTask>): PlannedTask => ({
  id: "T-new-1",
  title: "Overdue label",
  requirementIds: ["R-new-1"],
  adrRefs: [],
  dependsOn: ["T-002"],
  acceptanceCriteria: ["An item due yesterday shows Overdue"],
  outOfScope: ["Export: R-9"],
  risk: "low",
  ...over,
});

function input(plan: CurrentPlan, over: Partial<AmendInput> = {}): AmendInput {
  const reqs = { added: [{ id: "R-new-1", text: "Overdue items show a label." }], reworded: [{ id: "R-2", text: "Items can be edited and deleted." }], superseded: [{ id: "R-1", by: "R-new-1", note: "with labels" }] };
  const adrs = [{ id: "ADR-new-1", title: "Overdue uses the due date", context: "R-new-1.", clauses: ["Overdue compares the due date with today."], consequences: "None.", relations: [{ kind: "Amends" as const, id: "ADR-0001", clauses: [1] }] }];
  const tasks = { added: [task({})], updated: [], dropped: [], feedbackMap: [{ item: 1, answeredBy: ["R-new-1", "T-new-1"] }] };
  const ids = numbering(plan, reqs, adrs, tasks);
  return {
    plan,
    reqs: renumber(reqs, ids),
    adrs: renumber(adrs, ids),
    tasks: renumber(tasks, ids),
    verdicts: [{ id: "ADR-0002", verdict: "reject" }],
    section: "From feedback.md, 2026-11-30",
    date: "2026-11-30",
    ...over,
  };
}

test("parseRequirements reads plain and superseded requirements", () => {
  assert.deepEqual(parseRequirements(PRD), [
    { id: "R-1", text: "The list shows every item." },
    { id: "R-2", text: "Items can be edited." },
    { id: "R-3", text: "Export the list.", supersededBy: "R-9" },
  ]);
});

test("loadCurrentPlan marks journal tasks done and finds the ADRs delivery wrote", () => {
  const { config, runsDir } = fixture();
  const plan = loadCurrentPlan(config, runsDir);
  assert.deepEqual(plan.tasks.map((t) => [t.id, t.status]), [["T-001", "done"], ["T-002", "done"], ["T-003", "todo"]]);
  assert.deepEqual(plan.unmarkedDone, ["T-002"]);
  assert.deepEqual(plan.born, [{ id: "ADR-0002", taskId: "T-002" }]);
  assert.deepEqual(plan.followUps, [{ taskId: "T-002", text: "[docs: minor] Reword the save comment" }]);
});

test("an ADR delivery wrote that you already accepted isn't asked about again", () => {
  // The second repo-dashboard amend asked again about nine ADRs the first one had accepted.
  const { config, runsDir } = fixture();
  const file = join(config.artifactsDir, "docs", "adr", "0002-edits-are-debounced.md");
  writeFileSync(file, readFileSync(file, "utf8").replace(/## Status\n\w+/, "## Status\nAccepted"));
  assert.match(readFileSync(file, "utf8"), /## Status\nAccepted/);
  assert.deepEqual(loadCurrentPlan(config, runsDir).born, []);
});

test("numbering continues after the highest id the plan uses", () => {
  const { config, runsDir } = fixture();
  const x = input(loadCurrentPlan(config, runsDir));
  assert.equal(x.reqs.added[0]!.id, "R-10", "R-9 is named in a superseded marker, so R-10 comes next");
  assert.equal(x.adrs[0]!.id, "ADR-0003");
  assert.equal(x.tasks.added[0]!.id, "T-004");
  assert.deepEqual(x.tasks.added[0]!.requirementIds, ["R-10"]);
  assert.deepEqual(x.tasks.feedbackMap[0]!.answeredBy, ["R-10", "T-004"]);
});

test("buildFiles edits the plan in place and leaves everything else byte for byte", () => {
  const { config, runsDir } = fixture();
  const plan = loadCurrentPlan(config, runsDir);
  const x = input(plan);
  const built = buildFiles(x);

  assert.match(built.prd, /^- R-1 \(now R-10, with labels\): The list shows every item\.$/m);
  assert.match(built.prd, /^- R-2: Items can be edited and deleted\.$/m);
  assert.match(built.prd, /## From feedback\.md, 2026-11-30\n- R-10: Overdue items show a label\.\n\n## Later/);

  assert.match(built.tasksText, /  - id: T-002\n    status: done\n    title: Edit items/);
  assert.ok(built.tasksText.includes(TASKS.slice(TASKS.indexOf("  - id: T-003"))), "T-003 is untouched, folded title and all");
  assert.match(built.tasksText, /  - id: T-004\n    status: todo\n    title: Overdue label/);

  const files = [...built.adrFiles.keys()].sort();
  assert.deepEqual(files, ["0001-items-live-in-one-json-file.md", "0002-edits-are-debounced.md", "0003-overdue-uses-the-due-date.md"]);
  const first = built.adrFiles.get("0001-items-live-in-one-json-file.md")!;
  assert.match(first, /## Status\nAccepted\n/, "a planned ADR a done task follows is accepted");
  assert.match(first, /- Amended by \[ADR-0003\]\(0003-overdue-uses-the-due-date\.md\) clause 1/);
  assert.ok(!first.includes("None."), "the Relations placeholder goes");
  assert.match(built.adrFiles.get("0002-edits-are-debounced.md")!, /## Status\nDeprecated\n/);
  assert.match(built.adrFiles.get("0003-overdue-uses-the-due-date.md")!, /- Amends \[ADR-0001\]\(0001-items-live-in-one-json-file\.md\) clause 1/);

  assert.deepEqual(checkAmend(x, built, 1), []);
});

test("a superseding ADR marks the old one superseded on both sides", () => {
  const { config, runsDir } = fixture();
  const plan = loadCurrentPlan(config, runsDir);
  const x = input(plan, {
    adrs: [{ id: "ADR-0003", title: "Edits save at once", context: "Owner's note.", clauses: ["An edit saves immediately."], consequences: "More writes.", relations: [{ kind: "Supersedes", id: "ADR-0002" }] }],
    verdicts: [{ id: "ADR-0002", verdict: "rework", note: "save at once" }],
  });
  const built = buildFiles(x);
  assert.match(built.adrFiles.get("0002-edits-are-debounced.md")!, /## Status\nSuperseded by \[ADR-0003\]\(0003-edits-save-at-once\.md\)\n/);
  assert.deepEqual(checkAmend(x, built, 1).filter((p) => p.node === "adrs"), []);
});

test("checkAmend catches edits to done tasks, missing fields, bad ids, cycles and unanswered feedback", () => {
  const { config, runsDir } = fixture();
  const plan = loadCurrentPlan(config, runsDir);
  const x = input(plan, {
    tasks: {
      added: [task({ id: "T-004", outOfScope: [], dependsOn: ["T-005"] }), task({ id: "T-005", requirementIds: ["R-10"], dependsOn: ["T-004"] })],
      updated: [{ ...plan.tasks[0]!, title: "Changed" }],
      dropped: [],
      feedbackMap: [{ item: 1, answeredBy: ["T-099"] }],
    },
  });
  const texts = checkAmend(x, buildFiles(x), 2).map((p) => p.text);
  const has = (re: RegExp) => assert.ok(texts.some((t) => re.test(t)), `expected ${re} in:\n${texts.join("\n")}`);
  has(/T-001 is done; only a todo task can be updated or dropped/);
  has(/T-004 \(Overdue label\) has no out-of-scope list/);
  has(/dependency cycle: T-004 → T-005 → T-004|dependency cycle: T-005 → T-004 → T-005/);
  has(/feedback item 1 is answered by T-099, which doesn't exist/);
  has(/feedback item 2 has no answer/);
});

test("findCycle ignores tasks outside the list and finds a loop", () => {
  assert.equal(findCycle([task({ id: "A", dependsOn: ["Z"] })]), undefined);
  assert.deepEqual(findCycle([task({ id: "A", dependsOn: ["B"] }), task({ id: "B", dependsOn: ["A"] })]), ["A", "B", "A"]);
});

test("parseAdrVerdicts reads your notes and accepts every ADR you don't name", () => {
  const born = [{ id: "ADR-0011", taskId: "T-024" }, { id: "ADR-0012", taskId: "T-024" }, { id: "ADR-0013", taskId: "T-025" }];
  assert.deepEqual(parseAdrVerdicts("Fetch stays opt-in.\nADR-0012: reject, the env var is enough\nadr-0013 - rework: drop clause 2", born), [
    { id: "ADR-0011", verdict: "accept" },
    { id: "ADR-0012", verdict: "reject", note: "the env var is enough" },
    { id: "ADR-0013", verdict: "rework", note: "drop clause 2" },
  ]);
});

test("problems go back to the earliest draft that caused one, at most twice", () => {
  const s = (over: Partial<AmendState>) => ({ problems: [], fixRounds: 1, ...over }) as AmendState;
  assert.equal(afterCheck(s({})), "crossCheck");
  assert.equal(afterCheck(s({ problems: [{ node: "tasks", text: "x" }] })), "amendTasks");
  assert.equal(afterCheck(s({ problems: [{ node: "tasks", text: "x" }, { node: "adrs", text: "y" }] })), "amendAdrs");
  assert.equal(afterCheck(s({ problems: [{ node: "adrs", text: "y" }, { node: "requirements", text: "z" }] })), "amendRequirements");
  assert.equal(afterCheck(s({ problems: [{ node: "tasks", text: "x" }], fixRounds: 2 })), "crossCheck");
  // The plugin amend: a cut-off task reply left no tasks, and the "no task creates this file" problems sent the ADRs back.
  const empty = { added: [], updated: [], dropped: [], feedbackMap: [] };
  assert.equal(afterCheck(s({ items: ["a"], tasks: empty, problems: [{ node: "adrs", text: "no task creates test/x.test.ts" }] })), "amendTasks");
  assert.equal(afterCheck(s({ items: [], tasks: empty, problems: [{ node: "adrs", text: "y" }] })), "amendAdrs", "with no feedback, an empty draft is fine");
});

test("an offline amend runs both gates, fixes its own draft once and writes the proposal", async () => {
  const { config, runsDir } = fixture();
  const deps = { config, model: new MockModelClient(), judge: new MockJudge() } as unknown as FlowDeps;
  registerPlanningMocks(deps);
  const out = mkdtempSync(join(tmpdir(), "amend-out-"));
  dirs.push(out);
  const feedback = join(config.artifactsDir, "feedback.md");
  writeFileSync(feedback, "- Show which items are overdue\n- Let me export the list\n");
  const graph = buildAmendGraph(deps, { outDir: join(out, "proposed"), detailDir: out, runsDir });
  const thread = { configurable: { thread_id: "amend-test" } };
  const gates: string[] = [];
  let state: any = await graph.invoke({ feedbackPath: feedback, includeFollowUps: false }, thread);
  while (state.__interrupt__?.length) {
    const gate = state.__interrupt__[0].value.gate as string;
    gates.push(gate);
    const resume = gate === "amend-settle" ? { decision: "continue", notes: "Use the due date.\nADR-0002: reject, edits save at once" } : { decision: "approve" };
    state = await graph.invoke(new Command({ resume }), thread);
  }
  assert.deepEqual(gates, ["amend-settle", "amend-approve"]);
  assert.equal(state.fixRounds, 2, "the first task draft had no out-of-scope list");
  assert.deepEqual(state.problems, []);
  const tasks = readFileSync(join(out, "proposed", "plan", "tasks.yaml"), "utf8");
  assert.match(tasks, /  - id: T-004\n    status: todo\n    title: Overdue label on list items/);
  assert.match(readFileSync(join(out, "proposed", "docs", "prd.md"), "utf8"), /- R-10: An item past its due date shows an Overdue label\./);
  assert.match(readFileSync(join(out, "proposed", "docs", "adr", "0002-edits-are-debounced.md"), "utf8"), /## Status\nDeprecated/);
  assert.match(readFileSync(join(out, "changes.md"), "utf8"), /Deprecated ADR-0002: edits save at once/);
  assert.match(readFileSync(join(out, "proposed", "plan", "feedback.md"), "utf8"), /\| Let me export the list \| R-11 \|/);
});

test("a link only one ADR records gets its other side, and old problems don't send the draft back", () => {
  const { config, runsDir } = fixture();
  const path = join(config.artifactsDir, "docs", "adr", "0002-edits-are-debounced.md");
  writeFileSync(path, readFileSync(path, "utf8").replace("## Relations\nNone.", "## Relations\n- Related to [ADR-0001](0001-items-live-in-one-json-file.md)"));
  const plan = loadCurrentPlan(config, runsDir);
  const x = input(plan);
  const built = buildFiles(x);
  assert.deepEqual(built.repaired, ["ADR-0001: Related to ADR-0002"]);
  assert.match(built.adrFiles.get("0001-items-live-in-one-json-file.md")!, /- Related to \[ADR-0002\]\(0002-edits-are-debounced\.md\)/);
  assert.deepEqual(checkAmend(x, built, 1), []);
});

test("asTask keeps only the ids in its id lists", async () => {
  const { asTask } = await import("../src");
  const t = asTask({ title: "x", adrRefs: ["ADR-0017 clause 1", "ADR-0017 clause 2", "ADR-new-1"], requirementIds: ["R-52 (badge colours)"], dependsOn: ["T-030", "T-new-2: tokens"] }, "T-new-1");
  assert.deepEqual(t.adrRefs, ["ADR-0017", "ADR-new-1"]);
  assert.deepEqual(t.requirementIds, ["R-52"]);
  assert.deepEqual(t.dependsOn, ["T-030", "T-new-2"]);
});

test("checkAmend sends back paths that don't fit the repo, to the draft that wrote them", () => {
  const { config, runsDir } = fixture();
  const plan = { ...loadCurrentPlan(config, runsDir), files: ["src/items.ts", "e2e/items.spec.ts"] };
  const x = input(plan, {
    tasks: {
      added: [
        task({ id: "T-004", acceptanceCriteria: ["`test/integration/offline.integration.test.ts` is extended to check the label"] }),
        task({ id: "T-005", title: "Shift test", acceptanceCriteria: ["`test/e2e/shift.e2e.test.ts` measures layout shift"] }),
        task({ id: "T-006", title: "Label test", acceptanceCriteria: ["`e2e/label.spec.ts` checks the label", "`src/items.ts` is extended"] }),
      ],
      updated: [],
      dropped: [],
      feedbackMap: [{ item: 1, answeredBy: ["T-004"] }],
    },
    adrs: [{ id: "ADR-0003", title: "Labels are tested offline", context: "R-3.", clauses: ["`test/integration/offline.integration.test.ts` launches the app offline."], consequences: "None.", relations: [] }],
  });
  const problems = checkAmend(x, buildFiles(x), 1).filter((p) => /`/.test(p.text));
  assert.deepEqual(
    problems.map((p) => [p.node, p.text.split(":")[0]]),
    [
      ["tasks", "T-004 (Overdue label)"],
      ["tasks", "T-005 (Shift test)"],
      ["adrs", "ADR-0003 (Labels are tested offline)"],
    ],
  );
  assert.match(problems[0]!.text, /tests live in `e2e\/`/);
});

test("checkAmend sends back a criterion that rewrites an existing ADR, but not one that adds a link", () => {
  // From T-050 in repo-dashboard: three review rounds on text the agent is told never to write.
  const { config, runsDir } = fixture();
  const plan = loadCurrentPlan(config, runsDir);
  const file = `docs/adr/${plan.adrs[0]!.file}`;
  const rewrite = `\`${file}\` near line 24 says \`rev-parse\` still runs before a refused fetch.`;
  const link = `\`${file}\` gains an "Amended by ADR-0009 clause 1" line in its Relations.`;
  const x = input(plan, { tasks: { added: [task({ id: "T-004", acceptanceCriteria: [rewrite, link] })], updated: [], dropped: [], feedbackMap: [{ item: 1, answeredBy: ["T-004"] }] } });
  const texts = checkAmend(x, buildFiles(x), 1).filter((p) => /existing ADR's text/.test(p.text)).map((p) => p.text);
  assert.equal(texts.length, 1, texts.join("\n"));
  assert.match(texts[0]!, /near line 24 says .* changes an existing ADR's text, which delivery never edits/);
});

test("checkAmend sends back a rule over many files with no check, and a check a new ADR names that nothing adds", () => {
  const { config, runsDir } = fixture();
  const plan = { ...loadCurrentPlan(config, runsDir), files: ["src/items.ts"], scripts: ["lint: eslint ."] };
  const x = input(plan, {
    tasks: {
      added: [task({ id: "T-004", acceptanceCriteria: ["No file under `src/ui` imports `src/db`."] })],
      updated: [],
      dropped: [],
      feedbackMap: [{ item: 1, answeredBy: ["T-004"] }],
    },
    adrs: [
      {
        id: "ADR-0003",
        title: "The UI never reads the database",
        context: "R-3.",
        clauses: ["`src/ui` never imports `src/db` (enforced by `lint:deps`).", "Queries are typed (enforced by `lint`)."],
        consequences: "None.",
        relations: [],
      },
    ],
  });
  const texts = checkAmend(x, buildFiles(x), 1).map((p) => `${p.node}: ${p.text}`);
  assert.ok(texts.some((t) => /^tasks: T-004 \(Overdue label\): "No file under `src\/ui` imports `src\/db`\." is a rule over many files that names no check/.test(t)), texts.join("\n"));
  assert.ok(texts.some((t) => /^tasks: ADR-0003 clause 1 is enforced by `lint:deps`, which the repo doesn't have and no task adds/.test(t)), texts.join("\n"));
  assert.ok(!texts.some((t) => /clause 2 is enforced/.test(t)), "the repo has `lint`");
});

test("a retry gets its last draft back with the problems, so it fixes them without starting over", () => {
  // From the second real amend: a retry for one missing requirement id came back without the whole docs task.
  const docs = { id: "T-new-11", title: "Docs follow-ups", requirementIds: [], adrRefs: [], dependsOn: [], acceptanceCriteria: ["Fix the comment."], outOfScope: [], risk: "low" as const };
  const s = { problems: [{ node: "tasks" as const, text: "T-new-11 names no requirement" }], reqs: undefined, adrs: [], tasks: { added: [docs], updated: [], dropped: [], feedbackMap: [{ item: 7, answeredBy: ["T-new-11"] }] } };
  const text = problemsText(s, "tasks");
  assert.match(text, /^PROBLEMS IN YOUR LAST DRAFT, FIX THESE:\n- T-new-11 names no requirement/);
  assert.match(text, /YOUR LAST DRAFT\. Start from it: keep everything that the problems above/);
  assert.match(text, /"id": "T-new-11"/);
  assert.match(text, /"answeredBy": \[\s*"T-new-11"\s*\]/);
  assert.equal(problemsText(s, "adrs"), "", "no problems and no draft, so nothing to say");
  const revising = problemsText({ ...s, problems: [] }, "tasks");
  assert.doesNotMatch(revising, /PROBLEMS/);
  assert.match(revising, /^YOUR LAST DRAFT\. Start from it/, "a revise starts from the last draft too");
});

test("a conflict goes back to the task draft once, a revise starts from the last draft, and the gate says what went back", async () => {
  const { config, runsDir } = fixture();
  const model = new MockModelClient();
  const prompts: { tag: string; user: string }[] = [];
  let conflictCalls = 0;
  model.register((req) => {
    prompts.push({ tag: req.tag, user: req.user });
    if (req.tag !== "amend.conflicts") return undefined;
    conflictCalls++;
    // Every check finds the same conflict, so the second one reaches the gate.
    return JSON.stringify({ conflicts: [{ taskId: "T-004", text: "An item due today does not", conflictsWith: "R-10", why: "R-10 counts today as overdue.", settle: "Follow R-10." }] });
  });
  const deps = { config, model, judge: new MockJudge() } as unknown as FlowDeps;
  registerPlanningMocks(deps);
  const out = mkdtempSync(join(tmpdir(), "amend-out-"));
  dirs.push(out);
  const feedback = join(config.artifactsDir, "feedback.md");
  writeFileSync(feedback, "- Show which items are overdue\n- Let me export the list\n");
  const graph = buildAmendGraph(deps, { outDir: join(out, "proposed"), detailDir: out, runsDir });
  const thread = { configurable: { thread_id: "amend-conflicts" } };
  let state: any = await graph.invoke({ feedbackPath: feedback, includeFollowUps: false }, thread);
  state = await graph.invoke(new Command({ resume: { decision: "continue" } }), thread);

  const gate = state.__interrupt__[0].value;
  assert.equal(gate.gate, "amend-approve");
  assert.equal(conflictCalls, 2, "checked, sent back, checked again");
  const settling = prompts.filter((p) => p.tag === "amend.tasks").at(-1)!.user;
  assert.match(settling, /T-004: "An item due today does not" contradicts R-10\..*Settle it in the task/);
  assert.match(settling, /YOUR LAST DRAFT\. Start from it/);
  assert.match(gate.summary, /1 conflict\(s\) to settle/, "still in conflict after one round, so you choose");
  assert.match(gate.summary, /1 conflict\(s\) went back to the task draft/);

  const before = prompts.length;
  state = await graph.invoke(new Command({ resume: { decision: "revise", notes: "Keep T-004." } }), thread);
  const after = prompts.slice(before);
  for (const tag of ["amend.requirements", "amend.tasks"]) {
    assert.match(after.find((p) => p.tag === tag)!.user, /YOUR LAST DRAFT\. Start from it/, `${tag} starts from its last draft on a revise`);
  }
  assert.equal(state.__interrupt__[0].value.gate, "amend-approve");
});

test("the feedback map is named after the feedback file, so two amends on one day keep both", () => {
  assert.equal(mapPath("/x/qa/feedback-2026-12-02-design.md"), "plan/feedback-2026-12-02-design.md");
  assert.equal(mapPath("/x/notes.md", "docs/flow/feedback"), "docs/flow/feedback/feedback-notes.map.md");
  assert.equal(mapPath("/x/notes.md"), "plan/feedback-notes.md");
});

test("checkAmend sends a size L task back to be split", () => {
  const { config, runsDir } = fixture();
  const x = input(loadCurrentPlan(config, runsDir), { tasks: { added: [task({ id: "T-004", estimate: "L" })], updated: [], dropped: [], feedbackMap: [{ item: 1, answeredBy: ["T-004"] }] } });
  const texts = checkAmend(x, buildFiles(x), 1).map((p) => p.text);
  assert.ok(texts.some((t) => /T-004 \(Overdue label\) is size L; split it/.test(t)), texts.join("\n"));
});

test("changes.md keeps the conflicts to settle and the ones sent back", async () => {
  const { conflictSections } = await import("../src/amend/nodes");
  const text = conflictSections({ conflicts: ["T-1 contradicts R-2."], settled: ["T-3 contradicts ADR-0004 clause 1."] });
  assert.match(text, /## Conflicts to settle[\s\S]*- T-1 contradicts R-2\.[\s\S]*## Conflicts sent back to the task draft[\s\S]*- T-3 contradicts ADR-0004 clause 1\./);
  assert.equal(conflictSections({ conflicts: [], settled: [] }), "");
});

test("an ADR's test file counts as planned when a task names it in plain prose", () => {
  const { config, runsDir } = fixture();
  const plan = { ...loadCurrentPlan(config, runsDir), files: ["src/items.ts", "test/items.test.ts"] };
  const x = input(plan, {
    tasks: { added: [task({ id: "T-004", description: "Adds the dialog. It also creates test/help.test.ts, the test ADR-0003 names." })], updated: [], dropped: [], feedbackMap: [{ item: 1, answeredBy: ["T-004"] }] },
    adrs: [{ id: "ADR-0003", title: "Help is offline", context: "R-3.", clauses: ["The dialog renders offline (enforced by `test/help.test.ts`)."], consequences: "None.", relations: [] }],
  });
  const texts = checkAmend(x, buildFiles(x), 1).map((p) => p.text);
  assert.ok(!texts.some((t) => /help\.test\.ts/.test(t)), texts.join("\n"));
});

test("a revise picks up items added to the feedback file, and leaves the items alone when the file is unchanged", async () => {
  const { config, runsDir } = fixture();
  const model = new MockModelClient();
  const prompts: { tag: string; user: string }[] = [];
  model.register((req) => {
    prompts.push({ tag: req.tag, user: req.user });
    // The second triage sees the items already split and returns only the new one.
    if (req.tag === "amend.triage" && req.user.includes("Let me print the list") && !req.user.includes("ITEMS ALREADY SPLIT:\n(none)"))
      return JSON.stringify({ items: [{ text: "Let me print the list" }], questions: ["Item 3: which paper size? Options: A4 (recommended) or Letter."] });
    return undefined;
  });
  const deps = { config, model, judge: new MockJudge() } as unknown as FlowDeps;
  registerPlanningMocks(deps);
  const out = mkdtempSync(join(tmpdir(), "amend-out-"));
  dirs.push(out);
  const feedback = join(config.artifactsDir, "feedback.md");
  writeFileSync(feedback, "- Show which items are overdue\n- Let me export the list\n");
  const graph = buildAmendGraph(deps, { outDir: join(out, "proposed"), detailDir: out, runsDir });
  const thread = { configurable: { thread_id: "amend-refresh" } };
  await graph.invoke({ feedbackPath: feedback, includeFollowUps: false }, thread);
  let state: any = await graph.invoke(new Command({ resume: { decision: "continue" } }), thread);
  assert.equal(state.__interrupt__[0].value.gate, "amend-approve");
  assert.match(state.__interrupt__[0].value.summary, /Items you add to the feedback file first join the plan/);

  let before = prompts.length;
  state = await graph.invoke(new Command({ resume: { decision: "revise", notes: "Keep T-004." } }), thread);
  assert.equal(prompts.slice(before).filter((p) => p.tag === "amend.triage").length, 0, "an unchanged file costs no model call");
  assert.equal(state.items.length, 2);

  writeFileSync(feedback, "- Show which items are overdue\n- Let me export the list\n- Let me print the list\n");
  before = prompts.length;
  state = await graph.invoke(new Command({ resume: { decision: "revise", notes: "Add the print item." } }), thread);
  const triage = prompts.slice(before).find((p) => p.tag === "amend.triage")!;
  assert.match(triage.user, /ITEMS ALREADY SPLIT:\n1\. Show which items are overdue\n2\. Let me export the list/);
  assert.deepEqual(state.items, ["Show which items are overdue", "Let me export the list", "Let me print the list"], "new items join the end, so the old numbers hold");
  assert.match(state.answers, /not answered: make reasonable assumptions[\s\S]*which paper size/);
  const tasks = prompts.slice(before).find((p) => p.tag === "amend.tasks")!;
  assert.match(tasks.user, /3\. Let me print the list/, "the task draft maps the new item");
  assert.ok(state.problems.some((p: any) => /feedback item 3 has no answer/.test(p.text)), "the check holds the map to the new item");
});

test("amend tasks are drafted a few feedback items at a time, each batch seeing what the earlier ones drafted", async () => {
  const { amendTasks, TASK_BATCH, draftFor, mergeTaskDrafts } = await import("../src/amend/nodes");
  const prompts: string[] = [];
  let call = 0;
  const deps = {
    config: { models: { default: "m" }, delivery: { checks: [] } },
    model: {
      complete: async (req: { user: string }) => {
        prompts.push(req.user);
        call++;
        // Each batch drafts one task for its first item, numbered from where the last batch stopped.
        const first = Number(/TO ANSWER NOW[^\n]*\n(\d+)\./.exec(req.user)![1]);
        const next = /number new tasks from T-new-(\d+)/.exec(req.user)![1];
        return {
          text: JSON.stringify({
            added: [{ id: `T-new-${next}`, title: `Task for item ${first}`, acceptanceCriteria: ["x"], dependsOn: call > 1 ? ["T-new-1"] : [] }],
            updated: call === 2 ? [{ id: "T-010", title: "Updated twice", acceptanceCriteria: ["b"] }] : call === 1 ? [{ id: "T-010", title: "Updated once", acceptanceCriteria: ["a"] }] : [],
            feedbackMap: Array.from({ length: TASK_BATCH }, (_, i) => ({ item: first + i, answeredBy: [`T-new-${next}`] })),
          }),
          model: "m",
        };
      },
    },
  } as never;
  const items = Array.from({ length: 9 }, (_, i) => `item ${i + 1}`);
  const s = { items, answers: "", verdicts: [], adrs: [], problems: [], plan: { tasks: [], files: [], scripts: [] } } as never;
  const out = await amendTasks(deps)(s);
  assert.equal(prompts.length, 3, "9 items in batches of 4: three calls");
  assert.match(prompts[1]!, /TO ANSWER NOW[^\n]*\n5\. item 5\n6\. item 6/);
  assert.doesNotMatch(prompts[1]!, /^1\. item 1$/m, "a batch maps only its own items");
  assert.match(prompts[1]!, /- T-new-1: Task for item 1/, "and sees the tasks drafted before it");
  assert.match(prompts[2]!, /number new tasks from T-new-3/);
  assert.deepEqual(out.tasks!.added.map((t) => t.id), ["T-new-1", "T-new-2", "T-new-3"]);
  assert.deepEqual(out.tasks!.updated.map((t) => t.title), ["Updated twice"], "a later batch's update of the same task wins");
  assert.equal(out.log!.length, 3);
  assert.match(out.log![0]!.note!, /^batch 1 of 3: 1 new, 1 updated, 0 dropped$/);

  const last = mergeTaskDrafts(out.tasks!, { added: [], updated: [], dropped: [{ id: "T-020" }], feedbackMap: [] });
  assert.deepEqual(draftFor(last, [4, 5, 6, 7], false).added.map((t) => t.id), ["T-new-2"], "a fix round shows a batch only its own tasks");
  assert.deepEqual(draftFor(last, [4, 5, 6, 7], false).dropped, [], "drops go with the first batch");
});

test("the cross-check checks changed tasks in batches, in parallel, against every other task, and merges what they find", async () => {
  const { crossCheck, CROSS_BATCH, dedupeConflicts } = await import("../src/amend/nodes");
  const { config, runsDir } = fixture();
  const plan = loadCurrentPlan(config, runsDir);
  const added = Array.from({ length: 13 }, (_, i) => task({ id: `T-new-${i + 1}`, title: `Task ${i + 1}`, dependsOn: [] }));
  const seen: string[] = [];
  const deps = {
    config,
    model: {
      complete: async (req: { user: string }) => {
        seen.push(req.user);
        // Every batch reports a conflict for its first task; one is reported twice, from both batches.
        const first = /TASKS TO CHECK:\n- (T-\d+)/.exec(req.user)?.[1] ?? /TASKS TO CHECK:[\s\S]*?(T-\d+)/.exec(req.user)![1];
        const conflicts = [{ taskId: first, text: "a criterion", conflictsWith: "R-001", why: "both can't hold", settle: "pick one" }];
        return { text: JSON.stringify({ conflicts }), model: "m", costUsd: 0.1 };
      },
    },
  } as unknown as FlowDeps;
  const s = {
    plan,
    items: ["x"],
    verdicts: [],
    adrs: [],
    reqs: { added: [], reworded: [], superseded: [] },
    tasks: { added, updated: [], dropped: [], feedbackMap: [{ item: 1, answeredBy: added.map((t) => t.id) }] },
    problems: [],
    feedbackPath: join(runsDir, "feedback.md"),
    conflictRounds: 1,
  } as unknown as AmendState;
  const out = await crossCheck(deps)(s);
  assert.equal(seen.length, Math.ceil(13 / CROSS_BATCH), "13 changed tasks in batches of 6: three calls");
  assert.equal(out.conflicts!.length, 3, "one from each batch, merged");
  assert.match(out.log![0]!.note!, /3 conflict\(s\) in 13 task\(s\) in 3 batch\(es\)/);
  assert.match(seen[1]!, /OTHER TASKS:[\s\S]*Task 1\b/, "a batch sees the tasks outside it");

  const c = { taskId: "T-089", text: "only confirmWarning calls describe", conflictsWith: "R-101", why: "w", settle: "s" };
  assert.equal(dedupeConflicts([c, { ...c }, { ...c, conflictsWith: "ADR-0047" }]).length, 2);

  const rechecked = await crossCheck(deps)({ ...s, recheck: [out.conflicts![0]!.split(":")[0]!] } as AmendState);
  assert.equal(seen.length, 4, "after a settlement only the tasks it touched are checked: one call");
  assert.match(rechecked.log![0]!.note!, /in 1 task\(s\) in 1 batch/);
});

test("a fix round drafts again only the batches a task problem names, and keeps the rest", async () => {
  const { amendTasks, batchesToRedraft } = await import("../src/amend/nodes");
  const { config, runsDir } = fixture();
  const plan = loadCurrentPlan(config, runsDir);
  const t = (n: number) => task({ id: `T-new-${n}`, title: `Task ${n}`, dependsOn: [] });
  const last = {
    added: [t(1), t(2), t(3)],
    updated: [],
    dropped: [],
    feedbackMap: [1, 2, 3, 4, 5, 6, 7, 8, 9].map((item) => ({ item, answeredBy: [`T-new-${item <= 4 ? 1 : item <= 8 ? 2 : 3}`] })),
  };
  const batches = [[0, 1, 2, 3], [4, 5, 6, 7], [8]];
  const base = { plan, reqs: { added: [], reworded: [], superseded: [] }, adrs: [], tasks: last } as unknown as AmendState;
  // T-new-2 becomes the plan's next real id, T-004, so a problem naming T-004 is batch 2's.
  const real = numbering(plan, base.reqs!, [], last).get("T-new-2")!;
  assert.deepEqual([...batchesToRedraft({ ...base, problems: [{ node: "tasks", text: `${real} (Task 2): names a missing file` }] }, batches)], [1]);
  assert.deepEqual([...batchesToRedraft({ ...base, problems: [{ node: "tasks", text: "feedback item 9 has no answer in feedbackMap" }] }, batches)], [2]);
  assert.deepEqual([...batchesToRedraft({ ...base, problems: [{ node: "tasks", text: "a cycle somewhere" }] }, batches)], [0, 1, 2], "a problem naming nothing redrafts all");
  assert.deepEqual([...batchesToRedraft({ ...base, problems: [] }, batches)], [0, 1, 2], "a first draft or a revise drafts all");

  const prompts: string[] = [];
  const deps = {
    config: { models: { default: "m" }, delivery: { checks: [] } },
    model: {
      complete: async (req: { user: string }) => {
        prompts.push(req.user);
        const next = /number new tasks from T-new-(\d+)/.exec(req.user)![1];
        return { text: JSON.stringify({ added: [{ id: `T-new-${next}`, title: "Task 2, fixed", acceptanceCriteria: ["y"] }], feedbackMap: [5, 6, 7, 8].map((item) => ({ item, answeredBy: [`T-new-${next}`] })) }), model: "m" };
      },
    },
  } as never;
  const out = await amendTasks(deps)({ ...base, items: Array.from({ length: 9 }, (_, i) => `item ${i + 1}`), answers: "", verdicts: [], problems: [{ node: "tasks", text: `${real}: names a missing file` }] } as unknown as AmendState);
  assert.equal(prompts.length, 1, "one call, for batch 2 only");
  assert.match(prompts[0]!, /number new tasks from T-new-4/, "past every placeholder in use, so it can't collide with batch 3's T-new-3");
  assert.deepEqual(out.tasks!.added.map((x) => `${x.id} ${x.title}`), ["T-new-1 Task 1", "T-new-4 Task 2, fixed", "T-new-3 Task 3"]);
  assert.match(out.log![0]!.note!, /batch 1 of 3: kept, no problem names it/);
});

test("resolve edits only what the conflicts name, by real id, and rechecks just those tasks", async () => {
  const { resolveConflicts, applyResolution } = await import("../src/amend/nodes");
  const { config, runsDir } = fixture();
  const plan = loadCurrentPlan(config, runsDir);
  const tasks = { added: [task({ id: "T-new-1", title: "Registry" }), task({ id: "T-new-2", title: "Card slot" })], updated: [], dropped: [], feedbackMap: [{ item: 1, answeredBy: ["T-new-1", "T-new-2"] }] };
  const reqs = { added: [{ id: "R-new-1", text: "No plugin process runs while none is enabled." }], reworded: [], superseded: [] };
  const adrs = [{ id: "ADR-new-1", title: "Plugins", context: "c", clauses: ["Added by hand.", "Spawned by one runner."], consequences: "x", relations: [] }];
  const ids = numbering(plan, reqs, adrs as never, tasks);
  const [r1, t1, a1] = [ids.get("R-new-1")!, ids.get("T-new-1")!, ids.get("ADR-new-1")!];

  const out = applyResolution({ plan, reqs, adrs: adrs as never, tasks }, {
    requirements: [{ id: r1, text: "No plugin process runs while none is enabled, except the describe you confirm while adding one." }],
    adrClauses: [{ id: a1, clause: 2, text: "Spawned by one runner, or once by the confirmed describe." }],
    tasks: [{ id: t1, title: "Registry, with the confirmed describe", acceptanceCriteria: ["describe runs only after you confirm"] }],
  });
  assert.match(out.drafts.reqs!.added[0]!.text, /except the describe you confirm/);
  assert.equal(out.drafts.reqs!.added[0]!.id, "R-new-1", "placeholders stay");
  assert.equal(out.drafts.adrs![0]!.clauses[1], "Spawned by one runner, or once by the confirmed describe.");
  assert.equal(out.drafts.tasks!.added[0]!.title, "Registry, with the confirmed describe");
  assert.equal(out.drafts.tasks!.added[1]!.title, "Card slot", "a task the edit doesn't name stays");
  assert.deepEqual(out.tasks, [t1]);
  assert.equal(applyResolution({ plan, reqs, adrs: adrs as never, tasks }, { adrClauses: [{ id: "ADR-0001", clause: 1, text: "x" }] }).changed.length, 0, "an existing ADR can't be edited");

  const deps = {
    config,
    model: { complete: async () => ({ text: JSON.stringify({ tasks: [{ id: t1, title: "Registry v2", acceptanceCriteria: ["a"] }] }), model: "m", costUsd: 0.2 }) },
  } as unknown as FlowDeps;
  const s = { plan, reqs, adrs, tasks, items: ["x"], verdicts: [], problems: [], feedbackPath: join(runsDir, "f.md"), conflicts: [`${t1}: "only confirm runs describe" contradicts ${r1}. why.`], settled: [], resolveNotes: "allow the confirmed describe" } as unknown as AmendState;
  const res = await resolveConflicts(deps)(s);
  assert.deepEqual(res.recheck, [t1], "only the edited and conflicting tasks are checked again");
  assert.deepEqual(res.conflicts, []);
  assert.match(res.settled![0]!, /Settled as you chose: allow the confirmed describe/);
  assert.match(res.log![0]!.note!, new RegExp(`1 edit\\(s\\): ${t1}`));
});

test("resolve at the approve gate goes to resolveConflicts, which feeds the checks", async () => {
  const { afterApprove } = await import("../src/amend/graph");
  assert.equal(afterApprove({ decision: "resolve" } as AmendState), "resolveConflicts");
  assert.equal(afterApprove({ decision: "revise" } as AmendState), "refreshFeedback");
});

test("new task ids keep the plan's width, whatever ad hoc ids the list holds", () => {
  const { config, runsDir } = fixture();
  const plan = loadCurrentPlan(config, runsDir);
  const withAdHoc = { ...plan, tasks: [...plan.tasks, { ...plan.tasks[0]!, id: "A-384" }] };
  const tasks = { added: [task({ id: "T-new-1" })], updated: [], dropped: [], feedbackMap: [] };
  const id = numbering(withAdHoc, { added: [], reworded: [], superseded: [] }, [], tasks).get("T-new-1")!;
  assert.match(id, /^T-\d{3}$/, `${id}: the plugin amend made T-00116 next to A-384`);
});

test("resolve finds a task a conflict named before the drafts were renumbered", async () => {
  // repo-dashboard scan retarget amend: crossCheck named T-00118, the drafts
  // were renumbered T-118 before resolve, and resolve saw no named task.
  const { resolveConflicts, idKey } = await import("../src/amend/nodes");
  assert.equal(idKey("T-00118"), "T-118");
  assert.equal(idKey("ADR-0053"), "ADR-53");
  const { config, runsDir } = fixture();
  const plan = loadCurrentPlan(config, runsDir);
  const tasks = { added: [task({ id: "T-new-1", title: "Scan id tags" })], updated: [], dropped: [], feedbackMap: [{ item: 1, answeredBy: ["T-new-1"] }] };
  const t1 = numbering(plan, { added: [], reworded: [], superseded: [] }, [], tasks).get("T-new-1")!;
  const padded = t1.replace(/^T-/, "T-00");
  const prompts: string[] = [];
  const deps = {
    config,
    model: { complete: async (req: any) => (prompts.push(req.user), { text: JSON.stringify({ tasks: [] }), model: "m", costUsd: 0.1 }) },
  } as unknown as FlowDeps;
  const s = { plan, reqs: undefined, adrs: [], tasks, items: ["x"], verdicts: [], problems: [], feedbackPath: join(runsDir, "f.md"), conflicts: [`${padded}: "drops details" contradicts R-1. why.`], settled: [], resolveNotes: "follow R-1" } as unknown as AmendState;
  const res = await resolveConflicts(deps)(s);
  assert.match(prompts[0]!, /Scan id tags/, "the named task reaches the prompt");
  assert.deepEqual(res.recheck, [t1], "and is checked again under its current id");
});

test("resolve's scope takes the ids the conflicts and your notes name, and the tasks that cite a named requirement or decision", async () => {
  const { resolveScope } = await import("../src/amend/nodes");
  const tasks = [
    { id: "T-125", requirementIds: ["R-126"], adrRefs: ["ADR-0056"] },
    { id: "T-131", requirementIds: ["R-129"], adrRefs: ["ADR-0057"] },
    { id: "T-200", requirementIds: ["R-1"], adrRefs: [] },
  ];
  // The plugin amend's case: the conflict named T-131 and R-129; the choice changed R-126.
  const scope = resolveScope(['T-131: "resume" contradicts R-129'], "Add cancelling to R-126 and ADR-0056 clause 3.", tasks);
  assert.ok(scope.has("T-131"));
  assert.ok(scope.has("T-125"), "cites R-126, which the choice names");
  assert.ok(!scope.has("T-200"));
  assert.ok(resolveScope(["T-00118: x"], "", []).has("T-118"));
});

test("a task that only adds relation lines to ADRs is flagged, since the amendment writes them", async () => {
  const { relationsOnly } = await import("../src/amend/plan");
  // T-120 from repo-dashboard's plugin amend.
  const t120 = {
    title: "Add 'Amended by' lines to ADR-0004, ADR-0046, ADR-0047 and ADR-0049 for the version 1 decisions",
    description: "Adds one line to each of four old ADRs, naming the new decision that amends it.",
    acceptanceCriteria: [
      "The Relations list of docs/flow/adr/0004-settings-and-notes-live-in-two-atomically-written-.md gains exactly one new line, '- Amended by [ADR-NNNN](<file>)'.",
      "Each link's target file exists under docs/flow/adr/.",
    ],
  };
  assert.equal(relationsOnly(t120), true);
  assert.equal(relationsOnly({ ...t120, acceptanceCriteria: [...t120.acceptanceCriteria, "src/main/plugins/runner.ts kills only its child."] }), false);
  assert.equal(relationsOnly({ ...t120, title: "Write ADR-0060", description: "A new decision." }), false);
});
