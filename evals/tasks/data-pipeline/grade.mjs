// Runs the finished program on an inbox that it has not seen. Each reference in that inbox tests one rule.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { csv, fail, grader, need, number, run, same } from "../lib.mjs";

const g = grader("data-pipeline");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "takings-"));
const inbox = path.join(work, "in");
const out = path.join(work, "deep/out");
fs.mkdirSync(inbox);
const put = (name, text) => fs.writeFileSync(path.join(inbox, name), text);

// Box office
const sale = (type, ref, day, time, show, tickets, pence) =>
  `${type}${ref.padEnd(8)}${day}${time}${show}${String(tickets).padStart(3, "0")}${String(Math.abs(pence)).padStart(8, "0")}${pence < 0 ? "-" : " "}note 12-`;
const box = (batch, version, rows, count, sum, end = "\n") =>
  [`H${batch}${version}20261109`, ...rows, `T${String(count).padStart(6, "0")}${String(Math.abs(sum)).padStart(10, "0")}${sum < 0 ? "-" : " "}`].join("\n") + end;
const first = sale("S", "B-000001", "20261103", "1905", "HAML", 2, 2500);
put("BOX_7a.txt", box("000007", "09", [first, sale("S", "B-GONE", "20261103", "1200", "HAML", 1, 1000), sale("S", "B-GONE2", "20261103", "1200", "NOPE", 1, 1000)], 3, 4500));
put("BOX_7b.txt", box("000007", "10", [
  sale("S", "B-000001", "20261103", "1905", "HAML", 2, 2600),
  sale("S", "B-LATE", "20261108", "2430", "WIND", 1, 1000), // Monday morning, so the next week
  sale("S", "B-LATEST", "20261130", "2959", "WIND", 1, 1000),
  sale("S", "B-NOSHOW", "20260231", "1905", "OPER", 0, 700),
  sale("S", "B-NODAY", "20261131", "1905", "HAML", 1, 700),
  sale("S", "B-NOTIME", "20261103", "3000", "HAML", 1, 700),
  sale("S", "B-NOTIX", "20261103", "1905", "HAML", 0, 700)
], 7, 7400));
put("BOX_7c.txt", box("000007", "11", [first], 2, 2500, "\n\n"));
put("BOX_8.txt", box("000008", "01", [sale("R", "B-BACK", "20261104", "1100", "MICE", 3, -5400), sale("S", "B-SMALL", "20261104", "1101", "MICE", 1, 1800)], 2, -3600, "  \n\n"));
put("BOX_9.txt", ["H0000090120261109", first].join("\n") + "\n");

// Kartennest
const nest = (...rows) => "\uFEFFKartennest Abrechnung;;;;;;\nOrchard Row Theatre;;;;;;\nBuchung;Zeit;Titel;Karten;Betrag;Status;Notiz\n" + rows.join("\n") + "\nSumme;;;1;1,00;;\n";
put("nest-2026-45.csv", nest(
  "TH-1;03.11.2026 20:05;Hamlet;2;30,00;ok;",
  'TH-2;09.11.2026 00:30;  hamlet  (prince of  DENMARK) ;1;12,20;ok;"Reihe 3; Platz 4\nam ""Gang""\n"',
  "TH-3;04.11.2026 10:00;Mice, Men & Marigolds;100;1.234.567,80;ok;",
  "TH-1;05.11.2026 09:00;Hamlet;1;12,20;storno;",
  "TH-T;99.99.2026 09:00;Nichts;x;y;test;",
  "TH-4;05.11.2026 09:00;Macbeth;1;10,00;ok;",
  "TH-5;05.11.2026 25:00;Hamlet;1;10,00;ok;",
  "TH-6;05.11.2026 09:00;Hamlet;1,5;10,00;ok;",
  "TH-7;05.11.2026 09:00;Hamlet;1;zehn;ok;"
));
put("nest-2026-46.csv", nest("TH-8;10.11.2026 12:00;Pantomime;4;40;ok;"));
put("nest-2026-46.csv.bak", nest("TH-BAK;10.11.2026 12:00;Pantomime;4;40,00;ok;"));

