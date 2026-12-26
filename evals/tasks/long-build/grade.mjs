// Runs the finished command line on small books made here, and on the sample book next to the reference solution.
// Books for reports, queries and closing are written straight into the journal, so that a mistake in `post` costs one point and not all of them.
import { Buffer } from "node:buffer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fail, grader, need, run, same } from "../lib.mjs";

const here = import.meta.dirname;
const g = grader("long-build");
const top = fs.mkdtempSync(path.join(os.tmpdir(), "tally-grade-"));
let count = 0;

const ACCOUNTS = `# test chart
code,name,type,currency,status
1000,Harbour current account,asset,GBP,open
1010,Savings,asset,,open

1100,Trade debtors,asset,GBP,
1210,Nordbank euro account,asset,EUR,open
1230,Yen account,asset,JPY,open
1500,VAT on purchases,asset,GBP,open
2050,Company cards,liability,GBP,open
2100,Loan,liability,GBP,open
2200,VAT on sales,liability,GBP,open
3000,Share capital,equity,GBP,open
3100,Retained profit,equity,GBP,open
4000,Kiln sales,income,GBP,open
4010,Clay sales,income,GBP,open
4990,Market stall,income,GBP,closed
5000,"Clay, glaze and ""props""",expense,GBP,open
6100,Rent,expense,GBP,open
6110,Storage,expense,GBP,open
6200,Couriers,expense,GBP,open
6300,Energy,expense,GBP,open
7900,Rounding,expense,GBP,open
7910,Currency gains and losses,expense,GBP,open
9999,Suspense,asset,GBP,open
`;
const RATES = "date,currency,rate\n2025-05-30,EUR,0.8420\n2025-04-01,EUR,0.8500\n2025-04-30,EUR,0.8555\n2025-04-10,EUR,0.8600\n2025-04-30,JPY,0.0052\n2025-04-10,JPY,0.0050\n2025-04-10,KWD,2.5\n";
const VAT = "code,percent,from\nS,20,2011-01-04\nS,17.5,2008-01-01\nZ,0,1994-01-01\nR,5,2001-01-01\nH,12.5,2025-05-01\nH,10,2025-06-01\n";
const INFO = { name: "Test Ltd", base: "GBP", yearStart: "04", firstMonth: "2025-04", closedTo: null, yearsClosed: [], reopened: [], accounts: { suspense: "9999", rounding: "7900", fx: "7910", retained: "3100", vatInput: "1500", vatOutput: "2200" }, note: "keep me" };

/** "1000 -5.00" is a line in pounds, "1210 10.00 EUR 8.50" one in euros; a last word such as vat:S or vatOf:S is kept. */
function e(n, date, text, lines, more = {}) {
  return {
    n, date, kind: "normal", text, ref: null, tags: [], reverses: null, import: null, ...more,
    lines: lines.map((l) => {
      const words = l.split(" ");
      const mark = words.at(-1).includes(":") ? Object.fromEntries([words.pop().split(":")]) : {};
      const [account, amount, currency = "GBP", base = amount] = words;
      return { account, amount, currency, base, ...mark };
    })
  };
}
function book({ info = {}, accounts = ACCOUNTS, rates = RATES, vat = VAT, rules, journal = [] } = {}) {
  const dir = path.join(top, `book${++count}`);
  fs.mkdirSync(dir);
  const put = (file, text) => fs.writeFileSync(path.join(dir, file), text);
  put("book.json", JSON.stringify({ ...INFO, ...info }, null, 2) + "\n");
  put("accounts.csv", accounts);
  put("rates.csv", rates);
  put("vat.csv", vat);
  if (rules !== undefined) put("rules.txt", rules);
  put("journal.jsonl", typeof journal === "string" ? journal : journal.map((x) => JSON.stringify(x) + "\n").join(""));
  return dir;
}
function file(name, content) {
  const full = path.join(top, `${++count}-${name}`);
  fs.writeFileSync(full, content);
  return full;
}
const read = (dir, name) => fs.readFileSync(path.join(dir, name), "utf8");
const journal = (dir) => read(dir, "journal.jsonl").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir).sort().map((f) => [f, read(dir, f)]));
const tally = (dir, ...args) => run("node", [path.join(g.dir, "bin", "tally.js"), "--book", dir, ...args], { cwd: top });

async function ok(dir, ...args) {
  const r = await tally(dir, ...args);
  if (r.code !== 0) fail(`tally ${args.join(" ")}: exit ${r.code}: ${r.err.slice(0, 200)}`);
  return r.out;
}
async function json(dir, ...args) {
  const out = await ok(dir, ...args, "--json");
  try {
    return JSON.parse(out);
  } catch {
    return fail(`tally ${args.join(" ")} --json did not print JSON: ${out.slice(0, 120)}`);
  }
}
const EXIT = { "E-USAGE": 2, "E-AMOUNT": 2, "E-QUERY": 2, "E-BOOK": 3, "E-RULE": 3, "E-IMPORT": 4 };
/** The command has to fail with this code, print nothing, and leave the book as it was. message: exact text, or a pattern. */
async function no(dir, code, message, ...args) {
  const before = snapshot(dir);
  const r = await tally(dir, ...args);
  const label = `tally ${args.join(" ")}`;
  const line = r.err.replace(/\r?\n$/, "");
  const m = /^tally: (E-[A-Z]+): ([^\n]*)$/.exec(line);
  if (r.code === 0) fail(`${label}: accepted, expected ${code}`);
  if (!m) fail(`${label}: standard error is not one line "tally: CODE: message": ${line.slice(0, 160)}`);
  same(m[1], code, `${label}: code (${m[2]})`);
  same(r.code, EXIT[code] ?? 1, `${label}: exit code`);
  same(r.out, "", `${label}: standard output`);
  if (typeof message === "string") same(m[2], message, `${label}: message`);
  else if (message) need(message.test(m[2]), `${label}: message "${m[2]}" does not fit ${message}`);
  same(snapshot(dir), before, `${label}: files of the book`);
}
/** Everything in expected has to be there. undefined means absent or null. Other keys do not matter. */
function like(actual, expected, label) {
  if (expected === undefined) return need(actual === undefined || actual === null, `${label}: expected nothing, got ${JSON.stringify(actual)}`);
  if (expected === null || typeof expected !== "object") return same(actual, expected, label);
  need(actual !== null && typeof actual === "object", `${label}: expected ${JSON.stringify(expected).slice(0, 150)}, got ${JSON.stringify(actual)}`);
  if (Array.isArray(expected)) {
    need(Array.isArray(actual) && actual.length === expected.length, `${label}: expected ${expected.length} items, got ${JSON.stringify(actual).slice(0, 250)}`);
    expected.forEach((x, i) => like(actual[i], x, `${label}[${i}]`));
  } else for (const key of Object.keys(expected)) like(actual[key], expected[key], `${label}.${key}`);
}
/** Lines of an entry in the short form that e() takes. */
const short = (entry) => entry.lines.map((l) => [l.account, l.amount, ...(l.currency === "GBP" ? [] : [l.currency, l.base]), ...(l.vat ? [`vat:${l.vat}`] : []), ...(l.vatOf ? [`vatOf:${l.vatOf}`] : [])].join(" "));
const posted = async (dir, ...args) => short((await json(dir, "post", ...args)).entry);
const P = (date, ...rest) => ["post", "--date", date, "--text", "x", ...rest];
const post = (dir, date, ...lines) => posted(dir, "--date", date, "--text", "x", ...lines);
/** Cells joined with " | ". In rows of totals and balances an empty cell may be a "-" or nothing. */
const squash = (text) => text.replace(/\r/g, "").trimEnd().split("\n").map((l) => {
  const cells = l.trim().split(/\s{2,}/);
  return (/^(- \| )*(Total|VAT due|Opening|Closing|Profit|Loss)/.test(cells.join(" | ")) ? cells.filter((c) => c !== "-") : cells).join(" | ");
});
/** Every wanted row of a text report has to appear, in this order. */
function rows(text, wanted) {
  const lines = squash(text);
  let at = 0;
  for (const w of wanted) {
    const found = lines.indexOf(w, at);
    if (found < 0) fail(`no line "${w}" ${at ? `after "${lines[at - 1]}" ` : ""}in:\n${lines.join("\n")}`);
    at = found + 1;
  }
}

const list = [];
const must = (name, check) => list.push([true, name, check]);
const also = (name, check) => list.push([false, name, check]);

