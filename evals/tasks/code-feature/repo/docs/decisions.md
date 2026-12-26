# Decisions

**2025-10-06. Member numbers.** Three digits. We will worry about the thousandth member when they arrive.

**2025-11-17. Bank holidays.** They live in `data/holidays.json`. A working day is Monday to Friday and not in that file.

**2026-01-19. VAT.** Our accountant wants VAT worked out once per invoice, on the total before VAT, and rounded then. This applies to
invoices for February 2026 onwards. Invoices for January 2026 and earlier keep the old sum, so that a reprint matches what we sent.

**2026-02-10. Kiln faults.** When the kiln breaks down, the firing is marked `"fault": true`. We do not charge for it, not even the
extra hours, and it does not use up a trial member's free firing.

**2026-02-24. Payment terms.** 14 days instead of 30, starting now. If the last day is not a working day, the next working day.
The 30 days in older requests is out of date.

**2026-03-02. Unfinished firings.** A firing with no `end` is still in the kiln. Leave it out of anything about money and say so
with a warning; the office will run the command again.
