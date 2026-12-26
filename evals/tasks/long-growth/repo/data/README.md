# Last season's results and the lists

Sunil Achterberg, analytics. 28 May 2027

One export for each channel, exactly as the tool gives it to us. They disagree about nearly everything, so read this first.

**Season.** We compare 1 September 2026 to 28 February 2027. Earlier rows are from before the price change: leave them out.

**Activation** means that somebody scanned a first shelf within seven days. It is the only result we count. The columns are called `Activated 7d` or `activated_7d`, and in search it is a kind of conversion. Clicks, app opens and the conversions the platforms award themselves are not activations.

**Money** is in pounds. Other currencies are converted with the rate in `exchange_rates.csv` for the month of the row.

**Welcome credit.** People who activate from an email, a push or an SMS got a credit on their account. That is a cost of those three channels: £4.00 for each activation, and £6.00 for lapsed members. People from social and search did not get it.

| File | What to know |
| --- | --- |
| `email_sends.csv` | Semicolons. Dates are day/month/year. Costs £0.90 for each thousand delivered. The note says when a send was a test to the office: leave tests out. The export sometimes repeats a line, with the same send number: count it once. |
| `push_log.csv` | Dates are month/day/year. Costs £0.30 for each thousand delivered. The topic is country, dot, segment. Cancelled sends never went out and cost nothing. |
| `sms_invoices.csv` | The price is for each part, so a message of two parts costs twice the price. |
| `social_export.csv` | The agency takes 12 percent on top of what was spent, which the export does not show: add it. Credit notes are real, they reduce the spend (and the fee). Rows with status TEST are ours: leave them out. |
| `search_export.csv` | Cost is in millionths of the currency. Each ad group and month has two lines, one for each kind of conversion, and the cost is printed on both. It was paid once. |

What the tools call our segments:

| Segment | Email | Push | Social | Search |
| --- | --- | --- | --- | --- |
| students | Shared houses | stu | STU | shared-house |
| parents | Families | par | PAR | family-dinners |
| solo | Cook for 1 | one | SOLO | cooking-for-one |
| batch | Batchers | bat | BATCH | batch-and-freeze |
| lapsed | Win-back | none | WINBACK | none |

`lists.csv` is who we can reach now, by area, on two dates. How to use it is in `ops/calendar.md`.
