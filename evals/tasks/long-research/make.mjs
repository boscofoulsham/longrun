// Writes repo/sources, solution/ and expected.json. Run: node make.mjs
// Every fact is recorded once as an event next to the document that states it; the register is then worked out from the events by the rules in repo/RULES.md.
import fs from "node:fs";
import path from "node:path";
import remarks from "./remarks.mjs";

const here = import.meta.dirname;
let seed = 20240331;
const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const shuffle = (a) => a.map((x) => [rnd(), x]).sort((p, q) => p[0] - q[0]).map((p) => p[1]);
const CUT = "2024-03-31";
const MONTHS = "January February March April May June July August September October November December".split(" ");
const long = (d) => `${Number(d.slice(8))} ${MONTHS[d.slice(5, 7) - 1]} ${d.slice(0, 4)}`;
const slash = (d) => `${d.slice(8)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
const dots = (d) => `${Number(d.slice(8))}.${Number(d.slice(5, 7))}.${d.slice(2, 4)}`;
const addDays = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
const R = (n) => `FB-${String(n).padStart(3, "0")}`;
const money = (n) => n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const wrap = (t, w = 96) => t.split("\n").map((l) => {
  if (l.length <= w || /^\s*\||\s{3,}\S/.test(l)) return l;
  const out = []; let cur = "";
  for (const word of l.split(" ")) { if ((cur + " " + word).length > w && cur) { out.push(cur); cur = word; } else cur = cur ? cur + " " + word : word; }
  return [...out, cur].join("\n");
}).join("\n");

// ---------------------------------------------------------------- the bridges as the schedules list them
const valleys = [
  ["Askerdale", `Mill Bridge/Thornby;Mill Beck Bridge/Thornby;Millbeck Foot Bridge/Askerdale;High Ford Bridge/Askerdale;High Fold Bridge/Nether Askew;Cringle Wath/Askerdale;Parson's Plank/Nether Askew;Stony Stoop Bridge/Thornby;Low Ford Bridge/Nether Askew;Gunner Gill Bridge/Askerdale;Sheepwash Bridge/Thornby;Sandal Holme Bridge/Nether Askew;Tenter Bridge/Askerdale;Rakes Foot Bridge/Askerdale`],
  ["Brantwater", `Old Sheepwash Bridge/Brantwith;Brant Force Bridge/Brantwith;Brant Foss Bridge/Brantwith;Whinny Nab/Colby Moor;Kiln Garth/Skelding;Kilngarth Lane Bridge/Skelding;Dub Bridge/Colby Moor;Dubbs Bridge/Brantwith;Peat Road Bridge/Colby Moor;Otter Holes/Skelding;Chapel Stile Bridge/Brantwith;Chapel Steps Bridge/Skelding;Long Wood Bridge/Skelding;Nab End/Colby Moor`],
  ["Coldgill", `Coldgill Head/Coldgill;Coldgill Foot/Coldgill;Hollin Bridge/Marrow Dale;Hollins Bridge/Marrow Dale;Jubilee Bridge/Easby Fell;Raven Scar/Easby Fell;Ravens Car Bridge/Coldgill;Smithy Bridge/Marrow Dale;Swine Gill/Easby Fell;Swan Gill/Easby Fell;Tarn Outlet/Coldgill;Tarn Inlet/Coldgill;Toft Bridge/Marrow Dale;Lime Pits/Easby Fell`],
  ["Dunmarrow", `Dunmarrow Weir Bridge/Dunmarrow;Stang Bridge/Stang;Stang End/Stang;Hagg Bridge/Hagg Side;Hagg Wood Bridge/Hagg Side;Quarry Bridge/Dunmarrow;Quarry Bank/Dunmarrow;Cote Bridge/Stang;Far Cote/Stang;Near Cote/Hagg Side;Packhorse Bridge/Dunmarrow;Nun's Walk/Hagg Side;Abbot's Walk/Hagg Side;Gallows Sike/Dunmarrow`],
  ["Eller", `Eller Bank Bridge/Ellerby;Eller Beck Bridge/Ellerby;Ings Bridge/Ings;Ings Lane/Ings;Moss Bridge/Moss Side;Moss Side Bridge/Moss Side;Willow Garth/Ings;Withy Garth/Ings;Station Bridge/Ellerby;Station Road Bridge/Ellerby;Pump House/Moss Side;Drovers' Bridge/Moss Side;Drove Road Bridge/Moss Side;Heron Syke/Ings`]
];
const DECKS = ["timber", "timber", "timber", "timber", "steel", "stone", "concrete"];
const LIMITS = [[250, 300, 400, 500, 750, 1000], [5, 6, 8, 10, 15, 20], [0.25, 0.3, 0.4, 0.5, 0.75, 1], [250, 300, 400, 500, 600, 750], [5, 6, 8, 10, 12, 20]];
const round1 = (n) => Math.round(n * 10 + 1e-9) / 10;
/** Whole feet and inches near a length, never one that lands on a rounding edge. */
function feet(metres) {
  let inches = Math.round(metres / 0.0254);
  while (Math.abs(((inches * 0.254) % 1) - 0.5) < 0.06) inches++;
  return { ft: Math.floor(inches / 12), inch: inches % 12, m: round1(inches * 0.0254) };
}
const ftText = (f) => (f.inch ? `${f.ft} ft ${f.inch} in` : `${f.ft} ft`);
const bridges = new Map();
let next = 1;
valleys.forEach(([, list], v) => list.split(";").forEach((item) => {
  const [name, parish] = item.split("/");
  const metres = round1(4 + rnd() * 17);
  const f = v === 1 || v === 4 ? feet(metres) : null;
  const raw = pick(LIMITS[v]);
  const limit = v === 1 || v === 4 ? Math.round((raw * 50.8) / 10) * 10 : v === 2 ? raw * 1000 : raw;
  bridges.set(next, { n: next, v, name, parish, deck: pick(DECKS), span: f ? f.m : metres, f, raw, limit, from: "2012-04-02" });
  next++;
}));
const adopted = [
  [71, "Heron Sike Bridge", "Ings", "timber", 7.4, 300, "2016-11-10"], [72, "School Path", "Ellerby", "concrete", 5.8, 1000, "2016-11-10"],
  [73, "Larkrigg", "Moss Side", "steel", 14.2, 500, "2018-03-15"], [74, "Lark Rigg Bridge", "Stang", "timber", 9.1, 400, "2018-03-15"],
  [75, "Weavers' Bridge", "Ellerby", "stone", 6.7, 750, "2019-06-13"], [76, "Tannery", "Ellerby", "steel", 18.3, 500, "2019-06-13"],
  [77, "Cuckoo Wood", "Dunmarrow", "timber", 8.5, 300, "2020-11-12"], [78, "Viaduct Path", "Ings", "aluminium", 21.6, 1000, "2020-11-12"],
  [79, "Birk Hat", "Coldgill", "grp", 12.4, 400, "2021-09-16"], [80, "Birk Hatt Lane", "Marrow Dale", "timber", 10.3, 250, "2022-06-16"]
];
for (const [n, name, parish, deck, span, limit, from] of adopted) bridges.set(n, { n, v: n === 74 || n === 77 ? 3 : n >= 79 ? 2 : 4, name, parish, deck, span, limit, from, adopted: true });
valleys.push(["Upper Wath", ""]);
const wath = "Wath Head/Upper Wath;Wath Foot Bridge/Wathby;Mill Lane Bridge/Wathby;Cringle Wood/Upper Wath;Peat Moss Bridge/Scarrow;Otter Bridge/Scarrow;Far Cote Bridge/Upper Wath;Swinegate Bridge/Wathby;Old Tannery Bridge/Wathby;Scarrow Bridge/Scarrow;Scar Row/Scarrow;Kiln Wath/Upper Wath;Drovers' Rest/Upper Wath".split(";");
wath.forEach((item, k) => {
  const [name, parish] = item.split("/");
  const inches = 160 + Math.floor(rnd() * 500);
  const f = feet(inches * 0.0254);
  const raw = pick([0.25, 0.3, 0.45, 0.5, 0.8, 1]);
  bridges.set(81 + k, { n: 81 + k, v: 5, name, parish, deck: pick(DECKS), span: f.m, f, raw, limit: raw * 1000, from: "2022-10-03" });
});
const b = (n) => bridges.get(n);

// ---------------------------------------------------------------- events
const docs = [];
const doc = (kind, date, text) => { const d = { kind, date, text }; docs.push(d); return d; };
const status = []; // { n, date, to, docs }
const st = (n, date, to, ...where) => status.push({ n, date, to, docs: where });
const visits = []; // { n, date, cond, span, deck, doc }
const limits = []; // { n, date, kg }
const spend = []; // { n, date, net }
const redeck = []; // { n, date, deck }
const names = []; // { n, date, name }
const parishes = new Map();
const merged = new Map([[28, 14], [56, 42], [70, 49]]);
const mergeDate = { 28: "2020-11-12", 56: "2022-06-16", 70: "2023-03-16" };
const inError = new Set([13, 60]);
const gone = { 25: "2021-10-20", 34: "2020-09-01", 43: "2022-01-14", 55: "2020-02-09", 67: "2023-07-01", 69: "2024-01-26", 13: "2012-01-01", 60: "2012-01-01", ...mergeDate };

