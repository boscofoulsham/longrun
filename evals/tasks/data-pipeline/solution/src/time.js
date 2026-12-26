const pad = (n, width = 2) => String(n).padStart(width, "0");
const show = (d) => `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;

/** A time on a clock, moved by some hours. Null when the date or the time does not exist. */
export function clock(year, month, day, hour, minute, { lastHour = 23, addHours = 0 } = {}) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hour > lastHour || minute > 59) return null;
  return show(new Date(Date.UTC(year, month - 1, day, hour + addHours, minute)));
}

const london = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", dateStyle: "short", timeStyle: "short", hourCycle: "h23" });
/** Milliseconds to London time. */
export function inLondon(ms) {
  const [date, time] = london.format(new Date(ms)).split(", ");
  return `${date.split("/").reverse().join("-")} ${time}`;
}

/** The Monday of a day like 2026-11-03. */
export function monday(day) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}
