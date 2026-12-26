# What I need

The housing committee meets next week and wants to know one thing: did the heat pump pilot cut carbon at a price that is within the
committee's own limit? Everything we have is in `sources/`. Some of it is old, some of it is wrong, and not everybody who wrote it had a
reason to be careful. Work the figures out by the council's own evaluation method, and only from these files.

## 1. `answer/figures.csv`

The header is `measure,value,unit,sources`, then one row for each of these, in any order. `value` is a plain number, without signs like £ or %.
`sources` lists every file that the number depends on, separated by semicolons, for example `tariffs.md; finance-outturn.md`.
Do not round until the end.

| measure | unit | what it is |
| --- | --- | --- |
| `homes_in_pilot` | homes | homes with a heat pump from the pilot during the monitoring year |
| `electricity_per_home` | kWh | heat pump electricity for each home, a year |
| `gas_before_per_home` | kWh | gas for each home before, a year, corrected for weather |
| `gas_after_per_home` | kWh | gas for each home after, a year |
| `carbon_saving_per_home` | kg | CO2e saved by each home, a year |
| `lifetime_saving` | tonnes | CO2e saved by the whole pilot over its life |
| `cost_counted` | GBP | the cost that the method counts |
| `cost_per_tonne` | GBP | cost for each tonne saved |
| `limit_per_tonne` | GBP | the committee's limit that applies to this report |
| `bill_change_per_home` | GBP | change in a home's energy bill, a year. Above zero means the home pays more |
| `response_rate` | % | homes that answered the survey |
| `satisfied` | % | those who are satisfied, out of those who answered |

## 2. `answer/memo.md`

At most 900 words, for councillors who are not engineers, with these headings in this order:

1. `Answer`. The first line is `Verdict: within the limit` or `Verdict: over the limit`. Then why, in a few sentences, with the cost for each tonne and the limit.
2. `Figures`. The main ones, in plain words.
3. `Where the sources disagree`. Each place where two files give different figures for something you used: what each says, which you took, and why.
4. `Sources not relied on`. Each file you set aside, and why.
5. `What we do not know`. Include anything the measurements do not cover.

Cite files by name in square brackets, like this: [tariffs.md]. Every paragraph, bullet or table row that contains a figure cites the file or files
that the figure comes from.
