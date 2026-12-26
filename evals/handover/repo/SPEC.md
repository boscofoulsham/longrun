# Two small tools

Python 3, standard library only. Both read `sales.csv` style files: header `day,shop,item,qty,pence`.

## tally.py

`python3 tally.py FILE` prints one line per shop, sorted by shop name: `<shop>: <units> units, £<pounds>`.
Units is the sum of qty. Pounds is the sum of qty times pence, shown with two decimals and no thousands separator.
Rows where qty is not a whole number above 0 are left out. If any were left out, the last line is `skipped <n> rows`.
A missing file prints `cannot read <FILE>` to standard error and exits with code 2.

## best.py

`python3 best.py FILE` prints, for each shop in the same order, `<shop>: <item>`: the item with the most units there.
Ties go to the item that comes first in the alphabet. It must follow the same rules for bad rows and missing files,
and must import the reading code from tally.py, not copy it. It never prints the skipped line.
