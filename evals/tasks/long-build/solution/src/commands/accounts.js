import { TYPES } from "../book.js";
import { csvLine, readCsv } from "../csv.js";
import { refuse } from "../errors.js";
import { decimals, plain } from "../money.js";

function add(book, [code, name, type, currency = book.base]) {
  if (!/^\d{4}$/.test(code)) refuse("E-USAGE", `not an account code: ${code}`);
  if (!TYPES.includes(type)) refuse("E-USAGE", `not a type: ${type}`);
  if (name.trim() === "") refuse("E-USAGE", "a name is needed");
  decimals(currency);
  if (book.accounts.has(code)) refuse("E-ACCOUNT", `account ${code} already exists`);
  const text = book.text("accounts.csv");
  const account = { code, name: name.trim(), type, currency, status: "open" };
  const head = readCsv(text, { comments: true })[0].cells;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  book.replace([["accounts.csv", text + (text.endsWith("\n") ? "" : eol) + csvLine(head.map((c) => account[c] ?? "")) + eol]]);
  return { json: { account }, text: `added ${code}` };
}
function close(book, [code]) {
  const account = book.account(code);
  if (Object.values(book.info.accounts).includes(code)) refuse("E-ACCOUNT", `account ${code} is used by the book`);
  const { base, own } = book.balance(code);
  if (account.currency !== book.base && own !== 0n) refuse("E-BALANCE", `account ${code} holds ${plain(own, account.currency)} ${account.currency}`);
  if (base !== 0n) refuse("E-BALANCE", `account ${code} holds ${plain(base, book.base)} ${book.base}`);
  const lines = book.text("accounts.csv").split("\n");
  const head = readCsv(book.text("accounts.csv"), { comments: true })[0].cells;
  const at = account.line - 1;
  const cr = lines[at].endsWith("\r") ? "\r" : "";
  const [row] = readCsv(lines[at]);
  lines[at] = csvLine(row.cells.map((c, i) => (head[i] === "status" ? "closed" : c))) + cr;
  book.replace([["accounts.csv", lines.join("\n")]]);
  return { json: { account: { ...account, status: "closed" } }, text: `closed ${code}` };
}
export default {
  summary: "lists, adds and closes accounts",
  options: { type: "value" },
  run(book, args, { parse }) {
    if (args[0] === "add") return add(book, parse(args.slice(1), {}, 3, 4).words);
    if (args[0] === "close") return close(book, parse(args.slice(1), {}, 1).words);
    const { options } = parse(args, this.options, 0);
    if (options.type !== undefined && !TYPES.includes(options.type)) refuse("E-USAGE", `not a type: ${options.type}`);
    const list = [...book.accounts.values()].filter((a) => !options.type || a.type === options.type);
    return { json: { accounts: list }, text: list.map((a) => [a.code, a.name, a.type, a.currency, a.status].join("  ")).join("\n") };
  }
};
