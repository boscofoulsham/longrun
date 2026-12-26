# 8. Reports

All amounts are in the base currency unless it says otherwise. Accounts come in code order. `--at` and `--to` include that day. All options shown without brackets are needed. If `--from` is after `--to`, that is `E-DATE` (`from is after to`).

## Text

The first line is the title given below, the second is empty. Every row has the columns named, with at least two spaces between them; amounts are right-aligned under each other, have commas, and are `-` where a cell is empty. The word `Total` and the like are written as given. Section
headings stand on lines of their own. A section without rows still has its heading and total. Words in the header rows are free.

## report trial-balance --at DATE [--all] [--csv]

Title: `Trial balance of Brackwater Kilns Ltd at 2025-04-30 (GBP)`. Code, name, debit, credit for each account that does not stand at zero, or with `--all` for every account; then `Total` with both totals. An account with a debit balance has it under debit, one with a credit balance under credit, without a sign.

JSON: `{"report":"trial-balance","at","rows":[{"account","name","debit","credit"}],"totals":{"debit","credit"}}`, with `"0.00"` on the other side. CSV: `account,name,debit,credit` with an empty cell on the other side (both empty for a zero balance), and no total.

## report profit --from DATE --to DATE [--by month]

Title: `Profit and loss of Brackwater Kilns Ltd, 2025-04-01 to 2025-04-30 (GBP)`. Heading `Income`, rows of code, name and amount, `Total income`; heading `Expenses`, rows, `Total expenses`; then `Profit`, or `Loss` with the amount without its sign. Income counts as positive when it is a credit, expenses when they are a debit.
Accounts with a net movement of zero are left out. **Entries of kind `closing` are not counted**, or a closed year would show nothing.

JSON: `{"report":"profit","from","to","income":[{"account","name","amount"}],"expenses":[...],"totalIncome","totalExpenses","profit"}`; the profit is negative for a loss.

With `--by month` there is a column for each calendar month touched by the period, then the total. In JSON every row gets `"months":{"2025-04":"10.00","2025-05":"0.00"}` next to `amount`, and there is a `"profitByMonth"` of the same form. Any other word after `--by` is `E-USAGE`. An account whose months are not all zero is shown, even if they add up to zero.

## report balance-sheet --at DATE

Title: `Balance sheet of Brackwater Kilns Ltd at 2025-04-30 (GBP)`. Headings `Assets`, `Liabilities` and `Equity`, rows of code, name and amount without the zero ones, and `Total assets`, `Total liabilities`, `Total equity`. Liabilities and equity count as positive when they are a credit. The last row under equity, before its total,
is `Profit not yet closed`: everything on income and expense accounts up to that day, closing entries included. It has no code and is left out if zero.

JSON: `{"report":"balance-sheet","at","assets":[{"account","name","amount"}],"liabilities":[...],"equity":[...],"unclosedProfit","totalAssets","totalLiabilities","totalEquity"}`. The unclosed profit is not a row in `equity` there, but it is in `totalEquity`.

## report vat --from DATE --to DATE

Title: `VAT of Brackwater Kilns Ltd, 2025-04-01 to 2025-06-30 (GBP)`. One row for each VAT code used in the period, in alphabetical order: code, net sales, VAT on sales, net purchases, VAT on purchases. Net amounts come from lines with `vat`, VAT from lines with `vatOf`. For `vat` lines, income accounts are sales and all others purchases;
for `vatOf` lines, those on the `vatOutput` account are sales. Sales count as positive when they are a credit, purchases when they are a debit. Reversals simply count with their own sign, so a code can be there with zeros. Then `Total` with four totals, and `VAT due`, sales VAT minus purchase VAT (negative if we get money back).

JSON: `{"report":"vat","from","to","rows":[{"code","netSales","vatSales","netPurchases","vatPurchases"}],"totals":{the same four},"due"}`.

## report account CODE --from DATE --to DATE

A statement of one account **in its own currency**. Title: `Account 1210 Nordbank euro account, 2025-04-01 to 2025-04-30 (EUR)`. A row `Opening balance`, then for each line on the account in the period: entry number, date, text, amount and the balance after it; then `Closing balance`. Lines come by date, and by entry number within a date, whatever order they were posted in.

On an account kept in the base currency, amounts are the `base` of each line. On a foreign account they are the `amount`; revaluation lines, with an amount of zero, are left out of the rows but do change the base balance. No such account is `E-ACCOUNT` as in section 3; a closed one is fine.

JSON: `{"report":"account","account","name","currency","from","to","opening","closing","openingBase","closingBase","rows":[{"entry","date","text","amount","base","balance"}]}`.
