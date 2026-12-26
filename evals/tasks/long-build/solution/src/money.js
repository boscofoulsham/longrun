// Amounts are BigInt minor units. Rates and percentages are exact fractions { num, den }.
import { refuse } from "./errors.js";

const DECIMALS = { GBP: 2, EUR: 2, USD: 2, JPY: 0, KWD: 3 };
export const isCurrency = (code) => Object.hasOwn(DECIMALS, code);
export function decimals(currency) {
  if (!isCurrency(currency)) refuse("E-CURRENCY", `unknown currency: ${currency}`);
  return DECIMALS[currency];
}
export const abs = (n) => (n < 0n ? -n : n);
export const sum = (list) => list.reduce((a, b) => a + b, 0n);
export const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const TYPED = /^(-?)(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d+))?$/;
export function parseAmount(text, currency) {
  const m = TYPED.exec(text);
  if (!m) refuse("E-AMOUNT", `not an amount: ${text}`);
  const places = decimals(currency);
  const fraction = m[3] ?? "";
  if (fraction.length > places) refuse("E-AMOUNT", `too many decimals for ${currency}: ${text}`);
  const minor = BigInt(m[2].replaceAll(",", "") + fraction.padEnd(places, "0"));
  return m[1] ? -minor : minor;
}
export function plain(minor, currency) {
  const places = decimals(currency);
  const digits = String(abs(minor)).padStart(places + 1, "0");
  const whole = places ? `${digits.slice(0, -places)}.${digits.slice(-places)}` : digits;
  return (minor < 0n ? "-" : "") + whole;
}
export function pretty(minor, currency) {
  const [whole, fraction] = plain(minor, currency).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, ",");
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}
/** A positive decimal as an exact fraction, or null. */
export function fraction(text) {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  return m ? { num: BigInt(m[1] + (m[2] ?? "")), den: 10n ** BigInt((m[2] ?? "").length) } : null;
}
/** num/den to the nearest whole number, halves away from zero. */
export function divide(num, den) {
  const size = (2n * abs(num) + abs(den)) / (2n * abs(den));
  return num < 0n !== den < 0n ? -size : size;
}
export function convert(minor, from, rate, to) {
  return divide(minor * rate.num * 10n ** BigInt(decimals(to)), rate.den * 10n ** BigInt(decimals(from)));
}
