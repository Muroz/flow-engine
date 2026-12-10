import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyFix, availableFixes, draftFix, draftSummary } from "../src/doctor";
import { answerJob, jobEvents, openDecision, openJob, startDoctor } from "../src/jobs";

const offline = { claudeCode: true, offline: true, today: "2026-12-10" };

function repo(t: { after: (fn: () => void) => void }, config?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "flows-doctor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node -e 1" } }));
  if (config !== undefined) writeFileSync(join(dir, ".flows.yaml"), config);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init"], { cwd: dir });
  return dir;
}

async function until<T>(get: () => T | undefined, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 200));
  }
}

test("a repo without a .flows.yaml gets Set up flows as its one fix", (t) => {
  const dir = repo(t);
  assert.deepEqual(availableFixes(dir).fixes.map((f) => f.id), ["set-up-flows"]);
});

test("a set-up repo gets the fixes its findings name, and Draft standards warns that it may call a model", (t) => {
  const dir = repo(t, "project: demo\n");
  const ids = availableFixes(dir).fixes.map((f) => f.id);
  assert.ok(ids.includes("add-config-keys"), ids.join(", "));
  assert.ok(ids.includes("draft-standards"), ids.join(", "));
  const job = startDoctor(dir, true);
  const decision = openDecision(job)!;
  assert.equal(decision.id, "pick-fix");
  assert.equal(decision.jobName, "Doctor fixes");
  assert.deepEqual(decision.options.at(-1), { id: "skip", label: "Skip" });
  assert.ok(decision.options.some((o) => o.label === "Draft standards"));
  assert.match(decision.summary, /Draft standards \(may call a model\)/);
  assert.match(decision.summary, /spends model calls on Claude Code/);
  assert.ok(decision.options.some((o) => o.id === "run-checks" && o.label === "Run the checks"), "the checks are a choice, since the page holds two actions");
  answerJob(job, "pick-fix", "skip", undefined);
  assert.equal((jobEvents(job, 0).at(-1) as { summary: string }).summary, "Skipped. Nothing was written.");
});

test("Draft standards drafts the conventions file and the standards entry, and writes nothing until applied", async (t) => {
  const dir = repo(t, "project: demo\n");
  const draft = await draftFix(dir, "draft-standards", offline);
  assert.deepEqual(draft.files.map((f) => [f.path, f.before === null]), [
    ["docs/flow/standards/conventions.md", true],
    [".flows.yaml", false],
  ]);
  assert.equal(existsSync(join(dir, "docs/flow/standards/conventions.md")), false, "drafting writes nothing");
  assert.match(draftSummary(draft), /Routes validate input first/);
  assert.match(applyFix(dir, draft), /^Wrote docs\/flow\/standards\/conventions.md, .flows.yaml\./);
  assert.match(readFileSync(join(dir, ".flows.yaml"), "utf8"), /path: docs\/flow\/standards\/conventions.md/);
});

test("Write refuses when a file it would change has changed since the draft", async (t) => {
  const dir = repo(t, "project: demo\n");
  const draft = await draftFix(dir, "add-config-keys", offline);
  assert.equal(draft.files[0]?.path, ".flows.yaml");
  writeFileSync(join(dir, ".flows.yaml"), "project: demo\n# edited\n");
  assert.throws(() => applyFix(dir, draft), /\.flows\.yaml changed since the draft, so nothing was written/);
  assert.equal(readFileSync(join(dir, ".flows.yaml"), "utf8"), "project: demo\n# edited\n");
});

test("Run doctor fixes on a new repo: pick Set up flows, see the draft, and Write saves exactly it", async (t) => {
  const dir = repo(t);
  const job = startDoctor(dir, true);
  answerJob(job, "pick-fix", "set-up-flows", undefined);
  const apply = await until(() => {
    const d = openDecision(openJob(job.jobId)!);
    return d?.id === "apply-fix" ? d : undefined;
  });
  assert.equal(apply.title, "Set up flows: write the draft?");
  assert.equal(existsSync(join(dir, ".flows.yaml")), false, "nothing written before Write");
  answerJob(openJob(job.jobId)!, "apply-fix", "write", undefined);
  const written = readFileSync(join(dir, ".flows.yaml"), "utf8");
  assert.ok(apply.summary.includes(written.trimEnd()), "it writes what the decision showed");
  assert.match((jobEvents(job, 0).at(-1) as { summary: string }).summary, /^Wrote \.flows\.yaml\. Nothing is committed/);
});
