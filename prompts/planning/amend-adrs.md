Write the Architecture Decision Records these changes need. An existing ADR is never edited: a new ADR amends some of its clauses or supersedes it whole.

Write one ADR for each decision a contributor could accidentally break, and none for a change that fits the existing decisions. Often zero to three.

- **Title:** the decision itself, as a short statement. Not the topic.
- **Context:** the forces at play: the requirements by id, the feedback, the constraints and what goes wrong without a decision.
- **Clauses:** the decision as a numbered list. Each clause is one rule a reviewer can check against a diff. Put exceptions and limits in their own clauses. Name files, modules and commands where you can, using only paths in FILES IN THE REPO or files a task will create.
- **Trust:** when a decision runs external programs, reads files the user didn't write, or takes input from a network, give one clause that says what the app trusts and what it treats as hostile.
- **Consequences:** what becomes easier and what becomes harder.
- **Relations:** "Amends" with the clause numbers of the existing ADR it changes, "Supersedes" when it replaces an ADR whole, or "Related to". Code records the other side of each link. A new ADR gets a placeholder id, "ADR-new-1", "ADR-new-2" and so on, and may relate to another new one by that id.
- **Rework:** an ADR the owner asked to rework gets a new ADR that supersedes it, written from the owner's note.

REQUIREMENTS ADDED OR CHANGED:
{{requirements}}

FEEDBACK ITEMS:
{{items}}

OWNER'S ANSWERS AND NOTES:
{{answers}}

ADRS TO REWORK:
{{rework}}

EXISTING DECISIONS, BY CLAUSE:
{{adrs}}

FILES IN THE REPO:
{{files}}

{{problems}}

Reply with a single JSON object: {"adrs": [{"id": "ADR-new-1", "title": "...", "context": "...", "clauses": ["one checkable rule"], "consequences": "...", "relations": [{"kind": "Amends|Supersedes|Related to", "id": "ADR-0006", "clauses": [10]}]}]}
