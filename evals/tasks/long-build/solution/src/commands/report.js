import { period, required } from "../args.js";
import { csvLine } from "../csv.js";
import { addMonths, needDate } from "../dates.js";
import { refuse } from "../errors.js";
import { abs, compare, plain, pretty, sum } from "../money.js";
import { table } from "../table.js";

const money = (book) => ({ p: (n) => plain(n, book.base), t: (n) => pretty(n, book.base) });
const linesOf = (book, test) => book.entries.filter(test).flatMap((e) => e.lines.map((l) => ({ ...l, base: l.minor.base, date: e.date, kind: e.kind })));

function trialBalance(book, args, { parse, json }) {
  const { options } = parse(args, { at: "value", all: "flag", csv: "flag" }, 0);
  required(options, "at");
  if (options.csv && json) refuse("E-USAGE", "--csv and --json do not go together");
  const at = needDate(options.at);
  const { p, t } = money(book);
  const rows = [...book.accounts.values()].map((a) => ({ a, base: book.balance(a.code, at).base })).filter((r) => options.all || r.base !== 0n);
  const debit = sum(rows.filter((r) => r.base > 0n).map((r) => r.base));
  const credit = -sum(rows.filter((r) => r.base < 0n).map((r) => r.base));
  const sides = (base, show, empty) => [base > 0n ? show(base) : empty, base < 0n ? show(-base) : empty];
  if (options.csv) return { text: ["account,name,debit,credit", ...rows.map(({ a, base }) => csvLine([a.code, a.name, ...sides(base, p, "")]))].join("\n") };
  return {
    json: {
      report: "trial-balance", at,
      rows: rows.map(({ a, base }) => { const [d, c] = sides(base, p, p(0n)); return { account: a.code, name: a.name, debit: d, credit: c }; }),
      totals: { debit: p(debit), credit: p(credit) }
    },
    text: table([`Trial balance of ${book.info.name} at ${at} (${book.base})`, "", ["Code", "Name", "Debit", "Credit"], ...rows.map(({ a, base }) => [a.code, a.name, ...sides(base, t, "-")]), ["Total", "", t(debit), t(credit)]], [2, 3])
  };
}

function profit(book, args, { parse }) {
  const { options } = parse(args, { from: "value", to: "value", by: "value" }, 0);
  if (options.by !== undefined && options.by !== "month") refuse("E-USAGE", `cannot report by ${options.by}`);
  period(options);
  const { from, to } = options;
  const { p, t } = money(book);
  const lines = linesOf(book, (e) => e.date >= from && e.date <= to && e.kind !== "closing");
  const months = [];
  if (options.by) for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = addMonths(m, 1)) months.push(m);
  const side = (type, sign) => [...book.accounts.values()].filter((a) => a.type === type).map((a) => {
    const own = lines.filter((l) => l.account === a.code);
    return { a, amount: sign * sum(own.map((l) => l.base)), months: months.map((m) => sign * sum(own.filter((l) => l.date.startsWith(m)).map((l) => l.base))) };
  }).filter((r) => r.amount !== 0n || r.months.some((m) => m !== 0n));
  const income = side("income", -1n);
  const expenses = side("expense", 1n);
  const total = (rows) => ({ amount: sum(rows.map((r) => r.amount)), months: months.map((_, i) => sum(rows.map((r) => r.months[i]))) });
  const [ti, te] = [total(income), total(expenses)];
  const result = { amount: ti.amount - te.amount, months: ti.months.map((m, i) => m - te.months[i]) };
  const byMonth = (row) => Object.fromEntries(months.map((m, i) => [m, p(row.months[i])]));
  const shape = (rows) => rows.map((r) => ({ account: r.a.code, name: r.a.name, amount: p(r.amount), ...(options.by ? { months: byMonth(r) } : {}) }));
  const cells = (row, show = t) => [...row.months, row.amount].map(show);
  const text = (rows) => rows.map((r) => [r.a.code, r.a.name, ...cells(r)]);
  const loss = result.amount < 0n;
  return {
    json: { report: "profit", from, to, income: shape(income), expenses: shape(expenses), totalIncome: p(ti.amount), totalExpenses: p(te.amount), profit: p(result.amount), ...(options.by ? { profitByMonth: byMonth(result) } : {}) },
    text: table([
      `Profit and loss of ${book.info.name}, ${from} to ${to} (${book.base})`, "", ...(options.by ? [["Code", "Name", ...months, "Total"]] : []),
      "Income", ...text(income), ["", "Total income", ...cells(ti)], "Expenses", ...text(expenses), ["", "Total expenses", ...cells(te)],
      ["", loss ? "Loss" : "Profit", ...result.months.map(t), t(abs(result.amount))]
    ], [2, ...months.map((_, i) => i + 3)])
  };
}

