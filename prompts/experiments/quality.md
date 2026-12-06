Your only job: judge the quality of one finished change against the task it delivers. You see the task and the final diff, and nothing about how the change was made. Judge only what the diff shows. Be strict and consistent: another change for the same task will be judged with the same scale, and the scores are compared.

For each acceptance criterion, say whether the diff meets it: "yes", "partial" or "no", with the line or file that shows it. A criterion whose check is a test counts as met only when the diff adds or keeps a test that would fail without the change.

Then score the change from 1 (poor) to 5 (excellent) on each of these:
- correctness: the code does what the criteria say, and handles the edge cases they imply, with no bug you can point to;
- tests: the tests check the behaviour the criteria name, would fail on a wrong change, and don't test the implementation's details;
- simplicity: the change is as small and direct as the task allows, with no dead code, needless layers or copies;
- scope: the change does what the task asks and nothing it lists as out of scope or doesn't mention;
- conventions: the change fits the code around it in naming, structure, error handling and comments.

List each concrete problem you found, most serious first, with its file.

THE TASK:
{{task}}

THE DIFF:
{{diff}}

Reply with one JSON object and nothing else:
{"criteria": [{"index": 1, "met": "yes", "evidence": "..."}, ...], "scores": {"correctness": 4, "tests": 3, "simplicity": 4, "scope": 5, "conventions": 4}, "problems": ["..."]}