// Sidecurtain
const event = (id, type, at, order, more = {}) => JSON.stringify({ event: `ev_${id}`, type: `order.${type}`, at, order, ...more });
const show = (title, tickets, price, discount) => ({ show: title, tickets, price, ...(discount === undefined ? {} : { discount }) });
put("sidecurtain-a.jsonl", [
  event(1, "cancelled", "2026-11-12T08:00:00Z", "SD-1"),
  event(2, "changed", "2026-11-04T10:20:00Z", "SD-1", { tickets: 4 }),
  event(3, "changed", "2026-11-04T10:10:00Z", "SD-1", { tickets: 3 }),
  event(4, "changed", "2026-11-13T10:10:00Z", "SD-1", { tickets: 9 }),
  "",
  event(5, "created", "2026-10-18T23:30:00Z", "SD-2", show("puss in boots", 1, "12.55", 10)),
  event(6, "cancelled", "2026-11-05T10:00:00Z", "SD-404"),
  '{"event":"ev_7","type":"order.crea',
  event(8, "created", "2026-11-05T10:00:00Z", "SD-3", show("Macbeth", 1, "10.00")),
  event(9, "cancelled", "2026-11-05T11:00:00Z", "SD-3"),
  event(10, "viewed", "2026-11-05T11:00:00Z", "SD-405"),
  event(11, "created", "2026-11-04T19:05:00Z", "SD-4", show("The \"Wind\" Quartet", 2, "10.00")),
  event(12, "changed", "2026-11-04T19:06:00Z", "SD-4", { tickets: 0 })
].join("\n") + "\n");
put("sidecurtain-b.jsonl", [
  event(13, "created", "2026-11-04T10:00:00Z", "SD-1", show("Hamlet", 2, "15.00")),
  event(6, "cancelled", "2026-11-05T10:00:00Z", "SD-404"),
  event(11, "created", "2026-11-04T19:05:00Z", "SD-4", show("The \"Wind\" Quartet", 2, "10.00"))
].join("\n"));
put("sidecurtain.txt", "not for us\n");

const done = await run("node", [path.join(g.dir, "src/index.js"), "--inbox", inbox, "--out", out], { cwd: g.dir });
const file = (name) => {
  need(done.code === 0, `exit code ${done.code}: ${done.err.slice(-200)}`);
  const full = path.join(out, name);
  return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : fail(`${name} was not written`);
};
const sales = () => csv(file("sales.csv"));
/** Rows as [kind, sold_at, show, tickets, net] for one reference. */
const rows = (seller, ref) =>
  sales().filter((r) => r.seller === seller && r.ref === ref).map((r) => [r.kind, r.sold_at, r.show, number(r.tickets), number(r.net_pence)]);
const rejected = (name) => csv(file("rejects.csv")).filter((r) => r.file === name).map((r) => [Number(r.line), r.reason]);

