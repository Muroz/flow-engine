import assert from "node:assert/strict";
import { test } from "node:test";
import { MockJudge, MockModelClient, type FlowDeps, type PlannedTask, type ProjectConfig } from "@flows/core";
import { conflictText, findConflicts } from "../src/conflicts";

const task = (id: string, criterion: string): PlannedTask => ({
  id,
  title: id,
  requirementIds: ["R-54"],
  adrRefs: [],
  dependsOn: [],
  acceptanceCriteria: [criterion],
  risk: "low",
});

function deps(reply: unknown): { deps: FlowDeps; prompts: string[] } {
  const model = new MockModelClient();
  const prompts: string[] = [];
  model.register((req) => {
    if (req.tag !== "test.conflicts") return undefined;
    prompts.push(req.user);
    return JSON.stringify(reply);
  });
  const config = { project: "t", models: { default: "m" } } as unknown as ProjectConfig;
  return { deps: { config, model, judge: new MockJudge(), offline: true, backends: [] }, prompts };
}

// T-033 and R-22 as repo-dashboard's plan had them.
const T033 = task("T-033", "e2e/layoutShift.spec.ts fails if any list entry box changes by more than 0.5px during a scan");
const R22 = "- R-22: Repos with no commits or not-yet-loaded details sort to the end.";

test("findConflicts sends every requirement and the other tasks, and keeps only conflicts on the checked tasks", async () => {
  const { deps: d, prompts } = deps({
    conflicts: [
      { taskId: "T-033", text: "fails if any list entry moves", conflictsWith: "R-22", why: "Unloaded entries move when details arrive.", settle: "hold the order, or allow sort moves" },
      { taskId: "T-099", text: "x", conflictsWith: "R-1", why: "not a checked task" },
      { taskId: "T-033", text: "y", conflictsWith: "R-2", why: "" },
    ],
  });
  const r = await findConflicts(d, { tag: "test.conflicts", requirements: R22, adrs: "", tasks: [T033], others: [task("T-035", "e2e/layoutShift.spec.ts still passes")] });
  assert.equal(r.conflicts.length, 1);
  assert.match(prompts[0]!, /R-22: Repos with no commits/);
  assert.match(prompts[0]!, /OTHER TASKS:\n[\s\S]*T-035/);
  assert.equal(
    conflictText(r.conflicts[0]!),
    'T-033: "fails if any list entry moves" contradicts R-22. Unloaded entries move when details arrive. To settle: hold the order, or allow sort moves',
  );
});

test("findConflicts makes no call when there is nothing to check", async () => {
  const { deps: d, prompts } = deps({ conflicts: [] });
  assert.deepEqual((await findConflicts(d, { tag: "test.conflicts", requirements: R22, adrs: "", tasks: [] })).conflicts, []);
  assert.equal(prompts.length, 0);
});

test("findConflicts asks for pieces no task connects, and shows one as unwired", async () => {
  // repo-dashboard plugin phase: T-096 sent card results, T-098 stored them and
  // T-099 drew them, but nothing fed the store until A-813.
  const T098 = task("T-098", "src/renderer/store/pluginStore.ts holds contributions and streamed card results");
  const { deps: d, prompts } = deps({
    conflicts: [
      {
        taskId: "T-098",
        kind: "unwired",
        text: "a renderer store holds card results",
        conflictsWith: "T-096, T-099",
        why: "T-096 sends on plugins:cardResult and T-099 draws the store, but no task subscribes or fills it.",
        settle: "add the preload listener and App effect to T-098, or a new task",
      },
    ],
  });
  const r = await findConflicts(d, { tag: "test.conflicts", requirements: "", adrs: "", tasks: [T098], others: [task("T-096", "sends plugins:cardResult"), task("T-099", "draws the slot from the store")] });
  assert.match(prompts[0]!, /never reaches the running app/);
  assert.match(prompts[0]!, /Tests that feed it fixtures don't count/);
  assert.equal(r.conflicts[0]!.kind, "unwired");
  assert.match(conflictText(r.conflicts[0]!), /^T-098: "a renderer store holds card results" never reaches the running app: no task connects it\. T-096 sends/);
});

const adr = (id: string, title: string, clause: string, appliesTo?: string[]) => ({
  id,
  title,
  path: `docs/flow/adr/${id}.md`,
  status: "Accepted" as const,
  relations: [],
  clauses: [{ n: 1, text: clause }],
  ...(appliesTo ? { appliesTo } : {}),
});

test("a cross-check call gets in full only the decisions its tasks reach, plus the ones the amendment writes, and the rest by title", async () => {
  const { batchAdrs } = await import("../src/conflicts");
  const all = [
    adr("ADR-0001", "Cited", "cited clause"),
    adr("ADR-0002", "Scan files", "scan clause", ["src/main/scan/**"]),
    adr("ADR-0003", "Unrelated", "unrelated clause"),
    adr("ADR-0004", "New in this amendment", "new clause"),
  ];
  const t = { ...task("T-1", "src/main/scan/orchestrator.ts counts calls"), adrRefs: ["ADR-0001"] };
  const text = batchAdrs(all as any, [t], ["ADR-0004"]);
  for (const c of ["cited clause", "scan clause", "new clause"]) assert.ok(text.includes(c), c);
  assert.ok(!text.includes("unrelated clause"));
  assert.match(text, /BY TITLE ONLY[\s\S]*- ADR-0003: Unrelated/);
});

test("findConflicts with allAdrs sends the batch's decisions, not every decision", async () => {
  const { deps: d, prompts } = deps({ conflicts: [] });
  await findConflicts(d, { tag: "test.conflicts", requirements: R22, adrs: "IGNORED", allAdrs: [adr("ADR-0009", "Far away", "far clause")] as any, tasks: [T033] });
  assert.ok(!prompts[0]!.includes("IGNORED"));
  assert.ok(!prompts[0]!.includes("far clause"));
  assert.match(prompts[0]!, /- ADR-0009: Far away/);
});
