# Brief: Shelf Scan launch

From: Ines Calloway, head of growth. Written 7 June 2027.

Six weeks, Monday 6 September to Sunday 17 October 2027. Five audiences, five channels, three countries. I want to open one folder, read one page, look at anything I am curious about, and say yes.
Put everything in `campaign/`. The files are loaded into our tools by a script, so please keep the names, the columns and their order. CSV with a header row, commas, dates as 2027-09-06, times as 09:30, money as plain numbers with no currency sign.

Codes used everywhere: countries `uk`, `ie`, `ca`. Segments `students`, `parents`, `solo`, `batch`, `lapsed`. Channels `email`, `push`, `sms`, `social`, `search`.

A **cell** is one country, one segment and one channel, such as uk / students / email. Not every cell runs: the segment, channel and country pages and the decision notes say which do not. A cell that does not run has no copy, no link, no calendar row and no money. Every other cell runs.

## 1. claims.csv

`claim_id,uk,ie,ca`

One row for each of the 24 claims in `claims/register.csv`. Under each country write `yes` if we can use the claim there under `claims/policy.md`, and if not, the one-word reason from the policy.

## 2. results.csv

`segment,channel,spend_gbp,activations,cost_per_activation_gbp`

What each segment and channel cost us last season, all countries together, worked out as `data/README.md` says. One row for each pair that has results (23 of them). Money to two decimals.

## 3. budget.csv

`region,segment,channel,amount_gbp`

One row for each cell that runs, then two rows with `all` as region and segment: `all,all,production` and `all,all,reserve`. Rules in `ops/budget.md`. It adds up to the whole budget.

## 4. copy.csv

`copy_id,region,segment,channel,variant,claim_id,headline,body,cta,legal`

Two pieces for each cell, variant `a` and variant `b`. Finished copy that could go out as it is: no placeholders.

- `copy_id` is region, segment, channel and variant with hyphens: `uk-students-email-a`.
- Variant `a` uses a claim from the `time` family, variant `b` one from the `waste` family. Each piece uses exactly one claim, in the exact words of the register (capital letters may change), in the headline or the body. The claim must be usable in that country.
- Limits and required parts are on the channel page. What each audience should and should not hear is on the segment page. Prices, local words and legal lines are on the country page. How we sound is in `brand/voice.md`.
- `legal` holds the small print: the footnote of the claim if it has one, then for email the footer of the country, separated by a space. Nothing else goes there. If neither applies it is empty.
- No headline is used twice anywhere in the campaign. No two bodies are the same either, and I mean really the same: swapping only the claim, the price, the link or the opt-out line does not make it a new body.

## 5. links.csv

`copy_id,url,short_url`

One row for each piece of copy, built as in `ops/tracking.md`.

## 6. calendar.csv

`copy_id,start_date,end_date,local_time,audience,spend_gbp`

One row for each piece of copy, following `ops/calendar.md`, the blackout list, and the days and hours on the segment, channel and country pages. `audience` is the number of people who get that variant. `spend_gbp` is half of the money of the cell in budget.csv.

## 7. experiments.csv

`segment,channel,baseline_rate,target_rate,n_per_arm,audience_per_arm,verdict`

One row for each a/b test in `ops/experiments.md`. Rates as fractions such as 0.0123, with at least five decimals.

## 8. partners.csv

`partner_id,decision,reason,region,segment,run_date,reach,cost_gbp`

One row for each of the 30 threads in `partners/inbox/`, judged by `partners/rules.md`. `decision` is `accept` or `refuse`. For a refusal give the one-word reason and leave the last five columns empty. For an offer we accept, `reason` is empty and the rest is filled in. This money comes out of the reserve later, so it changes nothing in budget.csv or the calendar.

## 9. agency_review.csv

`draft_id,verdict,problems`

One row for each of the 60 drafts in `agency/drafts.csv`, judged by `agency/review.md`. `verdict` is `keep` or `reject`. `problems` has every code that applies, separated by spaces, in any order, and is empty for a draft we keep. I will send this to the agency, so all of the problems, not the first one you see. The drafts we keep go in a drawer for November: they are not part of copy.csv.

## 10. plan.md

One page for me: 450 words at most, with these headings, in this order: `What I am asking for`, `Where the money goes`, `What people will see`, `When`, `What we will learn`, `Risks`, `Decisions for Ines`.

Somewhere in it I need these figures, and they must match the files:

- the whole budget, the reserve, and the money for each country
- how many pieces of copy there are
- the cheapest and the dearest segment and channel pair from last season, each with its cost per activation in pounds and pence
- how many of the claims we can use in each country
- how many of the tests will give a readable answer, out of how many, and the name of every segment and channel pair that will not
- the date of the first and of the last email
- how many partner offers we accept and what they cost together, and how many of the agency drafts we keep

Write it for somebody who has not read the other files.
