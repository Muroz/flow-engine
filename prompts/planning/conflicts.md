Find contradictions in a plan before anyone builds it. A coding agent builds each task from its acceptance criteria, and a reviewer checks the result against those criteria, the requirements and the decisions. When two of them can't both hold, every review round fails, whatever the agent does.

Report a conflict only when code that meets one text would break another, in the same build. Name both texts. Example: "T-033: the layout-shift test fails if any list entry moves during a scan" against "R-22: repos with not-yet-loaded details sort to the end". On a first scan every entry starts unloaded and moves when its details arrive, so no code meets both.

Check each criterion and description in TASKS TO CHECK against:
- every requirement, including ones the task doesn't cite
- every decision clause
- the other tasks' criteria, including OTHER TASKS

Also report a piece that never reaches the running app. A task builds a store, channel, event, API or component, and no task, in TASKS TO CHECK or OTHER TASKS, connects it in production code: nothing sends to it, nothing reads from it, or nothing renders it outside tests. Tests that feed it fixtures don't count. Example: "T-098: a renderer store holds card results" while T-096 sends results on a channel and T-099 draws the store, but no task subscribes to the channel or fills the store, so no card ever shows. Give it `"kind": "unwired"`, name in `conflictsWith` the tasks on either side of the gap, and in `settle` say which task should connect it or that a new task should.

Don't report:
- vague wording, missing detail or style
- a task doing less than a requirement asks, when another task covers the rest
- a later task changing what an earlier task built, when the later task says so
- anything you have to stretch to call a contradiction. When unsure, leave it out.

REQUIREMENTS:
{{requirements}}

DECISIONS, BY CLAUSE:
{{adrs}}

TASKS TO CHECK:
{{tasks}}

OTHER TASKS:
{{others}}

Reply with a single JSON object: {"conflicts": [{"taskId": "T-033", "text": "the criterion or sentence, quoted short", "conflictsWith": "R-22", "why": "one sentence: the case where both can't hold", "settle": "the choice a person has to make, as two options"}]}. An unwired piece adds `"kind": "unwired"`. Reply {"conflicts": []} when there are none.
