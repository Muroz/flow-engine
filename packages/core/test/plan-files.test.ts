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

test("ADR text edits change only the front matter's status or relations", () => {
  const text = renderAdr({ id: "ADR-0001", title: "One", date: "2026-11-01", context: "C.", clauses: ["Rule."], consequences: "Q." });
  const accepted = setAdrStatusText(text, "accepted");
  assert.match(accepted, /^---\nstatus: accepted\ndate: 2026-11-01\nrelations: \[\]\n---\n/);
  const linked = addRelationText(addRelationText(accepted, { kind: "Amended by", id: "ADR-0002", clauses: [1] }), { kind: "Related to", id: "ADR-0003" });
  assert.match(linked, /\nrelations:\n  - kind: amended-by\n    adr: ADR-0002\n    clauses: \[1\]\n  - kind: related-to\n    adr: ADR-0003\n---\n/);
  const body = (t: string) => t.replace(/^---[\s\S]*?\n---\n/, "");
  assert.equal(body(linked), body(text));
  const legacy = "# ADR-0001: One\n\nDate: 2026-11-01\n\n## Status\nProposed\n\n## Relations\nNone.\n\n## Context\nC.\n\n## Decision\n1. Rule.\n\n## Consequences\nQ.\n";
  assert.equal(setAdrStatusText(legacy, "accepted"), accepted, "an older ADR moves to front matter first");
});

test("adrsAddedBy names only the ADRs a diff creates", () => {
  const diff = "--- /dev/null\n+++ b/docs/adr/0011-x.md\n--- a/docs/adr/0006-y.md\n+++ b/docs/adr/0006-y.md\n--- /dev/null\n+++ b/src/z.ts\n";
  assert.deepEqual(adrsAddedBy(diff), ["ADR-0011"]);
});

test("carryOverTasks keeps statuses set and tasks added while an amend ran", async () => {
  const { carryOverTasks } = await import("../src/plan-files");
  const item = (id: string, status: string, title = id) => `  - id: ${id}\n    status: ${status}\n    title: ${title}\n`;
  const loaded = `tasks:\n${item("T-093", "todo")}${item("T-095", "todo")}${item("T-100", "todo")}`;
  // The amend's copy: it rewrote T-100 and added T-113; it never saw the merges.
  const built = `tasks:\n${item("T-093", "todo")}${item("T-095", "todo")}${item("T-100", "todo", "Reworded")}${item("T-113", "todo")}`;
  // Meanwhile T-093 and T-095 merged, and an ad hoc task landed.
  const current = `tasks:\n${item("T-093", "done")}${item("T-095", "done")}${item("T-100", "todo")}${item("A-384", "done")}`;
  const out = carryOverTasks(built, loaded, current);
  assert.match(out.text, /- id: T-093\n {4}status: done/);
  assert.match(out.text, /- id: T-095\n {4}status: done/);
  assert.match(out.text, /- id: T-100\n {4}status: todo\n {4}title: Reworded/, "the amend's own change stays");
  assert.match(out.text, /- id: T-113\n/);
  assert.match(out.text, /- id: A-384\n {4}status: done/, "a task added since is kept");
  assert.deepEqual(out.notes, ["kept T-093 done, set since the plan was read", "kept T-095 done, set since the plan was read", "kept A-384, added since the plan was read"]);
  assert.deepEqual(carryOverTasks(built, loaded, loaded), { text: built, notes: [] }, "nothing changed since: the amend's copy as it is");
});
