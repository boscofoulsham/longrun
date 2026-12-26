# Our own box office: `BOX_*.txt`

An old till system. Each line has fixed columns. There is no fee. Times are London time. Lines may have spaces at the end, and the file may end with empty lines.

**First line**

| Columns | |
| --- | --- |
| 1 | `H` |
| 2 to 7 | batch number |
| 8 to 9 | run number |
| 10 to 17 | day the file was made |

**Sales and refunds**

| Columns | |
| --- | --- |
| 1 | `S` for a sale, `R` for a refund |
| 2 to 9 | reference |
| 10 to 17 | trading day, like 20261103 |
| 18 to 21 | time, like 1905 |
| 22 to 25 | show code |
| 26 to 28 | tickets, always written without a sign |
| 29 to 36 | amount in pence, for all the tickets together |
| 37 | `-` if the amount is negative, otherwise a space |
| 38 on | what the cashier typed. Ignore it. |

The trading day ends when the bar closes, not at midnight. `20261103` at `2430` is half past midnight on 4 November. Hours go up to 29.

**Last line**

| Columns | |
| --- | --- |
| 1 | `T` |
| 2 to 7 | how many `S` and `R` lines there are |
| 8 to 17 | the sum of their amounts in pence |
| 18 | `-` if the sum is negative, otherwise a space |

If either control figure is wrong, or there is no last line like this, nothing in the file can be trusted: reject the file with one `bad-total` (on its last line that is not empty) and import none of it. Lines that we reject
for other reasons still count towards the control figures.

**Sent again.** When the office corrects a batch, it sends the whole batch again with a higher run number. Only the highest run of a batch counts, and
the lower ones are left out without a word. A run with a wrong total does not replace anything.
