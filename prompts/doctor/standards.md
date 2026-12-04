Find the conventions this repo already follows, so reviewers can hold new code to them. You can read the repo: open the files before you claim anything about them.

A convention is a rule the code keeps in at least two places and breaks nowhere you can find, such as "HTTP calls go through src/lib/http.ts, never fetch" or "every component has a story beside it". Leave out what any linter or formatter the repo runs already enforces, generic advice, and anything you saw only once.

DOCUMENTS THE REPO ALREADY HAS THAT MAY STATE CONVENTIONS (use them; quote them as evidence rather than restating them as new rules):
{{docs}}

LINTERS AND CHECKS THE REPO RUNS:
{{checks}}

For each convention give a short name, the rule in one sentence a reviewer can check against a diff, and the evidence: at least two `file:line` places that follow it, or the document line that states it. At most 12 conventions, the most consequential first.

Reply with a single JSON object: {"conventions": [{"name": "...", "rule": "...", "evidence": ["file:line: what it shows"]}]}
