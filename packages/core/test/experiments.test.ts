import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_EXPERIMENTS, experimentsOf, loadConfig, parseExperiments, RecordingModelClient, setUsageLabels, setUsageLog, type ModelClient } from "../src";

test("experiments are off unless the config turns them on, and a hand-built config gets the defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "exp-cfg-"));
  writeFileSync(join(dir, ".flows.yaml"), "project: p\n");
  assert.equal(loadConfig(dir).experiments?.enabled, false);
  assert.deepEqual(experimentsOf({}), DEFAULT_EXPERIMENTS);
});

test("unknown styles are dropped and numbers kept in range", () => {
  const e = parseExperiments({ enabled: true, styles: ["ste", "klingon", "ste", "current"], sample: 3, minTasks: 0, judgeRuns: 9, auto: "yes" });
  assert.deepEqual(e, { enabled: true, styles: ["ste", "current"], auto: false, sample: 1, minTasks: 1, judgeRuns: 5 });
  assert.deepEqual(parseExperiments({ styles: ["klingon"] }).styles, DEFAULT_EXPERIMENTS.styles);
});

test("run labels go on every usage line until cleared, under the call's own labels", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "exp-usage-")), "usage.jsonl");
  setUsageLog(file);
  const inner: ModelClient = { complete: async (r) => ({ text: "{}", model: r.model }) };
  const client = new RecordingModelClient(inner);
  setUsageLabels({ experiment: "T-1", style: "ste" });
  await client.complete({ tag: "a", model: "m", system: "", user: "", labels: { tier: "minor", style: "own" } });
  setUsageLabels(undefined);
  await client.complete({ tag: "b", model: "m", system: "", user: "" });
  setUsageLog(undefined);
  const [first, second] = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(first.labels, { experiment: "T-1", style: "own", tier: "minor" });
  assert.equal(second.labels, undefined);
});
