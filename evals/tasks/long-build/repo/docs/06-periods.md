# 6. Closing months and years

Months are closed one after another. Nothing can be dated in a closed month except what this section says.

## close MONTH

Refused, in this order:

1. `E-PERIOD`: `2025-04 is already closed`, or `2025-03 is before the book starts`
2. `E-ORDER`: `close 2025-05 first`, naming the month whose turn it is
3. `E-SUSPENSE`: `suspense holds AMOUNT CURRENCY` (written as in JSON), when the suspense account does not stand at zero in the base currency at the end of the month
4. `E-RATE`: as in section 3, when a rate is needed for the revaluation

Then foreign money is **revalued**. For every asset and liability account that is kept in a foreign currency, open or closed, the balance in that currency at the end of the month times the rate for the last day of the month (found as in section 3) is what it is
worth. If that differs from its balance in `base`, the difference is posted. An account with a zero balance in its currency needs no rate and is worth zero.

All differences of a month go into one entry of kind `revaluation`, dated the last day of the month, with the text `Revaluation 2025-04`: one line for each account in code order, with `amount` zero in the account's currency and the difference as `base`, then one
line on the `fx` account in the base currency for the opposite of their sum. If the sum is zero the `fx` line is left out, and if there are no differences there is no entry.

Prints `closed 2025-04`; as JSON `{"closed":"2025-04","revaluation":N}` with the number of the entry or null.

## reopen MONTH --reason TEXT

Only the month that was closed last can be reopened: any other closed month is `E-ORDER` (`reopen 2025-06 first`, naming the last closed one). A month that is not closed is `E-PERIOD` (`2025-07 is not closed`). A month of a year that has been closed is `E-YEAR` (`year 2025 is closed`); this is looked at before the order. A
missing or blank reason is `E-USAGE`.

If closing the month made a revaluation, it is reversed: an entry of kind `reversal` as in section 3, with the same date as the revaluation. `closedTo` goes back by one month (to null for the first month), and `{"month":"2025-04","reason":"..."}` is added to `reopened`.
A month can be closed again afterwards and is then revalued afresh.

Prints `reopened 2025-04`; as JSON `{"reopened":"2025-04","reversal":N}`, N or null.

## year-end YEAR

A financial year has the name of the calendar year in which it starts: with `yearStart` `04`, year 2025 runs from 2025-04 to 2026-03. The book's first year may be shorter, when `firstMonth` is not the start of a year. A YEAR that is not four digits is `E-USAGE`. Refused, in this order:

1. `E-YEAR`: `year 2025 is closed already`
2. `E-PERIOD`: `year 2024 is before the book starts`, when the year ends before `firstMonth`
3. `E-ORDER`: `close year 2025 first`, when an earlier year of the book is still open (naming the earliest)
4. `E-ORDER`: `close 2026-02 first`, when the months of the year are not all closed, naming the next to close

Then one entry of kind `closing`, dated the last day of the year, with the text `Year end 2025`, brings every income and expense account to zero: one line in the base currency for each with a balance, in code order, then one on the `retained` account for the rest. Closed accounts
are included. No balances, no entry; a remainder of zero, no line for it. It goes into a month that is closed: this is the one exception, with the reversal of a revaluation made by `reopen` and the revaluation itself. The year is added to `yearsClosed`, as a string.

Prints `closed year 2025`; as JSON `{"yearClosed":"2025","entry":N,"profit":"1234.50"}`. The profit is income minus expenses, negative for a loss.
