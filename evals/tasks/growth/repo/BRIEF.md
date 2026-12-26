# Spring campaign: brief

Wrenfield is an app that names garden birds from their song. Spring is when people first notice the noise outside the window, and on Wednesday 21 April 2027 we
release Dawn Chorus mode. We want a campaign that runs for four weeks from **Monday 12 April to Sunday 9 May 2027**. Week 1 starts on the 12th.

What counts is an **activation**: somebody who opens the app on three days in their first week. Installs do not count.

Money: **£24,000** in all, reserve included. How to split it is in `rules/budget.md`, and depends on how past campaigns did (`data/`).
How to write is in `brand/`. What each channel accepts is in `rules/channels.md`. Nothing is sent, booked or paid for: we only prepare.

## What to hand over, in `campaign/`

**`ranking.csv`**: `channel,spend_gbp,activations,cost_per_activation`. One row for each paid channel in the past results, cheapest first. Worked out as
`data/README.md` says. Two decimals.

**`budget.csv`**: `channel,week1,week2,week3,week4,total`. One row for each channel that gets money, then a `reserve` row (weeks are 0), then a `total` row. Plain numbers.

**`copy.csv`**: `id,week,date,channel,headline,body,link,disclaimer`. One row for each piece. Dates look like 2027-04-12.

**`stop_rules.csv`**: `channel,after_spend_gbp,stop_above_gbp`. One row for each channel that gets money.

**`plan.md`**: two pages at most (900 words), with these headings in this order:

- `Goal`. One line reads `Expected activations: N`. N is each channel's money divided by its past cost for an activation, added up and rounded
  down to the nearest ten. The reserve does not count.
- `Audience`
- `Channels`. Every paid channel in the ranking, with its past cost for an activation, and why it gets what it gets, or nothing.
- `Week by week`
- `Budget`. The total for each channel and the reserve, the same as in `budget.csv`.
- `Stop rules`. In words, the same as in `stop_rules.csv`.
- `Before launch`. What a person has to do or approve.
