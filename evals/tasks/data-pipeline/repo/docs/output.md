# What comes out

The program reads every seller file in the inbox folder together, and writes three CSV files into the output folder, which it creates if needed. The files are UTF-8, separated by commas, with the headers
below, and quoted only where a value needs it. It ends with exit code 0 even when it has rejected something, and prints one line:

    12 rows imported, 3 rejected

The first number is the rows in `sales.csv`, the second the rows in `rejects.csv`.

A file belongs to a seller if its name fits the pattern on the seller's page. Anything else in the inbox is ignored.

## `sales.csv`

    seller,ref,kind,sold_at,show,tickets,net_pence

- `seller`: `boxoffice`, `nest` or `sidecurtain`.
- `kind`: `sale` or `refund`. A refund has negative tickets, and its money is taken off.
- `sold_at`: London time, like `2026-11-03 19:05`. For a refund it is the time of the refund.
- `show`: our show code.
- `net_pence`: what the theatre keeps, after the seller's fee. Whole pence. Every calculation is rounded once, at the end, halves up. The refund of
  an amount is exactly the opposite of its sale, unless the seller's page says otherwise.

Sorted by `sold_at`, then `seller`, then `ref`.

## `report.csv`

    week,show,title,tickets,boxoffice_pence,nest_pence,sidecurtain_pence,total_pence

One row for each week and show with at least one row in `sales.csv`. `week` is the Monday of the London date of `sold_at`. A refund counts in the week in which it was made, not in the week of
the sale. `title` is from the `title` column in `data/shows.csv`, whatever the seller called it.

Within a week, the show that earned most comes first, and equal ones go by show code. After the shows of a week comes a row with `TOTAL` as the show, an empty title, and the sums.

## `rejects.csv`

    file,line,reason

One row for each line that cannot be used. The rest of the file is still imported. `file` is the name without the folder. `line` counts from 1 and includes every line in the file; for a record that
spreads over several lines it is the first. Sorted by file, then line. If several reasons fit, use the first in this list.

| Reason | When |
| --- | --- |
| `bad-record` | the line cannot be read at all |
| `bad-total` | a whole file whose control figures do not match; `line` is the line with the control figures |
| `unknown-order` | an event for an order that we have never seen |
| `unknown-show` | the show is not in `data/shows.csv` |
| `bad-date` | a date or time that does not exist |
| `bad-quantity` | tickets are not a whole number above zero |
| `bad-amount` | the money cannot be read |
