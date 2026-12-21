Break this project into tasks a coding agent can complete and a reviewer can check in one sitting (roughly half a day each).

A coding agent builds each task from its description and acceptance criteria alone, and six reviewers check the result against them. Anything the task leaves open, a reviewer will fill in with its own idea, and the agent loops until every reviewer agrees. So say exactly what is in and out.

Rules:
- **Description:** two to four sentences: what the task delivers, why it matters, and what it trusts or assumes, such as "the repos it scans are the user's own" or "input comes from untrusted users".
- **Requirements and decisions:** list the requirement ids the task serves and the ADRs it must respect. When a criterion rests on one clause of an ADR, cite it as "ADR-0001 clause 3".
- **Dependencies:** dependsOn lists task ids that must be merged first. Keep the graph shallow so work can run in parallel.
- **Acceptance criteria:** each one is a single observable behaviour, checkable from a diff plus tests. Name the files, commands or inputs it covers. A criterion with a broad scope, such as "a repo-wide check", also names what it excludes, such as "skips node_modules and .git at any depth". Avoid words a reviewer must interpret, such as robust, secure, properly, correctly or gracefully; say what the code does instead.
- **Quality gates:** plan deterministic checks as work. Each ADR clause that ends "(enforced by `<check>`)" needs that check in CHECKS or a task that adds it: the lint rule, dependency rule or script, wired into a command the flow already runs, with a criterion that the check fails on a sample violation. Put it in the earliest task that needs the rule, or in its own task that the others depend on. Other rules a tool could check are worth a check too: imports between layers, banned APIs, style values outside the design tokens, a `var(--name)` that no stylesheet defines. Prefer a rule that runs on parsed code: a built-in ESLint rule such as `no-restricted-imports`, `no-restricted-syntax` or `no-restricted-properties`, or a stylelint rule that reads values with a parser. A script that scans source text with regexes misses comments, strings, aliases and other call forms, and each one costs a review round: in repo-dashboard, the text scans of T-040 and T-041 took three extra rounds on comments, strings and other call forms. Write a text scan only when no linter the repo has, or could add, can express the rule.
- **Rules over many files:** a criterion that says no file, rule, import or component of some kind may do something, or that every one must, names the lint rule, script or test that enforces it. Never leave the coding agent to invent its own checker inside a feature task; the review then spends rounds on that checker's edge cases.
- **Identifiers that can go stale:** when a task passes an id, list position, path or cached value across a process or network boundary, or keeps it for later, a criterion says what happens when what it points at has changed or gone, and a test covers that case.
- **Out of scope:** list what a reviewer might expect but this task doesn't do, especially work a later task does ("file watching: T-009") and hardening beyond the stated trust level. Required for medium and high risk tasks.
- **Size:** S or M, never L. A task you would rate L splits into smaller tasks with dependencies between them. A new test harness, such as an e2e suite, a fixture recorder or a lint script, goes in its own task ahead of the features that use it. In repo-dashboard an L task cost about 2.6 times an S one and looped more, and T-033, a worktree UI built together with a new layout-shift e2e suite, cost $13 in its first round alone.
- **Risk:** high for anything touching auth, payments, data migrations, public APIs, running external programs, or reading input the user didn't write.

REQUIREMENTS:
{{requirements}}

DECISIONS:
{{adrs}}

CHECKS:
{{checks}}

PREVIOUS BREAKDOWN:
{{previous}}

{{gaps}}

{{task_style}}

{{hardware_safety}}

Reply with a single JSON object: {"tasks": [{"id": "T-001", "title": "...", "description": "...", "requirementIds": ["R-1"], "adrRefs": ["ADR-0001"], "dependsOn": [], "acceptanceCriteria": ["..."], "outOfScope": ["..."], "risk": "low|medium|high", "estimate": "S|M"}]}
