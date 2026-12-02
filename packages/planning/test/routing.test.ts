import assert from "node:assert/strict";
import { test } from "node:test";
import { afterAssess, afterCoverage } from "../src/nodes";
import type { PlanningState } from "../src/state";

const s = (over: Partial<PlanningState>) => ({ discoveryRounds: 0, breakdownRounds: 1, coverage: [], ...over }) as PlanningState;

test("discovery loops at most twice before writing requirements anyway", () => {
  assert.equal(afterAssess(s({ briefComplete: false })), "askQuestions");
  assert.equal(afterAssess(s({ briefComplete: false, discoveryRounds: 2 })), "writeRequirements");
  assert.equal(afterAssess(s({ briefComplete: true })), "writeRequirements");
});

test("coverage gaps send the breakdown back once, then go to you", () => {
  const gap = [{ requirementId: "R-4", p: 0.1, covered: false }];
  assert.equal(afterCoverage(s({ coverage: gap, breakdownRounds: 1 })), "breakdown");
  assert.equal(afterCoverage(s({ coverage: gap, breakdownRounds: 2 })), "approvePlan");
});

test("conflicts send the breakdown back once, then go to you", () => {
  const conflicts = ['T-3: "no entry moves" contradicts R-22.'];
  assert.equal(afterCoverage(s({ conflicts, breakdownRounds: 1 })), "breakdown");
  assert.equal(afterCoverage(s({ conflicts, breakdownRounds: 2 })), "approvePlan");
});

test("a check an ADR relies on that no task adds sends the breakdown back once, then goes to you", () => {
  const gates = ["ADR-0002 clause 1 is enforced by `lint:deps`, which the repo doesn't have and no task adds"];
  assert.equal(afterCoverage(s({ gates, breakdownRounds: 1 })), "breakdown");
  assert.equal(afterCoverage(s({ gates, breakdownRounds: 2 })), "approvePlan");
});

test("proceed anyway at the clarify gate goes straight to the requirements", async () => {
  const { afterClarify } = await import("../src/nodes/routing");
  assert.equal(afterClarify({ briefComplete: true } as any), "writeRequirements");
  assert.equal(afterClarify({ briefComplete: undefined } as any), "assessBrief");
});