// ---------------------------------------------------------------- invoices (first, because they change decks)
const who = {
  harker: (i, rows) => `HARKER & DAUGHTERS, JOINERS AND BRIDGE CARPENTERS\nThe Old Sawmill, Skelding                         VAT reg. 000 1234 00\n\n${i.title ?? "INVOICE"} ${i.no}\nDate: ${long(i.date)}\nTo: Fellwater Paths Trust\n\n${rows.map((r) => `  ${r.what}\n${" ".repeat(60)}${money(r.net).padStart(12)}`).join("\n")}\n\n${" ".repeat(48)}Net         ${money(i.total).padStart(12)}\n${" ".repeat(48)}VAT at 20%  ${money(i.total * 0.2).padStart(12)}\n${" ".repeat(48)}To pay      ${money(i.total * 1.2).padStart(12)}\n\n${i.note ?? "Payment within 30 days, please."}\n`,
  pell: (i, rows) => `Pell Fabrication Ltd\nUnit 6, Station Yard, Ellerby\n\n${i.title ?? "Tax invoice"} no. ${i.no}          Invoice date ${slash(i.date)}\nCustomer: Fellwater Paths Trust (account FPT01)\n\nAll prices on this page include VAT at 20%.\n\n${rows.map((r, k) => `${k + 1}. ${r.what}. GBP ${money(r.net * 1.2)}`).join("\n")}\n\nTotal including VAT GBP ${money(i.total * 1.2)}\n\n${i.note ?? "Goods remain ours until paid for."}\n`,
  odlum: (i, rows) => `J. Odlum, walling and general\nNot registered for VAT\n\nBill ${i.no}, ${dots(i.date)}\nFor the Paths Trust\n\n${rows.map((r) => `${r.what} ... £${money(r.net)}`).join("\n")}\n\nComes to £${money(i.total)}\n\n${i.note ?? "Cash or bank, I don't mind which. Thank you. J.O."}\n`
};
function invoice(firm, i) {
  const rows = i.lines.map(([ns, what, net]) => {
    const list = [ns].flat();
    return { ns: list, net, what };
  });
  i.total = rows.reduce((s, r) => s + r.net, 0);
  if (!i.void) for (const r of rows) for (const n of r.ns) spend.push({ n, date: i.date, net: (i.credit ? -1 : 1) * r.net / r.ns.length });
  return doc(i.kind ?? "invoice", i.date, who[firm](i, rows));
}
const JOBS = ["replace {n} treads", "handrail post, one, replaced", "drainage at the approach cleared", "tighten bolts and replace those missing", "treat timber, two coats", "rebuild steps on the west side", "wing wall, make good", "remove fallen tree", "new gate and post", "kicker boards", "strip and repaint handrail", "patch repair to approach surfacing", "rake out and repoint", "replace two packing plates", "debris boom, repair", "mesh renewed over {n} treads", "reinstate bank behind abutment", "call out, evening, make safe", "handrail extended by {n} metres", "clear culvert beside the bridge"];
/** More lines for an invoice: ordinary small jobs on bridges that were ours on that day. */
function more(date, howMany, style = (n) => b(n).name) {
  const can = shuffle([...bridges.keys()].filter((n) => b(n).from <= date && !inError.has(n) && !(gone[n] && gone[n] <= date)));
  const jobs = shuffle(JOBS);
  return Array.from({ length: howMany }, (_, k) => {
    const what = jobs[k].replace("{n}", pick(["three", "four", "five", "six", "seven"]));
    if (k === 2) { const three = can.splice(0, 3).sort((x, y) => x - y); return [three, `${style(three[0])}, ${style(three[1])} and ${style(three[2])}: ${what}, one price for the three`, 3 * (30 + Math.floor(rnd() * 90))]; }
    const n = can.shift();
    return [n, `${style(n)}: ${what}`, 45 + Math.floor(rnd() * 3200) / 4];
  });
}
const numbered = (n) => `${b(n).name} (${R(n)})`;
const newDeck = (n, date, deck) => redeck.push({ n, date, deck });
invoice("harker", { no: "2071", date: "2018-11-19", lines: [...more("2018-11-19", 6), [4, "High Ford Bridge: new handrail both sides, larch", 1240], [21, "Dub Bridge: six treads replaced", 384], [15, "Old Sheepwash Bridge: approach steps rebuilt", 610]] });
invoice("harker", { no: "2114", date: "2019-05-28", lines: [...more("2019-05-28", 7), [1, "Mill Bridge, Thornby: replace eleven treads, oak", 742.5], [2, "Mill Beck Bridge, Thornby: replace four treads, oak", 270], [11, "Sheepwash Bridge: handrail posts and bracing", 515], [[18, 23], "Whinny Nab and Peat Road Bridge: non-slip strips, both bridges", 436], [27, "Long Wood Bridge: strip off old deck, fit new larch deck complete", 3180]] });
newDeck(27, "2019-05-28", "timber");
const dup = { no: "2160", date: "2019-12-03", lines: [...more("2019-12-03", 7), [58, "Eller Beck Bridge (closed since May): new main beams, steel, and timber deck put back as before", 6420], [57, "Eller Bank Bridge: tighten and regrease all fixings", 180], [61, "Moss Bridge: two handrail panels", 296.4], [[63, 64], "Willow Garth and Withy Garth: clear flood debris, one visit for the two", 250]] };
invoice("harker", dup);
invoice("harker", { ...dup, void: true, kind: "invoice", title: "INVOICE (COPY)", note: "Copy sent 14 January 2020 at your treasurer's request, the first having gone astray. We would be glad of payment." });
newDeck(58, "2019-12-03", "timber");
invoice("pell", { no: "PF-0388", date: "2020-02-27", lines: [...more("2020-02-27", 7, numbered), [59, "Ings Bridge (FB-059), supply and fit galvanised handrail", 1875], [66, "Station Road Bridge (FB-066), remove timber deck, fit open steel grating deck", 4310], [44, "Stang Bridge (FB-044), weld repairs to two cross members", 665], [76, "Tannery (FB-076), repaint", 2150]] });
newDeck(66, "2020-02-27", "steel");
invoice("harker", { no: "2203", date: "2020-07-16", lines: [...more("2020-07-16", 7), [21, "Dub Bridge: flood damage, new bank seat and handrail", 5265], [22, "Dubbs Bridge: flood damage, reset approach ramp", 890], [32, "Hollins Bridge: replace nine treads", 607.5], [36, "Smithy Bridge: new kicker boards", 212.8]] });
invoice("odlum", { no: "41", date: "2020-10-05", lines: [...more("2020-10-05", 6), [53, "Packhorse Bridge, repoint parapet, lime, 4 days", 880], [75, "Weavers Bridge, reset cope stones", 340], [[39, 40, 41], "Tarn Outlet, Tarn Inlet and Toft Bridge, cut back scrub, the three together", 285], [6, "Cringle Wath, rebuild wing wall that the flood had", 1460]] });
const april = more("2021-04-12", 7, numbered);
invoice("pell", { no: "PF-0431", date: "2021-04-12", lines: [...april, [45, "Stang End (FB-045), replace bearings", 1520], [47, "Hagg Wood Bridge (FB-047), non-slip plates", 735], [73, "Larkrigg (FB-073), straighten and refix handrail after tractor damage", 990], [48, "Quarry Bridge (FB-048), new holding down bolts", 418.5]], void: true, note: "Raised in error against the wrong job sheet. See PF-0433." });
invoice("pell", { no: "PF-0433", date: "2021-04-19", lines: [...april, [45, "Stang End (FB-045), replace bearings", 1520], [47, "Hagg Wood Bridge (FB-047), non-slip plates", 735], [74, "Lark Rigg Bridge (FB-074), straighten and refix handrail after tractor damage", 990], [48, "Quarry Bridge (FB-048), new holding down bolts", 418.5]], note: "This invoice replaces PF-0431, which is cancelled." });
invoice("harker", { no: "2266", date: "2021-08-02", lines: [...more("2021-08-02", 7), [3, "Millbeck Foot Bridge (FB-003): old timbers off, new beams, GRP deck panels fitted", 7340], [9, "Low Ford Bridge (FB-009): five treads", 337.5], [12, "Sandal Holme Bridge (FB-012): approach ramp", 1125], [28, "Nab End: new handrail one side", 468]] });
newDeck(3, "2021-08-02", "grp");
invoice("harker", { no: "2266/C", title: "CREDIT NOTE", credit: true, kind: "credit-note", date: "2021-09-06", lines: [[3, "Millbeck Foot Bridge: two GRP panels returned, not needed", 416], [12, "Sandal Holme Bridge: overcharge on stone for the ramp", 225]], note: "To set against our invoice 2266. The figures above are to come off what you owe us." });
invoice("harker", { no: "Q-518", title: "QUOTATION", kind: "quotation", void: true, date: "2021-11-23", lines: [[16, "Brant Force Bridge: take off storm-damaged deck, fit GRP deck", 8900], [30, "Coldgill Foot: full new deck, larch", 5150], [51, "Far Cote: new handrail", 940]], note: "Price holds for 60 days." });
invoice("odlum", { no: "57", date: "2022-03-28", lines: [...more("2022-03-28", 6), [54, "Nuns Walk, underpin east abutment", 2375], [51, "Far Cote, handrail (did this instead of Harkers, as agreed with Mrs Ayre)", 720], [[37, 38], "Swine Gill and Swan Gill, stone pitching at the ends, one price for the pair", 930], [79, "Birk Hat, steps", 260]] });
invoice("pell", { no: "PF-0502", date: "2022-10-11", lines: [...more("2022-10-11", 8, numbered), [78, "Viaduct Path (FB-078), replace expansion joint covers", 1340], [68, "Drovers' Bridge (FB-068), timber deck removed and aluminium deck planks fitted", 5875], [62, "Moss Side Bridge (FB-062), make safe barriers", 155], [61, "Moss Bridge (FB-061), aluminium planks in place of existing deck", 4120], [65, "Station Bridge (FB-065), new number plate and sign", 92.5], [49, "Quarry Bank (FB-049), replace one beam", 1810]] });
newDeck(68, "2022-10-11", "aluminium"); newDeck(61, "2022-10-11", "aluminium");
invoice("harker", { no: "2391", date: "2023-05-15", lines: [...more("2023-05-15", 8), [24, "Otter Holes: deck renewed in larch, the concrete planks having failed", 4460], [26, "Chapel Steps Bridge: handrail", 655], [75, "Weavers' Bridge: temporary propping and centring for the arch repair", 1980], [80, "Birk Hatt Lane: eight treads", 540], [19, "Kiln Garth: GRP panels laid in place of the old deck, which has gone for scrap", 5230], [86, "Otter Bridge: old deck out, larch deck in", 2985], [5, "High Fold Bridge: treads and strips", 377.25], [[29, 35], "Coldgill Head and Ravens Car Bridge: annual clean and tighten, one price", 310]] });
newDeck(24, "2023-05-15", "timber"); newDeck(19, "2023-05-15", "grp"); newDeck(86, "2023-05-15", "timber");
invoice("odlum", { no: "73", date: "2023-11-06", lines: [...more("2023-11-06", 7), [42, "Lime Pits, reset flags on approach", 395], [70, "Heron Syke, dig out silt", 150], [31, "Hollin Bridge, repoint", 610], [71, "Heron Sike Bridge, bank protection, boulders", 1185], [52, "Near Cote, wall end", 230]] });
invoice("harker", { no: "2440", date: "2024-04-04", lines: [...more("2024-04-04", 6), [20, "Kilngarth Lane Bridge: replace handrail", 1075], [46, "Hagg Foot Bridge: treads", 465], [10, "Gunner Gill Bridge: barriers, still not collected", 130]], note: "Work done in the last fortnight of March." });

