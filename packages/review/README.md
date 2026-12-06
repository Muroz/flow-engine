# @flows/review

The review flow reads a diff and returns a verdict (`pass`, `fix` or `escalate`) and a one-screen Markdown report. You can run it on its own with `flows review`, and the delivery flow runs it as a subgraph after every attempt whose checks pass.

## How a review works

1. **Gather context.** `loadContext` reads the diff, the task and its acceptance criteria when there is one, the project's ADRs, its conventions and its standards files. It leaves generated files out.
2. **Specialists review.** Up to six reviewer models read the diff in parallel, each from one angle: does it meet the task (`spec`), is it correct, is it secure, is it tested, does it follow the architecture and are its docs clear. Each sees only the context its job needs. Each returns findings: a problem, where it is, how severe it is and why.
3. **Merge duplicates.** `aggregate` turns findings from different reviewers about the same lines into one finding.
4. **Verify.** A second model checks each finding against the whole file, the ADRs, the standards and what earlier rounds asked for. It throws out findings it can show are wrong, and flags ones that would break a rule or undo an earlier fix.
5. **Triage.** A judge names the kind of problem each remaining finding describes, and the project's triage table sets its severity. See [Severity](#severity).
6. **Decide.** Plain code, not a model, turns the findings into a verdict: `escalate` when a person must decide, `fix` when something major is left, and `pass` otherwise. See [Verdict rules](#verdict-rules).
7. **Report.** `writeReport` writes the verdict, the findings that matter and each step's model and cost.

In delivery, each kept finding goes back to the coding agent as a note, and an `escalate` stops the loop and asks you.

## Graph

```
START → loadContext ─┬─► reviewer(spec)         ─┐
                     ├─► reviewer(correctness)  ─┤
                     ├─► reviewer(security)     ─┤
                     ├─► reviewer(tests)        ─┼─► aggregate → verify → triage → decide → writeReport → END
                     ├─► reviewer(architecture) ─┤
                     ├─► reviewer(docs)         ─┤
                     └─(no specialist applies)───┘
```

| Node | Kind | Reads | Writes |
|---|---|---|---|
| `loadContext` | Deterministic | `input` | `context` |
| `reviewer` | Generative | `currentReviewer`, `context` | `rawFindings` |
| `aggregate` | Deterministic | `rawFindings` | `merged` |
| `verify` | Generative | `merged`, `context`, `input.workdir` | `verified` |
| `triage` | Judge | `verified`, `input.diff`, `input.task` | `findings` |
| `decide` | Deterministic | `findings` | `verdict`, `verdictReason` |
| `writeReport` | Deterministic | `input.label`, `findings`, `verdict`, `verdictReason`, `log` | `report` |

Every node also appends one entry to `log`: the node's name and a one-line note, plus its model and cost when it called one. The CLI prints these as progress lines, and the report lists them under "Provenance".

### Routing

The flow has one conditional edge. After `loadContext`, `fanOut` in `src/graph.ts` calls `activeReviewers` and sends one `reviewer` branch per specialist that applies to this diff, through LangGraph's `Send`. The branches run in parallel, and the `rawFindings` reducer joins their findings. When no specialist applies, `fanOut` goes straight to `aggregate`. Every other edge is static, and the flow never loops: delivery decides what to do with the verdict.

### State

`ReviewState` in `src/state.ts` holds the plain types, and `ReviewAnnotation` in `src/graph.ts` mirrors it. `rawFindings` and `log` use a concatenating reducer, so parallel branches add to them instead of overwriting each other.

The caller passes `input`, a `ReviewInput`:

| Field | What it holds | Who sets it |
|---|---|---|
| `diff` | The unified diff to review. | Always. |
| `label` | A name for the report, such as `T-014 round 2`. | Always. |
| `task` | The planned task, with its acceptance criteria, ADRs and out-of-scope list. | `flows review --task`, and delivery. |
| `prior` | Findings from earlier rounds of the same task, and what happened to each. | Delivery, from the second round. |
| `delta` | What changed since the last reviewed round. | Delivery, from the second round, when the task has a worktree. |
| `workdir` | The checkout the diff came from, with the diff applied. | Delivery, when the task has a worktree. |

## Nodes

### loadContext

**Receives:** `input`, plus `review.ignore`, `review.laterRounds`, `conventions` and `standards` from `.flows.yaml`, and the ADRs under `docs/flow/adr/` in the artifacts folder.

**How it works:**

1. It leaves generated files out of the diff. `reviewIgnore` joins `DEFAULT_REVIEW_IGNORE` from `packages/core/src/config.ts` with your `review.ignore` patterns. The defaults are lock files (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lockb`, `Cargo.lock`, `poetry.lock` and `go.sum`), minified files (`*.min.js`, `*.min.css`), source maps (`*.map`), snapshots (`*.snap`) and anything under `dist/`, `build/`, `.next/` or `coverage/`. A pattern without a slash matches a file's name in any folder. The delivery flow's walkthrough leaves out the same files.
2. It puts a line at the top of the diff that names the files it left out, so reviewers don't report them as missing.
3. It filters `delta` the same way.
4. It loads every ADR in force, and picks the ones the reviewers get in full with `relevantAdrs`: the ones the task cites (following "Superseded by" links), the ones its criteria name and the ones whose `Applies to:` globs match a changed file. Specialists see the rest by title through `adrIndex`. Without a task, the reviewers get every ADR in force. A task that cited none used to get them all.
5. It notes the ADRs the diff itself adds, as new files under `docs/flow/adr/`. See [Anchors](#anchors).
6. It reads each file `standards` lists. It warns about a missing file and skips it.
7. In a later round with `review.laterRounds: changed`, it narrows the diff reviewers read to the files the round changed. See [Later rounds](#later-rounds).

**Writes:** `context`, a `ReviewContext` with the filtered `diff`, the whole filtered diff in `fullDiff` when reviewers see only part of it, the changed `files`, the `skipped` files, `task`, the task's `adrs`, `allAdrs`, `newAdrs`, `conventions`, `standards`, `prior` and `delta`. Its log note gives the number of files, ADRs and standards and the diff's size. In a scoped round it also says how much of the diff reviewers read and which specialists sat out. A detail line lists the files it left out.

### reviewer

**Receives:** `currentReviewer`, set by `fanOut` on each branch, and `context`. The model comes from `models.reviewers.<id>` when you set one for this specialist, otherwise from `models.reviewer`, otherwise from `models.default`. For example, `models.reviewers: { architecture: claude-code/opus@low }` moves one specialist to a cheaper model.

**How it works:** it renders `prompts/review/<id>.md` with three things: the specialist's view of the context (see [Specialists](#specialists)), the standards listed for it and the shared output format from `prompts/review/_output.md`. In a later round it puts `prompts/review/_later_round.md` before the output format, with the earlier findings and the change since the last round, plus the specialist's own later-round rule when it has one. It asks for JSON and reads `findings` from the reply. A severity outside `nit`, `minor`, `major` and `blocker` becomes `minor`. An unreadable reply gives no findings.

**Writes:** `rawFindings`, each with `reviewer`, `title`, `file`, `line`, `severity`, `rationale`, `suggestion` and, in a later round, `reverses`: the title of an earlier finding this one would undo. Log entry `review.<id>`, with the model, the cost and the number of findings.

### aggregate

**Receives:** `rawFindings`.

**How it works:** `dedupeFindings` merges two findings when three things hold: they cite the same file, their lines are at most three apart (or either has no line) and their titles overlap. Titles overlap when at least 0.3 of their word stems match. A stem is a word longer than three letters with a common ending (`ing`, `ed`, `es`, `e` or `s`) cut off, so "change" and "changes" count as one word. Filler words such as "into", "instead" and "only" don't count. The first finding survives. It takes the higher severity of the two and lists the other reviewer in `alsoRaisedBy`.

**Writes:** `merged`, each finding with `alsoRaisedBy`. Its log note reads, for example, `9 → 8 after dedupe`. Triage counts each name in `alsoRaisedBy` as evidence that an unchecked finding is real, and the report lists them under "Raised by".

### verify

`verify` checks each merged finding before anyone acts on it. It tries to refute the finding, and catches the ones that would undo an earlier fix or break a rule the reviewer never saw. Its prompt is `prompts/review/verify.md`.

**Receives:** `merged`, `context` and `input.workdir`, plus `models.verifier`, `models.verifierMinor` and `review.verifierShadowRate`.

**Writes:** `verified`, each merged finding with a `verification`, in the order `aggregate` gave them. When the verifier gives a fix, it replaces the finding's `suggestion`. Log entry `review.verify`. See [The verify log entry](#the-verify-log-entry).

With no findings, or no context, `verify` makes no call.

#### Calls and batching

`verify` makes one call per cited file, in parallel, with up to five findings in each (`MAX_BATCH`). A file with more findings gets more calls, and a finding with no file goes alone. The standards, writing rules, the file and the ADRs it needs are the bulk of each prompt, so batching pays for them once per file instead of once per finding. The shared parts come first in the prompt, so the provider's prefix cache covers them across calls.

#### Two tiers of model

`tierOf` puts each finding in a tier by the severity the reviewer gave it, after `aggregate` took the higher of any duplicates:

- **`major` tier:** findings rated `major` or `blocker`. They go to `models.verifier`, which falls back to `models.judge`, then `models.default`.
- **`minor` tier:** findings rated `minor` or `nit`, which can't block a merge on the reviewer's rating. They go to `models.verifierMinor`, which falls back to `models.verifier`. A cheaper model fits here, such as `claude-code/sonnet`.

When the two models differ, `verify` batches each tier apart, so each call goes to one model. When they are the same, one call can hold both tiers.

#### Shadow sample

With `models.verifierMinor` set to a model other than `models.verifier`, `review.verifierShadowRate` (from 0 to 1, default 0) sends a share of the minor-tier findings to `models.verifier` as well, so you can compare the two models. `sampledForShadow` picks each finding from a SHA-1 hash of its file and title, so a rerun of the same round picks the same findings. The minor model's verdict decides. `verify` records the main model's verdict beside it in `verification.shadow`, as `{ model, verdict, agrees }`, where `verdict` is `unchecked` when that call gave no usable answer. The usage log labels shadow calls with `shadow: 1`.

#### What the verifier sees

Each call's prompt holds, in order:

1. The ADRs this call's findings need, by clause: the ones the task cites, the ones its criteria or the findings name, and the ones whose `Applies to:` globs match the cited file or a related one. The rest follow by title. It used to send every ADR in force on every call, 54 in repo-dashboard.
2. Every project standard, whichever specialists `standards` lists for it.
3. The conventions.
4. The writing rules the `docs` reviewer judges by, so the verifier doesn't drop those findings as preferences.
5. The task's acceptance criteria and its out-of-scope list.
6. Earlier rounds: each finding, its round, its status (`sent`, `declined` or `escalated`) and any note, such as the agent's reason for declining.
7. The findings in this call, each with its reviewer, its rated severity, its place, rationale, suggestion and what it would undo.
8. Every file the diff changes, as a list.
9. The cited file's part of the diff, up to 8,000 characters. In a scoped later round this comes from the whole diff, not the part reviewers read.
10. The cited file as it is now in the checkout, up to 30,000 characters. Without a checkout, the prompt says to use the diff.
11. Up to three related files (`MAX_RELATED`), each up to 12,000 characters, read from the checkout or, without one, taken from the diff.
12. A note on repo access. See [Reading the repo](#reading-the-repo).

`relatedFiles` picks the related files from each finding, in this order, until it has three:

1. For a finding from the `tests` reviewer, the changed test files for the cited file: test files whose name starts with the cited file's name and a dot, such as `OrphanedNotes.test.tsx` for `OrphanedNotes.tsx`.
2. Changed files the finding's title, rationale or suggestion names, by path or by the end of their path, such as `openIpc.ts`.
3. With a checkout, unchanged files the finding names by their exact path from the repo root, such as `package.json`. The verifier can only judge a finding that something is missing from such a file by reading it, for example "add postcss to package.json" when `package.json` already lists it. Only regular files inside the checkout count, and paths that are absolute or contain `..` don't.

#### Reading the repo

With `input.workdir` set, the verifier can read and search the whole checkout while it answers, not only the files in its prompt. The prompt tells it to read a file before it answers `unseen` or rests a verdict on a file it wasn't shown, and to change nothing. `verify` passes the worktree as `readRoot` to the model client:

- **Claude Code models** (`claude-code/<model>`) get their own `Read`, `Grep` and `Glob` tools, with the worktree added as a readable folder. Every other tool stays off.
- **OpenRouter models** get three tools through function calling: `read_file` (lines numbered, with an optional line range), `search` (an extended regular expression over tracked and untracked files, skipping ignored ones) and `list_files`. `runReadTool` in `packages/core/src/read-tools.ts` runs them, confined to the worktree: it refuses an absolute path or one that leaves the worktree, including through a symlink. Each result stops at 20,000 characters. A call may take at most 12 tool rounds (`MAX_TOOL_TURNS` in `packages/core/src/models.ts`). After the last one the client tells the model to answer and offers no more tools.
- **Models without tool support:** when OpenRouter refuses the first request because the model has no tool support, the client sends the same request without tools, and the model answers from its prompt alone.

Without `input.workdir`, as in `flows review`, the verifier reads only its prompt, and the prompt says so.

#### Verdicts

The verifier judges the problem a finding names, not the fix it suggests, and answers each finding with one of four verdicts:

| Verdict | Meaning | What happens |
|---|---|---|
| `valid` | The problem is in the code now. The evidence quotes the line or rule that shows it. | The finding goes to triage. |
| `invalid` | One of these: the code already handles it, the cited rule doesn't say that, the task lists it as out of scope or no rule asks for it. | The finding drops and appears under "Dropped by verification". |
| `conflict` | Every fix, not only the suggested one, would break a rule or undo an earlier round. `conflictsWith` names which. | The finding goes to you, not the agent. See [Verdict rules](#verdict-rules). |
| `unseen` | The finding rests on code the verifier wasn't shown. | The finding goes on unchecked. Not seeing the code is no evidence against it. |

`parseVerifications` matches each answer to its finding by `id`. These answers leave a finding unchecked rather than dropped: `unseen`, a reply with no verdict for that finding, an unreadable reply and a call that fails. An unchecked finding gets the evidence `Not verified: <why>`, and triage asks the judge whether it is real. A `valid` answer that quotes no line or rule counts as `invalid`.

When the reviewer's suggestion would break an ADR, a standard, a criterion or an earlier round's request but the problem is real, the verifier answers `valid` and sets `fix` to one that keeps to all of them. That fix replaces the reviewer's suggestion in the report and in the note to the agent.

#### Second look at an unseen finding

When an `unseen` answer names files the verifier wasn't shown, `verify` makes one more call for that finding alone. `askedFiles` takes the changed files the answer names and, with a checkout, the unchanged files it names by path, other than the cited file and the related files already shown, at most four (`MAX_ASKED`). The second call shows those files beside the usual related files, on the same tier's model, and its answer replaces the first.

#### Anchors

A `valid` answer also gives an anchor: what puts the problem in the task's scope. The verifier picks the first that holds:

| Anchor | The problem |
|---|---|
| `criterion` | An acceptance criterion or task requirement names this case. |
| `rule` | Breaks an ADR clause or a project standard. |
| `regression` | Breaks behaviour that worked before, or undoes an earlier round's fix. |
| `ordinary` | Crashes, loses data, opens a security hole or gives a wrong result in ordinary use. |
| `none` | None of these: an unusual setup, a race nothing names, or hardening the task doesn't ask for. |

`parseVerification` applies the scope cap in code: a finding with anchor `none` gets `maxSeverity` of `minor` at most, so it can't block a merge. A reply with no anchor isn't capped, so a verifier that forgets the field can't hide a real problem.

An ADR the diff itself adds can't anchor a finding, because no plan or person has accepted it yet. `withoutNewAdrAnchor` changes a `rule` anchor to `none`, and caps the finding at `minor`, when every ADR its evidence cites is one the diff adds. Evidence that also cites an older ADR, or cites a standard and no ADR, keeps the anchor. The prompt lists the new ADRs too.

The verifier also sets `maxSeverity` when an ADR clause or standard caps that kind of finding, or when the finding assumes a stronger attacker than an ADR's trust model allows. The lower of the two caps wins.

#### What each verification records

| Field | What it holds |
|---|---|
| `verdict` | `valid`, `invalid` or `conflict`. An unchecked finding shows `valid` with `checked: false`. |
| `checked` | `false` when the finding went on unchecked. |
| `evidence` | The line or rule the verifier quoted, or why the finding went unchecked. |
| `fix` | The verifier's fix, for a `valid` finding whose suggestion breaks a rule. |
| `conflictsWith` | For a conflict, the rule or round it clashes with. |
| `maxSeverity` | The cap from a rule or the scope cap. |
| `anchor` | For a `valid` finding, the anchor. |
| `model` | The model that answered. |
| `tier` | `major` or `minor`. |
| `shadow` | For a sampled finding, the main verifier's model and verdict and whether it agrees. |

#### The verify log entry

The note counts calls and verdicts, then the minor tier and the shadow sample when they apply:

```
5 calls (1 a second look with the files the verifier asked for): 6 valid, 1 invalid, 0 conflict, 1 unchecked; 3 minor on claude-code/sonnet; openai/gpt-5.5 also checked 2, agreed on 2
```

The call count leaves out shadow calls, but the cost includes them. One detail line per finding gives its tier, the model that answered, its verdict and its title, with the shadow verdict in brackets when there is one:

```
minor claude-code/sonnet: valid (openai/gpt-5.5: valid) | Loose equality
```

### triage

**Receives:** `verified` (or `merged`, all unchecked, when `verify` didn't run), `input.diff` and `input.task`, plus `review.categories`, `review.minConfidence` and `review.dropSeverities`. `judge.engine` picks the judge:

- **`jev`:** TypeSafe Jev, a hosted classifier. It needs `TYPESAFE_API_KEY` and gives a probability for every kind.
- **`llm`:** a structured JSON call to `models.judge`. It gives a confidence in its choice but no probabilities.
- **`auto`** (the default): Jev when `TYPESAFE_API_KEY` is set and `openrouter.provider` has no `only` list, otherwise the LLM judge.

Offline runs use a fixed mock judge.

**How it works:** one judge call per finding, all in parallel.

1. A finding the verifier ruled `invalid` or `conflict` skips the judge. It keeps the reviewer's severity, with confidence 0, and isn't kept.
2. The judge sees three things: the finding's title, rationale, file and line; the diff lines within five of that line (`findingDiff`); and the task's title, criteria and out-of-scope list. It doesn't see the reviewer's severity or the verifier's evidence, which would sway it.
3. It names the kind of problem from the triage table, or `other`. See [Severity](#severity).
4. For an unchecked finding it also gives the chance that the finding is real. A finding the verifier upheld counts as real with confidence 1. Each other reviewer in `alsoRaisedBy` adds 0.1, up to 1.
5. The table sets the severity from the kind. Then two caps apply: `SEVERITY_CAP`, which holds `docs` findings at `minor`, and the verifier's `maxSeverity`.

**Writes:** `findings`, a `TriagedFinding` for each, with `category`, `judgedSeverity`, `confidence`, `severityCertainty` and `kept`. See [Which findings are kept](#which-findings-are-kept). Findings that fit the table badly go to `runs/<project>/triage-gaps.md`. See [When no kind fits](#when-no-kind-fits). Log entry `review.triage`, with the judge's name and how many findings it kept, plus one detail line per gap.

### decide

**Receives:** `findings`, `review.minConfidence` and `review.escalateAtSeverity`.

**How it works:** `decideVerdict` applies the [verdict rules](#verdict-rules) in plain code.

**Writes:** `verdict` and `verdictReason`, a one-line reason such as `fix: 2 major/blocker finding(s)`. Log entry `review.decide` with both.

### writeReport

**Receives:** `input.label`, `findings`, `verdict`, `verdictReason` and `log`. The graph names this node `writeReport` because `report` is also a state key.

**Writes:** `report`, a Markdown string. It writes no file; the caller saves it. The report holds these parts:

- **Title and verdict:** `Review — <label>`, then the verdict and its reason.
- **Findings table:** each kept finding, highest severity first, in five columns: severity and kind, title, file and line, who raised it (the reviewer, then `alsoRaisedBy`) and how sure the judge is of the severity. An unchecked finding also shows "unverified" and the judge's chance that it is real. A line under the table counts the findings the judge filtered out.
- **Details:** for each kept finding, its rationale and suggestion (the verifier's fix when it gave one). A finding with anchor `none` gets a line saying it is beyond the task. The last line gives the verification: what anchors the finding, such as "Verified, anchored by an acceptance criterion", with the evidence, or why the finding went unchecked.
- **Conflicts for you to decide:** every finding the verifier called a conflict or that would undo an earlier round, with what it clashes with and the verifier's evidence. Only when there are any.
- **Dropped by verification:** every finding the verifier called `invalid`, with its evidence. Only when there are any.
- **Provenance:** each log entry, with its node, model and note, then the total model cost.

## Which findings are kept

`triage` marks a finding as kept when all of these hold. Only kept findings count toward `fix`, and in delivery only they go to the agent as notes.

- The verifier called it `valid`, or couldn't check it.
- It doesn't undo a fix from an earlier round (`reverses` is empty). Such a finding goes to you instead, through the first verdict rule.
- It isn't a conflict. A conflict goes to the report's "Conflicts for you to decide" section, and in delivery to the next gate.
- Its confidence is at least `review.minConfidence` (default 0.6). A finding the verifier called `valid` always passes this test, so the setting only filters unchecked findings.
- Its severity, after both caps, isn't in `review.dropSeverities` (default `[nit]`).

## Verdict rules

`decideVerdict` in `src/nodes/decide.ts` checks four rules in order:

1. A conflict that would loop gives `escalate`. A conflict is a finding the verifier says clashes with an ADR, a standard or an earlier round, or one the reviewer says would undo an earlier fix. One against an earlier round always escalates, because fixing either side would only bring the other back next round. One against a rule escalates only at `review.escalateAtSeverity` (default `blocker`) or above. A finding the verifier called a conflict skips the judge, so this test uses the reviewer's severity. A smaller one doesn't hold up the fixes; it waits in the report for you.
2. A finding at or above `review.escalateAtSeverity` that the judge is less sure of than `review.minConfidence` gives `escalate`. Findings the verifier ruled out never count here.
3. Any kept finding rated `major` or `blocker` gives `fix`.
4. Anything else gives `pass`, with a count of minor comments.

## Specialists

Each specialist sees only its own view of the context. That keeps prompts short and stops reviewers wandering outside their job. Each one also gets the project standards that `.flows.yaml` lists for it. See [Project standards](#project-standards). `review.reviewers` lists the specialists a project runs; by default, all six.

| ID | Sees | Runs when |
|---|---|---|
| `spec` | Task description and out-of-scope list, acceptance criteria, the ADRs the criteria name, diff | The run has a task with acceptance criteria. |
| `correctness` | Diff | Always. |
| `security` | Task description and out-of-scope list, the task's ADRs by clause, diff | Always. |
| `tests` | Changed files, acceptance criteria, diff | Always. |
| `architecture` | The task's ADRs by clause, conventions, diff | The project has ADRs, conventions or standards listed for `architecture`. |
| `docs` | Writing rules for developers, doc files in full and only the code hunks that add a comment | The diff changes a `.md`, `.mdx`, `.txt` or `.rst` file, or adds a comment line. |

Without a task, `spec` doesn't run, and `security` judges the diff on its own.

To add a specialist:

1. Add an entry to `REVIEWERS` in `src/reviewers.ts`, with its `view` and, if it needs one, `appliesTo` and `laterRoundRule`.
2. Add `prompts/review/<id>.md`. End it with `{{output_format}}` so it returns the shared JSON shape.
3. List the ID under `review.reviewers` in the project's `.flows.yaml`.
4. Add an offline heuristic in `src/mocks.ts` if you want it to find something in offline runs.

### Later rounds

A later round is any review with findings from earlier rounds in `input.prior`. Every specialist that runs in one gets the later-round rules from `prompts/review/_later_round.md`: the earlier findings and what changed since the last round. They tell the specialist to report only problems in those changes, or earlier findings still not fixed, and to set `reverses` rather than ask to undo an earlier request. `docs` also gets its own rule: it reports a comment only when the comment is wrong, not when its wording could be better, so a comment an earlier round reworded doesn't draw a fresh finding every round.

`review.laterRounds` sets which specialists run and what they read:

- **`changed`** (the default): `roundScope` in `src/reviewers.ts` sorts the change since the last round into code, tests, comment-only edits, docs and ADRs, and picks specialists by kind (see the next table). Each specialist with a finding from the last round also runs, so it can check the fix, unless that finding went to you. A round after one that sent nothing back, such as a fix for a merge conflict, is scoped the same way, since the round before it read the whole change. `spec` runs every round, because any fix can change how the work meets a criterion, for example by removing the assertion a criterion rests on. The `loadContext` log line names the specialists that sat out.
- **`all`:** every specialist runs every round, on the whole diff.

| The round changed | Specialists |
|---|---|
| Code | `correctness`, `security` and `tests`, plus `architecture` when the round adds a file or changes an import, and `docs` when it adds a comment |
| Tests | `tests` |
| Comments or docs | `docs` |
| An ADR | `architecture` and `docs` |

With `changed`, the specialists that run read only the files the round changed, each with its whole change from the task, under a line that names the files they don't see. `roundDiff` in `src/reviewers.ts` builds that diff. The verifier still reads the whole diff. When a later round has no `delta`, every specialist that applies runs on the whole diff.

## Project standards

`standards` in `.flows.yaml` lists the project's own rules files, such as a module layout or a testing standard, and the reviewers that check against each one. A plain path is shorthand for a standard only `architecture` checks:

```yaml
standards:
  - path: docs/standards/testing.md
    reviewers: [tests]
  - docs/standards/layout.md
```

`loadContext` reads the files from the artifacts folder, and each reviewer's prompt gets only its own under "PROJECT STANDARDS". A change that breaks a standard is a major finding. A reviewer with none listed sees "(none)". The verifier sees every standard.

## Severity

Reviewers rate their own findings on the scale in `prompts/review/_output.md`. Triage doesn't ask the judge how severe a finding is. It asks which kind of problem the finding describes, a question of fact that gets steadier answers, and the triage table maps the kind to a severity. `DEFAULT_CATEGORIES` in `packages/core/src/categories.ts` holds the built-in table:

| Kind | Severity |
|---|---|
| `bug`: a bug in code that runs | major |
| `security`: a security hole in code that runs | blocker |
| `dataLoss`: data loss or corruption | blocker |
| `brokenBuild`: a broken build or a failing check | blocker |
| `missedCriterion`: a missed acceptance criterion | major |
| `brokenRule`: a broken ADR or project standard | major |
| `missingTests`: behaviour the change adds or alters has no tests | major |
| `beyondTask`: hardening or work beyond the task, the ADRs and the standards, such as something a later task builds, or an unusual way around a rule | minor |
| `docs`: a doc or comment that misleads: it says something the code doesn't do, gives wrong steps or leaves out a term or step a reader needs | minor |
| `wording`: the wording of a doc or comment that is already correct, such as voice, sentence length or word choice | nit |
| `taste`: style or taste | nit |

The triage question tells the judge to name only the problem the finding itself describes and to ignore worse problems in the code it sees, because other findings cover them. The report shows each finding's kind next to its severity, and how sure the judge is of that severity (see `severityCertainty` under [When no kind fits](#when-no-kind-fits)). `wording` findings are nits, so the default `review.dropSeverities` keeps them from the agent.

### When no kind fits

The judge can also answer `other`. A finding marked `other` keeps the reviewer's own severity, capped at major, so a gap in the table can neither block a merge alone nor hide a problem. An answer outside the table counts as `other` too.

`triage` appends each finding that fits badly to `runs/<project>/triage-gaps.md`: those marked `other`, and those whose severity the judge was less than 0.5 sure of (`GAP_CONFIDENCE`). Jev gives a probability for every kind in the same answer, at no extra cost, and `severityCertainty` adds up the probability on every kind with the chosen kind's severity. A finding split between `bug` and `missedCriterion` is still a sure major, so it isn't logged; one split between `bug` and `security` is. The LLM judge gives no probabilities, so with it the judge's confidence in the kind stands in. Each line names the finding, the reviewer, the judge's answer, its certainty, the kinds of a different severity it also weighed and the severity the finding kept. The triage progress line counts them too. Offline runs don't write the file, because their judge is fake. A pattern in the file is a kind worth adding to the project's table.

### Changing the table for a project

`review.categories` in `.flows.yaml` merges over the built-in table. A severity alone changes a built-in kind; `{ description, severity }` adds a kind or replaces one:

```yaml
review:
  categories:
    missingTests: minor
    pii:
      description: personal data logged or sent to a third party
      severity: blocker
```

The judge reads each description, so write it as a test the judge can apply to one finding. Every kind is one more option for the judge to tell apart, so a long table makes its choices less reliable: when the table has more than 15 kinds (`CATEGORY_WARN_AT`), every run prints a warning under its first line. Merge kinds that share a severity before adding more.

## Settings

All settings live in the project's `.flows.yaml`.

| Setting | Default | What it does |
|---|---|---|
| `review.reviewers` | all six | The specialists that may run. |
| `review.ignore` | `[]` | Glob patterns for files left out of every review and walkthrough, added to `DEFAULT_REVIEW_IGNORE`. |
| `review.laterRounds` | `changed` | Which specialists run after the first round, and on how much of the diff. |
| `review.minConfidence` | `0.6` | The least confidence an unchecked finding needs to be kept. |
| `review.escalateAtSeverity` | `blocker` | The severity at which an unsure finding or a conflict with a rule escalates. |
| `review.dropSeverities` | `[nit]` | Severities never kept. |
| `review.categories` | `DEFAULT_CATEGORIES` | The triage table, merged over the built-in one. |
| `review.verifierShadowRate` | `0` | The share of minor-tier findings `models.verifier` also checks. |
| `models.reviewer` | `openai/gpt-5.5` | The specialists' model. |
| `models.reviewers` | none | A model per specialist, by ID, in place of `models.reviewer`. |
| `models.verifier` | `models.judge` | The verifier's model, and the model for the major tier. |
| `models.verifierMinor` | `models.verifier` | The verifier's model for the minor tier. |
| `models.judge` | `openai/gpt-5.4-mini` | The LLM judge's model. |
| `judge.engine` | `auto` | `jev`, `llm` or `auto`. |
| `standards` | `[]` | Rules files and the specialists that check each one. |
| `conventions` | `[]` | Free-text team conventions for `architecture` and the verifier. |

A model ID that starts with `claude-code/` runs on the local Claude Code CLI; any other ID is an OpenRouter slug.

## What delivery uses

The delivery flow's `runReview` node passes the task, earlier rounds, the change since the last round and the worktree, and maps back:

- **`findings`:** the kept findings, highest severity first. Each becomes a note for the agent's next attempt.
- **`conflicts`:** findings not kept that are conflicts, for the next gate.
- **`verdict`** and its reason, which pick the next node.
- **`report`**.

It also writes two files to `runs/<project>/<run id>/`:

- **`review-<round>.md`:** that round's report.
- **`verify.jsonl`:** one JSON line per finding, kept or not, for every round: `round`, `reviewer`, `title`, `file`, `severity`, `judgedSeverity`, `tier`, `model`, `verdict` (`unchecked` for an unchecked finding), `anchor`, `maxSeverity`, `shadow` and `kept`. `flows report` compares the verifier models from these lines.

See the delivery flow's [Run output](../delivery/README.md#run-output) section for the rest of a run's files.

## Run it with the CLI

Review a branch's commits that aren't on the base (defaults: `--base main --head HEAD`):

```bash
pnpm flows review --repo /path/to/repo --base main --head my-branch
```

Or review a diff file, against a planned task so `spec` runs:

```bash
pnpm flows review --repo /path/to/repo --diff-file change.diff --task T-002
```

The command prints a progress line per node, then the report, and saves it as `runs/<project>/<run id>/review.md` in the engine, beside a `usage.jsonl` with one line per model call. It exits with code 0 on `pass` and 2 on `fix` or `escalate`. Other options:

- **`--offline`:** mock models and a mock judge, no network. Try it with `pnpm review:sample`.
- **`--claude-code`:** every model role on the local Claude Code CLI.
- **`--artifacts <dir>`:** the folder that holds `.flows.yaml`, `docs/flow/adr/` and `docs/flow/tasks.yaml`, when it isn't the repo.

`flows review` reviews a single round: it passes no earlier rounds and no checkout, so the verifier reads only its prompt.

## Use it from code

```ts
import { createDeps, loadConfig } from "@flows/core";
import { runReview } from "@flows/review";

const deps = createDeps(loadConfig("/path/to/project"));
const state = await runReview(deps, { diff, label: "PR 42", workdir: "/path/to/project" });
console.log(state.verdict, state.report);
```

Pass `workdir` only when it holds the code with the diff applied, since the verifier reads files from it.

## Tests

`test/review.test.ts` covers dedupe, specialist selection and later rounds, the verifier's prompt, replies, batching, second look, anchors and model tiers, triage, the verdict rules and the report. `packages/core/test/models.test.ts` covers the repo tools for both model backends. Run them with `pnpm test` from the engine root.
