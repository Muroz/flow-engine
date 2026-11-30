import assert from "node:assert/strict";
import { test } from "node:test";
import { addRelationText, adrsAddedBy, appendTasksText, parseJournal, readyTasks, renderAdr, setAdrStatusText, setTaskStatusText, type PlannedTask } from "../src";

const TASKS = "tasks:\n  - id: T-001\n    title: One\n    dependsOn: []\n  - id: T-002\n    title: Two\n    dependsOn:\n      - T-001\n";

test("setTaskStatusText adds or changes one task's status and touches nothing else", () => {
  const once = setTaskStatusText(TASKS, "T-001", "done");
  assert.equal(once, TASKS.replace("  - id: T-001\n", "  - id: T-001\n    status: done\n"));
  assert.equal(setTaskStatusText(once, "T-001", "dropped"), once.replace("status: done", "status: dropped"));
  assert.throws(() => setTaskStatusText(TASKS, "T-009", "done"), /no task T-009/);
});

test("appendTasksText adds a task with its status after its id", () => {
  const t: PlannedTask = { id: "T-003", status: "todo", title: "Three", requirementIds: ["R-1"], adrRefs: [], dependsOn: [], acceptanceCriteria: ["Works"], risk: "low" };
  const text = appendTasksText(TASKS, [t]);
  assert.ok(text.startsWith(TASKS));
  assert.match(text, /  - id: T-003\n    status: todo\n    title: Three\n/);
  assert.match(text, /    dependsOn: \[\]\n/);
});

test("readyTasks follows status and skips dropped tasks", () => {
  const t = (id: string, status: PlannedTask["status"], dependsOn: string[] = []): PlannedTask => ({ id, status, title: id, requirementIds: [], adrRefs: [], dependsOn, acceptanceCriteria: [], risk: "low" });
  const ready = readyTasks([t("T-1", "done"), t("T-2", "todo", ["T-1"]), t("T-3", "dropped"), t("T-4", "todo", ["T-2"])]).map((x) => x.id);
  assert.deepEqual(ready, ["T-2"]);
});

test("parseJournal reads each entry and its open follow-ups", () => {
  const text = "# p journal\n\n## T-001: One (2026-11-01)\n\nGist.\n\n[Walkthrough](x)\n\n## T-002: Two (2026-11-02)\n\nGist.\n\nFollow-ups the review left open:\n\n- [docs: minor] Fix a comment\n- [tests: minor] Add a case\n\n[Walkthrough](y)\n";
  assert.deepEqual(parseJournal(text), [
    { taskId: "T-001", followUps: [] },
    { taskId: "T-002", followUps: ["[docs: minor] Fix a comment", "[tests: minor] Add a case"] },
  ]);
});

test("ADR text edits change only the Status or Relations section", () => {
  const text = renderAdr({ id: "ADR-0001", title: "One", date: "2026-11-01", context: "C.", clauses: ["Rule."], consequences: "Q." });
  const accepted = setAdrStatusText(text, "Accepted");
  assert.match(accepted, /## Status\nAccepted\n\n## Relations/);
  const linked = addRelationText(addRelationText(accepted, "- Amended by [ADR-0002](0002-x.md) clause 1"), "- Related to [ADR-0003](0003-y.md)");
  assert.match(linked, /## Relations\n- Amended by \[ADR-0002\]\(0002-x\.md\) clause 1\n- Related to \[ADR-0003\]\(0003-y\.md\)\n\n## Context/);
  assert.equal(linked.replace(/## Status[\s\S]*?## Context/, ""), text.replace(/## Status[\s\S]*?## Context/, ""));
});

test("adrsAddedBy names only the ADRs a diff creates", () => {
  const diff = "--- /dev/null\n+++ b/docs/adr/0011-x.md\n--- a/docs/adr/0006-y.md\n+++ b/docs/adr/0006-y.md\n--- /dev/null\n+++ b/src/z.ts\n";
  assert.deepEqual(adrsAddedBy(diff), ["ADR-0011"]);
});
