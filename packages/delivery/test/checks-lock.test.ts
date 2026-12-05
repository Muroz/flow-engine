/** One project's check suites take turns, so one run's load can't fail another's timing test. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { STALE_LOCK_MS, checksLockPath, tryLock, withChecksLock } from "../src/checks-lock";

test("two suites of one project never overlap, and the second hears whose checks it waits for", async (t) => {
  const project = `test-lock-${process.pid}`;
  t.after(() => rmSync(join(checksLockPath(project), ".."), { recursive: true, force: true }));
  const events: string[] = [];
  const suite = (name: string, ms: number) => async () => {
    events.push(`${name} start`);
    await new Promise((r) => setTimeout(r, ms));
    events.push(`${name} end`);
  };
  const heard: string[] = [];
  await Promise.all([
    withChecksLock(project, "T-084", suite("T-084", 300)),
    new Promise((r) => setTimeout(r, 50)).then(() => withChecksLock(project, "T-103", suite("T-103", 10), (h) => heard.push(h))),
  ]);
  assert.deepEqual(events, ["T-084 start", "T-084 end", "T-103 start", "T-103 end"]);
  assert.deepEqual(heard, ["T-084"]);
  assert.equal(existsSync(checksLockPath(project)), false, "released afterwards");
});

test("a lock left by a dead run, a stale one or a garbled one is taken over; a live one isn't", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "flows-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "checks.lock");
  const now = 1_000_000_000;
  writeFileSync(path, JSON.stringify({ pid: 999999, owner: "T-001", at: now }));
  assert.equal(tryLock(path, "T-002", now, () => false), undefined, "the holder's process is gone");
  assert.equal(JSON.parse(readFileSync(path, "utf8")).owner, "T-002");

  writeFileSync(path, JSON.stringify({ pid: 1, owner: "T-003", at: now }));
  assert.equal(tryLock(path, "T-004", now, () => true)?.owner, "T-003", "a live holder keeps it");
  assert.equal(tryLock(path, "T-004", now + STALE_LOCK_MS + 1, () => true), undefined, "past the stale limit it is taken over");

  writeFileSync(path, "not json");
  assert.equal(tryLock(path, "T-005", now, () => true), undefined);
});
