# Sidecurtain: `sidecurtain-*.jsonl`

One JSON event on each line, times in UTC. Empty lines mean nothing.

    {"event":"ev_81","type":"order.created","at":"2026-11-03T19:05:00Z","order":"SD-5001","show":"Hamlet","tickets":2,"price":"12.50","discount":10}
    {"event":"ev_85","type":"order.changed","at":"2026-11-03T19:20:00Z","order":"SD-5001","tickets":3}
    {"event":"ev_97","type":"order.cancelled","at":"2026-11-05T08:00:00Z","order":"SD-5001"}

- `price` is for one ticket, in pounds. `discount` is a percentage off the whole order, and may be missing.
- `show` is a title. The rules for titles on the Kartennest page hold here too.
- **Events arrive in any order**, and an order may be created in one file and cancelled in another. Go by `at`, not by position.
- **Events arrive more than once.** The same `event` id is the same event. Use it once and ignore the rest without a word.
- `order.changed` gives the new number of tickets. The order is still one sale, at the time it was created, with the last number of tickets it had.
- `order.cancelled` adds a refund with the order's reference, at the time of the cancellation, for all the tickets the order had by then. The sale stays.
  Nothing that happens to an order after that matters.
- Sidecurtain keeps 45p for each ticket sold. **It does not give this back** when an order is cancelled: we return the full price that was paid, and have lost the fee.
- Other types of event are ignored without a word.
- If the event that creates an order is rejected, ignore the other events of that order.
- An event that is needed but has a wrong value is rejected like any other line. A rejected `order.changed` leaves the order as it was.
