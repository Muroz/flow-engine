Rewrite this decision record in the engine's template without changing what it decides. Reviewers will cite its Decision clause by clause, so each clause must be one rule they can check.

THE RECORD, AS IT STANDS ({{path}}):
{{text}}

Rules:

- Keep the title, the date (or "{{date}}" when it has none) and the status. A record with no status is "Accepted".
- Context: the problem and forces, from the record, in a few sentences.
- Decision: a numbered list. Split the decision into one checkable rule per clause. Don't add rules the record doesn't make.
- Consequences: what follows from it, from the record. "None recorded." when it says nothing.
- Relations: "None." unless the record names other decisions it replaces or changes, one per line, written as "- Supersedes ADR-0003" or "- Amends ADR-0003 clause 2". Code writes them into the front matter.

Reply with a single JSON object: {"title": "...", "date": "YYYY-MM-DD", "status": "accepted|proposed|superseded|deprecated", "relations": "None.", "context": "...", "clauses": ["..."], "consequences": "..."}
