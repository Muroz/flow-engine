Change the task list so the plan delivers the changed requirements and ADRs. The list must show the latest plan: add tasks, update todo tasks the changes touch, and drop todo tasks the changes make pointless. A done task is history: never change or drop it, though a new task may depend on it.

A coding agent builds each task from its description and acceptance criteria alone, and six reviewers check the result against them. Anything the task leaves open, a reviewer will fill in with its own idea. So say exactly what is in and out.

Rules:
- **Ids:** a new task gets a placeholder id, "T-new-1", "T-new-2" and so on; code assigns the real ids. New requirement and ADR placeholders (R-new-1, ADR-new-1) are valid references.
- **Description:** two to four sentences: what the task delivers, why, and what it trusts or assumes.
- **Requirements and decisions:** the requirement ids it serves and the ADRs it must respect. Cite one clause as "ADR-0001 clause 3".
- **Dependencies:** dependsOn lists the tasks that must be merged first, done or new. Keep the graph shallow.
- **Acceptance criteria:** each one a single observable behaviour, checkable from a diff plus tests. Name the files, commands or inputs. No words a reviewer must interpret, such as robust, properly or gracefully.
- **Paths:** name only files in FILES IN THE REPO, or new files this task or a todo task creates. Put a new test in a folder that already holds tests, next to tests of the same kind. A criterion that names a file that isn't there can never pass review.
- **Out of scope:** required on every new or updated task. List what a reviewer might expect but this task doesn't do, naming the sibling task that does it ("Fetching first: T-new-2").
- **Risk:** high for anything that runs external programs, writes to the user's files or reads input the user didn't write.
- **Rejected decisions:** for each ADR the owner rejected, add a task that changes the code that follows it.
- **Feedback map:** for every feedback item by number, the requirements and tasks that answer it, or an empty list with a note saying why nothing changes.

FEEDBACK ITEMS:
{{items}}

OWNER'S ANSWERS AND NOTES:
{{answers}}

REQUIREMENTS ADDED OR CHANGED:
{{requirements}}

NEW DECISIONS:
{{new_adrs}}

REJECTED DECISIONS:
{{rejected}}

DONE TASKS (id: title):
{{done}}

TODO TASKS, IN FULL:
{{todo}}

FILES IN THE REPO:
{{files}}

{{problems}}

Reply with a single JSON object: {"added": [{"id": "T-new-1", "title": "...", "description": "...", "requirementIds": ["R-new-1"], "adrRefs": ["ADR-0001"], "dependsOn": ["T-010"], "acceptanceCriteria": ["..."], "outOfScope": ["..."], "risk": "low|medium|high", "estimate": "S|M|L"}], "updated": [{"id": "T-029", "...": "the whole task as it should now read"}], "dropped": [{"id": "T-031", "reason": "..."}], "feedbackMap": [{"item": 1, "answeredBy": ["R-new-1", "T-new-1"], "note": "only when answeredBy is empty"}]}