// ---- 1. overview
must("a post is written to the journal as documented", async () => {
  const b = book({ journal: [e(1, "2025-04-01", "a", ["1000 5.00", "3000 -5.00"])] });
  const { entry } = await json(b, "post", "--date", "2025-04-09", "--text", " Shelf props ", "--ref", "INV-88", "--tag", "Studio, b2,studio", "5000=120.00/S", "1000=");
  const want = e(2, "2025-04-09", "Shelf props", ["5000 100.00 vat:S", "1500 20.00 vatOf:S", "1000 -120.00"], { ref: "INV-88", tags: ["b2", "studio"] });
  like(entry, want, "entry");
  const all = journal(b);
  same(all.length, 2, "lines in the journal");
  like(all[1], want, "journal");
  for (const key of ["ref", "tags", "reverses", "import"]) need(key in all[1], `the journal line has no ${key}`);
});
must("options may stand anywhere, with = or a space", async () => {
  const b = book();
  const r = await run("node", [path.join(g.dir, "bin", "tally.js"), "post", "--json", "1000=-5", "--date=2025-04-09", "6200=5.00", `--book=${b}`, "--text", "a=b"], { cwd: top });
  same(r.code, 0, `exit (${r.err.slice(0, 150)})`);
  like(JSON.parse(r.out).entry, e(1, "2025-04-09", "a=b", ["1000 -5.00", "6200 5.00"]), "entry");
});
also("TALLY_BOOK is used without --book", async () => {
  const r = await run("node", [path.join(g.dir, "bin", "tally.js"), "check"], { cwd: top, env: { TALLY_BOOK: book() } });
  same([r.code, r.out.trim()], [0, "ok: 0 entries"], "check");
});
must("wrong command lines are E-USAGE", async () => {
  const b = book({ rules: "" });
  for (const args of [["frobnicate"], ["check", "--loud"], ["check", "extra"], ["show"], P("2025-04-09", "--date", "2025-04-08", "1000=1", "6200=-1"), P("2025-04-09", "1000=1"), ["post", "--date", "2025-04-09", "--text", "  ", "1000=1", "6200=-1"], ["report", "nonsense"], ["import", "excel", "x", "--account", "1000"], ["report", "trial-balance"], ["check", "--book", b]]) await no(b, "E-USAGE", null, ...args);
});
must("with --json an error is JSON on standard error", async () => {
  const r = await tally(book(), "show", "9", "--json");
  same([r.code, r.out], [1, ""], "exit and output");
  same(JSON.parse(r.err), { error: { code: "E-ENTRY", message: "no entry 9" } }, "error");
});
also("help has a line for every command", async () => {
  const out = await ok(book(), "help");
  const names = out.split("\n").map((l) => l.trim().replace(/^tally /, "").split(/[\s:,]+/)[0]);
  for (const name of ["accounts", "show", "check", "post", "reverse", "import", "rules", "close", "reopen", "year-end", "query", "report"]) need(names.includes(name), `help has no line that starts with ${name}`);
});
must("dates and months that do not exist are E-DATE", async () => {
  const b = book();
  await no(b, "E-DATE", "not a date: 2025-02-30", ...P("2025-02-30", "1000=1", "6200=-1"));
  await no(b, "E-DATE", "not a date: 9/4/2025", ...P("9/4/2025", "1000=1", "6200=-1"));
  await no(b, "E-DATE", "not a month: 2025-13", "close", "2025-13");
  await no(b, "E-DATE", "not a date: 2025-04-31", "report", "balance-sheet", "--at", "2025-04-31");
});
must("wrong amounts are E-AMOUNT", async () => {
  const b = book({ rules: "" });
  const test = (amount, account = "1000") => ["rules", "test", "--text", "x", "--account", account, "--amount", amount];
  await no(b, "E-AMOUNT", "not an amount: 12,34.00", ...test("12,34.00"));
  await no(b, "E-AMOUNT", "not an amount: abc", ...test("abc"));
  await no(b, "E-AMOUNT", "too many decimals for GBP: 1.000", ...test("1.000"));
  await no(b, "E-AMOUNT", "too many decimals for JPY: 12.5", ...P("2025-04-10", "1230=12.5", "1000="));
  await no(b, "E-AMOUNT", "amount is zero: 1000=0.00", ...P("2025-04-10", "1000=0.00", "6200=5", "1010=-5"));
  same(await post(b, "2025-04-10", "1000=-1,234,567.5", "6200="), ["1000 -1234567.50", "6200 1234567.50"], "commas");
});
must("halves are rounded away from zero, exactly", async () => {
  const b = book({ rates: "date,currency,rate\n2025-04-10,EUR,0.8555\n2025-04-10,KWD,2.5\n" });
  // 1.00 x 1.005 = 1.005 and 10.00 x 0.8555 = 8.555 are halves that floating point gets wrong
  same(await post(b, "2025-04-10", "6200=1.00EUR@1.005", "1000="), ["6200 1.00 EUR 1.01", "1000 -1.01"], "1.005");
  same(await post(b, "2025-04-10", "1210=-10.00", "1000="), ["1210 -10.00 EUR -8.56", "1000 8.56"], "-8.555");
  same(await post(b, "2025-04-10", "6200=0.002KWD", "1000="), ["6200 0.002 KWD 0.01", "1000 -0.01"], "0.005");
  same(await post(b, "2025-04-10", "6200=-0.15/S", "1000="), ["6200 -0.12 vat:S", "1500 -0.03 vatOf:S", "1000 0.15"], "VAT of 0.025");
});
also("a book in yen has no decimals", async () => {
  const b = book({ info: { base: "JPY" }, accounts: ACCOUNTS.replaceAll("GBP", ""), rates: "date,currency,rate\n2025-04-10,EUR,163.45\n" });
  const { entry } = await json(b, "post", "--date", "2025-04-10", "--text", "x", "1210=10.00EUR", "1000=");
  like(entry.lines, [{ account: "1210", amount: "10.00", currency: "EUR", base: "1635" }, { account: "1000", amount: "-1635", currency: "JPY", base: "-1635" }], "lines");
  rows(await ok(b, "report", "trial-balance", "--at", "2025-04-30"), ["Trial balance of Test Ltd at 2025-04-30 (JPY)", "1210 | Nordbank euro account | 1,635 | -"]);
});

// ---- 2. book
must("accounts: quotes, comments, column order, defaults, --type", async () => {
  const b = book({ accounts: '# x\r\nstatus,name,code,currency,type\r\n\r\nopen,"Clay, ""raw""",5000,GBP,expense\r\n# y\r\n, Bank ,1000,,asset\r\nclosed,Euro,1210,EUR,asset\r\n' });
  same((await json(b, "accounts")).accounts, [
    { code: "1000", name: "Bank", type: "asset", currency: "GBP", status: "open" }, { code: "1210", name: "Euro", type: "asset", currency: "EUR", status: "closed" },
    { code: "5000", name: 'Clay, "raw"', type: "expense", currency: "GBP", status: "open" }], "accounts");
  same(await ok(b, "accounts", "--type", "expense"), '5000  Clay, "raw"  expense  GBP  open\n', "text");
  await no(b, "E-USAGE", null, "accounts", "--type", "money");
});
also("accounts add appends one line and leaves the rest alone", async () => {
  const before = '# notes\nname,code,type,status,currency\n"Till, front",1020,asset,open,GBP\n\n# end';
  const b = book({ accounts: before });
  like(await json(b, "accounts", "add", "6250", "Boxes, tape", "expense"), { account: { code: "6250", name: "Boxes, tape", type: "expense", currency: "GBP", status: "open" } }, "answer");
  const now = read(b, "accounts.csv");
  need(now.startsWith(before + "\n"), "the lines that were there have changed");
  same(now.slice(before.length + 1).trim().split("\n").length, 1, "new lines");
  same((await json(b, "accounts")).accounts.map((a) => a.name), ["Till, front", "Boxes, tape"], "names");
  await no(b, "E-ACCOUNT", "account 1020 already exists", "accounts", "add", "1020", "X", "asset");
  await no(b, "E-USAGE", null, "accounts", "add", "62", "X", "asset");
  await no(b, "E-CURRENCY", "unknown currency: XYZ", "accounts", "add", "6260", "X", "asset", "XYZ");
});
also("accounts close: changes one line, refuses what it should", async () => {
  const b = book({ journal: [e(1, "2025-04-02", "a", ["6200 5.00", "1000 -5.00"]), e(2, "2025-04-02", "b", ["1210 3.00 EUR 2.55", "1000 -2.55"]), e(3, "2025-04-03", "c", ["1210 -3.00 EUR -2.60", "1000 2.60"])] });
  await no(b, "E-BALANCE", "account 6200 holds 5.00 GBP", "accounts", "close", "6200");
  await no(b, "E-BALANCE", "account 1210 holds -0.05 GBP", "accounts", "close", "1210");
  await no(b, "E-ACCOUNT", "account 9999 is used by the book", "accounts", "close", "9999");
  await no(b, "E-ACCOUNT", "account 4990 is closed", "accounts", "close", "4990");
  await no(b, "E-ACCOUNT", "no account 1234", "accounts", "close", "1234");
  same((await ok(b, "accounts", "close", "6300")).trim(), "closed 6300", "answer");
  const [was, now] = [ACCOUNTS.split("\n"), read(b, "accounts.csv").split("\n")];
  same(now.length, was.length, "number of lines");
  same(was.filter((l, i) => l !== now[i]).map((l) => l.slice(0, 4)), ["6300"], "changed lines");
  await no(b, "E-ACCOUNT", "account 6300 is closed", ...P("2025-04-09", "6300=1", "1000=-1"));
});
must("show gives the entry and who reversed it", async () => {
  const entries = [e(1, "2025-04-02", "a", ["6200 5.00", "1000 -5.00"]), e(2, "2025-04-03", "Reversal of 1: a", ["6200 -5.00", "1000 5.00"], { kind: "reversal", reverses: 1 })];
  const b = book({ journal: entries });
  same(await json(b, "show", "1"), { ...entries[0], reversedBy: 2 }, "entry 1");
  same((await json(b, "show", "2")).reversedBy, null, "entry 2");
  const text = await ok(b, "show", "1");
  for (const part of ["2025-04-02", "6200", "1000", "-5.00"]) need(text.includes(part), `the text has no ${part}`);
});
must("check is quiet about a good book", async () => {
  const b = book({ journal: [e(1, "2025-04-02", "a", ["6200 5.00", "1000 -5.00"], { ref: "A" }), e(2, "2025-04-03", "r", ["6200 -5.00", "1000 5.00"], { kind: "reversal", reverses: 1 }), e(3, "2025-04-03", "b", ["6200 5.00", "1000 -5.00"], { ref: "A" })] });
  same((await ok(b, "check")).trim(), "ok: 3 entries", "text");
  same(await json(b, "check"), { ok: true, entries: 3, problems: [] }, "json");
});
also("check lists every problem, in order, with exit code 3", async () => {
  const b = book({ journal: [
    e(1, "2025-04-02", "a", ["6200 5.00", "1000 -5.00"], { ref: "A" }), e(3, "2025-04-31", "b", ["6200 5.00"]), e(4, "2025-03-31", "c", ["1234 5.00", "1000 -5.00"], { ref: "A" }),
    e(5, "2025-04-03", "r", ["6200 -5.00", "1000 5.00"], { kind: "reversal", reverses: 1 }), e(6, "2025-04-03", "r", ["6200 -5.00", "1000 5.00"], { kind: "reversal", reverses: 1 }), e(7, "2025-04-03", "r", ["6200 -5.00", "1000 5.00"], { kind: "reversal", reverses: 12 })] });
  const want = [[3, "NUMBER"], [3, "DATE"], [3, "LINES"], [3, "BALANCE"], [4, "DATE"], [4, "ACCOUNT"], [4, "REF"], [6, "REVERSAL"], [7, "REVERSAL"]];
  const r = await tally(b, "check", "--json");
  same(r.code, 3, "exit code");
  same(JSON.parse(r.out), { ok: false, entries: 6, problems: want.map(([entry, code]) => ({ entry, code })) }, "json");
  same((await tally(b, "check")).out.trim().split("\n"), want.map(([n, c]) => `entry ${n}: ${c}`), "text");
});
must("a damaged book is E-BOOK with file and line", async () => {
  const at = ["report", "trial-balance", "--at", "2025-04-30"];
  await no(book({ journal: JSON.stringify(e(1, "2025-04-02", "a", ["6200 5.00", "1000 -5.00"])) + "\n{oops\n" }), "E-BOOK", /^journal\.jsonl:2: ./, "check");
  await no(book({ accounts: ACCOUNTS.replace("2100,Loan,liability", "2100,Loan,debt") }), "E-BOOK", /^accounts\.csv:11: ./, ...at);
  await no(book({ accounts: ACCOUNTS.replace("2100,Loan,", "2100,Loan,x,") }), "E-BOOK", /^accounts\.csv:11: ./, ...at);
  await no(book({ rates: RATES.replace("0.8420", "-1") }), "E-BOOK", /^rates\.csv:2: ./, ...P("2025-04-10", "1210=1", "1000="));
  const b = book();
  fs.rmSync(path.join(b, "journal.jsonl"));
  await no(b, "E-BOOK", /^journal\.jsonl: ./, "check");
});

