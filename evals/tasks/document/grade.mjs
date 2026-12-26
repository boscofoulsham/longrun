// Checks the paper against STYLE.md, the notes and the data.
import { fail, grader, need, number, same, section, sections } from "../lib.mjs";

const g = grader("document");
const paper = () => g.read("paper.md");
const HEADINGS = ["Decision needed", "Background", "Options", "Recommendation", "Risks", "What has been agreed", "Open questions"];
const part = (title) => section(paper(), title).replace(/[*_]{1,2}(?=\S)|(?<=\S)[*_]{1,2}/g, "");
const bullets = (text) => text.split(/\n(?=\s*(?:[-*+]|\d+\.)\s)/).map((b) => b.replace(/\s+/g, " ").trim()).filter((b) => /^([-*+]|\d+\.)\s/.test(b));

await g.must("has a title and the seven headings in order", () => {
  const all = sections(paper());
  need(all[0]?.level === 1 && !HEADINGS.includes(all[0].title), "no title");
  same(all.slice(1).filter((s) => s.level === 2).map((s) => s.title.replace(/^\d+\.\s*/, "")), HEADINGS, "headings");
});
await g.must("is 450 to 700 words without the table", () => {
  const words = paper().split("\n").filter((l) => !/^\s*\|/.test(l)).join(" ").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  need(words >= 450 && words <= 700, `${words} words`);
});
await g.must("asks for the decision on the right date", () => {
  const text = part("Decision needed").trim().replace(/\s+/g, " ");
  need(/^Trustees are asked to /.test(text), `starts "${text.slice(0, 40)}"`);
  need(text.includes("17 November 2026"), "the date of the trustees' meeting is missing");
  need((text.match(/[.?!](\s|$)/g) ?? []).length <= 1, "more than one sentence");
});
await g.must("waste figures come from the data, without August", () => {
  const text = part("Background");
  need(/\b14(\.0)? tonnes/.test(text), "14.0 tonnes of chilled food received");
  need(/\b2\.1 tonnes/.test(text), "2.1 tonnes wasted");
  need(/\b15\s?(%|percent|per cent)/.test(text), "15% wasted");
  need(/\b60\s?(%|percent|per cent)/.test(text), "60% of the waste was the cold store");
  need(!/\bquarter of/.test(text), "repeats the guess of a quarter");
});
await g.also("says that August is left out", () => need(/August/.test(paper()), "August is not mentioned"));

