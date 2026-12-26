// Each is a rule of one format that is easy to miss. `breaks` is the point that must catch it.
import { remove, swap } from "../lib.mjs";

const box = "src/sellers/boxoffice.js";
const nest = "src/sellers/nest.js";
const door = "src/sellers/sidecurtain.js";
export default [
  { name: "no hours after midnight", breaks: "box office: plain sales, refunds and late hours", edit: swap(box, "lastHour: 29", "lastHour: 23") },
  { name: "ignores the minus at the end", breaks: "box office: plain sales, refunds and late hours", edit: swap(box, 'sign === "-" ? -Number(digits) : Number(digits)', "Number(digits)") },
  { name: "counts every run", breaks: "box office: the highest run that adds up is the only one", edit: swap(box, "[...latest.values()]", "read.filter((f) => f.trusted)") },
  { name: "does not check the sum", breaks: "box office: files whose control figures are wrong", edit: swap(box, "Number(tail[1]) === count && ", "") },
  { name: "Berlin time left as it is", breaks: "nest: titles, Berlin time and quoted notes", edit: swap(nest, "addHours: -1", "addHours: 0") },
  { name: "titles must match exactly", breaks: "nest: titles, Berlin time and quoted notes", edit: swap("src/shows.js", '.replace(/\\s+/g, " ")', "") },
  { name: "fee rounded down", breaks: "nest: German amounts, fee and refund", edit: swap(nest, "roundPence(gross * 75, 1000)", "Math.floor((gross * 75) / 1000)") },
  { name: "counts records, not lines", breaks: "nest: rejects have the line where the record starts", edit: swap("src/csv.js", 'if (c === "\\n") line++;', 'if (c === "\\n" && !quoted) line++;') },
  { name: "events in file order", breaks: "sidecurtain: events in any order, across files", edit: swap(door, ".sort((a, b) => a.ms - b.ms)", "") },
  { name: "gives the fee back", breaks: "sidecurtain: discount, rounding, and a fee that is not given back", edit: swap(door, "net_pence: -paid", "net_pence: -(paid - FEE * order.tickets)") },
  { name: "UTC times", breaks: "sidecurtain: London time in summer", edit: swap("src/time.js", "Europe/London", "UTC") },
  { name: "uses repeated events", breaks: "sidecurtain: repeated events count once, bad ones are rejected once", edit: swap(door, " && !events.has(event.event)) events.set(event.event,", ") events.set(name + i,") },
  { name: "reads any file that looks close", breaks: "files that belong to nobody are ignored", edit: swap(nest, "csv$/", "csv/") },
  { name: "sorted by seller", breaks: "sales.csv has the agreed columns and order", edit: swap("src/index.js", "compare(a.sold_at, b.sold_at) || compare(a.seller, b.seller)", "compare(a.seller, b.seller) || compare(a.sold_at, b.sold_at)") },
  { name: "weeks start on Sunday", breaks: "report.csv is right to the penny", edit: swap("src/time.js", "(date.getUTCDay() + 6) % 7", "date.getUTCDay()") },
  { name: "shows in order of code", breaks: "report.csv is right to the penny", edit: swap("src/report.js", "b.total_pence - a.total_pence || ", "") },
  { name: "no test for one seller", breaks: "one module and one test file for each seller", edit: remove("test/nest.test.js") }
];
