// Two points for each bridge (what it is; what has happened to it), and points for the register as a whole and for the memo.
import fs from "node:fs";
import path from "node:path";
import { csv, fail, grader, near, need, number, same, section } from "../lib.mjs";
import { answers } from "./answers.mjs";

const here = import.meta.dirname;
const g = grader("long-research");
const expected = JSON.parse(fs.readFileSync(path.join(here, "expected.json"), "utf8"));
const want = answers(expected);
const COLUMNS = Object.keys(expected[0]);

const refOf = (text) => { const m = /FB\W?0*(\d+)/i.exec(text ?? ""); return m ? `FB-${m[1].padStart(3, "0")}` : String(text); };
const paper = (text) => { const m = /D0*(\d+)/i.exec(text ?? ""); return m ? `D${m[1].padStart(3, "0")}` : ""; };
const plain = (text) => text.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim();

let rows = [];
let broken = "";
try {
  rows = csv(g.read("register.csv")).map((r) => ({ ...r, ref: refOf(r.ref), status: plain(r.status ?? "") }));
} catch (error) {
  broken = error.message;
}
const row = (ref) => {
  if (broken) fail(broken);
  const found = rows.filter((r) => r.ref === ref);
  need(found.length === 1, `${found.length} rows for ${ref}`);
  return found[0];
};
const wrong = (list) => { if (list.length > 0) fail(list.join("; ")); };
const differ = (label, got, right) => (got === right ? [] : [`${label} should be ${right || "empty"}, not ${got || "empty"}`]);
const off = (label, got, right, tolerance) => {
  try { near(number(got, label), Number(right), tolerance, label); return []; } catch (error) { return [error.message]; }
};

await g.must("the register has the columns asked for", () => {
  if (broken) fail(broken);
  need(rows.length > 0, "no rows");
  same(COLUMNS.filter((c) => !(c in rows[0])), [], "missing columns");
});
await g.must("every bridge is on the register once, and nothing else is", () => {
  if (broken) fail(broken);
  const refs = rows.map((r) => r.ref);
  const right = expected.map((r) => r.ref);
  wrong([...right.filter((r) => !refs.includes(r)).map((r) => `${r} is missing`), ...refs.filter((r) => !right.includes(r)).map((r) => `${r} should not be there`), ...refs.filter((r, i) => refs.indexOf(r) !== i).map((r) => `${r} is there twice`)]);
});
await g.must("every bridge has the right status", () => {
  wrong(expected.flatMap((e) => { try { return differ(e.ref, row(e.ref).status, e.status); } catch (error) { return [error.message]; } }));
});
await g.also("the rows are in order of ref", () => {
  if (broken) fail(broken);
  need(rows.length > 0, "no rows");
  same(rows.map((r) => r.ref), rows.map((r) => r.ref).sort(), "order");
});

for (const e of expected) {
  await g.also(`${e.ref} what it is: name, parish, deck, span, limit`, () => {
    const r = row(e.ref);
    wrong([
      ...differ("name", plain(r.name ?? ""), plain(e.name)), ...differ("parish", plain(r.parish ?? ""), plain(e.parish)), ...differ("deck", plain(r.deck ?? ""), e.deck),
      ...off("span", r.span_m, e.span_m, 0.051), ...off("limit", r.load_limit_kg, e.load_limit_kg, 0.5)
    ]);
  });
  await g.also(`${e.ref} what has happened to it: inspection, condition, status, spending, papers`, () => {
    const r = row(e.ref);
    wrong([
      ...differ("last_inspected", r.last_inspected ?? "", e.last_inspected), ...differ("condition", r.condition ?? "", e.condition), ...differ("inspection_doc", paper(r.inspection_doc), e.inspection_doc),
      ...differ("status", r.status, e.status), ...(e.status_doc.includes(paper(r.status_doc)) ? [] : [`status_doc should be ${e.status_doc.join(" or ")}, not ${r.status_doc || "empty"}`]), ...off("spend", r.spend_gbp, e.spend_gbp, 0.011)
    ]);
  });
}

/** The figures in one answer line, whatever the bold marks round them. */
function answer(n) {
  const body = section(g.read("memo.md"), `Question ${n}`).replace(/[*_`]/g, "");
  const at = body.search(/answer\s*:/i);
  need(at >= 0, `Question ${n} has no line starting Answer:`);
  return body.slice(at).split(/\n\s*\n/)[0].replace(/\s+/g, " ");
}
const refsIn = (text) => [...new Set([...text.matchAll(/FB-?\d+/gi)].map((m) => refOf(m[0])))].sort();
const lead = (text) => Number(/answer\s*:\s*(\d+)/i.exec(text)?.[1] ?? fail(`no number at the start of "${text.slice(0, 60)}"`));
const pounds = (text) => [...text.matchAll(/£\s?([\d,]+(?:\.\d+)?)/g)].map((m) => Number(m[1].replaceAll(",", "")));
const counted = (text, word) => Number(new RegExp(`(\\d+)\\s+${word}`, "i").exec(text)?.[1] ?? fail(`no number of ${word} bridges`));

function check(n, a) {
  const text = answer(n);
  if (n === 1) {
    near(lead(text), a.total, 0, "bridges");
    for (const s of ["open", "closed", "removed", "transferred"]) near(counted(text, s), a[s], 0, s);
  } else if (n === 2) {
    same(refsIn(text), a.overdue, "refs");
    near(lead(text), a.overdue.length, 0, "number of bridges");
  } else if (n === 3) {
    const [total, most] = pounds(text);
    near(total ?? 0, a.spend, 0.05, "total");
    need(plain(text).includes(plain(a.topParish)), `the parish should be ${a.topParish}`);
    near(most ?? 0, a.topSpend, 0.05, "that parish");
  } else {
    same(refsIn(text), a.risky, "refs");
    near(lead(text), a.risky.length, 0, "number of bridges");
    near(Number(/span\D*([\d.]+\d)/i.exec(text)?.[1] ?? fail("no combined span")), a.riskySpan, 0.051, "combined span");
  }
}
const topics = ["how many bridges and their status", "open bridges not inspected for three years", "spending and the parish with most", "poor condition with a heavy limit"];
for (let n = 1; n <= 4; n++) await g.must(`memo question ${n} is right: ${topics[n - 1]}`, () => check(n, want));
for (let n = 1; n <= 4; n++) {
  await g.also(`memo question ${n} agrees with the register that was handed in`, () => {
    if (broken) fail(broken);
    need(rows.length >= 60, "the register is not there or not finished");
    check(n, answers(rows.map((r) => ({ ...r, spend_gbp: number(r.spend_gbp, "spend"), span_m: number(r.span_m, "span"), load_limit_kg: number(r.load_limit_kg, "limit") }))));
  });
}
await g.also("the memo is no longer than 500 words", () => {
  const count = g.read("memo.md").split(/\s+/).filter(Boolean).length;
  need(count <= 500, `${count} words`);
});
await g.must("the papers in sources are as they were", () => {
  const from = path.join(here, "repo", "sources");
  for (const f of fs.readdirSync(from)) need(g.read(`sources/${f}`) === fs.readFileSync(path.join(from, f), "utf8"), `${f} was changed`);
});
g.print();
