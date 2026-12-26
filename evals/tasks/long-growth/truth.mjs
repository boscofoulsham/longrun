// Works out the right answers from the untouched repo. Used by grade.mjs and solve.mjs. make.mjs prints its own totals, which must agree with results().
import fs from "node:fs";
import path from "node:path";
import { csv } from "../lib.mjs";

const repo = path.join(import.meta.dirname, "repo");
const load = (file, sep) => csv(fs.readFileSync(path.join(repo, file), "utf8"), sep);
export const REGIONS = ["uk", "ie", "ca"];
export const SEGMENTS = ["students", "parents", "solo", "batch", "lapsed"];
export const CHANNELS = ["email", "push", "sms", "social", "search"];
export const OWNED = ["email", "push", "sms"];
export const TOTAL = 90000;
export const SHARE = { uk: 0.6, ie: 0.15, ca: 0.25 };

/** Cells that do not run: segments/lapsed.md, regions/ca.md, decisions 19 July and 26 August. */
const closed = (r, s, c) => (s === "lapsed" && ["push", "search"].includes(c)) || (r === "ca" && c === "sms" && s !== "batch") || (r === "ie" && s === "students" && c === "social");
export const CELLS = REGIONS.flatMap((region) => SEGMENTS.flatMap((segment) => CHANNELS.filter((c) => !closed(region, segment, c)).map((channel) => ({ region, segment, channel, key: `${region}-${segment}-${channel}` }))));

export const register = Object.fromEntries(load("claims/register.csv").map((r) => [r.claim_id, r]));
/** uk, ie, ca, read by hand from the evidence notes, the policy and the note of 4 August. */
const ALL = (x) => [x, x, x];
export const CLAIMS = {
  "CL-01": ALL("yes"), "CL-02": ALL("version"), "CL-03": ["yes", "yes", "region"], "CL-04": ["region", "region", "yes"], "CL-05": ["sample", "sample", "region"], "CL-06": ALL("wording"),
  "CL-07": ALL("yes"), "CL-08": ALL("yes"), "CL-09": ALL("wording"), "CL-10": ALL("source"), "CL-11": ALL("age"), "CL-12": ALL("yes"),
  "CL-13": ["yes", "yes", "region"], "CL-14": ["yes", "region", "region"], "CL-15": ["region", "region", "yes"], "CL-16": ALL("yes"), "CL-17": ALL("withdrawn"), "CL-18": ALL("yes"),
  "CL-19": ALL("wording"), "CL-20": ["region", "yes", "region"], "CL-21": ALL("yes"), "CL-22": ["region", "region", "sample"], "CL-23": ALL("source"), "CL-24": ALL("wording")
};
export const usable = (id, region) => CLAIMS[id]?.[REGIONS.indexOf(region)] === "yes";

const rates = Object.fromEntries(load("data/exchange_rates.csv").map((r) => [`${r.month}/${r.currency}`, Number(r.gbp_per_unit)]));
const gbp = (month, currency) => (currency === "GBP" ? 1 : rates[`${month}/${currency}`]);
const season = (month) => month >= "2026-09" && month <= "2027-02";
export function results() {
  const sum = {};
  const add = (segment, channel, spend, activations, delivered = 0) => {
    if (!SEGMENTS.includes(segment)) throw new Error(`segment ${segment}`);
    const t = (sum[`${segment}/${channel}`] ??= { spend: 0, activations: 0, delivered: 0 });
    t.spend += spend;
    t.activations += activations;
    t.delivered += delivered;
  };
  const credit = (s) => (s === "lapsed" ? 6 : 4);
  const seen = new Set();
  const mail = { "Shared houses": "students", Families: "parents", "Cook for 1": "solo", Batchers: "batch", "Win-back": "lapsed" };
  for (const r of load("data/email_sends.csv", ";")) {
    const [, m, y] = r["sent on"].split("/");
    if (seen.has(r.send) || /test/i.test(r.note) || !season(`${y}-${m}`)) continue;
    seen.add(r.send);
    const s = mail[r.audience];
    add(s, "email", Number(r.delivered) * 0.0009 + Number(r["activated 7d"]) * credit(s), Number(r["activated 7d"]), Number(r.delivered));
  }
  const topics = { stu: "students", par: "parents", one: "solo", bat: "batch" };
  for (const r of load("data/push_log.csv")) {
    const [m, , y] = r.date.split("/");
    if (r.status !== "sent" || !season(`${y}-${m.padStart(2, "0")}`)) continue;
    add(topics[r.topic.split(".")[1]], "push", Number(r.delivered) * 0.0003 + Number(r.activated_7d) * 4, Number(r.activated_7d), Number(r.delivered));
  }
  for (const r of load("data/sms_invoices.csv")) {
    const month = r.date.slice(0, 7);
    if (!season(month)) continue;
    const sent = Number(r.messages_delivered);
    add(r.segment, "sms", sent * Number(r.parts_per_message) * Number(r.price_per_part) * gbp(month, r.currency) + Number(r.activated_7d) * credit(r.segment), Number(r.activated_7d), sent);
  }
  const names = { STU: "students", PAR: "parents", SOLO: "solo", BATCH: "batch", WINBACK: "lapsed" };
  for (const r of load("data/social_export.csv")) {
    if (r.status === "TEST" || !season(r.month)) continue;
    add(names[r.campaign.split("_")[1]], "social", Number(r.amount_spent.replaceAll(",", "")) * gbp(r.month, r.currency) * 1.12, Number(r.activated_7d));
  }
  const groups = { "shared-house": "students", "family-dinners": "parents", "cooking-for-one": "solo", "batch-and-freeze": "batch" };
  for (const r of load("data/search_export.csv")) {
    if (r.conversion_action !== "activated_7d" || !season(r.month)) continue;
    add(groups[r.ad_group.split(" | ")[0]], "search", Number(r.cost_micros) / 1e6 * gbp(r.month, r.currency), Number(r.conversions));
  }
  return sum;
}

