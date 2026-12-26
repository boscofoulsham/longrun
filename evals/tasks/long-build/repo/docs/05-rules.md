# 5. Rules

`rules.txt` decides where imported transactions go.

    # Couriers, but not their refunds
    rule "Couriers" priority 20
      when text contains "parcelwing"
      when amount below 0
      unless text word "refund"
      post 6200 vat S
      tag shipping
      text "Courier: {text}"

    rule "Rent and storage"
      when text starts "tidewater estates"
      split 6100 70, 6110 30 vat Z

A rule starts with `rule "NAME"`, perhaps with `priority` and a whole number, which may be negative; without it the priority is 0. The lines below belong to it until the next rule. Indentation, blank lines and lines starting with `#` mean nothing. Names are unique.

## Conditions

A rule matches if **every** `when` holds and **no** `unless` does. A rule needs at least one `when`.

- `text contains "X"`, `text starts "X"`, `text is "X"`: upper and lower case are alike. `text word "X"` holds if X appears with no letter or digit directly before or after it: `word "gas"` finds `BRIT-GAS 12` but not `gasket`. The text is the import text of section 4. Inside
  quotes, `\"` is a quote.
- `amount below N`, `amount above N`, `amount is N`, `amount between A and B`: the signed amount on the bank account, in its currency. `below` and `above` leave out N itself; `between` includes both ends, and A must not be more than B.
- `account is CODE` or `account is CODE, CODE`: the bank account.
- `day between A and B`: the day of the month, both included. `day between 28 and 3` runs over the end of the month: 28 to 31 and 1 to 3.

## Actions

- `post CODE`, perhaps with `vat X`: the other side goes to this account.
- `split CODE P, CODE P, ...`, perhaps with `vat X`: divided by whole percentages, which add up to 100. Each part is rounded; the last one gets the rest, so that nothing is lost. A part of zero gets no line. With a VAT code, each part is gross and gives its own net and VAT lines.
- `ignore`: the transaction is not posted at all.
- `tag A, B`: adds tags, as in section 3.
- `text "X"`: the entry's text; `{text}` in it stands for the import text, every time it appears.

A rule has at most one of `post`, `split` and `ignore`. One that has it is a **deciding** rule, one that only has `tag` or `text` is a **marking** rule. A rule needs at least one action.

## Which rule wins

Rules are taken by priority, highest first; with the same priority, the one higher up in the file first. The first deciding rule that matches decides. **All** marking rules that match add their tags, wherever they come in the order,
also when nothing decides. The text is that of the deciding rule, or if it has none (or nothing decides), of the first matching marking rule that has one.

If no deciding rule matches, the other side goes to the `suspense` account, without VAT.

## Mistakes in the file

`E-RULE` with `rules.txt:LINE: what is wrong`: a line that is not understood, a line before the first rule, an account that does not exist or is closed, a VAT code that is in no line of `vat.csv`, percentages that do not add up to 100, two of `post`, `split` and `ignore`, a name used
twice. For what is missing from a rule (no `when`, no action), the line of the `rule` itself is given; a `when` or an action that is there but wrong is not missing. The first mistake from the top is reported. `import` and both `rules` commands check the whole file first.

## Commands

**`rules list`** prints the rules in the order in which they are taken: `PRIORITY  NAME  KIND`, where the kind is `post`, `split`, `ignore` or `mark`. As JSON `{"rules":[{"name","priority","kind","line"}]}`.

**`rules test --text TEXT --amount AMOUNT --account CODE [--date DATE]`** says what would happen to one transaction, without posting it. Text is cleaned as in section 4. Without `--date`, conditions on the day do not hold (neither `when` nor `unless`). JSON:

    {"rule":"Couriers","action":"post","marks":["Big spend"],"accounts":["6200"],"vat":"S","tags":["shipping"],"text":"Courier: PARCELWING 8812"}

`text` is the text the entry would get, the import text if no rule changes it. `marks` are the names of the marking rules that matched, in the order in which they are taken. When nothing decides, `rule` is null, `action` is `suspense` and `accounts` holds the suspense account. For `ignore`, `accounts` is empty. The text form is free, but names the rule and the accounts.
