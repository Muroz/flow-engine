/**
 * Nodes are plain functions, so most of the flow is testable without a graph.
 * Run with `pnpm test`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Finding, TriagedFinding } from "@flows/core";
import { decideVerdict, dedupeFindings, fileDiff, findingDiff } from "../src/nodes";
import { activeReviewers } from "../src/reviewers";

const f = (over: Partial<Finding>): Finding => ({
  reviewer: "security",
  title: "SQL built with string interpolation",
  file: "src/a.ts",
  line: 10,
  severity: "major",
  rationale: "",
  ...over,
});

const t = (over: Partial<TriagedFinding>): TriagedFinding => ({
  ...f({}),
  judgedSeverity: "major",
  confidence: 0.9,
  kept: true,
  ...over,
});

/** A batched verifier reply: `reply(title)` gives each finding's verdict, matched by the title the prompt lists. */
const batchReply = (user: string, reply: (title: string) => object | undefined) => {
  const verdicts = [...user.matchAll(/### Finding (\d+)[^\n]*\n(.*?) \(/g)].flatMap(([, id, title]) => {
    const r = reply(title!);
    return r ? [{ id: Number(id), ...r }] : [];
  });
  return JSON.stringify({ verdicts });
};

const policy = { minConfidence: 0.6, escalateAtSeverity: "blocker" as const };

test("dedupe merges the same issue from two reviewers and keeps the higher severity", () => {
  const merged = dedupeFindings([
    f({ reviewer: "security", severity: "major" }),
    f({ reviewer: "correctness", line: 12, severity: "blocker", title: "String interpolation in SQL query" }),
    f({ reviewer: "tests", file: "src/b.ts", title: "No tests" }),
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0]!.severity, "blocker");
  assert.deepEqual(merged[0]!.alsoRaisedBy, ["correctness"]);
});

test("dedupe keeps findings far apart in the same file separate", () => {
  const merged = dedupeFindings([f({ line: 10 }), f({ line: 80, reviewer: "correctness" })]);
  assert.equal(merged.length, 2);
});

test("verdict: confident major → fix", () => {
  assert.equal(decideVerdict([t({})], policy).verdict, "fix");
});

test("verdict: uncertain blocker → escalate, even alongside confident findings", () => {
  const v = decideVerdict([t({}), t({ judgedSeverity: "blocker", confidence: 0.4, kept: false })], policy);
  assert.equal(v.verdict, "escalate");
});

test("verdict: only minors → pass", () => {
  assert.equal(decideVerdict([t({ judgedSeverity: "minor" })], policy).verdict, "pass");
});

test("verdict: dropped findings don't block", () => {
  assert.equal(decideVerdict([t({ kept: false, confidence: 0.3 })], policy).verdict, "pass");
});

test("spec reviewer only runs when there's a task with criteria", () => {
  const ctx = { diff: "", files: [], skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: [], prior: [], conventions: [] };
  const ids = ["spec", "security", "architecture"];
  assert.deepEqual(activeReviewers(ids, ctx).map((r) => r.id), ["security"]);
  const withTask = {
    ...ctx,
    task: { id: "T-1", title: "x", requirementIds: [], adrRefs: [], dependsOn: [], acceptanceCriteria: ["a"], risk: "low" as const },
  };
  assert.deepEqual(activeReviewers(ids, withTask).map((r) => r.id), ["spec", "security"]);
});

test("fileDiff returns only the requested file's section", () => {
  const diff = "diff --git a/x.ts b/x.ts\n+++ b/x.ts\n+x\ndiff --git a/y.ts b/y.ts\n+++ b/y.ts\n+y\n";
  assert.ok(fileDiff(diff, "y.ts").includes("+y"));
  assert.ok(!fileDiff(diff, "y.ts").includes("+x"));
});

test("docs reviewer runs only when the diff touches docs or adds comments", () => {
  const ctx = (files: string[], diff: string) => ({ diff, files, skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: [], prior: [], conventions: [] });
  const ids = (c: ReturnType<typeof ctx>) => activeReviewers(["docs"], c).map((r) => r.id);
  assert.deepEqual(ids(ctx(["README.md"], "+Some text")), ["docs"]);
  assert.deepEqual(ids(ctx(["src/a.ts"], "+++ b/src/a.ts\n+  // explain the retry limit\n+const x = 1;")), ["docs"]);
  assert.deepEqual(ids(ctx(["src/a.ts"], "+++ b/src/a.ts\n+const x = 1;")), []);
  assert.deepEqual(ids(ctx(["bin/run"], "+++ b/bin/run\n+#!/usr/bin/env node")), []);
});

test("loadContext leaves generated files out but tells reviewers they changed", async () => {
  const { loadContext } = await import("../src/nodes");
  const diff = "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n+++ b/pnpm-lock.yaml\n+lots\ndiff --git a/src/a.ts b/src/a.ts\n+++ b/src/a.ts\n+const a = 1;\n";
  const deps = { config: { review: { ignore: [] }, conventions: [], standards: [], artifactsDir: "/nowhere" } } as any;
  const out = await loadContext(deps)({ input: { diff, label: "t" } } as any);
  assert.deepEqual(out.context!.skipped, ["pnpm-lock.yaml"]);
  assert.deepEqual(out.context!.files, ["src/a.ts"]);
  assert.match(out.context!.diff, /^Generated files this change also adds or edits.*pnpm-lock\.yaml/);
  assert.ok(!out.context!.diff.includes("+lots"));
});

test("each reviewer gets only the standards listed for it", async () => {
  const { standardsFor } = await import("../src/reviewers");
  const ctx = {
    diff: "",
    files: [],
    skipped: [],
    adrs: [],
    allAdrs: [], newAdrs: [],
    prior: [],
    conventions: [],
    standards: [
      { path: "docs/standards/modules.md", reviewers: ["architecture", "correctness"], text: "Services check permissions." },
      { path: "docs/standards/testing.md", reviewers: ["tests"], text: "One test per criterion." },
    ],
  };
  assert.match(standardsFor("architecture", ctx), /modules\.md[\s\S]*Services check permissions/);
  assert.ok(!standardsFor("architecture", ctx).includes("testing.md"));
  assert.match(standardsFor("tests", ctx), /One test per criterion/);
  assert.equal(standardsFor("security", ctx), "(none)");
});

test("docs findings never rise above minor, whatever the judge says", async () => {
  const { capSeverity } = await import("../src/nodes");
  assert.equal(capSeverity("docs", "major"), "minor");
  assert.equal(capSeverity("docs", "nit"), "nit");
  assert.equal(capSeverity("security", "blocker"), "blocker");
});

// ── verification ────────────────────────────────────────────────────────────