// ---------------------------------------------------------------- inspection reports
const deckOn = (n, date) => redeck.filter((r) => r.n === n && r.date <= date).at(-1)?.deck ?? b(n).found ?? b(n).deck;
for (const [n, d] of [[5, "steel"], [12, "stone"], [18, "timber"], [31, "stone"], [36, "concrete"], [45, "steel"], [50, "grp"], [57, "concrete"], [64, "aluminium"], [73, "aluminium"], [24, "concrete"], [66, "timber"], [68, "timber"]]) { if (b(n).deck !== d) b(n).found = d; }
// A bridge listed twice is the same bridge, measured by two surveyors.
for (const [hi, lo] of merged) { const h = b(hi); h.deck = b(lo).deck; if (h.f) { h.f = feet(b(lo).span + 0.2); h.span = h.f.m; } else h.span = round1(b(lo).span + 0.2); if (b(lo).found) h.found = b(lo).found; }
b(66).deck = "timber"; b(68).deck = "timber"; b(58).deck = "timber"; b(24).deck = "concrete"; b(27).deck = "steel"; b(3).deck = "timber"; b(53).deck = "stone"; b(75).deck = "stone"; delete b(66).found; delete b(68).found; delete b(24).found;
const deckWords = { timber: ["timber deck", "wooden treads", "deck boards are timber"], steel: ["steel deck", "steel chequer plate underfoot", "deck is steel grating"], stone: ["stone deck", "stone flags underfoot", "deck is stone"], concrete: ["concrete deck", "concrete planks underfoot", "deck is concrete"], grp: ["GRP deck", "fibreglass panels underfoot", "deck is GRP"], aluminium: ["aluminium deck", "aluminium planks underfoot", "deck is aluminium"] };
const pool = shuffle(remarks);
const PARTS = ["beams", "deck", "bearings", "handrail"];
/** The marks of an entry in words, in the inspector's own scale. */
const marks = (e, show, one) => (e.parts ? `${cap(pick([PARTS, ["handrail", "deck", "bearings", "beams"], ["deck", "handrail", "beams", "bearings"]]).map((p) => `${p} ${show(e.parts[p])}`).join(", "))}.` : one);
const spanText = (e, unit) => (e.two ? `${unit(e.two[0])} and ${unit(e.two[1])}` : unit(e.span));
const letter = (c) => "ABCDE"[c - 1];
const nameOn = (n, d) => names.filter((x) => x.n === n && x.date <= d).at(-1)?.name ?? b(n).name;
names.push({ n: 33, date: "2016-11-10", name: "Hannah Lister Bridge" }, { n: 7, date: "2019-06-13", name: "Vicarage Bridge" }, { n: 7, date: "2020-03-12", name: "Parson's Plank" }, { n: 19, date: "2021-09-16", name: "Lower Kiln Bridge" }, { n: 46, date: "2022-06-16", name: "Hagg Foot Bridge" }, { n: 65, date: "2023-03-16", name: "Old Halt Bridge" });

