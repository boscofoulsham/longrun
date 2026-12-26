import { UserError } from "./errors.js";
import { monthlyInvoices } from "./invoices.js";
import { byName, findMember, fullName, planOn } from "./members.js";
import { pounds } from "./money.js";
import { shelfPrice } from "./pricing.js";
import { load } from "./store.js";
import { isDay, isMonth, londonDay, showDay } from "./time.js";

/** Reads "--name value" pairs, and flags, which have no value. Every command also takes --data. */
function options(argv, allowed, flags = []) {
  const found = { data: "data" };
  for (let i = 0; i < argv.length; i += 2) {
    if (flags.includes(argv[i].replace(/^--/, "")) && argv[i].startsWith("--")) {
      found[argv[i].slice(2)] = true;
      i--;
      continue;
    }
    const name = argv[i].replace(/^--/, "");
    if (!argv[i].startsWith("--") || ![...allowed, "data"].includes(name)) throw new UserError(`unknown option ${argv[i]}`, `--${allowed[0] ?? "data"}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new UserError(`--${name} needs a value`, `--${name} <${name}>`);
    found[name] = value;
  }
  return found;
}

function invoiceText(invoice) {
  return [
    `${invoice.number}  ${invoice.name}  issued ${showDay(invoice.issued)}  due ${showDay(invoice.due)}`,
    ...invoice.lines.map((l) => `  ${showDay(l.date)}  ${l.firing}  ${l.description}  ${pounds(l.pence)}`),
    `  Net ${pounds(invoice.net)}  VAT ${pounds(invoice.vat)}  Total ${pounds(invoice.total)}`
  ].join("\n");
}

const commands = {
  members(argv, io) {
    const { members } = load(options(argv, []).data);
    const today = londonDay(io.now);
    for (const m of members.toSorted(byName)) io.out(`${m.id}  ${fullName(m)}  ${planOn(m, today)}`);
  },

  firings(argv, io) {
    const given = options(argv, ["day", "member"]);
    if (!given.day || !isDay(given.day)) throw new UserError("--day must be a day", "--day 2026-03-04");
    const { members, firings } = load(given.data);
    const only = given.member ? findMember(members, given.member).id : null;
    const found = firings
      .filter((f) => londonDay(f.start) === given.day && (only === null || f.member === only))
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || (a.id < b.id ? -1 : 1));
    if (found.length === 0) io.out(`No firings on ${showDay(given.day)}.`);
    for (const f of found) io.out(`${f.id}  ${fullName(findMember(members, f.member))}  ${f.type}  ${f.shelves}`);
  },

  quote(argv, io) {
    const given = options(argv, ["type", "shelves"]);
    if (!given.type) throw new UserError("--type is missing", "--type glaze");
    io.out(pounds(shelfPrice(given.type, Number(given.shelves))));
  },

  invoice(argv, io) {
    const given = options(argv, ["month", "member"], ["json"]);
    if (!given.month || !isMonth(given.month)) throw new UserError("--month must be a month", "--month 2026-03");
    const data = load(given.data);
    const only = given.member ? findMember(data.members, given.member).id : null;
    const { invoices, unfinished } = monthlyInvoices(data, given.month, only);
    for (const id of unfinished) io.err(`kiln invoice: warning: ${id} is not finished and was left out`);
    if (given.json) return io.out(JSON.stringify(invoices, null, 2));
    if (invoices.length === 0) return io.out(`No invoices for ${given.month}.`);
    io.out(invoices.map(invoiceText).join("\n\n"));
  }
};

/** Returns the exit code. */
export function main(argv, io) {
  const [name, ...rest] = argv;
  if (name === undefined || !Object.hasOwn(commands, name)) {
    io.err(`Usage: kiln <${Object.keys(commands).join("|")}> [options]`);
    return 2;
  }
  try {
    commands[name](rest, io);
    return 0;
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    io.err(`kiln ${name}: ${error.message}. Try: ${error.example}`);
    return 2;
  }
}
