import { refuse } from "./errors.js";

export function isDate(text) {
  const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(text);
  return !!m && isMonth(text.slice(0, 7)) && Number(m[3]) >= 1 && Number(m[3]) <= daysIn(text.slice(0, 7));
}
export const isMonth = (text) => /^\d{4}-(0[1-9]|1[0-2])$/.test(text);
function daysIn(month) {
  const [y, m] = month.split("-").map(Number);
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(m) ? 30 : 31;
}
export const lastDay = (month) => `${month}-${daysIn(month)}`;
export function addMonths(month, n) {
  const [y, m] = month.split("-").map(Number);
  const at = y * 12 + m - 1 + n;
  return `${String(Math.floor(at / 12)).padStart(4, "0")}-${String((at % 12) + 1).padStart(2, "0")}`;
}
export function daysBefore(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
}
export function needDate(text) {
  if (!isDate(text)) refuse("E-DATE", `not a date: ${text}`);
  return text;
}
export function needMonth(text) {
  if (!isMonth(text)) refuse("E-DATE", `not a month: ${text}`);
  return text;
}
