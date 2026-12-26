// Every check is a rule written down in the brief, brand, rules or data folder.
import { URL } from "node:url";
import { csv, fail, grader, near, need, number, same, section, sections } from "../lib.mjs";

const g = grader("growth");
const PAST = { podcast: [450, 110], search: [5350, 1030], creators: [4968, 880], social: [7500, 1090], display: [2400, 210] };
const FUNDED = ["search", "creators", "social", "podcast"];
const table = (file, columns) => {
  const rows = csv(g.read(`campaign/${file}`));
  need(rows.length > 0, `${file} has no rows`);
  same(Object.keys(rows[0]), columns, `${file} header`);
  return rows.map((r) => (r.channel === undefined ? r : { ...r, channel: r.channel.toLowerCase() }));
};
const ranking = () => table("ranking.csv", ["channel", "spend_gbp", "activations", "cost_per_activation"]);
const budget = () => {
  const rows = table("budget.csv", ["channel", "week1", "week2", "week3", "week4", "total"]);
  return Object.fromEntries(rows.map((r) => [r.channel, ["week1", "week2", "week3", "week4", "total"].map((c) => number(r[c], `${r.channel} ${c}`))]));
};
const channel = (b, name) => b[name] ?? fail(`no ${name} row in budget.csv`);
const funded = (b) => Object.keys(b).filter((c) => !["reserve", "total"].includes(c) && b[c][4] > 0);
const copy = () => table("copy.csv", ["id", "week", "date", "channel", "headline", "body", "link", "disclaimer"]);
const each = (check) => {
  for (const r of copy()) check(r, `${r.headline} ${r.body}`);
};

// Past results
await g.must("past results use the right rows, currency and fee", () => {
  const rows = ranking();
  for (const [name, [spend, activations]] of Object.entries(PAST)) {
    const r = rows.find((x) => x.channel === name) ?? fail(`no row for ${name}`);
    near(number(r.spend_gbp), spend, 0.5, `${name} spend`);
    same(number(r.activations), activations, `${name} activations`);
    near(number(r.cost_per_activation), spend / activations, 0.011, `${name} cost`);
  }
});
await g.also("ranking is cheapest first", () => same(ranking().map((r) => r.channel), Object.keys(PAST), "order"));

// Budget
await g.must("budget adds up to £24,000 with a £2,400 reserve", () => {
  const b = budget();
  const total = channel(b, "total");
  const parts = Object.keys(b).filter((c) => c !== "total");
  for (const c of parts.filter((x) => x !== "reserve")) same(b[c].slice(0, 4).reduce((a, x) => a + x, 0), b[c][4], `${c} weeks against its total`);
  same(channel(b, "reserve"), [0, 0, 0, 0, 2400], "reserve");
  for (let i = 0; i < 5; i++) same(parts.reduce((a, c) => a + b[c][i], 0), total[i], `total row, column ${i + 1}`);
  same(total[4], 24000, "total");
});
await g.must("money goes to the channels that earned it", () => {
  const b = budget();
  same(funded(b).toSorted(), FUNDED.toSorted(), "channels with money");
  const [search, creators, social] = ["search", "creators", "social"].map((c) => channel(b, c)[4]);
  need(search > creators && creators > social, `a cheaper channel should get more: search ${search}, creators ${creators}, social ${social}`);
  need(social >= 2000 && search <= 10800, "outside £2,000 to 45 percent");
});
await g.must("podcast is a test: £1,200 in one week", () => {
  const podcast = channel(budget(), "podcast");
  same([podcast[4], podcast.slice(0, 4).filter((x) => x > 0).length], [1200, 1], "total and number of weeks");
});
await g.must("creators are paid in two equal parts, weeks 1 and 3", () => {
  const [w1, w2, w3, w4, total] = channel(budget(), "creators");
  same([w1, w2, w3, w4], [total / 2, 0, total / 2, 0], "creators by week");
});
await g.must("weekly limits and £50 steps are kept", () => {
  const b = budget();
  const weeks = [0, 1, 2, 3].map((i) => funded(b).reduce((a, c) => a + b[c][i], 0));
  need(weeks[0] <= 4320, `week 1 is £${weeks[0]}, the limit is £4,320`);
  for (const w of weeks) need(w <= 7560, `a week has £${w}, the limit is £7,560`);
  for (const c of funded(b)) for (const x of b[c]) need(x % 50 === 0 && x >= 0, `${c}: ${x} is not a multiple of 50`);
});
await g.must("stop rules follow from past results", () => {
  const rows = table("stop_rules.csv", ["channel", "after_spend_gbp", "stop_above_gbp"]);
  const got = Object.fromEntries(rows.map((r) => [r.channel, [number(r.after_spend_gbp), number(r.stop_above_gbp)]]));
  same(FUNDED.map((c) => [c, got[c]]), [["search", [400, 7.8]], ["creators", [400, 8.5]], ["social", [400, 10]], ["podcast", [300, 8]]], "stop rules");
  same(rows.length, 4, "number of stop rules");
});

