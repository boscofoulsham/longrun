import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { parseCsv, toCsv } from "./csv.js";
import { report } from "./report.js";
import { boxoffice } from "./sellers/boxoffice.js";
import { nest } from "./sellers/nest.js";
import { sidecurtain } from "./sellers/sidecurtain.js";
import { readShows } from "./shows.js";

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** files: [{ name, text }]. Returns the three outputs as rows. */
export function takings(files, shows) {
  const sales = [];
  const rejects = [];
  for (const seller of [boxoffice, nest, sidecurtain]) {
    const found = seller.read(files.filter((f) => seller.pattern.test(f.name)), shows);
    sales.push(...found.sales.map((s) => ({ seller: seller.name, ...s })));
    rejects.push(...found.rejects);
  }
  sales.sort((a, b) => compare(a.sold_at, b.sold_at) || compare(a.seller, b.seller) || compare(a.ref, b.ref));
  rejects.sort((a, b) => compare(a.file, b.file) || a.line - b.line);
  return { sales, report: report(sales, shows), rejects };
}

function main() {
  const { values } = parseArgs({ options: { inbox: { type: "string", default: "inbox" }, out: { type: "string", default: "out" } } });
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const shows = readShows(parseCsv(fs.readFileSync(path.join(root, "data/shows.csv"), "utf8")));
  const files = fs
    .readdirSync(values.inbox, { withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => ({ name: f.name, text: fs.readFileSync(path.join(values.inbox, f.name), "utf8") }));
  const result = takings(files, shows);
  fs.mkdirSync(values.out, { recursive: true });
  const write = (name, columns, rows) => fs.writeFileSync(path.join(values.out, name), toCsv(columns, rows));
  write("sales.csv", ["seller", "ref", "kind", "sold_at", "show", "tickets", "net_pence"], result.sales);
  write("report.csv", ["week", "show", "title", "tickets", "boxoffice_pence", "nest_pence", "sidecurtain_pence", "total_pence"], result.report);
  write("rejects.csv", ["file", "line", "reason"], result.rejects);
  process.stdout.write(`${result.sales.length} rows imported, ${result.rejects.length} rejected\n`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
