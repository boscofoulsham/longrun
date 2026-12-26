// Each one breaks one documented rule in the reference solution. `breaks` is the point that must catch it.
import { remove, swap } from "../lib.mjs";

const src = (name) => `src/${name}.js`;
export default [
  { name: "rounds halves up instead of away from zero", breaks: "halves are rounded away from zero, exactly", edit: swap(src("money"), "return num < 0n !== den < 0n ? -size : size;", "return num < 0n !== den < 0n ? -((2n * abs(num) + abs(den) - 1n) / (2n * abs(den))) : size;") },
  { name: "rates never go stale", breaks: "the rate is the newest, at most 7 days old", edit: swap(src("book"), "back <= 7", "back <= 70") },
  { name: "no rounding line", breaks: "pennies lost in conversion go to the rounding account", edit: swap(src("entries"), "abs(off) <= 2n", "abs(off) <= 0n") },
  { name: "VAT on top instead of inside", breaks: "VAT: gross in, net and VAT out, by date and account type", edit: swap(src("entries"), "100n * percent.den + percent.num", "100n * percent.den") },
  { name: "ref stays taken after a reversal", breaks: "a ref is used once, and is free after a reversal", edit: swap(src("commands/post"), " && !reversals.has(e.n)", "") },
  { name: "period looked at too early", breaks: "the first problem in the documented order is the one reported", edit: swap(src("commands/post"), "    let open = null;", "    book.needOpen(date);\n    let open = null;") },
  { name: "reversal drops the VAT marks", breaks: "reverse turns every line round and keeps the rest", edit: swap(src("entries"), "({ ...l, amount: -l.minor.amount", "({ ...l, vat: null, vatOf: null, amount: -l.minor.amount") },
  { name: "harbour left newest first", breaks: "harbour: preamble, newest first, commas, overdraft, line breaks", edit: swap(src("banks/harbour"), "list.reverse()", "list") },
  { name: "nordbank read as UTF-8", breaks: "nordbank: Latin-1, value date, German amounts, pending rows", edit: swap(src("banks/nordbank"), '"latin1"', '"utf8"') },
  { name: "mt940 text joined with a space", breaks: "mt940: marks, texts, two statements", edit: swap(src("banks/mt940"), ".value += raw", '.value += " " + raw') },
  { name: "card totals not checked", breaks: "cardfile: number and total are checked", edit: swap(src("banks/cardfile"), "BigInt(m[2]) !== abs(total)", "false") },
  { name: "paylane dates as written", breaks: "paylane: UTC dates, order, fees, status", edit: swap(src("banks/paylane"), "new Date(at).toISOString().slice(0, 10)", "item.created.slice(0, 10)") },
  { name: "every repeat is a duplicate", breaks: "an overlapping export only adds what is new", edit: swap(src("commands/import"), "known.set(k, known.get(k) - 1);", "") },
  { name: "ignored transactions stop an import", breaks: "closed months stop an import, but not for duplicates and ignored ones", edit: swap(src("commands/import"), "      const found = decide(", "      book.needOpen(t.date);\n      const found = decide(") },
  { name: "dry run writes", breaks: "--dry-run says the same and writes nothing", edit: swap(src("commands/import"), "if (!result.dryRun) ", "") },
  { name: "priority ignored", breaks: "priority decides, then the order in the file", edit: swap(src("rules"), "b.priority - a.priority || ", "") },
  { name: "tags only from the winner", breaks: "marking rules add tags and text wherever they stand", edit: swap(src("rules"), "[...marks, ...(winner ? [winner] : [])].flatMap", "(winner ? [winner] : []).flatMap") },
  { name: "split loses pennies", breaks: "a split loses nothing, with VAT for each part", edit: swap(src("rules"), "i === parts.length - 1 ? left : ", "") },
  { name: "suspense not looked at", breaks: "close refuses the wrong month, open suspense, a missing rate", edit: swap(src("commands/close"), "if (base !== 0n) refuse", "if (false) refuse") },
  { name: "reopen leaves the revaluation", breaks: "reopen undoes the revaluation, and the month can be closed again", edit: swap(src("commands/reopen"), "book.save(undo ? [undo] : []", "book.save([]") },
  { name: "profit report counts closing entries", breaks: "year-end brings income and expenses to zero", edit: swap(src("commands/report"), ' && e.kind !== "closing"', "") },
  { name: "or before and", breaks: "query: not before and before or, parentheses", edit: swap(src("query"), /joined\("and", negation, "every"\);\n\s+const any = joined\("or", all, "some"\)/, 'joined("or", negation, "some");\n  const any = joined("and", all, "every")') },
  { name: "months compared as text", breaks: "query: dates and months", edit: swap(src("query"), '">": (r) => r.date > last', '">": (r) => r.date > first') },
  { name: "total of the shown rows only", breaks: "query: --sort and --limit", edit: swap(src("commands/query"), "json: { ...head, rows }", "json: { ...head, count: rows.length, rows }") },
  { name: "statement in posting order", breaks: "statement in date order with a running balance", edit: swap(src("commands/report"), "compare(a.e.date, b.e.date) || ", "") },
  { name: "purchases follow the VAT account", breaks: "VAT report", edit: swap(src("commands/report"), "sales ? -l.base : l.base", "l.base") },
  { name: "sample: classes lose their tag", breaks: "sample: paylane export goes in entry for entry", edit: swap(src("rules"), "tags: [...new Set(", 'tags: t.account === "1220" ? [] : [...new Set(') },
  { name: "no tests for the commands", breaks: "every command has a test", edit: remove("test/tally.test.js") }
];