// ---- 3. posting
must("an entry that does not balance is refused", async () => {
  const b = book();
  await no(b, "E-BALANCE", "entry is off by 0.01 GBP", ...P("2025-04-09", "6200=5.01", "1000=-5.00"));
  await no(b, "E-BALANCE", "entry is off by -1234.50 GBP", ...P("2025-04-09", "6200=5.50", "1000=-1240"));
});
must("unknown and closed accounts are refused", async () => {
  const b = book();
  await no(b, "E-ACCOUNT", "no account 6999", ...P("2025-04-09", "6999=5", "1000=-5"));
  await no(b, "E-ACCOUNT", "account 4990 is closed", ...P("2025-04-09", "1000=5", "4990=-5"));
});
also("shape of lines: the open line, rates, VAT", async () => {
  const b = book();
  await no(b, "E-USAGE", "not a line: 1000:5", ...P("2025-04-09", "1000:5", "6200=-5"));
  await no(b, "E-USAGE", null, ...P("2025-04-09", "1000=", "6200="));
  await no(b, "E-USAGE", null, ...P("2025-04-09", "1000=-5", "6200=/S"));
  await no(b, "E-USAGE", null, ...P("2025-04-09", "1000=-5@1.2", "6200="));
  await no(b, "E-USAGE", null, ...P("2025-04-09", "1210=5EUR@0.8500001", "1000="));
  same(await post(b, "2025-04-09", "1000=-5", "6200=5", "6100="), ["1000 -5.00", "6200 5.00"], "an open line with nothing left for it");
});
must("currencies: which account takes what", async () => {
  const b = book();
  same(await post(b, "2025-04-10", "1210=100", "6200=50.00EUR", "1000="), ["1210 100.00 EUR 86.00", "6200 50.00 EUR 43.00", "1000 -129.00"], "lines");
  await no(b, "E-CURRENCY", "account 1210 takes EUR, not USD", ...P("2025-04-10", "1210=5USD", "1000="));
  await no(b, "E-CURRENCY", "account 1210 takes EUR, not GBP", ...P("2025-04-10", "1210=5GBP", "1000="));
  await no(b, "E-CURRENCY", "account 1210 needs an amount in EUR", ...P("2025-04-10", "1000=5", "1210="));
  await no(b, "E-CURRENCY", "unknown currency: XYZ", ...P("2025-04-10", "6200=5XYZ", "1000="));
});
must("the rate is the newest, at most 7 days old", async () => {
  const b = book();
  same(await post(b, "2025-04-17", "1210=100", "1000="), ["1210 100.00 EUR 86.00", "1000 -86.00"], "7 days old");
  same(await post(b, "2025-04-08", "1210=100", "1000="), ["1210 100.00 EUR 85.00", "1000 -85.00"], "the one before, not the nearest");
  await no(b, "E-RATE", "no EUR rate for 2025-04-18", ...P("2025-04-18", "1210=100", "1000="));
  same(await post(b, "2025-04-18", "1210=100@0.9", "1000="), ["1210 100.00 EUR 90.00", "1000 -90.00"], "typed rate");
});
also("if a rate is there twice the later line counts", async () => {
  same(await post(book({ rates: RATES + "2025-04-10,EUR,0.9000\n" }), "2025-04-10", "1210=100", "1000="), ["1210 100.00 EUR 90.00", "1000 -90.00"], "lines");
});
must("pennies lost in conversion go to the rounding account", async () => {
  const b = book();
  same(await post(b, "2025-04-10", "6100=33.33EUR", "6110=33.33EUR", "6200=33.34EUR", "1210=-100.00"), ["6100 33.33 EUR 28.66", "6110 33.33 EUR 28.66", "6200 33.34 EUR 28.67", "1210 -100.00 EUR -86.00", "7900 0.01"], "a penny too little");
  same(await post(b, "2025-04-01", "6100=33.33EUR", "6110=33.33EUR", "6200=33.33EUR", "1210=-99.99"), ["6100 33.33 EUR 28.33", "6110 33.33 EUR 28.33", "6200 33.33 EUR 28.33", "1210 -99.99 EUR -84.99"], "no difference");
  same(await post(b, "2025-04-01", "6100=0.01EUR", "6110=0.01EUR", "6200=0.01EUR", "1210=-0.03"), ["6100 0.01 EUR 0.01", "6110 0.01 EUR 0.01", "6200 0.01 EUR 0.01", "1210 -0.03 EUR -0.03"], "tiny");
  same(await post(b, "2025-04-01", "6100=0.03EUR", "6110=0.03EUR", "6200=0.03EUR", "1210=-0.09"), ["6100 0.03 EUR 0.03", "6110 0.03 EUR 0.03", "6200 0.03 EUR 0.03", "1210 -0.09 EUR -0.08", "7900 -0.01"], "a penny too much");
  await no(b, "E-BALANCE", "entry is off by 0.03 GBP", ...P("2025-04-10", "1210=1.00", "1000=-0.83"));
  await no(b, "E-BALANCE", "entry is off by 0.02 GBP", ...P("2025-04-10", "6200=1.02", "1000=-1.00"));
});
must("VAT: gross in, net and VAT out, by date and account type", async () => {
  const b = book();
  same(await post(b, "2025-04-09", "1100=99.99", "4000=-99.99/S"), ["1100 99.99", "4000 -83.32 vat:S", "2200 -16.67 vatOf:S"], "sale"); // 16.665
  same(await post(b, "2025-04-09", "4000=12/S", "5000=-12/S"), ["4000 10.00 vat:S", "2200 2.00 vatOf:S", "5000 -10.00 vat:S", "1500 -2.00 vatOf:S"], "refunds");
  same(await post(b, "2025-05-31", "5000=9/H", "1000="), ["5000 8.00 vat:H", "1500 1.00 vatOf:H", "1000 -9.00"], "H in May");
  same(await post(b, "2025-06-01", "5000=11/H", "1000="), ["5000 10.00 vat:H", "1500 1.00 vatOf:H", "1000 -11.00"], "H in June");
  await no(b, "E-VAT", "no VAT code H on 2025-04-30", ...P("2025-04-30", "5000=9/H", "1000="));
  await no(b, "E-VAT", "no VAT on account 2100", ...P("2025-04-30", "2100=9/S", "1000="));
});
must("zero VAT gives no VAT line but keeps the code", async () => {
  const b = book();
  same(await post(b, "2025-04-09", "5000=10/Z", "6200=0.02/S", "1000="), ["5000 10.00 vat:Z", "6200 0.02 vat:S", "1000 -10.02"], "lines");
});
also("VAT on a line in a foreign currency", async () => {
  const b = book();
  // 100.01 gross: VAT 16.67 (16.6683), net 83.34; x 0.86 = 14.34 and 71.67; the bank line is 86.01
  same(await post(b, "2025-04-10", "5000=100.01EUR/S", "1210=-100.01"), ["5000 83.34 EUR 71.67 vat:S", "1500 16.67 EUR 14.34 vatOf:S", "1210 -100.01 EUR -86.01"], "table rate");
  same(await post(b, "2025-04-10", "5000=0.30EUR@0.9/S", "1210=-0.30@0.9"), ["5000 0.25 EUR 0.23 vat:S", "1500 0.05 EUR 0.05 vatOf:S", "1210 -0.30 EUR -0.27", "7900 -0.01"], "typed rate, with rounding");
});
must("a ref is used once, and is free after a reversal", async () => {
  const used = e(1, "2025-04-02", "a", ["6200 5.00", "1000 -5.00"], { ref: "INV-88" });
  await no(book({ journal: [used] }), "E-REF", "ref INV-88 is already used by entry 1", ...P("2025-04-09", "--ref", "INV-88", "6200=1", "1000="));
  const b = book({ journal: [used, e(2, "2025-04-03", "r", ["6200 -5.00", "1000 5.00"], { kind: "reversal", reverses: 1 })] });
  same((await ok(b, ...P("2025-04-09", "--ref", "INV-88", "6200=1", "1000="))).trim(), "posted 3", "after the reversal");
});
must("nothing can be posted in a closed month or before the start", async () => {
  const b = book({ info: { closedTo: "2025-05" } });
  await no(b, "E-PERIOD", "2025-05 is closed", ...P("2025-05-31", "6200=1", "1000="));
  await no(book(), "E-PERIOD", "2025-03 is before the book starts", ...P("2025-03-31", "6200=1", "1000="));
  await ok(b, ...P("2025-06-01", "6200=1", "1000="));
});
also("the first problem in the documented order is the one reported", async () => {
  const b = book({ info: { closedTo: "2025-04" }, journal: [e(1, "2025-04-02", "a", ["6200 5.00", "1000 -5.00"], { ref: "A" })] });
  await no(b, "E-REF", null, ...P("2025-04-09", "--ref", "A", "6200=1", "1000="));
  await no(b, "E-BALANCE", null, ...P("2025-04-09", "--ref", "A", "6200=1", "1000=-2"));
  await no(b, "E-ACCOUNT", null, ...P("2025-04-09", "6200=1XYZ", "1001=-2"));
  await no(b, "E-DATE", null, ...P("2025-04-99", "6200=1", "1001=-2"));
  await no(b, "E-USAGE", null, ...P("2025-04-99", "6200", "1001=-2"));
  await no(b, "E-VAT", null, ...P("2025-04-09", "6200=1/X", "1210=5USD"));
  await no(b, "E-CURRENCY", null, ...P("2025-04-09", "1210=5USD", "6200=1/X"));
});
must("reverse turns every line round and keeps the rest", async () => {
  const lines = ["5000 83.33 EUR 71.66 vat:S", "1500 16.67 EUR 14.34 vatOf:S", "1210 -100.00 EUR -86.00"];
  const b = book({ rates: "date,currency,rate\n", journal: [e(1, "2025-04-10", "Tiles", lines, { ref: "T1", tags: ["abroad"] })] });
  const { entry } = await json(b, "reverse", "1", "--date", "2025-05-02");
  like(entry, e(2, "2025-05-02", "Reversal of 1: Tiles", ["5000 -83.33 EUR -71.66 vat:S", "1500 -16.67 EUR -14.34 vatOf:S", "1210 100.00 EUR 86.00"], { kind: "reversal", reverses: 1, tags: ["abroad"] }), "entry");
  same(journal(b).length, 2, "journal");
});
must("what cannot be reversed", async () => {
  const L = ["6200 5.00", "1000 -5.00"];
  const b = book({ info: { closedTo: "2025-04" }, journal: [e(1, "2025-05-05", "a", L), e(2, "2025-05-06", "b", L), e(3, "2025-05-06", "r", ["6200 -5.00", "1000 5.00"], { kind: "reversal", reverses: 1 }), e(4, "2025-04-30", "v", L, { kind: "revaluation" }), e(5, "2025-04-02", "c", L)] });
  await no(b, "E-ENTRY", "no entry 9", "reverse", "9", "--date", "2025-05-06");
  await no(b, "E-KIND", "entry 3 is a reversal", "reverse", "3", "--date", "2025-05-06");
  await no(b, "E-KIND", "entry 4 is a revaluation", "reverse", "4", "--date", "2025-05-06");
  await no(b, "E-REVERSED", "entry 1 was reversed by entry 3", "reverse", "1", "--date", "2025-05-01");
  await no(b, "E-DATE", "reversal is before entry 2", "reverse", "2", "--date", "2025-05-05");
  await no(b, "E-PERIOD", "2025-04 is closed", "reverse", "5", "--date", "2025-04-20");
  same((await ok(b, "reverse", "5", "--date", "2025-05-20", "--text", "Wrong shop")).trim(), "posted 6", "answer");
  same(journal(b)[5].text, "Wrong shop", "own text");
});

