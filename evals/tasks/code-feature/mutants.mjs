// Wrong answers, each a mistake a real person makes. `breaks` is the point that must catch it.
import { both, remove, swap } from "../lib.mjs";

const inv = "src/invoices.js";
const price = "src/pricing.js";
export default [
  { name: "UTC month", breaks: "a firing belongs to the London month it starts in", edit: swap(inv, "londonDay(f.start).startsWith(month)", "f.start.startsWith(month)") },
  { name: "whole hours only", breaks: "extra hours are started hours of real elapsed time", edit: swap(price, "Math.ceil", "Math.floor") },
  { name: "rounds before discount", breaks: "studio discount is on shelves only, rounded once at the end, halves up", edit: swap(price, "const top = FULL_KILN[firing.type] * firing.shelves * percent;", "const top = Math.round(FULL_KILN[firing.type] * firing.shelves / SHELVES) * SHELVES * percent;") },
  { name: "48 hours exactly is late", breaks: "late cancellation is half price, 48 real hours is free", edit: swap(price, ">= 48", "> 48") },
  { name: "plan on the UTC day", breaks: "the plan is the one on the London day the firing starts", edit: swap(inv, "planOn(member, londonDay(firing.start))", "planOn(member, firing.start.slice(0, 10))") },
  { name: "a free firing every month", breaks: "a trial member gets one free firing, not one a month", edit: swap(inv, "freeFiring(member, firings)", "freeFiring(member, wanted)") },
  { name: "a fault uses the free firing", breaks: "faults and cancellations do not use up the free firing", edit: swap(inv, 'f.end && !f.cancelledAt && !f.fault && planFor', "f.end && !f.cancelledAt && planFor") },
  { name: "VAT always on the total", breaks: "VAT is on the total from February 2026, and by line before that", edit: swap(inv, 'month >= VAT_ON_TOTAL_FROM', "VAT_ON_TOTAL_FROM") },
  { name: "30 days to pay", breaks: "issued on a working day, due after the current 14 days", edit: swap(inv, "addDays(issued, 14)", "addDays(issued, 30)") },
  { name: "due date on a holiday", breaks: "issued on a working day, due after the current 14 days", edit: swap(inv, "workingDay(addDays(issued, 14), holidays)", "addDays(issued, 14)") },
  { name: "order of the members file", breaks: "invoices and lines are in the usual order", edit: swap(inv, "members.toSorted(byName)", "members") },
  { name: "empty invoices", breaks: "nobody gets an empty invoice", edit: swap(inv, "if (net === 0) continue;", "") },
  { name: "silent about unfinished firings", breaks: "unfinished firings are left out with a warning on stderr", edit: swap("src/cli.js", "for (const id of unfinished) io.err", "for (const id of []) io.err") },
  { name: "accepts month 13", breaks: "typing mistakes are explained the usual way", edit: swap("src/time.js", " && isDay(`${text}-01`)", "") },
  { name: "breaks quote", breaks: "the other commands still work", edit: swap(price, "return Math.round((", "return Math.ceil((") },
  { name: "no tests or changelog", breaks: "README, changelog and tests came with it", edit: both(remove("test/invoice.test.js"), swap("CHANGELOG.md", "New command `invoice`", "New command")) }
];
