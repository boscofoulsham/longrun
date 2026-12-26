// The query language: words, then a tree, then a test for one line.
import { isDate, isMonth, lastDay } from "./dates.js";
import { refuse } from "./errors.js";
import { abs, compare, fraction } from "./money.js";

const ORDERED = ["=", "!=", "<", "<=", ">", ">="];
const FIELDS = {
  entry: ORDERED, date: ORDERED, account: ["=", "!="], name: ["=", "!=", "~"], type: ["=", "!="], amount: ORDERED, size: ORDERED,
  currency: ["=", "!="], text: ["=", "!=", "~"], ref: ["=", "!=", "~"], tag: ["=", "!="], kind: ["=", "!="]
};
export const SORTABLE = Object.keys(FIELDS).filter((f) => f !== "tag");
const GROUPS = ["account", "type", "month", "kind", "currency", "tag"];
const wrong = (at, what) => refuse("E-QUERY", `column ${at}: ${what}`);

function words(source) {
  const chars = [...source];
  const list = [];
  for (let i = 0; i < chars.length; ) {
    const at = i + 1;
    if (/\s/.test(chars[i])) i++;
    else if (chars[i] === '"') {
      let value = "";
      for (i++; chars[i] !== '"'; i++) {
        if (i >= chars.length) return { list, end: chars.length + 1, unclosed: at };
        if (chars[i] === "\\" && (chars[i + 1] === '"' || chars[i + 1] === "\\")) i++;
        value += chars[i];
      }
      i++;
      list.push({ kind: "quoted", value, at });
    } else if ("=!<>~(),|".includes(chars[i])) {
      const two = chars[i] + (chars[i + 1] ?? "");
      const value = ["!=", "<=", ">="].includes(two) ? two : chars[i];
      i += value.length;
      list.push({ kind: "sign", value, at });
    } else {
      let value = "";
      while (i < chars.length && !/[\s"()|,=!<>~]/.test(chars[i])) value += chars[i++];
      list.push({ kind: "word", value, at });
    }
  }
  return { list, end: chars.length + 1, unclosed: null };
}
function exact(text) {
  const m = /^(-?)((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)$/.exec(text);
  const f = m && fraction(m[2].replaceAll(",", ""));
  return f && { num: m[1] ? -f.num : f.num, den: f.den };
}

export function parseQuery(source, scale) {
  const { list, end, unclosed } = words(source);
  let i = 0;
  const peek = () => list[i];
  // An unclosed quote is reached only when everything to the left of it was right.
  const at = () => {
    if (!peek() && unclosed) wrong(unclosed, "unclosed quote");
    return peek()?.at ?? end;
  };
  const isWord = (word) => peek()?.kind === "word" && peek().value.toLowerCase() === word;
  const isSign = (sign) => peek()?.kind === "sign" && peek().value === sign;

  const value = (field, op) => {
    const token = peek();
    if (!token || token.kind === "sign") wrong(at(), "expected a value");
    i++;
    return matcher(field, op, token);
  };
  function matcher(field, op, { value: text, kind, at: column }) {
    const bad = (what) => wrong(column, `"${text}" is not ${what}`);
    const low = text.toLowerCase();
    const none = kind === "word" && low === "none";
    const ends = text.split("..");
    if (field === "date") {
      const days = (t) => (isDate(t) ? [t, t] : isMonth(t) ? [`${t}-01`, lastDay(t)] : bad("a date"));
      if (ends.length === 2 && op === "=") {
        const [a, b] = [days(ends[0])[0], days(ends[1])[1]];
        return (r) => r.date >= a && r.date <= b;
      }
      const [first, last] = days(text);
      return { "=": (r) => r.date >= first && r.date <= last, "<": (r) => r.date < first, "<=": (r) => r.date <= last, ">": (r) => r.date > last, ">=": (r) => r.date >= first }[op];
    }
    if (field === "account") {
      if (/^\d{4}$/.test(text)) return (r) => r.account === text;
      if (/^\d{0,3}\*$/.test(text)) return (r) => r.account.startsWith(text.slice(0, -1));
      if (ends.length === 2 && ends.every((e) => /^\d{4}$/.test(e))) return (r) => r.account >= ends[0] && r.account <= ends[1];
      return bad("an account");
    }
    if (["entry", "amount", "size"].includes(field)) {
      const want = exact(text) ?? bad("a number");
      const read = { entry: (r) => BigInt(r.entry) * want.den, amount: (r) => r.base * want.den, size: (r) => abs(r.base) * want.den }[field];
      const goal = want.num * (field === "entry" ? 1n : scale);
      const test = { "=": (c) => c === 0, "<": (c) => c < 0, "<=": (c) => c <= 0, ">": (c) => c > 0, ">=": (c) => c >= 0 }[op];
      return (r) => test(compare(read(r), goal));
    }
    if (field === "tag") return none ? (r) => r.tags.length === 0 : (r) => r.tags.some((t) => t.toLowerCase() === low);
    if (field === "ref" && none && op === "=") return (r) => r.ref === null;
    return op === "~" ? (r) => r[field] !== null && r[field].toLowerCase().includes(low) : (r) => r[field] !== null && r[field].toLowerCase() === low;
  }
  function comparison() {
    if (isSign("(")) {
      i++;
      const inner = any();
      if (!isSign(")")) wrong(at(), 'expected ")"');
      i++;
      return inner;
    }
    const token = peek();
    if (!token || token.kind !== "word" || ["and", "or", "in"].includes(token.value.toLowerCase())) wrong(at(), "expected a field");
    const field = token.value.toLowerCase();
    if (!Object.hasOwn(FIELDS, field)) wrong(token.at, `unknown field "${token.value}"`);
    i++;
    if (isWord("in")) {
      i++;
      if (!isSign("(")) wrong(at(), "expected a value");
      const tests = [];
      do {
        i++;
        tests.push(value(field, "="));
      } while (isSign(","));
      if (!isSign(")")) wrong(at(), 'expected ")"');
      i++;
      return (r) => tests.some((t) => t(r));
    }
    const op = peek();
    if (op?.kind !== "sign" || !["~", ...ORDERED].includes(op.value)) wrong(at(), "expected an operator");
    if (!FIELDS[field].includes(op.value)) wrong(op.at, `"${op.value}" does not work on ${field}`);
    i++;
    if (op.value !== "!=") return value(field, op.value);
    const test = value(field, "=");
    return (r) => !test(r);
  }
  function negation() {
    if (!isWord("not")) return comparison();
    i++;
    const test = negation();
    return (r) => !test(r);
  }
  const joined = (word, part, combine) => () => {
    const parts = [part()];
    while (isWord(word)) {
      i++;
      parts.push(part());
    }
    return parts.length === 1 ? parts[0] : (r) => parts[combine]((p) => p(r));
  };
  const all = joined("and", negation, "every");
  const any = joined("or", all, "some");

  at();
  const test = !peek() || isSign("|") ? () => true : any();
  let group = null;
  if (isSign("|")) {
    i++;
    for (const word of ["sum", "by"]) {
      if (!isWord(word)) wrong(at(), 'expected "sum by"');
      i++;
    }
    const token = peek();
    if (!token) wrong(at(), "expected a field");
    group = token.value.toLowerCase();
    if (!GROUPS.includes(group)) wrong(token.at, `cannot sum by "${token.value}"`);
    i++;
  }
  at();
  if (peek()) wrong(peek().at, `unexpected "${peek().value}"`);
  return { test, group };
}
