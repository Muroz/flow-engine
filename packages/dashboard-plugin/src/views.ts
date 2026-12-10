/**
 * The repo dashboard's views of a flow-engine project, as protocol version 1
 * primitives. Pure functions of what the engine reports, so they can be
 * tested without a repo; `plugin.ts` gathers the data.
 */
import type { TaskBoard, TaskState } from "@flows/delivery";
import type { RunSummary } from "@flows/cli/src/runs";
import type { RunRow } from "@flows/cli/src/report";
import type { ExperimentSummary } from "@flows/cli/src/experiment";
import type { Finding } from "@flows/delivery";

export type Tone = "neutral" | "accent" | "success" | "warning" | "error";
export type Primitive =
  | { type: "badge"; label: string; tone: Tone }
  | { type: "stats"; title?: string; items: { label: string; value: string | number }[] }
  | { type: "list"; title?: string; groups: { title?: string; items: { title: string; tone?: Tone; detail?: string; meta?: string }[] }[] }
  | { type: "table"; title?: string; columns: string[]; rows: (string | number)[][] }
  | { type: "code"; title?: string; text: string; language?: string };
export type Action = { label: string; target: { page: string } | { run: string } };
export type Status = { protocolVersion: 1; primitives: Primitive[]; actions?: Action[]; openDecisions?: { jobId: string; decision: unknown }[] };

/** What each gate is called on a badge. */
const GATE_NAMES: Record<string, string> = {
  "approve-plan": "the plan gate",
  "approve-merge": "the merge gate",
  escalate: "an escalation",
  "clarify-task": "shaping questions",
};
export const gateName = (gate: string) => GATE_NAMES[gate] ?? gate.replace(/-/g, " ");

const BADGE_MAX = 80;
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A run's subject: its task, or what kind of run it is. */
const subject = (r: RunSummary) => r.task ?? (r.command !== "plan" ? r.command : r.runId.endsWith("-amend") ? "Amend" : "Plan");

/**
 * The card's badge: a run waiting for you first, then one running, then
 * tasks in review, then what's ready, and all done last.
 */
export function cardStatus(board: Pick<TaskBoard, "counts">, runs: RunSummary[]): Status {
  const waiting = runs.filter((r) => r.state === "paused");
  const running = runs.filter((r) => r.state === "running");
  const c = board.counts;
  const open = c.ready + c.waiting + c.running + c["in-review"];
  const badge: Primitive =
    waiting.length
      ? { type: "badge", tone: "warning", label: `${subject(waiting[0]!)} waits at ${gateName(waiting[0]!.gate?.gate ?? "a gate")}${waiting.length > 1 ? ` (+${waiting.length - 1})` : ""}` }
      : running.length
        ? { type: "badge", tone: "accent", label: `${subject(running[0]!)} running${running.length > 1 ? ` (+${running.length - 1})` : ""}` }
        : c["in-review"]
          ? { type: "badge", tone: "accent", label: `${c["in-review"]} in review${c.ready ? `, ${c.ready} ready` : ""}` }
          : c.ready
            ? { type: "badge", tone: "neutral", label: `${c.ready} ready${c.waiting ? `, ${c.waiting} waiting` : ""}` }
            : open
              ? { type: "badge", tone: "neutral", label: `${c.waiting} waiting on dependencies` }
              : c.done
                ? { type: "badge", tone: "success", label: `All ${c.done} tasks done` }
                : { type: "badge", tone: "neutral", label: "No tasks yet" };
  return {
    protocolVersion: 1,
    primitives: [{ ...badge, label: cut(badge.label, BADGE_MAX) }],
    actions: [
      { label: "Open", target: { page: "flow-repo" } },
      { label: "Deliver a task", target: { run: "deliver" } },
    ],
  };
}

const STATE_GROUPS: { state: TaskState; title: string }[] = [
  { state: "running", title: "Running" },
  { state: "in-review", title: "In review" },
  { state: "ready", title: "Ready" },
  { state: "waiting", title: "Waiting on dependencies" },
];

const money = (n: number) => `$${n.toFixed(2)}`;
const pct = (n: number) => `${Math.round(n * 100)}%`;

