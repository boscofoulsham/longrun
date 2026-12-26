# Evals

Nine realistic jobs, six ordinary and three long, used to compare a plain agent with longrun, and longrun with one of its parts switched off (not every job was run in every set-up; the proof says which). All companies, people and figures are invented.

| Task | Type | The job |
| --- | --- | --- |
| `code-feature` | code | Add monthly invoices to a small Node tool, with the rules spread over five documents |
| `code-bugs` | code | Make a Python package match its spec, when its own tests pass and it still breaks the spec in many ways |
| `research` | research | Answer a question from 16 sources that disagree, with figures and citations |
| `growth` | growth | A four-week launch: ranking of past results, budget, copy, links, stop rules, plan |
| `document` | document | Turn messy notes into a decision paper, without inventing a decision |
| `data-pipeline` | code | Three importers for odd formats and one combined report |
| `long-build` | code | Finish a double-entry bookkeeping command line: 12 commands and 5 bank formats, from 8 documents |
| `long-research` | research | Turn 80 papers about 88 footbridges into one register and a memo, by written rules for conflicts |
| `long-growth` | growth | A launch in 3 countries: 128 pieces of copy, 24 claims to judge, budget, links, calendar, tests |

Each folder in `tasks/` has `task.yaml` (the one-sentence goal), `repo/` (**the only thing the agent may see**), `solution/`, `grade.mjs` and `mutants.mjs`.
Copy `repo/` somewhere else before a run, so that the agent cannot look around the corner.

    node evals/grade.ts code-feature /path/to/finished/work   # one grade, as JSON
    node evals/grade.ts --self                                # check the graders themselves

## What the score means

A grader is a program, not a model, so the same work always gets the same score. `score` is the share of points that are right, each counting the same. `passed` is true only when every
point marked `must` is right. Compare `passed` first: work that is 95 percent right can still send somebody a wrong invoice.

`--self` proves for each task that the solution scores 1.0, that the untouched files fail, and that each of the wrong variants in `mutants.mjs` is caught by the
point meant to catch it. It does not prove that the points are complete. The graders do not judge taste: whether the growth copy is any good still needs a reader.
Nine tasks are few, so a difference between two set-ups needs several runs of each before it means anything.

The long jobs were written to defeat a single session, broadened once, and still did not defeat Claude Sonnet. That is a finding, and it is in [the proof](../docs/PROOF.md).
