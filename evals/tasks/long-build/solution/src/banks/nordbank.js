import { refuse } from "../errors.js";
import { parseAmount } from "../money.js";
import { readCsv } from "../csv.js";
import { broken, dateOf } from "./common.js";

export default function nordbank(buffer, { currency, code }) {
  let rows;
  try {
    rows = readCsv(buffer.toString("latin1").replace(/\r\n/g, "\n"), { delimiter: ";" });
  } catch (error) {
    broken(error.line, error.message);
  }
  const head = rows.shift();
  if (head?.cells.slice(0, 6).join(";") !== "Buchungstag;Valuta;Verwendungszweck;Betrag;Währung;Status") broken(1, "not the column names of Nordbank");
  if (!/^saldo/i.test(rows.pop()?.cells[0] ?? "")) broken(0, "the last line with the Saldo is missing");
  const transactions = [];
  for (const { line, cells } of rows) {
    if (cells.length !== 6) broken(line, `${cells.length} cells instead of 6`);
    const [, value, text, betrag, unit, status] = cells;
    if (status !== "gebucht" && status !== "vorgemerkt") broken(line, `unknown status: ${status}`);
    if (unit !== currency) refuse("E-CURRENCY", `file is in ${unit}, account ${code} is in ${currency}`);
    if (status === "vorgemerkt") continue;
    const day = /^(\d\d)\.(\d\d)\.(\d{4})$/.exec(value) ?? broken(line, `not a date: ${value}`);
    const m = /^(-?)(\d{1,3}(?:\.\d{3})+|\d+),(\d\d)(-?)$/.exec(betrag);
    if (!m || (m[1] && m[4])) broken(line, `not an amount: ${betrag}`);
    const size = parseAmount(`${m[2].replaceAll(".", "")}.${m[3]}`, currency);
    transactions.push({ line, date: dateOf(day[3], day[2], day[1], line), amount: m[1] || m[4] ? -size : size, text });
  }
  return { transactions };
}
