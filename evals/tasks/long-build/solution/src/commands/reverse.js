import { required } from "../args.js";
import { needDate } from "../dates.js";
import { reversal } from "../entries.js";
import { refuse } from "../errors.js";
import { findEntry } from "./show.js";

export default {
  summary: "undoes an entry with an opposite one",
  options: { date: "value", text: "value" },
  run(book, args, { parse }) {
    const { options, words } = parse(args, this.options, 1);
    required(options, "date");
    if (options.text !== undefined) required(options, "text");
    const date = needDate(options.date);
    const entry = findEntry(book, words[0]);
    if (!["normal", "import"].includes(entry.kind)) refuse("E-KIND", `entry ${entry.n} is a ${entry.kind}`);
    const by = book.reversals.get(entry.n);
    if (by) refuse("E-REVERSED", `entry ${entry.n} was reversed by entry ${by}`);
    if (date < entry.date) refuse("E-DATE", `reversal is before entry ${entry.n}`);
    book.needOpen(date);
    const made = reversal(book, entry, { date, text: options.text?.trim() });
    book.save([made]);
    return { json: { entry: made }, text: `posted ${made.n}` };
  }
};
