import { byName, fullName, planOn } from "./members.js";
import { cancelledInTime, extraHours, firingPence, roundPence } from "./pricing.js";
import { addDays, londonDay, workingDay } from "./time.js";

/** VAT was worked out line by line until this month (docs/decisions.md, 2026-01-19). */
const VAT_ON_TOTAL_FROM = "2026-02";

const byStart = (a, b) => Date.parse(a.start) - Date.parse(b.start) || (a.id < b.id ? -1 : 1);
const planFor = (member, firing) => planOn(member, londonDay(firing.start));
const unfinished = (firing) => !firing.end && !firing.cancelledAt && !firing.fault;

/** The one free firing a member gets, whenever it was. */
function freeFiring(member, firings) {
  return firings.filter((f) => f.member === member.id && f.end && !f.cancelledAt && !f.fault && planFor(member, f) === "trial").sort(byStart)[0];
}

function describe(firing, free) {
  const shelves = firing.shelves === 1 ? "1 shelf" : `${firing.shelves} shelves`;
  const base = `${firing.type[0].toUpperCase()}${firing.type.slice(1)}, ${shelves}`;
  if (firing.cancelledAt) return `${base} (late cancellation)`;
  if (free) return `${base} (first firing free)`;
  const extra = extraHours(firing);
  return extra > 0 ? `${base}, ${extra} extra ${extra === 1 ? "hour" : "hours"}` : base;
}

/** Everything `kiln invoice` prints: the invoices, and the firings that are still in the kiln. */
export function monthlyInvoices({ members, firings, holidays }, month, onlyMember = null) {
  const wanted = firings.filter((f) => londonDay(f.start).startsWith(month) && (onlyMember === null || f.member === onlyMember)).sort(byStart);
  const issued = workingDay(addDays(`${month}-28`, 7).slice(0, 7) + "-01", holidays);
  const due = workingDay(addDays(issued, 14), holidays);
  const invoices = [];
  for (const member of members.toSorted(byName)) {
    const free = freeFiring(member, firings);
    const lines = wanted
      .filter((f) => f.member === member.id && !f.fault && !unfinished(f) && !(f.cancelledAt && cancelledInTime(f)))
      .map((f) => ({
        firing: f.id,
        date: londonDay(f.start),
        description: describe(f, f === free),
        pence: f === free ? 0 : firingPence(f, planFor(member, f))
      }));
    const net = lines.reduce((sum, line) => sum + line.pence, 0);
    if (net === 0) continue;
    const vat = month >= VAT_ON_TOTAL_FROM ? roundPence(net, 5) : lines.reduce((sum, line) => sum + roundPence(line.pence, 5), 0);
    const number = `INV-${month.replace("-", "")}-${member.id.slice(2)}`;
    invoices.push({ number, member: member.id, name: fullName(member), issued, due, lines, net, vat, total: net + vat });
  }
  const left = wanted.filter(unfinished).map((f) => f.id).sort();
  return { invoices, unfinished: left };
}
