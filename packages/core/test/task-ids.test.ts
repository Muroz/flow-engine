/** Ad hoc task ids: generated from `tasks.idPattern`, or checked when you name one. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { generateTaskId, taskIdProblem } from "../src";

/** A repeatable random source, so a test sees the same ids every run. */
function seeded(seed = 7) {
  let x = seed;
  return () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
}

test("generateTaskId makes ids the pattern matches, for the default and richer patterns", () => {
  for (const pattern of ["^T-\\d{3}$", "^WEB-\\d{4}$", "^[A-Z]{2}-[a-f0-9]{6}$", "^(fix|feat)-\\d{2,3}$", "^adhoc_\\w{5}$", "^T-?\\d+$"]) {
    const id = generateTaskId(pattern, [], seeded());
    assert.match(id, new RegExp(pattern), `${id} from ${pattern}`);
  }
});

test("generateTaskId skips ids already taken", () => {
  const allButNine = Array.from({ length: 8 }, (_, i) => `T-${i + 1}`);
  assert.equal(generateTaskId("^T-[1-9]$", allButNine, seeded()), "T-9", "the one id left");
  assert.throws(() => generateTaskId("^T-[1-9]$", [...allButNine, "T-9"], seeded()), /every id tasks\.idPattern .* is taken; pass --id instead/);
});

test("generateTaskId explains a pattern it can't use", () => {
  assert.throws(() => generateTaskId("^T-(", []), /isn't a valid regular expression/);
  assert.throws(() => generateTaskId("^[^0-9]{3}$", []), /can't make an id .* pass --id instead/);
});

test("taskIdProblem refuses an id that is taken, off-pattern or unusable in a branch name", () => {
  assert.equal(taskIdProblem("T-101", "^T-\\d{3}$", ["T-100"]), undefined);
  assert.match(taskIdProblem("T-100", "^T-\\d{3}$", ["T-100"])!, /already a task/);
  assert.match(taskIdProblem("WEB-1", "^T-\\d{3}$", [])!, /doesn't match tasks\.idPattern/);
  assert.match(taskIdProblem("a b", ".*", [])!, /isn't a usable id/);
});
