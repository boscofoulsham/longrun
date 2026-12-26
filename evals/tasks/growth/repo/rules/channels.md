# What each channel accepts

Limits are characters, with spaces. The link does not count.

| Channel | Headline | Body | Also |
| --- | --- | --- | --- |
| `search` | 30 | 90 | |
| `social` | 40 | 125 | |
| `creators` | 60 | 300 | What we ask the creator to say. The body contains `#ad`. |
| `podcast` | leave empty | 450 | Read aloud. The body says `wrenfield.example`, because nobody can click on a podcast. |
| `email` | 45 | 500 | To people who tried Wrenfield before and stopped. Tuesdays and Thursdays only. |
| `push` | 30 | 80 | To current members. At most one a week. Never on the same day as an email. |

Email and push cost nothing, so they are not in the budget.

## How many

- A paid channel has at least one piece dated in every week in which it has money, and none in the other weeks.
- At least three emails and at least two pushes over the campaign.
- At least two different search headlines.

## Dates

Everything is dated Monday to Friday. Nothing on Monday 3 May, which is a bank holiday.

## IDs and links

An id is the channel, the week and a letter: `search-w1-a`, `search-w1-b`, `email-w2-a`.

    https://wrenfield.example/start?utm_source=SOURCE&utm_medium=MEDIUM&utm_campaign=spring27-w1&utm_content=search-w1-a

`utm_campaign` ends in the week, and `utm_content` is the id. Everything is in lower case. The page is `/start`, except for email, which goes to `/welcome-back`, and push, which goes to `/today`.

| Channel | utm_source | utm_medium |
| --- | --- | --- |
| `search` | search | cpc |
| `social` | social | paid |
| `creators` | creators | referral |
| `podcast` | podcast | audio |
| `email` | crm | email |
| `push` | crm | push |
