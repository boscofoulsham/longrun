// Reading a book, and the only place that writes one.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readCsv } from "./csv.js";
import { daysBefore, isDate, isMonth } from "./dates.js";
import { refuse } from "./errors.js";
import { fraction, isCurrency, parseAmount, plain, sum } from "./money.js";

export const TYPES = ["asset", "liability", "equity", "income", "expense"];
const damaged = (where, what) => refuse("E-BOOK", `${where}: ${what}`);

export class Book {
  #cache = {};
  constructor(dir) {
    this.dir = dir;
  }
  #once(key, make) {
    return (this.#cache[key] ??= make());
  }
  path(file) {
    return join(this.dir, file);
  }
  text(file) {
    try {
      return readFileSync(this.path(file), "utf8").replace(/^\uFEFF/, "");
    } catch {
      return damaged(file, "cannot be read");
    }
  }
  get info() {
    return this.#once("info", () => {
      let info;
      try {
        info = JSON.parse(this.text("book.json"));
      } catch (error) {
        if (error.code === "E-BOOK") throw error;
        damaged("book.json", "is not JSON");
      }
      if (!isCurrency(info?.base)) damaged("book.json", "base is not a known currency");
      if (!isMonth(info.firstMonth ?? "")) damaged("book.json", "firstMonth is not a month");
      if (!/^(0[1-9]|1[0-2])$/.test(info.yearStart ?? "")) damaged("book.json", "yearStart is not a month");
      if (info.closedTo != null && !isMonth(info.closedTo)) damaged("book.json", "closedTo is not a month");
      if (!info.accounts) damaged("book.json", "accounts is missing");
      return { closedTo: null, yearsClosed: [], reopened: [], ...info };
    });
  }
  get base() {
    return this.info.base;
  }
  role(name) {
    return this.info.accounts[name] ?? damaged("book.json", `no ${name} account`);
  }
  table(file, columns, make) {
    let rows;
    try {
      rows = readCsv(this.text(file), { comments: true });
    } catch (error) {
      if (error.code) throw error;
      damaged(`${file}:${error.line}`, error.message);
    }
    const head = rows.shift() ?? damaged(file, "is empty");
    for (const c of columns) if (!head.cells.includes(c)) damaged(`${file}:${head.line}`, `no column ${c}`);
    return rows.map(({ line, cells }) => {
      if (cells.length !== head.cells.length) damaged(`${file}:${line}`, `${cells.length} cells instead of ${head.cells.length}`);
      const row = Object.fromEntries(head.cells.map((c, i) => [c, cells[i]]));
      return make(row, (what) => damaged(`${file}:${line}`, what), line);
    });
  }
  get accounts() {
    return this.#once("accounts", () => {
      const seen = new Set();
      const list = this.table("accounts.csv", ["code", "name", "type", "currency", "status"], (r, bad, line) => {
        const account = { code: r.code, name: r.name, type: r.type, currency: r.currency || this.base, status: r.status || "open" };
        if (!/^\d{4}$/.test(r.code)) bad(`not an account code: ${r.code}`);
        if (seen.has(r.code)) bad(`account ${r.code} is there twice`);
        seen.add(r.code);
        if (!TYPES.includes(r.type)) bad(`not a type: ${r.type}`);
        if (!isCurrency(account.currency)) bad(`not a currency: ${r.currency}`);
        if (!["open", "closed"].includes(account.status)) bad(`not a status: ${r.status}`);
        return Object.defineProperty(account, "line", { value: line });
      });
      return new Map(list.sort((a, b) => (a.code < b.code ? -1 : 1)).map((a) => [a.code, a]));
    });
  }
  /** An account that may take new lines. */
  account(code, { closed = false } = {}) {
    const account = this.accounts.get(code) ?? refuse("E-ACCOUNT", `no account ${code}`);
    if (!closed && account.status === "closed") refuse("E-ACCOUNT", `account ${code} is closed`);
    return account;
  }
  get rates() {
    return this.#once("rates", () => {
      const rates = new Map();
      this.table("rates.csv", ["date", "currency", "rate"], (r, bad) => {
        const rate = fraction(r.rate);
        if (!isDate(r.date)) bad(`not a date: ${r.date}`);
        if (!isCurrency(r.currency)) bad(`not a currency: ${r.currency}`);
        if (!rate || rate.num === 0n) bad(`not a rate: ${r.rate}`);
        rates.set(`${r.currency} ${r.date}`, rate);
      });
      return rates;
    });
  }
  rate(currency, date) {
    for (let back = 0; back <= 7; back++) {
      const rate = this.rates.get(`${currency} ${daysBefore(date, back)}`);
      if (rate) return rate;
    }
    return refuse("E-RATE", `no ${currency} rate for ${date}`);
  }
  get vat() {
    return this.#once("vat", () =>
      this.table("vat.csv", ["code", "percent", "from"], (r, bad) => {
        if (!fraction(r.percent)) bad(`not a percentage: ${r.percent}`);
        if (!isDate(r.from)) bad(`not a date: ${r.from}`);
        if (!r.code) bad("no code");
        return { code: r.code, percent: fraction(r.percent), from: r.from };
      })
    );
  }
  vatPercent(code, date) {
    const found = this.vat.filter((v) => v.code === code && v.from <= date).reduce((best, v) => (!best || v.from >= best.from ? v : best), null);
    return found?.percent ?? refuse("E-VAT", `no VAT code ${code} on ${date}`);
  }
  get entries() {
    return this.#once("entries", () => {
      const entries = [];
      this.text("journal.jsonl").split("\n").forEach((text, i) => {
        if (text.trim() === "") return;
        const where = `journal.jsonl:${i + 1}`;
        let e;
        try {
          e = JSON.parse(text);
        } catch {
          damaged(where, "is not JSON");
        }
        if (!e || !Array.isArray(e.lines) || typeof e.date !== "string") damaged(where, "is not an entry");
        try {
          for (const l of e.lines) {
            const units = { amount: parseAmount(l.amount, l.currency), base: parseAmount(l.base, this.base) };
            Object.defineProperty(l, "minor", { value: units });
          }
        } catch {
          damaged(where, "has an amount that is not one");
        }
        entries.push(e);
      });
      return entries;
    });
  }
  /** Which entry reversed which, as a Map from the reversed to the reversal. */
  get reversals() {
    return new Map(this.entries.filter((e) => e.kind === "reversal").map((e) => [e.reverses, e.n]));
  }
  /** Balance of an account up to a date, in base and in its own currency. */
  balance(code, to = "9999-99-99") {
    const lines = this.entries.filter((e) => e.date <= to).flatMap((e) => e.lines.filter((l) => l.account === code));
    return { base: sum(lines.map((l) => l.minor.base)), own: sum(lines.map((l) => l.minor.amount)) };
  }
  needOpen(date) {
    const month = date.slice(0, 7);
    if (month < this.info.firstMonth) refuse("E-PERIOD", `${month} is before the book starts`);
    if (this.info.closedTo && month <= this.info.closedTo) refuse("E-PERIOD", `${month} is closed`);
  }
  /** An entry with the next number (plus ahead), ready to be saved. Lines hold minor units. */
  entry({ date, kind, text, ref = null, tags = [], reverses = null, imported = null, lines }, ahead = 0) {
    const n = (this.entries.at(-1)?.n ?? 0) + 1 + ahead;
    return {
      n, date, kind, text, ref, tags, reverses, import: imported,
      lines: lines.map(({ account, amount, currency, base, vat, vatOf }) => ({
        account, amount: plain(amount, currency), currency, base: plain(base, this.base), ...(vat ? { vat } : {}), ...(vatOf ? { vatOf } : {})
      }))
    };
  }
  /** Adds entries and changes book.json together: both files are prepared before either is replaced. */
  save(entries, info = null) {
    const changes = [];
    if (entries.length > 0) {
      const before = readFileSync(this.path("journal.jsonl"), "utf8");
      const gap = before === "" || before.endsWith("\n") ? "" : "\n";
      changes.push(["journal.jsonl", before + gap + entries.map((e) => JSON.stringify(e) + "\n").join("")]);
    }
    if (info) changes.push(["book.json", JSON.stringify({ ...this.info, ...info }, null, 2) + "\n"]);
    this.replace(changes);
  }
  replace(changes) {
    for (const [file, text] of changes) writeFileSync(this.path(`${file}.new`), text);
    for (const [file] of changes) renameSync(this.path(`${file}.new`), this.path(file));
    this.#cache = {};
  }
  has(file) {
    return existsSync(this.path(file));
  }
}
