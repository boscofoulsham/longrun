import { addMonths, lastDay, needMonth } from "../dates.js";
import { refuse } from "../errors.js";
import { convert, plain, sum } from "../money.js";

function revalue(book, month) {
  const date = lastDay(month);
  const lines = [];
  for (const account of book.accounts.values()) {
    if (account.currency === book.base || !["asset", "liability"].includes(account.type)) continue;
    const { own, base } = book.balance(account.code, date);
    const worth = own === 0n ? 0n : convert(own, account.currency, book.rate(account.currency, date), book.base);
    if (worth !== base) lines.push({ account: account.code, amount: 0n, currency: account.currency, base: worth - base });
  }
  if (lines.length === 0) return null;
  const net = -sum(lines.map((l) => l.base));
  if (net !== 0n) lines.push({ account: book.role("fx"), amount: net, currency: book.base, base: net });
  return book.entry({ date, kind: "revaluation", text: `Revaluation ${month}`, lines });
}
export const nextToClose = (book) => (book.info.closedTo ? addMonths(book.info.closedTo, 1) : book.info.firstMonth);

export default {
  summary: "closes a month",
  run(book, args, { parse }) {
    const month = needMonth(parse(args, {}, 1).words[0]);
    if (book.info.closedTo && month <= book.info.closedTo && month >= book.info.firstMonth) refuse("E-PERIOD", `${month} is already closed`);
    book.needOpen(`${month}-01`);
    const next = nextToClose(book);
    if (month !== next) refuse("E-ORDER", `close ${next} first`);
    const { base } = book.balance(book.role("suspense"), lastDay(month));
    if (base !== 0n) refuse("E-SUSPENSE", `suspense holds ${plain(base, book.base)} ${book.base}`);
    const entry = revalue(book, month);
    book.save(entry ? [entry] : [], { closedTo: month });
    return { json: { closed: month, revaluation: entry?.n ?? null }, text: `closed ${month}` };
  }
};
