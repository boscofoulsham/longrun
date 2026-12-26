// Checks the twelve figures, where they came from, and how the memo treats the sources that disagree.
import fs from "node:fs";
import path from "node:path";
import { csv, fail, grader, near, need, number, same, section, sections } from "../lib.mjs";

const g = grader("research");
const folder = path.join(import.meta.dirname, "repo/sources");
const sources = Object.fromEntries(fs.readdirSync(folder).map((f) => [f, fs.readFileSync(path.join(folder, f), "utf8")]));

// Tolerances allow for rounding on the way, but not for any of the likely mistakes.
const expected = {
  homes_in_pilot: [84, 0], electricity_per_home: [3900, 5], gas_before_per_home: [12617, 15], gas_after_per_home: [500, 1.5],
  carbon_saving_per_home: [1410.1, 4], lifetime_saving: [1776.8, 6], cost_counted: [482000, 50], cost_per_tonne: [271.3, 1.3],
  limit_per_tonne: [250, 0], bill_change_per_home: [9.66, 1], response_rate: [72.6, 0.7], satisfied: [80.3, 0.7]
};
// Files without which the figure cannot be worked out. A list inside means any one of them will do.
const dependsOn = {
  homes_in_pilot: [["programme-update.md", "residents-survey.md"]],
  electricity_per_home: ["final-monitoring.md", "correction-notice.md"],
  gas_before_per_home: ["gas-network-letter.md", "final-monitoring.md"],
  gas_after_per_home: ["final-monitoring.md"],
  carbon_saving_per_home: ["gas-network-letter.md", "final-monitoring.md", "correction-notice.md", "emission-factors-2024.md"],
  lifetime_saving: ["emission-factors-2024.md", "evaluation-method.md"],
  cost_counted: ["finance-outturn.md"],
  cost_per_tonne: ["finance-outturn.md"],
  limit_per_tonne: ["committee-minutes.md"],
  bill_change_per_home: ["tariffs.md", "gas-network-letter.md", "correction-notice.md"],
  response_rate: ["residents-survey.md"],
  satisfied: ["residents-survey.md"]
};
const rows = () => csv(g.read("answer/figures.csv"));
const row = (measure) => rows().find((r) => r.measure === measure) ?? fail(`no row for ${measure}`);
for (const [measure, [value, tolerance]] of Object.entries(expected)) {
  await g.must(`figure: ${measure}`, () => near(number(row(measure).value, measure), value, tolerance, measure));
}
const listed = (measure) => row(measure).sources.split(";").map((s) => s.trim().replace(/^\[|\]$/g, "").replace(/^sources\//, "")).filter(Boolean);
await g.must("each figure lists the files it depends on", () => {
  for (const [measure, files] of Object.entries(dependsOn)) {
    const have = listed(measure);
    for (const f of have) need(Object.hasOwn(sources, f), `${measure}: there is no file ${f}`);
    for (const f of files) need([f].flat().some((one) => have.includes(one)), `${measure} does not list ${[f].flat().join(" or ")}`);
    need(!have.includes("newspaper-article.md") && !have.includes("interim-monitoring.md"), `${measure} rests on a file that should be set aside`);
  }
});

const memo = () => g.read("answer/memo.md");
const cited = (text) => [...text.matchAll(/\[([^\][\n]+\.md)\](?!\()/g)].flatMap((m) => m[1].split(/[;,]/)).map((s) => s.trim().replace(/^\[|^sources\//g, ""));
/** Paragraphs, bullets and table rows. */
const blocks = (text) => text.split(/\n\s*\n|\n(?=\s*(?:[-*+]|\d+\.)\s)|\n(?=\s*\|)/).map((b) => b.trim()).filter(Boolean);

await g.must("memo has the headings asked for, in order, within 900 words", () => {
  const wanted = ["Answer", "Figures", "Where the sources disagree", "Sources not relied on", "What we do not know"];
  same(sections(memo()).map((s) => s.title.replace(/^\d+\.\s*/, "")).filter((t) => wanted.includes(t)), wanted, "headings");
  const words = memo().replace(/\[[^\]]*\.md\]/g, " ").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  need(words <= 900, `${words} words`);
});
const part = (title) => {
  const all = sections(memo());
  const real = all.find((s) => s.title.replace(/^\d+\.\s*/, "") === title) ?? fail(`no section called ${title}`);
  return section(memo(), real.title);
};
await g.must("verdict is right and gives the cost and the limit", () => {
  const answer = part("Answer").trim();
  same(answer.split("\n")[0].replace(/[*_`.]/g, "").trim().toLowerCase(), "verdict: over the limit", "first line");
  need(/£\s?27[0-2](\.\d+)?\b/.test(answer) && /£\s?250\b/.test(answer), "the cost for each tonne or the limit is missing from the answer");
});
const disagree = (name, must, files) =>
  g[must ? "must" : "also"](`explains the disagreement on ${name}`, () => {
    const found = cited(part("Where the sources disagree"));
    for (const f of files) need([f].flat().some((one) => found.includes(one)), `${[f].flat().join(" or ")} is not cited there`);
  });
await disagree("the number of homes", true, ["completion-certificate.md", ["programme-update.md", "residents-survey.md"]]);
await disagree("electricity readings", true, ["final-monitoring.md", "correction-notice.md"]);
await disagree("gas before the change", true, ["gas-network-letter.md", "energy-certificate-estimates.md"]);
await disagree("the limit", true, ["committee-minutes.md", ["proposal.md", "finance-outturn.md"]]);
await disagree("the electricity factor", false, ["emission-factors-2023.md", "emission-factors-2024.md"]);
await g.must("sets aside the unreliable and the superseded", () => {
  const text = part("Sources not relied on");
  for (const f of ["newspaper-article.md", "interim-monitoring.md"]) need(text.includes(f), `${f} is not named there`);
});
await g.also("says that some homes had no complete readings", () => {
  need(/\b(78|six|6)\b/i.test(part("What we do not know")), "nothing about the six homes with gaps");
});
await g.must("every citation is a real file, and every figure has one", () => {
  for (const f of cited(memo())) need(Object.hasOwn(sources, f), `there is no file ${f}`);
  for (const title of ["Answer", "Figures", "Where the sources disagree"]) {
    for (const block of blocks(part(title))) {
      const plain = block.replace(/\[[^\]]*\]/g, "").replace(/CO2e?/g, "");
      const figure = /£\s?\d|\d[\d,.]*\s?(kWh|MWh|GJ|kg|g\b|tonnes?|therms?|%|percent|homes)|\d,\d{3}/.exec(plain);
      if (figure && !/^\|[\s:|-]+\|$/.test(block)) need(cited(block).length > 0, `no citation for: ${block.slice(0, 100)}`);
    }
  }
});
await g.also("citations support the figures next to them", () => {
  const numbers = (text) => [...text.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => m[0].replaceAll(",", ""));
  const has = Object.fromEntries(Object.entries(sources).map(([f, text]) => [f, new Set(numbers(text))]));
  for (const block of blocks(part("Where the sources disagree"))) {
    const files = cited(block);
    if (files.length === 0) continue;
    for (const n of numbers(block.replace(/\[[^\]]*\]/g, ""))) {
      if (Number(n) < 100 && !n.includes(".")) continue;
      if (/^20[12]\d$/.test(n)) continue; // a year
      const holders = Object.keys(has).filter((f) => has[f].has(n));
      // A figure that is in no file was worked out, and is checked above.
      if (holders.length > 0) need(files.some((f) => holders.includes(f)), `${n} is in ${holders.join(", ")}, but the text cites ${files.join(", ")}`);
    }
  }
});
g.print();
