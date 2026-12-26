# How we split the money

Mireille and Sunil, 1 June 2027

1. The whole budget is £80,000.
2. Off the top: £6,000 for production, and a reserve of 10 percent of the whole budget.
3. What is left is divided between the countries: 65 percent United Kingdom, 10 percent Ireland, 25 percent Canada.
4. Within a country the money is shared among the cells that run there, in proportion to how many activations a pound bought last season for that segment and channel (activations divided by spend, from results.csv, all countries together, before rounding).
5. No cell gets more than 5.5 percent of the money of its country. A cell that would is set to exactly 5.5 percent, and what it gives up is shared among the cells that are not capped, again in proportion as in rule 4. Repeat until nobody is over.
6. Only then round each cell down to a whole £10. Whatever rounding leaves over is added to the reserve.

The money of an email, push or SMS cell pays for sending and for the welcome credit, so owned channels are not free. These are envelopes: if a cell runs out we stop it, so nobody has to forecast the bill.
