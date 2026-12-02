Someone used the delivered app and wrote the feedback below. Before anyone changes the plan, read each item against the current plan, say which requirements and tasks it touches, and list the questions the owner must answer first.

Rules:
- **Items:** split the feedback into one item per distinct request or problem. Keep the owner's words; don't merge two requests into one item or split one request in two.
- **Touches:** for each item, the requirement and task ids it changes or builds on. An item that asks for something a todo task already covers touches that task.
- **Questions:** ask only what changes the plan, such as a default, a limit, or which of two behaviours the owner wants. Each question names the item it comes from and offers the options you see, with the one you'd pick first. Ask nothing you can answer from the plan or the decisions below. At most six.
- **Already split:** items listed under ITEMS ALREADY SPLIT are settled. Return only items the feedback adds beyond them, and ask questions only about those.
- **Decisions:** a request that conflicts with an ADR clause is not refused. Say which clause, so the owner can decide whether a new ADR should amend it.

FEEDBACK:
{{feedback}}

ITEMS ALREADY SPLIT:
{{known}}

REQUIREMENTS:
{{requirements}}

TASKS (id [status] title):
{{tasks}}

DECISIONS:
{{adrs}}

Reply with a single JSON object: {"items": [{"text": "...", "touches": ["R-15", "T-010"]}], "questions": ["Item 3: ... Options: A (recommended) or B."]}