function balanceSheet(book, args, { parse }) {
  const { options } = parse(args, { at: "value" }, 0);
  required(options, "at");
  const at = needDate(options.at);
  const { p, t } = money(book);
  const side = (type, sign) => [...book.accounts.values()].filter((a) => a.type === type).map((a) => ({ a, amount: sign * book.balance(a.code, at).base })).filter((r) => r.amount !== 0n);
  const [assets, liabilities, equity, income, expenses] = [side("asset", 1n), side("liability", -1n), side("equity", -1n), side("income", -1n), side("expense", 1n)];
  const total = (rows) => sum(rows.map((r) => r.amount));
  const unclosed = total(income) - total(expenses);
  const shape = (rows) => rows.map((r) => ({ account: r.a.code, name: r.a.name, amount: p(r.amount) }));
  const text = (rows) => rows.map((r) => [r.a.code, r.a.name, t(r.amount)]);
  const all = { assets: total(assets), liabilities: total(liabilities), equity: total(equity) + unclosed };
  return {
    json: { report: "balance-sheet", at, assets: shape(assets), liabilities: shape(liabilities), equity: shape(equity), unclosedProfit: p(unclosed), totalAssets: p(all.assets), totalLiabilities: p(all.liabilities), totalEquity: p(all.equity) },
    text: table([
      `Balance sheet of ${book.info.name} at ${at} (${book.base})`, "", "Assets", ...text(assets), ["", "Total assets", t(all.assets)],
      "Liabilities", ...text(liabilities), ["", "Total liabilities", t(all.liabilities)],
      "Equity", ...text(equity), ...(unclosed === 0n ? [] : [["", "Profit not yet closed", t(unclosed)]]), ["", "Total equity", t(all.equity)]
    ], [2])
  };
}

function vat(book, args, { parse }) {
  const { options } = parse(args, { from: "value", to: "value" }, 0);
  period(options);
  const { from, to } = options;
  const { p, t } = money(book);
  const fields = ["netSales", "vatSales", "netPurchases", "vatPurchases"];
  const zero = () => Object.fromEntries(fields.map((f) => [f, 0n]));
  const codes = new Map();
  const totals = zero();
  for (const l of linesOf(book, (e) => e.date >= from && e.date <= to)) {
    const code = l.vat ?? l.vatOf;
    if (!code) continue;
    const sales = l.vat ? book.accounts.get(l.account)?.type === "income" : l.account === book.role("vatOutput");
    const field = (l.vat ? "net" : "vat") + (sales ? "Sales" : "Purchases");
    if (!codes.has(code)) codes.set(code, zero());
    for (const row of [codes.get(code), totals]) row[field] += sales ? -l.base : l.base;
  }
  const due = totals.vatSales - totals.vatPurchases;
  const rows = [...codes].sort((a, b) => compare(a[0], b[0]));
  const shape = (row) => Object.fromEntries(fields.map((f) => [f, p(row[f])]));
  const cells = (row) => fields.map((f) => t(row[f]));
  return {
    json: { report: "vat", from, to, rows: rows.map(([code, row]) => ({ code, ...shape(row) })), totals: shape(totals), due: p(due) },
    text: table([`VAT of ${book.info.name}, ${from} to ${to} (${book.base})`, "", ["Code", "Net sales", "VAT on sales", "Net purchases", "VAT on purchases"], ...rows.map(([code, row]) => [code, ...cells(row)]), ["Total", ...cells(totals)], ["VAT due", t(due)]], [1, 2, 3, 4])
  };
}

function statement(book, args, { parse }) {
  const { options, words } = parse(args, { from: "value", to: "value" }, 1);
  period(options);
  const { from, to } = options;
  const account = book.account(words[0], { closed: true });
  const foreign = account.currency !== book.base;
  const own = (l) => (foreign ? l.minor.amount : l.minor.base);
  const found = book.entries.flatMap((e) => e.lines.filter((l) => l.account === account.code).map((l) => ({ e, l }))).sort((a, b) => compare(a.e.date, b.e.date) || a.e.n - b.e.n);
  const before = found.filter(({ e }) => e.date < from);
  const during = found.filter(({ e }) => e.date >= from && e.date <= to);
  const opening = sum(before.map(({ l }) => own(l)));
  const openingBase = sum(before.map(({ l }) => l.minor.base));
  let balance = opening;
  const rows = during.filter(({ l }) => !foreign || l.minor.amount !== 0n).map(({ e, l }) => ({ e, l, amount: own(l), balance: (balance += own(l)) }));
  const closingBase = openingBase + sum(during.map(({ l }) => l.minor.base));
  const p = (n) => plain(n, account.currency);
  const t = (n) => pretty(n, account.currency);
  return {
    json: {
      report: "account", account: account.code, name: account.name, currency: account.currency, from, to, opening: p(opening), closing: p(balance), openingBase: plain(openingBase, book.base), closingBase: plain(closingBase, book.base),
      rows: rows.map((r) => ({ entry: r.e.n, date: r.e.date, text: r.e.text, amount: p(r.amount), base: plain(r.l.minor.base, book.base), balance: p(r.balance) }))
    },
    text: table([`Account ${account.code} ${account.name}, ${from} to ${to} (${account.currency})`, "", ["Entry", "Date", "Text", "Amount", "Balance"], ["", "", "Opening balance", "-", t(opening)],
      ...rows.map((r) => [String(r.e.n), r.e.date, r.e.text, t(r.amount), t(r.balance)]), ["", "", "Closing balance", "-", t(balance)]], [0, 3, 4])
  };
}

const reports = { "trial-balance": trialBalance, profit, "balance-sheet": balanceSheet, vat, account: statement };
export default {
  summary: "prints a report: trial-balance, profit, balance-sheet, vat or account",
  options: { at: "value", from: "value", to: "value", by: "value" },
  run(book, args, tools) {
    const [name, ...rest] = args;
    if (!Object.hasOwn(reports, name ?? "")) refuse("E-USAGE", `unknown report: ${name ?? "none"}`);
    return reports[name](book, rest, tools);
  }
};
