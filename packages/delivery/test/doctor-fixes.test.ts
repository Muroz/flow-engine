/** The doctor's model-backed fixes: drafted conventions and converted ADRs, with a fake model. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acceptedText, loadConfig, loadStandards, parseAdrText, type CompletionRequest, type FlowDeps } from "@flows/core";
import { conventionDocs, conventionsText, convertAdrs, draftConventions } from "../src/doctor-fixes";

function project(t: { after(fn: () => void): void }, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "flows-fix-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const withModel = (dir: string, reply: (req: CompletionRequest) => unknown) => {
  const seen: CompletionRequest[] = [];
  const deps = { config: loadConfig(dir), model: { complete: async (req: CompletionRequest) => (seen.push(req), { text: JSON.stringify(reply(req)), model: "m", costUsd: 0.01 }) } } as unknown as FlowDeps;
  return { deps, seen };
};

test("acceptedText drops conventions still marked Proposed, and keeps accepted ones and plain text", () => {
  const text = "# Conventions\n\nIntro.\n\n## A\n\nStatus: Proposed\n\nRule A.\n\n## B\n\nStatus: Accepted\n\nRule B.\n\n## C\n\nRule C, no status.\n";
  assert.equal(acceptedText(text), "# Conventions\n\nIntro.\n\n## B\n\nStatus: Accepted\n\nRule B.\n\n## C\n\nRule C, no status.\n");
});

test("loadStandards gives reviewers only the accepted conventions", (t) => {
  const dir = project(t, {
    ".flows.yaml": "standards:\n  - path: .flows/standards/conventions.md\n    reviewers: [architecture]\n",
    ".flows/standards/conventions.md": conventionsText([{ name: "Use the http client", rule: "Calls go through src/http.ts.", evidence: ["a.ts:1", "b.ts:2"] }], "2026-12-04"),
  });
  assert.doesNotMatch(loadStandards(loadConfig(dir))[0]!.text, /http client/, "proposed: not a rule yet");
});

test("conventionDocs finds docs that may state conventions, as portfolio's do", (t) => {
  const dir = project(t, { "docs/code-style.md": "", "docs/architecture.md": "", "docs/agents.md": "", "docs/seo.md": "", "docs/guides/contributing.md": "" });
  assert.deepEqual(conventionDocs(dir), ["docs/agents.md", "docs/architecture.md", "docs/code-style.md", "docs/guides/contributing.md"]);
});

test("draftConventions reads the repo through its tools and keeps only conventions with evidence", async (t) => {
  const dir = project(t, { "docs/code-style.md": "# Style\n" });
  const { deps, seen } = withModel(dir, () => ({
    conventions: [
      { name: "Use the http client", rule: "Calls go through src/http.ts.", evidence: ["src/a.ts:3", "src/b.ts:9"] },
      { name: "No evidence", rule: "Be nice.", evidence: [] },
      { rule: "No name" },
    ],
  }));
  const { conventions } = await draftConventions(deps);
  assert.deepEqual(conventions.map((c) => c.name), ["Use the http client"]);
  assert.equal(seen[0]!.readRoot, dir, "the model may read the repo");
  assert.match(seen[0]!.user, /docs\/code-style\.md/, "existing docs are named so they are cited, not restated");
});

test("convertAdrs rewrites ADRs outside the template, keeping their id and file, and moves older engine ADRs without a model", async (t) => {
  const dir = project(t, {
    ".flows.yaml": "paths:\n  adrs: docs/decisions\n",
    "docs/decisions/0001-use-postgres.md": "# 1. Use Postgres\n\n## Status\n\nAccepted\n\n## Decision\n\nWe use Postgres for orders and users.\n",
    "docs/decisions/0002-old.md": "# ADR-0002: Fine\n\nDate: 2024-01-01\n\n## Status\nAccepted\n\n## Relations\nNone.\n\n## Context\nX.\n\n## Decision\n1. Y.\n\n## Consequences\nZ.\n",
    "docs/decisions/0003-ok.md": "---\nstatus: accepted\ndate: 2024-01-01\nrelations: []\n---\n\n# Fine\n\n## Context\nX.\n\n## Decision\n1. Y.\n\n## Consequences\nZ.\n",
  });
  const { deps, seen } = withModel(dir, () => ({ title: "Use Postgres", status: "Accepted", context: "We need a database.", clauses: ["Orders live in Postgres.", "Users live in Postgres."], consequences: "One database to run." }));
  const { converted } = await convertAdrs(deps, "2026-12-04");
  assert.equal(seen.length, 1, "only the other tool's ADR goes to the model");
  assert.deepEqual(converted.map((c) => c.path), ["docs/decisions/0001-use-postgres.md", "docs/decisions/0002-old.md"], "the ADR already in the template stays as it is");
  assert.equal(converted[1]!.text, "---\nstatus: accepted\ndate: 2024-01-01\nrelations: []\n---\n\n# Fine\n\n## Context\nX.\n\n## Decision\n1. Y.\n\n## Consequences\nZ.\n");
  assert.equal(converted[0]!.path, "docs/decisions/0001-use-postgres.md");
  const adr = parseAdrText(converted[0]!.text, join(dir, converted[0]!.path));
  assert.equal(adr.id, "ADR-0001");
  assert.deepEqual(adr.clauses.map((c) => c.text), ["Orders live in Postgres.", "Users live in Postgres."]);
  assert.equal(adr.formatProblems, undefined, "the result is in the engine's template");
});
