/** Splits `pence` between `n` people. Not finished. */
export function split(pence, n) {
  return Array(n).fill(pence / n);
}
