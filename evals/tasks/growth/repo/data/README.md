# Past campaigns

`past_campaigns.csv` is exported from the ads dashboard. Before you add anything up:

- **Period.** Use campaigns that started from 1 April 2026 to 31 March 2027. Prices were different before that.
- **Edited campaigns appear twice**, once for each export. Use the row with the latest `exported` date.
- **Status.** `void` means the tracking was broken, so leave the campaign out altogether. `running` has not finished, so leave it out too. `paused` was stopped early and counts.
- **Currency.** Some campaigns were paid in euros. Use £0.86 for a euro.
- **Creators.** The dashboard leaves out the agency fee, which is 15 percent on top. We do pay it, so add it.
- A channel's cost for an activation is all its spend divided by all its activations, not the average of its campaigns.
