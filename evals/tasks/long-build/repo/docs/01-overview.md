# 1. Overview

    tally [--book DIR] [--json] COMMAND ...

| Command | Section |
| --- | --- |
| `accounts`, `accounts add`, `accounts close`, `show`, `check` | 2 |
| `post`, `reverse` | 3 |
| `import` | 4 |
| `rules list`, `rules test` | 5 |
| `close`, `reopen`, `year-end` | 6 |
| `query` | 7 |
| `report` | 8 |
| `help` | prints one line for each command, starting with its name; exit code 0 |

## Options

- `--book DIR` says where the book is. Without it, the environment variable `TALLY_BOOK` is used, and without that the folder `./book`.
- `--json` asks for JSON on standard output, one document, in the shape each section gives. Text is meant for people, JSON for scripts.
- `--book` and `--json` may stand anywhere on the command line, before or after the command.
- An option's value follows it as the next argument (`--date 2025-04-30`) or after an equals sign (`--date=2025-04-30`). A value may start with a
  minus sign: `--amount -12.50` is an amount, not an option.
- An option the command does not have, an option given twice, a missing value, a missing or surplus argument and an unknown command are all `E-USAGE`.

## Exit codes and errors

| Exit code | Meaning | Codes |
| --- | --- | --- |
| 0 | done | |
| 1 | understood, but the book does not allow it | every code that is not listed below |
| 2 | the command line is wrong | `E-USAGE`, `E-AMOUNT`, `E-QUERY` |
| 3 | the book itself is damaged | `E-BOOK`, `E-RULE` |
| 4 | a bank file cannot be used | `E-IMPORT` |

An error is one line on standard error, `tally: CODE: message`, and nothing on standard output. With `--json` the line on standard error is
`{"error":{"code":"E-DATE","message":"..."}}` instead. Where these documents give the wording of a message, it is used exactly as given; words in capitals in a
message stand for the value.

**A command that fails changes nothing.** Every file in the book is byte for byte what it was, also when the problem only shows up at the last of 300 transactions.

## Dates

Dates are written `2025-04-30` and months `2025-04`. A date that does not exist, such as `2025-02-30`, or is written any other way is `E-DATE`
(`not a date: 2025-02-30`), wherever on the command line it appears, except inside a query (section 7). A month is `E-DATE` with `not a month: 2025-13`.
tally never looks at the clock.

## Money

- The currencies and their decimals: GBP 2, EUR 2, USD 2, JPY 0, KWD 3. Any other currency on the command line is `E-CURRENCY` (`unknown currency: XYZ`).
- An amount is typed as `1234.5`, `1234.50` or `1,234.50`, with a minus in front if it is negative. Commas are only allowed between groups of three
  digits, so `12,34.00` is wrong. Wrong amounts are `E-AMOUNT` (`not an amount: 12,34.00`).
- More decimals than the currency has is `E-AMOUNT` as well (`too many decimals for JPY: 12.5`), also when the extra decimals are zeros.
- Whenever something is rounded it is to the nearest minor unit, and exactly half is rounded **away from zero**: 0.125 becomes 0.13 and -0.125 becomes -0.13.
  Rates such as 0.8555 are exact decimals; do not let binary floating point decide which side of the half they are on.
- In JSON and CSV an amount is a string with all its decimals and no commas: `"-1234.50"`, `"0.00"`, and for JPY `"1500"`. In text it has commas: `-1,234.50`.
  There is no negative zero.
