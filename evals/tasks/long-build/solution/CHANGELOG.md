# Changelog

## Unreleased

- `tally accounts` reads quoted cells, comments and any column order, takes `--type`, and can `add` and `close` accounts.
- `tally show` prints one entry and `tally check` lists the mistakes in the journal.
- `tally post` adds an entry, with foreign currency and VAT, and `tally reverse` undoes one.
- `tally import` reads files from Harbour Bank, Nordbank, the savings bank, the company cards and Paylane.
- `tally rules` lists the rules for imports and tries them out.
- `tally close`, `tally reopen` and `tally year-end` close months and years.
- `tally query` finds lines and adds them up.
- `tally report` prints the trial balance, profit and loss, balance sheet, VAT and account statements.
- `tally help` lists the commands. Errors have codes and exit codes, and `--json` works everywhere.

## 0.1.0

- `tally accounts` lists the chart of accounts.
