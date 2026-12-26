// Runs the finished tool on its own data. Each member in that data tests one rule, so one mistake costs one point.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fail, grader, need, run, same } from "../lib.mjs";

const g = grader("code-feature");
const person = (n, first, last, ...plans) => ({ id: `M-${n}`, first, last, plans: plans.map(([plan, from]) => ({ plan, from })) });
const payg = ["payg", "2025-01-01"];
const members = [
  person(101, "Bea", "Marsh", payg),
  person(102, "Cal", "Night", payg),
  person(103, "Dot", "Orme", ["studio", "2025-01-01"]),
  person(104, "Eli", "Pike", payg),
  person(105, "Fay", "Reed", ["studio", "2026-04-01"], payg),
  person(106, "Gus", "Stone", ["trial", "2026-01-05"]),
  person(107, "Hal", "Tarn", ["trial", "2026-01-05"]),
  person(108, "Ivy", "Upton", payg, ["trial", "2024-11-01"]),
  person(109, "Jon", "Vale", payg),
  person(110, "Kit", "Wade", payg),
  person(111, "Lou", "York", payg),
  person(114, "zoe", "Öberg", payg),
  person(113, "Ada", "oberg", payg),
  person(112, "Mia", "Oakes", payg)
];
const fire = (id, member, type, shelves, start, end, more = {}) => ({ id: `F-${id}`, member: `M-${member}`, type, shelves, start, end, ...more });
const firings = [
  fire(1002, 101, "glaze", 1, "2026-02-28T23:59:00Z", "2026-03-01T06:00:00Z"),
  fire(1003, 101, "glaze", 2, "2026-03-01T00:00:00Z", "2026-03-01T06:00:00Z"),
  fire(1004, 101, "glaze", 3, "2026-03-31T22:59:00Z", "2026-04-01T06:00:00Z"),
  fire(1005, 101, "glaze", 4, "2026-03-31T23:00:00Z", "2026-04-01T06:00:00Z"),
  fire(1010, 102, "glaze", 6, "2026-03-28T20:00:00Z", "2026-03-29T06:30:00Z"), // clocks go forward: 10.5 real hours
  fire(1011, 102, "glaze", 6, "2026-03-04T08:00:00Z", "2026-03-04T18:00:00Z"),
  fire(1012, 102, "raku", 6, "2026-03-05T08:00:00Z", "2026-03-05T18:01:00Z"),
  fire(1013, 102, "raku", 6, "2026-03-06T08:00:00Z", "2026-03-06T20:15:00Z"),
  fire(1020, 103, "bisque", 1, "2026-03-04T08:00:00Z", "2026-03-04T12:00:00Z"),
  fire(1021, 103, "raku", 5, "2026-03-05T08:00:00Z", null, { cancelledAt: "2026-03-05T07:00:00Z" }),
  fire(1022, 103, "glaze", 4, "2026-03-06T08:00:00Z", "2026-03-06T20:00:00Z"),
  fire(1030, 104, "glaze", 6, "2026-03-10T09:00:00Z", null, { cancelledAt: "2026-03-08T09:00:00Z" }),
  fire(1031, 104, "glaze", 4, "2026-03-11T09:00:00Z", null, { cancelledAt: "2026-03-09T09:01:00Z" }),
  fire(1032, 104, "glaze", 2, "2026-03-30T08:00:00Z", null, { cancelledAt: "2026-03-28T08:30:00Z" }), // 47.5 real hours
  fire(1040, 105, "glaze", 6, "2026-03-31T22:30:00Z", "2026-04-01T05:00:00Z"),
  fire(1041, 105, "glaze", 6, "2026-03-31T23:30:00Z", "2026-04-01T06:00:00Z"),
  fire(1050, 106, "glaze", 6, "2026-02-03T08:00:00Z", "2026-02-03T20:00:00Z"),
  fire(1051, 106, "glaze", 5, "2026-03-03T08:00:00Z", "2026-03-03T14:00:00Z"),
  fire(1063, 107, "raku", 2, "2026-03-07T08:00:00Z", "2026-03-07T14:00:00Z"),
  fire(1062, 107, "raku", 4, "2026-03-06T08:00:00Z", "2026-03-06T20:00:00Z"),
  fire(1061, 107, "raku", 1, "2026-03-05T08:00:00Z", null, { cancelledAt: "2026-03-05T06:00:00Z" }),
  fire(1060, 107, "raku", 3, "2026-03-04T08:00:00Z", "2026-03-04T14:00:00Z", { fault: true }),
  fire(1070, 108, "bisque", 6, "2026-03-04T08:00:00Z", "2026-03-04T14:00:00Z"),
  fire(1080, 109, "bisque", 6, "2026-03-04T08:00:00Z", "2026-03-04T23:00:00Z", { fault: true }),
  fire(1092, 110, "bisque", 6, "2026-03-04T08:00:00Z", null),
  fire(1091, 110, "bisque", 6, "2026-03-24T08:00:00Z", null),
  fire(1102, 111, "bisque", 1, "2026-03-04T08:00:00Z", "2026-03-04T14:00:00Z"),
  fire(1101, 111, "bisque", 1, "2026-03-04T08:00:00Z", "2026-03-04T14:00:00Z"),
  fire(1100, 111, "bisque", 1, "2026-03-05T08:00:00Z", "2026-03-05T14:00:00Z"),
  fire(1110, 111, "bisque", 1, "2026-01-05T08:00:00Z", "2026-01-05T14:00:00Z"),
  fire(1111, 111, "bisque", 1, "2026-01-06T08:00:00Z", "2026-01-06T14:00:00Z"),
  fire(1112, 111, "bisque", 1, "2026-01-07T08:00:00Z", "2026-01-07T14:00:00Z"),
  ...[112, 113, 114].map((m) => fire(1200 + m, m, "glaze", 1, "2026-03-02T08:00:00Z", "2026-03-02T14:00:00Z")),
  fire(1300, 111, "glaze", 4, "2026-07-02T08:00:00Z", "2026-07-02T14:00:00Z"),
  fire(1301, 111, "raku", 1, "2026-05-31T22:30:00Z", "2026-06-01T04:00:00Z"),
  fire(1302, 110, "glaze", 1, "2026-07-05T08:00:00Z", "2026-07-05T19:30:00Z")
];
const holidays = ["2026-01-01", "2026-04-03", "2026-04-06", "2026-05-04", "2026-06-15", "2026-08-31"];

