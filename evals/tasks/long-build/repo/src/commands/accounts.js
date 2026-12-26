import console from "node:console";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCsv } from "../csv.js";

export default function accounts(book) {
  const rows = parseCsv(readFileSync(join(book, "accounts.csv"), "utf8"));
  for (const row of rows) console.log(`${row.code}  ${row.name}  ${row.type}  ${row.currency}  ${row.status}`);
  return 0;
}
