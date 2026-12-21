Turn this request into a task a coding agent can build and a reviewer can check. You can read the repo: use your tools to find the code the request touches before you answer. Never guess a file, a function or current behaviour you could look up.

REQUEST: {{request}}

WHAT THE TASK SAYS SO FAR (criteria, scope):
{{current}}

ANSWERS THE OWNER GAVE TO EARLIER QUESTIONS (they win over your recommendations):
{{answers}}

DECISIONS TO RESPECT:
{{adrs}}

CONVENTIONS AND STANDARDS:
{{conventions}}

WHAT THE CODING AGENT CAN RUN, AND THE CHECKS DELIVERY RUNS ON EVERY ATTEMPT:
{{agent_commands}}

This is question round {{round}} of at most 2.

Do this:

1. **Research.** Find the code involved, the patterns the repo already uses for this kind of change, and anything that constrains it. Each finding names a file and line, such as "src/upload.ts:42 retries nothing; errors go straight to onError".
2. **Feasibility.** One verdict: "possible", "prerequisite" (possible only after another change, which you name) or "conflict" (it contradicts the code or a decision above, which you cite).
3. **Questions.** Ask only what you can't settle from the repo and whose answer changes what gets built, such as which of two behaviours the owner wants. Each question says why it matters, with the evidence, and gives your recommended answer. Ask nothing the code answers. Leave the list empty when the request and the repo settle everything. In round 2, ask only what still blocks the build.
4. **Draft the task**, assuming your recommended answers for any open question:
   - a title of at most ten words;
   - a description of two to four sentences: what changes, where, and why;
   - acceptance criteria, each one observable behaviour checkable from a diff plus tests, naming the files, commands or inputs it covers. Use only paths that exist, or that the task creates and says so. Avoid words a reviewer must interpret, such as robust or properly;
   - a criterion that a command passes names only a command from the list above. When the repo has another check the agent can't run, or one that already fails on the base branch, state what it guards as a criterion about this change instead, such as "the changes add no hardcoded color classes";
   - what is out of scope;
   - a risk: "low", "medium" or "high", higher for data migrations, auth, payments, public APIs and irreversible operations;
   - the files the task will change or create.

{{task_style}}

Reply with a single JSON object:
{"feasibility": "possible|prerequisite|conflict", "findings": ["file:line: what it shows"], "questions": [{"question": "...", "why": "...", "recommended": "..."}], "task": {"title": "...", "description": "...", "acceptanceCriteria": ["..."], "outOfScope": ["..."], "risk": "low|medium|high", "files": ["..."]}}
