import { readCsv } from "../csv.js";
import { isCurrency, parseAmount } from "../money.js";
import { broken, dateOf } from "./common.js";

const HEADER = "Date,Type,Description,Paid out,Paid in,Balance";
export default function harbour(buffer, { currency }) {
  const text = buffer.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.trim() === HEADER);
  if (at < 0) broken(0, "the line with the column names is missing");
  let rows;
  try {
    rows = readCsv(lines.slice(at + 1).join("\n"));
  } catch (error) {
    if (error.line === undefined) throw error;
    broken(error.line + at + 1, error.message);
  }
  const money = (cell, line) => {
    const m = /^(-?)£?(-?[\d,.]+)( ?OD)?$/i.exec(cell.trim());
    try {
      const value = parseAmount(m[2], currency);
      return m[1] || m[3] ? -value : value;
    } catch {
      return broken(line, `not an amount: ${cell}`);
    }
  };
  const list = rows.map(({ line, cells }) => {
    line += at + 1;
    if (cells.length !== 6) broken(line, `${cells.length} cells instead of 6`);
    const [day, type, description, out, paidIn, balance] = cells;
    const m = /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(day) ?? broken(line, `not a date: ${day}`);
    if ((out === "") === (paidIn === "")) broken(line, "one of Paid out and Paid in has to be filled");
    const amount = out === "" ? money(paidIn, line) : -money(out, line);
    return { line, date: dateOf(m[3], m[2], m[1], line), amount, text: description.trim() || type, balance: money(balance, line) };
  });
  list.forEach((t, i) => {
    const older = list[i + 1];
    if (older && older.balance + t.amount !== t.balance) broken(t.line, "the balance does not follow from the one before");
  });
  return { currency: isCurrency(currency) ? currency : null, transactions: list.reverse() };
}
