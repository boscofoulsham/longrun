import { UserError } from "./errors.js";

export const FULL_KILN = { bisque: 1850, glaze: 2400, raku: 3100 };
export const SHELVES = 6;

/** What `quote` shows: the shelf price for up to ten hours, before discounts and VAT. */
export function shelfPrice(type, shelves) {
  if (!Object.hasOwn(FULL_KILN, type)) throw new UserError(`no firing type "${type}"`, "--type glaze");
  if (!Number.isInteger(shelves) || shelves < 1 || shelves > SHELVES) throw new UserError("shelves must be 1 to 6", "--shelves 4");
  return Math.round((FULL_KILN[type] * shelves) / SHELVES);
}
