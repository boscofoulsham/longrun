# How the stockroom behaves

Agreed with the shop and the warehouse, version 4. All times are UTC. "Now" is whatever the `clock` given to `Stockroom` returns.

## 1. Receiving

`receive(sku, qty, batch, best_before=None)` adds stock. Quantities are whole numbers above zero, otherwise `ValueError`.
Receiving the same SKU, batch and best-before date again adds to the batch, which keeps its original place in the queue. The same
batch code with another best-before date is a separate batch.

## 2. What can be promised

2.1 A batch can be promised while its best-before date is at least two days after today. Best before the 12th: it can be promised
on the 10th, not on the 11th. A batch with no best-before date can always be promised.

2.2 `available(sku)` is the quantity that could be promised right now: stock in batches that can be promised, less what is
held for orders. It is 0 for a SKU nobody has heard of.

## 3. Reserving

3.1 `reserve(order_id, lines, ttl_minutes=30)` holds stock for an order and returns a `Reservation`. It is all or nothing: if any
line cannot be met in full it raises `OutOfStock` and nothing at all has changed.

3.2 An order may list the same SKU on several lines. The lines count together.

3.3 Stock is taken from the batch with the earliest best-before date first, batches with no date last. Batches with the same date
go in the order in which they were first received. One line may be spread over several batches.

3.4 A reservation runs out `ttl_minutes` after it is made. At that exact moment it has already run out. Stock held by a
reservation that has run out can be promised again straight away, without anybody having to call anything first.

3.5 The shop sends a request again when it does not hear back. If the order has a live reservation and asks for the same thing, return
the existing reservation unchanged, with its original expiry. "The same thing" means the same total quantity of each SKU, however
the lines are arranged. If it asks for something else, raise `Conflict`.

3.6 If the order's reservation has run out or been released, a new request is a new reservation. If the order has shipped, raise `Conflict`.

## 4. Releasing and shipping

4.1 `release(order_id)` gives the stock back. Releasing twice, or an order that has run out or was never there, does nothing. Releasing an
order that has shipped raises `Conflict`: that stock has gone.

4.2 `ship(order_id)` takes the held stock out for good and returns the picks. It raises `NotReserved` if the order has no live
reservation. Shipping an order that has already shipped returns the same picks again and takes nothing more.

4.3 Stock that is held stays held: a batch that becomes too short-dated to promise can still be shipped to the order that holds it.

## 5. Reporting

`report()` returns one row for each SKU ever received, sorted by SKU: `{"sku", "on_hand", "held", "available"}`. `on_hand` is
everything physically here, short-dated stock included. `held` is what live reservations hold. The three need not add up, because short-dated stock is
on hand but not available.

## 6. Saving

`to_json()` returns a string and `Stockroom.from_json(text, clock)` brings the same stockroom back: it answers every question
the same way as the one that was saved, now and later. That includes orders that have shipped.

## 7. Hands off

What the package returns belongs to the caller. Changing a returned list or row never changes the stockroom, and neither does changing
the list of lines after passing it in.
