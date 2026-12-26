# Working on tally

- Node 20 or later, ES modules, nothing from npm. `package.json` has no dependencies and stays that way.
- Every command has a file of its own in `src/commands/`, named after the command (`src/commands/post.js`, `src/commands/year-end.js`).
  Code that two commands need goes in `src/`.
- Tests use `node:test`, live in `test/` and run with `npm test`. Each command has at least one test. The tests that are there keep passing.
- Tests never write inside `sample/`. Copy the book to a temporary folder first.
- Amounts are never added up as floating-point numbers. Use whole minor units (pence, fils).
- Every change that a user would notice gets a line in `CHANGELOG.md` under `## Unreleased`. A new command is named there as `` `tally post` ``.
