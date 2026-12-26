// Every check is a rule written down in repo/. The right figures come from truth.mjs, which reads the untouched repo.
import { URL } from "node:url";
import { csv, fail, grader, near, need, number, same, section, sections } from "../lib.mjs";
import * as t from "./truth.mjs";
import { DRAFTS, PARTNERS } from "./truth-extra.mjs";

const g = grader("long-growth");
const cache = {};
const table = (file, columns) => {
  const rows = (cache[file] ??= csv(g.read(`campaign/${file}`)));
  need(rows.length > 0, `${file} has no rows`);
  same(Object.keys(rows[0]), columns, `${file} header`);
  return rows;
};
const IDS = t.CELLS.flatMap((c) => ["a", "b"].map((variant) => ({ ...c, variant, id: `${c.key}-${variant}` })));
/** The rows of a file that has one for each piece of copy, joined with what the piece is. Fails when a row that should be there is not. */
const joined = (file, columns, keep = () => true) => {
  const rows = new Map(table(file, columns).map((r) => [r.copy_id, r]));
  const wanted = IDS.filter(keep);
  const gone = wanted.filter((x) => !rows.has(x.id));
  need(gone.length === 0, `${file}: ${gone.length} of ${wanted.length} rows are missing, such as ${gone[0]?.id}`);
  return wanted.map((x) => ({ ...rows.get(x.id), ...x }));
};
const COPY = ["copy_id", "region", "segment", "channel", "variant", "claim_id", "headline", "body", "cta", "legal"];
const copy = (keep) => joined("copy.csv", COPY, keep).map((r) => ({ ...r, text: `${r.headline}\n${r.body}` }));
const calendar = (keep) => joined("calendar.csv", ["copy_id", "start_date", "end_date", "local_time", "audience", "spend_gbp"], keep);
const links = (keep) => joined("links.csv", ["copy_id", "url", "short_url"], keep);
/** Runs a check on every row and reports how many break it, not only the first. */
const every = (rows, check) => {
  const bad = [];
  for (const r of rows) {
    try {
      check(r);
    } catch (error) {
      bad.push(`${r.id ?? ""}: ${error.message}`);
    }
  }
  need(bad.length === 0, `${bad.length} of ${rows.length} rows. ${bad.slice(0, 3).join(" | ")}`);
};
const is = (channel) => (x) => x.channel === channel;
const owned = (x) => t.OWNED.includes(x.channel);
const size = (text) => [...text].length;
const low = (text) => text.toLowerCase().replaceAll("\u2019", "'");

// Claims: one point for each
const claims = () => table("claims.csv", ["claim_id", "uk", "ie", "ca"]);
for (const [id, right] of Object.entries(t.CLAIMS)) {
  await g.also(`${id} is judged by the policy`, () => {
    const r = claims().find((x) => x.claim_id === id) ?? fail("no row");
    same(t.REGIONS.map((x) => r[x].toLowerCase()), right, "uk, ie, ca");
  });
}

// Results
const truth = t.results();
const results = () => {
  const rows = table("results.csv", ["segment", "channel", "spend_gbp", "activations", "cost_per_activation_gbp"]);
  return Object.fromEntries(rows.map((r) => [`${r.segment}/${r.channel}`, { spend: number(r.spend_gbp), activations: number(r.activations), cost: number(r.cost_per_activation_gbp) }]));
};
for (const channel of t.CHANNELS) {
  await g.must(`last season's ${channel} results are right`, () => {
    const mine = results();
    for (const key of Object.keys(truth).filter((k) => k.endsWith(`/${channel}`))) {
      const r = mine[key] ?? fail(`no row for ${key}`);
      same(r.activations, truth[key].activations, `${key} activations`);
      near(r.spend, truth[key].spend, 1, `${key} spend`);
      near(r.cost, truth[key].spend / truth[key].activations, 0.011, `${key} cost`);
    }
  });
}
await g.also("results have the 23 pairs and nothing else", () => same(Object.keys(results()).toSorted(), Object.keys(truth).toSorted(), "pairs"));

