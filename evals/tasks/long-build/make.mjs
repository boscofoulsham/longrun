// Writes repo/sample: a book and one export from each bank. All names and figures are invented. Run: node evals/tasks/long-build/make.mjs
import console from "node:console";
import fs from "node:fs";
import path from "node:path";
import { parse } from "./solution/src/args.js";
import { Book } from "./solution/src/book.js";
import importFile from "./solution/src/commands/import.js";
import post from "./solution/src/commands/post.js";

let seed = 20250430;
const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff);
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (list) => list[int(0, list.length - 1)];
const two = (n) => String(n).padStart(2, "0");
const fixed = (minor) => `${minor < 0 ? "-" : ""}${Math.floor(Math.abs(minor) / 100)}.${two(Math.abs(minor) % 100)}`;
const commas = (minor) => fixed(minor).replace(/\B(?=(\d{3})+\.)/g, ",");

const sample = path.join(import.meta.dirname, "repo", "sample");
const dir = path.join(sample, "book");
const bank = path.join(sample, "bank");
fs.rmSync(sample, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
fs.mkdirSync(bank);
const put = (file, text, encoding = "utf8") => fs.writeFileSync(file, text, encoding);

put(path.join(dir, "book.json"), JSON.stringify({ name: "Brackwater Kilns Ltd", base: "GBP", yearStart: "04", firstMonth: "2025-04", closedTo: null, yearsClosed: [], reopened: [], accounts: { suspense: "9999", rounding: "7900", fx: "7910", retained: "3100", vatInput: "1500", vatOutput: "2200" }, companyNumber: "BK-0417 (invented)" }, null, 2) + "\n");
put(path.join(dir, "accounts.csv"), `# Chart of accounts, Brackwater Kilns Ltd
# Dilys: ask me before adding anything below 3000

code,name,type,currency,status
1000,Harbour current account,asset,GBP,open
1010,Savings at Ness & Tay,asset,,open
1100,Trade debtors,asset,GBP,
1210,Nordbank euro account,asset,EUR,open
1220,Paylane balance,asset,GBP,open
1300,"Stock: clay, glaze and props",asset,GBP,open
1500,VAT on purchases,asset,GBP,open
1600,"Kilns and wheels (the ""big blue"" one included)",asset,GBP,open
2000,Trade creditors,liability,GBP,open
2050,Company cards,liability,GBP,open
2100,Loan from the Tidewater fund,liability,GBP,open
2110,Supplier credit Yamane Kogyo,liability,JPY,open
2200,VAT on sales,liability,GBP,open
2300,Wages and tax owed,liability,GBP,open

# capital
3000,Share capital,equity,GBP,open
3100,Retained profit,equity,GBP,open

4000,Kiln sales,income,GBP,open
4010,Clay and glaze sales,income,GBP,open
4020,Evening classes,income,GBP,open
4030,Repairs and firing,income,GBP,open
4900,Interest received,income,GBP,open
# old shop, gone since the move
4990,Market stall takings,income,GBP,closed
5000,Clay and materials bought,expense,GBP,open
5010,Kiln parts,expense,GBP,open
6000,Wages,expense,GBP,open
6100,"Rent, studio",expense,GBP,open
6110,"Rent, storage unit",expense,GBP,open
6200,Courier and freight,expense,GBP,open
6300,Gas and electricity,expense,GBP,open
6400,Telephone and software,expense,GBP,open
6500,Travel and parking,expense,GBP,open
6600,Staff meals,expense,GBP,open
6700,Card and bank fees,expense,GBP,open
6800,Insurance,expense,GBP,open
7900,Rounding,expense,GBP,open
7910,Currency gains and losses,expense,GBP,open
9999,Suspense,asset,GBP,open
`);
put(path.join(dir, "vat.csv"), "code,percent,from\nS,17.5,2008-01-01\nS,20,2011-01-04\nR,5,2001-01-01\nZ,0,1994-01-01\n# hospitality scheme, never used so far\nH,12.5,2025-05-01\n");
let eur = 8540;
let jpy = 5190;
const rates = [];
for (let d = new Date("2025-03-25T00:00:00Z"); d <= new Date("2025-05-30T00:00:00Z"); d = new Date(d.getTime() + 86_400_000)) {
  const day = d.toISOString().slice(0, 10);
  if ([0, 6].includes(d.getUTCDay())) continue;
  eur += int(-28, 27);
  jpy += int(-12, 12);
  rates.push(`${day},EUR,0.${eur}`, `${day},JPY,0.00${jpy}`, `${day},USD,0.${int(7480, 7790)}`);
}
put(path.join(dir, "rates.csv"), `date,currency,rate\n${rates.reverse().join("\n")}\n`);
put(path.join(dir, "rules.txt"), `# Rules for bank imports. The order matters, see docs/05-rules.md.

rule "Rent and storage"
  when text starts "tidewater estates"
  split 6100 70, 6110 30

rule "Couriers" priority 10
  when text contains "parcelwing"
  when amount below 0
  post 6200 vat S
  tag shipping
  text "Courier: {text}"

rule "Courier claims" priority 10
  when text contains "parcelwing"
  when amount above 0
  post 6200
  tag shipping, claims

rule "Energy"
  when text word "gas"
  unless text contains "station"
  post 6300 vat R

rule "Phones and software"
  when text contains "fennelcom"
  post 6400 vat S
rule "Clay pit"
  when text contains "clay"
  when amount below 0
  post 5000 vat S

# Customers pay by transfer and quote their invoice
rule "Customers"
  when text word "BKI"
  when amount above 0
  post 1100

rule "Wages"
  when text is "wages april"
  post 2300

# Dilys enters transfers between our own accounts by hand, once
rule "Between our accounts" priority 50
  when text contains "own transfer"
  ignore

rule "Interest"
  when text word "interest"
  when account is 1010, 1210
  post 4900

rule "Bank charges"
  when text contains "charges"
  when amount between -50 and -0.01
  post 6700

rule "Paylane fees" priority 30
  when text starts "Fee:"
  when account is 1220
  post 6700

rule "Classes" priority 5
  when account is 1220
  when text contains "class"
  post 4020 vat Z
  tag classes

rule "Web shop"
  when account is 1220
  post 4010 vat S
  tag webshop

rule "Paylane payouts" priority 40
  when account is 1220
  when text starts "payout"
  ignore

rule "Card: parking and trains"
  when account is 2050
  when text contains "park"
  post 6500 vat S

rule "Card: trains"
  when account is 2050
  when text contains "rail"
  post 6500 vat Z

rule "Card: meals"
  when account is 2050
  when text word "cafe"
  post 6600

rule "Kiln parts"
  when text contains "kiln"
  when amount below 0
  unless account is 1220
  post 5010 vat S

# The accountant wants to see these
rule "Big spend"
  when amount below -1,000
  tag review

rule "Turn of the month"
  when day between 29 and 2
  tag cutoff
`);
put(path.join(dir, "journal.jsonl"), "");

const book = () => new Book(dir);
const entry = (date, text, lines, more = []) => post.run(book(), ["--date", date, "--text", text, ...more, ...lines], { parse });
entry("2025-04-01", "Opening balances", ["1000=18,412.77", "1010=25,000.00", "1210=6,250.00EUR", "1300=9,140.00", "1600=41,300.00", "1100=7,265.20", "2110=-1,840,000JPY@0.005192", "2100=-22,000.00", "2000=-3,118.45", "3000=-10,000.00", "3100="], ["--tag", "opening"]);
const customers = ["Ottery St Clare school", "Penhale Pottery", "Studio Lindqvist", "Mudlark Collective", "Aberlour Arts Centre", "Fired Up Bristow", "The Glaze Barn", "Harrow Lane Ceramics", "Saltmarsh Makers"];
const goods = [["4000", "Top-loading kiln TL-60", 118000, 264000, "S"], ["4000", "Second-hand wheel", 21000, 59000, "S"], ["4010", "Stoneware clay, pallet", 8400, 31000, "S"], ["4010", "Raku glaze set", 3200, 9900, "S"], ["4030", "Element replacement on site", 9500, 28000, "S"], ["4030", "Firing service, 3 loads", 4500, 13500, "S"], ["4020", "Private group class", 12000, 24000, "Z"]];
const open = [];
let invoice = 2210;
const plan = [];
for (let i = 0; i < 74; i++) plan.push(["sale", int(1, 30)]);
for (let i = 0; i < 34; i++) plan.push(["purchase", int(1, 30)]);
for (let i = 0; i < 9; i++) plan.push(["euro", int(2, 30)]);
plan.sort((a, b) => a[1] - b[1]);
const suppliers = [["Dunmore Clay Pits", "5000"], ["Ferrum & Oxide Supplies", "5000"], ["Resistor House Ltd", "5010"], ["Kestrel Thermocouples", "5010"], ["Wharf Office Supplies", "6400"], ["Marlin Freight", "6200"]];
for (const [what, day] of plan) {
  const date = `2025-04-${two(day)}`;
  if (what === "sale") {
    const [code, name, low, high, vat] = pick(goods);
    const customer = pick(customers);
    const gross = int(low, high);
    const ref = `BKI-${++invoice}`;
    entry(date, `${name}, ${customer}`, [`1100=${fixed(gross)}`, `${code}=-${fixed(gross)}/${vat}`], ["--ref", ref]);
    open.push({ day, ref, customer, gross });
  } else if (what === "purchase") {
    const [name, code] = pick(suppliers);
    const gross = int(1800, 64000);
    entry(date, `${name} ${pick(["invoice", "bill", "order"])} ${int(1000, 9999)}`, [`${code}=${fixed(gross)}/S`, `2000=`], rnd() < 0.3 ? ["--tag", pick(["studio", "workshop", "stock,studio"])] : []);
  } else entry(date, `${pick(["Tonwerk Emsland", "Glasuren Vogt", "Atelier Noor"])} ${int(20000, 29999)}`, [`${pick(["5000", "5010"])}=${fixed(int(3500, 48000))}EUR`, "2000="], ["--tag", "abroad"]);
}
entry("2025-04-28", "Wages for April", ["6000=9,870.00", "2300="]);

// Harbour: newest first, with a preamble, CRLF and a byte order mark
const moves = [];
const add = (day, type, text, amount) => moves.push({ day, type, text, amount });
for (const o of open) if (rnd() < 0.62 && o.day < 24) add(Math.min(30, o.day + int(3, 14)), "BGC", `${o.customer.toUpperCase().slice(0, 18)}  ${o.ref}`, o.gross);
for (let i = 0; i < 17; i++) add(int(1, 30), "DD", `PARCELWING ${int(8000, 8999)}`, -int(640, 8800));
for (let i = 0; i < 4; i++) add(int(3, 29), "BGC", `Parcelwing claim ${int(100, 999)}`, int(900, 5200));
add(1, "SO", "TIDEWATER ESTATES RENT APR", -186535);
add(14, "DD", "Brit-Gas 0098812 business", -41237);
add(17, "DEB", "GAS STATION A47", -6120);
add(9, "DD", "FENNELCOM MOBILE", -8840);
add(22, "DD", "FENNELCOM CLOUD\nSTORAGE 2TB", -1799);
add(28, "BP", "WAGES APRIL", -751240);
add(11, "BP", "DUNMORE CLAY PITS LTD", -112500);
add(23, "DEB", "KILN SHELF CO, LEITH", -28460);
add(30, "CHG", "ACCOUNT CHARGES", -1250);
add(15, "TFR", "OWN TRANSFER 1010", -400000);
add(16, "DEB", "", -2350);
add(24, "CHQ", 'CHEQUE 000412 "MACHYNLLETH"', -15000);
for (let i = 0; i < 2; i++) add(18, "DEB", "HARBOUR PARKING", -450);
moves.sort((a, b) => a.day - b.day);
let balance = 1841277;
for (const m of moves) m.balance = balance += m.amount;
const cell = (t) => (/[",\n]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t);
const harbour = (list) => "\uFEFF" + ["Harbour Bank plc", 'Account,"BRACKWATER KILNS LTD"', "Sort code 00-00-00 (example)", "", "Date,Type,Description,Paid out,Paid in,Balance",
  ...[...list].reverse().map((m) => [`${two(m.day)}/04/2025`, m.type, cell(m.text), m.amount < 0 ? cell(commas(-m.amount)) : "", m.amount > 0 ? cell(`£${commas(m.amount)}`) : "", cell(m.balance < 0 ? `${commas(-m.balance)} OD` : commas(m.balance))].join(","))].join("\n").replace(/\n/g, "\r\n") + "\r\n";
put(path.join(bank, "harbour-2025-04-to-10.csv"), harbour(moves.filter((m) => m.day <= 10)));
put(path.join(bank, "harbour-2025-04.csv"), harbour(moves));

const german = (minor, behind) => { const t = commas(Math.abs(minor)).replace(/[.,]/g, (c) => (c === "." ? "," : ".")); return minor >= 0 ? t : behind ? `${t}-` : `-${t}`; };
const nord = [["01.04.2025", "31.03.2025", "Kontoführung März", -890]];
let euro = 625000;
nord.pop();
for (let day = 2; day <= 30; day += int(1, 3)) nord.push([`${two(day)}.04.2025`, `${two(Math.min(30, day + int(0, 2)))}.04.2025`, pick(["Tonwerk Emsland GmbH Rechnung", "Glasuren Vogt, Köln", "Töpferei Brügge Gutschrift", "Atelier Noor clay order", "PARCELWING Zürich", "Messe München Standgebühr", "Sönke Jürgens Workshop"]) + ` ${int(100, 999)}`, rnd() < 0.7 ? -int(1500, 98000) : int(4000, 120000)]);
nord.push(["30.04.2025", "30.04.2025", "Interest / Zinsen 04", 214]);
put(path.join(bank, "nordbank-2025-04.csv"), ["Buchungstag;Valuta;Verwendungszweck;Betrag;Währung;Status",
  ...nord.map(([a, b, t, m], i) => { const pending = i === 5 || i === nord.length - 2; if (!pending) euro += m; return [a, b, t, german(m, i % 3 === 0), "EUR", pending ? "vorgemerkt" : "gebucht"].join(";"); }), `Saldo;;;${german(euro)};EUR;`].join("\r\n") + "\r\n", "latin1");

const mt = [];
let open60 = 2500000;
const swift = (m) => `${Math.floor(Math.abs(m) / 100)},${m % 100 === 0 ? "" : two(Math.abs(m) % 100)}`;
for (const [k, [from, to]] of [[1, 15], [16, 30]].entries()) {
  mt.push(`:20:NT2504${k + 1}`, ":25:00000000/00000000", `:28C:${k + 7}/1`, `:60F:C2504${two(from)}GBP${swift(open60)}`);
  const list = k === 0
    ? [[3, "D", 125000, "SO", "Quarterly payment to the Tidewater fund for the loan agreed in 2023, instalment 7 of 20"], [9, "C", 31250, "BGC", null], [15, "C", 400000, "TFR", "OWN TRANSFER from current account"]]
    : [[18, "D", 9900, "DD", "Kestrel Mutual insurance for the workshop, monthly premium, policy 88-1-2204 (paid by instalment)"], [22, "RD", 9900, "DD", "Returned: Kestrel Mutual insurance"], [25, "RC", 31250, "BGC", "Grant paid in error, taken back"], [30, "C", 5187, "INT", "Gross interest to 30 April"]];
  for (const [day, mark, amount, type, text] of list) {
    mt.push(`:61:2504${two(day)}${day % 2 ? `04${two(day)}` : ""}${mark}${swift(amount)}N${type.padEnd(3, "X")}${type === "BGC" && !text ? "COUNTY CRAFT GRANT//B771" : `NONREF//${int(10000, 99999)}`}`);
    if (text) mt.push(`:86:${text.slice(0, 65)}`, ...(text.length > 65 ? [text.slice(65)] : []));
    open60 += mark === "C" || mark === "RD" ? amount : -amount;
  }
  mt.push(`:62F:C2504${two(to)}GBP${swift(open60)}`, `:64:C2504${two(to)}GBP${swift(open60)}`, "-");
}
put(path.join(bank, "savings-2025-04.sta"), mt.join("\r\n") + "\r\n");

const shops = ["CAFE MERIDIAN", "HARBOUR PARK & RIDE", "NORTHERN RAIL TICKETS", "KILN FURNITURE DIRECT", "THE CAFETERIA LEEDS", "WHARF HARDWARE", "CITY CAR PARK 12", "OXIDE & ASH LTD", "GAS & WELDING SUPPLY"];
const cards = [];
for (let day = 1; day <= 30; day += int(0, 2)) cards.push([day, pick(shops), rnd() < 0.08 ? int(500, 4000) : -int(240, 14500), int(1000, 9999), pick(["4417", "4417", "2093"])]);
const net = cards.reduce((a, c) => a + c[2], 0);
put(path.join(bank, "cards-2025-04.txt"), ["H20250501GBP BRACKWATER KILNS LTD", ...cards.map(([d, s, m, cat, card]) => `D202504${two(d)}${String(Math.abs(m)).padStart(12, "0")}${m < 0 ? "D" : "C"}${s.padEnd(25)}${cat}${card}`), `T${String(cards.length).padStart(6, "0")}${String(Math.abs(net)).padStart(14, "0")}${net < 0 ? "D" : "C"}`].join("\n") + "\n");

const items = [];
for (let i = 0; i < 46; i++) {
  const type = i % 15 === 14 ? "payout" : rnd() < 0.1 ? "refund" : "charge";
  const amount = type === "payout" ? int(20000, 60000) : int(900, 16500);
  const zone = pick(["+01:00", "+01:00", "-05:00", "Z"]);
  items.push({ id: `pl_${int(100000, 999999)}`, created: `2025-04-${two(int(1, 30))}T${two(int(0, 23))}:${two(int(0, 59))}:${two(int(0, 59))}${zone}`, type, status: rnd() < 0.1 ? pick(["pending", "failed"]) : "settled", amount, fee: type === "charge" ? Math.round(amount * 0.014) + 20 : 0, description: type === "payout" ? "Payout to Harbour" : pick(["Evening class, spring term", "Taster class for two", "Glaze sampler", "Stoneware clay 12.5 kg", "Gift card", "Throwing tools", "Kiln gloves"]) });
}
put(path.join(bank, "paylane-2025-04.json"), JSON.stringify({ currency: "GBP", items }, null, 1) + "\n");

// The first ten days were already imported in the middle of the month
importFile.run(book(), ["harbour", path.join(bank, "harbour-2025-04-to-10.csv"), "--account", "1000"], { parse });
console.log(`${book().entries.length} entries, ${moves.length} harbour, ${nord.length} nordbank, ${cards.length} cards, ${items.length} paylane`);
