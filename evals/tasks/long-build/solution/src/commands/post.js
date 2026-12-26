import { required } from "../args.js";
import { needDate } from "../dates.js";
import { cleanTags, expand, needCurrency, settle } from "../entries.js";
import { refuse } from "../errors.js";
import { decimals, fraction, parseAmount, sum } from "../money.js";

const LINE = /^(\d{4})=(?:(-?[\d.,]+)([A-Z]{3})?(?:@([^/]*))?)?(?:\/(\S+))?$/;

export default {
  summary: "adds an entry",
  options: { date: "value", text: "value", ref: "value", tag: "value" },
  run(book, args, { parse }) {
    const { options, words } = parse(args, this.options, 2, Infinity);
    required(options, "date", "text");
    if (options.ref !== undefined && options.ref.trim() === "") refuse("E-USAGE", "--ref is empty");
    const tags = options.tag === undefined ? [] : cleanTags(options.tag.split(","));
    const typed = words.map((word) => {
      const m = LINE.exec(word) ?? refuse("E-USAGE", `not a line: ${word}`);
      const [, code, amount, currency, rate, vat] = m;
      if (rate !== undefined && !/^(?=.*[1-9])\d+(\.\d{1,6})?$/.test(rate)) refuse("E-USAGE", `not a rate: ${rate}`);
      if (amount === undefined && vat) refuse("E-USAGE", `a line without an amount has no VAT: ${word}`);
      return { word, code, amount, currency, rate, vat };
    });
    if (typed.filter((t) => t.amount === undefined).length > 1) refuse("E-USAGE", "only one line can be without an amount");
    const date = needDate(options.date);
    for (const t of typed) t.account = book.account(t.code);
    let open = null;
    const lines = [];
    for (const t of typed) {
      if (t.amount === undefined) {
        if (t.account.currency !== book.base) refuse("E-CURRENCY", `account ${t.code} needs an amount in ${t.account.currency}`);
        open = { account: t.code, currency: book.base };
        lines.push(open);
        continue;
      }
      const currency = t.currency ?? t.account.currency;
      decimals(currency);
      needCurrency(book, t.account, currency);
      if (t.rate !== undefined && currency === book.base) refuse("E-USAGE", `a rate on a line in ${book.base}: ${t.word}`);
      const amount = parseAmount(t.amount, currency);
      if (amount === 0n) refuse("E-AMOUNT", `amount is zero: ${t.word}`);
      lines.push(...expand(book, date, { account: t.account, amount, currency, rate: t.rate === undefined ? null : fraction(t.rate), vat: t.vat }));
    }
    let settled;
    if (open) {
      open.amount = open.base = -sum(lines.filter((l) => l !== open).map((l) => l.base));
      settled = lines.filter((l) => l !== open || l.base !== 0n);
    } else settled = settle(book, lines);
    const ref = options.ref?.trim() ?? null;
    if (ref !== null) {
      const reversals = book.reversals;
      const known = book.entries.find((e) => e.ref === ref && !reversals.has(e.n));
      if (known) refuse("E-REF", `ref ${ref} is already used by entry ${known.n}`);
    }
    book.needOpen(date);
    const entry = book.entry({ date, kind: "normal", text: options.text.trim(), ref, tags, lines: settled });
    book.save([entry]);
    return { json: { entry }, text: `posted ${entry.n}` };
  }
};
