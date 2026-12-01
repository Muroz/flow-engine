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
