import { csvLine } from "../csv.js";
import { refuse } from "../errors.js";
import { abs, compare, decimals, plain, pretty, sum } from "../money.js";
import { parseQuery, SORTABLE } from "../query.js";

const COLUMNS = ["entry", "date", "account", "name", "amount", "currency", "text", "ref", "tags", "kind"];

function sorter(spec) {
  const keys = spec.split(",").map((word) => {
    const down = word.trim().startsWith("-");
    const field = word.trim().replace(/^-/, "").toLowerCase();
    if (!SORTABLE.includes(field)) refuse("E-USAGE", `cannot sort by ${word}`);
    const read = (r) => (field === "amount" ? r.base : field === "size" ? abs(r.base) : typeof r[field] === "string" ? r[field].toLowerCase() : (r[field] ?? ""));
    return (a, b) => (down ? -1 : 1) * compare(read(a), read(b));
  });
  return (a, b) => keys.reduce((result, key) => result || key(a, b), 0);
}

export default {
  summary: "finds lines and adds them up",
  options: { sort: "value", limit: "value", csv: "flag" },
  run(book, args, { parse, json }) {
    const { options, words } = parse(args, this.options, 1);
    if (options.csv && json) refuse("E-USAGE", "--csv and --json do not go together");
    if (options.limit !== undefined && !/^0*[1-9]\d*$/.test(options.limit)) refuse("E-USAGE", `not a limit: ${options.limit}`);
    const order = options.sort === undefined ? null : sorter(options.sort);
    const { test, group } = parseQuery(words[0], 10n ** BigInt(decimals(book.base)));
    if (group && (order || options.limit)) refuse("E-USAGE", "--sort and --limit do not work with sum by");
    const lines = book.entries.flatMap((e) =>
      e.lines.map((l) => {
        const account = book.accounts.get(l.account);
        return { entry: e.n, date: e.date, month: e.date.slice(0, 7), account: l.account, name: account?.name ?? "", type: account?.type ?? "", base: l.minor.base, currency: l.currency, text: e.text, ref: e.ref ?? null, tags: e.tags ?? [], kind: e.kind };
      })
    ).filter(test);
    const total = sum(lines.map((l) => l.base));
    const footer = `${lines.length} lines, total ${pretty(total, book.base)}`;
    const head = { count: lines.length, total: plain(total, book.base) };
    if (group) {
      const found = new Map();
      for (const l of lines) for (const key of group === "tag" ? (l.tags.length ? l.tags : ["none"]) : [l[group]]) found.set(key, [...(found.get(key) ?? []), l.base]);
      const groups = [...found].sort((a, b) => compare(a[0], b[0])).map(([key, list]) => ({ key, count: list.length, minor: sum(list) }));
      if (options.csv) return { text: ["key,count,total", ...groups.map((g) => csvLine([g.key, g.count, plain(g.minor, book.base)]))].join("\n") };
      return {
        json: { ...head, groups: groups.map((g) => ({ key: g.key, count: g.count, total: plain(g.minor, book.base) })) },
        text: [...groups.map((g) => `${g.key}  ${g.count}  ${pretty(g.minor, book.base)}`), footer].join("\n")
      };
    }
    if (order) lines.sort(order);
    const shown = options.limit ? lines.slice(0, Number(options.limit)) : lines;
    const rows = shown.map((l) => ({ ...Object.fromEntries(COLUMNS.map((c) => [c, l[c]])), amount: plain(l.base, book.base) }));
    if (options.csv) return { text: [COLUMNS.join(","), ...rows.map((r) => csvLine(COLUMNS.map((c) => (c === "tags" ? r.tags.join(" ") : (r[c] ?? "")))))].join("\n") };
    return { json: { ...head, rows }, text: [...shown.map((l) => `${l.entry}  ${l.date}  ${l.account}  ${pretty(l.base, book.base)}  ${l.text}`), footer].join("\n") };
  }
};
