import { adrBrief, loadAdrs, loadPrompt, logEntry, modelFor, noul, parseJsonReply, render, type FlowDeps, type PlannedTask, type Risk } from "@flows/core";
import type { DeliveryState, DeliveryUpdate, ShapeQuestion, ShapeState } from "../state";
import { agentTools, commandsBrief } from "../agents/claude-code";
import { bullets, gate } from "./shared";

/** Question rounds `shapeTask` may take before it drafts the task with its own recommendations. */
export const SHAPE_ROUNDS = 2;
/** The judge's chance that a task has enough context, below which it is shaped. */
const ENOUGH_CONTEXT = 0.6;
const RISKS: readonly Risk[] = ["low", "medium", "high"];

/**
 * Judge. Does the task carry enough context to build without guessing? A
 * task with no acceptance criteria, such as one from `--describe`, never
 * does, and `--shape` skips the question. Most planned tasks do, so they
 * go straight to the plan and the judge's call costs nothing extra.
 *
 * Reads `task` and `forceShape`. Writes `shape.needed`.
 */
export const assessContext =
  (deps: FlowDeps) =>
  async (s: DeliveryState): Promise<DeliveryUpdate> => {
    // Shaping redrafts the task, and a shadow delivery exists to deliver its text as written. In repo-dashboard,
    // T-140's Given/When/Then shadow was shaped into an 8-criterion draft and failed a task nobody had written.
    if (s.shadow) return { shape: { ...emptyShape(), needed: false }, log: [logEntry("delivery.assessContext", { note: "shadow delivery: no shaping, so the task stays as written" })] };
    if (s.forceShape) return { shape: { ...emptyShape(), needed: true }, log: [logEntry("delivery.assessContext", { note: "shaping, as --shape asked" })] };
    if (!s.task.acceptanceCriteria.length) {
      return { shape: { ...emptyShape(), needed: true }, log: [logEntry("delivery.assessContext", { note: "shaping: the task has no acceptance criteria" })] };
    }
    const a = await deps.judge.ask(
      { task: s.task },
      {
        enough: noul(
          "Does this task give an engineer enough context to build it without guessing: what to change, where in the code, and how to tell it is done? Answer no when it names no files or behaviour, leaves a choice between behaviours open, or its criteria can't be checked from a diff and tests.",
        ),
      },
    );
    const needed = a.enough.p < ENOUGH_CONTEXT;
    return {
      ...(needed ? { shape: { ...emptyShape(), needed: true } } : {}),
      log: [logEntry("delivery.assessContext", { note: `${deps.judge.name}: enough context p=${a.enough.p.toFixed(2)}${needed ? ", shaping" : ""}` })],
    };
  };

const emptyShape = (): ShapeState => ({ needed: false, round: 0, answers: [], questions: [], findings: [], feasibility: "possible" });

type ShapeReply = {
  feasibility?: string;
  findings?: unknown;
  questions?: unknown;
  task?: { title?: string; description?: string; acceptanceCriteria?: unknown; outOfScope?: unknown; risk?: string; files?: unknown };
};

const strings = (v: unknown) => (Array.isArray(v) ? v.map(String).map((x) => x.trim()).filter(Boolean) : []);

/**
 * Generative, with read access to the repo. Researches the request, judges
 * whether it can be built, asks only what the repo can't answer, and drafts
 * the task assuming its recommended answers. `deps` here carries the repo
 * map and tools (see `withRepoMap`).
 *
 * Reads `task`, `shape`. Writes `shape`.
 */
