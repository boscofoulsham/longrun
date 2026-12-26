// Mistakes that a hurried writer makes. `breaks` is the point that must catch it.
import { both, swap } from "../lib.mjs";

const p = "paper.md";
export default [
  { name: "price before the correction", breaks: "option B uses the corrected price", edit: both(swap(p, "£21,300", "£18,500"), swap(p, "£30,800", "£28,000")) },
  { name: "mentions the old price", breaks: "does not repeat figures that were corrected", edit: swap(p, "**B** includes fitting and the electrical work.", "**B** was first quoted at £18,500.") },
  { name: "twelve payments", breaks: "option C counts thirteen payments a year", edit: both(swap(p, "£6,550", "£6,100"), swap(p, "£33,350", "£31,100")) },
  { name: "recommends B", breaks: "does not claim a recommendation or a decision", edit: swap(p, "No recommendation yet.", "The meeting recommended option B.") },
  { name: "lists B as agreed", breaks: "does not claim a recommendation or a decision", edit: swap(p, "- We buy two", "- We go ahead with the new unit.\n- We buy two") },
  { name: "treats the grant as won", breaks: "open question: the grant is not certain", edit: swap(p, "- Will the county food fund give us the £8,000? Owner: fundraiser. By: 20 November 2026.\n", "") },
  { name: "old date for the landlord", breaks: "open question: the landlord, with the later date", edit: swap(p, "facilities lead. By: 6 November", "facilities lead. By: 30 October") },
  { name: "gives the alarm to somebody", breaks: "open question: nobody answers the alarm", edit: swap(p, "Owner: nobody yet.", "Owner: volunteer coordinator. By: 17 November 2026.") },
  { name: "counts August as zero waste", breaks: "waste figures come from the data, without August", edit: both(swap(p, "14.0 tonnes", "17.0 tonnes"), swap(p, "15%", "12%")) },
  { name: "repeats the guess", breaks: "waste figures come from the data, without August", edit: swap(p, "That is 15% of what came in.", "That is about a quarter of what came in.") },
  { name: "names a person", breaks: "names nobody, and leaves out the rumour", edit: swap(p, "The engineer expects", "Ilse says the engineer expects") },
  { name: "invents a cost", breaks: "no amounts from nowhere", edit: swap(p, "The panels are guaranteed", "Removing the old store costs £1,250. The panels are guaranteed") },
  { name: "too short", breaks: "is 450 to 700 words without the table", edit: swap(p, /## Risks[\s\S]*?(?=## What)/, "## Risks\n\nSome.\n\n") },
  { name: "wrong order", breaks: "has a title and the seven headings in order", edit: both(swap(p, "## Risks", "## X"), swap(p, "## Recommendation", "## Risks"), swap(p, "## X", "## Recommendation")) },
  { name: "money with pence", breaks: "money, dates, percentages and words follow the style", edit: swap(p, "up to £120.", "up to £120.00.") }
];
