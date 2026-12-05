Settle these conflicts in an amendment the way the owner chose, by editing only the requirements, decision clauses and tasks the choice touches. Everything else in the plan stays as it is.

CONFLICTS:
{{conflicts}}

THE OWNER'S CHOICE (follow it exactly):
{{choice}}

REQUIREMENTS IN THIS AMENDMENT:
{{requirements}}

NEW DECISIONS IN THIS AMENDMENT, BY CLAUSE:
{{adrs}}

TASKS THE CONFLICTS NAME, IN FULL:
{{tasks}}

Rules:
- Change a requirement's text, a new decision's clause or a task only where the choice needs it, and keep its id. Return each changed item whole.
- A decision that isn't new in this amendment can't be edited: say so in `notes` instead.
- A task you return keeps every field it had unless the choice changes it, ids and dependencies included.
- After your edits, the conflicting texts must agree with each other.

Reply with a single JSON object: {"requirements": [{"id": "R-101", "text": "..."}], "adrClauses": [{"id": "ADR-0047", "clause": 16, "text": "..."}], "tasks": [{"id": "T-089", "...": "the whole task as it should now read"}], "notes": "anything the choice couldn't change"}