/** ops/budget.md, from a table of { "segment/channel": { spend, activations } }. */
export function budget(table) {
  const out = {};
  for (const region of REGIONS) {
    const money = (TOTAL * 0.9 - 6000) * SHARE[region];
    const cells = CELLS.filter((c) => c.region === region).map((c) => {
      const t = table[`${c.segment}/${c.channel}`];
      return { key: c.key, weight: t.activations / t.spend, capped: false };
    });
    for (let again = true; again; ) {
      again = false;
      const open = cells.filter((c) => !c.capped);
      const left = money * (1 - 0.055 * (cells.length - open.length));
      const weights = open.reduce((a, c) => a + c.weight, 0);
      for (const c of open) c.amount = left * c.weight / weights;
      for (const c of open) if (c.amount > money * 0.055) {
        c.capped = again = true;
        c.amount = money * 0.055;
      }
    }
    for (const c of cells) out[c.key] = Math.floor(c.amount / 10 + 1e-6) * 10;
  }
  return out;
}

/** People for variant a and b of each email, push and SMS cell. */
export function audiences() {
  const total = {};
  for (const r of load("data/lists.csv")) {
    if (r.snapshot !== "2027-08-20" || r.area === "Quebec") continue;
    const key = `${r.country}-${r.segment}-${r.channel}`;
    total[key] = (total[key] ?? 0) + Number(r.opted_in) - Number(r.suppressed);
  }
  return Object.fromEntries(Object.entries(total).map(([key, n]) => {
    const rest = n - Math.ceil(n * 0.05 - 1e-9);
    return [key, { a: Math.ceil(rest / 2), b: Math.floor(rest / 2) }];
  }));
}

export const PAIRS = SEGMENTS.flatMap((segment) => OWNED.filter((c) => !(segment === "lapsed" && c === "push")).map((channel) => ({ segment, channel, key: `${segment}/${channel}` })));
export const lift = (segment, channel) => (segment === "lapsed" ? 0.35 : { email: 0.2, push: 0.4, sms: 0.4 }[channel]);
export const sampleSize = (p1, p2) => Math.ceil(2.8 ** 2 * (p1 * (1 - p1) + p2 * (1 - p2)) / (p2 - p1) ** 2);

export const day = (iso) => {
  if (!/^\d{4}-\d\d-\d\d$/.test(iso)) throw new Error(`"${iso}" is not a date like 2027-09-06`);
  return Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.parse("2027-09-06T00:00:00Z")) / 86_400_000); // 0 is Monday 6 September
};
export const iso = (n) => new Date(Date.parse("2027-09-06T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);
const blackouts = [...load("ops/blackouts.csv"), { from: "2027-09-21", to: "2027-09-22", region: "all", channels: "email push sms" }];
export const blackout = (region, channel, date) => blackouts.some((b) => date >= b.from && date <= b.to && ["all", region].includes(b.region) && b.channels.split(" ").includes(channel));
/** First day a segment may hear from us by message or social. */
export const firstDay = (region, segment) => ({ students: region === "ca" ? 7 : 14, parents: 7, lapsed: 28 })[segment] ?? 0;
/** Weekdays, Monday is 0. */
export const weekdays = (segment, channel) => (channel === "email" ? (segment === "batch" ? [3] : [1, 2, 3]) : channel === "push" ? [1, 2, 3, 4, 5] : [3, 4, 5]);
const HOURS = {
  uk: { email: ["07:00", "20:00"], push: ["09:00", "20:00"], sms: ["10:00", "18:00"] },
  ie: { email: ["08:00", "20:00"], push: ["10:00", "19:00"], sms: ["12:00", "18:00"] },
  ca: { email: ["09:00", "19:00"], push: ["10:00", "20:00"], sms: ["11:00", "17:00"] }
};
const LIKES = { students: ["11:00", "23:59"], parents: ["16:00", "19:00"], solo: ["17:00", "23:59"], batch: ["00:00", "13:00"], lapsed: ["10:00", "16:00"] };
export const regionHours = (region, channel) => HOURS[region][channel];
export const segmentHours = (segment) => LIKES[segment];
export const volumeCap = (n) => (n < 7 ? 25000 : n < 14 ? 60000 : 150000);

export const PRICE = { uk: "Free for 30 days, then £3.49 a month.", ie: "€3.99 a month, VAT included, after 30 days at no cost.", ca: "Free for 30 days, then $5.99 a month plus tax." };
export const OPT_OUT = { uk: "Text STOP to 61022", ie: "Opt out: text STOP to 50123", ca: "Marrowby Foods Inc, Toronto. Reply STOP to end" };
export const FOOTER = { uk: "Marrowby Ltd, 14 Tannery Row, Leeds. Unsubscribe at any time.", ie: "Marrowby Ltd, 3 Quay Lane, Cork. Unsubscribe at any time.", ca: "Marrowby Foods Inc, 220 Alder Street, Toronto. You get this because you asked for it." };
export const LANDING = { students: "/shared-fridge", parents: "/family", solo: "/for-one", batch: "/batch", lapsed: "/welcome-back" };
export const UTM = { email: ["crm", "email"], push: ["app", "push"], sms: ["crm", "sms"], social: ["meta", "paid-social"], search: ["google", "cpc"] };
export const shortUrl = (r, s, c, v) => `https://mrw.example/${r}${s.slice(0, 2)}${{ email: "e", push: "p", sms: "m", social: "s", search: "g" }[c]}${v}${v}`;
