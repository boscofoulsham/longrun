# 2. The book

A book is a folder with five files. All are UTF-8. Lines end in LF or CRLF.

## book.json

    { "name": "Brackwater Kilns Ltd", "base": "GBP", "yearStart": "04", "firstMonth": "2025-04", "closedTo": null, "yearsClosed": [], "reopened": [],
      "accounts": { "suspense": "9999", "rounding": "7900", "fx": "7910", "retained": "3100", "vatInput": "1500", "vatOutput": "2200" } }

`base` is the currency the books are kept in; it is not always GBP. `yearStart` is the month in which the financial year starts. `firstMonth` is the first month of the book. `closedTo` is the
last closed month, or null. `accounts` says which account plays which part. Fields tally does not know are kept when the file is written.

## accounts.csv, rates.csv, vat.csv

Ordinary CSV: a cell may be in double quotes, and then may hold commas and doubled quotes. The first line that is not blank or a comment names the columns,
which can come in any order. Blank lines and lines starting with `#` are skipped. Spaces around an unquoted cell do not count.

- `accounts.csv`: `code,name,type,currency,status`. A code is four digits. The type is `asset`, `liability`, `equity`, `income` or `expense`; the status is `open` or `closed`.
  An empty currency means the base currency and an empty status means open.
- `rates.csv`: `date,currency,rate`, the value of one unit of the currency in the base currency. Lines are in no particular order. If a date and currency appear twice, the later line counts.
- `vat.csv`: `code,percent,from`. A code can have several lines; the one that counts is the one with the latest `from` on or before the date of the entry.

## rules.txt

See section 5. A book without this file has no rules. The other four, `journal.jsonl` included, must be there.

## journal.jsonl

One entry on each line, as JSON, in the order they were posted. Entries are only ever added at the end; nothing already there is changed.

    {"n":7,"date":"2025-04-09","kind":"normal","text":"Shelf props","ref":"INV-88","tags":["studio"],"reverses":null,"import":null,"lines":[
     {"account":"5000","amount":"100.00","currency":"GBP","base":"100.00","vat":"S"},
     {"account":"1500","amount":"20.00","currency":"GBP","base":"20.00","vatOf":"S"},
     {"account":"1000","amount":"-120.00","currency":"GBP","base":"-120.00"}]}

(shown on several lines here, one line in the file). `n` counts up from 1 without gaps. Debits are positive and credits negative. `amount` is in the line's own `currency`, `base` is the same in the base currency.
`kind` is `normal`, `reversal`, `import`, `revaluation` or `closing`. `ref` is null when there is none. `reverses` is the number of the entry that a reversal undoes.
`vat` is on a line that VAT was worked out on, `vatOf` on the VAT line that resulted. `import` is `{"format":"harbour","text":"..."}` for an imported entry, with the text the bank gave.

## Damage

A file that is missing, a line of the journal or a `book.json` that is not JSON, a CSV line with the wrong number of cells, a missing column, or a value that breaks the rules above (a type
that does not exist, a rate that is not a positive number) is `E-BOOK`, with the message `FILE:LINE: what is wrong`, or `FILE: what is wrong` when no single line is to blame.
A command only has to notice damage in the files it uses.

## Commands

**`accounts [--type TYPE]`** lists the accounts in code order. As text: code, name, type, currency and status with two spaces between them. As JSON:
`{"accounts":[{"code","name","type","currency","status"}]}`. An unknown type is `E-USAGE`.

**`accounts add CODE NAME TYPE [CURRENCY]`** adds an open account at the end of `accounts.csv`. A wrong code or type is `E-USAGE`. A code that is in use is `E-ACCOUNT` (`account CODE already exists`).
**`accounts close CODE`** marks an account closed. Refused with `E-ACCOUNT` if it does not exist (`no account CODE`), if it is closed already (`account CODE is closed`), if
`book.json` gives it a part to play (`account CODE is used by the book`), and with `E-BALANCE` if its balance in its own currency or in base is not zero (`account CODE holds AMOUNT CURRENCY`, amount as in JSON; its own
currency is looked at first). The office keeps notes in this file, so both commands leave every other line, comments and column order included, exactly as it was. Both print
`added CODE` or `closed CODE`; as JSON `{"account":{...}}` with the five fields.

**`show N`** prints one entry. As JSON it is the entry as it is in the journal, plus `"reversedBy"`: the number of the entry that reversed it, or null. No such entry is `E-ENTRY` (`no entry N`). The text form is free, but has the
number, date, text and all accounts and amounts.

**`check`** reads the whole journal and lists every problem, in entry order and for one entry in the order of this table:

| Code | Problem |
| --- | --- |
| `NUMBER` | `n` is not one more than the line before (the first is 1) |
| `DATE` | the date does not exist or is before `firstMonth` |
| `LINES` | fewer than two lines |
| `ACCOUNT` | a line uses an account that does not exist |
| `BALANCE` | the `base` amounts do not add up to zero |
| `REF` | the ref is already used by an earlier entry that had not been reversed by then |
| `REVERSAL` | a reversal of an entry that does not exist, comes later or was reversed before |

As text, one line each: `entry N: CODE`, or `ok: 214 entries`. As JSON `{"ok":false,"entries":214,"problems":[{"entry":12,"code":"BALANCE"}]}`. An entry has each code at most once. The exit code is 3 when there are problems; the list still goes to standard output.