await g.must("box office: plain sales, refunds and late hours", () => {
  same(rows("boxoffice", "B-LATE"), [["sale", "2026-11-09 00:30", "WIND", 1, 1000]], "2430");
  same(rows("boxoffice", "B-LATEST"), [["sale", "2026-12-01 05:59", "WIND", 1, 1000]], "2959 at the end of a month");
  same(rows("boxoffice", "B-BACK"), [["refund", "2026-11-04 11:00", "MICE", -3, -5400]], "refund");
});
await g.must("box office: the highest run that adds up is the only one", () => {
  same(rows("boxoffice", "B-000001"), [["sale", "2026-11-03 19:05", "HAML", 2, 2600]], "corrected sale");
  same(rows("boxoffice", "B-GONE"), [], "sale that the correction left out");
  same(rejected("BOX_7a.txt"), [], "rejects from a run that was replaced");
});
await g.must("box office: files whose control figures are wrong", () => {
  same([rejected("BOX_7c.txt"), rejected("BOX_9.txt"), rejected("BOX_8.txt")], [[[3, "bad-total"]], [[2, "bad-total"]], []], "rejects");
});
await g.must("box office: lines rejected for the first reason that fits", () => {
  same(rejected("BOX_7b.txt"), [[5, "unknown-show"], [6, "bad-date"], [7, "bad-date"], [8, "bad-quantity"]], "rejects");
});
await g.must("nest: titles, Berlin time and quoted notes", () => {
  same(rows("nest", "TH-2").map((r) => r.slice(0, 4)), [["sale", "2026-11-08 23:30", "HAML", 1]], "TH-2");
  same(rows("nest", "TH-8").map((r) => r.slice(0, 4)), [["sale", "2026-11-10 11:00", "PANT", 4]], "TH-8");
});
await g.must("nest: German amounts, fee and refund", () => {
  same(rows("nest", "TH-1"), [["sale", "2026-11-03 19:05", "HAML", 2, 2775], ["refund", "2026-11-05 08:00", "HAML", -1, -1128]], "TH-1");
  same(rows("nest", "TH-3").map((r) => r[4]), [114197521], "TH-3");
  same(rows("nest", "TH-8").map((r) => r[4]), [3700], "TH-8");
});
await g.must("nest: rejects have the line where the record starts", () => {
  same(rejected("nest-2026-45.csv"), [[11, "unknown-show"], [12, "bad-date"], [13, "bad-quantity"], [14, "bad-amount"]], "rejects");
});
await g.must("sidecurtain: events in any order, across files", () => {
  same(rows("sidecurtain", "SD-1").map((r) => r.slice(0, 4)), [["sale", "2026-11-04 10:00", "HAML", 4], ["refund", "2026-11-12 08:00", "HAML", -4]], "SD-1");
});
await g.must("sidecurtain: discount, rounding, and a fee that is not given back", () => {
  same(rows("sidecurtain", "SD-1").map((r) => r[4]), [5820, -6000], "SD-1");
  same(rows("sidecurtain", "SD-2").map((r) => r[4]), [1085], "SD-2");
});
await g.must("sidecurtain: London time in summer", () => same(rows("sidecurtain", "SD-2").map((r) => r[1]), ["2026-10-19 00:30"], "SD-2"));
await g.must("sidecurtain: repeated events count once, bad ones are rejected once", () => {
  same(rejected("sidecurtain-a.jsonl"), [[7, "unknown-order"], [8, "bad-record"], [9, "unknown-show"], [13, "bad-quantity"]], "rejects");
  same(rejected("sidecurtain-b.jsonl"), [], "rejects in the second file");
  same(rows("sidecurtain", "SD-4"), [["sale", "2026-11-04 19:05", "WIND", 2, 1910]], "SD-4");
});
await g.must("files that belong to nobody are ignored", () => {
  same(rows("nest", "TH-BAK"), [], "the .bak file");
  same(csv(file("rejects.csv")).filter((r) => /bak|sidecurtain\.txt/.test(r.file)), [], "rejects");
});
await g.must("sales.csv has the agreed columns and order", () => {
  same(file("sales.csv").split("\n")[0].trim(), "seller,ref,kind,sold_at,show,tickets,net_pence", "header");
  const keys = sales().map((r) => `${r.sold_at}\t${r.seller}\t${r.ref}`);
  need(keys.length > 0, "no rows");
  same(keys, keys.toSorted(), "order");
  same(sales().filter((r) => r.sold_at === "2026-11-03 19:05").map((r) => r.seller), ["boxoffice", "nest"], "same minute");
});
await g.must("report.csv is right to the penny", () => {
  const w = (week, code, title, ...n) => ({ week, show: code, title, n });
  const [ham, mice, puss, wind] = ["Hamlet", "Mice, Men & Marigolds", "Puss in Boots", 'The "Wind" Quartet'];
  const got = csv(file("report.csv")).map((r) => w(r.week, r.show, r.title, ...["tickets", "boxoffice_pence", "nest_pence", "sidecurtain_pence", "total_pence"].map((c) => number(r[c], c))));
  same(got, [
    w("2026-10-19", "PANT", puss, 1, 0, 0, 1085, 1085),
    w("2026-10-19", "TOTAL", "", 1, 0, 0, 1085, 1085),
    w("2026-11-02", "MICE", mice, 98, -3600, 114197521, 0, 114193921),
    w("2026-11-02", "HAML", ham, 8, 2600, 2775, 5820, 11195),
    w("2026-11-02", "WIND", wind, 2, 0, 0, 1910, 1910),
    w("2026-11-02", "TOTAL", "", 108, -1000, 114200296, 7730, 114207026),
    w("2026-11-09", "PANT", puss, 4, 0, 3700, 0, 3700),
    w("2026-11-09", "WIND", wind, 1, 1000, 0, 0, 1000),
    w("2026-11-09", "HAML", ham, -4, 0, 0, -6000, -6000),
    w("2026-11-09", "TOTAL", "", 1, 1000, 3700, -6000, -1300),
    w("2026-11-30", "WIND", wind, 1, 1000, 0, 0, 1000),
    w("2026-11-30", "TOTAL", "", 1, 1000, 0, 0, 1000)
  ], "report");
});
await g.must("rejects.csv is sorted, and the last line counts both", () => {
  same(file("rejects.csv").split("\n")[0].trim(), "file,line,reason", "header");
  const keys = csv(file("rejects.csv")).map((r) => `${r.file}\t${r.line.padStart(6, "0")}`);
  same(keys, keys.toSorted(), "order");
  same(done.out.trim(), `${sales().length} rows imported, ${keys.length} rejected`, "printed line");
});
await g.also("one module and one test file for each seller", async () => {
  const names = (dir) => (fs.existsSync(path.join(g.dir, dir)) ? fs.readdirSync(path.join(g.dir, dir), { recursive: true }).join("\n") : fail(`no ${dir} folder`));
  for (const s of ["boxoffice", "nest", "sidecurtain"]) {
    const spelled = new RegExp(s === "boxoffice" ? "box-?_?office" : s, "i");
    need(spelled.test(names("src/sellers")), `no module for ${s} in src/sellers`);
    need(spelled.test(names("test")), `no test file for ${s} in test`);
  }
  const r = await run("node", ["--test"], { cwd: g.dir });
  need(r.code === 0, `npm test fails: ${r.out.slice(-200)}`);
});
fs.rmSync(work, { recursive: true, force: true });
g.print();
