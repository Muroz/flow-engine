import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { issueBody, loadConfig, loadTasks, refreshTasks, saveTasks, taskFromIssue, tasksPath, type GhRun, type PlannedTask } from "../src";

const task = (id: string, over: Partial<PlannedTask> = {}): PlannedTask => ({
  id,
  title: `Task ${id}`,
  description: "Does a thing.",
  requirementIds: ["R-1"],
  adrRefs: ["ADR-0001"],
  dependsOn: [],
  acceptanceCriteria: ["it works"],
  risk: "low",
  ...over,
});

/** A fake GitHub: issues in memory, driven by the gh arguments saveTasks and refreshTasks use. */
function fakeGitHub() {
  type Issue = { number: number; title: string; body: string; state: "OPEN" | "CLOSED"; url: string; labels: { name: string }[] };
  const issues: Issue[] = [];
  const calls: string[] = [];
  const gh: GhRun = (args, _cwd, input) => {
    calls.push(args.slice(0, 3).join(" "));
    const [noun, verb, ...rest] = args;
    const flag = (name: string) => rest[rest.indexOf(name) + 1];
    if (noun === "label") return "";
    if (verb === "list") return JSON.stringify(issues.filter((i) => i.labels.some((l) => l.name === "flows:task")));
    if (verb === "create") {
      const n = issues.length + 1;
      issues.push({ number: n, title: flag("--title")!, body: input!, state: "OPEN", url: `https://github.com/o/r/issues/${n}`, labels: [{ name: "flows:task" }] });
      return `https://github.com/o/r/issues/${n}`;
    }
    const issue = issues.find((i) => i.number === Number(rest[0]))!;
    if (verb === "edit") {
      if (rest.includes("--title")) issue.title = flag("--title")!;
      if (rest.includes("--body-file")) issue.body = input!;
      if (rest.includes("--add-label")) issue.labels.push({ name: flag("--add-label")! });
    }
    if (verb === "close") issue.state = "CLOSED";
    if (verb === "reopen") issue.state = "OPEN";
    return "";
  };
  return { gh, issues, calls };
}

test("a task round-trips through an issue body, and the issue's state gives its status", () => {
  const t = task("T-001", { outOfScope: ["the rest"], dependsOn: ["T-000"] });
  const body = issueBody(t);
  assert.match(body, /## Acceptance criteria\n\n- it works/);
  assert.match(body, /```flows-task\n[\s\S]*id: T-001[\s\S]*```$/);
  const issue = { number: 4, title: "T-001: Task T-001", body, state: "OPEN" as const, url: "u4", labels: [{ name: "flows:task" }] };
  assert.deepEqual(taskFromIssue(issue), { ...t, estimate: undefined, status: "todo", issue: { number: 4, url: "u4" } });
  assert.equal(taskFromIssue({ ...issue, state: "CLOSED" })!.status, "done");
  assert.equal(taskFromIssue({ ...issue, state: "CLOSED", labels: [{ name: "flows:dropped" }] })!.status, "dropped");
  assert.equal(taskFromIssue({ ...issue, body: "no block" }), undefined, "an issue without the block isn't a task");
});

test("saveTasks makes the issues match a task list, and the cache follows", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "flows-issues-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const config = { ...loadConfig(repo), project: `test-issues-${process.pid}`, tasks: { idPattern: "^A-\\d{3}$", store: "github" as const } };
  t.after(() => rmSync(join(tasksPath(config), ".."), { recursive: true, force: true }));
  const { gh, issues } = fakeGitHub();
  const list = (tasks: PlannedTask[]) => YAML.stringify({ tasks });

  assert.deepEqual(saveTasks(config, list([task("T-001"), task("T-002", { dependsOn: ["T-001"] })]), gh), ["created #1 for T-001", "created #2 for T-002"]);
  assert.deepEqual(loadTasks(config).map((x) => [x.id, x.status, x.issue?.number]), [["T-001", "todo", 1], ["T-002", "todo", 2]], "the cache reads back from the issues");

  const cached = readFileSync(tasksPath(config), "utf8");
  const next = list([
    { ...task("T-001"), status: "done" },
    { ...task("T-002", { dependsOn: ["T-001"], title: "Renamed" }) },
    { ...task("T-003"), status: "dropped" },
  ]);
  assert.deepEqual(saveTasks(config, next, gh), ["closed #1 (T-001) as done", "edited #2 (T-002)", "created #3 for T-003", "closed #3 (T-003) as dropped"]);
  assert.equal(issues[1]!.title, "T-002: Renamed");
  assert.deepEqual(issues.map((i) => i.state), ["CLOSED", "OPEN", "CLOSED"]);
  assert.notEqual(readFileSync(tasksPath(config), "utf8"), cached);
  assert.deepEqual(saveTasks(config, readFileSync(tasksPath(config), "utf8"), gh), [], "saving what the issues hold changes nothing");
  assert.deepEqual(refreshTasks(config, gh).map((x) => x.status), ["done", "todo", "dropped"]);
});
