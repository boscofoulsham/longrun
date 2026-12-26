import { refuse } from "../errors.js";
import { parseAmount } from "../money.js";
import { broken, dateOf, linesOf } from "./common.js";

const BALANCE = /^([CD])(\d\d)(\d\d)(\d\d)([A-Z]{3})(\d+,\d*)$/;
const MOVE = /^(\d\d)(\d\d)(\d\d)(?:\d{4})?(RC|RD|C|D)(\d+,\d*)N.{3}(.*)$/;

export default function mt940(buffer, { currency, code }) {
  const fields = [];
  linesOf(buffer.toString("utf8").replace(/^\uFEFF/, "")).forEach((raw, i) => {
    const m = /^:(\d\d[A-Z]?):(.*)$/.exec(raw);
    if (m) fields.push({ tag: m[1], value: m[2], line: i + 1 });
    else if (raw.trim() === "-" || raw.trim() === "") fields.push({ tag: "-", value: "", line: i + 1 });
    else if (fields.length && fields.at(-1).tag !== "-") fields.at(-1).value += raw;
    else broken(i + 1, "a line that belongs to no field");
  });
  const units = (text, line) => {
    try {
      return parseAmount(text.replace(",", ".").replace(/\.$/, ""), currency);
    } catch {
      return broken(line, `not an amount: ${text}`);
    }
  };
  const balance = ({ value, line }) => {
    const m = BALANCE.exec(value.trim()) ?? broken(line, "not a balance");
    if (m[5] !== currency) refuse("E-CURRENCY", `file is in ${m[5]}, account ${code} is in ${currency}`);
    dateOf(`20${m[2]}`, m[3], m[4], line);
    return m[1] === "D" ? -units(m[6], line) : units(m[6], line);
  };
  const transactions = [];
  let running = null;
  fields.forEach((field, i) => {
    const { tag, value, line } = field;
    if (tag === "60F") running = balance(field);
    else if (tag === "61") {
      if (running === null) broken(line, "a transaction before the opening balance");
      const m = MOVE.exec(value.trim()) ?? broken(line, "not a transaction");
      const size = units(m[5], line);
      const amount = m[4] === "C" || m[4] === "RD" ? size : -size;
      running += amount;
      const next = fields[i + 1];
      transactions.push({ line, date: dateOf(`20${m[1]}`, m[2], m[3], line), amount, text: next?.tag === "86" ? next.value : m[6].split("//")[0] });
    } else if (tag === "62F") {
      if (running === null) broken(line, "a closing balance without an opening one");
      if (balance(field) !== running) broken(line, "the closing balance does not follow from the transactions");
      running = null;
    }
  });
  if (running !== null) broken(0, "the closing balance is missing");
  if (fields.length === 0) broken(0, "the file is empty");
  return { transactions };
}