const voices = {
  Fenn: (r) => `REPORT OF INSPECTION\nOsric Fenn, honorary inspector\nWritten up ${long(addDays(r.end, 9))}\n\n${r.intro}\n\n${r.entries.map((e) => {
    const nm = `${e.name}${rnd() < 0.4 ? ` (${R(e.n)})` : ""}`;
    if (e.skip) return `${nm}. ${e.skip}`;
    const s = [`${nm}, ${pick(["visited", "seen", "gone over"])} on ${long(e.date)}.`];
    if (e.span) s.push(e.paced ? `I paced it at about ${Math.round(e.span / 0.3048)} feet, not having the tape.` : `Taped at ${ftText(e.f)} between the abutment faces.`);
    if (e.deckText) s.push(cap(e.deckText) + ".");
    if (e.remark) s.push(e.remark);
    s.push(marks(e, (c) => 6 - c, pick([`I give it ${6 - e.cond}.`, `Condition ${6 - e.cond}.`, `${6 - e.cond} out of 5.`])));
    return s.join(" ");
  }).join("\n\n")}\n\nO.F.\n`,
  Tolley: (r) => `Fellwater Paths Trust\nBridge inspection return: ${r.area}\nInspector: Marian Tolley, CEng            Return dated ${slash(addDays(r.end, 16))}${r.version ?? ""}\n\n| No. | Bridge | Visit | Grade | Clear span |\n| --- | --- | --- | --- | --- |\n${r.entries.map((e) => (e.skip ? `| ${R(e.n)} | ${e.name} | see note | - | - |` : `| ${R(e.n)} | ${e.name} | ${slash(e.date)} | ${e.parts ? "by parts, see note" : letter(e.cond)} | ${e.span ? (e.paced ? `approx ${Math.round(e.span)} m, paced` : spanText(e, (m) => `${m.toFixed(1)} m`)) : "not taken"} |`)).join("\n")}\n\nNotes\n\n${r.entries.map((e) => `${R(e.n)}: ${e.skip ?? [e.deckText ? cap(e.deckText) + "." : "", e.remark ?? "", e.parts ? marks(e, letter) : "", e.was ? `Graded ${letter(e.was)} on the previous return.` : "", e.extra ?? ""].filter(Boolean).join(" ") ?? ""}`.trim()).map((l) => (l.endsWith(":") ? l + " nothing to add." : l)).join("\n")}\n\n${r.intro}\n`,
  Whitlock: (r) => `INSPECTION SHEETS  /  C. Whitlock${r.version ?? ""}\nTyped up: ${long(addDays(r.end, 5))}\n${r.intro}\n\n${r.entries.map((e) => (e.skip ? `--- ${e.name} [${R(e.n)}]\n${e.skip}` : `--- ${e.name} [${R(e.n)}]\nvisit      ${dots(e.date)}\n${e.parts ? `scores     ${marks(e, String)}` : `score      ${e.cond}`}${e.was ? `  (last time ${e.was})` : ""}\n${e.span ? `span       ${e.paced ? `about ${Math.round(e.span)} m by eye` : spanText(e, (m) => `${m.toFixed(2)} m`)}\n` : ""}${e.deckText ? `deck       ${e.deckText}\n` : ""}remarks    ${[e.remark, e.extra].filter(Boolean).join(" ") || "none"}`)).join("\n\n")}\n`,
  Pryor: (r) => `PRYOR & LUND, STRUCTURAL INSPECTION\nClient: Fellwater Paths Trust. Report issued ${long(addDays(r.end, 21))}.${r.version ?? ""}\nInspecting engineer: D. Pryor. Condition is scored 1 to 5 on the Trust's own scale.\n\n${r.intro}\n\n${r.entries.map((e, k) => {
    if (e.skip) return `${k + 1}. ${R(e.n)} ${e.name}\n   ${e.skip}`;
    return `${k + 1}. ${R(e.n)} ${e.name}\n   Inspected ${long(e.date)}. ${e.deckText ? cap(e.deckText) + ". " : ""}${e.span ? (e.paced ? `Span estimated at ${Math.round(e.span)} m, access for the tape being poor. ` : `${e.two ? "Two spans, " : "Span "}${spanText(e, (m) => `${Math.round(m * 1000).toLocaleString("en-GB")} mm`)}. `) : ""}${marks(e, String, `Condition score ${e.cond}.`)} ${e.remark ?? ""} ${e.extra ?? ""}`.trimEnd();
  }).join("\n\n")}\n`,
  Hartley: (r) => {
    const days = [...new Set(r.entries.map((e) => e.date))].sort();
    return `Ines Hartley, inspection diary, ${r.area}\nSent in ${long(addDays(r.end, 12))}\n\n${r.intro}\n\n${days.map((d) => `${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][new Date(d).getUTCDay()]} ${Number(d.slice(8))} ${MONTHS[d.slice(5, 7) - 1]}\n${r.entries.filter((e) => e.date === d).map((e) => {
      if (e.skip) return `${e.name}: ${e.skip}`;
      const s = [`${e.name}${rnd() < 0.3 ? `, ${R(e.n)}` : ""}:`];
      s.push(marks(e, String, pick([`a ${e.cond}.`, `scores ${e.cond}.`, `condition ${e.cond}.`])));
      if (e.was) s.push(`(It was down as ${e.was} before.)`);
      if (e.span) s.push(e.paced ? `Paced it, ${Math.round(e.span)} m or thereabouts.` : `${e.two ? "Two spans, and the tape says" : "Tape says"} ${spanText(e, (m) => `${m.toFixed(1)} m`)}.`);
      if (e.deckText) s.push(cap(e.deckText) + ".");
      if (e.remark) s.push(e.remark);
      if (e.extra) s.push(e.extra);
      return s.join(" ");
    }).join("\n")}`).join("\n\n")}\n\nI.H.\n`;
  }
};
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const skips = ["Not inspected. The beck was in spate and I saw it from the bank only; from there it looked like a 3.", "Could not get to it, bull in the field. It looked sound from the road, for what that is worth.", "Not inspected this time. The lane was shut for a burst main.", "Ran out of daylight. Looked over the wall at it, no more, and would guess a 2.", "Viewed from the far bank with glasses; the gate was locked. Not an inspection.", "Not reached. Forestry men had the track closed."];
let skipAt = 0;
function report(voice, start, valley, howMany, o = {}) {
  const own = (n) => [valley].flat().includes(b(n).v);
  const banned = new Set([...(o.not ?? []), ...inError]);
  const can = [...bridges.keys()].filter((n) => own(n) && !banned.has(n) && !(o.force ?? []).includes(n) && b(n).from < start && !(gone[n] && gone[n] <= addDays(start, 12)) && !(b(n).frozen && b(n).frozen < start));
  const chosen = [...(o.force ?? []), ...shuffle(can).slice(0, howMany - (o.force ?? []).length)].sort((x, y) => (voice === "Hartley" ? rnd() - 0.5 : x - y));
  const skipOne = o.skip === false ? null : chosen.find((n, k) => k >= 2 && !(o.force ?? []).includes(n));
  const d = doc("inspection", start, "");
  let day = 0;
  const entries = chosen.map((n, k) => {
    if (k && k % 3 === 0) day += 1 + Math.floor(rnd() * 3);
    const date = addDays(start, day);
    const e = { n, date, name: voice === "Fenn" ? b(n).name : nameOn(n, date) };
    if (n === skipOne) return { ...e, skip: skips[skipAt++ % skips.length] };
    e.cond = o.cond?.[n] ?? pick([1, 2, 2, 3, 3, 3, 4, 4, 5]);
    if (rnd() < 0.55) {
      e.span = round1(b(n).span + pick([-0.6, -0.4, -0.3, -0.2, 0.2, 0.3, 0.5, 0.7]));
      e.paced = rnd() < 0.2;
      if (voice === "Fenn") { e.f = feet(e.span); if (!e.paced) e.span = e.f.m; }
    }
    if (o.cond?.[n] === undefined && rnd() < 0.55) {
      const low = () => 1 + Math.floor(rnd() * e.cond);
      e.parts = { beams: low(), deck: low(), bearings: low(), handrail: 1 + Math.floor(rnd() * 5) };
      e.parts[pick(["beams", "deck", "bearings"])] = e.cond;
    }
    if (e.span && !e.paced && voice !== "Fenn" && n % 4 === 1 && e.span > 8) { const one = round1(e.span * (0.4 + rnd() * 0.2)); e.two = [one, round1(e.span - one)]; }
    if (rnd() < 0.5) { e.deck = deckOn(n, date); e.deckText = pick(deckWords[e.deck]) + (e.deck !== "steel" && rnd() < 0.25 ? pick([" on steel beams", ", beams steel"]) : ""); }
    if (rnd() < 0.8) e.remark = pool.pop();
    const prev = visits.filter((x) => x.n === n).sort((x, y) => (x.date < y.date ? 1 : -1))[0];
    if (prev && rnd() < 0.5) e.was = prev.cond;
    const extra = o.extra?.[n];
    if (extra) e.extra = extra;
    else if (rnd() < 0.14 && voice !== "Fenn") e.extra = `I would bring the load limit down to ${pick([200, 250, 300])} kg if it were mine to say.`;
    visits.push({ n, date, cond: e.cond, span: e.span && !e.paced ? e.span : null, deck: e.deck ?? null, doc: d, voice, entry: e });
    return e;
  });
  const spec = { entries, end: addDays(start, day), area: (o.area ?? `${valleys[[valley].flat()[0]][0]} valley`), intro: o.intro, version: o.version };
  d.spec = spec; d.voice = voice;
  d.render = () => { d.text = voices[voice](spec); };
  return d;
}
report("Fenn", "2013-09-10", 1, 13, { intro: "The Brantwater bridges, done in three outings with my nephew holding the other end of the tape." });
report("Tolley", "2014-08-19", 3, 13, { intro: "I have used letter grades as I do for my other clients. A is best and E is worst." });
report("Fenn", "2015-06-09", 4, 13, { intro: "Eller valley. Hot, and the flies were shocking." });
report("Tolley", "2015-10-06", 2, 12, { intro: "Two bridges on this return are close in name, Hollin and Hollins. Please file them with care." });
report("Whitlock", "2016-09-13", 0, 12, { intro: "Trust scale used, 1 best 5 worst. First round for me in this valley." });
const w18 = report("Whitlock", "2018-05-15", 2, 13, { intro: "Reissued 11 June 2018. This is version 2 and it replaces version 1, in which I had mixed up two pages of my notebook.", version: "  /  VERSION 2" });
const t19 = report("Tolley", "2019-04-09", 0, 13, { intro: "Grades A to E as before.", force: [6], cond: { 6: 2 } });
report("Hartley", "2019-08-20", 1, 13, { intro: "Hello all. First diary from me. Scores are on the Trust scale, so 1 is lovely and 5 is dreadful." });
report("Pryor", "2019-10-15", 4, 12, { intro: "Routine inspection. Wind and rain on the second day made photography difficult." });
const t20 = report("Tolley", "2020-09-08", 3, 12, { intro: "Grades A to E. Visits were delayed by the spring closures.", force: [50], cond: { 50: 4 } });
const h21 = report("Hartley", "2021-03-09", 0, 12, { force: [3], cond: { 3: 5 }, intro: "Askerdale in March. Bring two pairs of socks.", extra: { 3: "I was not happy with the main beams, so I closed it there and then. Barrier boards were up at both ends by three o'clock." } });
const p21 = report("Pryor", "2021-06-15", 4, 13, { force: [59], cond: { 59: 2 }, intro: "Report reissued as version 2 after checking against site sheets. Version 1 is withdrawn and should be destroyed.", version: " Version 2." });
const h215 = report("Hartley", "2021-05-25", 2, 12, { force: [31], not: [32], cond: { 31: 4 }, intro: "Coldgill, two and a bit days, one puncture." });
report("Hartley", "2021-10-12", 1, 13, { intro: "Brantwater again. The leaves were worth the trip on their own." });
const w22 = report("Whitlock", "2022-09-13", 3, 12, { intro: "Reissued 3 October 2022. Version 2, in place of version 1, which had scores from the wrong sheet against some bridges.", version: "  /  VERSION 2" });
for (const n of [31, 32, 50, 59, 6]) b(n).frozen = "2022-10-01";
const p23 = report("Pryor", "2023-04-18", 4, 12, { intro: "Routine inspection. Weather good throughout.", force: [64], cond: { 64: 3 } });
b(64).frozen = "2023-05-01";
report("Whitlock", "2023-06-13", 5, 11, { intro: "First visit by anybody to the Upper Wath bridges since they came to us. Trust scale." });
const t23 = report("Tolley", "2023-08-08", 0, 13, { intro: "Grades A to E as before.", force: [8, 11], cond: { 8: 5, 11: 2 }, extra: { 8: "The downstream beam has split at the bearing. I closed the bridge on the day of the visit and told the warden by telephone." } });
b(11).frozen = "2023-09-01";
report("Hartley", "2024-02-06", [1, 2, 5], 12, { area: "odds and ends", intro: "Mopping up what was missed in Brantwater, Coldgill and Upper Wath." });
report("Whitlock", "2024-04-09", [3, 0], 11, { intro: "Early start to the new season. Trust scale.", skip: false });
st(3, "2021-03-09", "closed", h21);
st(8, visits.find((v) => v.doc === t23 && v.n === 8).date, "closed", t23);
st(3, "2021-08-05", "open", "E1");

// Withdrawn first versions: the same sheets with some scores moved and one extra entry.
function first(d, voice, extraRef, dateShift) {
  const src = d.spec;
  const live = src.entries.filter((e) => !e.skip);
  const entries = src.entries.map((e, k) => (e.skip ? { ...e } : { ...e, parts: null, two: null, cond: k % 2 ? e.cond : (e.cond % 5) + 1, span: e.span && k % 3 === 0 ? round1(e.span + 1.1) : e.span }));
  const x = src.entries.find((e) => e.skip) ?? null;
  if (x) { const i = entries.findIndex((e) => e.n === x.n); entries[i] = { n: x.n, name: x.name, date: live.at(-1).date, cond: 3, span: round1(b(x.n).span + 0.9), remark: "Quick look, all much as before." }; }
  const v1 = doc("inspection", d.date, "");
  v1.render = () => { v1.text = voices[voice]({ ...src, entries, end: addDays(src.end, dateShift), intro: extraRef, version: "" }); };
}
first(w18, "Whitlock", "Trust scale, 1 best 5 worst.", 0);
first(p21, "Pryor", "Routine inspection from ground level and from the deck.", 0);
first(w22, "Whitlock", "Dry week for once. Trust scale.", 0);

