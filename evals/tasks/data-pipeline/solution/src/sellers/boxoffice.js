import { clock } from "../time.js";

const signed = (digits, sign) => (sign === "-" ? -Number(digits) : Number(digits));

/** One file: its batch and run, its sales, and whether its control figures match. */
function readFile({ name, text }, shows) {
  const lines = text.split(/\r?\n/).map((t) => t.trimEnd());
  while (lines.length > 1 && lines.at(-1) === "") lines.pop();
  const head = /^H(\d{6})(\d{2})/.exec(lines[0]);
  const tail = /^T(\d{6})(\d{10})(-?)$/.exec(lines.at(-1));
  const sales = [];
  const rejects = [];
  let count = 0;
  let sum = 0;
  lines.slice(1, tail ? -1 : undefined).forEach((text, i) => {
    const reject = (reason) => rejects.push({ file: name, line: i + 2, reason });
    if (text === "") return;
    if (/^[SR]/.test(text)) count++;
    const amount = /^\d{8}$/.test(text.slice(28, 36)) ? signed(text.slice(28, 36), text[36]) : null;
    sum += amount ?? 0;
    if (!/^[SR]/.test(text) || text.length < 36) return reject("bad-record");
    const show = text.slice(21, 25).trim();
    if (!shows.has(show)) return reject("unknown-show");
    const when = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(text.slice(9, 21));
    const sold_at = when && clock(...when.slice(1).map(Number), { lastHour: 29 });
    if (!sold_at) return reject("bad-date");
    const tickets = /^\d{3}$/.test(text.slice(25, 28)) ? Number(text.slice(25, 28)) : 0;
    if (tickets < 1) return reject("bad-quantity");
    if (amount === null) return reject("bad-amount");
    const refund = text[0] === "R";
    sales.push({ ref: text.slice(1, 9).trim(), kind: refund ? "refund" : "sale", sold_at, show, tickets: refund ? -tickets : tickets, net_pence: amount });
  });
  const trusted = tail !== null && head !== null && Number(tail[1]) === count && signed(tail[2], tail[3]) === sum;
  return { trusted, batch: head?.[1], run: Number(head?.[2]), sales, rejects: trusted ? rejects : [{ file: name, line: lines.length, reason: "bad-total" }] };
}

export const boxoffice = {
  name: "boxoffice",
  pattern: /^BOX_.*\.txt$/,
  read(files, shows) {
    const read = files.map((f) => readFile(f, shows));
    const latest = new Map();
    for (const f of read) if (f.trusted && !(latest.get(f.batch)?.run >= f.run)) latest.set(f.batch, f);
    const used = [...latest.values()];
    return { sales: used.flatMap((f) => f.sales), rejects: [...read.filter((f) => !f.trusted), ...used].flatMap((f) => f.rejects) };
  }
};
