import { totalCost, type Anchor, type TriagedFinding } from "@flows/core";
import type { ReviewState, ReviewUpdate } from "../state";
import { conflictWith, isConflict, isInvalid } from "./decide";
import { rank } from "./shared";

/**
 * Deterministic. The one-screen Markdown digest for you: the verdict, a table
 * of kept findings with how sure the judge is of each severity, conflicts for you to decide, findings verification
 * dropped, and which node did what at what cost. The graph names this node
 * `writeReport`, because `report` is also a state key.
 *
 * Reads `findings`, `verdict`, `verdictReason` and `log`. Writes `report`.
 */
export const report = async (state: ReviewState): Promise<ReviewUpdate> => {
  const findings = state.findings ?? [];
  const kept = findings.filter((f) => f.kept).sort((a, b) => rank(b.judgedSeverity) - rank(a.judgedSeverity));
  const dropped = findings.length - kept.length;
  const icon = { pass: "✅", fix: "🔧", escalate: "🙋" }[state.verdict ?? "pass"];

  const rows = kept.map(
    (f) =>
      `| ${f.judgedSeverity}${f.category ? ` (${f.category})` : ""} | ${f.title} | ${f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "—"} | ${[f.reviewer, ...(f.alsoRaisedBy ?? [])].join(", ")} | ${certaintyCell(f)} |`,
  );

  const conflicts = findings.filter(isConflict);
  const invalid = findings.filter(isInvalid);
  const where = (f: TriagedFinding) => (f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "");

  const md = [
    `# Review — ${state.input.label}`,
    "",
    `**Verdict:** ${icon} ${state.verdict} — ${state.verdictReason}`,
    "",
    kept.length
      ? [
          "| Severity | Finding | Where | Raised by | Sure of severity |",
          "|---|---|---|---|---|",
          ...rows,
          "",
          "<sub>Sure of severity: how sure the judge is of the severity the finding's kind sets. Below 0.5, the finding also goes in triage-gaps.md. " +
            "Unverified: the verifier couldn't check it, so the judge's chance that it is real decided whether it stayed.</sub>",
        ].join("\n")
      : "_No findings worth your time._",
    "",
    dropped - conflicts.length - invalid.length > 0
      ? `<sub>${dropped - conflicts.length - invalid.length} low-value finding(s) filtered by the judge.</sub>`
      : "",
    "",
    "## Details",
    ...kept.map(
      (f) =>
        `### ${f.title}\n${f.rationale}${f.suggestion ? `\n\n**Suggestion:** ${f.suggestion}` : ""}` +
        (f.verification?.anchor === "none" ? "\n\n_Beyond the task: no criterion, ADR or standard asks for this, so it is minor at most._" : "") +
        verificationLine(f),
    ),
    "",
    ...(conflicts.length
      ? [
          "## Conflicts for you to decide",
          "These would undo a rule or an earlier round's change, so they didn't go to the agent.",
          "",
          ...conflicts.map((f) => `- **${f.title}**${where(f)} from ${f.reviewer}, against ${conflictWith(f)}. ${f.verification?.evidence ?? ""}`.trim()),
          "",
        ]
      : []),
    ...(invalid.length
      ? [
          "## Dropped by verification",
          ...invalid.map((f) => `- **${f.title}**${where(f)} from ${f.reviewer}: ${f.verification!.evidence}`),
          "",
        ]
      : []),
    "## Provenance",
    ...state.log.map((e) => `- \`${e.node}\`${e.model ? ` (${e.model})` : ""}${e.note ? ` — ${e.note}` : ""}`),
    `- total model cost: $${totalCost(state.log).toFixed(4)}`,
  ].join("\n");

  return { report: md };
};

/** What anchors each kind of finding, as the report names it. */
const ANCHOR_TEXT: Record<Anchor, string> = {
  criterion: "an acceptance criterion",
  rule: "an ADR clause or standard",
  regression: "a regression",
  ordinary: "a failure in ordinary use",
  none: "nothing in the task",
};

/**
 * The verifier's answer under a kept finding: why it went unchecked, or what
 * anchors it and the evidence. Neither was recorded before, so a run's
 * report couldn't show why an unverified finding forced a round.
 */
export function verificationLine(f: TriagedFinding): string {
  const v = f.verification;
  if (!v) return "";
  if (!v.checked) return `\n\n_${v.evidence}._`.replace(/\.\._$/, "._");
  const anchor = v.anchor ? `, anchored by ${ANCHOR_TEXT[v.anchor]}` : ", no anchor given";
  return v.evidence ? `\n\n_Verified${anchor}: ${v.evidence}_` : `\n\n_Verified${anchor}._`;
}

/**
 * The report's certainty cell. Every finding the verifier upheld has
 * confidence 1, so that column said nothing; how sure the judge is of the
 * severity does vary. A finding nobody verified also shows the judge's
 * chance that it is real.
 */
export function certaintyCell(f: TriagedFinding): string {
  const sure = f.severityCertainty === undefined ? "—" : f.severityCertainty.toFixed(2);
  return f.verification && !f.verification.checked ? `${sure}, unverified (real ${f.confidence.toFixed(2)})` : sure;
}