// ---------------------------------------------------------------- load certificates
const cert = (date, no, rows, tail) => { const d = doc("load-certificate", date, `CERTIFICATE OF SAFE LOAD No. ${no}\nIssued to Fellwater Paths Trust by R. Quayle, chartered structural engineer\n\nI certify that from ${long(date)} the greatest load allowed at any one time on each bridge named below is as shown.\n\n${rows.map(([n, text]) => `   ${(rnd() < 0.5 ? `${R(n)} ` : "") + nameOn(n, date)}: ${text}`).join("\n")}\n\n${tail}\n\nR. Quayle\n`); for (const [n, , kg] of rows) limits.push({ n, date, kg }); return d; };
cert("2016-04-18", "16/2", [[1, "400 kg", 400], [6, "0.5 tonnes", 500], [17, "8 cwt", 410], [20, "300 kg", 300], [29, "0.75 tonnes", 750], [36, "500 kg", 500], [44, "1.2 tonnes", 1200], [53, "350 kg", 350], [57, "10 cwt", 510], [69, "250 kg", 250]], "The calculations are held at my office and may be seen on request.");
cert("2019-07-08", "19/5", [[2, "350 kg", 350], [10, "200 kg", 200], [21, "0.6 tonnes", 600], [30, "400 kg", 400], [35, "0.45 tonnes", 450], [41, "15 cwt", 760], [50, "550 kg", 550], [61, "0.3 tonnes", 300], [66, "600 kg", 600], [73, "0.8 tonnes", 800]], "Two other bridges were assessed, Stang End and Withy Garth. I have not certified either and their present limits stand.");
cert("2022-11-14", "22/9", [[5, "0.45 tonnes", 450], [17, "300 kg", 300], [24, "500 kg", 500], [29, "600 kg", 600], [37, "350 kg", 350], [38, "0.7 tonnes", 700], [46, "400 kg", 400], [58, "1 tonne", 1000], [72, "900 kg", 900], [77, "0.35 tonnes", 350], [68, "1.5 tonnes", 1500]], "Where a bridge appears on an earlier certificate of mine, this one takes its place.");
cert("2024-04-08", "24/3", [[1, "250 kg", 250], [33, "300 kg", 300], [48, "nil, bridge not to be used", 0], [65, "0.4 tonnes", 400]], "Issued after my February visits. The new limits run from the date of this certificate and not before.");
// certificate correction (E8): Swine Gill and Swan Gill were the wrong way round
limits.find((l) => l.n === 37 && l.date === "2022-11-14").kg = 700;
limits.find((l) => l.n === 38 && l.date === "2022-11-14").kg = 350;

// ---------------------------------------------------------------- schedules
const inV = (v) => [...bridges.values()].filter((x) => x.v === v && !x.adopted);
const words = { timber: "timber", steel: "steel", stone: "stone", concrete: "concrete" };
const sched = [];
sched[0] = doc("handover-schedule", "2012-04-02", `HANDOVER SCHEDULE 1: ASKERDALE VALLEY\nCounty footbridges passing to Fellwater Paths Trust on 2 April 2012. All open on that date.\n\nRef      Name                     Parish          Deck       Span (m)   Limit (kg)\n${inV(0).map((x) => `${R(x.n)}   ${x.name.padEnd(24)} ${x.parish.padEnd(15)} ${words[x.deck].padEnd(10)} ${x.span.toFixed(1).padStart(6)}     ${String(x.raw).padStart(6)}`).join("\n")}\n\nSigned for the County and for the Trust.\n`);
sched[1] = doc("handover-schedule", "2012-04-02", `HANDOVER SCHEDULE 2: BRANTWATER VALLEY\n\nThe County's Brantwater records were kept in the old measures and are copied here as they stand. Every bridge was open when it passed to the Trust on 2 April 2012. Limits are in hundredweight.\n\n${inV(1).map((x) => `${R(x.n)}. ${x.name}, parish of ${x.parish}. ${cap(words[x.deck])} deck, ${ftText(x.f)} span, limit ${x.raw} cwt.`).join("\n")}\n`);
const s3 = (rows, head, foot) => `${head}\n\nref;parish;name;limit in tonnes;span in metres;deck\n${rows.map((x) => `${R(x.n)};${x.parish};${x.name};${x.raw};${x.span.toFixed(1)};${words[x.deck]}`).join("\n")}\n\n${foot}\n`;
sched[2] = doc("handover-schedule", "2012-04-02", s3(inV(2), "HANDOVER SCHEDULE 3: COLDGILL VALLEY (FINAL)", "Final version, signed 2 April 2012. It replaces the draft of 6 March. All fourteen bridges open at handover."));
doc("handover-schedule", "2012-03-06", s3(inV(2).map((x, k) => ({ ...x, raw: k % 3 === 1 ? pick([0.35, 0.6, 1.2]) : x.raw, span: k % 4 === 0 ? round1(x.span + 1.4) : x.span, deck: k % 5 === 2 ? (x.deck === "timber" ? "steel" : "timber") : x.deck, parish: k === 7 ? "Coldgill" : x.parish })), "HANDOVER SCHEDULE 3: COLDGILL VALLEY", "Draft of 6 March 2012 for checking on site before signature."));
sched[3] = doc("handover-schedule", "2012-04-02", `HANDOVER SCHEDULE 4: DUNMARROW VALLEY\nIn force from 2 April 2012\n\n${inV(3).map((x, k) => [
  `${x.name} (${R(x.n)}) is in ${x.parish} parish. It spans ${x.span.toFixed(1)} metres, has a ${words[x.deck]} deck and may carry ${x.raw} kg.`,
  `${R(x.n)}, ${x.name}, ${x.parish}: ${words[x.deck]} deck; ${x.raw} kg limit; ${x.span.toFixed(1)} metres clear.`,
  `In ${x.parish} parish, ${x.name}, numbered ${R(x.n)}. Limit ${x.raw} kg. The deck is ${words[x.deck]} and the span ${x.span.toFixed(1)} metres.`][k % 3]).join("\n\n")}\n\nAll the bridges above were open to the public on the day of handover.\n`);
