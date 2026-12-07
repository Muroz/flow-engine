/**
 * Shaping a task that lacks context, ad hoc tasks from a request or an
 * issue, and recording them in the task list at merge.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, type FlowDeps, type PlannedTask } from "@flows/core";
import { END } from "@langchain/langgraph";
import { adHocTask, commentOnIssue, mergeComment, pullRequestFor, readIssue, startComment } from "../src/issues";
import { afterClarify, afterContext, afterResearch, applyShape, assessContext, recordDone, SHAPE_ROUNDS } from "../src/nodes";
import type { DeliveryState, ShapeState } from "../src/state";

const task = (over: Partial<PlannedTask> = {}): PlannedTask => ({
  id: "T-001",
  title: "Retry uploads",
  requirementIds: [],
  adrRefs: [],
  dependsOn: [],
  acceptanceCriteria: ["A failed upload retries twice"],
  risk: "medium",
  ...over,
});
const shape = (over: Partial<ShapeState> = {}): ShapeState => ({ needed: true, round: 1, answers: [], questions: [], findings: [], feasibility: "possible", ...over });
const state = (over: Partial<DeliveryState> = {}) => ({ task: task(), ...over }) as DeliveryState;
const q = { question: "Retry on 4xx too?", why: "src/upload.ts:42 treats both alike", recommended: "Only 5xx" };

/** A judge that answers the context question with `p`, and counts its calls. */
const judging = (p: number) => {
  const calls: unknown[] = [];
  return { calls, deps: { judge: { name: "test", ask: async (state: unknown) => (calls.push(state), { enough: { p } }) } } as unknown as FlowDeps };
};

test("assessContext shapes a task with no criteria, or with --shape, without asking the judge", async () => {
  const j = judging(0.9);
  assert.equal((await assessContext(j.deps)(state({ task: task({ acceptanceCriteria: [] }) }))).shape?.needed, true);
  assert.equal((await assessContext(j.deps)(state({ forceShape: true }))).shape?.needed, true);
  assert.equal(j.calls.length, 0);
});

test("assessContext asks the judge about a planned task, and shapes it only below the bar", async () => {
  assert.equal((await assessContext(judging(0.9).deps)(state())).shape, undefined, "enough context: straight to the plan");
  assert.equal((await assessContext(judging(0.3).deps)(state())).shape?.needed, true);
});

test("the shaping routes: research, up to two question rounds, then the draft", () => {
  assert.equal(afterContext(state()), "makePlan");
  assert.equal(afterContext(state({ shape: shape({ round: 0 }) })), "researchTask");
  assert.equal(afterResearch(state({ shape: shape({ questions: [q] }) })), "clarifyTask");
  assert.equal(afterResearch(state({ shape: shape({ feasibility: "conflict" }) })), "clarifyTask", "a conflict goes to you even with no questions");
  assert.equal(afterResearch(state({ shape: shape() })), "applyShape", "nothing to ask: the draft becomes the task");
  assert.equal(afterResearch(state({ shape: shape({ round: SHAPE_ROUNDS + 1, questions: [q] }) })), "applyShape", "the round after the last question round asks nothing more");
  assert.equal(afterClarify(state({ shape: shape({ answers: ["only 5xx"] }) })), "researchTask");
  assert.equal(afterClarify(state({ shape: shape({ proceed: true }) })), "applyShape");
  assert.equal(afterClarify(state({ outcome: "rejected", shape: shape() })), END);
});

test("applyShape takes the draft but keeps the id, the issue and at least the risk the task came with", async () => {
  const draft = { title: "Retry failed uploads on 5xx", description: "Two retries with backoff.", acceptanceCriteria: ["A 503 retries twice", "A 404 doesn't retry"], outOfScope: ["Resumable uploads"], risk: "low" as const, files: ["src/upload.ts"] };
  const issue = { number: 12, url: "https://github.com/o/r/issues/12" };
  const out = await applyShape(state({ task: task({ risk: "high", issue }), shape: shape({ draft }) }));
  assert.equal(out.task!.id, "T-001");
  assert.deepEqual(out.task!.issue, issue);
  assert.equal(out.task!.title, "Retry failed uploads on 5xx");
  assert.deepEqual(out.task!.acceptanceCriteria, draft.acceptanceCriteria);
  assert.equal(out.task!.risk, "high", "never below the risk it came in with");
  assert.equal(out.shape!.applied, true);
});

test("recordDone adds an ad hoc task, rewrites a shaped one, and creates the list when there is none", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "flows-record-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, ".flows", "tasks.yaml");
  assert.equal(recordDone(file, task({ id: "WEB-7" })), true);
  assert.match(readFileSync(file, "utf8"), /^tasks:\n {2}- id: WEB-7\n {4}status: done\n/);

  writeFileSync(file, "tasks:\n  - id: T-001\n    title: Old title\n    acceptanceCriteria: []\n");
  recordDone(file, task(), false);
  assert.match(readFileSync(file, "utf8"), /status: done\n {4}title: Old title/, "a planned task keeps its entry; only the status changes");
  recordDone(file, task({ title: "Shaped title" }), true);
  assert.match(readFileSync(file, "utf8"), /title: Shaped title/);
  assert.doesNotMatch(readFileSync(file, "utf8"), /Old title/);
});

