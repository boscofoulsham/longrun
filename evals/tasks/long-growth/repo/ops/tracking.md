# Links

`url` is `https://marrowby.example`, then the path of the country, then the landing page of the segment, then these parameters and no others:

| Parameter | Value |
| --- | --- |
| `utm_source` | email: `crm`. push: `app`. sms: `crm`. social: `meta`. search: `google` |
| `utm_medium` | email: `email`. push: `push`. sms: `sms`. social: `paid-social`. search: `cpc` |
| `utm_campaign` | `shelfscan-` then the country, then `-w` and the number of the week in which the piece starts in the calendar: `shelfscan-uk-w3` |
| `utm_content` | the copy_id |
| `utm_term` | search only: the segment |

Example of the first part: `https://marrowby.example/uk/batch?utm_source=...`

`short_url` is `https://mrw.example/` and a code of seven letters: the country (`uk`, `ie`, `ca`), the segment (`st` students, `pa` parents, `so` solo, `ba` batch, `la` lapsed), the channel (`e` email, `p` push, `m` sms, `s` social, `g` search) and two times the variant letter (`aa` or `bb`). So uk-batch-sms-b is `https://mrw.example/ukbambb`.