test("verifier replies: a valid finding needs evidence, and an unreadable reply leaves it unchecked", async () => {
  const { parseVerification } = await import("../src/nodes");
  assert.deepEqual(parseVerification('{"verdict":"valid","evidence":"line 4: password = \\"x\\""}').verdict, "valid");
  const noQuote = parseVerification('{"verdict":"valid","evidence":""}');
  assert.equal(noQuote.verdict, "invalid");
  assert.equal(noQuote.checked, true);
  const garbage = parseVerification("I think it's fine");
  assert.equal(garbage.checked, false);
  assert.equal(garbage.verdict, "valid", "an unchecked finding goes on to triage rather than being dropped");
  const conflict = parseVerification('{"verdict":"conflict","evidence":"ADR-0007 puts it in src/db","conflictsWith":"ADR-0007","maxSeverity":"minor"}');
  assert.equal(conflict.conflictsWith, "ADR-0007");
  assert.equal(conflict.maxSeverity, "minor");
  assert.equal(parseVerification('{"verdict":"valid","evidence":"line 3","fix":"Put the query in src/db/repository.ts"}').fix, "Put the query in src/db/repository.ts");
  assert.equal(parseVerification('{"verdict":"invalid","evidence":"handled","fix":"x"}').fix, undefined, "only a valid finding keeps a fix");
});

test("scope gate: a valid finding nothing in scope asks for is minor at most", async () => {
  const { parseVerification } = await import("../src/nodes");
  const beyond = parseVerification('{"verdict":"valid","evidence":"a bind mount of an ancestor recurses","anchor":"none"}');
  assert.equal(beyond.anchor, "none");
  assert.equal(beyond.maxSeverity, "minor");
  assert.equal(parseVerification('{"verdict":"valid","evidence":"x","anchor":"none","maxSeverity":"nit"}').maxSeverity, "nit", "the lower cap wins");
  assert.equal(parseVerification('{"verdict":"valid","evidence":"x","anchor":"none","maxSeverity":"major"}').maxSeverity, "minor", "a rule can't lift the scope cap");
  for (const anchor of ["criterion", "rule", "regression", "ordinary"]) {
    const v = parseVerification(`{"verdict":"valid","evidence":"x","anchor":"${anchor}"}`);
    assert.equal(v.anchor, anchor);
    assert.equal(v.maxSeverity, undefined, `${anchor} isn't capped`);
  }
  assert.equal(parseVerification('{"verdict":"valid","evidence":"x"}').maxSeverity, undefined, "a missing anchor isn't capped");
  assert.equal(parseVerification('{"verdict":"valid","evidence":"x","anchor":"later"}').anchor, undefined, "an unknown anchor is ignored");
  assert.equal(parseVerification('{"verdict":"invalid","evidence":"x","anchor":"none"}').anchor, undefined, "only a valid finding keeps an anchor");
});

test("scope gate: a bug beyond the task's scope can't make the verdict fix", async () => {
  const { MockJudge, MockModelClient } = await import("@flows/core");
  const { verify, triage, decide } = await import("../src/nodes");
  const model = new MockModelClient().register((req) =>
    req.tag === "review.verify" ? JSON.stringify({ verdict: "valid", evidence: "walker.ts:83 dedupes by realpath only", anchor: "none" }) : undefined,
  );
  const judge = new MockJudge().rule((key) => (key === "category" ? { choice: "bug", confidence: 0.95 } : undefined));
  const deps = {
    config: { models: { default: "m" }, review: { minConfidence: 0.6, dropSeverities: ["nit"], escalateAtSeverity: "blocker" } },
    model,
    judge,
  } as any;
  const merged = [{ ...f({ title: "Guard against bind-mount loops", reviewer: "correctness", severity: "major" }), alsoRaisedBy: [] }];
  const context = { diff: "", files: [], skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: [], prior: [], conventions: [] };
  const state = { input: { diff: "", label: "t" }, context, merged, rawFindings: [], log: [] } as any;
  const v = await verify(deps)(state);
  const tr = await triage(deps)({ ...state, ...v });
  assert.equal(tr.findings![0]!.judgedSeverity, "minor");
  assert.equal(tr.findings![0]!.kept, true, "it still reaches the report and the agent");
  assert.equal((await decide(deps)({ ...state, findings: tr.findings })).verdict, "pass");
});

