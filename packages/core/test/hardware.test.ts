import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPrompt } from "../src/prompts";

test("the prompts that write criteria and raise findings carry the hardware safety rule, filled in", () => {
  for (const name of ["planning/breakdown", "planning/amend-tasks", "review/_output"]) {
    const text = loadPrompt(name);
    assert.doesNotMatch(text, /\{\{hardware_safety\}\}/, name);
    assert.match(text, /HARDWARE SAFETY[\s\S]*emulating it[\s\S]*don't write one, don't apply one, and don't raise one/, name);
  }
});
