import { showEntry } from "../entries.js";
import { refuse } from "../errors.js";

export function findEntry(book, word) {
  if (!/^\d+$/.test(word)) refuse("E-USAGE", `not an entry number: ${word}`);
  return book.entries.find((e) => e.n === Number(word)) ?? refuse("E-ENTRY", `no entry ${Number(word)}`);
}
export default {
  summary: "prints one entry",
  run(book, args, { parse }) {
    const entry = findEntry(book, parse(args, {}, 1).words[0]);
    const reversedBy = book.reversals.get(entry.n) ?? null;
    return { json: { ...entry, reversedBy }, text: showEntry(entry, reversedBy ? ` (reversed by ${reversedBy})` : "") };
  }
};
