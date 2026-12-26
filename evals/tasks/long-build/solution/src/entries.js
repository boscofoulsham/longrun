// Turning typed or imported lines into journal lines: currency, VAT, rounding.
import { refuse } from "./errors.js";
import { abs, convert, divide, plain, sum } from "./money.js";

export function needCurrency(book, account, currency) {
  if (account.currency !== book.base && account.currency !== currency) refuse("E-CURRENCY", `account ${account.code} takes ${account.currency}, not ${currency}`);
}
/** One gross line, as the one or two lines it becomes. rate is null to look it up. */
export function expand(book, date, { account, amount, currency, rate = null, vat = null }) {
  let tax = 0n;
  let taxAccount = null;
  if (vat) {
    if (account.type === "liability" || account.type === "equity") refuse("E-VAT", `no VAT on account ${account.code}`);
    const percent = book.vatPercent(vat, date);
    tax = divide(amount * percent.num, 100n * percent.den + percent.num);
    taxAccount = book.role(account.type === "income" ? "vatOutput" : "vatInput");
  }
  const factor = currency === book.base ? null : (rate ?? book.rate(currency, date));
  const line = (code, minor, extra) => ({ account: code, amount: minor, currency, base: factor ? convert(minor, currency, factor, book.base) : minor, ...extra });
  const lines = [line(account.code, amount - tax, vat ? { vat } : {})];
  if (tax !== 0n) lines.push(line(taxAccount, tax, { vatOf: vat }));
  return lines;
}
/** Adds the rounding line if that is allowed, or refuses. */
export function settle(book, lines) {
  const off = sum(lines.map((l) => l.base));
  if (off === 0n) return lines;
  if (abs(off) <= 2n && lines.some((l) => l.currency !== book.base)) return [...lines, { account: book.role("rounding"), amount: -off, currency: book.base, base: -off }];
  return refuse("E-BALANCE", `entry is off by ${plain(off, book.base)} ${book.base}`);
}
export function reversal(book, entry, { date, text }, ahead = 0) {
  return book.entry({
    date, kind: "reversal", text: text ?? `Reversal of ${entry.n}: ${entry.text}`, tags: entry.tags ?? [], reverses: entry.n,
    lines: entry.lines.map((l) => ({ ...l, amount: -l.minor.amount, base: -l.minor.base }))
  }, ahead);
}
export function cleanTags(list) {
  const tags = list.map((t) => t.trim().toLowerCase());
  for (const t of tags) if (!/^[\p{L}\d-]+$/u.test(t)) refuse("E-USAGE", `not a tag: ${t}`);
  return [...new Set(tags)].sort();
}
export const cleanText = (text) => text.replace(/\s+/g, " ").trim();
export function showEntry(entry, extra = "") {
  return [`${entry.n}  ${entry.date}  ${entry.kind}  ${entry.text}${extra}`, ...entry.lines.map((l) => `  ${l.account}  ${l.amount} ${l.currency}  ${l.base}`)].join("\n");
}
