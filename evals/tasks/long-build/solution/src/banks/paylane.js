import { refuse } from "../errors.js";
import { isDate } from "../dates.js";
import { broken } from "./common.js";

export default function paylane(buffer, { currency, code }) {
  let data;
  try {
    data = JSON.parse(buffer.toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    broken(0, "the file is not JSON");
  }
  if (!Array.isArray(data?.items)) broken(0, "there are no items");
  if (data.currency !== currency) refuse("E-CURRENCY", `file is in ${data.currency}, account ${code} is in ${currency}`);
  const found = [];
  for (const item of data.items) {
    const bad = (what) => broken(0, `item ${item?.id}: ${what}`);
    if (!["charge", "refund", "payout"].includes(item?.type)) bad(`unknown type ${item?.type}`);
    if (item.status !== "settled") continue;
    const fee = item.fee ?? 0;
    for (const n of [item.amount, fee]) if (!Number.isSafeInteger(n) || n < 0) bad(`not an amount: ${n}`);
    const at = Date.parse(item.created);
    if (!/^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:?\d\d)$/.test(item.created ?? "") || !isDate(item.created.slice(0, 10)) || Number.isNaN(at)) bad(`not a time: ${item.created}`);
    const date = new Date(at).toISOString().slice(0, 10);
    const text = item.description ?? "";
    found.push({ at, list: [{ date, amount: item.type === "charge" ? BigInt(item.amount) : -BigInt(item.amount), text }, ...(fee > 0 ? [{ date, amount: -BigInt(fee), text: `Fee: ${text}` }] : [])] });
  }
  return { transactions: found.sort((a, b) => a.at - b.at).flatMap((f) => f.list) };
}
