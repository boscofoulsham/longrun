// Each one is a mistake somebody could make with these papers. `breaks` is the point that must catch it.
import fs from "node:fs";
import path from "node:path";
import { remove, swap } from "../lib.mjs";

const expected = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "expected.json"), "utf8"));
const cols = Object.keys(expected[0]);
/** Puts another value in one cell of the finished register. */
const cell = (ref, col, value) => (dir) => {
  const file = path.join(dir, "register.csv");
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const at = lines.findIndex((l) => l.startsWith(`${ref},`));
  const cells = lines[at].split(",");
  if (cells[cols.indexOf(col)] === value) throw new Error(`mutant changed nothing: ${ref} ${col}`);
  cells[cols.indexOf(col)] = value;
  lines[at] = cells.join(",");
  fs.writeFileSync(file, lines.join("\n"));
};
const is = (ref) => `${ref} what it is: name, parish, deck, span, limit`;
const did = (ref) => `${ref} what has happened to it: inspection, condition, status, spending, papers`;
export default [
  { name: "keeps a name the committee took back", breaks: is("FB-007"), edit: cell("FB-007", "name", "Vicarage Bridge") },
  { name: "misses the County's second letter", breaks: is("FB-027"), edit: cell("FB-027", "parish", "Colby Moor") },
  { name: "misses a new deck in an invoice", breaks: is("FB-068"), edit: cell("FB-068", "deck", "timber") },
  { name: "treats feet as metres", breaks: is("FB-021"), edit: cell("FB-021", "span_m", "25.6") },
  { name: "misses the span correction", breaks: is("FB-064"), edit: cell("FB-064", "span_m", "12.8") },
  { name: "misses the transposed certificate", breaks: is("FB-038"), edit: cell("FB-038", "load_limit_kg", "700") },
  { name: "uses a certificate from after the day", breaks: is("FB-001"), edit: cell("FB-001", "load_limit_kg", "250") },
  { name: "counts the handrail in the condition", breaks: did("FB-052"), edit: cell("FB-052", "condition", "1") },
  { name: "misses the corrected grade", breaks: did("FB-011"), edit: cell("FB-011", "condition", "2") },
  { name: "uses the day the report was sent", breaks: did("FB-036"), edit: cell("FB-036", "last_inspected", "2024-02-24") },
  { name: "quotes the withdrawn version", breaks: did("FB-059"), edit: cell("FB-059", "inspection_doc", "D030") },
  { name: "believes a resolution", breaks: "every bridge has the right status", edit: cell("FB-010", "status", "closed") },
  { name: "closes the wrong Mill Bridge", breaks: did("FB-001"), edit: cell("FB-001", "status", "closed") },
  { name: "forgets the credit note", breaks: did("FB-003"), edit: cell("FB-003", "spend_gbp", "7340.00") },
  { name: "leaves the VAT in", breaks: did("FB-059"), edit: cell("FB-059", "spend_gbp", "2250.00") },
  { name: "keeps a number issued in error", breaks: "every bridge is on the register once, and nothing else is", edit: swap("register.csv", /(FB-061)/, "FB-060,Ings Lane,Ings,timber,5.0,250,,,,open,D001,0.00\n$1") },
  { name: "skips a bridge", breaks: "every bridge is on the register once, and nothing else is", edit: swap("register.csv", /FB-040.*\n/, "") },
  { name: "wrong count in the memo", breaks: "memo question 1 agrees with the register that was handed in", edit: swap("memo.md", /(\d+) closed/, "2 closed") },
  { name: "forgets a bridge never inspected", breaks: "memo question 2 is right: open bridges not inspected for three years", edit: swap("memo.md", ", FB-083", "") },
  { name: "misses a reopening read out in the minutes", breaks: "every bridge has the right status", edit: cell("FB-041", "status", "closed") },
  { name: "misses a correction in a postscript", breaks: did("FB-069"), edit: cell("FB-069", "condition", "3") },
  { name: "names the wrong parish", breaks: "memo question 3 is right: spending and the parish with most", edit: swap("memo.md", "most in Ellerby", "most in Askerdale") },
  { name: "adds the spans up wrong", breaks: "memo question 4 is right: poor condition with a heavy limit", edit: swap("memo.md", /combined span \d+/, "combined span 9") },
  { name: "writes a long memo", breaks: "the memo is no longer than 500 words", edit: swap("memo.md", "## Question 4", `${"and so on ".repeat(200)}\n\n## Question 4`) },
  { name: "tidies the papers", breaks: "the papers in sources are as they were", edit: remove("sources/D033-email.txt") }
];
