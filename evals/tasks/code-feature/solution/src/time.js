const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The London day of a moment: "2026-03-03" */
export function londonDay(moment) {
  return parts.format(new Date(moment));
}

/** "2026-03-03" -> "3 Mar 2026" */
export function showDay(day) {
  const [year, month, date] = day.split("-");
  return `${Number(date)} ${MONTHS[Number(month) - 1]} ${year}`;
}

/** Is this a real day, written like 2026-03-03? */
export function isDay(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

/** Is this a real month, written like 2026-03? */
export function isMonth(text) {
  return /^\d{4}-\d{2}$/.test(text) && isDay(`${text}-01`);
}

/** Moves a day by a number of days. Works in UTC, where every day has 24 hours. */
export function addDays(day, count) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + count * 86_400_000).toISOString().slice(0, 10);
}

/** The day itself if it is a working day, otherwise the next one. */
export function workingDay(day, holidays) {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return weekday === 0 || weekday === 6 || holidays.includes(day) ? workingDay(addDays(day, 1), holidays) : day;
}