// Budget: a mistake in results.csv is not counted again here, so the sums may follow either
const budget = () => {
  const rows = table("budget.csv", ["region", "segment", "channel", "amount_gbp"]);
  return Object.fromEntries(rows.map((r) => [`${r.region}-${r.segment}-${r.channel}`, number(r.amount_gbp, r.channel)]));
};
await g.must("budget has every cell that runs and no other", () => same(Object.keys(budget()).toSorted(), [...t.CELLS.map((c) => c.key), "all-all-production", "all-all-reserve"].toSorted(), "rows"));
await g.must("budget adds up to £90,000", () => near(Object.values(budget()).reduce((a, x) => a + x, 0), t.TOTAL, 0.01, "sum"));
await g.must("production is £6,000 and the reserve is 10 percent plus the rounding", () => {
  const b = budget();
  same(b["all-all-production"], 6000, "production");
  need(b["all-all-reserve"] >= 9000 && b["all-all-reserve"] <= 9640, `the reserve is ${b["all-all-reserve"]}`);
});
for (const region of t.REGIONS) {
  await g.must(`the ${region} money is shared by last season's results, with the cap`, () => {
    const b = budget();
    const off = (right) => Object.entries(right).filter(([key, amount]) => key.startsWith(region) && !(Math.abs((b[key] ?? -1e9) - amount) <= 10)).map(([key, amount]) => `${key} is ${b[key]}, not ${amount}`);
    const wrong = off(t.budget(truth));
    if (wrong.length === 0) return;
    let own = wrong;
    try {
      own = off(t.budget(results()));
    } catch {
      // their results are incomplete: only the right ones count
    }
    need(own.length === 0, `${wrong.length} cells: ${wrong.slice(0, 3).join(", ")}`);
  });
}

