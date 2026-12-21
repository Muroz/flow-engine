import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPrompt, taskStyle } from "../src/prompts";

test("every prompt that writes a task asks for ASD-STE100 text and EARS criteria, filled in", () => {
  for (const name of ["planning/breakdown", "planning/amend-tasks", "delivery/shape"]) {
    const text = loadPrompt(name);
    assert.doesNotMatch(text, /\{\{task_style\}\}/, name);
    assert.match(text, /title and the description in ASD-STE100/, name);
    assert.match(text, /acceptance criterion as one EARS requirement with "shall"/, name);
    for (const pattern of ["Ubiquitous", "Event", "State", "Unwanted behaviour", "Optional feature"]) assert.match(text, new RegExp(pattern), `${name}: ${pattern}`);
  }
});

test("the task style fills in once and leaves the other placeholders as they were", () => {
  const text = loadPrompt("planning/breakdown");
  assert.equal(text.split("TASK LANGUAGE.").length, 2);
  assert.doesNotMatch(text, /\{\{hardware_safety\}\}/);
  assert.match(text, /\{\{requirements\}\}/);
  assert.equal(taskStyle(), loadPrompt("_task-style").trim());
});