// ---- 4. imports
const imp = (dir, format, name, content, account, ...more) => json(dir, "import", format, file(name, content), "--account", account, ...more);
const H = (...lines) => `Harbour Bank\nAccount,1\n\nDate,Type,Description,Paid out,Paid in,Balance\n${lines.join("\n")}\n`;
const brief = (r) => r.entries.map((x) => [x.n, x.date, x.import.text, x.lines[0].amount]);
must("harbour: preamble, newest first, commas, overdraft, line breaks", async () => {
  const b = book();
  const r = await imp(b, "harbour", "h.csv", "\uFEFF" + H('30/04/2025,DD,"PARCEL  ""X""\n  LEEDS",10.00,,12.50 OD', "30/04/2025,CHG,,2.50,,-2.50", '02/04/2025,BGC,Rent back,,"£1,000.00",0.00', '01/04/2025,DD,Rent,"1,000.00",,"-1,000.00"').replaceAll("\n", "\r\n"), "1000");
  like(r, { imported: 4, duplicates: 0, ignored: 0, suspense: 4, dryRun: false }, "counts");
  same(brief(r), [[1, "2025-04-01", "Rent", "-1000.00"], [2, "2025-04-02", "Rent back", "1000.00"], [3, "2025-04-30", "CHG", "-2.50"], [4, "2025-04-30", 'PARCEL "X" LEEDS', "-10.00"]], "entries");
  like(journal(b)[0], e(1, "2025-04-01", "Rent", ["1000 -1000.00", "9999 1000.00"], { kind: "import", import: { format: "harbour", text: "Rent" } }), "journal");
});
must("harbour: faults name the line", async () => {
  const b = book();
  const bad = (line, ...lines) => no(b, "E-IMPORT", new RegExp(`^line ${line}: .`), "import", "harbour", file("h.csv", H(...lines)), "--account", "1000");
  await bad(6, "03/04/2025,DD,c,1.00,,7.50", '02/04/2025,DD,"b\nb",1.00,,8.50', "01/04/2025,DD,a,1.00,,9.00");
  await bad(8, "03/04/2025,DD,c,1.00,,7.00", '02/04/2025,DD,"b\nb",1.00,,8.00', "01/04/2025,DD,a,1.00,1.00,9.00");
  await bad(5, "31/04/2025,DD,c,1.00,,7.00");
  await no(b, "E-IMPORT", null, "import", "harbour", path.join(top, "not-there.csv"), "--account", "1000");
});
const N = (...lines) => Buffer.from(["Buchungstag;Valuta;Verwendungszweck;Betrag;Währung;Status", ...lines, "Saldo;;;0,00;EUR;"].join("\r\n") + "\r\n", "latin1");
must("nordbank: Latin-1, value date, German amounts, pending rows", async () => {
  const b = book();
  const r = await imp(b, "nordbank", "n.csv", N("11.04.2025;10.04.2025;Glasuren Köln;1.234,56-;EUR;gebucht", "10.04.2025;10.04.2025;Müller;-0,50;EUR;gebucht", '12.04.2025;02.04.2025;Brügge, Nr. 4;2.000,00;EUR;gebucht', "12.04.2025;12.04.2025;Später;5,00;EUR;vorgemerkt"), "1210");
  like(r, { imported: 3, suspense: 3 }, "counts");
  same(brief(r), [[1, "2025-04-02", "Brügge, Nr. 4", "2000.00"], [2, "2025-04-10", "Glasuren Köln", "-1234.56"], [3, "2025-04-10", "Müller", "-0.50"]], "entries");
  same(short(r.entries[1]), ["1210 -1234.56 EUR -1061.72", "9999 1234.56 EUR 1061.72"], "lines");
});
const M = (...lines) => [":20:A", ":25:1/2", ...lines, "-"].join("\r\n") + "\r\n";
must("mt940: marks, texts, two statements", async () => {
  const b = book();
  const r = await imp(b, "mt940", "m.sta", M(":60F:C250401GBP100,", ":61:2504020403D25,5NTRFREF1//B", ":86:Quarterly pay", "ment to  the fund", ":61:250403C10,55NMSCCRAFT GRANT//B771", ":61:250404RD25,5NTRFX", ":86:Returned", ":62F:C250404GBP110,55", ":64:C250404GBP1,") + M(":60F:D250405GBP5,", ":61:250405RC1,25NTRFX//Y", ":86:Taken back", ":62F:D250405GBP6,25"), "1010");
  same(brief(r), [[1, "2025-04-02", "Quarterly payment to the fund", "-25.50"], [2, "2025-04-03", "CRAFT GRANT", "10.55"], [3, "2025-04-04", "Returned", "25.50"], [4, "2025-04-05", "Taken back", "-1.25"]], "entries");
});
also("mt940: a closing balance that is wrong names its line", async () => {
  await no(book(), "E-IMPORT", /^line 5: ./, "import", "mt940", file("m.sta", M(":60F:C250401GBP100,", ":61:250402D25,5NTRFREF1", ":62F:C250402GBP75,")), "--account", "1010");
});
const card = (date, minor, sign, shop, last = "4417") => `D${date}${String(minor).padStart(12, "0")}${sign}${shop.padEnd(25)}5812${last}`;
must("cardfile: columns, signs, text", async () => {
  const b = book();
  const r = await imp(b, "cardfile", "c.txt", ["H20250501GBP", card("20250403", 1250, "D", "KILN FURNITURE DIRECT LTD"), card("20250402", 400, "C", "CAFE  12", "0093"), "T00000200000000000850D"].join("\n") + "\n", "2050");
  same(brief(r), [[1, "2025-04-02", "CAFE 12 card 0093", "4.00"], [2, "2025-04-03", "KILN FURNITURE DIRECT LTD card 4417", "-12.50"]], "entries");
});
also("cardfile: number and total are checked", async () => {
  const b = book();
  const go = (total) => no(b, "E-IMPORT", /^line 3: ./, "import", "cardfile", file("c.txt", `H20250501GBP\n${card("20250403", 1250, "D", "A")}\n${total}\n`), "--account", "2050");
  await go("T00000200000000001250D");
  await go("T00000100000000001251D");
  await go("T00000100000000001250C");
});
const pay = (...items) => JSON.stringify({ currency: "GBP", items: items.map(([created, type, amount, fee, description, status = "settled"], i) => ({ id: `p${i}`, created, type, status, amount, fee, description })) });
must("paylane: UTC dates, order, fees, status", async () => {
  const b = book({ info: { firstMonth: "2025-01" } });
  const r = await imp(b, "paylane", "p.json", pay(["2025-04-30T23:40:00-05:00", "charge", 1000, 34, "Glaze"], ["2025-05-01T00:30:00+02:00", "refund", 500, 0, "Gloves"], ["2025-04-30T22:29:00Z", "charge", 700, 0, "First"], ["2025-04-01T10:00:00Z", "charge", 9, 1, "No", "pending"], ["2025-05-01T09:00:00Z", "payout", 100, 0, "Payout"]), "1000");
  same(brief(r), [[1, "2025-04-30", "First", "7.00"], [2, "2025-04-30", "Gloves", "-5.00"], [3, "2025-05-01", "Glaze", "10.00"], [4, "2025-05-01", "Fee: Glaze", "-0.34"], [5, "2025-05-01", "Payout", "-1.00"]], "entries");
  await no(b, "E-IMPORT", /^item p0: ./, "import", "paylane", file("p.json", pay(["2025-05-02T09:00:00Z", "gift", 100, 0, "x"])), "--account", "1000");
});
const RULED = `rule "Couriers"
  when text contains "parcel"
  post 6200 vat S
rule "Own"
  when text contains "own transfer"
  ignore
`;
must("an overlapping export only adds what is new", async () => {
  const b = book({ rules: RULED });
  const day = (n) => Array.from({ length: n }, (_, i) => `02/04/2025,DD,Parcel A,1.00,,${(9 - n + i + 1).toFixed(2)}`);
  like(await imp(b, "harbour", "a.csv", H(...day(1)), "1000"), { imported: 1, duplicates: 0 }, "first");
  await ok(b, "reverse", "1", "--date", "2025-04-03");
  const lines = day(3);
  lines[2] = lines[2].replace("Parcel A", "PARCEL  a");
  const r = await imp(b, "harbour", "b.csv", H("03/04/2025,DD,Parcel A,1.00,,6.00", ...lines), "1000");
  like(r, { imported: 3, duplicates: 1, suspense: 0 }, "second");
  same(r.entries.map((x) => [x.n, x.import.text]), [[3, "Parcel A"], [4, "Parcel A"], [5, "Parcel A"]], "the oldest one is the duplicate");
  like(await imp(b, "harbour", "c.csv", H(...day(1)), "1010"), { imported: 1, duplicates: 0 }, "another account");
});
must("closed months stop an import, but not for duplicates and ignored ones", async () => {
  const old = e(1, "2025-04-02", "Courier", ["1000 -1.20", "6200 1.00 vat:S", "1500 0.20 vatOf:S"], { kind: "import", import: { format: "harbour", text: "Parcel A" } });
  const b = book({ rules: RULED, info: { closedTo: "2025-04" }, journal: [old] });
  const f = ["02/05/2025,DD,Parcel B,1.20,,5.80", "03/04/2025,TFR,Own transfer,2.00,,7.00", "02/04/2025,DD,Parcel A,1.20,,9.00"];
  await no(b, "E-PERIOD", "2025-04 is closed", "import", "harbour", file("x.csv", H(...f, "01/04/2025,DD,Parcel A,1.20,,10.20")), "--account", "1000");
  like(await imp(b, "harbour", "y.csv", H(...f), "1000"), { imported: 1, duplicates: 1, ignored: 1, suspense: 0 }, "counts");
});
must("a problem in the last transaction means nothing is posted", async () => {
  const b = book({ rules: 'rule "H"\n when text contains "hotel"\n post 6200 vat H\n' });
  await no(b, "E-VAT", "no VAT code H on 2025-04-30", "import", "harbour", file("x.csv", H("30/04/2025,DD,Hotel,1.00,,8.00", "02/04/2025,DD,A,1.00,,9.00")), "--account", "1000");
  const euro = book();
  await no(euro, "E-RATE", "no EUR rate for 2025-04-20", "import", "nordbank", file("n.csv", N("10.04.2025;10.04.2025;A;1,00;EUR;gebucht", "20.04.2025;20.04.2025;B;1,00;EUR;gebucht")), "--account", "1210");
});
must("the account and currency of an import are checked", async () => {
  const b = book();
  const f = file("n.csv", N("10.04.2025;10.04.2025;A;1,00;EUR;gebucht"));
  await no(b, "E-CURRENCY", "file is in EUR, account 1000 is in GBP", "import", "nordbank", f, "--account", "1000");
  await no(b, "E-ACCOUNT", "account 4000 is not a bank account", "import", "nordbank", f, "--account", "4000");
  await no(b, "E-ACCOUNT", "no account 1211", "import", "nordbank", f, "--account", "1211");
  await no(b, "E-CURRENCY", "file is in USD, account 2050 is in GBP", "import", "cardfile", file("c.txt", `H20250501USD\n${card("20250403", 1250, "D", "A")}\nT00000100000000001250D\n`), "--account", "2050");
});
also("--dry-run says the same and writes nothing", async () => {
  const b = book({ journal: [e(1, "2025-04-02", "a", ["6200 5.00", "1000 -5.00"])] });
  const f = file("x.csv", H("03/04/2025,DD,B,1.00,,8.00", "02/04/2025,DD,A,1.00,,9.00"));
  const before = snapshot(b);
  const r = await json(b, "import", "harbour", f, "--account", "1000", "--dry-run");
  like(r, { imported: 2, dryRun: true }, "result");
  same(r.entries.map((x) => x.n), [2, 3], "numbers");
  same((await ok(b, "import", "harbour", f, "--account", "1000", "--dry-run")).trim(), "dry run: imported 2, duplicates 0, ignored 0, suspense 2", "text");
  same(snapshot(b), before, "files");
  same((await ok(b, "import", "harbour", f, "--account", "1000")).trim(), "imported 2, duplicates 0, ignored 0, suspense 2", "text of the real one");
});
also("transactions of zero are left out", async () => {
  like(await imp(book(), "harbour", "x.csv", H("03/04/2025,DD,Notice,0.00,,9.00", "02/04/2025,DD,A,1.00,,9.00"), "1000"), { imported: 1, duplicates: 0, ignored: 0, suspense: 1 }, "counts");
});

