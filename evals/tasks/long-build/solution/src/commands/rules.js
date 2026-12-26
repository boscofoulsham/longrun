import { required } from "../args.js";
import { needDate } from "../dates.js";
import { cleanText } from "../entries.js";
import { refuse } from "../errors.js";
import { decimals, parseAmount } from "../money.js";
import { decide, loadRules } from "../rules.js";

export default {
  summary: "lists or tries the rules for imports",
  options: { text: "value", amount: "value", account: "value", date: "value" },
  run(book, args, { parse }) {
    const [what, ...rest] = args;
    if (what === "list") {
      parse(rest, {}, 0);
      const rules = loadRules(book).map((r) => ({ name: r.name, priority: r.priority, kind: r.decide?.kind ?? "mark", line: r.line }));
      return { json: { rules }, text: rules.map((r) => `${r.priority}  ${r.name}  ${r.kind}`).join("\n") };
    }
    if (what !== "test") refuse("E-USAGE", "rules needs list or test");
    const { options } = parse(rest, this.options, 0);
    required(options, "text", "amount", "account");
    if (options.date !== undefined) needDate(options.date);
    const account = book.account(options.account, { closed: true });
    const amount = { num: parseAmount(options.amount, account.currency), den: 10n ** BigInt(decimals(account.currency)) };
    const found = decide(book, loadRules(book), { text: cleanText(options.text), amount, account: account.code, day: options.date ? Number(options.date.slice(8)) : null });
    const { rule, action, marks, vat, tags, text } = found;
    const json = { rule, action, marks, accounts: found.parts.map((p) => p.code), vat, tags, text };
    return { json, text: `${rule ?? "no rule"}: ${action} ${json.accounts.join(", ")}${vat ? ` vat ${vat}` : ""}\nmarks: ${marks.join(", ") || "none"}\ntags: ${tags.join(", ") || "none"}\ntext: ${text}` };
  }
};