/** How long ago an ISO time was, such as "3h ago". */
export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  return s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129_600 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86_400)} days ago`;
}

export type RepoData = {
  board: TaskBoard;
  runs: RunSummary[];
  deliveries: RunRow[];
  experiment?: ExperimentSummary;
  findings: Finding[];
  repoArg: string;
  now?: number;
  /** False for a repo with no `.flows.yaml`, whose page offers Set up flows in place of the jobs. */
  setUp?: boolean;
};

/** The card of a repo with no `.flows.yaml`: the engine can't plan or deliver there yet. */
export function notSetUpCard(): Status {
  return {
    protocolVersion: 1,
    primitives: [{ type: "badge", tone: "neutral", label: "Flows not set up" }],
    actions: [
      { label: "Open", target: { page: "flow-repo" } },
      { label: "Set up flows", target: { run: "setup" } },
    ],
  };
}

/** The repo page: what waits for you, the tasks, recent deliveries, the style experiment and what the doctor found. */
export function repoStatus(d: RepoData): Status {
  const p: Primitive[] = [];
  const c = d.board.counts;
  p.push({
    type: "stats",
    items: [
      { label: "Done", value: c.done },
      { label: "Ready", value: c.ready },
      { label: "Waiting", value: c.waiting },
      { label: "Running", value: c.running },
      { label: "In review", value: c["in-review"] },
      { label: "Open runs", value: d.runs.length },
    ],
  });

  if (d.runs.length) {
    p.push({
      type: "list",
      title: "Runs",
      groups: [
        {
          items: d.runs.map((r) => ({
            title: r.state === "paused" ? `${subject(r)}: ${r.gate?.title ?? `waits at ${gateName(r.gate?.gate ?? "a gate")}`}` : `${subject(r)}: ${r.state === "running" ? "running" : "stopped between gates"}`,
            tone: r.state === "paused" ? ("warning" as const) : r.state === "running" ? ("accent" as const) : ("error" as const),
            ...(r.gate?.summary ? { detail: cut(r.gate.summary, 1200) } : {}),
            meta: [r.runId, r.spentUsd !== undefined ? money(r.spentUsd) : "", ago(r.updatedAt, d.now)].filter(Boolean).join(" · "),
          })),
        },
      ],
    });
    // Runs started in the terminal are answered there; the dashboard answers the jobs it started.
    p.push({ type: "code", title: "Pick a run up in the terminal", language: "sh", text: d.runs.map((r) => `flows resume ${r.runId}`).join("\n") });
  }

  const groups = STATE_GROUPS.map((g) => ({
    title: g.title,
    items: d.board.tasks
      .filter((t) => t.state === g.state)
      .slice(0, 40)
      .map((t) => ({
        title: `${t.id}: ${t.title}`,
        tone: (g.state === "ready" ? "accent" : g.state === "waiting" ? "neutral" : "warning") as Tone,
        ...(t.pullRequest ? { detail: t.pullRequest } : t.dependsOn.length && g.state === "waiting" ? { detail: `After ${t.dependsOn.join(", ")}` } : t.issue ? { detail: t.issue.url } : {}),
        meta: `${t.risk} risk`,
      })),
  })).filter((g) => g.items.length);
  if (groups.length) p.push({ type: "list", title: "Open tasks", groups });
  if (d.board.pathGaps.length) p.push({ type: "list", title: "Paths that don't fit the repo", groups: [{ items: d.board.pathGaps.map((g) => ({ title: g, tone: "warning" as const })) }] });

  if (d.deliveries.length) {
    p.push({
      type: "table",
      title: "Recent deliveries",
      columns: ["Task", "Outcome", "Rounds", "Cost", "After round 1"],
      rows: [...d.deliveries].reverse().map((r) => [r.task, r.outcome, r.rounds, money(r.costUsd), money(r.extraUsd)]),
    });
  }

  if (d.experiment && d.experiment.styles.some((s) => s.tasks > 0)) {
    const e = d.experiment;
    p.push({
      type: "table",
      title: `Style experiment: ${e.complete.length} of ${e.minTasks} tasks${e.leader ? `, ${e.leader.style} leads` : ""}`,
      columns: ["Style", "Tasks", "Passed", "Rounds", "Cost", "Minutes", "Quality"],
      rows: e.styles.map((s) => [s.style, s.tasks, pct(s.passRate), s.rounds.toFixed(1), money(s.costUsd), Math.round(s.minutes), s.quality !== undefined ? `${s.quality.toFixed(1)}/25` : "-"]),
    });
  }

  const shown = d.findings.filter((f) => f.cost !== "info");
  if (shown.length) {
    p.push({
      type: "list",
      title: "Doctor",
      groups: [{ items: shown.map((f) => ({ title: f.message, tone: f.cost === "blocks" ? ("error" as const) : ("warning" as const), ...(f.fix ? { detail: f.fix } : {}), meta: f.id })) }],
    });
  }
  return {
    protocolVersion: 1,
    primitives: p,
    actions: d.setUp === false
      ? [
          { label: "Set up flows", target: { run: "setup" } },
          { label: "Run doctor fixes", target: { run: "doctor" } },
        ]
      : [
          { label: "Deliver a task", target: { run: "deliver" } },
          // A status holds two actions at most, so Run the checks is a choice inside Run doctor fixes.
          { label: "Run doctor fixes", target: { run: "doctor" } },
        ],
  };
}