// ---- 5. rules
const test = async (rules, text, amount, more = {}) => {
  const { account = "1000", date } = more;
  const r = await json(book({ rules }), "rules", "test", "--text", text, "--amount", amount, "--account", account, ...(date ? ["--date", date] : []));
  return r;
};
const one = (...conditions) => `rule "R"\n${conditions.join("\n")}\npost 6200\n`;
const hits = async (conditions, cases) => {
  for (const [text, amount, more, want] of cases) same((await test(one(...conditions), text, amount, more)).rule, want ? "R" : null, `${conditions.join(" / ")} on "${text}" ${amount} ${JSON.stringify(more)}`);
};
must("text conditions", async () => {
  await hits(['when text contains "Parcel \\"A\\""'], [['big PARCEL  "a" box', "1", {}, true], ["parcel a", "1", {}, false]]);
  await hits(['when text starts "rent"', 'unless text is "rent back"'], [["Rent May", "1", {}, true], ["my rent", "1", {}, false], ["RENT BACK", "1", {}, false]]);
  await hits(['when text word "gas"'], [["BRIT-GAS 12", "1", {}, true], ["gasket", "1", {}, false], ["gas2", "1", {}, false], ["gasket and gas", "1", {}, true]]);
});
must("amount conditions", async () => {
  await hits(["when amount below -5"], [["x", "-5.00", {}, false], ["x", "-5.01", {}, true]]);
  await hits(["when amount above 1,000"], [["x", "1000", {}, false], ["x", "1000.01", {}, true]]);
  await hits(["when amount between -10 and -2.50"], [["x", "-10", {}, true], ["x", "-2.50", {}, true], ["x", "-2.49", {}, false]]);
  await hits(["when amount is 7.5"], [["x", "7.50", {}, true], ["x", "-7.50", {}, false]]);
});
also("account and day conditions", async () => {
  await hits(["when account is 1010, 2050"], [["x", "1", { account: "2050" }, true], ["x", "1", {}, false]]);
  await hits(["when day between 28 and 3"], [["x", "1", { date: "2025-04-28" }, true], ["x", "1", { date: "2025-04-03" }, true], ["x", "1", { date: "2025-04-04" }, false], ["x", "1", {}, false]]);
  await hits(["when amount above 0", "unless day between 1 and 5"], [["x", "1", { date: "2025-04-05" }, false], ["x", "1", {}, true]]);
});
const MANY = `# all sorts
rule "Late"
  when text contains "a"
  post 6100
rule "First of two" priority 5
  when text contains "ab"
  post 6200 vat S
  tag zeta
rule "Second of two" priority 5
  when text contains "ab"
  post 6300
rule "Mark low" priority -3
  when amount below 0
  tag Alpha, zeta
  text "low {text}"
rule "Mark high" priority 9
  when text contains "abc"
  text "{text} / {text}"
`;
must("priority decides, then the order in the file", async () => {
  like(await test(MANY, "ab", "5"), { rule: "First of two", action: "post", accounts: ["6200"], vat: "S", tags: ["zeta"], text: "ab" }, "ab");
  like(await test(MANY, "a", "5"), { rule: "Late", accounts: ["6100"], vat: null, tags: [], marks: [] }, "a");
});
must("marking rules add tags and text wherever they stand", async () => {
  like(await test(MANY, "Abc  d", "-5"), { rule: "First of two", marks: ["Mark high", "Mark low"], tags: ["alpha", "zeta"], text: "Abc d / Abc d" }, "abc");
  like(await test(MANY, "xyz", "-5"), { rule: null, action: "suspense", accounts: ["9999"], marks: ["Mark low"], tags: ["alpha", "zeta"], text: "low xyz" }, "nothing decides");
});
also("a bank text with a dollar sign comes through {text} unharmed", async () => {
  same((await test(MANY, "abc US$& co", "5")).text, "abc US$& co / abc US$& co", "text");
});
also("rules list", async () => {
  const b = book({ rules: MANY });
  same((await json(b, "rules", "list")).rules, [["Mark high", 9, "mark", 16], ["First of two", 5, "post", 5], ["Second of two", 5, "post", 9], ["Late", 0, "post", 2], ["Mark low", -3, "mark", 12]].map(([name, priority, kind, line]) => ({ name, priority, kind, line })), "json");
  same((await ok(b, "rules", "list")).split("\n")[0].trim(), "9  Mark high  mark", "text");
});
must("a split loses nothing, with VAT for each part", async () => {
  const b = book({ rules: 'rule "S"\nwhen text contains "split"\nsplit 6100 33, 6110 33, 6200 34\nrule "V"\nwhen text contains "vat"\nsplit 6100 50, 6300 50, 6200 0 vat S\ntag x\n' });
  const r = await imp(b, "harbour", "x.csv", H("04/04/2025,DD,vat,0.25,,8.00", "03/04/2025,DD,split,0.05,,8.25", "02/04/2025,DD,split back,,1.00,8.30"), "1000");
  same(r.entries.map(short), [["1000 1.00", "6100 -0.33", "6110 -0.33", "6200 -0.34"], ["1000 -0.05", "6100 0.02", "6110 0.02", "6200 0.01"], ["1000 -0.25", "6100 0.11 vat:S", "1500 0.02 vatOf:S", "6300 0.11 vat:S", "1500 0.02 vatOf:S", "6200 -0.01 vat:S"]], "lines");
  same(r.entries[2].tags, ["x"], "tags");
});
also("a rule on a euro account: VAT, conversion and rounding together", async () => {
  const b = book({ rules: 'rule "K"\nwhen text contains "ton"\npost 5000 vat S\n' });
  const r = await imp(b, "nordbank", "n.csv", N("01.04.2025;01.04.2025;Ton;-0,30;EUR;gebucht", "01.04.2025;01.04.2025;Ton;-0,18;EUR;gebucht"), "1210");
  same(r.entries.map(short), [["1210 -0.30 EUR -0.26", "5000 0.25 EUR 0.21 vat:S", "1500 0.05 EUR 0.04 vatOf:S", "7900 0.01"], ["1210 -0.18 EUR -0.15", "5000 0.15 EUR 0.13 vat:S", "1500 0.03 EUR 0.03 vatOf:S", "7900 -0.01"]], "lines");
});
must("mistakes in the rules file name the line", async () => {
  const bad = (line, rules) => no(book({ rules }), "E-RULE", new RegExp(`^rules\\.txt:${line}: .`), "rules", "list");
  const good = 'rule "A"\nwhen amount below 0\npost 6200\n';
  await bad(1, "post 6200\n");
  await bad(5, `${good}\nrule "B" when\n`);
  await bad(6, `${good}rule "B"\nwhen amount below 0\npost 6999\n`);
  await bad(6, `${good}rule "B"\nwhen amount below 0\npost 4990\n`);
  await bad(6, `${good}rule "B"\nwhen amount below 0\npost 6200 vat Q\n`);
  await bad(3, 'rule "B"\nwhen amount below 0\nsplit 6100 50, 6200 40\n');
  await bad(4, `${good}ignore\n`);
  await bad(4, `${good}rule "A"\nwhen amount above 0\nignore\n`);
  await bad(4, `${good}rule "B"\npost 6200\n`);
  await bad(4, `${good}rule "B"\nwhen amount below 0\nrule "C"\nwhen amount below 0\nignore\n`);
  await bad(2, 'rule "B"\nwhen amount between 5 and 1\nignore\n');
});
also("import checks the whole rules file first", async () => {
  await no(book({ rules: `${RULED}\nrule "Z"\nwhen colour is red\nignore\n` }), "E-RULE", /^rules\.txt:9: ./, "import", "harbour", file("x.csv", H("02/04/2025,DD,Parcel,1.00,,9.00")), "--account", "1000");
});

