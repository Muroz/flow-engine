/**
 * Drives a checkpointed graph to the end, pausing at each human gate.
 *
 *   stream → graph hits interrupt(GateRequest) → we ask you → Command({ resume })
 *          → graph resumes at that node → … → END
 *
 * Every gate also offers two choices of the driver's own:
 *   back   re-opens the previous gate by forking the run from that gate's
 *          checkpoint, so everything after it runs again
 *   pause  stops here; `flows resume <run id>` picks the gate up again
 *
 * The CLI is one front end. Any other (a web page, a chat bot) needs only the
 * same loop over the same checkpoints.
 */
import { stdin, stdout } from "node:process";
import { createInterface, type Interface } from "node:readline";
import type { GateDecision, GateRequest, LogEntry } from "@flows/core";
import { Command } from "@langchain/langgraph";

type RunConfig = { configurable?: Record<string, unknown> };

type Snapshot = {
  values: unknown;
  next: readonly string[];
  config: RunConfig;
  tasks: readonly { interrupts?: readonly { value?: unknown }[] }[];
};

/** The parts of a compiled LangGraph graph the driver uses. Loose types, so any graph's state fits. */
type Checkpointed = {
  stream(input: any, config: any): Promise<AsyncIterable<any>>;
  getState(config: any): Promise<Snapshot>;
  updateState(config: any, values: any): Promise<any>;
};

/** Reads one answer at a time. Tests pass a scripted one. */
/** `ask` resolves undefined once input has ended, such as a pipe that ran dry. */
export type Prompter = { ask(question: string): Promise<string | undefined>; close(): void };

export type DriveOptions = {
  yes: boolean;
  /** Checkpoints of earlier gates, oldest first, saved when a run pauses. */
  gateStack?: RunConfig[];
  prompter?: Prompter;
  /** Where progress and gates are printed. */
  print?: (line: string) => void;
  /** Answers every gate without asking, such as a shadow delivery's fixed answers, or `onceThenPause`. Wins over `yes`. */
  answer?: (request: GateRequest) => GateDecision;
};

export type DriveResult<S> =
  | { status: "done"; values: S }
  | { status: "paused"; gate: GateRequest; gateStack: RunConfig[]; spentUsd: number };

/** Navigation choices the driver adds to every gate. */
export const BACK = "back";
export const PAUSE = "pause";
/** Choices that throw work away ask for confirmation first. */
const CONFIRM = new Set(["discard", "reject", "abort"]);
/** Choices that mean nothing without notes. */
const NEEDS_NOTES = new Set(["revise", "adjust", "resolve"]);

/**
 * Runs `input` on thread `threadId`, or, when `input` is undefined, picks up
 * the gate the thread is already waiting at.
 */
export async function drive<S>(graph: Checkpointed, input: unknown, threadId: string, opts: DriveOptions): Promise<DriveResult<S>> {
  const thread: RunConfig = { configurable: { thread_id: threadId } };
  const print = opts.print ?? ((line: string) => console.log(line));
  const prompter = opts.prompter ?? (opts.yes || opts.answer ? undefined : terminalPrompter());
  const gateStack = [...(opts.gateStack ?? [])];

  let next: unknown = input;
  let from: RunConfig = thread;
  if (next === undefined) {
    // Resuming. A run that stopped between gates, for example after a crash, carries on from its last checkpoint.
    const snapshot = await graph.getState(thread);
    if (!snapshot.tasks.some((t) => t.interrupts?.length) && snapshot.next.length) next = null;
  }
  try {
    for (;;) {
      if (next !== undefined) await runWithProgress(graph, next, from, print);
      const snapshot = await graph.getState(thread);
      const request = snapshot.tasks.flatMap((t) => t.interrupts ?? [])[0]?.value as GateRequest | undefined;
      if (!request) return { status: "done", values: snapshot.values as S };
      const spent = ((snapshot.values as { log?: LogEntry[] }).log ?? []).reduce((sum, e) => sum + (e.costUsd ?? 0), 0);
      print(`\n  spent so far: $${spent.toFixed(2)}`);

      const choices = [...request.options, ...(gateStack.length ? [BACK] : []), PAUSE];
      showGate(request, choices, print);
      const decision = opts.answer ? scripted(request, opts.answer, print) : opts.yes ? autoPick(request, print) : await choose(choices, prompter!, print);

      if (decision.decision === PAUSE) return { status: "paused", gate: request, gateStack, spentUsd: spent };
      if (decision.decision === BACK) {
        // A fork from the earlier gate's checkpoint, without the answer you gave there.
        from = await graph.updateState(gateStack.pop()!, {});
        next = null;
        continue;
      }
      gateStack.push(snapshot.config);
      next = new Command({ resume: decision });
      from = thread;
    }
  } finally {
    prompter?.close();
  }
}

/**
 * Streams a graph run and prints one line per finished step, with its
 * details, plus live lines a step sends while it works (such as each tool the
 * coding agent uses). Steps inside a subgraph print indented. Returns the
 * last full state the run reached.
 */
export async function runWithProgress(
  graph: Pick<Checkpointed, "stream">,
  input: unknown,
  config: RunConfig,
  print: (line: string) => void,
): Promise<unknown> {
  const ticker = workingTicker();
  let last = Date.now();
  let values: unknown;
  try {
    const stream = await graph.stream(input, { ...config, streamMode: ["updates", "custom", "values"], subgraphs: true });
    for await (const [namespace, mode, chunk] of stream as AsyncIterable<[string[], string, any]>) {
      if (mode === "values") {
        if (!namespace.length) values = chunk;
        continue;
      }
      ticker.clear();
      if (mode === "custom") {
        if (chunk?.line) print(chunk.line);
        continue;
      }
      const indent = "  ".repeat(namespace.length);
      for (const [node, value] of Object.entries(chunk ?? {})) {
        if (node === "__interrupt__") continue;
        const log = ((value as { log?: LogEntry[] } | null)?.log ?? []).at(-1);
        print(indent + progressLine(node, log, (Date.now() - last) / 1000));
        for (const detail of limit(log?.details ?? [], 10)) print(`${indent}      ${detail}`);
        last = Date.now();
      }
    }
  } finally {
    ticker.stop();
  }
  return values;
}

