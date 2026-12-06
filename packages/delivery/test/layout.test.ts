import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "@flows/core";
import { layoutMoves, moveLayout, rewriteReferences } from "../src/layout";

const write = (repo: string, path: string, text: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};

test("rewriteReferences fixes repo paths anywhere and relative Markdown links", () => {
  const moves = [
    { from: "docs/adr", to: "docs/flow/adr" },
    { from: "docs/prd.md", to: "docs/flow/prd.md" },
    { from: "plan/tasks.yaml", to: "docs/flow/tasks.yaml" },
  ];
  assert.equal(rewriteReferences("see docs/adr/0001-x.md and `plan/tasks.yaml`.", "src/a.ts", moves), "see docs/flow/adr/0001-x.md and `docs/flow/tasks.yaml`.");
  assert.equal(rewriteReferences("not docs/adr-old or mydocs/adr", "a.ts", moves), "not docs/adr-old or mydocs/adr");
  assert.equal(rewriteReferences("[ADR](../adr/0001-x.md)", "docs/standards/s.md", moves), "[ADR](../flow/adr/0001-x.md)");
  assert.equal(rewriteReferences("[ADR](adr/0001-x.md) [web](https://x.dev/a/b)", "docs/prd.md", moves, "docs/flow/prd.md"), "[ADR](adr/0001-x.md) [web](https://x.dev/a/b)", "both move together, so the link stays");
  assert.equal(rewriteReferences("[std](../standards/s.md)", "docs/adr/0001-x.md", moves, "docs/flow/adr/0001-x.md"), "[std](../../standards/s.md)", "a moved file's link to a file that stays");
});

test("doctor --fix layout moves an engine-planned repo into docs/flow and points everything at it", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "flows-layout-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" });
  git("init", "-q");
  write(repo, "docs/adr/0001-use-git.md", "# ADR-0001\n\nSee [the PRD](../prd.md).\n");
  write(repo, "docs/prd.md", "# PRD\n\nDecisions in [adr](adr/0001-use-git.md).\n");
  write(repo, "docs/standards/s.md", "Read [ADR-0001](../adr/0001-use-git.md).\n");
  write(repo, "plan/tasks.yaml", "tasks: []\n");
  write(repo, "plan/feedback-2026-12-01.md", "# map\n");
  write(repo, "qa/feedback-2026-12-01.md", "# feedback\n");
  write(repo, "brief.md", "# brief\n");
  write(repo, "src/check.ts", 'const ADRS = "docs/adr";\n');
  write(repo, ".flows.yaml", "project: x\npaths:\n  tasks: plan/tasks.yaml\nstandards:\n  - path: docs/standards/s.md\n    reviewers: [architecture]\n");
  git("add", "-A");
  git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-qm", "init");

  const config = loadConfig(repo);
  assert.deepEqual(layoutMoves(repo, config.paths).map((m) => m.to), [
    "docs/flow/prd.md",
    "docs/flow/adr",
    "docs/flow/tasks.yaml",
    "docs/flow/feedback/feedback-2026-12-01.map.md",
    "docs/flow/feedback/feedback-2026-12-01.md",
    "docs/flow/brief.md",
  ], "the amend's map in plan/ and the feedback in qa/ share a name, so the map takes .map.md");

  const dry = moveLayout(repo, config, true);
  assert.ok(existsSync(join(repo, "docs/prd.md")), "a dry run moves nothing");
  assert.ok(dry.rewritten.includes("src/check.ts"));

  moveLayout(repo, config);
  for (const p of ["docs/flow/prd.md", "docs/flow/adr/0001-use-git.md", "docs/flow/tasks.yaml", "docs/flow/brief.md"]) assert.ok(existsSync(join(repo, p)), p);
  assert.ok(!existsSync(join(repo, "plan/tasks.yaml")));
  assert.equal(readFileSync(join(repo, "src/check.ts"), "utf8"), 'const ADRS = "docs/flow/adr";\n');
  assert.equal(readFileSync(join(repo, "docs/standards/s.md"), "utf8"), "Read [ADR-0001](../flow/adr/0001-use-git.md).\n");
  assert.equal(readFileSync(join(repo, "docs/flow/adr/0001-use-git.md"), "utf8"), "# ADR-0001\n\nSee [the PRD](../prd.md).\n");
  assert.doesNotMatch(readFileSync(join(repo, ".flows.yaml"), "utf8"), /paths:/, "the old path goes; docs/flow is the default");
  assert.match(git("status", "--porcelain"), /^R {2}docs\/adr\/0001-use-git\.md -> docs\/flow\/adr\/0001-use-git\.md$/m, "moved with git mv");
  assert.equal(loadConfig(repo).paths.tasks, "docs/flow/tasks.yaml");
});
