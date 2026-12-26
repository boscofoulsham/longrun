# 4. Bank imports

    tally import FORMAT FILE --account CODE [--dry-run]

`FORMAT` is `harbour`, `nordbank`, `mt940`, `cardfile` or `paylane`; any other is `E-USAGE`. `--account` is the account in our books that the file belongs to. It has to exist and be open (`E-ACCOUNT`, worded as in
section 3) and be an asset or a liability (`E-ACCOUNT`, `account 4000 is not a bank account`).

## What every format has in common

Each transaction becomes one entry of kind `import`: first the line on the bank account (money in is positive, money out negative), then the other side, which the rules in section 5 decide. Foreign currency, VAT and rounding work as in section 3.

- **Text**: every run of spaces, tabs and line breaks becomes one space, and both ends are trimmed. This is the text in `import.text`, and the entry's text unless a rule changes it.
- **Order**: by date, oldest first. Transactions of one day stay in the order in which they happened, which is not always the order in the file.
- **Zero**: transactions of zero are left out and not counted anywhere.
- **Duplicates**: exports overlap, so a transaction already in the book is skipped. It is the same if the bank account, date, amount and import text (upper and lower case alike) are the same. But two identical
  payments on one day do happen: if the file has three of them and the book one, only the first of the three is skipped and two are posted. Entries that were reversed still count as being in the book.
- **Closed months**: if a transaction that would be posted falls in a closed month or before the book starts, the whole import is refused with `E-PERIOD` as in section 3. Duplicates and ignored transactions do not matter for this.
- **Currency**: if the file says which currency it is in and that is not the account's, the import is refused with `E-CURRENCY` (`file is in USD, account 1000 is in GBP`).
- **All or nothing**: any problem with any transaction means nothing is posted. A file that breaks its format's rules, or is not there, is `E-IMPORT`. If one line is to blame the message starts with `line N: `, counting the lines of the file from 1. The rest of the wording is free.

The result, as text: `imported 12, duplicates 3, ignored 1, suspense 2`. As JSON: `{"imported":12,"duplicates":3,"ignored":1,"suspense":2,"dryRun":false,"entries":[{...}]}`, the entries as they are in the journal.
`suspense` counts the imported entries that no rule placed. With `--dry-run` everything is checked and reported the same way, with the numbers the entries would get, but nothing is written; the text then starts with `dry run: `.

## harbour (Harbour Bank, current account)

CSV as in section 2 but without comments, sometimes with a byte order mark. A few lines about the account come first; the data starts after the line `Date,Type,Description,Paid out,Paid in,Balance`. **Newest first.** Dates are `30/04/2025`.

- Amounts may have commas and a pound sign. Exactly one of `Paid out` and `Paid in` is filled, otherwise the line is to blame.
- `Balance` is the balance after the transaction. An overdrawn balance is written `-12.00` or `12.00 OD`. Each balance has to be the one of the next older transaction plus or minus the amount; if not, the newer of the two lines is to blame.
- The text is `Description`, or `Type` where that is empty. A description in quotes can run over several lines; the row's number is that of its first line.

## nordbank (Nordbank, euro account)

Separated by semicolons and encoded in **Latin-1**. The first line is `Buchungstag;Valuta;Verwendungszweck;Betrag;Währung;Status`. Oldest first. Dates are `30.04.2025`.

- The date is the one under `Valuta`, not `Buchungstag`.
- Amounts are written `1.234,56`, with a minus either in front or behind: `-1.234,56`, `1.234,56-`.
- Rows with the status `vorgemerkt` are not final yet and are left out, uncounted. All others have `gebucht`.
- The last line starts with `Saldo` and is not a transaction.

## mt940 (the savings bank)

A line that starts with a tag such as `:61:` begins a field; lines that do not start with a tag continue the field before them. A line with only `-` ends a statement. One file can hold several statements. Other tags than these are skipped.

- `:60F:` is the opening balance: `C` or `D`, date `YYMMDD`, currency, amount. `:62F:` is the closing balance, the same way. `D` means below zero. Amounts have a decimal comma that is always there: `1250,`, `1250,5`, `1250,55`.
- `:61:` is a transaction: value date `YYMMDD`, then perhaps a booking date `MMDD`, then the mark, the amount, `N` with three more characters, and the reference. The value date counts. The marks are `C` money in, `D` money out,
  `RC` a credit taken back (money out), `RD` a debit taken back (money in).
- `:86:` straight after it is the text. The bank cuts it after 65 characters, in the middle of a word if need be, so its lines are joined with **nothing** in between. Without `:86:` the text is the reference, up to `//` if that is in it.
- For every statement, opening balance plus transactions has to be the closing balance; otherwise the `:62F:` line is to blame.

## cardfile (company cards)

Fixed columns, counted from 1. The first character says what the line is.

| Line | Columns |
| --- | --- |
| `H` | 2-9 date made, 10-12 currency |
| `D` | 2-9 date `YYYYMMDD`, 10-21 amount in minor units, 22 `D` for money out or `C` for money in, 23-47 shop, 48-51 category, 52-55 last digits of the card |
| `T` | 2-7 number of `D` lines, 8-21 total in minor units, 22 `D` or `C` |

The total is money in minus money out, as a size with `C` if it is zero or more and `D` if it is below. If the number or total does not match, the `T` line is to blame. The text is the shop and the card: `KILN FURNITURE DIRECT card 4417`. Oldest first.

## paylane (card payments in the web shop)

JSON: `{"currency":"GBP","items":[{"id","created","type","status","amount","fee","description"}]}`, in no particular order; in order of `created` is the order in which they happened.

- Only items with the status `settled` count; others are left out, uncounted.
- `amount` and `fee` are whole minor units and never negative. The type is `charge` (money in), `refund` or `payout` (money out). Any other type is `E-IMPORT` (`item ID: ...`).
- `created` has a time and an offset, `2025-04-30T23:40:00-05:00`. The date is the date **in UTC**, here the first of May.
- A fee above zero is a transaction of its own, money out, right after the item, with the text `Fee: ` plus the item's text.