export const researchTask =
  (deps: FlowDeps) =>
  async (s: DeliveryState): Promise<DeliveryUpdate> => {
    const shape = s.shape ?? { ...emptyShape(), needed: true };
    const round = shape.round + 1;
    const res = await deps.model.complete({
      tag: "delivery.shape",
      model: modelFor(deps.config, "planner"),
      json: true,
      system: "You are a senior engineer turning a request into a task that can be built and checked, after reading the code it touches.",
      user: render(loadPrompt("delivery/shape"), {
        request: `${s.task.title}${s.task.description ? `\n${s.task.description}` : ""}`,
        current: [
          s.task.acceptanceCriteria.length ? `Acceptance criteria:\n${bullets(s.task.acceptanceCriteria)}` : "No acceptance criteria yet.",
          s.task.outOfScope?.length ? `Out of scope:\n${bullets(s.task.outOfScope)}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
        answers: shape.answers.length ? shape.answers.map((a, i) => `Round ${i + 1}: ${a}`).join("\n") : "(none yet)",
        adrs: loadAdrs(deps.config, s.task.adrRefs.length ? s.task.adrRefs : undefined).map(adrBrief).join("\n\n") || "(none)",
        conventions: [...deps.config.conventions, ...deps.config.standards.map((x) => `standard: ${x.path}`)].join("\n") || "(none)",
        // In the portfolio pilot, a draft asked for a lint script that wasn't a check and failed on main; no change could meet it.
        agent_commands: [
          deps.config.delivery.checks.length ? `Checks: ${deps.config.delivery.checks.join(", ")}` : "Checks: none configured.",
          deps.config.delivery.agent === "claude-code" ? commandsBrief(agentTools(deps.config.delivery)) : "No coding agent runs commands for this task.",
        ].join("\n"),
        round: String(round),
      }),
    });
    const r = parseJsonReply<ShapeReply>(res.text, {});
    const questions: ShapeQuestion[] = Array.isArray(r.questions)
      ? r.questions.flatMap((q: any) => (q && typeof q.question === "string" ? [{ question: q.question, why: String(q.why ?? ""), recommended: String(q.recommended ?? "") }] : []))
      : [];
    const feasibility = r.feasibility === "prerequisite" || r.feasibility === "conflict" ? r.feasibility : "possible";
    const t = r.task ?? {};
    const draft: ShapeState["draft"] = {
      title: t.title?.trim() || s.task.title,
      description: t.description?.trim() || s.task.description,
      acceptanceCriteria: strings(t.acceptanceCriteria).length ? strings(t.acceptanceCriteria) : s.task.acceptanceCriteria,
      outOfScope: strings(t.outOfScope),
      risk: RISKS.includes(t.risk as Risk) ? (t.risk as Risk) : s.task.risk,
      files: strings(t.files),
    };
    return {
      shape: { ...shape, round, questions, feasibility, findings: strings(r.findings), draft },
      log: [
        logEntry("delivery.researchTask", {
          model: res.model,
          costUsd: res.costUsd,
          note: `round ${round}: ${feasibility}, ${questions.length} question(s), ${draft.acceptanceCriteria.length} criteria drafted`,
          details: questions.map((q) => q.question),
        }),
      ],
    };
  };

/**
 * Human gate, open when the research left questions or found a conflict,
 * within `SHAPE_ROUNDS`. answered sends your notes to the next research
 * round; proceed anyway takes the draft as it is, built on the recommended
 * answers; reject ends the run.
 *
 * Reads `task` and `shape`. Writes `shape.answers`, `shape.proceed` or `outcome`.
 */
export const clarifyTask = async (s: DeliveryState): Promise<DeliveryUpdate> => {
  const shape = s.shape!;
  const draft = shape.draft!;
  const d = gate({
    gate: "clarify-task",
    title: `Shape ${s.task.id}: ${shape.feasibility === "conflict" ? "the request conflicts with the code" : `${shape.questions.length} question(s)`} (round ${shape.round} of ${SHAPE_ROUNDS})`,
    summary: [
      `Feasibility: ${shape.feasibility}`,
      ...(shape.findings.length ? ["", "What the research found:", ...shape.findings.slice(0, 8).map((f) => `  - ${f}`)] : []),
      ...(shape.questions.length
        ? ["", "Questions (answer in your notes, by number):", ...shape.questions.flatMap((q, i) => [`  ${i + 1}. ${q.question}`, ...(q.why ? [`     Why: ${q.why}`] : []), `     Recommended: ${q.recommended}`])]
        : []),
      "",
      `Draft, assuming the recommended answers: ${draft.title} [${draft.risk}]`,
      ...draft.acceptanceCriteria.map((c) => `  - ${c}`),
      "",
      "answered sends your notes to another research round; proceed anyway takes the draft as it is.",
    ].join("\n"),
    options: ["answered", "proceed anyway", "reject"],
  });
  const log = [logEntry("delivery.clarifyTask", { note: d.decision })];
  if (d.decision === "reject") return { outcome: "rejected", log };
  if (d.decision === "proceed anyway" || !d.notes?.trim()) return { shape: { ...shape, proceed: true }, log };
  return { shape: { ...shape, answers: [...shape.answers, d.notes.trim()] }, log };
};

/**
 * Deterministic. The shaped task replaces the request: title, description,
 * criteria, scope and risk from the draft, never below the risk it came in
 * with. The id, dependencies, ADR references and issue link stay.
 *
 * Reads `task` and `shape.draft`. Writes `task` and `shape.applied`.
 */
export const applyShape = async (s: DeliveryState): Promise<DeliveryUpdate> => {
  const draft = s.shape!.draft!;
  const risk = RISKS[Math.max(RISKS.indexOf(s.task.risk), RISKS.indexOf(draft.risk))]!;
  const task: PlannedTask = {
    ...s.task,
    title: draft.title,
    ...(draft.description ? { description: draft.description } : {}),
    acceptanceCriteria: draft.acceptanceCriteria,
    ...(draft.outOfScope.length ? { outOfScope: draft.outOfScope } : {}),
    risk,
  };
  return {
    task,
    shape: { ...s.shape!, applied: true },
    log: [logEntry("delivery.applyShape", { note: `${task.acceptanceCriteria.length} criteria, ${risk} risk`, details: task.acceptanceCriteria })],
  };
};
