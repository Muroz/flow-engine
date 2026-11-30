Change the requirement list so it answers the feedback items, using the owner's answers. The existing list stays: you add, reword or supersede, and every requirement you don't name stays exactly as it is.

Rules:
- **Added:** a new requirement gets a placeholder id, "R-new-1", "R-new-2" and so on; code assigns the real ids. One or two sentences each, testable, with an area and a priority of "mvp" or "later".
- **Reworded:** change an existing requirement's text only when the feedback changes what it promises, such as an exception to a rule. Give its full new text.
- **Superseded:** when a new requirement replaces an existing one, name both: the old id and the new one ("by"). Never delete a requirement.
- **Scope:** add nothing the feedback and answers don't ask for.

FEEDBACK ITEMS:
{{items}}

OWNER'S ANSWERS AND NOTES:
{{answers}}

CURRENT REQUIREMENTS:
{{requirements}}

DECISIONS:
{{adrs}}

{{problems}}

Reply with a single JSON object: {"added": [{"id": "R-new-1", "title": "...", "text": "...", "area": "...", "priority": "mvp|later"}], "reworded": [{"id": "R-19", "text": "..."}], "superseded": [{"id": "R-33", "by": "R-new-1", "note": "as fetch on refresh"}]}