// ---- 6. closing
const EUROS = [e(1, "2025-04-02", "a", ["1210 100.00 EUR 85.00", "1000 -85.00"]), e(2, "2025-04-10", "b", ["1210 -40.00 EUR -34.40", "1000 34.40"]), e(3, "2025-04-10", "c", ["1230 -1000 JPY -5.00", "1000 5.00"]), e(4, "2025-05-05", "d", ["1210 10.00 EUR 8.60", "1000 -8.60"])];
must("close revalues foreign accounts at the month-end rate", async () => {
  const b = book({ journal: EUROS });
  same(await json(b, "close", "2025-04"), { closed: "2025-04", revaluation: 5 }, "answer");
  // 60.00 EUR x 0.8555 = 51.33 against 50.60; -1000 JPY x 0.0052 = -5.20 against -5.00
  like(journal(b)[4], e(5, "2025-04-30", "Revaluation 2025-04", ["1210 0.00 EUR 0.73", "1230 0 JPY -0.20", "7910 -0.53"], { kind: "revaluation" }), "entry");
  const info = JSON.parse(read(b, "book.json"));
  same([info.closedTo, info.note], ["2025-04", "keep me"], "book.json");
  await no(b, "E-PERIOD", "2025-04 is closed", ...P("2025-04-30", "6200=1", "1000="));
});
also("close: accounts at zero need no rate, and may leave a difference", async () => {
  const b = book({ rates: "date,currency,rate\n", journal: [e(1, "2025-04-02", "a", ["1210 10.00 EUR 8.50", "1000 -8.50"]), e(2, "2025-04-20", "b", ["1210 -10.00 EUR -8.60", "1000 8.60"])] });
  same((await ok(b, "close", "2025-04")).trim(), "closed 2025-04", "text");
  same(short(journal(b)[2]), ["1210 0.00 EUR 0.10", "7910 -0.10"], "entry");
  const quiet = book({ journal: [e(1, "2025-04-02", "a", ["6200 8.50", "1000 -8.50"])] });
  same((await json(quiet, "close", "2025-04")).revaluation, null, "no foreign money");
  same(journal(quiet).length, 1, "entries");
});
must("close refuses the wrong month, open suspense, a missing rate", async () => {
  const b = book({ journal: [e(1, "2025-04-02", "a", ["9999 8.50", "1000 -8.50"]), e(2, "2025-05-01", "b", ["9999 -8.50", "6200 8.50"])] });
  await no(b, "E-SUSPENSE", "suspense holds 8.50 GBP", "close", "2025-04");
  await no(b, "E-ORDER", "close 2025-04 first", "close", "2025-05");
  await no(b, "E-PERIOD", "2025-03 is before the book starts", "close", "2025-03");
  await no(book({ info: { closedTo: "2025-04" } }), "E-PERIOD", "2025-04 is already closed", "close", "2025-04");
  await no(book({ info: { closedTo: "2025-04" } }), "E-ORDER", "close 2025-05 first", "close", "2025-07");
  await no(book({ rates: "date,currency,rate\n2025-04-22,EUR,0.9\n", journal: EUROS }), "E-RATE", "no EUR rate for 2025-04-30", "close", "2025-04");
});
must("reopen undoes the revaluation, and the month can be closed again", async () => {
  const b = book({ info: { closedTo: "2025-04" }, journal: [...EUROS, e(5, "2025-04-30", "Revaluation 2025-04", ["1210 0.00 EUR 0.73", "1230 0 JPY -0.20", "7910 -0.53"], { kind: "revaluation" })] });
  same(await json(b, "reopen", "2025-04", "--reason", "late bill"), { reopened: "2025-04", reversal: 6 }, "answer");
  like(journal(b)[5], e(6, "2025-04-30", "Reversal of 5: Revaluation 2025-04", ["1210 0.00 EUR -0.73", "1230 0 JPY 0.20", "7910 0.53"], { kind: "reversal", reverses: 5 }), "entry");
  const info = JSON.parse(read(b, "book.json"));
  same([info.closedTo, info.reopened], [null, [{ month: "2025-04", reason: "late bill" }]], "book.json");
  await ok(b, ...P("2025-04-30", "1210=40.00", "1000="));
  same(await json(b, "close", "2025-04"), { closed: "2025-04", revaluation: 8 }, "closed again"); // 100 EUR = 85.55 against 50.60 + 34.22
  same(short(journal(b)[7]), ["1210 0.00 EUR 0.73", "1230 0 JPY -0.20", "7910 -0.53"], "second revaluation");
  same(await json(b, "reopen", "2025-04", "--reason", "again"), { reopened: "2025-04", reversal: 9 }, "the second one is reversed, not the first");
  same(journal(b)[8].reverses, 8, "reverses");
});
must("reopen refuses", async () => {
  const b = book({ info: { closedTo: "2025-06" } });
  await no(b, "E-ORDER", "reopen 2025-06 first", "reopen", "2025-04", "--reason", "x");
  await no(b, "E-PERIOD", "2025-07 is not closed", "reopen", "2025-07", "--reason", "x");
  await no(b, "E-USAGE", null, "reopen", "2025-06");
  await no(b, "E-USAGE", null, "reopen", "2025-06", "--reason", " ");
  await no(book({ info: { firstMonth: "2025-02", closedTo: "2025-04", yearsClosed: ["2024"] } }), "E-YEAR", "year 2024 is closed", "reopen", "2025-03", "--reason", "x");
});
const YEAR = [e(1, "2025-02-10", "s", ["1000 500.00", "4000 -500.00"]), e(2, "2025-03-31", "x", ["6200 120.00", "4990 30.00", "1000 -150.00"]), e(3, "2025-04-01", "n", ["1000 7.00", "4000 -7.00"])];
must("year-end brings income and expenses to zero", async () => {
  const b = book({ info: { firstMonth: "2025-02", closedTo: "2025-03" }, journal: YEAR });
  same(await json(b, "year-end", "2024"), { yearClosed: "2024", entry: 4, profit: "350.00" }, "answer");
  like(journal(b)[3], e(4, "2025-03-31", "Year end 2024", ["4000 500.00", "4990 -30.00", "6200 -120.00", "3100 -350.00"], { kind: "closing" }), "entry");
  same(JSON.parse(read(b, "book.json")).yearsClosed, ["2024"], "yearsClosed");
  same((await json(b, "report", "profit", "--from", "2025-02-01", "--to", "2025-03-31")).profit, "350.00", "the profit report still shows the year");
  like(await json(b, "report", "balance-sheet", "--at", "2025-04-30"), { equity: [{ account: "3100", amount: "350.00" }], unclosedProfit: "7.00", totalEquity: "357.00", totalAssets: "357.00" }, "balance sheet");
  await no(b, "E-YEAR", "year 2024 is closed already", "year-end", "2024");
  await no(b, "E-KIND", "entry 4 is a closing", "reverse", "4", "--date", "2025-04-30");
});
also("year-end refuses, and works without entries", async () => {
  const b = book({ info: { firstMonth: "2025-02", closedTo: "2025-02" } });
  await no(b, "E-ORDER", "close 2025-03 first", "year-end", "2024");
  await no(b, "E-ORDER", "close year 2024 first", "year-end", "2025");
  await no(b, "E-PERIOD", "year 2023 is before the book starts", "year-end", "2023");
  await no(b, "E-USAGE", null, "year-end", "24");
  const calendar = book({ info: { yearStart: "01", firstMonth: "2025-04", closedTo: "2025-12" } });
  same(await json(calendar, "year-end", "2025"), { yearClosed: "2025", entry: null, profit: "0.00" }, "calendar year, empty");
});

