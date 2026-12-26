import { isDate } from "../dates.js";
import { sum } from "../money.js";

export default {
  summary: "looks for mistakes in the journal",
  run(book, args, { parse }) {
    parse(args, {}, 0);
    const problems = [];
    const refs = new Map();
    const reversed = new Set();
    const seen = new Set();
    let before = 0;
    for (const e of book.entries) {
      const report = (code, wrong) => wrong && problems.push({ entry: e.n, code });
      report("NUMBER", e.n !== before + 1);
      before = e.n;
      report("DATE", !isDate(e.date) || e.date.slice(0, 7) < book.info.firstMonth);
      report("LINES", e.lines.length < 2);
      report("ACCOUNT", e.lines.some((l) => !book.accounts.has(l.account)));
      report("BALANCE", sum(e.lines.map((l) => l.minor.base)) !== 0n);
      if (e.ref != null) {
        report("REF", refs.has(e.ref) && !reversed.has(refs.get(e.ref)));
        refs.set(e.ref, e.n);
      }
      if (e.kind === "reversal") {
        report("REVERSAL", !seen.has(e.reverses) || reversed.has(e.reverses));
        reversed.add(e.reverses);
      }
      seen.add(e.n);
    }
    const ok = problems.length === 0;
    return {
      json: { ok, entries: book.entries.length, problems },
      text: ok ? `ok: ${book.entries.length} entries` : problems.map((p) => `entry ${p.entry}: ${p.code}`).join("\n"),
      exit: ok ? 0 : 3
    };
  }
};
