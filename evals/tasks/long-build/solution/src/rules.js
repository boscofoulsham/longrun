// The rules file: reading it, and asking it about one transaction.
import { cleanTags } from "./entries.js";
import { TallyError, refuse } from "./errors.js";
import { compare, divide, fraction, sum } from "./money.js";

const NUMBER = "-?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?";
const QUOTED = '"((?:[^"\\\\]|\\\\.)*)"';
const re = (source) => new RegExp(`^${source}$`, "i");
const unquote = (text) => text.replace(/\\(["\\])/g, "$1");
const VAT = "(?:\\s+vat\\s+(\\S+))?";

function exact(text) {
  const f = fraction(text.replaceAll(",", "").replace("-", ""));
  return text.startsWith("-") ? { num: -f.num, den: f.den } : f;
}
const order = (a, b) => compare(a.num * b.den, b.num * a.den);
const isWordChar = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
function hasWord(text, word) {
  const chars = (from, to) => [...text.slice(from, to)];
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
    if (!isWordChar(chars(0, at).at(-1)) && !isWordChar(chars(at + word.length)[0])) return word !== "";
  }
  return false;
}
function condition(source, bad) {
  let m;
  if ((m = re(`text\\s+(contains|starts|is|word)\\s+${QUOTED}`).exec(source))) {
    const want = unquote(m[2]).toLowerCase();
    const test = { contains: (t) => t.includes(want), starts: (t) => t.startsWith(want), is: (t) => t === want, word: (t) => hasWord(t, want) }[m[1].toLowerCase()];
    return (t) => test(t.text.toLowerCase());
  }
  if ((m = re(`amount\\s+(below|above|is)\\s+(${NUMBER})`).exec(source))) {
    const n = exact(m[2]);
    const test = { below: (c) => c < 0, above: (c) => c > 0, is: (c) => c === 0 }[m[1].toLowerCase()];
    return (t) => test(order(t.amount, n));
  }
  if ((m = re(`amount\\s+between\\s+(${NUMBER})\\s+and\\s+(${NUMBER})`).exec(source))) {
    const [a, b] = [exact(m[1]), exact(m[2])];
    if (order(a, b) > 0) bad("the first amount is more than the second");
    return (t) => order(t.amount, a) >= 0 && order(t.amount, b) <= 0;
  }
  if ((m = re("account\\s+is\\s+(\\d{4}(?:\\s*,\\s*\\d{4})*)").exec(source))) {
    const codes = m[1].split(/\s*,\s*/);
    return (t) => codes.includes(t.account);
  }
  if ((m = re("day\\s+between\\s+(\\d+)\\s+and\\s+(\\d+)").exec(source))) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if ([a, b].some((d) => d < 1 || d > 31)) bad("not a day of the month");
    return (t) => t.day !== null && (a <= b ? t.day >= a && t.day <= b : t.day >= a || t.day <= b);
  }
  return bad(`not understood: ${source}`);
}

export function loadRules(book) {
  if (!book.has("rules.txt")) return [];
  const rules = [];
  let rule = null;
  const wrong = (line) => (what) => refuse("E-RULE", `rules.txt:${line}: ${what}`);
  const finish = () => {
    if (!rule) return;
    if (rule.when.length === 0) wrong(rule.line)("the rule has no when");
    if (!rule.acted) wrong(rule.line)("the rule has no action");
  };
  const mistakes = [];
  const attempt = (work) => {
    try {
      work();
    } catch (error) {
      if (!(error instanceof TallyError)) throw error;
      mistakes.push(error);
    }
  };
  const target = (code, bad) => {
    const account = book.accounts.get(code) ?? bad(`no account ${code}`);
    if (account.status === "closed") bad(`account ${code} is closed`);
    return code;
  };
  const vatCode = (code, bad) => (code === undefined || book.vat.some((v) => v.code === code) ? (code ?? null) : bad(`no VAT code ${code}`));
  book.text("rules.txt").split("\n").forEach((raw, i) => {
    const source = raw.trim();
    const bad = wrong(i + 1);
    if (source === "" || source.startsWith("#")) return;
    attempt(() => {
      let m = re(`rule\\s+${QUOTED}(?:\\s+priority\\s+(-?\\d+))?`).exec(source);
      if (m) {
        attempt(finish);
        const name = unquote(m[1]);
        rule = { name, priority: Number(m[2] ?? 0), line: i + 1, when: [], unless: [], decide: null, tags: null, text: null, acted: false };
        rules.push(rule);
        if (rules.some((r) => r !== rule && r.name === name)) bad(`a second rule called "${name}"`);
        return;
      }
      if (!rule) bad("a line before the first rule");
      if (/^(post|split|ignore|tag|text)\b/i.test(source)) rule.acted = true; // also when it turns out to be wrong
      const decide = (value) => {
        if (rule.decide) bad("a second post, split or ignore");
        rule.decide = value;
      };
      if ((m = re("(when|unless)\\s+(.*)").exec(source))) {
        const list = rule[m[1].toLowerCase()];
        list.push(null); // counts as present, also when it is wrong
        list[list.length - 1] = condition(m[2], bad);
      } else if (re("ignore").test(source)) decide({ kind: "ignore", parts: [], vat: null });
      else if ((m = re(`post\\s+(\\d{4})${VAT}`).exec(source))) decide({ kind: "post", parts: [{ code: target(m[1], bad), percent: 100n }], vat: vatCode(m[2], bad) });
      else if ((m = re(`split\\s+(\\d{4}\\s+\\d+(?:\\s*,\\s*\\d{4}\\s+\\d+)*)${VAT}`).exec(source))) {
        const parts = m[1].split(",").map((p) => p.trim().split(/\s+/)).map(([code, percent]) => ({ code: target(code, bad), percent: BigInt(percent) }));
        if (sum(parts.map((p) => p.percent)) !== 100n) bad("the percentages do not add up to 100");
        decide({ kind: "split", parts, vat: vatCode(m[2], bad) });
      } else if ((m = re("tag\\s+(.*)").exec(source))) {
        try {
          rule.tags = cleanTags([...(rule.tags ?? []), ...m[1].split(",")]);
        } catch (error) {
          bad(error.message);
        }
      } else if ((m = re(`text\\s+${QUOTED}`).exec(source))) rule.text = unquote(m[1]);
      else bad(`not understood: ${source}`);
    });
  });
  attempt(finish);
  const lineOf = (error) => Number(/^rules\.txt:(\d+)/.exec(error.message)[1]);
  if (mistakes.length) throw mistakes.sort((a, b) => lineOf(a) - lineOf(b))[0];
  return rules.map((r, i) => ({ ...r, i })).sort((a, b) => b.priority - a.priority || a.i - b.i);
}

/** t: { text, amount: exact fraction, account, day }. */
export function decide(book, rules, t) {
  const matching = rules.filter((r) => r.when.every((c) => c(t)) && !r.unless.some((c) => c(t)));
  const winner = matching.find((r) => r.decide) ?? null;
  const marks = matching.filter((r) => !r.decide);
  const text = winner?.text ?? marks.find((r) => r.text !== null)?.text ?? null;
  return {
    rule: winner?.name ?? null,
    action: winner?.decide.kind ?? "suspense",
    marks: marks.map((r) => r.name),
    parts: winner?.decide.parts ?? [{ code: book.role("suspense"), percent: 100n }],
    vat: winner?.decide.vat ?? null,
    tags: [...new Set([...marks, ...(winner ? [winner] : [])].flatMap((r) => r.tags ?? []))].sort(),
    text: text === null ? t.text : text.replaceAll("{text}", () => t.text)
  };
}
/** Shares an amount over the parts; the last part gets the rest. */
export function share(amount, parts) {
  let left = amount;
  return parts.map((p, i) => {
    const minor = i === parts.length - 1 ? left : divide(amount * p.percent, 100n);
    left -= minor;
    return { code: p.code, amount: minor };
  });
}
