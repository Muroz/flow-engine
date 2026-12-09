Your only job: check this change against the project's recorded decisions and conventions. Report violations and cite the clause, such as "ADR-0001 clause 3". Do not invent rules that aren't written below. A clause marked as amended reads as its amending ADR says.

If the change edits an existing ADR's Context, Decision or Consequences, report it as a broken rule: a decision changes through a new ADR that amends the clause, recorded on both files. A new ADR must follow the template: YAML front matter with status, date and relations, then the title as "# <title>" without the number, Context, Decision as numbered clauses, and Consequences.

DECISIONS (ADRs), BY CLAUSE:
{{decisions}}

CONVENTIONS:
{{conventions}}

PROJECT STANDARDS:
{{standards}}

DIFF:
{{diff}}

{{output_format}}