test("adHocTask takes a request's first sentence as its title, or an issue's title and body", () => {
  const t1 = adHocTask("T-200", "Retry failed uploads. Users lose files on flaky networks.");
  assert.equal(t1.title, "Retry failed uploads.");
  assert.equal(t1.description, "Retry failed uploads. Users lose files on flaky networks.");
  assert.deepEqual(t1.acceptanceCriteria, [], "shaping writes the criteria");
  const t2 = adHocTask("T-201", "", { number: 3, url: "https://github.com/o/r/issues/3", title: "Uploads fail", body: "On 503s." });
  assert.equal(t2.title, "Uploads fail");
  assert.deepEqual(t2.issue, { number: 3, url: "https://github.com/o/r/issues/3" });
});

test("issues go through gh: read, comment, find the pull request, and a failed comment never throws", () => {
  const calls: { args: string[]; input?: string }[] = [];
  const gh = (args: string[], _cwd: string, input?: string) => {
    calls.push({ args, input });
    if (args[0] === "issue" && args[1] === "view") return JSON.stringify({ number: 3, title: "Uploads fail", body: "On 503s.", url: "u3" });
    if (args[0] === "pr") return JSON.stringify([{ url: "https://github.com/o/r/pull/9" }]);
    return "";
  };
  assert.deepEqual(readIssue("#3", "/repo", gh), { number: 3, title: "Uploads fail", body: "On 503s.", url: "u3" });
  assert.deepEqual(calls[0]!.args, ["issue", "view", "3", "--json", "number,title,body,url"]);
  assert.equal(commentOnIssue({ number: 3, url: "u3" }, "hello", "/repo", gh), "commented on issue #3");
  assert.equal(calls[1]!.input, "hello");
  assert.equal(pullRequestFor("flows/T-001", "/repo", gh), "https://github.com/o/r/pull/9");
  const failing = () => {
    throw Object.assign(new Error("x"), { stderr: "HTTP 403: not allowed\nmore" });
  };
  assert.equal(commentOnIssue({ number: 3, url: "u3" }, "x", "/repo", failing), "couldn't comment on issue #3: HTTP 403: not allowed");
  assert.throws(() => readIssue("3", "/repo", failing), /can't read issue 3 with gh: HTTP 403: not allowed/);
  assert.equal(pullRequestFor("flows/T-001", "/repo", failing), undefined);
});

test("the start comment shows the task as delivery builds it; the merge comment names the commit and any pull request", () => {
  const t1 = task({ outOfScope: ["Resumable uploads"] });
  assert.equal(startComment(t1), "Work started on this as T-001: Retry uploads.\n\nIt is done when:\n- A failed upload retries twice\n\nOut of scope:\n- Resumable uploads");
  assert.equal(mergeComment(t1, "abcdef1234", "main"), "T-001 merged into main as abcdef1.");
  assert.equal(mergeComment(t1, undefined, "main", "https://github.com/o/r/pull/9"), "T-001 merged into main. Pull request: https://github.com/o/r/pull/9");
});

test("loadConfig keeps issue comments on unless .flows.yaml turns them off", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "flows-record-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(loadConfig(dir).delivery.issueComments, undefined);
  writeFileSync(join(dir, ".flows.yaml"), "delivery:\n  issueComments: false\n");
  assert.equal(loadConfig(dir).delivery.issueComments, false);
});

test("an ad hoc task starts at low risk, so a low draft and a low plan pass the plan gate", async () => {
  const t1 = adHocTask("A-001", "Add tests for Button");
  assert.equal(t1.risk, "low", "medium held every pilot's plan at the gate");
  const draft = { title: "Button tests", acceptanceCriteria: ["x"], outOfScope: [], risk: "low" as const, files: [] };
  assert.equal((await applyShape(state({ task: t1, shape: shape({ draft }) }))).task!.risk, "low");
  assert.equal((await applyShape(state({ task: t1, shape: shape({ draft: { ...draft, risk: "high" } }) }))).task!.risk, "high", "the draft can still raise it");
});

test("research sees the checks and the agent's commands, so a criterion names only a command it can run", async () => {
  const { researchTask } = await import("../src/nodes");
  const dir = mkdtempSync(join(tmpdir(), "flows-record-"));
  t2cleanup.push(dir);
  writeFileSync(join(dir, ".flows.yaml"), "delivery:\n  agent: claude-code\n  checks:\n    - npm test\n    - npm run lint\n");
  const seen: string[] = [];
  const deps = {
    config: loadConfig(dir),
    model: { complete: async (req: { user: string }) => (seen.push(req.user), { text: "{}", model: "m" }) },
  } as unknown as FlowDeps;
  await researchTask(deps)(state({ task: adHocTask("A-002", "Show reading time"), shape: shape({ round: 0 }) }));
  assert.match(seen[0]!, /Checks: npm test, npm run lint/);
  assert.match(seen[0]!, /Shell commands: `npm test:\*`, `npm run lint:\*`/);
  assert.match(seen[0]!, /a criterion that a command passes names only a command from the list above/);
});

const t2cleanup: string[] = [];
test.after(() => t2cleanup.forEach((d) => rmSync(d, { recursive: true, force: true })));

test("a shadow delivery is never shaped, even with no criteria or a judge that says it lacks context", async () => {
  const j = judging(0.1);
  for (const s of [state({ shadow: true }), state({ shadow: true, task: task({ acceptanceCriteria: [] }) })]) {
    const r = await assessContext(j.deps)(s);
    assert.equal(afterContext({ ...s, ...r } as DeliveryState), "makePlan");
  }
  assert.equal(j.calls.length, 0, "the judge isn't asked");
});
