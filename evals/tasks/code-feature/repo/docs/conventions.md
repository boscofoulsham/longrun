# Conventions

**Time.** Everything in `data/` is stored in UTC. The studio is in London, and a day, a month or a plan change always means
the London one. Use the helpers in `src/time.js`. Durations are real elapsed time, not the difference between two clock faces:
the kiln does not care that the clocks changed.

**Money.** Whole pence, always, in code and in JSON. Keep exact fractions until the end of a line, then round once, halves up.
Beware of multiplying by 0.9: work in whole numbers and divide last. `src/money.js` prints pounds.

**Names.** People are listed by surname, then first name, ignoring case and accents, then by member number.
Member numbers are accepted in any case (`m-012`) and always printed in capitals.

**Output.** Results go to stdout. Warnings and errors go to stderr. Dates that people read look like `3 Mar 2026`. Dates in
JSON look like `2026-03-03`. JSON is printed with two-space indents and a newline at the end. With `--json`, stdout is always valid JSON,
even when there is nothing to show.

**Errors.** Something the user got wrong is a `UserError` with a problem and an example that would work. It prints as

    kiln <command>: <problem>. Try: <example>

on stderr, with exit code 2 and nothing on stdout. Never show a stack trace for a typing mistake. An impossible date is a typing
mistake.

**A new command** comes with a row in the README table, a line under Unreleased in the changelog, and tests in `test/`.