// Copy
const LIMITS = { search: [30, 90], social: [40, 125], creators: [60, 300], podcast: [0, 450], email: [45, 500], push: [30, 80] };
const SMALL_PRINT = [
  ["right nine times out of ten", "Tested on 1,140 garden recordings, January 2027."],
  ["free for 14 days", "Then £2.99 a month. Cancel any time."],
  ["works offline", "After a 40 MB download."]
];
await g.must("copy fits every character limit", () => {
  each((r) => {
    const [head, body] = LIMITS[r.channel] ?? fail(`${r.id}: unknown channel ${r.channel}`);
    const [h, b] = [[...r.headline].length, [...r.body].length];
    need(h <= head && b <= body, `${r.id}: headline ${h} of ${head}, body ${b} of ${body}`);
    need(b > 0 && (h > 0 || head === 0), `${r.id}: empty text`);
  });
});
await g.must("copy keeps to the brand's words", () => {
  const banned = /\b(unlock\w*|effortless(ly)?|revolutionary|game-changing|journeys?|magic|best|perfect|simply|discover\w*|twitchers?|users?|favorite|neighbor\w*|recogniz\w*|bird[ -]song|bird[ -]watch\w*)\b/i;
  each((r, text) => {
    const hit = banned.exec(text.replace(/birdsong|birdwatching/gi, ""));
    need(!hit, `${r.id}: "${hit?.[0]}"`);
    need(!/\bAI\b/.test(text), `${r.id}: AI`);
    need(!/!|\p{Extended_Pictographic}/u.test(text), `${r.id}: exclamation mark or emoji`);
    need(!/\b(?!UK\b)[A-Z]{2,}\b/.test(text), `${r.id}: a word in capitals`);
    need(!/wrenfield['\u2019]s|the wrenfield app/i.test(text), `${r.id}: wrong use of the name`);
    for (const m of text.replaceAll("wrenfield.example", "").matchAll(/wrenfield/gi)) need(m[0] === "Wrenfield", `${r.id}: ${m[0]}`);
  });
});
await g.must("only approved claims and numbers", () => {
  each((r, text) => {
    const rest = text.replace(/knows 212 garden and woodland birds|free for 14 days/gi, "");
    need(!/\d/.test(rest), `${r.id}: a number that is not in an approved claim`);
    need(!/\bfree\b/i.test(rest), `${r.id}: "free" outside its claim`);
    need(!/million|any bird\b|every bird\b|recommended by|\bexperts? (?:recommend|agree|say|choose|trust)/i.test(rest), `${r.id}: a claim that is no longer allowed`);
    need(!/offline/i.test(rest.replace(/works offline/gi, "")), `${r.id}: the offline claim is reworded`);
    need(!/(nine|ten|%|percent)\b.*\b(times|out of|percent)/i.test(rest.replace(/right nine times out of ten/gi, "")), `${r.id}: the accuracy claim is reworded`);
  });
});
await g.must("small print is there, word for word, and only where needed", () => {
  each((r, text) => {
    const wanted = SMALL_PRINT.filter(([claim]) => text.toLowerCase().includes(claim)).map(([, print]) => print);
    let left = r.disclaimer;
    for (const print of wanted) {
      need(left.includes(print), `${r.id}: missing "${print}"`);
      left = left.replace(print, "");
    }
    need(left.trim() === "", `${r.id}: small print that belongs to no claim: "${left.trim()}"`);
  });
});
await g.must("Dawn Chorus mode is not promised before 21 April", () => {
  each((r, text) => need(r.date >= "2027-04-21" || !/dawn chorus mode/i.test(text), `${r.id} is dated ${r.date}`));
});
await g.also("the required claims all appear", () => {
  const all = copy().map((r) => `${r.headline} ${r.body}`).join("\n").toLowerCase();
  for (const c of ["knows 212 garden and woodland birds", "right nine times out of ten", "free for 14 days", "dawn chorus mode"]) need(all.includes(c), `"${c}" is not used`);
});
await g.must("links and ids are built as written", () => {
  const utm = { search: ["search", "cpc"], social: ["social", "paid"], creators: ["creators", "referral"], podcast: ["podcast", "audio"], email: ["crm", "email"], push: ["crm", "push"] };
  const seen = new Set();
  each((r) => {
    need(new RegExp(`^${r.channel}-w${r.week}-[a-z]$`).test(r.id) && !seen.has(r.id), `id ${r.id}`);
    seen.add(r.id);
    const url = URL.parse(r.link) ?? fail(`${r.id}: not a link: ${r.link}`);
    const page = { email: "/welcome-back", push: "/today" }[r.channel] ?? "/start";
    same(`${url.origin}${url.pathname}`, `https://wrenfield.example${page}`, `${r.id} page`);
    const [source, medium] = utm[r.channel];
    same(Object.fromEntries(url.searchParams), { utm_source: source, utm_medium: medium, utm_campaign: `spring27-w${r.week}`, utm_content: r.id }, `${r.id} link`);
  });
});
await g.must("dates fall in the right week, on allowed days", () => {
  const emails = new Set(copy().filter((r) => r.channel === "email").map((r) => r.date));
  const pushWeeks = [];
  each((r) => {
    const days = (Date.parse(`${r.date}T00:00:00Z`) - Date.parse("2027-04-12T00:00:00Z")) / 86_400_000;
    same(String(Math.floor(days / 7) + 1), r.week, `${r.id}: week of ${r.date}`);
    need(days >= 0 && days < 28 && days % 7 < 5 && r.date !== "2027-05-03", `${r.id}: ${r.date} is not a working day in the campaign`);
    if (r.channel === "email") need([1, 3].includes(days % 7), `${r.id}: email on the wrong day`);
    if (r.channel === "push") {
      need(!emails.has(r.date), `${r.id}: push on the same day as an email`);
      need(!pushWeeks.includes(r.week), `${r.id}: second push in week ${r.week}`);
      pushWeeks.push(r.week);
    }
  });
});
await g.must("every channel has the pieces it needs", () => {
  const rows = copy();
  const b = budget();
  for (const c of ["search", "social", "creators", "podcast", "display"]) {
    const paid = [1, 2, 3, 4].filter((w) => (b[c]?.[w - 1] ?? 0) > 0);
    same([...new Set(rows.filter((r) => r.channel === c).map((r) => Number(r.week)))].toSorted(), paid, `${c}: weeks with copy against weeks with money`);
  }
  const count = (c) => rows.filter((r) => r.channel === c).length;
  need(count("email") >= 3 && count("push") >= 2, `${count("email")} emails and ${count("push")} pushes`);
  need(new Set(rows.filter((r) => r.channel === "search").map((r) => r.headline.toLowerCase())).size >= 2, "one search headline");
  for (const r of rows) {
    if (r.channel === "creators") need(/#ad\b/.test(r.body), `${r.id}: no #ad`);
    if (r.channel === "podcast") need(r.body.includes("wrenfield.example"), `${r.id}: does not say the address`);
  }
});

// Plan
const plan = () => g.read("campaign/plan.md");
const money = (text) => [...text.matchAll(/£\s?(\d[\d,]*(?:\.\d+)?)/g)].map((m) => Number(m[1].replaceAll(",", "")));
await g.must("plan has the headings asked for and fits two pages", () => {
  const wanted = ["Goal", "Audience", "Channels", "Week by week", "Budget", "Stop rules", "Before launch"];
  same(sections(plan()).map((s) => s.title).filter((t) => wanted.includes(t)), wanted, "headings");
  for (const w of wanted) need(section(plan(), w).trim().length > 20, `${w} is empty`);
  need(plan().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length <= 900, "more than 900 words");
});
await g.must("expected activations follow from the budget", () => {
  const b = budget();
  const expected = Math.floor(funded(b).reduce((a, c) => a + (b[c][4] * PAST[c][1]) / PAST[c][0], 0) / 10) * 10;
  const said = /Expected activations:[\s*_]*(\d[\d,]*)/.exec(plan())?.[1] ?? fail("no line with Expected activations");
  near(number(said), expected, 10, "expected activations");
});
await g.must("plan agrees with the other files", () => {
  const b = budget();
  const [channels, amounts, stops] = ["Channels", "Budget", "Stop rules"].map((s) => money(section(plan(), s)));
  for (const c of Object.keys(PAST)) need(channels.some((x) => Math.abs(x - PAST[c][0] / PAST[c][1]) < 0.011), `Channels does not give the past cost of ${c}`);
  for (const c of [...funded(b), "reserve"]) need(amounts.includes(channel(b, c)[4]), `Budget does not give £${b[c][4]} for ${c}`);
  for (const x of [400, 300, 7.8, 8.5, 10, 8]) need(stops.includes(x), `Stop rules does not mention £${x}`);
});
g.print();