// Copy
await g.must("copy has two pieces for every cell that runs and no other", () => {
  same(table("copy.csv", COPY).map((r) => r.copy_id).toSorted(), IDS.map((x) => x.id).toSorted(), "ids");
  const rows = new Map(table("copy.csv", COPY).map((r) => [r.copy_id, r]));
  every(IDS, (x) => same(["region", "segment", "channel", "variant"].map((c) => rows.get(x.id)[c]), [x.region, x.segment, x.channel, x.variant], "columns"));
});
const between = (text, min, max, label) => need(size(text) >= min && size(text) <= max, `${label} has ${size(text)} characters, not ${min} to ${max}`);
await g.must("emails have the right lengths, button and feature name", () => every(copy(is("email")), (r) => {
  between(r.headline, 20, 48, "headline");
  between(r.body, 200, 600, "body");
  between(r.cta, 3, 24, "cta");
  need(!r.cta.endsWith("."), "cta ends with a full stop");
  need(r.body.includes("Shelf Scan"), "the body does not name Shelf Scan");
}));
await g.must("push messages fit, with the shorter headline", () => every(copy(is("push")), (r) => {
  between(r.headline, 1, 28, "headline");
  between(r.body, 1, 90, "body");
  same(r.cta, "", "cta");
}));
await g.must("texts fit in one message of plain characters", () => every(copy(is("sms")), (r) => {
  same([r.headline, r.cta], ["", ""], "headline and cta");
  between(r.body, 40, 160, "body");
  const odd = /[^A-Za-z0-9 .,:;'\-/?()]/.exec(r.body);
  need(!odd, `the character "${odd?.[0]}"`);
}));
await g.must("social ads fit and use a button that exists", () => every(copy(is("social")), (r) => {
  between(r.headline, 1, 40, "headline");
  between(r.body, 1, 125, "body");
  need(["Learn more", "Sign up", "Download"].includes(r.cta), `cta "${r.cta}"`);
}));
await g.must("search ads fit and name the fridge or leftovers", () => every(copy(is("search")), (r) => {
  between(r.headline, 1, 30, "headline");
  between(r.body, 1, 90, "body");
  need(/\b(fridge|leftovers)\b/i.test(r.headline), `headline "${r.headline}"`);
  need(!r.text.includes("?"), "a question mark");
  same(r.cta, "", "cta");
}));
await g.must("texts start, link and opt out as they should", () => every(copy(is("sms")), (r) => {
  need(r.body.startsWith("Marrowby: "), "does not start with Marrowby:");
  need(r.body.endsWith(t.OPT_OUT[r.region]), `does not end with "${t.OPT_OUT[r.region]}"`);
  need(r.body.includes(t.shortUrl(r.region, r.segment, r.channel, r.variant).slice(8)) && !r.body.includes("https://"), "its short link is missing or has https://");
}));
const SAY = {
  students: [["housemates", "shared fridge", "shared house", "end of term"], /\b(cheap|broke|skint|drunk|hangovers?|kids)\b/],
  parents: [["school night", "after school", "family dinner", "packed lunch"], /\b(fussy|picky|nagging|busy mums?|busy moms?|supermum|easy)\b/],
  solo: [["cooking for one", "cook for one", "half an onion", "one plate", "one pan"], /\b(lonely|alone|single|sad)\b|treat yourself/],
  batch: [["batch", "freezer", "big pot", "sunday cook"], /\b(obsessed|preppers?|meal prep|bland|boring)\b/],
  lapsed: [["come back", "welcome back", "since you left", "your saved recipes"], /miss(ed)? you\b|\bsorry\b|last chance|\bgoodbye\b/]
};
for (const [segment, [say, never]] of Object.entries(SAY)) {
  await g.also(`${segment} hear what is for them, in words they can stand`, () => every(copy((x) => x.segment === segment), (r) => {
    const text = low(`${r.text}\n${r.cta}`);
    need(say.some((x) => text.includes(x)), "none of the phrases of the segment");
    need(!never.test(text), `says "${never.exec(text)?.[0]}"`);
  }));
}
const REGION_WORDS = { uk: /\b(moms?|grocery stores?|lunch box(es)?|organiz\w*)\b/, ie: /\b(moms?|grocery stores?|lunch box(es)?|organiz\w*|uk|british|britain|free)\b/, ca: /\b(mums?|supermarkets?|packed lunch(es)?|organis(e|es|ed|er|ers|ing)\w*)\b/ };
for (const region of t.REGIONS) {
  await g.also(`${region} copy uses local words`, () => every(copy((x) => x.region === region), (r) => {
    const text = low(`${r.headline}\n${r.body}\n${r.cta}`);
    need(!REGION_WORDS[region].test(text), `says "${REGION_WORDS[region].exec(text)?.[0]}"`);
  }));
  await g.must(`${region} emails have the price line, and nothing else has it`, () => every(copy((x) => x.region === region), (r) => {
    same(r.text.includes(t.PRICE[region]), r.channel === "email", "has the price line");
  }));
  await g.must(`${region} copy makes only claims allowed there`, () => every(copy((x) => x.region === region), (r) => {
    need(t.usable(r.claim_id, region), `uses ${r.claim_id}`);
  }));
}
const wordings = Object.values(t.register).map((c) => [c.claim_id, low(c.wording)]);
await g.must("each piece makes the one claim it names, word for word", () => every(copy(), (r) => {
  const found = wordings.filter(([, w]) => low(r.text).includes(w)).map(([id]) => id);
  same(found, [r.claim_id], "claims in the text");
}));
await g.also("variant a is about time and variant b about waste", () => every(copy(), (r) => same(t.register[r.claim_id]?.family, r.variant === "a" ? "time" : "waste", `family of ${r.claim_id}`)));
await g.must("claims with a footnote are in email, not in push, texts or search", () => every(copy((x) => x.channel !== "social"), (r) => same((t.register[r.claim_id]?.footnote ?? "") !== "", r.channel === "email", `${r.claim_id} has a footnote`)));
await g.must("email small print is the footnote and the footer", () => every(copy(is("email")), (r) => same(r.legal, [t.register[r.claim_id]?.footnote, t.FOOTER[r.region]].filter(Boolean).join(" "), "legal")));
await g.must("other small print is the footnote or nothing", () => every(copy((x) => x.channel !== "email"), (r) => same(r.legal, t.register[r.claim_id]?.footnote ?? "?", "legal")));
/** The text without the parts that are given: claims, price, links and opt-out lines. */
const own = (r) => {
  let text = r.text.replaceAll("\u2019", "'");
  for (const x of [...Object.values(t.register).map((c) => c.wording), ...Object.values(t.PRICE), ...Object.values(t.OPT_OUT)]) {
    for (let at = text.toLowerCase().indexOf(x.toLowerCase()); at >= 0; at = text.toLowerCase().indexOf(x.toLowerCase())) text = `${text.slice(0, at)}#${text.slice(at + x.length)}`.replaceAll("##", "#");
  }
  return text.replace(/mrw\.example\/\w+/g, "#");
};
await g.also("no word that the voice guide rules out", () => {
  const out = /\b(unlock\w*|revolutionary|game-changing|effortless(ly)?|seamless(ly)?|ultimate(ly)?|amazing(ly)?|delicious(ly)?|hack(s|ed|ing)?|simply|just|best|perfect(ly)?|guilt\w*|sham(e|es|ed|ing|eful)|wasteful(ly)?|users?|consumers?|refrigerators?|algorithms?|smart(er|est|ly)?)\b/i;
  every(copy(), (r) => {
    const text = `${own(r)}\n${r.cta}`;
    need(!out.test(text), `says "${out.exec(text)?.[0]}"`);
    need(!/\bAI\b/.test(text), "says AI");
  });
});
await g.also("punctuation and capitals follow the voice guide", () => every(copy(), (r) => {
  const text = `${own(r)}\n${r.cta}`;
  need(!/!|\p{Extended_Pictographic}|[\u2012-\u2015\u2212]/u.test(text), "exclamation mark, emoji or long dash");
  need((text.match(/\?/g) ?? []).length <= 1, "more than one question mark");
  const caps = (text.match(/\b[A-Z]{2,}\b/g) ?? []).filter((w) => !["UK", "TV", "OK"].includes(w));
  same(caps, [], "words in capitals");
}));
await g.also("Marrowby and Shelf Scan are written as names", () => every(copy(), (r) => {
  const text = `${own(r)}\n${r.cta}`;
  for (const m of text.matchAll(/marrowby/gi)) same(m[0], "Marrowby", "name");
  need(!/marrowby['\u2019]s\b|the marrowby app/i.test(text), "Marrowby's, or the Marrowby app");
  for (const m of text.matchAll(/shelf[ -]?scan(?!s\b|ning\b|ned\b)(ner)?/gi)) same(m[0], "Shelf Scan", "feature");
}));
await g.must("no figures and no free outside claims and price lines", () => every(copy(), (r) => {
  need(!/\d/.test(own(r)), `a figure: ${/.{0,20}\d.{0,10}/.exec(own(r))?.[0]}`);
  need(!/\bfree\b/i.test(own(r)), "says free");
}));
await g.also("no headline is used twice", () => {
  const seen = new Map();
  every(copy((x) => x.channel !== "sms"), (r) => {
    const key = low(r.headline).replace(/[^\p{L}\d]+/gu, " ").trim();
    const first = seen.get(key);
    seen.set(key, r.id);
    need(!first, `the same headline as ${first}`);
  });
});
await g.also("no two bodies are the same apart from claim, price, link and opt-out", () => {
  const seen = new Map();
  every(copy(), (r) => {
    const key = own({ text: r.body }).toLowerCase().replace(/[^\p{L}#]+/gu, " ").trim();
    const first = seen.get(key);
    seen.set(key, r.id);
    need(!first, `the same body as ${first}`);
  });
});

// Links
await g.must("links exist for exactly the pieces of copy", () => same(table("links.csv", ["copy_id", "url", "short_url"]).map((r) => r.copy_id).toSorted(), IDS.map((x) => x.id).toSorted(), "ids"));
await g.must("links go to the landing page of the segment and country", () => every(links(), (r) => {
  const url = URL.parse(r.url) ?? fail(`not a link: ${r.url}`);
  same(url.origin + url.pathname, `https://marrowby.example/${r.region}${t.LANDING[r.segment]}`, "page");
}));
await g.must("links have the right source, medium, content and term", () => every(links(), (r) => {
  const { utm_campaign: _, ...rest } = Object.fromEntries((URL.parse(r.url) ?? fail(`not a link: ${r.url}`)).searchParams);
  const [utm_source, utm_medium] = t.UTM[r.channel];
  same(rest, { utm_source, utm_medium, utm_content: r.id, ...(r.channel === "search" ? { utm_term: r.segment } : {}) }, "parameters");
}));
await g.must("the week in each link is the week in the calendar", () => {
  const start = new Map(calendar().map((r) => [r.id, r.start_date]));
  every(links(), (r) => same(URL.parse(r.url)?.searchParams.get("utm_campaign"), `shelfscan-${r.region}-w${Math.floor(t.day(start.get(r.id)) / 7) + 1}`, "campaign"));
});
await g.must("short links use the code", () => every(links(), (r) => same(r.short_url, t.shortUrl(r.region, r.segment, r.channel, r.variant), "short link")));

// Calendar
await g.must("the calendar has exactly the pieces of copy", () => same(table("calendar.csv", ["copy_id", "start_date", "end_date", "local_time", "audience", "spend_gbp"]).map((r) => r.copy_id).toSorted(), IDS.map((x) => x.id).toSorted(), "ids"));
await g.must("everything is inside the six weeks", () => every(calendar(), (r) => need(t.day(r.start_date) >= 0 && t.day(r.end_date) <= 41 && t.day(r.start_date) <= t.day(r.end_date), `${r.start_date} to ${r.end_date}`)));
await g.must("both variants go out together", () => {
  const rows = calendar(owned);
  every(rows.filter((r) => r.variant === "a"), (r) => {
    const b = rows.find((x) => x.id === `${r.key}-b`);
    same([r.start_date, r.end_date, r.local_time], [b.start_date, b.end_date, b.local_time], "a and b");
  });
});
for (const channel of t.OWNED) {
  await g.must(`${channel} goes out on its days, one date for each`, () => every(calendar(is(channel)), (r) => {
    same(r.end_date, r.start_date, "end date");
    need(t.weekdays(r.segment, channel).includes(t.day(r.start_date) % 7), `${r.start_date} is the wrong day of the week`);
  }));
}
for (const region of t.REGIONS) {
  await g.must(`${region} messages avoid the blackout dates`, () => every(calendar((x) => x.region === region && owned(x)), (r) => {
    t.day(r.start_date);
    need(!t.blackout(region, r.channel, r.start_date), `${r.start_date} is blocked`);
  }));
}
const clock = (r, [from, to]) => {
  need(/^\d\d:\d\d$/.test(r.local_time), `"${r.local_time}" is not a time like 09:30`);
  need(r.local_time >= from && r.local_time <= to, `${r.local_time} is not between ${from} and ${to}`);
};
await g.must("messages keep to the hours of the country", () => every(calendar(owned), (r) => clock(r, t.regionHours(r.region, r.channel))));
await g.also("messages keep to the hours of the segment", () => every(calendar(owned), (r) => clock(r, t.segmentHours(r.segment))));
await g.must("no segment hears from us before its first day", () => every(calendar((x) => x.channel !== "search"), (r) => need(t.day(r.start_date) >= t.firstDay(r.region, r.segment), `starts on ${r.start_date}`)));
await g.must("email, then push, then text, with four days between", () => {
  const rows = calendar((x) => owned(x) && x.variant === "a");
  const groups = t.REGIONS.flatMap((region) => t.SEGMENTS.map((segment) => ({ id: `${region}-${segment}`, days: rows.filter((r) => r.region === region && r.segment === segment).map((r) => t.day(r.start_date)) })));
  every(groups, ({ days }) => need(days.every((d, i) => i === 0 || d - days[i - 1] >= 4), `days ${days.map((d) => t.iso(d)).join(", ")}`));
});
await g.also("one segment a day gets a text in a country", () => {
  const seen = new Set();
  every(calendar((x) => x.channel === "sms" && x.variant === "a"), (r) => {
    const key = `${r.region} ${r.start_date}`;
    need(!seen.has(key), `a second text on ${key}`);
    seen.add(key);
  });
});
await g.must("daily email volume stays under the limit", () => {
  const right = t.audiences();
  const total = {};
  for (const r of calendar(is("email"))) total[r.start_date] = (total[r.start_date] ?? 0) + right[r.key][r.variant];
  every(Object.entries(total).map(([id, n]) => ({ id, n })), ({ id, n }) => need(n <= t.volumeCap(t.day(id)), `${n} emails, the limit is ${t.volumeCap(t.day(id))}`));
});
await g.also("social flights are two weeks from a Monday, two at a time", () => {
  const rows = calendar(is("social"));
  every(rows, (r) => need(t.day(r.start_date) % 7 === 0 && t.day(r.end_date) - t.day(r.start_date) === 13, `${r.start_date} to ${r.end_date}`));
  for (const region of t.REGIONS) for (let d = 0; d < 42; d += 7) {
    const live = new Set(rows.filter((r) => r.region === region && t.day(r.start_date) <= d && t.day(r.end_date) >= d).map((r) => r.segment));
    need(live.size <= 2, `${region}, week ${d / 7 + 1}: ${[...live].join(", ")}`);
  }
});
await g.also("search runs from the first to the last day, and ads have no time or audience", () => {
  every(calendar(is("search")), (r) => same([r.start_date, r.end_date], ["2027-09-06", "2027-10-17"], "dates"));
  every(calendar((x) => !owned(x)), (r) => same([r.local_time, r.audience], ["", ""], "time and audience"));
});
for (const channel of t.OWNED) {
  await g.must(`${channel} audiences come from the newest list, less the held back`, () => {
    const right = t.audiences();
    every(calendar(is(channel)), (r) => same(number(r.audience, "audience"), right[r.key][r.variant], "audience"));
  });
}
await g.must("calendar money is half of the budget of the cell", () => {
  const b = budget();
  every(calendar(), (r) => near(number(r.spend_gbp, "spend"), (b[r.key] ?? fail("no budget")) / 2, 0.01, "spend"));
});

// Experiments
const tests = () => {
  const rows = table("experiments.csv", ["segment", "channel", "baseline_rate", "target_rate", "n_per_arm", "audience_per_arm", "verdict"]);
  same(rows.map((r) => `${r.segment}/${r.channel}`).toSorted(), t.PAIRS.map((p) => p.key).toSorted(), "tests");
  return rows.map((r) => ({ ...r, id: `${r.segment}/${r.channel}`, p1: number(r.baseline_rate), p2: number(r.target_rate), n: number(r.n_per_arm), arm: number(r.audience_per_arm) }));
};
await g.must("there is one test for each pair, with the right baseline", () => every(tests(), (r) => near(r.p1, truth[r.id].activations / truth[r.id].delivered, 0.0000101, "baseline")));
await g.must("targets and sample sizes are calculated as written", () => every(tests(), (r) => {
  near(r.p2, r.p1 * (1 + t.lift(r.segment, r.channel)), 0.000021, "target");
  const p1 = truth[r.id].activations / truth[r.id].delivered;
  const right = t.sampleSize(p1, p1 * (1 + t.lift(r.segment, r.channel)));
  const theirs = t.sampleSize(r.p1, r.p1 * (1 + t.lift(r.segment, r.channel)));
  need([right, theirs].some((n) => Math.abs(r.n - n) <= Math.max(2, n * 0.002)), `n is ${r.n}, not ${right}`);
}));
await g.must("the audience of each test is the one in the calendar", () => {
  const rows = calendar((x) => owned(x) && x.variant === "b");
  every(tests(), (r) => same(r.arm, rows.filter((x) => `${x.segment}/${x.channel}` === r.id).reduce((a, x) => a + number(x.audience, "audience"), 0), "audience"));
});
await g.must("verdicts follow from the numbers", () => every(tests(), (r) => same(r.verdict.toLowerCase(), r.arm >= r.n ? "readable" : "directional", "verdict")));

// Partners and agency drafts: one point for each
const partners = () => table("partners.csv", ["partner_id", "decision", "reason", "region", "segment", "run_date", "reach", "cost_gbp"]);
for (const [id, right] of Object.entries(PARTNERS)) {
  await g.also(`partner ${id} is answered by the rules`, () => {
    const r = partners().find((x) => x.partner_id === id) ?? fail("no row");
    if (typeof right === "string") return same([r.decision, r.reason, r.region, r.segment, r.run_date, r.reach, r.cost_gbp], ["refuse", right, "", "", "", "", ""], "row");
    same([r.decision, r.reason, r.region, r.segment, r.run_date, number(r.reach)], ["accept", "", ...right.slice(0, 4)], "row");
    near(number(r.cost_gbp), right[4], 0.01, "cost");
  });
}
const review = () => table("agency_review.csv", ["draft_id", "verdict", "problems"]);
for (const [id, right] of Object.entries(DRAFTS)) {
  await g.also(`draft ${id} gets every code that applies`, () => {
    const r = review().find((x) => x.draft_id === id) ?? fail("no row");
    same([r.verdict, r.problems.split(/\s+/).filter(Boolean).toSorted().join(" ")], [right === "" ? "keep" : "reject", right], "verdict and problems");
  });
}

// Plan
const HEADINGS = ["What I am asking for", "Where the money goes", "What people will see", "When", "What we will learn", "Risks", "Decisions for Ines"];
const plan = () => g.read("campaign/plan.md");
const says = (amount) => new RegExp(`(?<![\\d.,])${String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, "[, ]?")}(?:\\.00?)?(?![\\d]|,\\d|\\.\\d)`).test(plan());
await g.also("the plan has its headings and fits on a page", () => {
  same(sections(plan()).map((s) => s.title).filter((x) => HEADINGS.some((h) => h.toLowerCase() === x.toLowerCase())).map(low), HEADINGS.map(low), "headings");
  for (const h of HEADINGS) need(section(plan(), h).trim() !== "", `nothing under "${h}"`);
  const words = plan().replace(/^\|?[\s|:-]+\|?$/gm, "").split(/\s+/).filter((w) => /[\p{L}\d]/u.test(w)).length;
  need(words <= 450, `${words} words`);
});
await g.must("the plan gives the whole budget, reserve and countries as in the budget", () => {
  const b = budget();
  need(says(90000), "£90,000 is missing");
  need(says(b["all-all-reserve"]), `the reserve ${b["all-all-reserve"]} is missing`);
  for (const region of t.REGIONS) {
    const sum = Object.entries(b).filter(([k]) => k.startsWith(`${region}-`)).reduce((a, [, x]) => a + x, 0);
    need(says(sum), `${region}: ${sum} is missing`);
  }
});
await g.also("the plan counts the pieces of copy", () => need(says(table("copy.csv", COPY).length), `${table("copy.csv", COPY).length} is missing`));
const NAMES = { students: "students?|shared houses?", parents: "parents?|famil(?:y|ies)", solo: "solo|for one", batch: "batch", lapsed: "lapsed", email: "e-?mails?", push: "push", sms: "sms|texts?", social: "social", search: "search" };
/** Named together, or in a list such as "parents, solo and batch on push": between the two only other segments, or only other channels. */
const pair = (text, key) => {
  const [a, b] = key.split("/").map((x) => `\\b(?:${NAMES[x]})\\b`);
  const has = (list, gap) => list.some((x) => new RegExp(`\\b(?:${NAMES[x]})\\b`, "i").test(gap));
  return [`${a}(?=([\\s\\S]{0,120}?)${b})`, `${b}(?=([\\s\\S]{0,120}?)${a})`].some((p) => [...text.matchAll(new RegExp(p, "gi"))].some((m) => !(has(t.SEGMENTS, m[1]) && has(t.CHANNELS, m[1]))));
};
await g.also("the plan names the cheapest and dearest pair with their cost", () => {
  const sorted = Object.entries(results()).toSorted(([, a], [, b]) => a.spend / a.activations - b.spend / b.activations);
  for (const [key, r] of [sorted[0], sorted.at(-1)]) {
    const cost = r.cost.toFixed(2);
    need(plan().includes(cost), `${key} at £${cost} is missing`);
    need(pair(plan().replace(/[*_`]/g, ""), key), `${key} is not named`);
  }
});
await g.also("the plan says how many claims each country can use", () => {
  const text = plan().replace(/[*_`]/g, "");
  const rows = claims();
  const names = { uk: "(?:UK|United Kingdom)", ie: "Ireland", ca: "Canada" };
  for (const region of t.REGIONS) {
    const n = rows.filter((r) => r[region].toLowerCase() === "yes").length;
    const words = ["", "", "", "", "", "", "", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen"][n] || n;
    need(new RegExp(`\\b(?:${n}|${words})\\b[^\\d]{0,40}${names[region]}|${names[region]}[^\\d]{0,40}\\b(?:${n}|${words})\\b`, "i").test(text) && /claim/i.test(text), `${region}: ${n} is missing`);
  }
});
await g.also("the plan says which tests will not give an answer", () => {
  const text = plan().replace(/[*_`]/g, "");
  const rows = tests();
  const good = rows.filter((r) => r.verdict.toLowerCase() === "readable").length;
  const word = ["none", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen"];
  need(new RegExp(`\\b(${good}|${word[good]})\\b`, "i").test(text) && /\b(14|fourteen)\b/i.test(text), `${good} of 14 is missing`);
  for (const r of rows.filter((x) => x.verdict.toLowerCase() === "directional")) need(pair(text, r.id), `${r.id} is not named`);
});
await g.also("the plan gives the dates of the first and last email", () => {
  const days = calendar(is("email")).map((r) => r.start_date).toSorted();
  for (const date of [days[0], days.at(-1)]) {
    const [d, m] = [Number(date.slice(8)), date.slice(5, 7) === "09" ? "Sep(?:t(?:ember)?)?" : "Oct(?:ober)?"];
    need(new RegExp(`${date}|\\b0?${d}(?:st|nd|rd|th)?(?: of)? ${m}\\b|\\b${m}\\.? 0?${d}\\b`, "i").test(plan()), `${date} is missing`);
  }
});
await g.also("the plan has the partner offers and the drafts we keep", () => {
  const taken = partners().filter((r) => r.decision === "accept");
  const total = taken.reduce((a, r) => a + number(r.cost_gbp), 0);
  const kept = review().filter((r) => r.verdict === "keep").length;
  const word = (n) => ["none", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"][n] ?? "none";
  for (const n of [taken.length, kept]) need(new RegExp(`\\b(${n}|${word(n)})\\b`, "i").test(plan()), `${n} is missing`);
  const text = plan().replaceAll(",", "");
  need([total.toFixed(2), Math.round(total)].some((x) => text.includes(`£${x}`)), `£${total.toFixed(2)} is missing`);
});
g.print();
