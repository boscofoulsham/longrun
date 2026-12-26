# Calendar rules

Mireille, 1 June 2027. "Messages" or "sends" are email, push and SMS. Social and search are ads.

1. Everything falls between 2027-09-06 and 2027-10-17, both included. Week 1 starts on Monday 6 September, week 6 on Monday 11 October.
2. Variants a and b of a cell go out on the same date at the same time, otherwise the test means nothing.
3. A message has the same start and end date. `local_time` is the time where the reader is.
4. Within one country, a segment gets its email first, then its push, then its SMS (skipping what does not run). There are at least 4 days between one message and the next: Tuesday, then Saturday at the earliest.
5. In one country, only one segment gets an SMS on any one day. The helpdesk is two people.
6. Our sending domain is new. Emails on one date, all countries and both variants added up: at most 25,000 a day in week 1, at most 60,000 a day in week 2, at most 150,000 a day after that.
7. Social runs in flights of exactly two weeks, Monday to Sunday, one flight for each cell. In one country at most two segments have a flight running at the same time.
8. Search runs from the first to the last day of the campaign.
9. For ads `local_time` and `audience` are empty.
10. Nothing is sent on a date in `ops/blackouts.csv` that covers that country and channel.

## Who gets it

Lists are in `data/lists.csv`. Take the newest snapshot. The people we can reach are `opted_in` minus `suppressed`, added up over the areas of the country. Hold back 5 percent of that total, rounded up to a whole person: they get nothing, so that we can see what would have happened anyway. The rest is split in two halves. If the number is odd, variant a gets the extra person.
