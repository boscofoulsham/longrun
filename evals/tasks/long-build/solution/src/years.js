import { addMonths } from "./dates.js";

/** The financial year a month belongs to, named by the calendar year in which it starts. */
export function yearOf(book, month) {
  const [year, m] = month.split("-");
  return m >= book.info.yearStart ? year : String(Number(year) - 1).padStart(4, "0");
}
export const lastMonth = (book, year) => addMonths(`${year}-${book.info.yearStart}`, 11);
