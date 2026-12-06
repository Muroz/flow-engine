/** The repo map planning prompts carry, and the wrapper that adds it. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, repoCommands, repoMap, treeLines, withRepoMap, type CompletionRequest } from "../src";

test("treeLines lists small folders' files, counts big ones, and stops at depth three", () => {
  const files = ["README.md", "src/a.ts", "src/b.ts", ...Array.from({ length: 9 }, (_, i) => `src/big/f${i}.ts`), "src/x/y/z/deep.ts"];
  assert.deepEqual(treeLines(files), [
    "README.md",
    "src/ (12 files)",
    "  a.ts",
    "  b.ts",
    "  big/ (9 files)",
    "    (9 files)",
    "  x/ (1 file)",
    "    y/ (1 file)",
  ]);
});

test("repoCommands reads package scripts and Makefile targets", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "flows-map-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest", build: "vite build" } }));
  writeFileSync(join(dir, "Makefile"), "lint:\n\truff .\nVAR := 1\n");
  assert.deepEqual(repoCommands(dir), ["package.json test: vitest", "package.json build: vite build", "make lint"]);
});

test("repoMap is empty for a repo with no files yet, so a plan from a brief carries nothing", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "flows-map-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(repoMap(loadConfig(dir), []), "");
  assert.match(repoMap(loadConfig(dir), ["src/a.ts", "test/a.test.ts"]), /Files \(2 tracked\):[\s\S]*Test folders: test[\s\S]*No decision records in docs\/flow\/adr\./);
});

test("withRepoMap appends the map to every call and gives repo tools only to the named tags", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "flows-map-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen: CompletionRequest[] = [];
  const deps = { config: loadConfig(dir), model: { complete: async (req: CompletionRequest) => (seen.push(req), { text: "{}" }) as never } };
  const wrapped = withRepoMap(deps, { toolTags: ["amend.tasks"] });
  await wrapped.model.complete({ model: "m", system: "s", user: "plan it", tag: "amend.requirements" });
  await wrapped.model.complete({ model: "m", system: "s", user: "draft tasks", tag: "amend.tasks" });
  assert.equal(seen[0]!.readRoot, undefined);
  assert.equal(seen[1]!.readRoot, dir);
  // A temp folder isn't a git repo, so its map is empty and the prompt is unchanged.
  assert.equal(seen[0]!.user, "plan it");
});
