---
name: code
description: Change software so it does what was asked and nothing else breaks.
words: [code, bug, fix, implement, refactor, function, class, module, api, cli, endpoint, test, script, library, package, parser, crash, compile, app, component, database, query, schema, migrate, upgrade, dependency, regex, typescript, javascript, python, rust, ci, lint, type error, stack trace, pull request, command line, web page, server]
---
## Plan
- Find how the project builds and tests itself, and run its tests now to learn what already fails.
- Find every caller of what will change, and the conventions of the code around it.
- Protect existing tests, unless the goal itself changes what they assert.

## Done
- The new behaviour, checked by calling the real entry point with inline input and comparing exact output. One line per behaviour, with the edge and error cases the request names.
- Existing behaviour is kept: the existing test suite, type check and lint pass, if the project has them.
- New tests cover the change and would fail without it (judged).
- README, help text or docs are updated if what a user sees has changed.

## Check
- Try inputs the tests do not: empty, repeated, very large, wrong type, non-ASCII.
- Look for special cases that only satisfy the checks, weakened tests, swallowed errors and unrelated edits.
