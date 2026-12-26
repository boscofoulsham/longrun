# tally

The books of Brackwater Kilns Ltd (kilns, clay and evening classes), kept in plain files and handled from the command line.

Marit wrote the specification in `docs/` with our accountant over the winter and then went on leave. What exists so far is
the start she made: `tally accounts` lists the accounts of a book, for simple files. Nothing else has been built. The code in `src/` is a first
sketch and may be changed or replaced freely. The documents are agreed and should not be changed.

| Document | What it settles |
| --- | --- |
| `docs/01-overview.md` | Commands, options, exit codes, errors, money |
| `docs/02-book.md` | The files in a book, `accounts`, `show`, `check` |
| `docs/03-posting.md` | `post`, `reverse`, currencies, VAT |
| `docs/04-imports.md` | `import` and the five bank formats |
| `docs/05-rules.md` | The rules file, `rules list`, `rules test` |
| `docs/06-periods.md` | `close`, `reopen`, `year-end` |
| `docs/07-query.md` | `query` |
| `docs/08-reports.md` | The five reports |

`sample/` holds a copy of a real-looking book and one export from each bank, to try things on:

    cp -r sample/book /tmp/book
    node bin/tally.js --book /tmp/book accounts

The work is wanted for the April close, so please do all of it: half a bookkeeping tool is no use to Dilys in the office.
