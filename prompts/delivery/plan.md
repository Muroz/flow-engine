Write a short implementation plan for this task. It will be executed by a coding agent and skimmed by a busy human, so keep it concrete.

TASK: {{task}}

ACCEPTANCE CRITERIA:
{{acceptance_criteria}}

OUT OF SCOPE (don't plan for these):
{{out_of_scope}}

DECISIONS TO RESPECT, BY CLAUSE:
{{adrs}}

PREVIOUS PLAN AND THE OWNER'S NOTES ON IT (follow the notes):
{{feedback}}

WHAT THE CODING AGENT CAN RUN. Every other command is denied, and nobody can approve one during the run:
{{agent_commands}}

Check each acceptance criterion against that list. List a criterion in `toolGaps` only when the agent can't meet it with those commands, and name the command it would need, such as "Parser tests on recorded fixtures: needs git to build scratch repos, and no listed command can run a script". A listed command that runs a script file covers anything a script can do, so it is no gap. Leave the list empty when there is none.

Reply with a single JSON object: {"summary": "one or two sentences", "steps": ["3–7 concrete steps, each naming the file or module it touches, and the ADR clause it follows where one applies, such as (ADR-0001 clause 2)"], "toolGaps": ["criterion: the command it needs"]}