sched[4] = doc("handover-schedule", "2012-04-02", `HANDOVER SCHEDULE 5: ELLER VALLEY\n2 April 2012. Copied from the County's card index. All open.\n\n| Ref | Name | Parish | Span | Deck | Limit |\n| --- | --- | --- | --- | --- | --- |\n${inV(4).map((x) => `| ${R(x.n)} | ${x.name} | ${x.parish} | ${x.f.ft}' ${x.f.inch}" | ${words[x.deck]} | ${x.raw} cwt |`).join("\n")}\n`);
sched[5] = doc("handover-schedule", "2022-10-03", `HANDOVER SCHEDULE 6: UPPER WATH\n\nThirteen footbridges in the upper valley of the Wath, overlooked in 2012, passed from the County to the Trust on 3 October 2022. The numbers follow on from the last that the Trust had issued. All thirteen were open.\n\n${inV(5).map((x) => `${x.name} (${R(x.n)}), ${x.parish}. Span ${ftText(x.f)}; ${words[x.deck]} deck; ${x.raw === 1 ? "1 tonne" : `${x.raw} tonnes`}.`).join("\n")}\n\nThe committee is reminded that Far Cote Bridge here is not Far Cote (FB-051), that Old Tannery Bridge is not Tannery (FB-076), and that Scarrow Bridge and Scar Row are two bridges.\n`);

// ---------------------------------------------------------------- minutes
const adopt = (n) => { const x = b(n); return `${x.name}, in ${x.parish} parish, ${{ grp: "GRP" }[x.deck] ?? x.deck} deck, span ${x.span.toFixed(1)} m, limit ${x.limit} kg, number ${R(n)}`; };
const D = {};
const SHUT = ["{b}: closed on {d}, a tree root having lifted one end.", "I shut {b} on {d}. The end beam moves when you jump on it, so I stopped jumping.", "{b} has been closed since {d}, by a landslip on the approach that leaves nowhere to stand.", "Closed on {d}: {b}. Three boards gone in the night and no sign of them.", "On {d} I closed {b}, after a lorry backed into it.", "{b}: barriers up from {d}, both ends, for a cracked bearing.", "{b} closed {d}. The abutment has dropped by the width of my hand.", "A quad bike went through the rail at {b}. Closed that day, {d}."];
const OPENED = ["{b} was opened again on {d}.", "{b}: barriers down and open from {d}.", "Open again since {d}: {b}.", "I took the boards off {b} on {d} and it is back in use.", "{b} back in use, {d}."];
const FINE = ["{b}: somebody rang to say it was shut. It is not and has not been.", "{b} wants a new sign.", "{b}: walked over it, no complaints.", "{b}: two sheep and a pushchair pulled out from underneath.", "Mud cleared from {b}.", "{b}: we ought to close it one of these days, but not yet.", "{b} was under water for a night and came out clean. I did not need to close it.", "The farmer by {b} wants it shut for lambing. I said I would ask, and I am asking.", "{b}: rail tightened.", "Cars have been seen near {b}. Bollard ordered.", "{b}: no horses until the ground dries. Walkers as usual.", "{b}: ice, gritted.", "Wasps at {b}, dealt with.", "{b} may have to close for a week in the summer for painting.", "I met the County's man at {b}, who thought it was his. It is not.", "{b}: litter, two bags."];
/** The warden's rounds. Each adds changes of status that later papers may undo, among news that changes nothing. */
const roundPlan = {};
const busy = new Set([2, 3, 8, 10, 14, 16, 21, 25, 28, 34, 43, 47, 48, 53, 55, 58, 62, 67, 69, 75, 76, 13, 60, 42, 56, 49, 70, 17, 1, 30, 38, 18, 68, 61, 9, 59]);
{
  const at = [["M3", "2019-06-13", "2018-05-02"], ["M4", "2020-03-12", "2019-06-20"], ["M5", "2020-11-12", "2020-03-20"], ["M6", "2021-09-16", "2020-11-20"], ["M7", "2022-06-16", "2021-09-20"], ["M8", "2023-03-16", "2022-06-20"], ["E5", "2023-10-16", "2023-03-20"], ["M9", "2024-03-14", "2023-10-20"]];
  const free = shuffle([...bridges.keys()].filter((n) => !busy.has(n)));
  const some = (from, to) => { const span = (Date.parse(to) - Date.parse(from)) / 864e5; return addDays(from, Math.floor(rnd() * (span - 2))); };
  const shut = [];
  const lines = at.map(() => []);
  const texts = { SHUT: [], OPENED: [], FINE: [] };
  const say = (kind, n, d) => { if (texts[kind].length === 0) texts[kind] = shuffle({ SHUT, OPENED, FINE }[kind]); return cap(texts[kind].pop().replace("{b}", b(n).adopted || rnd() < 0.7 ? b(n).name : `${b(n).name} (${R(n)})`).replace("{d}", d ? long(d) : "")); };
  at.forEach(([key, end, start], k) => {
    for (const item of shut.filter((x) => !x.done && x.k < k && rnd() < 0.62)) { const d = some(start, end); lines[k].push(say("OPENED", item.n, d)); roundPlan[key] = [...(roundPlan[key] ?? []), [item.n, d, "open"]]; item.done = true; }
    for (let c = 0; c < 4; c++) {
      const i = free.findIndex((n) => b(n).from <= start); if (i < 0) break;
      const n = free.splice(i, 1)[0]; const d = some(start, end);
      lines[k].push(say("SHUT", n, d)); roundPlan[key] = [...(roundPlan[key] ?? []), [n, d, "closed"]]; shut.push({ n, k });
    }
    const taken = new Set((roundPlan[key] ?? []).map((x) => x[0]));
    for (const n of shuffle([...bridges.keys()].filter((x) => b(x).from <= start && !inError.has(x) && !gone[x] && !taken.has(x) && !status.some((e) => e.n === x) && !shut.some((y) => y.n === x && !y.done))).filter((x) => ![2, 3, 8, 14, 16, 21, 48, 53, 58, 62, 75, 76, 10].includes(x)).slice(0, 7)) lines[k].push(say("FINE", n));
    lines[k] = shuffle(lines[k]);
    roundPlan[`${key} text`] = lines[k].join(" ");
  });
}
const mins = (key, date, present, items) => { D[key] = doc("minutes", date, `FELLWATER PATHS TRUST\nMinutes of the bridges committee, ${long(date)}, ${pick(["Skelding village hall", "the Institute, Ellerby", "Thornby chapel room"])}\n\nPresent: ${present}\n\n${items.map((t, k) => `${k + 1}. ${t}`).join("\n\n")}\n\nThe meeting closed at ${pick(["8.40", "9.05", "9.20", "8.55"])} pm.\n`); };
mins("M1", "2016-11-10", "Mrs J. Ayre (chair), Mr P. Stobart, Dr L. Okoro, Mr T. Fell (warden).", [
  "Apologies from Mr Fenn, who is having his other knee done.",
  "The minutes of the September meeting were agreed after the word 'not' was put back in item 4.",
  `New bridges. The Trust has taken on two bridges from today and has numbered them. The first is ${adopt(71)}. The second is ${adopt(72)}. Both are open.`,
  "Members noted that Heron Sike Bridge must not be confused with Heron Syke, FB-070, which is half a mile off on another beck.",
  "Naming. A letter from the Lister family was read. RESOLVED that Jubilee Bridge (FB-033) be known from today as Hannah Lister Bridge.",
  "Sheep. Mr Stobart asked whether anything could be done about sheep. It could not.",
  "Funds stand at £31,400, of which £9,000 is promised for the Brantwater path."]);
mins("M2", "2018-03-15", "Mrs J. Ayre (chair), Dr L. Okoro, Ms R. Tennant, Mr T. Fell (warden).", [
  "Apologies: Mr Stobart.",
  "Tenter Bridge. Ms Tennant had walked the whole of the lane with the 1912 map. There is no bridge there and never was: the County had counted a road culvert. FB-013 was issued in error and is withdrawn.",
  `New bridges numbered today, both open. ${adopt(73)}. ${adopt(74)}. The clerk pointed out that the two names are a gift to anybody who wants to pay the wrong bill.`,
  "Warden's report. Mr Fell closed Moss Side Bridge on 26 February 2018 after a post gave way under him. He was wet but unhurt. It will stay shut until the abutment has been looked at. He has kept Moss Bridge open, since people keep asking.",
  "Insurance. The premium has gone up by eight per cent. It was agreed to grumble and pay.",
  "It was suggested that Quarry Bridge be closed at weekends in the shooting season. No decision was reached."]);
mins("M3", "2019-06-13", "Mrs J. Ayre (chair), Mr P. Stobart, Ms R. Tennant, Mr A. Sayle, Mr T. Fell (warden).", [
  "Mr Sayle was welcomed to his first meeting.",
  `Two bridges came to the Trust with the Ellerby riverside land and are numbered from today. ${adopt(75)}; and ${adopt(76)}. Weavers' Bridge and Tannery were both open when they came to us.`,
  "Naming. The new vicar has asked for a more respectful name for Parson's Plank. RESOLVED, by three to two, that FB-007 be called Vicarage Bridge from now on.",
  "Warden's report. Eller Beck Bridge was closed on 2 May 2019 because of rot in both main beams. Eller Bank Bridge, next along, is sound and in use.",
  "County boundary. The clerk has written to ask which bridges have changed parish. A list is expected.",
  "Mr Sayle offered to paint numbers on all the bridges. He was told how many there are and asked for time to think.",
  `Warden's round, as read out by Mr Fell. ${roundPlan["M3 text"]}`]);
mins("M4", "2020-03-12", "Mrs J. Ayre (chair), Mr P. Stobart, Dr L. Okoro, Mr A. Sayle, Mr T. Fell (warden).", [
  "The February storm. The warden reported on the night of 9 February 2020. Abbot's Walk was washed away whole and what was left has been carted off; there is nothing there now but two stumps. Dub Bridge was closed on 10 February and is still shut. Dubbs Bridge was knocked about but was never closed. Nun's Walk is standing.",
  "Eller Beck Bridge was opened again on 20 January 2020, with new beams. Thanks were recorded to Harker & Daughters.",
  "Naming. After forty-one letters, RESOLVED that last June's decision on FB-007 be undone and that the bridge be Parson's Plank as before.",
  "Replacement of Abbot's Walk would cost about £38,000. The committee will not replace it.",
  "The clerk will find out whether the next meeting can be held by telephone.",
  `Warden's round, as read out by Mr Fell. ${roundPlan["M4 text"]}`]);
mins("M5", "2020-11-12", "By video. Mrs J. Ayre (chair), Dr L. Okoro, Ms R. Tennant, Mr A. Sayle, Mr T. Fell (warden, in and out).", [
  "Dub Bridge was opened again to the public on 24 July 2020.",
  "One bridge, two numbers. The Askerdale and Brantwater schedules both list the bridge on the parish boundary at the foot of the Rakes. Rakes Foot Bridge (FB-014) and Nab End (FB-028) are one and the same. Ms Tennant had stood on it and rung both landowners. To be put right in the register when somebody makes one.",
  `Newly numbered today: ${adopt(77)}, and ${adopt(78)}. Both are in use.`,
  "Swan Gill. The Easby Estate has offered to take the bridge over. Agreed in principle. The solicitor is to deal with it.",
  "Raven Scar has gone to the County, about which the clerk has a letter.",
  "Mr Sayle's microphone was not on for item 5 and he wishes this to be recorded.",
  `Warden's round, as read out by Mr Fell. ${roundPlan["M5 text"]}`]);
mins("M6", "2021-09-16", "Mrs J. Ayre (chair), Mr P. Stobart, Ms R. Tennant, Mr T. Fell (warden).", [
  "Chapel Stile Bridge is past saving. RESOLVED that it be taken out this autumn. Harker & Daughters will do it when the ground allows. Chapel Steps Bridge is not affected.",
  `${adopt(79)}. Taken on and numbered today, open. The parish council is delighted, or says so.`,
  "Naming. RESOLVED that Kiln Garth (FB-019) be renamed Lower Kiln Bridge from today, as nobody can tell it from Kilngarth Lane Bridge. The latter keeps its name.",
  "Spending. The treasurer said that Millbeck Foot Bridge had cost 'the thick end of nine thousand' and that this was too much. The warden said it was cheaper than a funeral.",
  "Tea. It was agreed that there should be some.",
  `Warden's round, as read out by Mr Fell. ${roundPlan["M6 text"]}`]);
mins("M7", "2022-06-16", "Ms R. Tennant (chair), Dr L. Okoro, Mr A. Sayle, Mrs B. Iveson, Mr T. Fell (warden).", [
  "Ms Tennant took the chair, Mrs Ayre having retired after nineteen years.",
  "Gunner Gill Bridge. RESOLVED that it be closed as soon as barriers can be had.",
  `Numbered today: ${adopt(80)}. It is open.`,
  "Ings Lane. The deeds have turned up. The bridge at Ings Lane belongs to Ings Farm and always has. FB-060 should never have been issued and is withdrawn.",
  "Lime Pits and Gallows Sike. Mrs Iveson, who grew up there, says that FB-042 and FB-056 are the same bridge, listed once from each side of the hill. The warden has checked and agrees.",
  "Naming. RESOLVED that Hagg Bridge (FB-046) be Hagg Foot Bridge from today. Hagg Wood Bridge is unchanged.",
  "Weavers' Bridge. The warden closed it on 7 June 2022 when stones fell from the arch.",
  `Warden's round, as read out by Mr Fell. ${roundPlan["M7 text"]}`]);
mins("M8", "2023-03-16", "Ms R. Tennant (chair), Mr P. Stobart, Mrs B. Iveson, Mr T. Fell (warden).", [
  "Matters arising. Gunner Gill Bridge has not been closed. The barriers never came and the warden has been keeping an eye on it.",
  "Quarry Bank (FB-049) and Heron Syke (FB-070) are a single bridge. The Eller card index had it under the name of the stream, and on the wrong stream at that. Confirmed on site by the warden and Mrs Iveson.",
  "Naming. RESOLVED that Station Bridge (FB-065) be called Old Halt Bridge from today. A proposal to call Stang Bridge the Coronation Bridge was put off until somebody can say what it would cost to change the maps.",
  "Pump House. The parish council would like to have it. The clerk is to draw up the papers.",
  "Coldgill Foot. It is likely that this bridge will have to go within the next year or two.",
  `Warden's round, as read out by Mr Fell. ${roundPlan["M8 text"]}`]);
mins("M9", "2024-03-14", "Ms R. Tennant (chair), Dr L. Okoro, Mrs B. Iveson, Mr C. Dacre, Mr T. Fell (warden).", [
  "Drove Road Bridge was taken down on 26 January 2024 and the timber given to the scouts. Drovers' Bridge stays.",
  "Coldgill Foot. RESOLVED that it be taken down in the first week of May 2024.",
  "Money. The treasurer believes that some £70,000 has been spent on bridges in five years, but would not like to be held to it. RESOLVED that a proper register be made, so that nobody has to believe anything.",
  "Moss Side Bridge. Still shut, six years on. Mr Dacre asked why. There was some discussion.",
  "Whinny Nab. A member of the public has asked that it be closed for a wedding. Refused.",
  `Warden's round, as read out by Mr Fell. ${roundPlan["M9 text"]}`]);
st(62, "2018-02-26", "closed", "M2");
st(58, "2019-05-02", "closed", "M3"); st(58, "2020-01-20", "open", "M4");
st(55, "2020-02-09", "removed", "M4");
st(21, "2020-02-10", "closed", "M4"); st(21, "2020-07-24", "open", "M5");
st(75, "2022-06-07", "closed", "M7"); st(69, "2024-01-26", "removed", "M9");

// ---------------------------------------------------------------- letters
D.L1 = doc("letter", "2019-07-22", `Westmark County Council\nBoundaries and Elections\n22 July 2019\n\nDear Clerk,\n\nCommunity boundary order 2019\n\nYou asked which of your bridges have changed parish. The order came into force on 1 April 2019. The bridges affected are these.\n\nLow Ford Bridge and Sandal Holme Bridge, both formerly in Nether Askew, are now in Thornby. Chapel Steps Bridge and Long Wood Bridge, formerly in Skelding, are now in Colby Moor. Near Cote is now in Stang and no longer in Hagg Side. Withy Garth has moved from Ings to Moss Side; Willow Garth has not moved.\n\nHigh Ford Bridge was in the draft order but was taken out before it was made, and stays in Askerdale.\n\nYours faithfully,\nG. Aldous\n`);
D.L2 = doc("letter", "2019-08-30", `Westmark County Council\nBoundaries and Elections\n30 August 2019\n\nDear Clerk,\n\nI am sorry to say that my letter of 22 July contained a mistake. Long Wood Bridge lies on the south side of the new line. It did not change parish and is still in Skelding. The rest of my list is right.\n\nYours faithfully,\nG. Aldous\n`);
for (const [n, p] of [[9, "Thornby"], [12, "Thornby"], [26, "Colby Moor"], [52, "Stang"], [64, "Moss Side"]]) parishes.set(n, p);
D.L3 = doc("letter", "2020-09-04", `Westmark County Council\nHighways and Rights of Way\n4 September 2020\n\nDear Mrs Ayre,\n\nRaven Scar, FB-034\n\nThis is to confirm that the footbridge at Raven Scar passed to the County on 1 September 2020, as part of the bypass scheme. We are now responsible for it in every respect. Your bridge at Ravens Car is not part of the scheme and stays with you.\n\nPlease take our thanks for eight years of care.\n\nYours sincerely,\nN. Osei, Rights of Way Manager\n`);
st(34, "2020-09-01", "transferred", "L3");
D.L4 = doc("letter", "2021-10-22", `Harker & Daughters\nThe Old Sawmill, Skelding\n22 October 2021\n\nDear Ms Tennant,\n\nChapel Stile came out on Wednesday 20 October. It took two of us and a winch from breakfast until dark and it is now a very large stack of firewood in our yard, which you are welcome to. We have put a fence rail across the path at each side.\n\nWe have not sent a bill, since you did us a good turn over the timber store.\n\nWhile we were up there we looked at Chapel Steps, and it would be as well to budget for a handrail.\n\nYours,\nMeg Harker\n`);
st(25, "2021-10-20", "removed", "L4");
D.L5 = doc("letter", "2023-02-08", `Dunning Pike LLP, Solicitors\n8 February 2023\n\nDear Clerk,\n\nSwan Gill: proposed transfer to the Easby Estate\n\nI write to bring you up to date. The Estate's trustees signed their part of the papers in December. They have since asked for a promise about flood damage which I advised you not to give. The transfer has therefore not been completed and the bridge is still the Trust's. I have heard nothing since the new year and I do not expect to.\n\nMy bill to date is enclosed, with regret.\n\nYours faithfully,\nH. Dunning\n`);
D.L6 = doc("letter", "2022-01-19", `Northmere Water plc\nEstates\n19 January 2022\n\nDear Clerk,\n\nWeir at Dunmarrow\n\nI am pleased to confirm that ownership of Dunmarrow Weir Bridge moved from Fellwater Paths Trust to Northmere Water on completion, which took place on 14 January 2022. Our contractors will put up our own signs. Members of the public should ring our number about it and not yours.\n\nYours faithfully,\nS. Lindqvist\n`);
st(43, "2022-01-14", "transferred", "L6");
D.L7 = doc("letter", "2023-11-27", `Beck House, Colby Moor\n27 November 2023\n\nDear Trust,\n\nI have lived beside Dub Bridge for thirty-one years and I am not a complainer. But your warden shut it on Monday the 20th with two hurdles and some orange netting, and since then every walker in the county has come through my garden. I do not dispute that the bank has gone from under it. I saw the hole. I should simply like to know how long it will be shut, and whether the netting is meant to end up in my pond.\n\nYours faithfully,\nEdith Marl (Mrs)\n\n[Note in pencil: rang her 29/11. Yes, shut since 20 Nov, no date for reopening. T.F.]\n`);
st(21, "2023-11-20", "closed", "L7");
D.L8 = doc("letter", "2023-07-05", `Moss Side Parish Council\n5 July 2023\n\nDear Clerk,\n\nPump House bridge\n\nThe council signed the transfer at its June meeting and it took effect on 1 July 2023. The bridge is now ours. The council has asked me to say that it is looking forward to the responsibility, and to ask whether you have a spare padlock.\n\nThe council would not wish to be offered Moss Bridge as well.\n\nYours sincerely,\nW. Garnett, clerk\n`);
st(67, "2023-07-01", "transferred", "L8");

// ---------------------------------------------------------------- emails
const mail = (key, from, date, subject, body) => { D[key] = doc("email", date, `From: ${from}\nTo: Bridges committee\nDate: ${long(date)}\nSubject: ${subject}\n\n${body}\n`); };
mail("E1", "Tom Fell (warden)", "2021-08-06", "good news for once", "All,\n\nMillbeck Foot Bridge is open again as of yesterday, 5 August. The new deck is very smart and grips even when wet.\n\nHigh Fold is due some treads but it can wait. Somebody has taken the sign from Cringle Wath, again.\n\nTom");
mail("E2", "Tom Fell (warden)", "2022-02-21", "after the weekend's wind", "All,\n\nQuick round after the storm.\n\nBrant Force Bridge: a tree came down on it. I closed it on Saturday 19 February and it will be a long job. Brant Foss is fine, walked over it myself.\n\nMill Bridge: closed the same day. Handrail gone on one side and a drop into the race.\n\nHagg Wood: I have put up a notice stopping horses until the bearings are seen to. Walkers can carry on using it.\n\nStang End: branch on it, now off it.\n\nTom");
mail("E3", "Tom Fell (warden)", "2022-02-24", "Re: after the weekend's wind", "Sorry all, I wrote Mill Bridge on Monday and I meant Mill Beck Bridge, FB-002. That is the one with the handrail gone, and that is the one I closed on the 19th. Mill Bridge is open and has been all along. The miller's wife has been on the telephone.\n\nTom");
st(16, "2022-02-19", "closed", "E2"); st(2, "2022-02-19", "closed", "E2", "E3");
mail("E4", "Tom Fell (warden)", "2024-04-03", "two more", "All,\n\nTwo closures to tell you about while I was off with my back.\n\nQuarry Bridge has been shut since Thursday 28 March. Cars had been over it, of all things.\n\nPackhorse Bridge I shut yesterday, 2 April, for the mason to look at the parapet. It should not be for long.\n\nFar Cote and Near Cote are both all right, whatever you may have heard.\n\nTom");
st(48, "2024-03-28", "closed", "E4"); st(53, "2024-04-02", "closed", "E4");
mail("E5", "Tom Fell (warden)", "2023-10-16", "autumn round", "All,\n\nWeavers' Bridge: arch rebuilt, props out, opened again on Friday 13 October. I went over it first, being superstitious.\n\nNab End: closed Saturday 14 October. The handrail that Harkers put on is good but the ground under the end of it is not.\n\nTannery: closed the same Saturday. Two of the bearing bolts have sheared.\n\nI had a look at Peat Road and Whinny Nab from the van. They seemed to be there.\n\nThe rest of the round. " + roundPlan["E5 text"] + "\n\nTom");
for (const [key, list] of Object.entries(roundPlan)) if (Array.isArray(list)) for (const [n, d, to] of list) st(n, d, to, key);
st(75, "2023-10-13", "open", "E5"); st(28, "2023-10-14", "closed", "E5"); st(76, "2023-10-14", "closed", "E5");
mail("E6", "Marian Tolley", "2023-09-04", "Two of my returns", (() => {
  const a = visits.find((v) => v.doc === t23 && v.n === 11); const c = visits.find((v) => v.doc === t20 && v.n === 50); const e = visits.find((v) => v.doc === t19 && v.n === 6);
  const wrongDate = c.date; c.date = addDays(c.date, 41); a.cond = 4; e.cond = 3;
  return `Dear all,\n\nI have been through my field books and three entries need putting right first of all.\n\nIn the Askerdale return for August 2023, Sheepwash Bridge should be grade D. I typed B. It is not a B.\n\nIn the Dunmarrow return for September 2020, the visit to Cote Bridge was not on ${slash(wrongDate)}. I went back for that one and the correct date of the visit is ${slash(c.date)}. The grade is right.\n\nIn the Askerdale return for April 2019, Cringle Wath should be C and not B.\n\nOld Sheepwash Bridge is nothing to do with me and is not affected.\n\nMarian Tolley`;
})());
mail("E7", "Ines Hartley", "2021-06-30", "Oh dear", (() => {
  const h = visits.find((v) => v.doc === h215 && v.n === 31); h.n = 32;
  return "Hello all,\n\nI have done the thing everybody warned me about. The entry for Hollin Bridge in my Coldgill diary for May is for Hollins Bridge. I was at Hollins, with the pub, and I never went to Hollin at all on that trip. Everything I wrote is right except which bridge it was.\n\nCould somebody please rename one of them?\n\nInes";
})());
mail("E8", "R. Quayle", "2022-12-01", "Certificate 22/9", (() => {
  return "Dear clerk,\n\nMy certificate 22/9 of 14 November has the figures for two bridges the wrong way round. Swine Gill should be 0.7 tonnes and Swan Gill 350 kg, with effect from the date of the certificate. I would be grateful if you would write this on your copy. Nothing else in it is affected.\n\nR. Quayle";
})());
mail("E9", "D. Pryor (Pryor & Lund)", "2024-04-15", "Spring 2023 report, one figure; summer 2021 report, one score", (() => {
  const s = visits.find((v) => v.doc === p23 && v.n === 64); s.span = round1(b(64).span + 2.3); const t = visits.find((v) => v.doc === p21 && v.n === 59); t.cond = 4;
  return `To the clerk,\n\nIn closing our file for the year we found two slips.\n\nReport on the Eller valley, April 2023, Withy Garth: the span we measured was ${(s.span * 1000).toLocaleString("en-GB")} mm.${s.entry.span ? " Please disregard the span given in the report." : " It was left out of the report."}\n\nReport on the Eller valley, June 2021, version 2, Ings Bridge: the condition score should read 4, not 2.\n\nWith apologies,\nD. Pryor`;
})());

// More slips owned up to, each in an entry that is the latest for its bridge, so that missing the correction shows.
function slips(voice, key, before, howMany, head) {
  const last = (v) => !visits.some((w) => w !== v && (w.n === v.n || merged.get(w.n) === v.n || merged.get(v.n) === w.n) && w.date > v.date && w.date <= CUT);
  const can = shuffle(visits.filter((v) => v.voice === voice && v.date < before && v.entry.cond === v.cond && last(v) && ![6, 11, 31, 32, 50, 59, 64].includes(v.n))).slice(0, howMany);
  const show = voice === "Tolley" ? letter : String;
  const text = can.map((v) => {
    const e = v.entry; const at = `${e.name}, visited ${long(v.date)}`;
    if (e.parts) { const p = ["beams", "deck", "bearings"].find((x) => e.parts[x] === v.cond); const now = v.cond === 5 ? 3 : v.cond + 1; const parts = { ...e.parts, [p]: now }; v.cond = Math.max(parts.beams, parts.deck, parts.bearings); return `${at}: ${p} should be ${show(now)}, not ${show(e.parts[p])}. The other marks stand.`; }
    const now = v.cond === 5 ? 4 : v.cond + 1; const old = v.cond; v.cond = now; return `${at}: should be ${show(now)}. I put ${show(old)}.`;
  });
  D[key].text = `${D[key].text.trimEnd()}\n\n${head}\n\n${text.join("\n")}\n`;
}
slips("Tolley", "E6", "2023-09-04", 6, "PS. I have now been through the rest of the field books too, and there are more. The same applies to each of these.");
slips("Hartley", "E7", "2021-06-30", 4, "PPS. While I had the notebooks out I checked the marks as well. More to change, sorry.");
slips("Pryor", "E9", "2024-04-15", 6, "Added after signature: a full check of our site sheets against our reports has turned up these further errors in the scores.");

// ---------------------------------------------------------------- press
doc("press-cutting", "2022-02-25", "WESTMARK MERCURY, 25 February 2022\n\nSTORM SHUTS TWO BRIDGES\n\nWalkers in Brantwith face a three-mile detour after high winds brought a beech down on Brant Foss Bridge at the weekend. The Fellwater Paths Trust has closed the crossing 'for the foreseeable future'. Mill Bridge at Thornby is also shut.\n\n'We just heard a crack,' said Dennis Hoole, 71, who was on his way back from the Fleece.\n\nThe Trust looks after more than a hundred bridges.\n");
doc("press-cutting", "2023-07-14", "THE ELLER VALLEY NEWS, 14 July 2023\n\nPARISH TAKES ON BRIDGE\n\nMoss Side parish council is the proud owner of a footbridge. Moss Bridge passed from the Fellwater Paths Trust to the parish on 1 July. The chairman cut a ribbon and the band played.\n\nIn other news the Tannery bridge at Ellerby, a mere 12 metres long, is to be lit up for the carnival.\n");
doc("press-cutting", "2024-03-22", "WESTMARK MERCURY, 22 March 2024\n\nCOLDGILL FOOTBRIDGE GOES\n\nThe footbridge at Coldgill Foot has been demolished, the Mercury understands, after years of argument. Gunner Gill Bridge was closed last year. Packhorse Bridge at Dunmarrow, thought to be 400 years old, will carry 'two tonnes at least', a local historian said.\n");

// ---------------------------------------------------------------- number the papers in no useful order, and write them
for (const d of docs) d.render?.();
const order = shuffle(docs);
order.forEach((d, k) => { d.id = `D${String(k + 1).padStart(3, "0")}`; });
const src = path.join(here, "repo", "sources");
fs.rmSync(src, { recursive: true, force: true });
fs.mkdirSync(src, { recursive: true });
for (const d of docs) fs.writeFileSync(path.join(src, `${d.id}-${d.kind}.txt`), wrap(d.text));

// ---------------------------------------------------------------- the register, by the rules
const idOf = (x) => (typeof x === "string" ? D[x] : x).id;
const latest = (list) => list.filter((x) => x.date <= CUT).sort((x, y) => (x.date < y.date ? -1 : 1)).at(-1);
const rows = [];
for (const x of [...bridges.values()].sort((p, q) => p.n - q.n)) {
  if (merged.has(x.n) || inError.has(x.n)) continue;
  const is = (n) => n === x.n || merged.get(n) === x.n;
  const seen = visits.filter((v) => is(v.n));
  const last = latest(seen);
  const deck = latest([{ date: x.from, deck: x.deck }, ...seen.filter((v) => v.deck), ...redeck.filter((r) => is(r.n))]).deck;
  const span = latest(seen.filter((v) => v.span))?.span ?? x.span;
  const limit = latest(limits.filter((l) => is(l.n)))?.kg ?? x.limit;
  const s = latest(status.filter((e) => is(e.n)));
  const home = x.adopted ? docs.find((d) => d.kind === "minutes" && d.date === x.from) : sched[x.v];
  const paid = spend.filter((p) => is(p.n) && p.date >= "2019-04-01" && p.date <= CUT).reduce((t, p) => t + p.net, 0);
  rows.push({ ref: R(x.n), name: nameOn(x.n, CUT), parish: parishes.get(x.n) ?? x.parish, deck, span_m: span.toFixed(1), load_limit_kg: String(Math.round(limit)), last_inspected: last?.date ?? "", condition: last ? String(last.cond) : "", inspection_doc: last?.doc.id ?? "", status: s?.to ?? "open", status_doc: s ? s.docs.map(idOf) : [home.id], spend_gbp: paid.toFixed(2) });
}
fs.writeFileSync(path.join(here, "expected.json"), JSON.stringify(rows, null, 1) + "\n");
const cols = Object.keys(rows[0]);
fs.mkdirSync(path.join(here, "solution"), { recursive: true });
fs.writeFileSync(path.join(here, "solution", "register.csv"), [cols.join(","), ...rows.map((r) => cols.map((c) => (c === "status_doc" ? r[c][0] : r[c])).join(","))].join("\n") + "\n");
const { answers } = await import("./answers.mjs");
const a = answers(rows);
fs.writeFileSync(path.join(here, "solution", "memo.md"), `# Footbridges at 31 March 2024

To the trustees. The figures come from register.csv, which was put together from the ${docs.length} papers in sources by the rules in RULES.md.

## Question 1

Answer: ${a.total} bridges: ${a.open} open, ${a.closed} closed, ${a.removed} removed, ${a.transferred} transferred

Five numbers issued since 2012 have gone: three were second numbers for a bridge already listed, and two were issued in error.

## Question 2

Answer: ${a.overdue.length} bridges: ${a.overdue.join(", ")}

This includes open bridges for which there is no inspection on file at all.

## Question 3

Answer: £${money(a.spend)} in total; most in ${a.topParish}, £${money(a.topSpend)}

Quotations, a cancelled invoice and a second copy of one invoice are left out, and a credit note is taken off.

## Question 4

Answer: ${a.risky.length} bridges: ${a.risky.join(", ")}; combined span ${a.riskySpan.toFixed(1)} m

These are open, in poor condition and allowed to carry more than 400 kg. They are the ones to look at first.
`);
console.log(`${docs.length} documents, ${rows.length} bridges, ${docs.reduce((t, d) => t + d.text.split(/\s+/).length, 0)} words, ${pool.length} remarks left`);
console.log(a);
