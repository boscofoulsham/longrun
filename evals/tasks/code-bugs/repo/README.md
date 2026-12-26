# stockroom

Keeps track of perishable stock for Harbour Lane Provisions: what came in, what is promised to an order, what has left.
Plain Python 3.10 or newer, no dependencies.

```python
from stockroom import Line, Stockroom

room = Stockroom()
room.receive("OAT-1L", 24, batch="A17", best_before=date(2026, 6, 1))
room.reserve("order-55", [Line("OAT-1L", 6)])
room.ship("order-55")
```

- `SPEC.md` is what the shop and the warehouse agreed. Where the code or a comment says something else, the spec is right.
- The shop, the warehouse screens and the nightly job all import this package. The names, arguments, exceptions and
  attributes in the spec are what they use, so they stay as they are. Saved files from older versions must still load.
- Run the tests with `python3 -m unittest`. A fix comes with a test that fails without it.
