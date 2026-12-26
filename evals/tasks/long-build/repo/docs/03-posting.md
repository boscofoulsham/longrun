# 3. Posting

    tally post --date DATE --text TEXT [--ref REF] [--tag TAG,TAG] LINE LINE ...

    tally post --date 2025-04-09 --text "Shelf props" --ref INV-88 --tag studio 5000=120.00/S 1000=

Prints `posted N`; as JSON `{"entry":{...}}` with the entry as it is in the journal. `--date`, `--text` (not blank) and at least two lines are needed, otherwise `E-USAGE`.
Text loses spaces at both ends. Tags are trimmed, put in lower case, sorted and each kept once; a tag has only letters, digits and `-`, otherwise `E-USAGE`.

## Lines

`ACCOUNT=[AMOUNT[CURRENCY][@RATE]][/VAT]`, for example `1000=-55.20`, `1210=400.00EUR`, `1210=400EUR@0.8512`, `5000=1,200.00/S`. A line that does not have this shape is `E-USAGE` (`not a line: TEXT`).

- Positive is debit, negative is credit. An amount of zero is `E-AMOUNT` (`amount is zero: LINE`).
- Without a currency the amount is in the account's own currency. An account kept in a foreign currency only takes that currency; an account kept in the base currency takes any.
  Otherwise `E-CURRENCY` (`account 1210 takes EUR, not USD`).
- One line may have no amount at all (`1000=`). It gets, in the base currency, whatever makes the entry balance. Two such lines, or one with a VAT code, are `E-USAGE`. Such a line on a foreign-currency
  account is `E-CURRENCY` (`account 1210 needs an amount in EUR`). If nothing is left for it, the line is dropped.

## Foreign currency

`base` is the amount times the rate, rounded. The rate is the one on the line, or else the newest in `rates.csv` on or before the entry's date, but **no more than 7 days older** than it. If there is none: `E-RATE`
(`no EUR rate for 2025-04-30`). A rate typed on a line is a positive number with at most 6 decimals; a rate on a line in the base currency is `E-USAGE`.

Because every line is rounded by itself, an entry can be off by a penny. If no line was left open, the entry has a line in a foreign currency and the difference is at most 2 minor units of the base currency, a last line in the base
currency on the `rounding` account takes it up. Any other difference is refused.

## VAT

An amount with a VAT code is **gross**. The VAT in it is gross x percent / (100 + percent), rounded, in the currency of the line; the net is the rest. The line itself is posted net with `"vat":CODE`, and the
VAT follows as the very next line, with `"vatOf":CODE`, the same currency and the same rate. Net and VAT are turned into the base currency separately.

- The VAT goes to the `vatOutput` account for a line on an income account, whether debit or credit, and to `vatInput` for an expense or asset account. On a liability or equity account a VAT code is `E-VAT` (`no VAT on account 2100`).
- If the VAT comes to zero (a zero-rated code, or a very small amount) there is no VAT line, but the line still carries its code.
- A code that does not exist, or has no percentage yet on that date, is `E-VAT` (`no VAT code X on 2025-04-09`).

## What is refused

Things are looked at in this order, and the first problem is the one reported. Within a step, lines go from left to right.

1. `E-USAGE`: options, then the shape of the lines
2. `E-DATE`: the date
3. `E-ACCOUNT`: `no account CODE`, or `account CODE is closed`
4. for each line in turn, its currency, its amount, its VAT, its rate
5. `E-BALANCE`: `entry is off by AMOUNT CURRENCY`, debits minus credits in the base currency, written as in JSON
6. `E-REF`: `ref INV-88 is already used by entry 7`. A ref is used once in a book. When the entry that has it is reversed, it is free again.
7. `E-PERIOD`: `2025-04 is closed`, or `2025-03 is before the book starts`

## Reversing

    tally reverse N --date DATE [--text TEXT]

Adds an entry of kind `reversal` with every line of entry N in the same order, `amount` and `base` with the opposite sign and everything else on the line kept, `vat` and `vatOf` included. Rates are not looked up again. Tags are copied, `ref` is null, and the text
is `Reversal of N: ` plus the text of entry N unless another is given. Prints the same as `post`. Closed accounts do not matter here. Refused, in this order:

1. `E-ENTRY`: `no entry N`
2. `E-KIND`: `entry N is a reversal`, or a `revaluation`, or a `closing` entry (`entry 9 is a closing`). Only `normal` and `import` entries can be reversed by hand.
3. `E-REVERSED`: `entry N was reversed by entry M`
4. `E-DATE`: `reversal is before entry N`, when the date is earlier than that of the entry
5. `E-PERIOD`: as for `post`
