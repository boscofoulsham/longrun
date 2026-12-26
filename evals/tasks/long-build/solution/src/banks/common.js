import { isDate } from "../dates.js";
import { refuse } from "../errors.js";

export const broken = (line, what) => refuse("E-IMPORT", `${line ? `line ${line}: ` : ""}${what}`);
export function dateOf(year, month, day, line) {
  const date = `${year}-${month}-${day}`;
  return isDate(date) ? date : broken(line, `not a date: ${date}`);
}
/** The lines of a file without their line ends. A line end at the very end does not start another line. */
export const linesOf = (text) => text.replace(/\r?\n$/, "").split(/\r?\n/);