const work = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-"));
for (const [name, value] of Object.entries({ members, firings, holidays })) fs.writeFileSync(path.join(work, `${name}.json`), JSON.stringify(value));
const kiln = (...argv) => run("node", [path.join(g.dir, "bin/kiln.js"), ...argv, "--data", work], { cwd: g.dir });
const monthOf = async (month, ...more) => {
  const done = await kiln("invoice", "--month", month, "--json", ...more);
  return { ...done, list: () => (done.code === 0 ? JSON.parse(done.out) : fail(`exit code ${done.code}: ${done.err.slice(0, 200)}`)) };
};
const [january, march, april, may, july, none, one, screen] = await Promise.all([
  monthOf("2026-01"),
  monthOf("2026-03"),
  monthOf("2026-04"),
  monthOf("2026-05"),
  monthOf("2026-07"),
  monthOf("2025-06"),
  monthOf("2026-03", "--member", "m-110"),
  kiln("invoice", "--month", "2026-07")
]);
const invoice = (result, n) => result.list().find((i) => i.member === `M-${n}`) ?? fail(`no invoice for M-${n}`);
const pence = (result, n) => invoice(result, n).lines.map((l) => [l.firing, l.pence]);

await g.must("invoice has the agreed JSON shape", () => {
  const i = invoice(march, 108);
  same(i, {
    number: "INV-202603-108", member: "M-108", name: "Ivy Upton", issued: "2026-04-01", due: i.due,
    lines: [{ firing: "F-1070", date: "2026-03-04", description: "Bisque, 6 shelves", pence: 1850 }], net: 1850, vat: 370, total: 2220
  }, "M-108");
});
await g.must("a firing belongs to the London month it starts in", () => {
  same(pence(march, 101), [["F-1003", 800], ["F-1004", 1200]], "March");
  same(invoice(april, 101).lines.map((l) => [l.firing, l.date]), [["F-1005", "2026-04-01"]], "April");
});
await g.must("extra hours are started hours of real elapsed time", () => {
  same(pence(march, 102), [["F-1011", 2400], ["F-1012", 3275], ["F-1013", 3625], ["F-1010", 2575]], "M-102");
});
await g.must("studio discount is on shelves only, rounded once at the end, halves up", () => {
  same(pence(march, 103), [["F-1020", 278], ["F-1021", 1163], ["F-1022", 1790]], "M-103");
});
await g.must("late cancellation is half price, 48 real hours is free", () => {
  same(pence(march, 104), [["F-1031", 800], ["F-1032", 400]], "M-104");
});
await g.must("the plan is the one on the London day the firing starts", () => {
  same(pence(march, 105), [["F-1040", 2400]], "March");
  same(pence(april, 105), [["F-1041", 2160]], "April");
});
await g.must("a trial member gets one free firing, not one a month", () => {
  same(pence(march, 106), [["F-1051", 2000]], "M-106");
});
await g.must("faults and cancellations do not use up the free firing", () => {
  same(pence(march, 107), [["F-1061", 258], ["F-1062", 0], ["F-1063", 1033]], "M-107");
});
await g.must("nobody gets an empty invoice", () => {
  const listed = march.list().map((i) => i.member);
  for (const m of ["M-109", "M-110"]) need(!listed.includes(m), `${m} has nothing to pay but got an invoice`);
});
await g.must("VAT is on the total from February 2026, and by line before that", () => {
  same([invoice(march, 111).net, invoice(march, 111).vat], [924, 185], "March net and VAT");
  same([invoice(january, 111).net, invoice(january, 111).vat], [924, 186], "January net and VAT");
});
await g.must("issued on a working day, due after the current 14 days", () => {
  same([invoice(march, 101).issued, invoice(march, 101).due], ["2026-04-01", "2026-04-15"], "March");
  same([invoice(july, 111).issued, invoice(july, 111).due], ["2026-08-03", "2026-08-17"], "July, which ends before a weekend");
  // The terms changed on 24 February, so for an invoice dated before that both the old 30 days and the new 14 are fair readings.
  const jan = invoice(january, 111);
  same([jan.issued, ["2026-02-16", "2026-03-04"].includes(jan.due)], ["2026-02-02", true], `January, due ${jan.due}`);
  same([invoice(may, 111).issued, invoice(may, 111).due], ["2026-06-01", "2026-06-16"], "May, where the last day to pay is a holiday");
});
await g.must("invoices and lines are in the usual order", () => {
  same(march.list().map((i) => i.member).filter((m) => /M-(101|102|112|113|114|103|111)/.test(m)), ["M-101", "M-102", "M-112", "M-113", "M-114", "M-103", "M-111"], "people");
  same(invoice(march, 111).lines.map((l) => l.firing), ["F-1101", "F-1102", "F-1100"], "lines");
});
await g.also("descriptions read as asked", () => {
  const said = [102, 104, 107].flatMap((n) => invoice(march, n).lines.map((l) => l.description));
  same(said, [
    "Glaze, 6 shelves", "Raku, 6 shelves, 1 extra hour", "Raku, 6 shelves, 3 extra hours", "Glaze, 6 shelves, 1 extra hour",
    "Glaze, 4 shelves (late cancellation)", "Glaze, 2 shelves (late cancellation)",
    "Raku, 1 shelf (late cancellation)", "Raku, 4 shelves (first firing free)", "Raku, 2 shelves"
  ], "descriptions");
});
await g.must("the screen version matches the request", () => {
  same(screen.out, [
    "INV-202607-110  Kit Wade  issued 3 Aug 2026  due 17 Aug 2026",
    "  5 Jul 2026  F-1302  Glaze, 1 shelf, 2 extra hours  £7.50",
    "  Net £7.50  VAT £1.50  Total £9.00",
    "",
    "INV-202607-111  Lou York  issued 3 Aug 2026  due 17 Aug 2026",
    "  2 Jul 2026  F-1300  Glaze, 4 shelves  £16.00",
    "  Net £16.00  VAT £3.20  Total £19.20",
    ""
  ].join("\n"), "stdout");
});
await g.must("unfinished firings are left out with a warning on stderr", () => {
  const warn = (id) => `kiln invoice: warning: ${id} is not finished and was left out`;
  same(march.err.trim().split("\n"), [warn("F-1091"), warn("F-1092")], "stderr for March");
  same([one.list(), one.err.trim().split("\n").length], [[], 2], "only that member");
  same([april.err, screen.err], ["", ""], "stderr for months with none");
});
await g.must("nothing to bill is said plainly", async () => {
  same(none.list(), [], "JSON");
  const plain = await kiln("invoice", "--month", "2025-06");
  same([plain.code, plain.out], [0, "No invoices for 2025-06.\n"], "on screen");
});
await g.must("typing mistakes are explained the usual way", async () => {
  const bad = [[], ["--month", "2026-13"], ["--month", "March"], ["--month", "2026-3"], ["--month", "2026-03", "--member", "M-999"], ["--month"], ["--month", "2026-03", "--jsn"]];
  for (const args of bad) {
    // --data goes first here, so that a trailing "--month" really has no value.
    const r = await run("node", [path.join(g.dir, "bin/kiln.js"), "invoice", "--data", work, ...args], { cwd: g.dir });
    const label = `invoice ${args.join(" ")}`;
    same([r.code, r.out], [2, ""], `${label}: exit code and stdout`);
    need(/^kiln invoice: [^\n]+\. Try: [^\n]+\n$/.test(r.err), `${label}: stderr was ${JSON.stringify(r.err.slice(0, 200))}`);
  }
});
await g.must("the other commands still work", async () => {
  const tests = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-old-"));
  fs.cpSync(g.dir, tests, { recursive: true });
  fs.cpSync(path.join(import.meta.dirname, "repo/data"), path.join(tests, "data"), { recursive: true });
  fs.copyFileSync(path.join(import.meta.dirname, "repo/test/cli.test.js"), path.join(tests, "test/cli.test.js"));
  const r = await run("node", ["--test", "test/cli.test.js"], { cwd: tests });
  fs.rmSync(tests, { recursive: true, force: true });
  need(r.code === 0, r.out.slice(-300));
});
await g.also("README, changelog and tests came with it", async () => {
  need(/^\|\s*`(kiln )?invoice[^|]*\|/m.test(g.read("README.md")), "no row for invoice in the README table");
  const unreleased = /## Unreleased\n([\s\S]*?)(\n## |$)/.exec(g.read("CHANGELOG.md"))?.[1] ?? "";
  need(/invoice/i.test(unreleased), "nothing about invoice under Unreleased in the changelog");
  const files = fs.readdirSync(path.join(g.dir, "test"), { recursive: true }).filter((f) => /\.[cm]?js$/.test(f));
  need(files.some((f) => /invoice/i.test(g.read(path.join("test", f)))), "no test mentions invoice");
  const r = await run("node", ["--test"], { cwd: g.dir });
  need(r.code === 0, `npm test fails: ${r.out.slice(-200)}`);
});
fs.rmSync(work, { recursive: true, force: true });
g.print();
process.exitCode = 0;