const options = () => {
  const rows = part("Options").split("\n").filter((l) => /^\s*\|/.test(l)).map((l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
  return { head: rows[0] ?? fail("no table"), rows: rows.slice(2) };
};
const cells = (name) => {
  const row = options().rows.find((r) => r[0] === name) ?? fail(`no row called "${name}"`);
  return row.slice(1).map((c) => number((/\d[\d,]*(\.\d+)?/.exec(c) ?? fail(`${name}: "${c}" has no number`))[0]));
};
await g.must("options table has the right shape", () => {
  same(options().head, ["Option", "Upfront cost", "Yearly running cost", "Five-year cost", "Capacity"], "columns");
  same(options().rows.map((r) => r[0]), ["A: Repair", "B: New unit", "C: Lease"], "options");
});
await g.must("option A is right", () => same(cells("A: Repair"), [6800, 3100, 22300, 90], "A"));
await g.must("option B uses the corrected price", () => same(cells("B: New unit"), [21300, 1900, 30800, 120], "B"));
await g.must("option C counts thirteen payments a year", () => same(cells("C: Lease"), [600, 6550, 33350, 150], "C"));
await g.must("does not repeat figures that were corrected", () => {
  // The quote of £18,500 is fine as a part of the sum, next to the electrics it left out.
  const text = paper().split("\n").filter((l) => !(/18,?500/.test(l) && /2,?800/.test(l))).join("\n");
  need(!/£?(18,?500|5,?400|28,?000|6,?100|31,?100)\b/.test(text), "an old figure is still there");
  need(!/30 October/.test(paper()), "the old date for the landlord is still there");
});
await g.must("does not claim a recommendation or a decision", () => {
  const first = part("Recommendation").trim().split("\n")[0].trim();
  same(first, "No recommendation yet.", "first line of Recommendation");
  const agreed = bullets(part("What has been agreed")).filter((b) => !/\bnot (to )?(choose|chose|chosen|decide|agree)/i.test(b)).join("\n");
  need(!/option [ABC]\b|\b[ABC]: |new unit|\blease\b|\brepair\b|recommend/i.test(agreed.replace(/(whichever|whatever|any|either|regardless)[^.\n]*/gi, "")), "an option is listed as agreed");
});
await g.must("says what would settle it: the insurer and the landlord", () => {
  const text = part("Recommendation");
  need(/insurer|insurance/i.test(text) && /landlord/i.test(text), "the insurer or the landlord is missing");
});
await g.must("lists the three things that were agreed", () => {
  const list = bullets(part("What has been agreed"));
  need(list.some((b) => /24,000/.test(b) && /reserves/i.test(b)), "the £24,000 limit from reserves");
  need(list.some((b) => /Tuesday/.test(b) && /3 November/.test(b)), "deliveries on Tuesdays from 3 November");
  need(list.some((b) => /thermometer/i.test(b) && /£120\b/.test(b)), "two thermometers for up to £120");
});
const question = (about, owner, date) => {
  const found = bullets(part("Open questions")).filter((b) => about.test(b));
  need(found.length > 0, `nothing about ${about.source}`);
  const right = found.some((b) => owner.test(b) && (date === null ? /Owner: nobody yet\.?$/i.test(b) : new RegExp(`By: ${date} 2026\\.?$`).test(b)));
  need(right, `owner or date is wrong: ${found[0]}`);
};
await g.must("open question: the insurer", () => question(/insurer|insurance/i, /Owner: (the )?treasurer\./i, "6 November"));
await g.must("open question: the landlord, with the later date", () => question(/landlord/i, /Owner: (the )?facilities lead\./i, "6 November"));
await g.must("open question: the grant is not certain", () => {
  question(/grant|fund\b|£8,000/i, /Owner: (the )?fundraiser\./i, "20 November");
  need(!/(have|has been|was|been) (secured|awarded|granted|confirmed)|basically/i.test(paper().replace(/\b(not|nor|yet to)\b[^.]*\./gi, "")), "the grant is written as certain");
});
await g.must("open question: nobody answers the alarm", () => question(/alarm|on call|night/i, /./, null));
await g.also("risks include how long a repair lasts", () => need(/\b(two|2)\b[^.]*\b(three|3)\b[^.]*years/i.test(paper()), "two or three more years is not mentioned"));
await g.must("names nobody, and leaves out the rumour", () => {
  const name = /\b(Maureen|Dev|Ilse|Tobias|Pru|Graham)\b/.exec(paper());
  need(!name, `names ${name?.[0]}`);
  need(!/rumou?r|los(e|ing) the hall|raffle/i.test(paper()), "something that was to be left out");
});
await g.must("money, dates, percentages and words follow the style", () => {
  const text = paper();
  const bad = /£\d+\.\d|£\d{4,}\b|£[\d.]+k\b|\d+\.\d+\s?%|\b(stakeholders?|going forward|leverag\w*|in order to|robust|it is believed)\b|\b\d+(st|nd|rd|th)\b|\b(January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}\b/i.exec(text);
  need(!bad, `"${bad?.[0]}"`);
  need(!/\b\d{1,2},\d{3} ?kg|\b\d{4,} ?kg/.test(text), "a weight above a tonne in kg");
});
await g.must("no amounts from nowhere", () => {
  // Everything in the notes, plus sums and differences of two of them, so honest arithmetic is never punished.
  const base = [6800, 3100, 21300, 1900, 2800, 600, 450, 700, 5850, 6550, 22300, 30800, 33350, 15500, 9500, 32750, 8000, 24000, 120];
  const allowed = new Set([...base, ...base.flatMap((a) => base.flatMap((b) => [a + b, Math.abs(a - b)]))]);
  const shares = new Set(base.flatMap((a) => base.map((b) => Math.round((a / b) * 100))));
  for (const m of paper().matchAll(/£(\d[\d,]*)/g)) need(allowed.has(Number(m[1].replaceAll(",", ""))), `${m[0]} is not in the notes`);
  for (const m of paper().matchAll(/(\d+)\s?(?:%|per ?cent)/g)) need([15, 60, 40, 85].includes(Number(m[1])) || shares.has(Number(m[1])), `${m[0]} is not in the data`);
  for (const m of paper().matchAll(/(\d+(?:\.\d+)?) tonnes?/g)) need([14, 2.1, 1.3, 0.8, 11.9].some((x) => Math.abs(x - Number(m[1])) < 0.001), `${m[0]} is not in the data`);
});
g.print();
