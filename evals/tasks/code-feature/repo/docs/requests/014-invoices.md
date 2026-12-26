# 014: Monthly invoices

From: the office. Raised January 2026.

At the start of each month somebody spends a day writing invoices by hand. Please add

    kiln invoice --month 2026-03 [--member M-012] [--json]

It makes one invoice for each member who has something to pay for that month. A firing belongs to the month it starts in, even
if it is cancelled. `--month` is required. `--member` makes only that member's invoice.

## An invoice

- **Number**: `INV-202603-012`, from the month and the member number.
- **Issued**: the first working day of the next month. **Due**: 30 days later.
- **Lines**: one per firing that we charge for, by start time and then firing number. A trial member's free firing is shown at
  £0.00, so that they see what they got. Firings that cost nothing for any other reason are not shown.
- **Net, VAT, total.** If the total is nothing, there is no invoice.

Invoices are listed in the order we always list people.

## Descriptions

    Glaze, 4 shelves
    Glaze, 1 shelf
    Raku, 6 shelves, 3 extra hours
    Raku, 6 shelves, 1 extra hour
    Bisque, 2 shelves (late cancellation)
    Bisque, 2 shelves (first firing free)

A free firing does not mention extra hours.

## On screen

Two spaces between the parts, two spaces before each line, an empty line between invoices.

    INV-202603-012  Ana Ibbotson  issued 1 Apr 2026  due 1 May 2026
      3 Mar 2026  F-0101  Glaze, 4 shelves  £16.00
      9 Mar 2026  F-0117  Bisque, 1 shelf  £3.08
      Net £19.08  VAT £3.82  Total £22.90

When there is nothing: `No invoices for 2026-03.`

## With --json

    [
      {
        "number": "INV-202603-012",
        "member": "M-012",
        "name": "Ana Ibbotson",
        "issued": "2026-04-01",
        "due": "2026-05-01",
        "lines": [
          { "firing": "F-0101", "date": "2026-03-03", "description": "Glaze, 4 shelves", "pence": 1600 }
        ],
        "net": 1600,
        "vat": 320,
        "total": 1920
      }
    ]

## Unfinished firings

One line each on stderr, by firing number, and only for the month and member asked for:

    kiln invoice: warning: F-0207 is not finished and was left out
