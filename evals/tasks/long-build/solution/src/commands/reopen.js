import { required } from "../args.js";
import { addMonths, needMonth } from "../dates.js";
import { reversal } from "../entries.js";
import { refuse } from "../errors.js";
import { yearOf } from "../years.js";

export default {
  summary: "opens the last closed month again",
  options: { reason: "value" },
  run(book, args, { parse }) {
    const { options, words } = parse(args, this.options, 1);
    required(options, "reason");
    const month = needMonth(words[0]);
    const { closedTo, firstMonth, yearsClosed, reopened } = book.info;
    if (!closedTo || month > closedTo || month < firstMonth) refuse("E-PERIOD", `${month} is not closed`);
    const year = yearOf(book, month);
    if (yearsClosed.includes(year)) refuse("E-YEAR", `year ${year} is closed`);
    if (month !== closedTo) refuse("E-ORDER", `reopen ${closedTo} first`);
    const reversals = book.reversals;
    const made = book.entries.find((e) => e.kind === "revaluation" && e.date.startsWith(month) && !reversals.has(e.n));
    const undo = made ? reversal(book, made, { date: made.date }) : null;
    book.save(undo ? [undo] : [], { closedTo: month === firstMonth ? null : addMonths(month, -1), reopened: [...reopened, { month, reason: options.reason.trim() }] });
    return { json: { reopened: month, reversal: undo?.n ?? null }, text: `reopened ${month}` };
  }
};
