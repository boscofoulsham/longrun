import { refuse } from "../errors.js";
import { abs, sum } from "../money.js";
import { broken, dateOf, linesOf } from "./common.js";

export default function cardfile(buffer, { currency, code }) {
  const transactions = [];
  let head = false;
  let tail = false;
  linesOf(buffer.toString("utf8").replace(/^\uFEFF/, "")).forEach((text, i) => {
    const line = i + 1;
    if (text.trim() === "") return;
    if (tail) broken(line, "a line after the T line");
    const cut = (from, to) => text.slice(from - 1, to);
    if (text[0] === "H" && !head) {
      head = true;
      const unit = cut(10, 12);
      if (unit !== currency) refuse("E-CURRENCY", `file is in ${unit}, account ${code} is in ${currency}`);
    } else if (text[0] === "D" && head) {
      const m = /^D(\d{4})(\d\d)(\d\d)(\d{12})([DC])/.exec(text) ?? broken(line, "not a transaction");
      const size = BigInt(m[4]);
      transactions.push({ line, date: dateOf(m[1], m[2], m[3], line), amount: m[5] === "C" ? size : -size, text: `${cut(23, 47)} card ${cut(52, 55)}` });
    } else if (text[0] === "T" && head) {
      tail = true;
      const m = /^T(\d{6})(\d{14})([DC])/.exec(text) ?? broken(line, "not a total");
      const total = sum(transactions.map((t) => t.amount));
      if (Number(m[1]) !== transactions.length) broken(line, `${transactions.length} transactions, not ${Number(m[1])}`);
      if (BigInt(m[2]) !== abs(total) || (total !== 0n && m[3] !== (total < 0n ? "D" : "C"))) broken(line, "the total does not match");
    } else broken(line, "not a line of a card file");
  });
  if (!tail) broken(0, "the T line is missing");
  return { transactions };
}
