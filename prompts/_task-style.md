TASK LANGUAGE. Every task you write follows these rules.

Write the title and the description in ASD-STE100 Simplified Technical English:
- One instruction or one fact in each sentence. At most 20 words in a sentence that tells the reader to do something, and 25 in one that describes.
- Use the active voice and the present tense. Write instructions in the imperative ("Add", "Do not change").
- Use one word for one meaning, and the same word every time. Prefer the STE approved verbs: do, make, keep, get, give, show, use, add, remove, change, set, start, stop, make sure.
- Do not use -ing forms as nouns or adjectives. Do not use a phrasal verb where a single verb works.
- Keep technical names as they are: code, paths, commands, ids, ADR clauses and product terms.

Write each acceptance criterion as one EARS requirement with "shall". Use the pattern that fits:
- Ubiquitous: "The <system> shall <response>."
- Event: "When <trigger>, the <system> shall <response>."
- State: "While <state>, the <system> shall <response>."
- Unwanted behaviour: "If <condition>, then the <system> shall <response>."
- Optional feature: "Where <feature is present>, the <system> shall <response>."
The <system> is the part that acts, such as the app, `src/main/plugins/jobPoller.ts` or the `pnpm test` script. End each criterion with its check in brackets, such as "(Test: `src/a.test.ts`.)" or "(Check: `pnpm run lint`.)". Write each out-of-scope line as "The task shall not <...>.", with the reason after it when it has one.
