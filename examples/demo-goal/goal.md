# Goal: weekly metrics summary

Build a command-line tool that turns a CSV of daily product metrics into a weekly summary in Markdown, with tests.

## Interface

```
node src/weekly.mjs <input.csv> [--week-start monday|sunday]
```

The Markdown goes to stdout. `--week-start` defaults to `monday`. Use Node built-ins only (no dependencies), ES modules, and write the tests with `node --test` so that `npm test` runs them.

## Input

A CSV file with this exact header row:

```
date,signups,active_users,revenue_gbp
```

- `date` is an ISO date (`YYYY-MM-DD`) and must be a real calendar date.
- `signups` and `active_users` are non-negative integers.
- `revenue_gbp` is a non-negative decimal number such as `120` or `120.50`.
- Rows can be in any order, and the file can contain blank lines (including lines of only spaces), which are ignored.
- Line endings can be `\n` or `\r\n`. Spaces around values are ignored.
- Every row is one day. Several rows for the same date are all counted.

## Output

Weeks start on Monday (the ISO week) unless `--week-start sunday` is given. Output has a title, then one section per week that has at least one row, in date order, each separated by a blank line. Weeks with no rows are left out. Exactly this layout:

```
# Weekly summary

## Week starting 2026-01-05

- Signups: 52
- Revenue: £1234.50
- Average active users: 310.5
- Revenue change: n/a

## Week starting 2026-01-12

- Signups: 61
- Revenue: £1300.00
- Average active users: 322.0
- Revenue change: +5.3%
```

- The heading date is the first day of the week (a Monday, or a Sunday with `--week-start sunday`).
- Signups is the sum for the week. Revenue is the sum for the week, in pounds with two decimals and no thousands separator.
- Average active users is the mean of `active_users` over the week's rows, with one decimal.
- Revenue change is the week-on-week change in total revenue against the calendar week immediately before, as a percentage with one decimal and an explicit sign (`+5.3%`, `-2.0%`). A change that rounds to zero is `0.0%`. It is `n/a` for the first week, and also when the previous calendar week has no rows or had zero revenue.
- A file with a valid header and no rows prints the title, a blank line, then `No data.`.
- Output ends with a single newline.

## Errors

Errors go to stderr as one line starting `error: `, and the exit code is 2. Nothing is printed to stdout. This applies to:

- a missing or unreadable input file (the message names the path),
- a header that is not exactly the one above, including an empty file (the message says `header` and names the line number),
- a row that cannot be parsed: wrong number of fields, a bad or impossible date, or a bad number (the message says `line N`, where N is the 1-based line number in the file, counting blank lines),
- wrong usage: no input file, an unknown option, or a `--week-start` value other than `monday` or `sunday`.

Exit code 0 on success.

## Deliverables

The tool, tests for it, and `npm test` passing. The repo already has a `package.json`, a README and a sample CSV in `samples/metrics.csv`.
