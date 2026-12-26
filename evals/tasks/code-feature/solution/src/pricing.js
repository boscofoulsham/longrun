import { UserError } from "./errors.js";

export const FULL_KILN = { bisque: 1850, glaze: 2400, raku: 3100 };
export const SHELVES = 6;

/** What `quote` shows: the shelf price for up to ten hours, before discounts and VAT. */
export function shelfPrice(type, shelves) {
  if (!Object.hasOwn(FULL_KILN, type)) throw new UserError(`no firing type "${type}"`, "--type glaze");
  if (!Number.isInteger(shelves) || shelves < 1 || shelves > SHELVES) throw new UserError("shelves must be 1 to 6", "--shelves 4");
  return Math.round((FULL_KILN[type] * shelves) / SHELVES);
}

/** Whole pence, halves up. Takes a fraction so that nothing is lost before the division. */
export function roundPence(top, bottom) {
  return Math.floor((2 * top + bottom) / (2 * bottom));
}

const HOUR = 3_600_000;
const EXTRA_HOUR = 175;

export function extraHours(firing) {
  return Math.max(0, Math.ceil((Date.parse(firing.end) - Date.parse(firing.start) - 10 * HOUR) / HOUR));
}

/** True when it was cancelled in time to cost nothing. */
export function cancelledInTime(firing) {
  return Date.parse(firing.start) - Date.parse(firing.cancelledAt) >= 48 * HOUR;
}

/** What a firing costs on a plan, before VAT. */
export function firingPence(firing, plan) {
  const percent = plan === "studio" ? 90 : 100;
  const top = FULL_KILN[firing.type] * firing.shelves * percent;
  if (firing.cancelledAt) return roundPence(top, SHELVES * 100 * 2);
  return roundPence(top, SHELVES * 100) + extraHours(firing) * EXTRA_HOUR;
}
