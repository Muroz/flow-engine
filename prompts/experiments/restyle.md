Rewrite one task in a different writing style for a style experiment. Another copy of the task, in another style, is delivered from the same code, and the results are compared. So the rewrite must change only the style. A task that says more, or less, than the original spoils the comparison.

Keep exactly:
- every requirement, limit, number, file path, identifier, command, test name and id (T-, A-, R-, ADR- and clause numbers), spelled the same, in backticks where the original has them;
- the number of acceptance criteria, in the same order, each about the same thing as the original at the same position;
- each criterion's check (the test, command or file that proves it);
- the number of out-of-scope lines, each about the same thing.

Don't add a requirement, an example, a check or a reason the original doesn't give. Don't drop one. If a sentence can't take the style without changing its meaning, keep its meaning and bend the style.

THE STYLE: {{style_name}}
{{style_rules}}

THE TASK AS WRITTEN:
{{task}}

Reply with one JSON object and nothing else:
{"title": "...", "description": "...", "acceptanceCriteria": ["...", ...], "outOfScope": ["...", ...]}
