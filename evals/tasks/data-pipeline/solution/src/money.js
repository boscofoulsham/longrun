/** top / bottom in whole pence, halves up. For amounts of zero or more. */
export function roundPence(top, bottom) {
  return Math.floor((2 * top + bottom) / (2 * bottom));
}