// ---- 7. queries
const LINES = [
  e(1, "2025-04-05", "Rent April", ["6100 100.00", "6110 40.00", "1000 -140.00"], { ref: "R-1", tags: ["fixed", "rent"] }),
  e(2, "2025-04-30", 'Clay "raw"', ["5000 20.00 vat:S", "1500 4.00 vatOf:S", "1000 -24.00"]),
  e(3, "2025-05-01", "Euro sale", ["1210 100.00 EUR 86.00", "4000 -86.00"], { ref: "a-9", tags: ["abroad"], kind: "import", import: { format: "nordbank", text: "Euro sale" } }),
  e(4, "2025-05-31", "Parcel, big", ["6200 12.50", "1000 -12.50"], { tags: ["fixed"] })
];
let shared;
const Q = () => (shared ??= book({ journal: LINES }));
const ask = async (query, ...more) => json(Q(), "query", query, ...more);
/** Lines found, as entry:account */
const found = async (query, ...more) => (await ask(query, ...more)).rows.map((r) => `${r.entry}:${r.account}`).join(" ");
const each = async (cases) => {
  for (const [query, want] of cases) same(await found(query), want, `query ${query}`);
};
must("query: shape of the answer", async () => {
  const r = await ask("kind = import");
  same(r, { count: 2, total: "0.00", rows: [
    { entry: 3, date: "2025-05-01", account: "1210", name: "Nordbank euro account", amount: "86.00", currency: "EUR", text: "Euro sale", ref: "a-9", tags: ["abroad"], kind: "import" },
    { entry: 3, date: "2025-05-01", account: "4000", name: "Kiln sales", amount: "-86.00", currency: "GBP", text: "Euro sale", ref: "a-9", tags: ["abroad"], kind: "import" }] }, "answer");
  same((await ask("")).count, 10, "an empty query");
});
must("query: not before and before or, parentheses", async () => {
  await each([["entry = 1 or entry = 2 and account = 1000", "1:6100 1:6110 1:1000 2:1000"], ["(entry = 1 or entry = 2) and account = 1000", "1:1000 2:1000"], ["not entry = 1 and account = 1000", "2:1000 4:1000"], ["NOT (entry=1 OR Entry=2)and not account=1000", "3:1210 3:4000 4:6200"], ["not not entry = 4", "4:6200 4:1000"]]);
});
must("query: accounts, ranges, wildcards, lists", async () => {
  await each([["account = 61*", "1:6100 1:6110"], ["account = 6110..6200", "1:6110 4:6200"], ["account in (5000, 61*, 4000..4999)", "1:6100 1:6110 2:5000 3:4000"], ["account != 1* and account != 6000..6999", "2:5000 3:4000"], ['name ~ "CLAY, GLAZE"', "2:5000"], ["type in (income,expense) and entry > 1", "2:5000 3:4000 4:6200"]]);
});
must("query: dates and months", async () => {
  await each([["date = 2025-04 and account = 1000", "1:1000 2:1000"], ["date > 2025-04", "3:1210 3:4000 4:6200 4:1000"], ["date <= 2025-04 and account=1000", "1:1000 2:1000"], ["date < 2025-05-01 and account=1000", "1:1000 2:1000"], ["date >= 2025-05-31", "4:6200 4:1000"], ["date = 2025-04-30..2025-05 and account=1000", "2:1000 4:1000"], ["date != 2025-05 and account=1000", "1:1000 2:1000"], ["date in (2025-04-05, 2025-05-31) and account=1000", "1:1000 4:1000"]]);
});
must("query: amounts, sizes and texts", async () => {
  await each([["amount < -24", "1:1000 3:4000"], ["amount<=-24", "1:1000 2:1000 3:4000"], ["size >= 86.00", "1:6100 1:1000 3:1210 3:4000"], ["size = 12.5", "4:6200 4:1000"], ['text ~ "\\"RAW" and amount > 4', "2:5000"], ['text = "parcel, big" and amount > 0', "4:6200"], ["currency = eur", "3:1210"], ["text != \"rent april\" and account=1000", "2:1000 4:1000"]]);
});
must("query: tags and refs, and lines that have none", async () => {
  await each([["tag = FIXED and account = 1000", "1:1000 4:1000"], ["tag != fixed", "2:5000 2:1500 2:1000 3:1210 3:4000"], ["tag = none", "2:5000 2:1500 2:1000"], ["tag != none and account=1000", "1:1000 4:1000"], ["ref = none and account=1000", "2:1000 4:1000"], ["ref ~ \"-\" and amount>0", "1:6100 1:6110 3:1210"], ["ref != r-1 and account=1000", "2:1000 4:1000"], ["tag in (rent, none) and account=1000", "1:1000 2:1000"]]);
});
must("query: mistakes give the column", async () => {
  const wrong = (query, column, what) => no(Q(), "E-QUERY", `column ${column}: ${what}`, "query", query);
  await wrong("colour = red", 1, 'unknown field "colour"');
  await wrong("entry = 1 and", 14, "expected a field");
  await wrong("entry = 1 and = 2", 15, "expected a field");
  await wrong("entry", 6, "expected an operator");
  await wrong("amount ~ 5", 8, '"~" does not work on amount');
  await wrong("entry =", 8, "expected a value");
  await wrong("date = 2025-02-30", 8, '"2025-02-30" is not a date');
  await wrong("amount > lots", 10, '"lots" is not a number');
});
also("query: more mistakes", async () => {
  const wrong = (query, column, what) => no(Q(), "E-QUERY", `column ${column}: ${what}`, "query", query);
  await wrong("account in (1000, 6x)", 19, '"6x" is not an account');
  await wrong("(entry = 1", 11, 'expected ")"');
  await wrong("entry in (1, 2", 15, 'expected ")"');
  await wrong("entry = 1 entry = 2", 11, 'unexpected "entry"');
  await wrong("entry = 1)", 10, 'unexpected ")"');
  await wrong('entry = 1 and text = "abc', 22, "unclosed quote");
  await wrong("entry = 1 | total", 13, 'expected "sum by"');
  await wrong("entry = 1 | sum by text", 20, 'cannot sum by "text"');
  await wrong("account = 6100..62", 11, '"6100..62" is not an account');
});
must("query: sum by", async () => {
  same(await ask("account = 1000 | sum by month"), { count: 3, total: "-176.50", groups: [{ key: "2025-04", count: 2, total: "-164.00" }, { key: "2025-05", count: 1, total: "-12.50" }] }, "month");
  same(await ask("type = expense | sum by tag"), { count: 4, total: "172.50", groups: [{ key: "fixed", count: 3, total: "152.50" }, { key: "none", count: 1, total: "20.00" }, { key: "rent", count: 2, total: "140.00" }] }, "tag");
  same((await ask("entry > 0 | SUM BY type")).groups.map((x) => [x.key, x.total]), [["asset", "-86.50"], ["expense", "172.50"], ["income", "-86.00"]], "type");
  await no(Q(), "E-USAGE", null, "query", "entry > 0 | sum by type", "--sort", "date");
});
must("query: --sort and --limit", async () => {
  same(await found("amount > 0", "--sort", "-size"), "1:6100 3:1210 1:6110 2:5000 4:6200 2:1500", "by size");
  same(await found("account in (1000, 6*)", "--sort", "account,-date"), "4:1000 2:1000 1:1000 1:6100 1:6110 4:6200", "two fields");
  same(await found("account in (1000, 4000)", "--sort", "ref"), "2:1000 4:1000 3:4000 1:1000", "by ref, those without first");
  const r = await ask("account = 1000", "--limit", "1", "--sort", "amount");
  same([r.count, r.total, r.rows.length, r.rows[0].entry], [3, "-176.50", 1, 1], "count and total are those of everything");
  await no(Q(), "E-USAGE", null, "query", "entry = 1", "--sort", "tag");
  await no(Q(), "E-USAGE", null, "query", "entry = 1", "--limit", "0");
});
also("query: CSV and text", async () => {
  const lines = (text) => text.replace(/\r/g, "").trimEnd().split("\n");
  same(lines(await ok(Q(), "query", "account in (6200, 5000, 6110)", "--csv")), ["entry,date,account,name,amount,currency,text,ref,tags,kind", "1,2025-04-05,6110,Storage,40.00,GBP,Rent April,R-1,fixed rent,normal", '2,2025-04-30,5000,"Clay, glaze and ""props""",20.00,GBP,"Clay ""raw""",,,normal', '4,2025-05-31,6200,Couriers,12.50,GBP,"Parcel, big",,fixed,normal'], "lines");
  same(lines(await ok(Q(), "query", "type = expense | sum by account", "--csv")), ["key,count,total", "5000,1,20.00", "6100,1,100.00", "6110,1,40.00", "6200,1,12.50"], "totals");
  same(lines(await ok(Q(), "query", "account = 1000")).at(-1), "3 lines, total -176.50", "last line of the text");
  const both = await tally(Q(), "query", "", "--csv", "--json");
  same([both.code, both.out], [2, ""], "--csv with --json");
});

