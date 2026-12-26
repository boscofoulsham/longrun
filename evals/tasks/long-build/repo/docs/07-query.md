# 7. Queries

    tally query EXPRESSION [--sort FIELD,-FIELD] [--limit N] [--csv]
    tally query "account = 6000..6999 and not tag = shipping and size > 100"
    tally query "date = 2025-05 | sum by account"

A query picks **lines** of entries, not whole entries. An empty expression picks all.

## Expression

Comparisons are joined with `and`, `or`, `not` and parentheses; `not` binds tightest, then `and`, then `or`. Fields and these words may be in upper or lower case. A comparison is a field, an operator and a value, with or without spaces in between. A value is a word without
spaces, quotes, parentheses, commas, `|`, `=`, `!`, `<`, `>` or `~`, or it is in double quotes, where `\"` is a quote and `\\` a backslash.

| Field | Means | Operators |
| --- | --- | --- |
| `entry` | number of the entry | `= != < <= > >=` |
| `date` | date of the entry | `= != < <= > >=` |
| `account` | code of the account | `= !=` |
| `name` | name of the account | `= != ~` |
| `type` | type of the account | `= !=` |
| `amount` | `base`, with its sign | `= != < <= > >=` |
| `size` | `base` without its sign | `= != < <= > >=` |
| `currency` | currency of the line | `= !=` |
| `text` | text of the entry | `= != ~` |
| `ref` | ref of the entry | `= != ~` |
| `tag` | tags of the entry | `= !=` |
| `kind` | kind of the entry | `= !=` |

- `~` means contains. Text of any sort is compared without regard to upper and lower case.
- `!=` is always the exact opposite of `=`. So `tag != rent` picks lines of entries that do not have the tag, those without tags included.
- `ref = none` picks lines without a ref, `tag = none` lines without tags. Nothing contains anything if there is no ref.
- `account = 62*` picks codes that start with 62; `account = 6000..6199` picks a range, both ends included. A range also works for `date`, with days or months.
- A date can be a day or a month. `date = 2025-05` is the whole month, `date < 2025-05` is before it starts, `date <= 2025-05` up to its last day, `date > 2025-05` after its last day, `date >= 2025-05` from its first. In a range, the first month counts from its first day and the last to its last.
- `field in (A, B, C)` is the same as `=` with any one of the values, and works for every field; each value can be anything that `=` takes.

## Mistakes

All are `E-QUERY`, with the message `column N: WHAT`. Columns count characters from 1. The first mistake from the left is reported; when the expression stops too early, the column is one past its last character. WHAT is one of:

- `expected a field` where a comparison, `not` or `(` should start; `unknown field "X"` if there is a word there but it is no field
- `expected an operator` after a field; `"~" does not work on amount` for an operator the field does not have
- `expected a value` after an operator; `"X" is not a date`, `is not a number`, `is not an account` for a value that does not fit `date`, `entry`, `amount` or `size`, `account` (both ends of a range have to be right)
- `expected ")"` for a parenthesis or list that is not closed; `unexpected "X"` for a word or sign left over after a complete expression
- `unclosed quote`, at the opening quote

## Totals

`| sum by FIELD` at the end gives one row for each value of `account`, `type`, `month`, `kind`, `currency` or `tag`, in ascending order, instead of the lines. The part before the `|` can be empty, as in `| sum by type`. With `tag`, a line counts once under each tag of its entry, or under `none`. Anything else after `|` is `E-QUERY` at the wrong word: `expected "sum by"`, or
`cannot sum by "X"`.

## Output

Lines come in journal order. `--sort` takes any of the fields except `tag`, separated by commas, with `-` for descending; lines that are equal stay in journal order. Lines without a ref come first, or last with `-ref`. A wrong field is `E-USAGE`. `--limit N`, a whole number above zero, cuts off what is shown, but **count and total are always those of everything picked**.
Neither option works together with a `sum by` (`E-USAGE`).

- JSON for lines: `{"count":2,"total":"-40.00","rows":[{"entry","date","account","name","amount","currency","text","ref","tags","kind"}]}`, where `amount` is `base` and `currency` is that of the line.
- JSON for totals: `{"count":2,"total":"-40.00","groups":[{"key":"6200","count":2,"total":"-40.00"}]}`. Count and total at the top count every line once, also by tag.
- `--csv` for lines: a header `entry,date,account,name,amount,currency,text,ref,tags,kind` and one row each, tags separated by spaces, cells quoted only where needed. For totals: `key,count,total`. `--csv` with `--json` is `E-USAGE`.
- Text is free in form, but shows for lines entry, date, account, amount and text, and ends with `COUNT lines, total AMOUNT` (`2 lines, total -1,040.00`).
