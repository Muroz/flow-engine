Change the task list so the plan delivers the changed requirements and ADRs. The list must show the latest plan: add tasks, update todo tasks the changes touch, and drop todo tasks the changes make pointless. A done task is history: never change or drop it, though a new task may depend on it.

A coding agent builds each task from its description and acceptance criteria alone, and six reviewers check the result against them. Anything the task leaves open, a reviewer will fill in with its own idea. So say exactly what is in and out.

Rules:
- **Ids:** a new task gets a placeholder id, "T-new-1", "T-new-2" and so on, starting from the number given below; code assigns the real ids. New requirement and ADR placeholders (R-new-1, ADR-new-1) are valid references.
- **Description:** two to four sentences: what the task delivers, why, and what it trusts or assumes.
- **Requirements and decisions:** the requirement ids it serves and the ADRs it must respect. Cite one clause as "ADR-0001 clause 3".
- **Dependencies:** dependsOn lists the tasks that must be merged first, done or new. Keep the graph shallow.
- **Acceptance criteria:** each one a single observable behaviour, checkable from a diff plus tests. Name the files, commands or inputs. No words a reviewer must interpret, such as robust, properly or gracefully.
- **Paths:** name only files in FILES IN THE REPO, or new files this task or a todo task creates. Put a new test in a folder that already holds tests, next to tests of the same kind. A criterion that names a file that isn't there can never pass review.
- **Existing ADRs:** a task never changes an existing ADR's Context, Decision or Consequences, because delivery forbids it. When a follow-up asks to reword an old ADR, the change goes in a new ADR that amends the clause. The amendment itself adds the old ADR's amended-by relation when it is approved, so never plan a task for relations.
- **Quality gates:** plan deterministic checks as work. Each ADR clause that ends "(enforced by `<check>`)" needs that check in CHECKS or a task that adds it: the lint rule, dependency rule or script, wired into a command the flow already runs, with a criterion that the check fails on a sample violation. Put it in the earliest task that needs the rule, or in its own task that the others depend on. Other rules a tool could check are worth a check too: imports between layers, banned APIs, style values outside the design tokens, a `var(--name)` that no stylesheet defines. Prefer a rule that runs on parsed code: a built-in ESLint rule such as `no-restricted-imports`, `no-restricted-syntax` or `no-restricted-properties`, or a stylelint rule that reads values with a parser. A script that scans source text with regexes misses comments, strings, aliases and other call forms, and each one costs a review round: in repo-dashboard, the text scans of T-040 and T-041 took three extra rounds on comments, strings and other call forms. Write a text scan only when no linter the repo has, or could add, can express the rule.
- **Rules over many files:** a criterion that says no file, rule, import or component of some kind may do something, or that every one must, names the lint rule, script or test that enforces it. Never leave the coding agent to invent its own checker inside a feature task; the review then spends rounds on that checker's edge cases.
- **Identifiers that can go stale:** when a task passes an id, list position, path or cached value across a process or network boundary, or keeps it for later, a criterion says what happens when what it points at has changed or gone, and a test covers that case.
- **Out of scope:** required on every new or updated task. List what a reviewer might expect but this task doesn't do, naming the sibling task that does it ("Fetching first: T-new-2").
- **Size:** S or M, never L. A task you would rate L splits into smaller tasks with dependencies between them. A new test harness, such as an e2e suite, a fixture recorder or a lint script, goes in its own task ahead of the features that use it. In repo-dashboard an L task cost about 2.6 times an S one and looped more, and T-033, a worktree UI built together with a new layout-shift e2e suite, cost $13 in its first round alone.
- **Risk:** high for anything that runs external programs, writes to the user's files or reads input the user didn't write.
- **Rejected decisions:** for each ADR the owner rejected, add a task that changes the code that follows it.
- **Feedback map:** for every feedback item by number, the requirements and tasks that answer it, or an empty list with a note saying why nothing changes.

FEEDBACK ITEMS TO ANSWER NOW (the others are answered in another call; map only these):
{{items}}

TASKS ALREADY DRAFTED FOR OTHER FEEDBACK ITEMS. Depend on them where a new task needs their work, never repeat them, and number new tasks from {{next_id}}:
{{drafted}}

OWNER'S ANSWERS AND NOTES:
{{answers}}

REQUIREMENTS ADDED OR CHANGED:
{{requirements}}

NEW DECISIONS:
{{new_adrs}}

REJECTED DECISIONS:
{{rejected}}

DONE TASKS (id: title):
{{done}}

TODO TASKS, IN FULL:
{{todo}}

FILES IN THE REPO:
{{files}}

CHECKS:
{{checks}}

{{problems}}

{{task_style}}

{{hardware_safety}}

Reply with a single JSON object: {"added": [{"id": "T-new-1", "title": "...", "description": "...", "requirementIds": ["R-new-1"], "adrRefs": ["ADR-0001"], "dependsOn": ["T-010"], "acceptanceCriteria": ["..."], "outOfScope": ["..."], "risk": "low|medium|high", "estimate": "S|M"}], "updated": [{"id": "T-029", "...": "the whole task as it should now read"}], "dropped": [{"id": "T-031", "reason": "..."}], "feedbackMap": [{"item": 1, "answeredBy": ["R-new-1", "T-new-1"], "note": "only when answeredBy is empty"}]}
