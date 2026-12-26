# kiln

The office tool for Saltmarsh Studios, a shared pottery studio. It reads the files in `data/` and prints to the terminal.
No dependencies. Run it with `node bin/kiln.js <command>`.

## Commands

| Command | What it does |
| --- | --- |
| `members` | Lists everybody, with the plan they are on today |
| `firings --day 2026-03-04 [--member M-012]` | Lists the firings that start on a day |
| `quote --type glaze --shelves 4` | Prices a firing before plan discounts and VAT |
| `invoice --month 2026-03 [--member M-012] [--json]` | Makes the invoices for a month |

Every command also takes `--data <folder>` to read from somewhere other than `data/`.

## Before you change anything

- `docs/conventions.md`: how the code and its output behave
- `docs/billing.md`: what we charge
- `docs/decisions.md`: what has changed since, newest last. Where it differs from another page, the decision wins.
- `docs/requests/`: what the office has asked for