test("triage: the judge names the kind of problem, code sets the severity, and the judge never sees other opinions", async () => {
  const { MockJudge } = await import("@flows/core");
  const { triage } = await import("../src/nodes");
  const seen: any[] = [];
  const kinds: Record<string, string> = {
    "Make the to date inclusive": "bug",
    "Leaked key": "security",
    "Add tests": "missingTests",
    Rename: "taste",
    Odd: "invented",
    "Log the request id": "other",
    "Personal data in logs": "pii",
  };
  let options: string[] = [];
  const judge = new MockJudge().rule((key, q: any, state: any) => {
    if (key !== "category") return undefined;
    options = Object.keys(q.options);
    seen.push(state);
    return { choice: kinds[state.finding.title], confidence: state.finding.title === "Rename" ? 0.3 : 0.9 };
  });
  const { parseCategories } = await import("@flows/core");
  const categories = parseCategories({ missingTests: "minor", pii: { description: "personal data in logs", severity: "blocker" } });
  const deps = { offline: true, config: { review: { minConfidence: 0.6, dropSeverities: ["nit"], categories } }, judge } as any;
  const verified = Object.keys(kinds).map((title) => ({
    ...f({ title, severity: "blocker" }),
    alsoRaisedBy: [],
    verification: { verdict: "valid" as const, evidence: "This should be treated as a blocker.", checked: true },
  }));
  const out = await triage(deps)({ input: { diff: "", label: "t" }, verified, rawFindings: [], log: [] } as any);
  const by = Object.fromEntries(out.findings!.map((x) => [x.title, x]));
  assert.equal(by["Make the to date inclusive"]!.judgedSeverity, "major", "a bug is major, whatever the reviewer said");
  assert.equal(by["Leaked key"]!.judgedSeverity, "blocker");
  assert.equal(by["Add tests"]!.judgedSeverity, "minor", "the project lowered missingTests");
  assert.equal(by["Personal data in logs"]!.judgedSeverity, "blocker", "a kind the project added");
  assert.equal(by["Rename"]!.kept, false, "taste is a nit, and nits drop");
  assert.equal(by["Log the request id"]!.judgedSeverity, "major", "no kind fits: the reviewer's blocker, capped at major");
  assert.equal(by["Odd"]!.category, "other", "a kind the judge made up counts as no fit");
  assert.match(out.log![0]!.note!, /3 didn't fit the table/, "other, a made-up kind and a low-confidence pick");
  assert.ok(options.includes("pii") && options.at(-1) === "other", "the judge chooses from the project's table, with other last");
  for (const s of seen) {
    assert.deepEqual(Object.keys(s.finding).sort(), ["file", "line", "rationale", "title"]);
    assert.doesNotMatch(JSON.stringify(s), /treated as a blocker/);
  }
});

const ruleConflict = (over: Partial<TriagedFinding>, conflictsWith = "ADR-0007") =>
  t({ kept: false, confidence: 0, verification: { verdict: "conflict", evidence: "", conflictsWith, checked: true }, ...over });

test("verdict: a serious conflict with a rule escalates, even alongside findings to fix", () => {
  const v = decideVerdict([t({}), ruleConflict({ judgedSeverity: "blocker" })], policy);
  assert.equal(v.verdict, "escalate");
  assert.match(v.reason, /reviewers disagree: .* vs ADR-0007/);
});

test("verdict: a conflict with a rule below escalateAtSeverity doesn't hold up the fixes", () => {
  assert.equal(decideVerdict([t({}), ruleConflict({ judgedSeverity: "minor" })], policy).verdict, "fix");
  assert.equal(decideVerdict([ruleConflict({ judgedSeverity: "major" })], policy).verdict, "pass");
});

test("verdict: a conflict with an earlier round escalates at any severity", () => {
  const v = decideVerdict([t({}), ruleConflict({ judgedSeverity: "minor" }, "round 2: Remove the empty catch")], policy);
  assert.equal(v.verdict, "escalate");
});

test("verdict: a finding that would undo an earlier round escalates", () => {
  const v = decideVerdict([t({ reverses: "Remove committed database passwords" })], policy);
  assert.equal(v.verdict, "escalate");
  assert.match(v.reason, /earlier request \("Remove committed database passwords"\)/);
});

test("verdict: a blocker the verifier ruled out doesn't escalate as uncertain", () => {
  const invalid = t({ judgedSeverity: "blocker", confidence: 0, kept: false, verification: { verdict: "invalid", evidence: "handled on line 3", checked: true } });
  assert.equal(decideVerdict([invalid], policy).verdict, "pass");
});

test("verify and triage: invalid findings drop, conflicts stay out of the fix list, valid minors are kept", async () => {
  const { MockJudge, MockModelClient } = await import("@flows/core");
  const { verify, triage, report } = await import("../src/nodes");
  const replies: Record<string, object> = {
    "Move the client under src/lib": { verdict: "conflict", evidence: "ADR-0007: src/db/client.ts creates the pool", conflictsWith: "ADR-0007" },
    "Rollback is untested": { verdict: "invalid", evidence: "rls.int.test.ts line 120 inserts a row and checks it is gone" },
    "Clarify the password note": { verdict: "valid", evidence: "README line 35: 'a password of your choice'" },
    "Block relative imports": { verdict: "valid", evidence: "eslint.config.mjs:16 lists only @/db", maxSeverity: "minor" },
    "Use a concrete example password": { verdict: "valid", evidence: ".env.example line 3 has <password>" },
  };
  const model = new MockModelClient().register((req) => {
    if (req.tag !== "review.verify") return undefined;
    return batchReply(req.user, (title) => replies[title]);
  });
  const judge = new MockJudge().rule((key, _q, state: any) =>
    key === "category" ? { choice: state.finding.title === "Clarify the password note" ? "docs" : "brokenRule", confidence: 0.9 } : undefined,
  );
  const deps = {
    config: { models: { default: "m" }, review: { minConfidence: 0.6, dropSeverities: ["nit"], escalateAtSeverity: "blocker" } },
    model,
    judge,
  } as any;
  const merged = Object.keys(replies).map((title) => ({
    ...f({ title, reviewer: "architecture", severity: title === "Clarify the password note" ? "minor" : "major" }),
    reverses: title === "Use a concrete example password" ? "Remove committed database passwords" : undefined,
    alsoRaisedBy: [],
  }));
  const context = { diff: "", files: [], skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: [], prior: [], conventions: [] };
  const state = { input: { diff: "", label: "t" }, context, merged, rawFindings: [], log: [] } as any;

  const v = await verify(deps)(state);
  assert.equal(v.log![0]!.note, "1 call: 3 valid, 1 invalid, 1 conflict", "five findings on one file take one call");
  const tr = await triage(deps)({ ...state, ...v });
  const byTitle = Object.fromEntries(tr.findings!.map((x) => [x.title, x]));
  assert.equal(byTitle["Move the client under src/lib"]!.kept, false);
  assert.equal(byTitle["Rollback is untested"]!.kept, false);
  assert.equal(byTitle["Clarify the password note"]!.kept, true);
  assert.equal(byTitle["Block relative imports"]!.judgedSeverity, "minor", "an ADR's cap applies");
  assert.equal(byTitle["Use a concrete example password"]!.kept, false, "a finding that undoes an earlier round never reaches the agent");

  const md = (await report({ ...state, findings: tr.findings, verdict: "escalate", verdictReason: "x" })).report!;
  assert.match(md, /## Conflicts for you to decide[\s\S]*Move the client under src\/lib.*against ADR-0007/);
  assert.match(md, /Use a concrete example password.*against an earlier request \("Remove committed database passwords"\)/);
  assert.match(md, /## Dropped by verification[\s\S]*Rollback is untested.*line 120/);
});

test("the verifier sees the writing rules the docs reviewer judges by", async () => {
  const { MockModelClient } = await import("@flows/core");
  const { verify } = await import("../src/nodes");
  const prompts: string[] = [];
  const model = new MockModelClient().register((req) => {
    if (req.tag !== "review.verify") return undefined;
    prompts.push(req.user);
    return JSON.stringify({ verdict: "valid", evidence: "x", anchor: "rule" });
  });
  const deps = { config: { models: { default: "m" }, review: {} }, model } as any;
  const merged = [{ ...f({ title: "Put names in code font", reviewer: "docs", severity: "minor" }), alsoRaisedBy: [] }];
  const context = { diff: "", files: [], skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: [], prior: [], conventions: [] };
  await verify(deps)({ input: { diff: "", label: "t" }, context, merged, rawFindings: [], log: [] } as any);
  assert.match(prompts[0]!, /WRITING RULES[\s\S]*Code font for file names/);
});

test("fileText reads the cited file from the checkout and never outside it", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileText } = await import("../src/nodes");
  const dir = mkdtempSync(join(tmpdir(), "flows-verify-"));
  try {
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    assert.equal(fileText(dir, "a.ts"), "export const a = 1;\n");
    assert.match(fileText(dir, "../etc/passwd"), /not in the checkout/);
    assert.match(fileText(dir, "gone.ts"), /not in the checkout/);
    assert.match(fileText(undefined, "a.ts"), /not available/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the spec reviewer sees the ADRs its criteria name", async () => {
  const { adrsNamedIn } = await import("../src/reviewers");
  const adr = (id: string) => ({ id, decision: "", relations: [] }) as any;
  const named = adrsNamedIn(["ESLint blocks imports, as ADR-0006 scopes it."], [adr("ADR-0001"), adr("ADR-0006")]);
  assert.deepEqual(named.map((a) => a.id), ["ADR-0006"]);
});

test("later rounds get earlier findings and what changed; a first round gets nothing extra", async () => {
  const { laterRound } = await import("../src/reviewers");
  const base = { diff: "", files: [], skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: [], conventions: [] };
  const tpl = "PRIOR:\n{{prior}}\nDELTA:\n{{delta}}";
  assert.equal(laterRound({ ...base, prior: [] }, tpl), "");
  const prior = [{ round: 3, reviewer: "security", severity: "minor" as const, title: "Remove committed passwords", rationale: "A password is in git.", status: "sent" as const }];
  const out = laterRound({ ...base, prior, delta: "+changed" }, tpl);
  assert.match(out, /round 3, sent: \[minor\] Remove committed passwords, from security/);
  assert.match(out, /\+changed/);
});

test("findingDiff gives the judge only the lines near the finding", () => {
  const body = Array.from({ length: 60 }, (_, i) => `+line ${i + 1}`).join("\n");
  const diff = `diff --git a/x.ts b/x.ts\nnew file mode 100644\n--- /dev/null\n+++ b/x.ts\n@@ -0,0 +1,60 @@\n${body}\n`;
  const near = findingDiff(diff, "x.ts", 40, 5);
  assert.match(near, /^\+\+\+ b\/x\.ts$/m);
  assert.match(near, /^\+line 35$/m);
  assert.match(near, /^\+line 45$/m);
  assert.doesNotMatch(near, /^\+line 34$/m);
  assert.doesNotMatch(near, /^\+line 46$/m);
});

test("findingDiff counts removed lines at their place in the new file", () => {
  const diff = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -10,4 +10,4 @@\n keep 10\n-old 11\n+new 11\n keep 12\n keep 13\n";
  const near = findingDiff(diff, "x.ts", 11, 0);
  assert.match(near, /^-old 11$/m);
  assert.match(near, /^\+new 11$/m);
  assert.doesNotMatch(near, /keep 12/);
});

test("findingDiff falls back to the whole file's diff without a line, or when the line isn't in the diff", () => {
  const diff = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n";
  assert.equal(findingDiff(diff, "x.ts", undefined), fileDiff(diff, "x.ts"));
  assert.equal(findingDiff(diff, "x.ts", 500), fileDiff(diff, "x.ts"));
});

test("severity certainty: kinds that share a severity add up, and without probabilities the kind's confidence stands", async () => {
  const { severityCertainty } = await import("../src/nodes");
  const { DEFAULT_CATEGORIES } = await import("@flows/core");
  // A live Jev answer: split between two major kinds, so a sure major.
  const split = { confidence: 0.39, probabilities: { bug: 0.46, security: 0, missedCriterion: 0.49, brokenRule: 0.05, other: 0 } };
  assert.equal(severityCertainty("missedCriterion", split, DEFAULT_CATEGORIES).toFixed(2), "1.00");
  // Split between a major and a blocker: unsure of the severity.
  const torn = { confidence: 0.5, probabilities: { bug: 0.45, security: 0.55 } };
  assert.equal(severityCertainty("security", torn, DEFAULT_CATEGORIES), 0.55);
  assert.equal(severityCertainty("other", { confidence: 0.6, probabilities: { other: 0.6, bug: 0.4 } }, DEFAULT_CATEGORIES), 0.6);
  assert.equal(severityCertainty("bug", { confidence: 0.3 }, DEFAULT_CATEGORIES), 0.3, "the LLM judge sends no probabilities");
});

test("triage logs a finding torn between severities, not one split between kinds of the same severity", async () => {
  const { MockJudge } = await import("@flows/core");
  const { triage } = await import("../src/nodes");
  const answers: Record<string, object> = {
    "Same severity": { choice: "missedCriterion", confidence: 0.39, probabilities: { bug: 0.46, missedCriterion: 0.49, brokenRule: 0.05 } },
    Torn: { choice: "security", confidence: 0.4, probabilities: { security: 0.4, bug: 0.35, taste: 0.25 } },
  };
  const judge = new MockJudge().rule((key, _q, state: any) => (key === "category" ? answers[state.finding.title] : undefined));
  const deps = { offline: true, config: { review: { minConfidence: 0.6, dropSeverities: ["nit"] } }, judge } as any;
  const verified = Object.keys(answers).map((title) => ({ ...f({ title }), alsoRaisedBy: [], verification: { verdict: "valid" as const, evidence: "x", checked: true } }));
  const out = await triage(deps)({ input: { diff: "", label: "t" }, verified, rawFindings: [], log: [] } as any);
  assert.match(out.log![0]!.note!, /1 didn't fit the table/);
  assert.deepEqual(out.log![0]!.details, ["no good fit (security, 0.40): Torn"]);
});

test("changeKinds sorts a diff into code, tests, comment-only edits, docs and ADRs", async () => {
  const { changeKinds } = await import("../src/reviewers");
  const file = (name: string, ...lines: string[]) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n${lines.join("\n")}\n`;
  const kinds = (d: string) => [...changeKinds(d)].sort();
  assert.deepEqual(kinds(file("src/a.ts", "-const a = 1;", "+const a = 2;")), ["code"]);
  assert.deepEqual(kinds(file("test/a.test.ts", "+it('x', () => {});")), ["tests"]);
  assert.deepEqual(kinds(file("src/a.test.ts", "+expect(1).toBe(1);")), ["tests"]);
  assert.deepEqual(kinds(file("test/a.test.ts", "-// old wording", "+// new wording", "+")), ["comments"]);
  assert.deepEqual(kinds(file("README.md", "+text")), ["docs"]);
  assert.deepEqual(kinds(file("docs/adr/0007-x.md", "+text")), ["adr"]);
  assert.deepEqual(kinds(file("src/a.ts", " unchanged context")), []);
});

test("a later round reviews only what changed, plus whoever raised the last round's findings", () => {
  const base = { diff: "", files: [], skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: [], conventions: [] };
  const ids = ["spec", "correctness", "security", "tests", "architecture", "docs"];
  const prior = [
    { round: 1, reviewer: "security", severity: "major" as const, title: "a", rationale: "", status: "sent" as const },
    { round: 2, reviewer: "correctness", severity: "major" as const, title: "b", rationale: "", status: "sent" as const },
    { round: 2, reviewer: "architecture", severity: "major" as const, title: "c", rationale: "", status: "escalated" as const },
  ];
  const testOnly = "diff --git a/test/a.test.ts b/test/a.test.ts\n+++ b/test/a.test.ts\n+it('x', () => {});\n";
  const commentOnly = "diff --git a/src/a.ts b/src/a.ts\n+++ b/src/a.ts\n+// clearer\n";
  const code = "diff --git a/src/a.ts b/src/a.ts\n+++ b/src/a.ts\n+const a = 2;\n";
  const run = (ctx: object, mode: "changed" | "all" = "changed") => activeReviewers(ids, { ...base, prior, ...ctx } as any, mode).map((r) => r.id);
  // docs only runs when the diff has comments or doc files, so give it some.
  const withComment = { diff: "+++ b/src/a.ts\n+// note", files: ["src/a.ts"] };
  assert.deepEqual(run({ ...withComment, delta: testOnly }), ["correctness", "tests"], "the tests reviewer, and correctness to check its round-2 finding");
  assert.deepEqual(run({ ...withComment, delta: commentOnly }), ["correctness", "docs"]);
  assert.deepEqual(run({ ...withComment, delta: code }), ["correctness", "security", "tests"], "code gets correctness, security and tests");
  assert.deepEqual(run({ ...withComment, delta: testOnly }, "all"), ["correctness", "security", "tests", "docs"]);
  assert.deepEqual(run({ ...withComment, delta: undefined }), ["correctness", "security", "tests", "docs"], "unknown change: everyone");
  assert.deepEqual(activeReviewers(ids, { ...base, ...withComment, prior: [], delta: undefined } as any, "changed").map((r) => r.id), ["correctness", "security", "tests", "docs"], "a first round, with nothing reviewed before, is never scoped");
});

test("a round after one that sent nothing back is scoped to what changed since", () => {
  // repo-dashboard T-066: round 1 passed, the merge conflicted, and round 2's
  // fix for the conflict was reviewed in full by every reviewer.
  const ids = ["spec", "correctness", "security", "tests", "architecture", "docs"];
  const ctx = { diff: "+++ b/src/a.ts\n+// note", files: ["src/a.ts"], skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: [], conventions: [], prior: [] };
  const testOnly = "diff --git a/test/a.test.ts b/test/a.test.ts\n+++ b/test/a.test.ts\n+it('x', () => {});\n";
  assert.deepEqual(activeReviewers(ids, { ...ctx, delta: testOnly } as any, "changed").map((r) => r.id), ["tests"]);
});

test("a later code round adds architecture for a new file or import, docs for a new comment, and always spec", () => {
  const base = { diff: "+++ b/src/a.ts\n+// note", files: ["src/a.ts"], skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: [], conventions: ["TypeScript"] };
  const ids = ["spec", "correctness", "security", "tests", "architecture", "docs"];
  const task = { id: "T-1", title: "t", requirementIds: [], adrRefs: [], dependsOn: [], acceptanceCriteria: ["works"], risk: "low" as const };
  const prior = (reviewer: string) => [{ round: 1, reviewer, severity: "major" as const, title: "a", rationale: "", status: "sent" as const }];
  const run = (delta: string, who = "correctness") => activeReviewers(ids, { ...base, task, prior: prior(who), delta } as any, "changed").map((r) => r.id);
  const file = (name: string, ...lines: string[]) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n${lines.join("\n")}\n`;
  assert.deepEqual(run(file("src/a.ts", "+const a = 2;")), ["spec", "correctness", "security", "tests"]);
  assert.deepEqual(run(file("src/a.ts", "+import { b } from './b';", "+const a = b;")), ["spec", "correctness", "security", "tests", "architecture"]);
  assert.deepEqual(run(`diff --git a/src/b.ts b/src/b.ts\nnew file mode 100644\n+++ b/src/b.ts\n@@ -0,0 +1 @@\n+export const b = 1;\n`), ["spec", "correctness", "security", "tests", "architecture"]);
  assert.deepEqual(run(file("src/a.ts", "+// why a is 2", "+const a = 2;")), ["spec", "correctness", "security", "tests", "docs"]);
  assert.deepEqual(run(file("src/a.ts", "+// clearer")), ["spec", "correctness", "docs"], "spec runs even on a comment-only round");
});

test("roundDiff shows a later round only the files it changed, and names the rest", async () => {
  const { roundDiff } = await import("../src/reviewers");
  const part = (name: string, line: string) => `diff --git a/${name} b/${name}\n+++ b/${name}\n${line}\n`;
  const diff = `Generated files this change also adds or edits, left out to save space: pnpm-lock.yaml\n\n${part("src/a.ts", "+a")}${part("src/b.ts", "+b")}`;
  const out = roundDiff(diff, part("src/b.ts", "+b2"));
  assert.match(out, /^Generated files/, "the note about generated files stays");
  assert.match(out, /left alone, not shown: src\/a\.ts/);
  assert.doesNotMatch(out, /\+a\n/);
  assert.match(out, /\+b\n/, "the changed file shows its whole change, not only the round's");
  assert.equal(roundDiff(diff, undefined), diff);
  assert.equal(roundDiff(diff, part("src/a.ts", "+x") + part("src/b.ts", "+y")), diff, "every file changed: the whole diff");
});

test("loadContext narrows a scoped later round's diff and keeps the whole one for the verifier", async () => {
  const { loadContext } = await import("../src/nodes");
  const part = (name: string, line: string) => `diff --git a/${name} b/${name}\n+++ b/${name}\n${line}\n`;
  const diff = part("src/a.ts", "+a") + part("src/b.ts", "+b");
  const prior = [{ round: 1, reviewer: "correctness", severity: "major" as const, title: "x", rationale: "", status: "sent" as const }];
  const deps = { config: { repoDir: "/nowhere", artifactsDir: "/nowhere", conventions: [], standards: [], review: { laterRounds: "changed", ignore: [] } } } as any;
  const out = await loadContext(deps)({ input: { diff, label: "t", prior, delta: part("src/b.ts", "+b") }, rawFindings: [], log: [] } as any);
  assert.doesNotMatch(out.context!.diff, /\+a\n/);
  assert.equal(out.context!.fullDiff, diff);
  assert.deepEqual(out.context!.files, ["src/a.ts", "src/b.ts"], "reviewers still see every changed file's name");
  assert.match(out.log![0]!.note!, /reviewers read the .* this round touched/);
});

test("the docs reviewer's later-round rule reports only wrong comments, not their wording", async () => {
  const { laterRound, REVIEWERS } = await import("../src/reviewers");
  const prior = [{ round: 1, reviewer: "docs", severity: "minor" as const, title: "Reword", rationale: "", status: "sent" as const }];
  const ctx = { diff: "", files: [], skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: [], conventions: [], prior, delta: "+// x" } as any;
  assert.match(laterRound(ctx, "RULES:\n- shared", REVIEWERS.docs!.laterRoundRule), /- shared\n- Report a comment only when it is wrong/);
  assert.equal(laterRound({ ...ctx, prior: [] }, "RULES", REVIEWERS.docs!.laterRoundRule), "");
});

test("verifier: a finding resting on code it wasn't shown goes on unchecked, not invalid", async () => {
  const { parseVerification } = await import("../src/nodes");
  const v = parseVerification(JSON.stringify({ verdict: "unseen", evidence: "needs src/main/openIpc.ts" }));
  assert.equal(v.checked, false);
  assert.equal(v.verdict, "valid");
  assert.match(v.evidence, /couldn't see the code it rests on \(needs src\/main\/openIpc\.ts\)/);
});

test("relatedFiles finds the other changed files a finding names, by path or by name", async () => {
  const { relatedFiles } = await import("../src/nodes");
  const files = ["src/main/main.ts", "src/main/openIpc.ts", "src/renderer/components/EntryNote.test.tsx", "src/shared/types.ts"];
  const finding = {
    file: "src/shared/types.ts",
    title: "Document every case that returns FAILED",
    rationale: "`notesHandlers.ts` isn't changed, but openIpc.ts returns FAILED and main.ts wires it; see src/renderer/components/EntryNote.test.tsx and types.ts.",
  };
  assert.deepEqual(relatedFiles(finding, files), ["src/main/openIpc.ts", "src/main/main.ts", "src/renderer/components/EntryNote.test.tsx"], "the cited file and unchanged files stay out");
});

test("the verifier sees every changed file and the other changed files a finding names", async () => {
  const { MockModelClient } = await import("@flows/core");
  const { verify } = await import("../src/nodes");
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "flows-verify-"));
  try {
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/main.ts"), "scanIndexes.observe(event);\n");
    writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
    const prompts: string[] = [];
    const model = new MockModelClient().register((req) => {
      if (req.tag !== "review.verify") return undefined;
      prompts.push(req.user);
      return JSON.stringify({ verdict: "valid", evidence: "x", anchor: "ordinary" });
    });
    const deps = { config: { models: { default: "m" }, review: {} }, model } as any;
    const merged = [{ ...f({ file: "src/a.ts", title: "Test the wiring", rationale: "main.ts feeds the index, and no test covers it." }), alsoRaisedBy: [] }];
    const context = { diff: "partial", fullDiff: "whole", files: ["src/a.ts", "src/main.ts"], skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: [], prior: [], conventions: [] };
    await verify(deps)({ input: { diff: "", label: "t", workdir: dir }, context, merged, rawFindings: [], log: [] } as any);
    assert.match(prompts[0]!, /EVERY FILE THIS DIFF CHANGES:\n- src\/a\.ts\n- src\/main\.ts/);
    assert.match(prompts[0]!, /### src\/main\.ts\nscanIndexes\.observe\(event\);/);
    assert.match(prompts[0]!, /whole/, "the verifier reads the whole diff, not a later round's part");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dedupe merges two titles for one problem that differ only in word forms and filler", () => {
  const merged = dedupeFindings([
    f({ reviewer: "spec", file: "src/renderer/hooks/useListPrefs.ts", line: 21, severity: "minor", title: "Merge saved prefs into fields the user hasn't changed when an early change happens" }),
    f({ reviewer: "correctness", file: "src/renderer/hooks/useListPrefs.ts", line: 21, severity: "minor", title: "Merge saved list prefs with early user changes instead of dropping them" }),
  ]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0]!.alsoRaisedBy, ["correctness"]);
});

test("the report shows how sure the judge is of each severity, and marks unverified findings", async () => {
  const { certaintyCell } = await import("../src/nodes");
  const checked = { verdict: "valid" as const, evidence: "x", checked: true };
  assert.equal(certaintyCell(t({ confidence: 1, severityCertainty: 0.62, verification: checked })), "0.62");
  assert.equal(certaintyCell(t({ confidence: 0.7, severityCertainty: 0.9, verification: { ...checked, checked: false } })), "0.90, unverified (real 0.70)");
  assert.equal(certaintyCell(t({ confidence: 1 })), "—");
});

test("batchByFile groups findings by file, at most five to a call, and a finding with no file goes alone", async () => {
  const { batchByFile } = await import("../src/nodes");
  const at = (file: string | undefined, n: number) => ({ file, n });
  const groups = batchByFile([at("a.ts", 1), at("b.ts", 2), at("a.ts", 3), at(undefined, 4), at(undefined, 5), ...[6, 7, 8, 9].map((n) => at("a.ts", n))]);
  assert.deepEqual(groups.map((g) => g.map((x) => x.n)), [[1, 3, 6, 7, 8], [2], [4], [5], [9]]);
});

test("parseVerifications matches verdicts by id, and a finding the reply leaves out goes on unchecked", async () => {
  const { parseVerifications } = await import("../src/nodes");
  const two = parseVerifications(JSON.stringify({ verdicts: [{ id: 2, verdict: "invalid", evidence: "handled at line 4" }] }), 2);
  assert.equal(two[0]!.checked, false);
  assert.match(two[0]!.evidence, /no verdict/);
  assert.equal(two[1]!.verdict, "invalid");
  assert.equal(parseVerifications(JSON.stringify({ verdict: "valid", evidence: "line 3" }), 1)[0]!.verdict, "valid", "a bare reply answers a single finding");
  assert.equal(parseVerifications(JSON.stringify({ verdict: "valid", evidence: "line 3" }), 2)[0]!.checked, false, "but not two");
});

test("verify keeps the findings' order, one call per file, and a failed call leaves only its findings unchecked", async () => {
  const { MockModelClient } = await import("@flows/core");
  const { verify } = await import("../src/nodes");
  let calls = 0;
  const model = new MockModelClient().register((req) => {
    if (req.tag !== "review.verify") return undefined;
    calls++;
    if (req.user.includes("Broken")) throw new Error("timeout\nstack");
    return batchReply(req.user, () => ({ verdict: "valid", evidence: "x", anchor: "ordinary" }));
  });
  const deps = { config: { models: { default: "m" }, review: {} }, model } as any;
  const merged = [
    { ...f({ file: "a.ts", title: "One" }), alsoRaisedBy: [] },
    { ...f({ file: "b.ts", title: "Broken" }), alsoRaisedBy: [] },
    { ...f({ file: "a.ts", title: "Two" }), alsoRaisedBy: [] },
  ];
  const context = { diff: "", files: [], skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: [], prior: [], conventions: [] };
  const v = await verify(deps)({ input: { diff: "", label: "t" }, context, merged, rawFindings: [], log: [] } as any);
  assert.equal(calls, 2);
  assert.deepEqual(v.verified!.map((x) => [x.title, x.verification.checked]), [["One", true], ["Broken", false], ["Two", true]]);
  assert.equal(v.verified![1]!.verification.evidence, "Not verified: timeout");
});

test("a tests finding shows the verifier the changed tests for the code it cites", async () => {
  const { relatedFiles, testsFor } = await import("../src/nodes");
  const files = ["src/renderer/views/OrphanedNotes.tsx", "src/renderer/views/OrphanedNotes.test.tsx", "src/main/scan/__tests__/orchestrator.integration.test.ts", "src/main/scan/orchestrator.ts", "src/main/OrphanedNotesStore.test.ts"];
  assert.deepEqual(testsFor("src/renderer/views/OrphanedNotes.tsx", files), ["src/renderer/views/OrphanedNotes.test.tsx"], "a name that only starts the same doesn't count");
  assert.deepEqual(testsFor("src/main/scan/orchestrator.ts", files), ["src/main/scan/__tests__/orchestrator.integration.test.ts"]);
  assert.deepEqual(testsFor("src/renderer/views/OrphanedNotes.test.tsx", files), [], "a test file has no tests of its own");
  const finding = { file: "src/renderer/views/OrphanedNotes.tsx", title: "Cover reattach refusals", rationale: "The component tests check only delete." };
  assert.deepEqual(relatedFiles({ ...finding, reviewer: "tests" }, files), ["src/renderer/views/OrphanedNotes.test.tsx"]);
  assert.deepEqual(relatedFiles({ ...finding, reviewer: "correctness" }, files), [], "only for the tests reviewer");
});

test("addedAdrs names the ADRs a diff creates, not the ones it edits", async () => {
  const { addedAdrs } = await import("../src/nodes");
  const diff = [
    "diff --git a/docs/adr/0011-runs.md b/docs/adr/0011-runs.md",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/docs/adr/0011-runs.md",
    "+# ADR-0011",
    "diff --git a/docs/adr/0006-untrusted.md b/docs/adr/0006-untrusted.md",
    "--- a/docs/adr/0006-untrusted.md",
    "+++ b/docs/adr/0006-untrusted.md",
    "+- Amended by ADR-0011",
    "diff --git a/src/new.ts b/src/new.ts",
    "--- /dev/null",
    "+++ b/src/new.ts",
    "+export {};",
  ].join("\n");
  assert.deepEqual(addedAdrs(diff), ["ADR-0011"]);
});

test("a rule anchor that rests only on an ADR the diff adds is beyond the task", async () => {
  const { withoutNewAdrAnchor } = await import("../src/nodes");
  const v = (evidence: string, extra = {}) => ({ verdict: "valid" as const, evidence, anchor: "rule" as const, checked: true, ...extra });
  const capped = withoutNewAdrAnchor(v("ADR-0012 clause 2 keeps the protocol options for older git"), ["ADR-0011", "ADR-0012"]);
  assert.equal(capped.anchor, "none");
  assert.equal(capped.maxSeverity, "minor");
  assert.equal(withoutNewAdrAnchor(v("ADR-0012 clause 1", { maxSeverity: "nit" }), ["ADR-0012"]).maxSeverity, "nit", "a lower cap stays");
  assert.equal(withoutNewAdrAnchor(v("ADR-0006 clause 2 and ADR-0012 clause 1"), ["ADR-0012"]).anchor, "rule", "an older ADR still anchors it");
  assert.equal(withoutNewAdrAnchor(v("standards/testing.md: every branch has a test"), ["ADR-0012"]).anchor, "rule", "a standard still anchors it");
  assert.equal(withoutNewAdrAnchor(v("ADR-0012 clause 1"), []).anchor, "rule", "no new ADRs, no change");
  assert.equal(withoutNewAdrAnchor({ ...v("ADR-0012 clause 1"), anchor: "ordinary" as const }, ["ADR-0012"]).anchor, "ordinary");
});

test("verify tells the verifier which ADRs the diff adds and caps findings that rest on them", async () => {
  const { MockModelClient } = await import("@flows/core");
  const { verify } = await import("../src/nodes");
  let prompt = "";
  const model = new MockModelClient().register((req) => {
    prompt = req.user;
    return JSON.stringify({ verdicts: [{ id: 1, verdict: "valid", evidence: "ADR-0012 clause 2 requires it", anchor: "rule" }] });
  });
  const finding = { reviewer: "tests", severity: "major", title: "Test each block alone", rationale: "r", file: "test/a.test.ts", alsoRaisedBy: [] };
  const context = { diff: "", files: [], skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: ["ADR-0012"], prior: [], conventions: [] };
  const out = await verify({ config: { models: { default: "m" }, conventions: [] }, model } as any)({ input: { diff: "", label: "t" }, merged: [finding], context } as any);
  assert.match(prompt, /ADRs this diff adds: ADR-0012\./);
  assert.equal(out.verified![0]!.verification.anchor, "none");
  assert.equal(out.verified![0]!.verification.maxSeverity, "minor");
});

test("the report says why a finding went unchecked, and what anchors a verified one", async () => {
  const { verificationLine } = await import("../src/nodes");
  assert.equal(
    verificationLine(t({ verification: { verdict: "valid", evidence: "Not verified: the verifier gave no verdict", checked: false } })),
    "\n\n_Not verified: the verifier gave no verdict._",
  );
  assert.equal(
    verificationLine(t({ verification: { verdict: "valid", evidence: "ADR-0006 clause 2: git never runs a program the repo names.", anchor: "rule", checked: true } })),
    "\n\n_Verified, anchored by an ADR clause or standard: ADR-0006 clause 2: git never runs a program the repo names._",
  );
  assert.equal(verificationLine(t({ verification: { verdict: "valid", evidence: "line 4", checked: true } })), "\n\n_Verified, no anchor given: line 4_");
  assert.equal(verificationLine(t({})), "");
});

test("askedFiles takes the changed files an unseen answer names, other than the cited file", async () => {
  const { askedFiles } = await import("../src/nodes");
  const files = ["src/App.tsx", "src/main/ipc/fastForward.ts", "src/main/scan/orchestrator.ts"];
  const unseen = {
    verdict: "valid" as const,
    evidence: "Not verified: the verifier couldn't see the code it rests on (App.tsx dispatches both; it depends on src/main/ipc/fastForward.ts and orchestrator.ts, and lib/other.ts)",
    checked: false,
  };
  assert.deepEqual(askedFiles(unseen, "src/App.tsx", files), ["src/main/ipc/fastForward.ts", "src/main/scan/orchestrator.ts"]);
  assert.deepEqual(askedFiles({ ...unseen, evidence: "Not verified: the verifier gave no verdict" }, undefined, files), [], "only an unseen answer asks");
  assert.deepEqual(askedFiles({ verdict: "valid", evidence: "src/main/ipc/fastForward.ts:3", checked: true }, undefined, files), []);
});

test("the verifier reads an unchanged file a finding names by path, such as package.json", async () => {
  // From T-051 in repo-dashboard: "add postcss to package.json" went three rounds although package.json already listed it.
  const { askedFiles, relatedFiles } = await import("../src/nodes");
  const files = ["scripts/check-renderer-boundaries.mts"];
  const onDisk = new Set(["package.json", "scripts/check-renderer-boundaries.mts"]);
  const exists = (p: string) => onDisk.has(p);
  const finding = { file: "scripts/check-renderer-boundaries.mts", title: "Add postcss to devDependencies in package.json", rationale: "The script imports postcss.", suggestion: "Edit `package.json`." };
  assert.deepEqual(relatedFiles(finding, files, exists), ["package.json"]);
  assert.deepEqual(relatedFiles(finding, files), [], "without a checkout, changed files only");
  const unseen = { verdict: "valid" as const, evidence: "Not verified: the verifier couldn't see the code it rests on (`package.json` was not shown; ../secrets.txt and /etc/hosts.txt)", checked: false };
  assert.deepEqual(askedFiles(unseen, files[0], files, exists), ["package.json"]);
  assert.deepEqual(askedFiles(unseen, files[0], files, () => true), ["package.json"], "never a path outside the checkout");
});

test("verify takes a second look at an unseen finding with the files the verifier asked for", async () => {
  const { MockModelClient } = await import("@flows/core");
  const { verify } = await import("../src/nodes");
  const prompts: string[] = [];
  const model = new MockModelClient().register((req) => {
    prompts.push(req.user);
    return prompts.length === 1
      ? JSON.stringify({ verdicts: [{ id: 1, verdict: "unseen", evidence: "Whether a stale scan lands depends on src/b.ts, not shown." }] })
      : JSON.stringify({ verdicts: [{ id: 1, verdict: "invalid", evidence: "src/b.ts:4 drops scans that started before the update." }] });
  });
  const finding = { reviewer: "correctness", severity: "major", title: "Stale scan overwrites the update", rationale: "r", file: "src/a.ts", alsoRaisedBy: [] };
  const diff = "diff --git a/src/b.ts b/src/b.ts\n+++ b/src/b.ts\n+export const guard = true;\n";
  const context = { diff, files: ["src/a.ts", "src/b.ts"], skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: [], prior: [], conventions: [] };
  const out = await verify({ config: { models: { default: "m" }, conventions: [] }, model } as any)({ input: { diff, label: "t" }, merged: [finding], context } as any);
  assert.equal(prompts.length, 2);
  assert.ok(!prompts[0]!.includes("### src/b.ts"), "the first call didn't show src/b.ts");
  assert.ok(prompts[1]!.includes("### src/b.ts"), "the second call shows it");
  assert.equal(out.verified![0]!.verification.verdict, "invalid");
  assert.match(out.log![0]!.note!, /^2 calls \(1 a second look/);
});

test("minor findings go to verifierMinor, a sample also goes to the verifier, and each verdict records its model", async () => {
  const { MockModelClient } = await import("@flows/core");
  const { verify, sampledForShadow } = await import("../src/nodes/verify");
  const calls: { model: string; labels?: Record<string, string>; ids: number }[] = [];
  const model = new MockModelClient().register((req) => {
    const ids = (req.user.match(/### Finding \d+/g) ?? []).length;
    calls.push({ model: req.model, labels: req.labels, ids });
    const verdict = req.model === "cheap" ? "valid" : "invalid";
    return JSON.stringify({ verdicts: Array.from({ length: ids }, (_, i) => ({ id: i + 1, verdict, evidence: "src/a.ts:1 `x`", anchor: "ordinary" })) });
  });
  const f = (title: string, severity: string) => ({ reviewer: "docs", severity, title, rationale: "r", file: "src/a.ts", alsoRaisedBy: [] });
  const findings = [f("A blocking bug", "major"), f("Reword a comment", "minor"), f("Name who acts", "nit")];
  const diff = "diff --git a/src/a.ts b/src/a.ts\n+++ b/src/a.ts\n+x\n";
  const context = { diff, files: ["src/a.ts"], skipped: [], standards: [], adrs: [], allAdrs: [], newAdrs: [], prior: [], conventions: [] };
  const config = { models: { default: "m", verifier: "main", verifierMinor: "cheap" }, conventions: [], review: { verifierShadowRate: 1 } };
  const out = await verify({ config, model } as any)({ input: { diff, label: "t" }, merged: findings, context } as any);

  assert.deepEqual(calls.map((c) => [c.model, c.labels?.tier, c.labels?.shadow, c.ids]), [
    ["main", "major", undefined, 1],
    ["cheap", "minor", undefined, 2],
    ["main", "minor", "1", 2],
  ]);
  const v = out.verified!.map((x) => x.verification);
  assert.deepEqual(v.map((x) => [x.tier, x.model, x.verdict]), [["major", "mock:main", "invalid"], ["minor", "mock:cheap", "valid"], ["minor", "mock:cheap", "valid"]], "the minor model's verdict decides");
  assert.deepEqual(v[1]!.shadow, { model: "mock:main", verdict: "invalid", agrees: false });
  assert.match(out.log![0]!.note!, /; 2 minor on cheap; main also checked 2, agreed on 0$/);

  // The sample is stable: the same finding is in or out at a given rate, every time.
  assert.equal(sampledForShadow({ file: "a", title: "t" }, 0), false);
  assert.equal(sampledForShadow({ file: "a", title: "t" }, 1), true);
  const picked = Array.from({ length: 400 }, (_, i) => sampledForShadow({ file: "f", title: `finding ${i}` }, 0.25)).filter(Boolean).length;
  assert.ok(picked > 70 && picked < 130, `about a quarter picked, got ${picked}`);
});

test("fileText reads a cited file, and says so for a folder instead of throwing", async () => {
  const { fileText } = await import("../src/nodes/verify");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "flows-verify-"));
  try {
    mkdirSync(join(dir, "e2e"));
    writeFileSync(join(dir, "e2e", "a.spec.ts"), "test()\n");
    assert.equal(fileText(dir, "e2e/a.spec.ts"), "test()\n");
    assert.match(fileText(dir, "e2e"), /a folder, not a file/, "T-113's review stopped with EISDIR on a finding that cited e2e/");
    assert.match(fileText(dir, "missing.ts"), /not in the checkout/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reviewers see their ADRs in full and the rest by title", async () => {
  const { decisionsText } = await import("../src/reviewers");
  const { parseAdrText } = await import("@flows/core");
  const mk = (id: string, title: string) => parseAdrText(`# ${id}: ${title}\n\nDate: 2026-12-01\n\n## Status\nAccepted\n\n## Decision\n1. A rule.\n`, `/r/docs/flow/adr/${id.slice(4)}-x.md`);
  const [a, b] = [mk("ADR-0001", "Read-only git"), mk("ADR-0002", "No network")];
  const text = decisionsText([a], [a, b]);
  assert.match(text, /### ADR-0001: Read-only git[\s\S]*1\. A rule\./);
  assert.match(text, /Other decisions, by title only[\s\S]*- ADR-0002: No network$/);
  assert.doesNotMatch(text, /ADR-0002[\s\S]*A rule/, "the other ADR's clauses stay out");
  assert.equal(decisionsText([], []), "(none)");
});
