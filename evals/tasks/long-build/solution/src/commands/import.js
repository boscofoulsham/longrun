import { readFileSync } from "node:fs";
import { required } from "../args.js";
import cardfile from "../banks/cardfile.js";
import harbour from "../banks/harbour.js";
import mt940 from "../banks/mt940.js";
import nordbank from "../banks/nordbank.js";
import paylane from "../banks/paylane.js";
import { cleanText, expand, needCurrency, settle } from "../entries.js";
import { refuse } from "../errors.js";
import { decimals, plain } from "../money.js";
import { decide, loadRules, share } from "../rules.js";

const formats = { harbour, nordbank, mt940, cardfile, paylane };

export default {
  summary: "reads a bank file",
  options: { account: "value", "dry-run": "flag" },
  run(book, args, { parse }) {
    const { options, words } = parse(args, this.options, 2);
    required(options, "account");
    const [format, file] = words;
    if (!Object.hasOwn(formats, format)) refuse("E-USAGE", `unknown format: ${format}`);
    const account = book.account(options.account);
    if (account.type !== "asset" && account.type !== "liability") refuse("E-ACCOUNT", `account ${account.code} is not a bank account`);
    const rules = loadRules(book);
    let buffer;
    try {
      buffer = readFileSync(file);
    } catch {
      refuse("E-IMPORT", `cannot read ${file}`);
    }
    const { currency } = account;
    const transactions = formats[format](buffer, account).transactions
      .filter((t) => t.amount !== 0n)
      .map((t) => ({ ...t, text: cleanText(t.text) }))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

    const key = (date, amount, text) => JSON.stringify([date, amount, text.toLowerCase()]);
    const known = new Map();
    for (const e of book.entries) {
      if (e.kind !== "import" || e.lines[0].account !== account.code) continue;
      const k = key(e.date, e.lines[0].amount, e.import.text);
      known.set(k, (known.get(k) ?? 0) + 1);
    }
    const result = { imported: 0, duplicates: 0, ignored: 0, suspense: 0, dryRun: options["dry-run"] ?? false, entries: [] };
    for (const t of transactions) {
      const k = key(t.date, plain(t.amount, currency), t.text);
      if (known.get(k) > 0) {
        known.set(k, known.get(k) - 1);
        result.duplicates++;
        continue;
      }
      const found = decide(book, rules, { text: t.text, amount: { num: t.amount, den: 10n ** BigInt(decimals(currency)) }, account: account.code, day: Number(t.date.slice(8)) });
      if (found.action === "ignore") {
        result.ignored++;
        continue;
      }
      book.needOpen(t.date);
      const lines = expand(book, t.date, { account, amount: t.amount, currency });
      for (const part of share(-t.amount, found.parts)) {
        if (part.amount === 0n) continue;
        const other = book.account(part.code);
        needCurrency(book, other, currency);
        lines.push(...expand(book, t.date, { account: other, amount: part.amount, currency, vat: found.vat }));
      }
      if (found.action === "suspense") result.suspense++;
      result.entries.push(book.entry({ date: t.date, kind: "import", text: found.text, tags: found.tags, imported: { format, text: t.text }, lines: settle(book, lines) }, result.imported++));
    }
    if (!result.dryRun) book.save(result.entries);
    return { json: result, text: `${result.dryRun ? "dry run: " : ""}imported ${result.imported}, duplicates ${result.duplicates}, ignored ${result.ignored}, suspense ${result.suspense}` };
  }
};
