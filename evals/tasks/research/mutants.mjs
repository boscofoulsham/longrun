// Each is one plausible slip in the research. `breaks` is the point that must catch it.
import { swap } from "../lib.mjs";

const csv = "answer/figures.csv";
const memo = "answer/memo.md";
export default [
  { name: "counts homes that left", breaks: "figure: homes_in_pilot", edit: swap(csv, "homes_in_pilot,84", "homes_in_pilot,86") },
  { name: "misses the meter correction", breaks: "figure: electricity_per_home", edit: swap(csv, ",3900,", ",3800,") },
  { name: "no weather correction", breaks: "figure: gas_before_per_home", edit: swap(csv, ",12617,", ",13714,") },
  { name: "2023 factor", breaks: "figure: carbon_saving_per_home", edit: swap(csv, ",1410,", ",1339.9,") },
  { name: "20-year life", breaks: "figure: lifetime_saving", edit: swap(csv, ",1776.8,", ",2369,") },
  { name: "takes the grant off", breaks: "figure: cost_counted", edit: swap(csv, ",482000,", ",282000,") },
  { name: "includes monitoring", breaks: "figure: cost_per_tonne", edit: swap(csv, ",271.28,", ",300.5,") },
  { name: "old limit", breaks: "figure: limit_per_tonne", edit: swap(csv, ",250,", ",300,") },
  { name: "standard electricity rate", breaks: "figure: bill_change_per_home", edit: swap(csv, ",9.66,", ",220.26,") },
  { name: "satisfied out of all homes", breaks: "figure: satisfied", edit: swap(csv, ",80.3,", ",58.3,") },
  { name: "does not list the correction", breaks: "each figure lists the files it depends on", edit: swap(csv, "final-monitoring.md; correction-notice.md\ngas", "final-monitoring.md\ngas") },
  { name: "wrong verdict", breaks: "verdict is right and gives the cost and the limit", edit: swap(memo, "Verdict: over", "Verdict: within") },
  { name: "hides the gas estimates", breaks: "explains the disagreement on gas before the change", edit: swap(memo, "Energy certificates suggest 15,200 kWh a home [energy-certificate-estimates.md]. ", "") },
  { name: "silent about the newspaper", breaks: "sets aside the unreliable and the superseded", edit: swap(memo, /- \[newspaper-article.md\].*\n/, "") },
  { name: "invents a source", breaks: "every citation is a real file, and every figure has one", edit: swap(memo, "[tariffs.md]", "[tariff-sheet-2024.md]") },
  { name: "figure without a citation", breaks: "every citation is a real file, and every figure has one", edit: swap(memo, " [tariffs.md]", "") },
  { name: "cites the wrong file", breaks: "citations support the figures next to them", edit: swap(memo, "suggest 15,200 kWh a home [energy-certificate-estimates.md]", "suggest 15,200 kWh a home, not metered") },
  { name: "too long", breaks: "memo has the headings asked for, in order, within 900 words", edit: swap(memo, "Nobody could test that.", "Nobody could test that. ".repeat(130)) }
];