export function progressLine(node: string, log: LogEntry | undefined, seconds: number): string {
  const cost = log?.costUsd ? `  $${log.costUsd.toFixed(4)}` : "";
  const note = log?.note ? `  ${log.note}` : "";
  return `  ✓ ${(log?.node ?? node).padEnd(28)} ${seconds.toFixed(1).padStart(5)}s${cost}${note}`;
}

const limit = (xs: string[], n: number) => (xs.length > n ? [...xs.slice(0, n), `… and ${xs.length - n} more`] : xs);

/** On a terminal, a line that counts seconds while a node runs, so a slow model call never looks frozen. */
function workingTicker() {
  if (!stdout.isTTY) return { clear() {}, stop() {} };
  let started = Date.now();
  const draw = () => stdout.write(`\r  … working (${Math.round((Date.now() - started) / 1000)}s)`);
  const timer = setInterval(draw, 1000);
  return {
    clear() {
      stdout.write("\r\x1b[K");
      started = Date.now();
    },
    stop() {
      clearInterval(timer);
      stdout.write("\r\x1b[K");
    },
  };
}

function showGate(req: GateRequest, choices: string[], print: (line: string) => void) {
  print(`\n┏━ 🙋 ${req.title}  [${req.gate}]`);
  for (const line of req.summary.split("\n")) print(`┃ ${line}`);
  if (req.detailPath) print(`┃ full text: ${req.detailPath}`);
  print(`┗━ ${choices.map((c, i) => `${i + 1}) ${c}`).join("  ")}`);
}

/**
 * Answers the first gate with `decision` and pauses at the next, as
 * `flows resume --answer` does for a front end. A choice the gate doesn't
 * offer pauses instead, and `rejected` says why.
 */
export function onceThenPause(decision: GateDecision): { answer: (r: GateRequest) => GateDecision; rejected: () => string | undefined } {
  let used = false;
  let rejected: string | undefined;
  return {
    answer(r) {
      if (used) return { decision: PAUSE };
      used = true;
      if (!r.options.includes(decision.decision)) {
        rejected = `${decision.decision} isn't a choice at ${r.gate}; it offers ${r.options.join(", ")}`;
        return { decision: PAUSE };
      }
      return decision;
    },
    rejected: () => rejected,
  };
}

function scripted(req: GateRequest, answer: (r: GateRequest) => GateDecision, print: (line: string) => void): GateDecision {
  const d = answer(req);
  print(`   → ${d.decision}${d.notes ? `: ${d.notes}` : ""}`);
  return d;
}

function autoPick(req: GateRequest, print: (line: string) => void): GateDecision {
  print(`   → auto: ${req.options[0]}`);
  return { decision: req.options[0]! };
}

/**
 * Asks until the answer names a choice or its number. An empty line never
 * counts as an answer. When input ends before the answer is whole, the gate
 * pauses, so the run can be resumed; only optional notes may be left out.
 */
export async function choose(choices: string[], prompter: Prompter, print: (line: string) => void): Promise<GateDecision> {
  const ended = (): GateDecision => {
    print(`\n   no more input: pausing at this gate`);
    return { decision: PAUSE };
  };
  for (;;) {
    const line = await prompter.ask("   choice: ");
    if (line === undefined) return ended();
    const answer = line.trim();
    const byNumber = /^\d+$/.test(answer) ? choices[Number(answer) - 1] : undefined;
    const decision = byNumber ?? choices.find((c) => c.toLowerCase() === answer.toLowerCase());
    if (!decision) {
      print(`   type one of: ${choices.join(", ")}, or its number`);
      continue;
    }
    if (decision === BACK || decision === PAUSE) return { decision };

    if (CONFIRM.has(decision)) {
      const reply = await prompter.ask(`   ${decision} throws this work away. Are you sure? [y/N] `);
      if (reply === undefined) return ended();
      const sure = reply.trim().toLowerCase();
      if (sure !== "y" && sure !== "yes") continue;
    }

    const needed = NEEDS_NOTES.has(decision);
    let given = await prompter.ask(needed ? "   notes: " : "   notes (optional): ");
    while (needed && !given?.trim()) {
      if (given === undefined) return ended();
      given = await prompter.ask(`   ${decision} needs notes. notes: `);
    }
    const notes = given?.trim() ?? "";
    return { decision, notes: notes || undefined };
  }
}

/**
 * One readline for the whole run. Lines are queued as they arrive, so piped
 * answers aren't lost between questions.
 */
function terminalPrompter(): Prompter {
  let rl: Interface | undefined;
  const queued: string[] = [];
  const waiting: ((line: string | undefined) => void)[] = [];
  let closed = false;
  const open = () => {
    if (rl) return;
    rl = createInterface({ input: stdin, output: stdout, terminal: stdin.isTTY });
    rl.on("line", (line) => (waiting.length ? waiting.shift()!(line) : queued.push(line)));
    rl.on("close", () => {
      closed = true;
      while (waiting.length) waiting.shift()!(undefined);
    });
  };
  return {
    ask(question) {
      open();
      stdout.write(question);
      if (queued.length) return Promise.resolve(queued.shift()!);
      if (closed) return Promise.resolve(undefined);
      return new Promise((resolve) => waiting.push(resolve));
    },
    close() {
      rl?.close();
    },
  };
}
