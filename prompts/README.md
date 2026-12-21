# Prompts

Each generative node has one Markdown prompt here, so you can read, diff and test a prompt without touching graph code. Judge questions are short enough to stay in the code: `assessBrief` and `checkCoverage` in `packages/planning/src/nodes/`, `assessRisk` in `packages/delivery/src/nodes/assess-risk.ts`, and `CATEGORY_QUESTION` and `REAL_QUESTION` in `packages/review/src/nodes/triage.ts`. `loadPrompt("review/security")` reads `review/security.md`, and `render` fills in each `{{placeholder}}`. `render` leaves unknown placeholders in the text, so a typo shows up in the model's input instead of failing silently. To check a prompt's placeholders against the table below, run `grep -o '{{[a-z_]*}}' prompts/<flow>/<name>.md | sort -u`.

| File | Node | Placeholders |
|---|---|---|
| `_writing.md` | `explainWork`, `flows explain`, the `docs` reviewer, `verify` and the Claude Code agent, through `writingRules()` in `packages/core/src/prompts.ts` | `audience` |
| `_hardware.md` | The Claude Code agent, `planning/breakdown`, `planning/amend-tasks` and every reviewer through `review/_output`, through `hardwareSafety()` in `packages/core/src/prompts.ts`. `loadPrompt` fills `{{hardware_safety}}` in any prompt. | none |
| `_task-style.md` | `planning/breakdown`, `planning/amend-tasks` and `delivery/shape`, through `taskStyle()` in `packages/core/src/prompts.ts`. Every task the engine writes has its title and description in ASD-STE100 and each acceptance criterion in EARS. `loadPrompt` fills `{{task_style}}` in any prompt. | none |
| `_audience-owner.md` | `writingRules("owner")`, for walkthroughs | none |
| `_audience-developer.md` | `writingRules("developer")`, for the agent, the `docs` reviewer and `verify` | none |
| `review/_output.md` | Every review specialist, as `{{output_format}}` | none |
| `review/_later_round.md` | Every review specialist in a later round, put in front of `_output.md` in `{{output_format}}`. It tells the reviewer what earlier rounds asked for, so it doesn't undo a fix. | `prior`, `delta` |
| `review/spec.md` | `reviewer` (spec) | `task_scope`, `acceptance_criteria`, `decisions`, `standards`, `diff`, `output_format` |
| `review/correctness.md` | `reviewer` (correctness) | `standards`, `diff`, `output_format` |
| `review/security.md` | `reviewer` (security) | `task_scope`, `decisions`, `standards`, `diff`, `output_format` |
| `review/tests.md` | `reviewer` (tests) | `changed_files`, `acceptance_criteria`, `standards`, `diff`, `output_format` |
| `review/architecture.md` | `reviewer` (architecture) | `decisions`, `conventions`, `standards`, `diff`, `output_format` |
| `review/docs.md` | `reviewer` (docs) | `writing_rules`, `standards`, `diff`, `output_format` |
| `review/verify.md` | `verify` | `findings`, `changed_files`, `file_diff`, `file_text`, `related_files`, `repo_access`, `decisions`, `new_adrs`, `standards`, `conventions`, `writing_rules`, `acceptance_criteria`, `out_of_scope`, `prior` |
| `delivery/plan.md` | `makePlan` | `task`, `acceptance_criteria`, `out_of_scope`, `adrs`, `agent_commands`, `feedback` |
| `delivery/walkthrough.md` | `explainWork` and `flows explain` | `writing_rules`, `task`, `acceptance_criteria`, `plan`, `review`, `checks`, `files`, `diff` |
| `planning/questions.md` | `askQuestions` | `brief` |
| `planning/requirements.md` | `writeRequirements`, first pass | `brief` |
| `planning/revise-requirements.md` | `writeRequirements`, after a revise | `requirements`, `feedback` |
| `planning/option.md` | `proposeOption` | `angle`, `requirements`, `brief`, `feedback` |
| `planning/adjust-option.md` | `adjustOption` | `option`, `feedback`, `requirements` |
| `planning/compare.md` | `compareOptions` | `requirements`, `options` |
| `planning/adrs.md` | `writeAdrs` | `chosen`, `requirements`, `checks` |
| `planning/breakdown.md` | `breakdown` | `requirements`, `adrs`, `checks`, `previous`, `gaps` |
| `planning/amend-triage.md` | `triageFeedback` | `feedback`, `requirements`, `tasks`, `adrs` |
| `planning/amend-requirements.md` | `amendRequirements` | `items`, `answers`, `requirements`, `adrs`, `problems` |
| `planning/amend-adrs.md` | `amendAdrs` | `requirements`, `items`, `answers`, `rework`, `adrs`, `files`, `checks`, `problems` |
| `planning/amend-tasks.md` | `amendTasks` | `items`, `answers`, `requirements`, `new_adrs`, `rejected`, `done`, `todo`, `files`, `checks`, `problems` |
| `planning/conflicts.md` | `checkCoverage` and, in amend mode, `crossCheck`, through `findConflicts` in `packages/planning/src/conflicts.ts` | `requirements`, `adrs`, `tasks`, `others` |
| `experiments/restyle.md` | `restyle` in `packages/cli/src/experiment.ts` | `style_name`, `style_rules`, `task` |
| `experiments/style-ste.md`, `style-ears.md`, `style-gwt.md` | `restyle`, as `{{style_rules}}` | none |
| `experiments/fidelity.md` | `restyle`, the meaning check | `original`, `rewrite` |
| `experiments/quality.md` | `judgeQuality` in `packages/cli/src/experiment.ts` | `task`, `diff` |

Every prompt except `delivery/walkthrough.md` asks for a single JSON object, the review specialists through `review/_output.md`, and the node parses it with `parseJsonReply`. If you change the JSON shape in a prompt, change the parsing in the node too. The walkthrough prompt asks for Markdown, and the merge gate shows its `## In short` and `## How it works` sections, so keep both headings.

`templates/adr.md`, at the engine root, is the ADR template rather than a prompt. `renderAdr` fills it for planning, and the coding agent gets it with each slot explained. Its placeholders are `frontMatter`, `title`, `context`, `clauses` and `consequences`. `renderAdr` writes `frontMatter` as YAML, so a title with a colon stays valid.

The Claude Code agent's prompt isn't here. `agentPrompt` in `packages/delivery/src/nodes/implement.ts` builds it from the task, because it is mostly data.

Before you tune a review prompt, build an eval set of real diffs with known issues. Without one, you can't tell whether a change helped.