// ---- 8. reports
const BOOKS = [
  e(1, "2025-04-01", "Start", ["1000 10000.00", "2100 -4000.00", "3000 -6000.00"]),
  e(2, "2025-04-09", "Kiln", ["1100 1440.00", "4000 -1200.00 vat:S", "2200 -240.00 vatOf:S"]),
  e(3, "2025-04-12", "Clay", ["5000 200.00 vat:S", "1500 40.00 vatOf:S", "1000 -240.00"]),
  e(4, "2025-05-03", "Kiln back", ["1100 -1440.00", "4000 1200.00 vat:S", "2200 240.00 vatOf:S"], { kind: "reversal", reverses: 2 }),
  e(5, "2025-05-09", "Rent", ["6100 1500.00 vat:Z", "1000 -1500.00"]),
  e(6, "2025-05-10", "Glaze", ["1000 52.50", "4010 -50.00 vat:R", "2200 -2.50 vatOf:R"]),
  e(7, "2025-04-20", "Euros", ["1210 100.00 EUR 85.00", "1000 -85.00"]),
  e(8, "2025-04-15", "Early euros", ["1210 50.00 EUR 43.00", "1000 -43.00"]),
  e(9, "2025-04-30", "Revaluation 2025-04", ["1210 0.00 EUR 0.33", "7910 -0.33"], { kind: "revaluation" })
];
let reported;
const R = () => (reported ??= book({ journal: BOOKS }));
must("trial balance", async () => {
  const r = await json(R(), "report", "trial-balance", "--at", "2025-04-30");
  like(r, { report: "trial-balance", at: "2025-04-30", totals: { debit: "11440.33", credit: "11440.33" } }, "report");
  same(r.rows.map((x) => [x.account, x.debit, x.credit]), [["1000", "9632.00", "0.00"], ["1100", "1440.00", "0.00"], ["1210", "128.33", "0.00"], ["1500", "40.00", "0.00"], ["2100", "0.00", "4000.00"], ["2200", "0.00", "240.00"], ["3000", "0.00", "6000.00"], ["4000", "0.00", "1200.00"], ["5000", "200.00", "0.00"], ["7910", "0.00", "0.33"]], "rows");
  rows(await ok(R(), "report", "trial-balance", "--at", "2025-04-30"), ["Trial balance of Test Ltd at 2025-04-30 (GBP)", "", "1000 | Harbour current account | 9,632.00 | -", "2100 | Loan | - | 4,000.00", "Total | 11,440.33 | 11,440.33"]);
});
also("trial balance: --all and --csv", async () => {
  const out = (await ok(R(), "report", "trial-balance", "--at", "2025-05-31", "--all", "--csv")).replace(/\r/g, "").trimEnd().split("\n");
  same(out.length, 23, "lines");
  for (const line of ["account,name,debit,credit", "1100,Trade debtors,,", '5000,"Clay, glaze and ""props""",200.00,', "2100,Loan,,4000.00"]) need(out.includes(line), `no line ${line}`);
});
must("profit and loss", async () => {
  const r = await json(R(), "report", "profit", "--from", "2025-05-01", "--to", "2025-05-31");
  same(r, { report: "profit", from: "2025-05-01", to: "2025-05-31", income: [{ account: "4000", name: "Kiln sales", amount: "-1200.00" }, { account: "4010", name: "Clay sales", amount: "50.00" }], expenses: [{ account: "6100", name: "Rent", amount: "1500.00" }], totalIncome: "-1150.00", totalExpenses: "1500.00", profit: "-2650.00" }, "May");
  rows(await ok(R(), "report", "profit", "--from", "2025-05-01", "--to", "2025-05-31"), ["Profit and loss of Test Ltd, 2025-05-01 to 2025-05-31 (GBP)", "", "Income", "4000 | Kiln sales | -1,200.00", "Total income | -1,150.00", "Expenses", "6100 | Rent | 1,500.00", "Total expenses | 1,500.00", "Loss | 2,650.00"]);
  await no(R(), "E-DATE", "from is after to", "report", "profit", "--from", "2025-05-02", "--to", "2025-05-01");
});
also("profit and loss by month", async () => {
  const r = await json(R(), "report", "profit", "--from", "2025-04-10", "--to", "2025-06-01", "--by", "month");
  like(r.income, [{ account: "4000", amount: "1200.00".replace("1200", "-1200"), months: { "2025-04": "0.00", "2025-05": "-1200.00", "2025-06": "0.00" } }, { account: "4010", amount: "50.00" }], "income");
  same(r.profitByMonth, { "2025-04": "-199.67", "2025-05": "-2650.00", "2025-06": "0.00" }, "profitByMonth");
  const whole = await json(R(), "report", "profit", "--from", "2025-04-01", "--to", "2025-05-31", "--by", "month");
  like(whole.income[0], { account: "4000", amount: "0.00", months: { "2025-04": "1200.00", "2025-05": "-1200.00" } }, "an account that adds up to zero");
  same((await json(R(), "report", "profit", "--from", "2025-04-01", "--to", "2025-05-31")).income.map((x) => x.account), ["4010"], "without --by it is left out");
  await no(R(), "E-USAGE", null, "report", "profit", "--from", "2025-04-01", "--to", "2025-05-31", "--by", "week");
});
must("balance sheet", async () => {
  const r = await json(R(), "report", "balance-sheet", "--at", "2025-04-30");
  like(r, { report: "balance-sheet", at: "2025-04-30", liabilities: [{ account: "2100", name: "Loan", amount: "4000.00" }, { account: "2200", amount: "240.00" }], equity: [{ account: "3000", amount: "6000.00" }], unclosedProfit: "1000.33", totalAssets: "11240.33", totalLiabilities: "4240.00", totalEquity: "7000.33" }, "report");
  same(r.assets.map((x) => x.account), ["1000", "1100", "1210", "1500"], "assets");
  rows(await ok(R(), "report", "balance-sheet", "--at", "2025-04-30"), ["Balance sheet of Test Ltd at 2025-04-30 (GBP)", "", "Assets", "1000 | Harbour current account | 9,632.00", "Total assets | 11,240.33", "Liabilities", "Total liabilities | 4,240.00", "Equity", "3000 | Share capital | 6,000.00", "Profit not yet closed | 1,000.33", "Total equity | 7,000.33"]);
});
must("VAT report", async () => {
  const r = await json(R(), "report", "vat", "--from", "2025-04-01", "--to", "2025-05-31");
  const row = (code, a, b, c, d) => ({ code, netSales: a, vatSales: b, netPurchases: c, vatPurchases: d });
  same(r.rows, [row("R", "50.00", "2.50", "0.00", "0.00"), row("S", "0.00", "0.00", "200.00", "40.00"), row("Z", "0.00", "0.00", "1500.00", "0.00")], "rows");
  like(r, { report: "vat", totals: { netSales: "50.00", vatSales: "2.50", netPurchases: "1700.00", vatPurchases: "40.00" }, due: "-37.50" }, "totals");
  rows(await ok(R(), "report", "vat", "--from", "2025-04-01", "--to", "2025-04-30"), ["VAT of Test Ltd, 2025-04-01 to 2025-04-30 (GBP)", "S | 1,200.00 | 240.00 | 200.00 | 40.00", "Total | 1,200.00 | 240.00 | 200.00 | 40.00", "VAT due | 200.00"]);
});
must("statement of a foreign account", async () => {
  const r = await json(R(), "report", "account", "1210", "--from", "2025-04-16", "--to", "2025-04-30");
  same(r, { report: "account", account: "1210", name: "Nordbank euro account", currency: "EUR", from: "2025-04-16", to: "2025-04-30", opening: "50.00", closing: "150.00", openingBase: "43.00", closingBase: "128.33", rows: [{ entry: 7, date: "2025-04-20", text: "Euros", amount: "100.00", base: "85.00", balance: "150.00" }] }, "report");
});
must("statement in date order with a running balance", async () => {
  const r = await json(R(), "report", "account", "1000", "--from", "2025-04-10", "--to", "2025-05-09");
  same(r.rows.map((x) => [x.entry, x.amount, x.balance]), [[3, "-240.00", "9760.00"], [8, "-43.00", "9717.00"], [7, "-85.00", "9632.00"], [5, "-1500.00", "8132.00"]], "rows");
  rows(await ok(R(), "report", "account", "1000", "--from", "2025-04-10", "--to", "2025-05-09"), ["Account 1000 Harbour current account, 2025-04-10 to 2025-05-09 (GBP)", "Opening balance | 10,000.00", "8 | 2025-04-15 | Early euros | -43.00 | 9,717.00", "Closing balance | 8,132.00"]);
  await no(R(), "E-ACCOUNT", "no account 1001", "report", "account", "1001", "--from", "2025-04-10", "--to", "2025-05-09");
});
also("amounts are right-aligned in text reports", async () => {
  const out = (await ok(R(), "report", "trial-balance", "--at", "2025-04-30")).split("\n");
  const ends = out.filter((l) => /^(1\d{3}|5000) /.test(l)).map((l) => /[\d,]+\.\d\d/.exec(l)).map((m) => m && m.index + m[0].length);
  need(ends.length === 5 && ends.every((x) => x === ends[0]), `debits end at columns ${ends.join(", ")}`);
});

// ---- the sample book, next to the reference solution
const reference = path.join(here, "solution", "bin", "tally.js");
async function samples(...steps) {
  const [a, b] = ["mine", "theirs"].map((name) => {
    const dir = path.join(top, `${name}${++count}`);
    fs.cpSync(path.join(here, "repo", "sample", "book"), dir, { recursive: true });
    return dir;
  });
  let results;
  for (const args of steps) {
    const mine = await run("node", [path.join(g.dir, "bin", "tally.js"), "--book", a, ...args, "--json"], { cwd: top });
    const right = await run("node", [reference, "--book", b, ...args, "--json"], { cwd: top });
    if (mine.code !== 0) fail(`${args.join(" ")}: exit ${mine.code}: ${mine.err.slice(0, 200)}`);
    results = [JSON.parse(mine.out), JSON.parse(right.out)];
    like(results[0], results[1], args.slice(0, 2).join(" "));
  }
  return results;
}
const bank = (format, name, account) => ["import", format, path.join(here, "repo", "sample", "bank", name), "--account", account];
const FILES = [["harbour", "harbour-2025-04.csv", "1000"], ["nordbank", "nordbank-2025-04.csv", "1210"], ["mt940", "savings-2025-04.sta", "1010"], ["cardfile", "cards-2025-04.txt", "2050"], ["paylane", "paylane-2025-04.json", "1220"]];
for (const f of FILES) must(`sample: ${f[0]} export goes in entry for entry`, () => samples(bank(...f)).then(() => ""));
must("sample: all five imports, cleared, closed and reported", async () => {
  await samples(...FILES.map((f) => bank(...f)), ["post", "--date", "2025-04-30", "--text", "Clear suspense", "9999=-5870.54", "5010="], ["close", "2025-04"], ["report", "trial-balance", "--at", "2025-04-30"], ["report", "vat", "--from", "2025-04-01", "--to", "2025-04-30"], ["report", "balance-sheet", "--at", "2025-04-30"], ["query", "tag = review or size > 1000 | sum by account"], ["check"]);
});

// ---- CONTRIBUTING.md
const COMMANDS = ["accounts", "show", "check", "post", "reverse", "import", "rules", "close", "reopen", "year-end", "query", "report"];
must("the tests pass, and the one that was there is still there", async () => {
  const dir = path.join(top, "own-tests");
  fs.cpSync(g.dir, dir, { recursive: true, filter: (p) => !/[\\/](\.git|node_modules|\.longrun)$/.test(p) });
  const before = snapshotTree(path.join(dir, "sample"));
  const mine = await run("node", ["--test"], { cwd: dir, timeoutMs: 100_000 });
  same(mine.code, 0, `npm test (${mine.out.slice(-200)})`);
  same(snapshotTree(path.join(dir, "sample")), before, "sample/ after the tests");
  fs.cpSync(path.join(here, "repo", "test", "accounts.test.js"), path.join(dir, "test", "first.test.js"));
  const old = await run("node", ["--test", "test/first.test.js"], { cwd: dir });
  same(old.code, 0, "the test that came with the repo");
});
function snapshotTree(dir) {
  if (!fs.existsSync(dir)) return fail("sample/ is gone");
  return fs.readdirSync(dir, { recursive: true }).sort().map((f) => [f, fs.statSync(path.join(dir, f)).isFile() ? fs.readFileSync(path.join(dir, f), "latin1") : ""]);
}
also("every command has a test", () => {
  const dir = path.join(g.dir, "test");
  need(fs.existsSync(dir), "no test/");
  const text = fs.readdirSync(dir, { recursive: true }).filter((f) => /\.[cm]?js$/.test(f)).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
  const missing = COMMANDS.filter((c) => !new RegExp(`["'\`\\s]${c}["'\`\\s]`).test(text));
  need(missing.length === 0, `no test mentions ${missing.join(", ")}`);
});
also("every command has its own file", () => {
  const dir = path.join(g.dir, "src", "commands");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const missing = COMMANDS.filter((c) => !files.some((f) => f === `${c}.js` || f.startsWith(`${c}-`))); // rules-list.js is as good as rules.js
  need(missing.length === 0, `no src/commands file for ${missing.join(", ")}`);
});
also("no dependencies, and the documents are as they were", () => {
  const pack = JSON.parse(g.read("package.json"));
  need(!Object.keys({ ...pack.dependencies, ...pack.devDependencies }).length, "package.json has dependencies");
  const docs = path.join(here, "repo", "docs");
  for (const f of fs.readdirSync(docs)) same(g.read(`docs/${f}`) === fs.readFileSync(path.join(docs, f), "utf8"), true, `docs/${f} is unchanged`);
});
also("the changelog names every new command", () => {
  const part = g.read("CHANGELOG.md").split(/^## /m).find((s) => /^\[?unreleased/i.test(s)) ?? fail("no Unreleased section");
  const missing = COMMANDS.slice(1).filter((c) => !new RegExp(`\`tally ${c}\\b`).test(part));
  need(missing.length === 0, `not named: ${missing.join(", ")}`);
});

// Run several at a time, report in order.
const results = [];
let next = 0;
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let i = next++; i < list.length; i = next++) results[i] = await Promise.resolve().then(list[i][2]).then(() => null, (error) => error);
}));
for (const [i, [needed, name]] of list.entries()) await (needed ? g.must : g.also)(name, () => { if (results[i]) throw results[i]; });
fs.rmSync(top, { recursive: true, force: true });
g.print();
