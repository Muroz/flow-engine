/**
 * A repo the engine didn't plan: document paths that follow what the repo
 * already has, and ADRs in other tools' formats.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { adrNumber, adrsAddedBy, allAdrs, ADOPTED_PATHS, docPaths, LEGACY_PATHS, loadConfig, parseAdrText, resolvePaths } from "../src";

test("resolvePaths keeps a planned repo's layout, finds another tool's ADR folder, and defaults to .flows/", () => {
  const has = (...paths: string[]) => (p: string) => paths.some((x) => p.endsWith(`/${x}`));
  assert.deepEqual(resolvePaths("/r", {}, has("docs/adr", "docs/prd.md", "plan/tasks.yaml")), LEGACY_PATHS);
  assert.deepEqual(resolvePaths("/r", {}, has("docs/decisions")), { ...ADOPTED_PATHS, adrs: "docs/decisions" });
  assert.deepEqual(resolvePaths("/r", {}, has()), ADOPTED_PATHS);
  assert.deepEqual(resolvePaths("/r", { adrs: "architecture/adr/", tasks: "work.yaml" }, has("docs/adr")), {
    adrs: "architecture/adr",
    prd: ADOPTED_PATHS.prd,
    tasks: "work.yaml",
  });
  assert.deepEqual(docPaths({} as never), LEGACY_PATHS, "a hand-built config without paths reads the planned layout");
});

test("loadConfig reads paths and the ad hoc id pattern from .flows.yaml", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "flows-adopt-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(join(repo, ".flows.yaml"), "paths:\n  adrs: docs/decisions\ntasks:\n  idPattern: '^WEB-\\d{4}$'\n");
  const config = loadConfig(repo);
  assert.equal(config.paths.adrs, "docs/decisions");
  assert.equal(config.paths.tasks, ".flows/tasks.yaml");
  assert.equal(config.tasks.idPattern, "^WEB-\\d{4}$");
  assert.equal(loadConfig(mkdtempSync(join(tmpdir(), "flows-adopt-"))).tasks.idPattern, "^A-\\d{3}$", "ad hoc ids stay apart from planned T- ids");
});

test("adrNumber reads the number from other tools' file names", () => {
  assert.equal(adrNumber("docs/adr/0001-use-postgres.md"), "0001");
  assert.equal(adrNumber("12-x.md"), "0012");
  assert.equal(adrNumber("ADR-007_queues.md"), "0007");
  assert.equal(adrNumber("README.md"), undefined);
  assert.equal(adrNumber("template.md"), undefined);
});

test("an adr-tools ADR is read with its title, status and decision as one clause", () => {
  const text = "# 1. Record architecture decisions\n\nDate: 2024-02-01\n\n## Status\n\nAccepted\n\n## Context\n\nWe need a record.\n\n## Decision\n\nWe will use ADRs as Michael Nygard describes them.\n\n## Consequences\n\nSee Nygard.\n";
  const adr = parseAdrText(text, "/r/doc/adr/0001-record-architecture-decisions.md");
  assert.equal(adr.id, "ADR-0001");
  assert.equal(adr.title, "Record architecture decisions");
  assert.equal(adr.status, "accepted");
  assert.equal(adr.date, "2024-02-01");
  assert.deepEqual(adr.clauses, [{ n: 1, text: "We will use ADRs as Michael Nygard describes them." }]);
  assert.ok(adr.formatProblems?.some((p) => p.includes("numbered list")), "the doctor can say the decision has no clauses");
});

test("a MADR ADR is read from its front matter and Decision Outcome", () => {
  const text = '---\nstatus: "proposed"\ndate: 2025-03-04\n---\n# Use Markdown for decisions\n\n## Context and Problem Statement\n\nWhich format?\n\n## Decision Outcome\n\n1. Use MADR.\n2. Keep one file per decision.\n';
  const adr = parseAdrText(text, "/r/docs/decisions/0003-use-markdown.md");
  assert.equal(adr.id, "ADR-0003");
  assert.equal(adr.title, "Use Markdown for decisions");
  assert.equal(adr.status, "proposed");
  assert.equal(adr.date, "2025-03-04");
  assert.deepEqual(adr.clauses.map((c) => c.n), [1, 2]);
});

test("a free-form decision note with no sections counts as accepted, its body as the clause", () => {
  const adr = parseAdrText("# Prefer server components\n\nPages render on the server unless they need state.\n", "/r/docs/decisions/4-server.md");
  assert.equal(adr.status, "accepted");
  assert.equal(adr.title, "Prefer server components");
  assert.deepEqual(adr.clauses, [{ n: 1, text: "Pages render on the server unless they need state." }]);
});

test("allAdrs reads the configured folder in number order, and adrsAddedBy watches that folder", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "flows-adopt-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, "docs/decisions"), { recursive: true });
  writeFileSync(join(repo, "docs/decisions/10-later.md"), "# Later\n\nText.\n");
  writeFileSync(join(repo, "docs/decisions/2-earlier.md"), "# Earlier\n\nText.\n");
  writeFileSync(join(repo, "docs/decisions/README.md"), "# Decisions\n");
  assert.deepEqual(allAdrs(loadConfig(repo)).map((a) => a.id), ["ADR-0002", "ADR-0010"]);

  const added = (path: string) => `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+# x\n`;
  assert.deepEqual(adrsAddedBy(added("docs/decisions/0011-x.md"), "docs/decisions"), ["ADR-0011"]);
  assert.deepEqual(adrsAddedBy(added("docs/adr/0011-x.md"), "docs/decisions"), [], "a file outside the ADR folder isn't an ADR");
  assert.deepEqual(adrsAddedBy(added("docs/adr/0011-x.md")), ["ADR-0011"], "the planned layout by default");
});
