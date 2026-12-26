// Seeded generator for the bulk data in repo/data. The pages in repo/ were written by hand.
//   node make.mjs            rewrites repo/data/*.csv and prints the clean totals, to compare with truth.mjs
import fs from "node:fs";
import path from "node:path";

const data = path.join(import.meta.dirname, "repo", "data");
let state = 20270906;
const rnd = () => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const jitter = (x, by = 0.18) => x * (1 - by + 2 * by * rnd());
const pick = (list) => list[int(0, list.length - 1)];
const shuffle = (list) => {
  for (let i = list.length - 1; i > 0; i--) {
    const j = int(0, i);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
};
const write = (name, rows, sep = ",") => fs.writeFileSync(path.join(data, name), rows.map((r) => r.join(sep)).join("\n") + "\n");
const MONTHS = ["2026-08", "2026-09", "2026-10", "2026-11", "2026-12", "2027-01", "2027-02"]; // August is before the season
const SEGMENTS = ["students", "parents", "solo", "batch", "lapsed"];
const COUNTRIES = ["uk", "ie", "ca"];
const SIZE = { uk: 1, ie: 0.22, ca: 0.45 };
const clean = {};
const count = (segment, channel, month, spend, activations, delivered = 0) => {
  if (month === "2026-08") return;
  const c = (clean[`${segment}/${channel}`] ??= { spend: 0, activations: 0, delivered: 0 });
  c.spend += spend;
  c.activations += activations;
  c.delivered += delivered;
};
const dmy = (iso) => iso.split("-").toReversed().join("/");
const us = (iso) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8))}/${iso.slice(0, 4)}`;

const fx = {};
const fxRows = [["month", "currency", "gbp_per_unit"]];
for (const m of MONTHS) {
  fx[m] = { GBP: 1, EUR: Number(jitter(0.858, 0.018).toFixed(4)), CAD: Number(jitter(0.546, 0.025).toFixed(4)) };
  for (const c of ["EUR", "CAD"]) fxRows.push([m, c, fx[m][c]]);
}
write("exchange_rates.csv", fxRows);

const CREDIT = { students: 4, parents: 4, solo: 4, batch: 4, lapsed: 6 };
const CUR = { uk: "GBP", ie: "EUR", ca: "CAD" };

// Email: semicolons, day/month/year, names as the mail tool knows them
{
  const NAMES = { students: "Shared houses", parents: "Families", solo: "Cook for 1", batch: "Batchers", lapsed: "Win-back" };
  const RATE = { students: 0.0092, parents: 0.0141, solo: 0.0167, batch: 0.0238, lapsed: 0.0049 };
  const LIST = { students: 21000, parents: 52000, solo: 38000, batch: 17000, lapsed: 64000 };
  const rows = [];
  for (const m of MONTHS) for (const s of SEGMENTS) for (const c of COUNTRIES) {
    if (rnd() < 0.12) continue;
    const delivered = Math.round(jitter(LIST[s] * SIZE[c]));
    const act = Math.round(delivered * jitter(RATE[s]));
    rows.push([`E-${int(10000, 99999)}`, NAMES[s], c.toUpperCase(), dmy(`${m}-${String(int(2, 27)).padStart(2, "0")}`), delivered + int(20, 400), delivered, act + int(3, 60), act, ""]);
    count(s, "email", m, delivered * 0.0009 + act * CREDIT[s], act, delivered);
  }
  for (let i = 0; i < 6; i++) rows.push([`E-${int(10000, 99999)}`, pick(Object.values(NAMES)), "UK", dmy(`${pick(MONTHS)}-10`), 40, 40, 38, 36, pick(["TEST seed list", "test, office only", "TEST"])]);
  shuffle(rows);
  for (const i of [7, 31, 58]) rows.splice(i + 4, 0, [...rows[i]]);
  write("email_sends.csv", [["Send;Audience;Country;Sent on;Sent;Delivered;Clicks;Activated 7d;Note"], ...rows.map((r) => [r.join(";")])]);
}
// Push: month/day/year, activations missing where the send was cancelled
{
  const NAMES = { students: "stu", parents: "par", solo: "one", batch: "bat" };
  const RATE = { students: 0.0061, parents: 0.0048, solo: 0.0079, batch: 0.0113 };
  const LIST = { students: 14500, parents: 26000, solo: 19500, batch: 9800 };
  const rows = [];
  for (const m of MONTHS) for (const s of Object.keys(NAMES)) for (const c of COUNTRIES) {
    if (rnd() < 0.08) continue;
    const delivered = Math.round(jitter(LIST[s] * SIZE[c]));
    const act = Math.round(delivered * jitter(RATE[s]));
    rows.push([us(`${m}-${String(int(2, 27)).padStart(2, "0")}`), `${c}.${NAMES[s]}`, "sent", delivered, act]);
    count(s, "push", m, delivered * 0.0003 + act * CREDIT[s], act, delivered);
  }
  for (let i = 0; i < 5; i++) rows.push([us(`2026-1${int(0, 2)}-1${int(0, 9)}`), `uk.${pick(Object.values(NAMES))}`, "cancelled", int(8000, 20000), 0]);
  write("push_log.csv", [["date", "topic", "status", "delivered", "activated_7d"], ...shuffle(rows)]);
}
// SMS: priced for each part in local money
{
  const RATE = { students: 0.0118, parents: 0.0162, solo: 0.0139, batch: 0.0247, lapsed: 0.0066 };
  const LIST = { students: 7800, parents: 12500, solo: 9100, batch: 5200, lapsed: 15800 };
  const PART = { uk: 0.036, ie: 0.058, ca: 0.021 };
  const rows = [];
  for (const m of MONTHS) for (const s of SEGMENTS) for (const c of ["uk", "ie", ...(s === "batch" ? ["ca"] : [])]) {
    if (rnd() < 0.1) continue;
    const delivered = Math.round(jitter(LIST[s] * SIZE[c]));
    const parts = rnd() < 0.25 ? 2 : 1;
    const act = Math.round(delivered * jitter(RATE[s]));
    rows.push([`${m}-${String(int(2, 27)).padStart(2, "0")}`, c, s, delivered, parts, PART[c].toFixed(3), CUR[c], act]);
    count(s, "sms", m, delivered * parts * PART[c] * fx[m][CUR[c]] + act * CREDIT[s], act, delivered);
  }
  write("sms_invoices.csv", [["date", "country", "segment", "messages_delivered", "parts_per_message", "price_per_part", "currency", "activated_7d"], ...shuffle(rows)]);
}
// Social: campaign names, platform conversions next to the real ones, credit notes, an agency fee that is not in the export
{
  const NAMES = { students: "STU", parents: "PAR", solo: "SOLO", batch: "BATCH", lapsed: "WINBACK" };
  const CPA = { students: 5.1, parents: 7.3, solo: 6.2, batch: 8.8, lapsed: 11.4 };
  const rows = [];
  for (const m of MONTHS) for (const s of SEGMENTS) for (const c of COUNTRIES) {
    const gbp = jitter(1900 * SIZE[c], 0.35);
    const act = Math.round(gbp * 1.12 / jitter(CPA[s]));
    const spend = Number((gbp / fx[m][CUR[c]]).toFixed(2));
    const name = `${c.toUpperCase()}_${NAMES[s]}_${pick(["reels", "feed", "stories"])}_${m.replace("-", "")}`;
    const fmt = spend.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    rows.push([m, name, "ENDED", CUR[c], `"${fmt}"`, Math.round(act * jitter(1.7)), act]);
    count(s, "social", m, spend * fx[m][CUR[c]] * 1.12, act);
    if (rnd() < 0.08) {
      const back = Number((spend * 0.15).toFixed(2));
      rows.push([m, `${name}_CREDITNOTE`, "ENDED", CUR[c], `"-${back.toFixed(2)}"`, 0, 0]);
      count(s, "social", m, -back * fx[m][CUR[c]] * 1.12, 0);
    }
  }
  for (let i = 0; i < 5; i++) rows.push([pick(MONTHS), `UK_${pick(Object.values(NAMES))}_feed_pixeltest`, "TEST", "GBP", `"${int(20, 90)}.00"`, int(40, 90), int(30, 60)]);
  write("social_export.csv", [["month", "campaign", "status", "currency", "amount_spent", "platform_conversions", "activated_7d"], ...shuffle(rows)]);
}
// Search: cost in millionths and repeated on a line for each kind of conversion
{
  const NAMES = { students: "shared-house", parents: "family-dinners", solo: "cooking-for-one", batch: "batch-and-freeze" };
  const CPA = { students: 6.6, parents: 5.4, solo: 4.7, batch: 5.9 };
  const rows = [];
  for (const m of MONTHS) for (const s of Object.keys(NAMES)) for (const c of COUNTRIES) {
    const gbp = jitter(1500 * SIZE[c], 0.35);
    const act = Math.round(gbp / jitter(CPA[s]));
    const micros = Math.round(gbp / fx[m][CUR[c]] * 100) * 10000;
    const group = `${NAMES[s]} | ${c.toUpperCase()}`;
    const id = int(100000, 999999);
    rows.push([id, m, group, CUR[c], micros, "app_open", Math.round(act * jitter(2.4))]);
    rows.push([id, m, group, CUR[c], micros, "activated_7d", act]);
    count(s, "search", m, micros / 1e6 * fx[m][CUR[c]], act);
  }
  write("search_export.csv", [["row_id", "month", "ad_group", "currency", "cost_micros", "conversion_action", "conversions"], ...shuffle(rows)]);
}
// Lists: two snapshots, by area
{
  const AREAS = { uk: { England: 0.82, Scotland: 0.09, Wales: 0.06, "Northern Ireland": 0.03 }, ie: { Leinster: 0.55, Munster: 0.27, Connacht: 0.12, Ulster: 0.06 }, ca: { Ontario: 0.48, "British Columbia": 0.19, Alberta: 0.14, Quebec: 0.11, "Atlantic provinces": 0.08 } };
  const LIST = {
    email: { students: 24000, parents: 57000, solo: 43000, batch: 21500, lapsed: 70000 },
    push: { students: 16500, parents: 29000, solo: 22500, batch: 11800 },
    sms: { students: 8900, parents: 13800, solo: 10400, batch: 6900, lapsed: 17000 }
  };
  const rows = [];
  for (const day of ["2027-06-30", "2027-08-20"]) for (const c of COUNTRIES) for (const [area, share] of Object.entries(AREAS[c])) for (const [ch, sizes] of Object.entries(LIST)) for (const [s, n] of Object.entries(sizes)) {
    if (ch === "sms" && c === "ca" && s !== "batch") continue;
    const opted = Math.round(jitter(n * SIZE[c] * share * (day === "2027-06-30" ? 0.9 : 1), 0.06));
    rows.push([day, c, area, s, ch, opted, Math.round(opted * jitter(0.035, 0.6))]);
  }
  write("lists.csv", [["snapshot", "country", "area", "segment", "channel", "opted_in", "suppressed"], ...shuffle(rows)]);
}
console.log(JSON.stringify(clean, null, 1));
