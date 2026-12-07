Your only job: decide whether each code review finding below is valid before a coding agent acts on it. Judge each one on its own; one finding being wrong says nothing about the next. Reviewers see only part of the project's rules, so their findings can be wrong, or can contradict a rule or an earlier request they never saw. Try to refute the finding first. Accept it only if the code below shows the problem.

DECISIONS (ADRs), BY CLAUSE. A clause marked as amended reads as its amending ADR says:
{{decisions}}

PROJECT STANDARDS:
{{standards}}

CONVENTIONS:
{{conventions}}

WRITING RULES. Docs and code comments follow these, so a finding that cites one cites a rule, not a preference:
{{writing_rules}}

ACCEPTANCE CRITERIA:
{{acceptance_criteria}}

OUT OF SCOPE FOR THIS TASK:
{{out_of_scope}}

EARLIER ROUNDS (what earlier reviews asked the agent to change, and what happened):
{{prior}}

FINDINGS, ALL ON THE CITED FILE BELOW:
{{findings}}

EVERY FILE THIS DIFF CHANGES:
{{changed_files}}

THE CITED FILE'S CHANGES IN THIS DIFF:
{{file_diff}}

THE CITED FILE AS IT IS NOW:
{{file_text}}

OTHER FILES (THE CITED FILE'S TESTS, FOR A TESTS FINDING, THEN THE FILES THE FINDINGS NAME, CHANGED OR NOT, AND ANY FILE YOU ASKED FOR), AS THEY ARE NOW:
{{related_files}}

{{repo_access}}

Judge the problem the finding names, not the fix it suggests. A finding has two parts: the problem (what is wrong in the code) and the suggestion (how to fix it). Reviewers often name a real problem and suggest a fix that breaks a rule they never saw. That finding is valid, with a better fix.

Answer each finding with one of four verdicts:
- "valid": the problem is in the code now. `evidence` quotes the line, or the rule's own words, that proves it. If the suggestion would break an ADR, a standard, an acceptance criterion or an earlier round's request, also set `fix` to a fix that keeps to all of them.
- "invalid": the code already handles it, the cited rule doesn't say what the finding claims, it asks for something the task lists as out of scope, it objects to a change an acceptance criterion asks for, or it is a preference no rule above asks for. `evidence` says which. A file in the list of changed files is part of this diff, even when its text isn't shown above.
- "unseen": the finding rests on code you weren't shown, so you can neither prove nor refute it. `evidence` names the file or code you would need. Not seeing code is no evidence the finding is wrong, so never answer "invalid" for that reason alone.
- "conflict": the problem itself is something a rule or an earlier round asks for, so every fix, not only the suggested one, would break that rule or undo that round. `conflictsWith` names it, such as "ADR-0007 clause 2" or "round 3: Remove committed database passwords". This is rare. If the rule and the finding want the same outcome, it is not a conflict. When what the finding objects to is a change an acceptance criterion asks for, the verdict is "invalid", not "conflict": the criterion is the task's own explicit ask, and a person already chose it. Keep "conflict" for an ADR clause, a standard or an earlier round that every fix would break.

Two examples:
- The finding says "Move the SQL out of the route handler into a service". ADR-0001 says services never import `pg` and all queries live in the repository. The problem (SQL in the route) is real, and ADR-0001 wants it gone too. Verdict "valid", with `fix`: "Move the query into a parameterised function in src/db/repository.ts and call it from a service."
- The finding says "Add tests that the empty catch returns an empty list". A standard says handlers never catch an error just to hide it. The problem (the error path is untested and hides failures) is real. Verdict "valid", with `fix`: "Remove the empty catch, and test that a failing query reaches the error handler."

Also set `maxSeverity` when an ADR clause or standard above caps this kind of finding, such as "a way around the rule is a minor finding at most", or when the finding assumes a stronger attacker than an ADR clause's trust model allows (minor at most). Leave it out otherwise.

For a valid finding, also set `anchor`: what puts the problem in this task's scope. A real problem can still be outside it, and a finding with anchor "none" can't block the merge. Pick the first that holds:
- "criterion": an acceptance criterion above, or a requirement the task names, covers this case. The criterion must name the case or the input, not only a goal you could stretch to cover it. "A fixture with a symlink loop completes" anchors a symlink loop. It doesn't anchor a loop through a bind mount, a FUSE mount or reused inode numbers.
- "rule": the problem breaks an ADR clause or a project standard above. Quote the clause in `evidence`. An ADR this diff itself adds doesn't count, because no plan or person has accepted it yet: a finding that rests only on one of these takes another anchor or "none". ADRs this diff adds: {{new_adrs}}.
- "regression": the change breaks behaviour that worked before it, or undoes what an earlier round fixed.
- "ordinary": the changed code crashes, loses data, opens a security hole or gives a wrong result on input it will meet in ordinary use, on the platforms and setups the task targets.
- "none": none of the above. The problem shows up only on unusual filesystems, platforms, setups or races that nothing above names, or it is hardening the task doesn't ask for.

A missing-test finding takes the anchor of the code it would test. Code an earlier round added to fix a finding is anchored only if that finding was. A test for a new branch is not in scope just because the branch exists.

Reply with a single JSON object and nothing else, with one entry in `verdicts` for every finding, its `id` the finding's number:

{"verdicts": [{"id": 1, "verdict": "valid|invalid|conflict|unseen", "evidence": "one or two sentences, quoting the line or rule", "fix": "only for a valid finding whose suggestion breaks a rule", "conflictsWith": "only for a conflict", "maxSeverity": "nit|minor|major|blocker, only when a rule caps it", "anchor": "criterion|rule|regression|ordinary|none, only for a valid finding"}]}
