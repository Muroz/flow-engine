#!/usr/bin/env node
// Reads `flows report --json` on stdin and prints the numbers a project
// report needs, so the report states counted figures rather than estimates.
// Usage: pnpm -s flows report --repo <dir> --since 0 --json | node aggregate.mjs [--top 5]

const top = Number(process.argv[process.argv.indexOf("--top") + 1]) || 5;
let input = "";
process.stdin.on("data", (d) => (input += d)).on("end", () => {
  const { deliveries = [], planning = [] } = JSON.parse(input);
  console.log(report(deliveries, planning));
});

const money = (n) => `$${n.toFixed(2)}`;
const pct = (a, b) => `${b ? Math.round((a / b) * 100) : 0}%`;
const count = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const sum = (xs, f) => xs.reduce((a, x) => a + (f(x) ?? 0), 0);
const allTokens = (t) => (t ? t.input + t.output + t.cacheRead + t.cacheWrite : 0);
const dayOf = (runId) => runId.slice(0, 10);
const stageNames = ["plan", "agent", "reviewers", "verifier", "walkthrough", "other"];

function report(rows, planning) {
  const out = [];
  const tasks = new Map();
  for (const r of rows) tasks.set(r.task, [...(tasks.get(r.task) ?? []), r]);
  const merged = rows.filter((r) => r.outcome === "merged");
  const deliveryCost = sum(rows, (r) => r.costUsd);
  const planningCost = sum(planning, (p) => p.costUsd);
  const extra = sum(rows, (r) => r.extraUsd);
  const tokens = sum(rows, (r) => allTokens(r.tokens)) + sum(planning, (p) => allTokens(p.tokens));
  const partial = rows.filter((r) => r.tokens && !r.tokensComplete).length;
  const noTokens = rows.filter((r) => !r.tokens).length;
  const rounds = sum(rows, (r) => r.rounds);
  const dist = { 1: 0, 2: 0, "3+": 0 };
  for (const r of merged) dist[r.rounds >= 3 ? "3+" : r.rounds <= 1 ? 1 : 2]++;

  out.push("## Totals");
  out.push(`- Delivery runs: ${rows.length} for ${tasks.size} tasks; ${merged.length} merged; ${[...tasks.values()].filter((rs) => rs.length > 1).length} task(s) needed more than one run (${[...tasks].filter(([, rs]) => rs.length > 1).map(([t, rs]) => `${t} x${rs.length}`).join(", ") || "none"}).`);
  out.push(`- Cost: ${money(deliveryCost + planningCost)} in all: deliveries ${money(deliveryCost)}, planning and amends ${money(planningCost)} over ${planning.length} run(s).`);
  out.push(`- Loops: ${rounds} rounds, ${(rounds / (rows.length || 1)).toFixed(2)} per run; ${money(extra)} (${pct(extra, deliveryCost)}) of delivery cost was spent after round 1.`);
  out.push(`- Merged tasks by rounds: 1 round ${dist[1]}, 2 rounds ${dist[2]}, 3 or more ${dist["3+"]}.`);
  out.push(`- Escalations: ${sum(rows, (r) => r.escalations)}; blocking findings sent more than once: ${sum(rows, (r) => r.repeated.length)}; findings the verifier couldn't check: ${sum(rows, (r) => r.unchecked)}.`);
  out.push(`- Tokens: ${count(tokens)} recorded.${partial ? ` ${partial} run(s) have the agent's tokens only (before usage logging).` : ""}${noTokens ? ` ${noTokens} run(s) have none.` : ""}`);

  out.push("", "## Where the money went");
  const stages = Object.fromEntries(stageNames.map((k) => [k, sum(rows, (r) => r.stages?.[k])]));
  out.push(stageNames.filter((k) => stages[k]).map((k) => `- ${k}: ${money(stages[k])} (${pct(stages[k], deliveryCost)})`).join("\n"));
  const planNodes = {};
  for (const p of planning) for (const [n, c] of Object.entries(p.byNode)) planNodes[n] = (planNodes[n] ?? 0) + c;
  const topPlan = Object.entries(planNodes).sort((a, b) => b[1] - a[1]).slice(0, 4);
  if (topPlan.length) out.push(`- Planning, biggest nodes: ${topPlan.map(([n, c]) => `${n} ${money(c)}`).join(", ")}.`);

  out.push("", `## Heaviest ${top} tasks`);
  const byTask = [...tasks].map(([task, rs]) => ({ task, rs, cost: sum(rs, (r) => r.costUsd), rounds: sum(rs, (r) => r.rounds), extra: sum(rs, (r) => r.extraUsd) }));
  for (const t of byTask.sort((a, b) => b.cost - a.cost).slice(0, top)) {
    const last = t.rs.at(-1);
    const split = stageNames.filter((k) => last.stages?.[k] > 0.05).map((k) => `${k} ${money(sum(t.rs, (r) => r.stages?.[k]))}`).join(", ");
    const sent = t.rs.flatMap((r) => r.blockingPerRound.flat());
    out.push(`- ${t.task}: ${money(t.cost)}, ${t.rounds} round(s) over ${t.rs.length} run(s), ${money(t.extra)} after round 1. ${split}.`);
    for (const s of sent.slice(0, 4)) out.push(`  - ${s}`);
    if (t.rs.some((r) => r.repeated.length)) out.push(`  - sent more than once: ${t.rs.flatMap((r) => r.repeated).join("; ")}`);
  }

  out.push("", "## By day");
  const days = new Map();
  for (const r of rows) days.set(dayOf(r.runId), [...(days.get(dayOf(r.runId)) ?? []), r]);
  for (const [day, rs] of days) {
    const cost = sum(rs, (r) => r.costUsd);
    out.push(`- ${day}: ${rs.length} run(s), ${money(cost)}, ${money(cost / rs.length)} per run, ${(sum(rs, (r) => r.rounds) / rs.length).toFixed(2)} rounds per run, ${pct(sum(rs, (r) => r.extraUsd), cost)} after round 1, ${sum(rs, (r) => r.escalations)} escalation(s)`);
  }

  out.push("", "## Blocking findings");
  const sent = rows.flatMap((r) => r.blockingPerRound.flat());
  const sev = (s) => s.match(/^\[(\w+)\]/)?.[1] ?? "?";
  out.push(`- ${sent.length} sent back: ${["blocker", "major"].map((k) => `${sent.filter((s) => sev(s) === k).length} ${k}`).join(", ")}.`);
  const files = {};
  for (const s of sent) {
    const f = s.match(/\(([^)]+)\)$/)?.[1];
    if (f) files[f] = (files[f] ?? 0) + 1;
  }
  const hot = Object.entries(files).sort((a, b) => b[1] - a[1]).slice(0, 6);
  if (hot.length) out.push(`- Files cited most: ${hot.map(([f, n]) => `${f} (${n})`).join(", ")}.`);
  const verify = rows.flatMap((r) => r.verify ?? []);
  if (verify.length) {
    const reviewers = {};
    for (const v of verify.filter((v) => v.kept)) reviewers[v.reviewer ?? "?"] = (reviewers[v.reviewer ?? "?"] ?? 0) + 1;
    out.push(`- Kept findings by reviewer (runs with verify.jsonl): ${Object.entries(reviewers).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ")}.`);
  }

  out.push("", "## Verifier models");
  const groups = new Map();
  for (const v of verify) {
    const k = `${v.model ?? "?"} (${v.tier ?? "?"})`;
    groups.set(k, [...(groups.get(k) ?? []), v]);
  }
  if (!groups.size) out.push("- No verify.jsonl yet: runs before per-finding logging.");
  for (const [k, vs] of groups) {
    const by = (x) => vs.filter((v) => v.verdict === x).length;
    const sh = vs.filter((v) => v.shadow);
    out.push(`- ${k}: ${vs.length} finding(s), ${by("valid")} valid, ${by("invalid")} invalid, ${by("conflict")} conflict, ${by("unchecked")} unchecked${sh.length ? `; main verifier agreed on ${sh.filter((v) => v.shadow.agrees).length} of ${sh.length} sampled (${pct(sh.filter((v) => v.shadow.agrees).length, sh.length)})` : ""}`);
    const disagreements = sh.filter((v) => !v.shadow.agrees).slice(0, 5);
    for (const v of disagreements) out.push(`  - disagreed: "${v.title}": ${v.model} said ${v.verdict}, ${v.shadow.model} said ${v.shadow.verdict}`);
  }
  return out.join("\n");
}
