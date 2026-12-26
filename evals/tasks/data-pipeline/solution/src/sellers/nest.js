import { parseCsv } from "../csv.js";
import { roundPence } from "../money.js";
import { clock } from "../time.js";

/** "1.234,50" to pence, or null. */
export function germanPence(text) {
  const m = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?$/.exec(text.trim());
  return m ? Number(m[1].replaceAll(".", "")) * 100 + Number((m[2] ?? "").padEnd(2, "0")) : null;
}

export const nest = {
  name: "nest",
  pattern: /^nest-.*\.csv$/,
  read(files, shows) {
    const sales = [];
    const rejects = [];
    for (const { name, text } of files) {
      const records = parseCsv(text, ";");
      const head = records[2]?.cells.map((c) => c.trim()) ?? [];
      for (const { line, cells } of records.slice(3)) {
        const reject = (reason) => rejects.push({ file: name, line, reason });
        if (cells[0].startsWith("Summe")) continue;
        const row = Object.fromEntries(head.map((h, i) => [h, (cells[i] ?? "").trim()]));
        if (row.Status === "test") continue;
        if (cells.length !== head.length || !["ok", "storno"].includes(row.Status)) {
          reject("bad-record");
          continue;
        }
        const show = shows.find(row.Titel);
        const when = /^(\d{1,2})\.(\d{1,2})\.(\d{4}) (\d{1,2}):(\d{2})$/.exec(row.Zeit);
        // Berlin and London change their clocks at the same moment, so the difference is always one hour.
        const sold_at = when && clock(+when[3], +when[2], +when[1], +when[4], +when[5], { addHours: -1 });
        const tickets = /^\d+$/.test(row.Karten) ? Number(row.Karten) : 0;
        const gross = germanPence(row.Betrag);
        if (show === null) reject("unknown-show");
        else if (!sold_at) reject("bad-date");
        else if (tickets < 1) reject("bad-quantity");
        else if (gross === null) reject("bad-amount");
        else {
          const net = gross - roundPence(gross * 75, 1000);
          const sign = row.Status === "storno" ? -1 : 1;
          sales.push({ ref: row.Buchung, kind: sign < 0 ? "refund" : "sale", sold_at, show, tickets: sign * tickets, net_pence: sign * net });
        }
      }
    }
    return { sales, rejects };
  }
};
