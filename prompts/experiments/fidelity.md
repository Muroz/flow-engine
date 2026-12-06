Your only job: check that a rewritten task means exactly what the original means. Only the writing style may differ. Compare them line by line.

A problem is any of these:
- a requirement, limit, number, path, identifier, command, test name or id that is missing, added or changed;
- a criterion or out-of-scope line whose meaning changed, became stricter or looser, or moved to another position;
- a check (the test, command or file that proves a criterion) that is missing or different;
- anything the rewrite adds that the original doesn't say.

Wording, sentence order inside one line, and the style's own words ("shall", "Given", "Verified by") are not problems.

ORIGINAL:
{{original}}

REWRITE:
{{rewrite}}

Reply with one JSON object and nothing else. List every problem; an empty list means the rewrite is faithful:
{"problems": ["criterion 3: the rewrite drops the limit of 2 retries", ...]}
