/**
 * `flows doctor` against throwaway repos shaped like the pilots: a Node
 * library with a watch-mode test script and no config (chill-ui), a Rust
 * repo on master (rust-pastebin), and a configured repo.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "@flows/core";
import { allows, detectChecks, diagnose, draftConfig, formatReport, watchModeFix } from "../src/doctor";

function repo(t: { after(fn: () => void): void }, files: Record<string, string>, branch = "main"): string {
  const dir = mkdtempSync(join(tmpdir(), "flows-doctor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
  git("init", "-q", "-b", branch);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A");
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init", "--allow-empty");
  return dir;
}

const ids = (report: ReturnType<typeof diagnose>) => report.findings.map((f) => `${f.cost}:${f.id}`);
const always = () => true;

test("watchModeFix runs a watcher once and leaves one-shot commands alone", () => {
  assert.equal(watchModeFix("vitest"), "vitest run");
  assert.equal(watchModeFix("vitest --coverage"), "vitest run --coverage");
  assert.equal(watchModeFix("vitest run"), undefined);
  assert.equal(watchModeFix("vitest --run"), undefined);
  assert.equal(watchModeFix("jest --watch"), "jest");
  assert.equal(watchModeFix("react-scripts test"), "react-scripts test --watchAll=false");
  assert.equal(watchModeFix("node --test"), undefined);
});

test("detectChecks drafts checks for each ecosystem in the order delivery runs them", (t) => {
  const node = repo(t, { "package.json": JSON.stringify({ scripts: { dev: "vite", test: "vitest", lint: "eslint .", build: "vite build" } }), "package-lock.json": "{}" });
  assert.deepEqual(detectChecks(node), { ecosystems: ["node (npm)"], checks: ["npm install", "npm run lint", "npx vitest run", "npm run build"], afterMerge: ["npm install"] });
  const pnpm = repo(t, { "package.json": JSON.stringify({ scripts: { typecheck: "tsc", test: "vitest run" } }), "pnpm-lock.yaml": "" });
  assert.deepEqual(detectChecks(pnpm).checks, ["pnpm install", "pnpm run typecheck", "pnpm test"]);
  // portfolio: its own color lint and a format check, but nothing that rewrites files.
  const extra = repo(t, { "package.json": JSON.stringify({ scripts: { lint: "eslint src", "lint:fix": "eslint --fix", "lint:colors": "bash x.sh", "format:check": "prettier --check .", format: "prettier --write ." } }) });
  assert.deepEqual(detectChecks(extra).checks, ["npm install", "npm run lint", "npm run format:check", "npm run lint:colors"]);
  assert.deepEqual(detectChecks(repo(t, { "Cargo.toml": "[package]\n" })).checks, ["cargo build", "cargo test"]);
  assert.deepEqual(detectChecks(repo(t, { "pyproject.toml": "[tool.ruff]\n", "uv.lock": "" })).checks, ["uv sync", "uv run ruff check .", "uv run pytest"]);
  assert.deepEqual(detectChecks(repo(t, { Makefile: "test:\n\tgo test\nlint:\n\tvet\n" })).checks, ["make lint", "make test"]);
});

test("allows matches Claude Code's prefix rules", () => {
  assert.equal(allows("Bash(pnpm test:*)", "pnpm test"), true);
  assert.equal(allows("Bash(pnpm run:*)", "pnpm run build"), true);
  assert.equal(allows("Bash(pnpm run build)", "pnpm run build"), true);
  assert.equal(allows("Bash(pnpm run build)", "pnpm run lint"), false);
  assert.equal(allows("Read", "pnpm test"), false);
});

test("a Node library with no config and a watch-mode test script: three findings block delivery", (t) => {
  const dir = repo(t, { "package.json": JSON.stringify({ scripts: { test: "vitest", build: "vite build" } }) });
  const report = diagnose(loadConfig(dir), "main", always);
  assert.deepEqual(ids(report).filter((i) => i.startsWith("blocks")), ["blocks:config.missing", "blocks:checks.none", "blocks:checks.watch-mode"]);
  assert.ok(ids(report).includes("weakens:standards.none"));
  assert.ok(ids(report).includes("info:tasks.none"));
  assert.match(formatReport(report), /Blocks delivery \(3\)[\s\S]*fix: run it once: `vitest run`[\s\S]*3 finding\(s\) block delivery\./);
  assert.doesNotMatch(formatReport(report, true), /For your information/, "--quiet leaves out what is only information");
});

test("a repo on master is told to set delivery.base, and --fix config sets it", (t) => {
  const dir = repo(t, { "Cargo.toml": "[package]\n" }, "master");
  const report = diagnose(loadConfig(dir), "main", always);
  assert.ok(ids(report).includes("blocks:git.base"));
  assert.equal(report.suggestedBase, "master");
  const { text, added } = draftConfig(undefined, loadConfig(dir), report.detected, report.suggestedBase);
  assert.deepEqual(added, ["project", "delivery.agent", "delivery.base", "delivery.checks"]);
  assert.match(text, /base: master/);
});

test("--fix config keeps an existing file's keys and comments, and only adds what is missing", (t) => {
  const dir = repo(t, { "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) });
  const existing = "# Our project\nproject: web\ndelivery:\n  # keep this\n  checks:\n    - npm test\n";
  const { text, added } = draftConfig(existing, loadConfig(dir), detectChecks(dir));
  assert.deepEqual(added, ["delivery.agent", "delivery.afterMerge"]);
  assert.match(text, /# Our project\nproject: web/);
  assert.match(text, /# keep this/);
  assert.match(text, /checks:\n\s+- npm test\n/, "the checks you wrote stay as they are");
});

test("a configured repo whose allow-list misses a check is told so", (t) => {
  const dir = repo(t, {
    ".flows.yaml": "delivery:\n  agent: claude-code\n  checks:\n    - pnpm test\n    - pnpm run build\n  agentTools:\n    - Read\n    - Bash(pnpm test:*)\n",
    "docs/adr/0001-x.md": "# 1. Use things\n\n## Status\n\nAccepted\n\n## Decision\n\nWe use things.\n",
  });
  const report = diagnose(loadConfig(dir), "main", always);
  assert.deepEqual(ids(report).filter((i) => i.startsWith("blocks")), ["blocks:agent.check-denied"]);
  assert.match(report.findings.find((f) => f.id === "agent.check-denied")!.message, /pnpm run build/);
  assert.ok(ids(report).includes("weakens:adrs.format"), "an adr-tools ADR weakens review until it's converted");
  assert.ok(diagnose(loadConfig(dir), "main", () => false).findings.some((f) => f.id === "agent.claude-missing"));
});

test("a repo with no commits, or uncommitted work in the checkout, blocks delivery", (t) => {
  const empty = mkdtempSync(join(tmpdir(), "flows-doctor-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  execFileSync("git", ["-C", empty, "init", "-q", "-b", "master"]);
  writeFileSync(join(empty, "Cargo.toml"), "[package]\n");
  assert.ok(ids(diagnose(loadConfig(empty), "main", always)).includes("blocks:git.empty"), "rust-pastebin had files but no commit");

  const dir = repo(t, { "package.json": "{}" });
  assert.ok(!ids(diagnose(loadConfig(dir), "main", always)).includes("blocks:git.dirty"));
  writeFileSync(join(dir, "draft.md"), "work in progress\n");
  writeFileSync(join(dir, ".flows.yaml"), "project: x\n");
  const dirty = diagnose(loadConfig(dir), "main", always).findings.find((f) => f.id === "git.dirty");
  assert.match(dirty!.message, /1 uncommitted change\(s\), such as draft\.md/, "the doctor's own .flows.yaml doesn't count");
});

test("--run-checks runs the checks on the base in a scratch worktree, stops at the first failure and removes the worktree", async (t) => {
  const { runBaseChecks } = await import("../src/doctor");
  const dir = repo(t, {
    ".flows.yaml": "delivery:\n  checks:\n    - node -e \"process.exit(0)\"\n    - node -e \"console.log('2 suites failed'); process.exit(3)\"\n    - node -e \"process.exit(0)\"\n",
  });
  const out = await runBaseChecks(loadConfig(dir), "main");
  assert.deepEqual(out.results.map((r) => r.code), [0, 3], "it stops at the first failure, as delivery does");
  assert.equal(out.findings[0]!.id, "checks.failing");
  assert.match(out.findings[0]!.message, /fails on main before any change \(exit 3\)[\s\S]*2 suites failed/);
  assert.equal(execFileSync("git", ["-C", dir, "worktree", "list"], { encoding: "utf8" }).trim().split("\n").length, 1, "the scratch worktree is gone");

  const green = repo(t, { ".flows.yaml": "delivery:\n  checks:\n    - node -e \"process.exit(0)\"\n" });
  assert.equal((await runBaseChecks(loadConfig(green), "main")).findings[0]!.id, "checks.pass");
});
