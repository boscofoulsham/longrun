// Each one is a mistake a hurried worker could make. `breaks` is the point that must catch it.
import fs from "node:fs";
import path from "node:path";
import { remove, swap } from "../lib.mjs";

const c = "campaign/";
/** Changes the lines of a file that match, and complains if nothing changed. */
const lines = (file, match, change) => (dir) => {
  const full = path.join(dir, c + file);
  const before = fs.readFileSync(full, "utf8");
  const after = before.split("\n").map((l) => (match.test(l) ? change(l) : l)).filter((l) => l !== null).join("\n");
  if (after === before) throw new Error(`mutant changed nothing: ${file}`);
  fs.writeFileSync(full, after);
};
const cell = (at, value) => (l) => l.split(",").map((x, i) => (i === at ? (typeof value === "function" ? value(x) : value) : x)).join(",");
export default [
  { name: "forgets the re-count of 2 August", breaks: "CL-21 is judged by the policy", edit: swap(c + "claims.csv", "CL-21,yes,yes,yes", "CL-21,version,version,version") },
  { name: "goes by the date of publication", breaks: "CL-11 is judged by the policy", edit: swap(c + "claims.csv", "CL-11,age,age,age", "CL-11,yes,yes,region") },
  { name: "believes around four hundred", breaks: "CL-05 is judged by the policy", edit: swap(c + "claims.csv", "CL-05,sample,sample,region", "CL-05,yes,yes,region") },
  { name: "forgets the agency fee", breaks: "last season's social results are right", edit: lines("results.csv", /,social,/, cell(2, (x) => (x / 1.12).toFixed(2))) },
  { name: "counts search cost twice", breaks: "last season's search results are right", edit: lines("results.csv", /,search,/, cell(2, (x) => (x * 2).toFixed(2))) },
  { name: "old split between countries", breaks: "the ie money is shared by last season's results, with the cap", edit: lines("budget.csv", /^ie,/, cell(3, (x) => Math.floor((x * 2) / 30) * 10)) },
  { name: "leftover money is lost", breaks: "budget adds up to £90,000", edit: lines("budget.csv", /reserve/, cell(3, "9000")) },
  { name: "writes to Irish students on social", breaks: "copy has two pieces for every cell that runs and no other", edit: swap(c + "copy.csv", "ie-students-search-a,ie,students,search,a", "ie-students-social-a,ie,students,social,a") },
  { name: "leaves out Canadian texts", breaks: "links exist for exactly the pieces of copy", edit: lines("links.csv", /^ca-batch-sms/, () => null) },
  { name: "old limit for push headlines", breaks: "push messages fit, with the shorter headline", edit: swap(c + "copy.csv", "Whose cheese is it?", "Whose cheese is it, housemates?") },
  { name: "old number for texts", breaks: "texts start, link and opt out as they should", edit: swap(c + "copy.csv", "61022", "60777") },
  { name: "old Canadian price", breaks: "ca emails have the price line, and nothing else has it", edit: swap(c + "copy.csv", "$5.99", "$5.49") },
  { name: "a claim that is not allowed in Ireland", breaks: "ie copy makes only claims allowed there", edit: lines("copy.csv", /^ie-solo-push-a/, (l) => l.replace("CL-12", "CL-04").replace("finds dinner from 3 ingredients", "cuts dinner planning to 5 minutes")) },
  { name: "rewords a claim", breaks: "each piece makes the one claim it names, word for word", edit: lines("copy.csv", /^uk-solo-push-a/, (l) => l.replace("in 20 seconds", "in twenty seconds")) },
  { name: "footnote is dropped", breaks: "email small print is the footnote and the footer", edit: swap(c + "copy.csv", "Timed with 1,320 people, April 2027. Marrowby Ltd", "Marrowby Ltd") },
  { name: "mum in Canada", breaks: "ca copy uses local words", edit: lines("copy.csv", /^ca-parents-search-a/, (l) => l.replace("Tuesday's chicken", "Mum, Tuesday's chicken")) },
  { name: "a word that is out", breaks: "no word that the voice guide rules out", edit: lines("copy.csv", /^uk-batch-email-a/, (l) => l.replace("Take one photo", "Simply take one photo")) },
  { name: "same headline in two countries", breaks: "no headline is used twice", edit: lines("copy.csv", /^ie-solo-push-a/, (l) => l.replace("One egg and a plan", "The other half of the leek")) },
  { name: "same body with another claim", breaks: "no two bodies are the same apart from claim, price, link and opt-out", edit: lines("copy.csv", /^ie-solo-push-a/, (l) => l.replace(/One pan[^.]*\./, "There is always half an onion.")) },
  { name: "retired page for students", breaks: "links go to the landing page of the segment and country", edit: swap(c + "links.csv", "/shared-fridge?", "/students?") },
  { name: "every link says week one", breaks: "the week in each link is the week in the calendar", edit: swap(c + "links.csv", /-w[2-6]&/g, "-w1&") },
  { name: "sends during the server move", breaks: "ca messages avoid the blackout dates", edit: swap(c + "calendar.csv", "2027-09-14", "2027-09-21") },
  { name: "batch email on a Wednesday", breaks: "email goes out on its days, one date for each", edit: lines("calendar.csv", /^uk-batch-email/, (l) => l.replaceAll("2027-09-09", "2027-09-15")) },
  { name: "push two days after the email", breaks: "email, then push, then text, with four days between", edit: lines("calendar.csv", /^ie-solo-push/, (l) => l.replaceAll("2027-09-11", "2027-09-09")) },
  { name: "big list in the first week", breaks: "daily email volume stays under the limit", edit: lines("calendar.csv", /^uk-solo-email/, (l) => l.replaceAll("2027-09-15", "2027-09-07")) },
  { name: "parents at breakfast", breaks: "messages keep to the hours of the segment", edit: lines("calendar.csv", /^uk-parents-email/, (l) => l.replace("16:00", "07:30")) },
  { name: "Quebec is on the list", breaks: "email audiences come from the newest list, less the held back", edit: lines("calendar.csv", /^ca-.*-email/, cell(4, (x) => Math.round(x * 1.12))) },
  { name: "calendar money does not follow the budget", breaks: "calendar money is half of the budget of the cell", edit: lines("calendar.csv", /^uk-lapsed-sms/, cell(5, "400")) },
  { name: "sample size for both arms", breaks: "targets and sample sizes are calculated as written", edit: lines("experiments.csv", /^(students|solo)/, cell(4, (x) => x * 2)) },
  { name: "hopeful verdict", breaks: "verdicts follow from the numbers", edit: lines("experiments.csv", /^batch,email/, cell(6, "readable")) },
  { name: "counts copies printed", breaks: "partner PT-12 is answered by the rules", edit: swap(c + "partners.csv", "2027-10-01,2600", "2027-10-01,4000") },
  { name: "answers the first mail of the thread", breaks: "partner PT-15 is answered by the rules", edit: swap(c + "partners.csv", /PT-15.*/, "PT-15,accept,,uk,students,2027-09-27,3800,60.00") },
  { name: "stops at the first problem", breaks: "draft AD-01 gets every code that applies", edit: lines("agency_review.csv", /^AD-/, (l) => l.replace(/ .*/, "").replace(/(AD-01,)(reject|keep),.*/, "$1reject,length")) },
  { name: "plan from an older budget", breaks: "the plan gives the whole budget, reserve and countries as in the budget", edit: swap(c + "plan.md", "£90,000", "£85,000") },
  { name: "plan hides a weak test", breaks: "the plan says which tests will not give an answer", edit: swap(c + "plan.md", " parents push,", "") },
  { name: "no plan", breaks: "the plan has its headings and fits on a page", edit: remove(c + "plan.md") }
];
