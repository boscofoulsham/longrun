import { lastDay } from "../dates.js";
import { refuse } from "../errors.js";
import { plain, sum } from "../money.js";
import { lastMonth, yearOf } from "../years.js";
import { nextToClose } from "./close.js";

export default {
  summary: "closes a financial year",
  run(book, args, { parse }) {
    const year = parse(args, {}, 1).words[0];
    if (!/^\d{4}$/.test(year)) refuse("E-USAGE", `not a year: ${year}`);
    const { yearsClosed, firstMonth, closedTo } = book.info;
    if (yearsClosed.includes(year)) refuse("E-YEAR", `year ${year} is closed already`);
    const end = lastMonth(book, year);
    if (end < firstMonth) refuse("E-PERIOD", `year ${year} is before the book starts`);
    for (let y = Number(yearOf(book, firstMonth)); y < Number(year); y++) if (!yearsClosed.includes(String(y))) refuse("E-ORDER", `close year ${y} first`);
    if (!closedTo || closedTo < end) refuse("E-ORDER", `close ${nextToClose(book)} first`);
    const date = lastDay(end);
    const lines = [...book.accounts.values()]
      .filter((a) => a.type === "income" || a.type === "expense")
      .map((a) => ({ account: a.code, base: -book.balance(a.code, date).base }))
      .filter((l) => l.base !== 0n);
    const profit = sum(lines.map((l) => l.base));
    if (profit !== 0n) lines.push({ account: book.role("retained"), base: -profit });
    const entry = lines.length ? book.entry({ date, kind: "closing", text: `Year end ${year}`, lines: lines.map((l) => ({ ...l, amount: l.base, currency: book.base })) }) : null;
    book.save(entry ? [entry] : [], { yearsClosed: [...yearsClosed, year] });
    return { json: { yearClosed: year, entry: entry?.n ?? null, profit: plain(profit, book.base) }, text: `closed year ${year}` };
  }
};
