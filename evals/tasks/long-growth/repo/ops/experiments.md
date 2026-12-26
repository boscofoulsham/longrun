# Tests

Sunil, 3 June 2027

Every email, push and SMS cell is an a/b test. No single country is large enough, so we read each **segment and channel pair** with all its countries together. Ads are not part of this: the platforms do not split people fairly.

- **Baseline rate:** last season's activations divided by messages delivered for that segment and channel, from the same cleaned rows as results.csv, all countries together. Do not round it before you use it. (For SMS count messages, not parts.)
- **Smallest lift worth finding**, relative to the baseline: email 10 percent, push 15 percent, SMS 20 percent. For lapsed members it is 25 percent on every channel. `target_rate` is the baseline times one plus the lift.
- 5 percent significance, two-sided, and 80 percent power: use z values 1.96 and 0.84.
- People needed in each arm, rounded up:

      n = (1.96 + 0.84)^2 * (p1 * (1 - p1) + p2 * (1 - p2)) / (p2 - p1)^2

  where p1 is the baseline and p2 the target.
- **Audience per arm:** the variant b numbers in our calendar, added up over the countries where the cell runs.
- **Verdict:** `readable` if the audience per arm is at least n, otherwise `directional`. A directional test still runs. We only promise not to call a winner.
