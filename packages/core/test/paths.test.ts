import assert from "node:assert/strict";
import { test } from "node:test";
import { layoutText, pathGaps, planPathGaps } from "../src/paths";

// repo-dashboard's layout when T-032 and T-033 were planned.
const files = [
  "src/main/index.ts",
  "src/renderer/styles/tokens.css",
  "test/unit/tokens.test.ts",
  "test/integration/fetch.integration.test.ts",
  "e2e/readonly-offline.spec.ts",
];

test("a missing file named as existing is a gap", () => {
  const gaps = pathGaps(["`test/integration/offline.integration.test.ts` is extended to assert that Inter loads"], files);
  assert.equal(gaps.length, 1);
  assert.match(gaps[0]!, /offline\.integration\.test\.ts` doesn't exist/);
  assert.match(gaps[0]!, /`e2e\/`/, "names where the tests are");
});

test("a new test in a folder that holds no tests is a gap", () => {
  const gaps = pathGaps(["`test/e2e/layoutShift.e2e.test.ts` measures layout shift"], files);
  assert.equal(gaps.length, 1);
  assert.match(gaps[0]!, /where no test lives/);
});

test("existing files, existing folders, new files and planned files are fine", () => {
  assert.deepEqual(
    pathGaps(
      [
        "`e2e/readonly-offline.spec.ts` is extended to check Inter",
        "`src/renderer/styles/fonts.css` holds one rule per weight",
        "`src/renderer/styles/` holds the tokens",
        "`test/unit/fonts.test.ts` fails on a remote font",
        "`test/unit/layout.test.ts` is extended",
      ],
      files,
      { planned: ["test/unit/layout.test.ts"] },
    ),
    [],
  );
});

test("strictTests flags a missing test nothing plans, whatever the words", () => {
  const text = ["`test/integration/offline.integration.test.ts` launches the app offline"];
  assert.deepEqual(pathGaps(text, files), []);
  assert.equal(pathGaps(text, files, { strictTests: true }).length, 1);
  assert.deepEqual(pathGaps(text, files, { strictTests: true, planned: ["test/integration/offline.integration.test.ts"] }), []);
});

test("nothing is a gap when the repo's files aren't known", () => {
  assert.deepEqual(pathGaps(["`a/b.ts` is extended"], []), []);
});

test("the layout lists test folders first, and folders alone past the limit", () => {
  const text = layoutText([...files, "pnpm-lock.yaml", "plan/tasks.yaml"]);
  assert.match(text, /^Folders that hold tests: e2e\/, test\/unit\/, test\/integration\//);
  assert.doesNotMatch(text, /pnpm-lock|plan\/tasks/);
  assert.match(layoutText(files, 2), /^src\/main\/ \(1 files\)$/m);
});

test("planPathGaps checks todo tasks only, and counts what another todo task creates", () => {
  const tasks = [
    { id: "T-001", status: "done", acceptanceCriteria: ["`test/old/x.test.ts` is extended"] },
    { id: "T-002", acceptanceCriteria: ["`e2e/shift.spec.ts` measures layout shift"] },
    { id: "T-003", acceptanceCriteria: ["`e2e/shift.spec.ts` is extended", "`test/integration/offline.integration.test.ts` is extended"] },
  ];
  assert.deepEqual(
    planPathGaps(tasks, files).map((g) => g.split(":")[0]),
    ["T-003"],
  );
});

test("mentionedPaths finds file paths in plain prose as well as in backticks", async () => {
  const { mentionedPaths } = await import("../src/paths");
  assert.deepEqual(
    mentionedPaths("It also creates test/unit/fetchHelp.test.ts, the unit test ADR-0038 names. See `src/renderer/fetchHelp.tsx`. Version 1.2.3 and e.g. are not paths."),
    ["test/unit/fetchHelp.test.ts", "src/renderer/fetchHelp.tsx"],
  );
});
