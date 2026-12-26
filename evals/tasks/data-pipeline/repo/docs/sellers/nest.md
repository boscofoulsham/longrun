# Kartennest: `nest-*.csv`

A German company. UTF-8 with a byte order mark, separated by semicolons. The first two lines are a heading for people; the third has the column names. A value may be in double quotes, and may then contain semicolons, doubled
quotes and line breaks. The line that starts with `Summe` is a total for people. Ignore it.

| Column | |
| --- | --- |
| `Buchung` | reference |
| `Zeit` | like `03.11.2026 20:05`, **Berlin time**, which is always one hour ahead of London |
| `Titel` | the show, as somebody typed it |
| `Karten` | tickets |
| `Betrag` | money for all the tickets in pounds, written the German way: `1.234,50` |
| `Status` | `ok`, `storno` or `test` |
| `Notiz` | a note. Ignore it. |

- `storno` is a refund. Tickets and money are written without a minus, and the time is that of the refund.
- `test` rows are not real. Leave them out without a word, whatever else is in them.
- Kartennest keeps 7.5 percent of `Betrag`, rounded to the penny. On a refund it gives its fee back.

**Titles.** Compare with `title` and `also_known_as`, ignoring upper and lower case, and spaces at the ends or doubled in the middle.
