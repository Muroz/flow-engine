import assert from "node:assert/strict";
import { test } from "node:test";
import { choose, type Prompter } from "../src/drive";

function scripted(...answers: (string | undefined)[]): Prompter & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async ask(q) {
      asked.push(q);
      if (!answers.length) throw new Error(`ran out of answers at: ${q}`);
      return answers.shift()!;
    },
    close() {},
  };
}

const choices = ["approve", "revise", "discard", "back", "pause"];
const quiet = () => {};

test("an empty line is never an answer", async () => {
  assert.deepEqual(await choose(choices, scripted("", "approve", ""), quiet), { decision: "approve", notes: undefined });
});

test("input that ends pauses the gate, unless only optional notes are missing", async () => {
  const lines: string[] = [];
  assert.deepEqual(await choose(choices, scripted(undefined), (l) => lines.push(l)), { decision: "pause" });
  assert.match(lines.join(""), /no more input: pausing/);
  assert.deepEqual(await choose(choices, scripted("revise", undefined), quiet), { decision: "pause" }, "revise needs notes");
  assert.deepEqual(await choose(choices, scripted("discard", undefined), quiet), { decision: "pause" }, "an unconfirmed discard");
  assert.deepEqual(await choose(choices, scripted("approve", undefined), quiet), { decision: "approve", notes: undefined });
});

test("a number picks the choice in that position", async () => {
  assert.deepEqual(await choose(choices, scripted("4"), quiet), { decision: "back" });
});

test("discard asks for confirmation, and anything but yes asks again", async () => {
  assert.deepEqual(await choose(choices, scripted("discard", "", "1", "looks good"), quiet), { decision: "approve", notes: "looks good" });
  assert.deepEqual(await choose(choices, scripted("discard", "y", ""), quiet), { decision: "discard", notes: undefined });
});

test("revise insists on notes", async () => {
  const p = scripted("revise", "", "R-12 later");
  assert.deepEqual(await choose(choices, p, quiet), { decision: "revise", notes: "R-12 later" });
  assert.match(p.asked.at(-1)!, /needs notes/);
});

test("onceThenPause answers the first gate and pauses at the next; a choice the gate lacks pauses with the reason", async () => {
  const { onceThenPause } = await import("../src/drive");
  const req = (gate: string) => ({ gate, title: "", summary: "", options: ["merge", "fix", "reject"] });
  const ok = onceThenPause({ decision: "fix", notes: "1,3" });
  assert.deepEqual(ok.answer(req("approve-merge")), { decision: "fix", notes: "1,3" });
  assert.equal(ok.answer(req("approve-merge")).decision, "pause");
  assert.equal(ok.rejected(), undefined);
  const bad = onceThenPause({ decision: "approve" });
  assert.equal(bad.answer(req("approve-merge")).decision, "pause");
  assert.match(bad.rejected()!, /approve isn't a choice at approve-merge; it offers merge, fix, reject/);
});
