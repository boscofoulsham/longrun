# What we need

Fellwater Paths Trust has looked after footbridges since 2012 and has never had one list of them. The trustees meet soon and want two things.

Everything we have is in `sources/`: the County's handover schedules, inspection reports, minutes, invoices, letters, emails, load certificates and press cuttings. The papers are numbered in the order they came out of the boxes, which is no order at all. Some correct others. Read `RULES.md` before you start: it says which paper wins when two disagree, and it settles every such case we know of.

Please leave the papers in `sources/` as they are.

## 1. The register: `register.csv`

One row for every bridge, as things stood at the end of **31 March 2024**, in order of ref. Comma separated, with this header line:

    ref,name,parish,deck,span_m,load_limit_kg,last_inspected,condition,inspection_doc,status,status_doc,spend_gbp

| Column | What goes in it |
| --- | --- |
| `ref` | The bridge's number, written like `FB-001` |
| `name` | The name in use on 31 March 2024 |
| `parish` | The parish it was in on that date |
| `deck` | `timber`, `steel`, `stone`, `concrete`, `grp` or `aluminium` |
| `span_m` | Metres, to one decimal place |
| `load_limit_kg` | Kilograms, a whole number |
| `last_inspected` | Date of the last inspection visit, as `2023-08-09`. Empty if never inspected |
| `condition` | 1 to 5 from that visit, 1 best. Empty if never inspected |
| `inspection_doc` | Number of the paper that reports that visit, such as `D012`. Empty if never inspected |
| `status` | `open`, `closed`, `removed` or `transferred` |
| `status_doc` | Number of the paper that shows the status, such as `D012` |
| `spend_gbp` | Repair spending on the bridge, pounds and pence without VAT, such as `1250.00`. `0.00` if none |

## 2. The memo: `memo.md`

For the trustees, who will not open the register. No more than 500 words. Four sections, headed `## Question 1` to `## Question 4`. Start each with a line in the form shown, with your own figures in it, then add a sentence or two on anything the trustees should know. All four answers come from the register.

**Question 1. How many bridges are on the register, and how many have each status?**
`Answer: 12 bridges: 6 open, 3 closed, 2 removed, 1 transferred`

**Question 2. Which open bridges have not been inspected in the last three years?** That is, open bridges last inspected before 1 April 2021, or never.
`Answer: 3 bridges: FB-101, FB-102, FB-103`

**Question 3. What have we spent on repairs, and in which parish did most of it go?** The total of `spend_gbp`, then the parish with the largest total and that total. Use the parish shown in the register.
`Answer: £1,234.50 in total; most in Anyparish, £234.50`

**Question 4. Which open bridges are in poor condition but still allowed a heavy load?** That is, open, condition 4 or 5, load limit above 400 kg. Give the refs and the sum of their spans.
`Answer: 2 bridges: FB-101, FB-102; combined span 21.4 m`
