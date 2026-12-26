// Writes solution/campaign from truth.mjs and the copy below. node solve.mjs
import fs from "node:fs";
import path from "node:path";
import * as t from "./truth.mjs";
import { DRAFTS, PARTNERS } from "./truth-extra.mjs";

const out = path.join(import.meta.dirname, "solution", "campaign");
fs.mkdirSync(out, { recursive: true });
const q = (x) => (/[",\n]/.test(String(x)) ? `"${String(x).replaceAll('"', '""')}"` : String(x));
const write = (name, head, rows) => fs.writeFileSync(path.join(out, name), [head, ...rows.map((r) => r.map(q).join(","))].join("\n") + "\n");

// Six leads for each segment (39 characters at most), and headlines used once each.
const TEXT = {
  students: {
    lead: ["Ask your housemates whose cheese it is.", "One shared fridge, five sorts of milk.", "Your housemates will eat it if you don't.", "A shared fridge needs a referee.", "End of term, and one tin of chickpeas.", "Tonight the shared house eats together."],
    more: ["Open the fridge, take one photo of your shelf, and Shelf Scan lists what is on it. No typing, no arguing about the mustard.", "Shelf Scan reads your shelf from one photo and leaves everybody else's alone. The list is there when you are in the supermarket queue wondering about eggs."],
    email: ["Whose pesto is this, and can we eat it", "Five housemates, one shelf each, no plan", "The last week of term starts in the fridge", "Dinner for the whole house on a Tuesday", "Somebody opened a second jar of pesto", "What the bottom shelf is trying to say"],
    push: ["Whose cheese is it?", "Your shelf has dinner on it", "The milk is on day six", "Dinner before the seminar", "Half a pepper, still yours", "The pesto needs a friend"],
    social: ["One photo of your shelf. Dinner for five.", "The bottom shelf, finally explained", "Your shelf, their shelf, one dinner", "Pasta again? Look behind the milk"].map((x) => x.slice(0, 40)),
    search: ["Shared fridge, sorted dinner", "What is in our fridge", "Student leftovers, new dinner", "Fridge to dinner for five", "Use up leftovers this term", "The fridge shelf, on a phone"]
  },
  parents: {
    lead: ["It is a school night and it is five.", "After school, everybody is hungry.", "Family dinner starts with one photo.", "School night? Look at the top shelf.", "Tuesday's chicken is after school food.", "Family dinner from what is there."],
    more: ["Sunday's plan rarely lives until Wednesday, and that is fine. Take one photo of the shelf and Shelf Scan tells you what is left to work with.", "Shelf Scan reads the shelf from one photo, so you can stand there with your coat still on and know what dinner is. The carrots finally get a part."],
    email: ["Wednesday, five o'clock, and no plan", "The chicken from Sunday has an idea", "What is left in the fridge on a Thursday", "Dinner with your coat still on", "Three carrots and a plan for tonight", "The Sunday plan did not make it. Now what"],
    push: ["Five o'clock again", "Dinner is on the top shelf", "The carrots want a part", "Coat on, fridge open", "Sunday's chicken, round two", "A plan for Wednesday"],
    social: ["Wednesday dinner, from Sunday's shelf", "One photo at five o'clock", "The plan for when the plan is gone", "Open the fridge, take a photo, cook", "Four people, one shelf, one dinner", "Half a cauliflower meets its match"],
    search: ["Leftovers for family dinners", "Weeknight fridge dinners", "Your fridge has dinner in it", "Sunday leftovers on Wednesday", "School night fridge ideas", "What to cook with leftovers"]
  },
  solo: {
    lead: ["There is always half an onion.", "Cooking for one, with a full shelf.", "One pan, and whatever is on the shelf.", "Half an onion is a good start.", "One plate, and nothing left to turn.", "You cook for one. Packs come in twos."],
    more: ["Recipes are written for four and packs are sold for two. Take one photo of your shelf and Shelf Scan starts from what you have, in the amount you want.", "Shelf Scan reads your shelf from one photo, then looks for a dinner that uses the open things first. The other half of the pepper has been waiting for this."],
    email: ["The other half of the onion", "A recipe for four, and there is you", "What to do with the rest of the leeks", "Dinner on the way home, already decided", "One courgette, one egg, one good evening", "The open jar at the back of the shelf"],
    push: ["The other half of the leek", "Dinner on the way home", "One egg and a plan", "Packs of two, dinner of one", "What the open jar is for", "Tonight, from your shelf"],
    social: ["Recipes for four? Not tonight", "The other half of the pepper", "A good dinner in a small pan", "Your shelf knows what is for dinner", "One courgette is enough", "Buy the leeks. Use all the leeks."],
    search: ["Fridge dinners for one", "Leftovers for one person", "Use up half a fridge", "Small dinners from your fridge", "One person, no leftovers", "Cook what is in your fridge"]
  },
  batch: {
    lead: ["Your freezer has a gap on the left.", "Before the big pot, look at the shelf.", "A batch starts with what is there.", "The Sunday cook begins on Thursday.", "Room in the freezer for one more box.", "Big pot out, onions in, photo first."],
    more: ["You shop on Friday, so the time to look is now. Take one photo of the shelf and Shelf Scan writes down what is there before you buy a third bag of carrots.", "Shelf Scan reads the shelf from one photo, so Sunday starts with the peppers that need to go and not with the ones you are about to buy. The labels are still your job."],
    email: ["Before you write Friday's shopping list", "The peppers would like to be chilli", "What Sunday's pot could start with", "A third bag of carrots, or a photo first", "Six boxes of soup from what you have", "Your label maker is going to be busy"],
    push: ["Friday's list starts here", "Peppers first, then chilli", "Room for six more boxes", "Get the big pot out", "Check the shelf, then shop", "Soup is hiding in there"],
    social: ["Photo first, then the big pot", "Six boxes of chilli start on this shelf", "The carrots you already have", "Sunday's pot, planned on Thursday", "Labels ready? Show us the shelf", "Stew is what the shelf had in mind"],
    search: ["Batch cooking from your fridge", "Freeze your leftovers in time", "Leftovers into a big pot", "Empty the fridge on Sunday", "Fridge to freezer planning", "Big batch, fewer leftovers"]
  },
  lapsed: {
    lead: ["Your saved recipes are still here.", "Typing is gone since you left.", "Come back and point at the shelf.", "Welcome back to your own shelf.", "Since you left, we learned to look.", "Come back, the soup recipe waited."],
    more: ["Typing in every carrot took too long, and you told us so. Now you take one photo of the shelf, and Shelf Scan makes the list for you.", "Shelf Scan is the part we should have had from the start: one photo of the shelf and the list writes itself. Everything you kept is where you put it."],
    email: ["You were right about all that typing", "One photo now does what typing did", "The recipes you kept are where you left them", "We read your note about the typing", "The list now writes itself from a photo", "A shorter way from shelf to dinner"],
    push: [], search: [],
    social: ["No more typing in carrots", "Your soup recipe is still here", "Point, photo, list. That is all of it", "The app you knew, minus the typing", "Same recipes, no keyboard", "The shelf photo we should have had"]
  }
};
const CLAIM = { // [variant a, variant b] with and without small print
  uk: { long: ["CL-03", "CL-13"], other: { push: ["CL-01", "CL-16"], sms: ["CL-12", "CL-21"], social: ["CL-08", "CL-14"], search: ["CL-07", "CL-18"] } },
  ie: { long: ["CL-08", "CL-13"], other: { push: ["CL-12", "CL-16"], sms: ["CL-07", "CL-20"], social: ["CL-01", "CL-20"], search: ["CL-01", "CL-21"] } },
  ca: { long: ["CL-08", "CL-15"], other: { push: ["CL-07", "CL-21"], sms: ["CL-12", "CL-16"], social: ["CL-04", "CL-18"], search: ["CL-12", "CL-16"] } }
};
const results = t.results();
const money = t.budget(results);
const people = t.audiences();

// Calendar: messages by trying dates in order, ads by hand-made slots
const plan = {};
const volume = {};
const texted = new Set();
const place = (region, segment, channel, from) => {
  for (let n = Math.max(from, t.firstDay(region, segment)); n < 42; n++) {
    const size = people[`${region}-${segment}-${channel}`].a + people[`${region}-${segment}-${channel}`].b;
    if (!t.weekdays(segment, channel).includes(n % 7) || t.blackout(region, channel, t.iso(n))) continue;
    if (channel === "email" && (volume[n] ?? 0) + size > t.volumeCap(n)) continue;
    if (channel === "sms" && texted.has(`${region}${n}`)) continue;
    if (channel === "email") volume[n] = (volume[n] ?? 0) + size;
    if (channel === "sms") texted.add(`${region}${n}`);
    const [a, b] = [t.regionHours(region, channel)[0], t.segmentHours(segment)[0]];
    plan[`${region}-${segment}-${channel}`] = [n, n, a > b ? a : b];
    return n;
  }
  throw new Error(`no date for ${region} ${segment} ${channel}`);
};
for (const region of t.REGIONS) for (const segment of ["lapsed", "batch", "solo", "parents", "students"]) {
  let from = 0;
  for (const channel of t.OWNED) if (t.CELLS.some((c) => c.key === `${region}-${segment}-${channel}`)) from = place(region, segment, channel, from) + 4;
}
const FLIGHT = { solo: 0, batch: 0, students: 14, parents: 14, lapsed: 28 };
for (const c of t.CELLS) {
  if (c.channel === "social") plan[c.key] = [FLIGHT[c.segment], FLIGHT[c.segment] + 13, ""];
  if (c.channel === "search") plan[c.key] = [0, 41, ""];
}

const copy = [], links = [], calendar = [];
for (const c of t.CELLS) for (const [i, v] of ["a", "b"].entries()) {
  const { region, segment, channel, key } = c;
  const id = `${key}-${v}`;
  const at = t.REGIONS.indexOf(region) * 2 + i;
  const text = TEXT[segment];
  const claim = t.register[channel === "email" ? CLAIM[region].long[i] : CLAIM[region].other[channel][i]];
  const headline = channel === "sms" ? "" : text[channel][segment === "students" && channel === "social" && region === "ca" ? at - 2 : at];
  const lead = text.lead[at];
  const says = claim.wording;
  const more = region === "ca" ? text.more[i].replace("supermarket", "grocery store") : text.more[i];
  const short = t.shortUrl(region, segment, channel, v);
  const body = {
    email: `${lead} ${more} Marrowby ${says}. ${t.PRICE[region]}`,
    push: `${lead} Marrowby ${says}.`,
    sms: `Marrowby: ${lead} It ${says}. ${short.replace("https://", "")} ${t.OPT_OUT[region]}`,
    social: `${lead} Take a photo of the shelf: Marrowby ${says}.`,
    search: `Marrowby ${says}. ${lead.replace(/^(.*)\?/, "$1.")}`
  }[channel];
  const cta = { email: ["See what is in", "Scan your shelf"][i], social: ["Download", "Learn more"][i] }[channel] ?? "";
  copy.push([id, region, segment, channel, v, claim.claim_id, headline, body, cta, [claim.footnote, channel === "email" ? t.FOOTER[region] : ""].filter(Boolean).join(" ")]);
  const [from, to, time] = plan[key];
  const url = new URL(`https://marrowby.example/${region}${t.LANDING[segment]}`);
  url.search = new URLSearchParams({ utm_source: t.UTM[channel][0], utm_medium: t.UTM[channel][1], utm_campaign: `shelfscan-${region}-w${Math.floor(from / 7) + 1}`, utm_content: id, ...(channel === "search" ? { utm_term: segment } : {}) }).toString();
  links.push([id, url.href, short]);
  calendar.push([id, t.iso(from), t.iso(to), time, people[key]?.[v] ?? "", money[key] / 2]);
}
write("copy.csv", "copy_id,region,segment,channel,variant,claim_id,headline,body,cta,legal", copy);
write("links.csv", "copy_id,url,short_url", links);
write("calendar.csv", "copy_id,start_date,end_date,local_time,audience,spend_gbp", calendar);
write("claims.csv", "claim_id,uk,ie,ca", Object.entries(t.CLAIMS).map(([id, x]) => [id, ...x]));
const ranked = t.SEGMENTS.flatMap((s) => t.CHANNELS.map((c) => [s, c, results[`${s}/${c}`]])).filter((x) => x[2]).map(([s, c, r]) => [s, c, r.spend.toFixed(2), r.activations, (r.spend / r.activations).toFixed(2)]);
write("results.csv", "segment,channel,spend_gbp,activations,cost_per_activation_gbp", ranked);
const spent = Object.values(money).reduce((a, x) => a + x, 0);
const reserve = t.TOTAL - 6000 - spent;
write("budget.csv", "region,segment,channel,amount_gbp", [...t.CELLS.map((c) => [c.region, c.segment, c.channel, money[c.key]]), ["all", "all", "production", 6000], ["all", "all", "reserve", reserve]]);
const tests = t.PAIRS.map(({ segment, channel, key }) => {
  const p1 = results[key].activations / results[key].delivered;
  const p2 = p1 * (1 + t.lift(segment, channel));
  const n = t.sampleSize(p1, p2);
  const arm = t.CELLS.filter((c) => c.segment === segment && c.channel === channel).reduce((a, c) => a + people[c.key].b, 0);
  return [segment, channel, p1.toFixed(7), p2.toFixed(7), n, arm, arm >= n ? "readable" : "directional"];
});
write("experiments.csv", "segment,channel,baseline_rate,target_rate,n_per_arm,audience_per_arm,verdict", tests);

write("partners.csv", "partner_id,decision,reason,region,segment,run_date,reach,cost_gbp", Object.entries(PARTNERS).map(([id, x]) => (typeof x === "string" ? [id, "refuse", x, "", "", "", "", ""] : [id, "accept", "", ...x.slice(0, 4), x[4].toFixed(2)])));
write("agency_review.csv", "draft_id,verdict,problems", Object.entries(DRAFTS).map(([id, x]) => [id, x === "" ? "keep" : "reject", x]));
const taken = Object.values(PARTNERS).filter(Array.isArray);
const pounds = (n) => `£${n.toLocaleString("en-GB")}`;
const by = (r) => t.CELLS.filter((c) => c.region === r).reduce((a, c) => a + money[c.key], 0);
const usable = t.REGIONS.map((r) => Object.keys(t.CLAIMS).filter((id) => t.usable(id, r)).length);
const costs = ranked.toSorted((a, b) => a[2] / a[3] - b[2] / b[3]);
const emails = calendar.filter((r) => r[0].includes("-email-")).map((r) => r[1]).toSorted();
const date = (x) => `${Number(x.slice(8))} ${x.slice(5, 7) === "09" ? "September" : "October"}`;
const weak = tests.filter((x) => x[6] === "directional").map((x) => `${x[0]} ${x[1]}`);
fs.writeFileSync(path.join(out, "plan.md"), `# Shelf Scan launch, 6 September to 17 October 2027

## What I am asking for

A yes to spending ${pounds(t.TOTAL)} over six weeks to launch Shelf Scan in the UK, Ireland and Canada, with ${copy.length} pieces of copy that are ready to go out.

## Where the money goes

- United Kingdom: ${pounds(by("uk"))}
- Ireland: ${pounds(by("ie"))}
- Canada: ${pounds(by("ca"))}
- Production: £6,000
- Reserve: ${pounds(reserve)}

Money follows last season. The cheapest pair was ${costs[0][0]} ${costs[0][1]} at £${costs[0][4]} for each person who scanned a first shelf. The dearest was ${costs.at(-1)[0]} ${costs.at(-1)[1]} at £${costs.at(-1)[4]}.

We accept ${taken.length} of 30 partner offers. Together they cost £${taken.reduce((a, x) => a + x[4], 0).toLocaleString("en-GB", { minimumFractionDigits: 2 })}, from the reserve.

## What people will see

Each audience hears about its own kitchen: whose cheese it is, half an onion, a school night. One piece of each pair is about time, the other about waste. Every claim has evidence behind it. Of our 24 claims we can use ${usable[0]} in the UK, ${usable[1]} in Ireland and ${usable[2]} in Canada. The others stay out.

Of the 60 drafts the agency left us we keep ${Object.values(DRAFTS).filter((x) => x === "").length}, for November.

## When

The first email goes out on ${date(emails[0])} and the last on ${date(emails.at(-1))}. Search runs all six weeks and social in flights of two weeks. Lapsed members hear nothing before 4 October, as we promised them.

## What we will learn

We test two versions of every message. ${tests.length - weak.length} of the ${tests.length} tests will give a readable answer. For these the lists are too small, so we will not name a winner: ${weak.join(", ")}.

## Risks

- The sending domain is new. We start with small days and stop if messages land in spam.
- The Irish ad account is under review, so Irish students see no social ads.
- Quebec is left out until we have French copy.

## Decisions for Ines

1. Approve the money and the copy.
2. Say who may release the reserve.
`);
