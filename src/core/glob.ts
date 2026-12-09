// Ownership globs. Patterns are repo-relative, use forward slashes and are matched against the
// whole path exactly as git reports it.
//
//   *    any run of characters within one segment (no /), including none
//   ?    exactly one character that is not /
//   **   as a whole segment: any number of whole segments
//          leading  "**/x"   zero or more segments, so it matches "x" and "a/b/x"
//          middle   "a/**/b" zero or more segments, so it matches "a/b" and "a/x/y/b"
//          trailing "a/**"   one or more segments: everything inside a, not a file called a
//          alone    "**"     any path
//        Anywhere else (e.g. "a**b") it behaves like *.
//   Everything else is literal, including regex metacharacters, [ ] { } and !.
//
// Dotfiles are not special: "src/*" matches "src/.env". This is deliberate: ownership is about
// paths, and a hidden file inside an owned directory is still inside it.
//
// The same token list drives both the regular expression used for matching and the automaton
// used by globsIntersect, so the two cannot disagree about what a pattern means.

export type GlobToken =
  | { kind: "lit"; ch: string }
  /** One character that is not /. */
  | { kind: "one" }
  /** Zero or more characters that are not /. */
  | { kind: "star" }
  /** Zero or more whole segments followed by their slash: (?:.*\/)? */
  | { kind: "segs" }
  /** One or more characters of any kind, slashes included: .+ */
  | { kind: "rest" };

/** Splits a pattern into tokens. Pure; never throws. */
export function globTokens(pattern: string): GlobToken[] {
  const segments = pattern.split("/");
  const tokens: GlobToken[] = [];
  segments.forEach((seg, i) => {
    const last = i === segments.length - 1;
    if (seg === "**") {
      if (segments.length === 1) tokens.push({ kind: "rest" });
      else if (last) tokens.push({ kind: "rest" }); // the preceding "/" was already emitted
      else tokens.push({ kind: "segs" }); // swallows its own trailing slash
      return;
    }
    for (const ch of seg) {
      if (ch === "*") {
        // Collapse runs like "**" inside a segment into one star.
        if (tokens.at(-1)?.kind !== "star") tokens.push({ kind: "star" });
      } else if (ch === "?") tokens.push({ kind: "one" });
      else tokens.push({ kind: "lit", ch });
    }
    if (!last) tokens.push({ kind: "lit", ch: "/" });
  });
  return tokens;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** Anchored, case-sensitive regular expression for a pattern. */
export function globToRegExp(pattern: string): RegExp {
  let src = "";
  for (const t of globTokens(pattern)) {
    if (t.kind === "lit") src += escapeRegExp(t.ch);
    else if (t.kind === "one") src += "[^/]";
    else if (t.kind === "star") src += "[^/]*";
    else if (t.kind === "segs") src += "(?:.*/)?";
    else src += ".+";
  }
  // The "s" flag lets . match a newline, which is a legal character in a git path.
  return new RegExp(`^${src}$`, "su");
}

const cache = new Map<string, RegExp>();

function compiled(pattern: string): RegExp {
  let re = cache.get(pattern);
  if (!re) {
    re = globToRegExp(pattern);
    if (cache.size > 10_000) cache.clear();
    cache.set(pattern, re);
  }
  return re;
}

export function matchesAny(path: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => compiled(p).test(path));
}

/** True when the pattern contains a wildcard character. */
export function hasWildcard(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?");
}

// ---------------------------------------------------------------------------------------------
// Intersection: could any single path match both patterns? Decided exactly on the patterns'
// languages by a breadth-first search over the product of their automata, which also yields the
// shortest example path. With foldCase, letters are compared case-insensitively, which over-
// approximates: two patterns that differ only in case are treated as overlapping, as they would be
// on a case-insensitive file system.

// NFA states for a token list of length n: 0..n are "before token i" (n accepts). States n+1+i are
// the inner state of a "segs" or "rest" token at index i (inside its run of characters).
interface Nfa {
  tokens: GlobToken[];
  n: number;
}

function makeNfa(pattern: string, foldCase: boolean): Nfa {
  const tokens = globTokens(pattern).map((t) => (t.kind === "lit" && foldCase ? { kind: "lit" as const, ch: t.ch.toLowerCase() } : t));
  return { tokens, n: tokens.length };
}

function closure(nfa: Nfa, states: Iterable<number>): Set<number> {
  const out = new Set<number>();
  const stack = [...states];
  while (stack.length) {
    const s = stack.pop() as number;
    if (out.has(s)) continue;
    out.add(s);
    if (s < nfa.n) {
      const t = nfa.tokens[s] as GlobToken;
      if (t.kind === "star" || t.kind === "segs") stack.push(s + 1);
    } else if (s > nfa.n) {
      const i = s - nfa.n - 1;
      // The inner state of "rest" has consumed at least one character, so it may finish.
      if ((nfa.tokens[i] as GlobToken).kind === "rest") stack.push(i + 1);
    }
  }
  return out;
}

function step(nfa: Nfa, s: number, ch: string): number[] {
  if (s === nfa.n) return [];
  if (s > nfa.n) {
    const i = s - nfa.n - 1;
    const t = nfa.tokens[i] as GlobToken;
    if (t.kind === "segs") return ch === "/" ? [s, i + 1] : [s];
    return [s]; // rest: any character keeps it inside
  }
  const t = nfa.tokens[s] as GlobToken;
  const inner = nfa.n + 1 + s;
  switch (t.kind) {
    case "lit":
      return t.ch === ch ? [s + 1] : [];
    case "one":
      return ch === "/" ? [] : [s + 1];
    case "star":
      return ch === "/" ? [] : [s];
    case "segs":
      return ch === "/" ? [inner, s + 1] : [inner];
    case "rest":
      return [inner];
  }
}

/**
 * Returns a path matched by both patterns, or null if no such path exists. Only real paths count:
 * non-empty, no leading or trailing "/" and no empty segment, as git reports them. With foldCase
 * the example is lower-cased where letters were compared without case.
 */
export function globsIntersect(a: string, b: string, opts: { foldCase?: boolean } = {}): string | null {
  const fold = opts.foldCase ?? false;
  const na = makeNfa(a, fold);
  const nb = makeNfa(b, fold);
  // The alphabet that matters: every literal character in either pattern, "/", and one character
  // that is in neither (standing in for "anything else").
  const alphabet = new Set<string>(["/"]);
  for (const t of [...na.tokens, ...nb.tokens]) if (t.kind === "lit") alphabet.add(t.ch);
  const other = [..."xyzqwk0123456789_"].find((c) => !alphabet.has(c)) ?? findUnused(alphabet);
  // Try the stand-in character first and "/" last, so examples read like ordinary paths.
  const letters = [other, ...[...alphabet].filter((c) => c !== "/"), "/"];

  // segStart: at the start of the path or just after "/", where another "/" is not allowed.
  type Node = { sa: Set<number>; sb: Set<number>; segStart: boolean; prev: Node | null; ch: string };
  const key = (n: Omit<Node, "prev" | "ch">) =>
    `${n.segStart ? 1 : 0}|${[...n.sa].sort((x, y) => x - y).join(",")}|${[...n.sb].sort((x, y) => x - y).join(",")}`;
  const start: Node = { sa: closure(na, [0]), sb: closure(nb, [0]), segStart: true, prev: null, ch: "" };
  const seen = new Set<string>([key(start)]);
  const queue: Node[] = [start];
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head] as Node;
    if (!node.segStart && node.sa.has(na.n) && node.sb.has(nb.n)) {
      let path = "";
      for (let n: Node | null = node; n && n.prev; n = n.prev) path = n.ch + path;
      return path;
    }
    for (const ch of letters) {
      if (ch === "/" && node.segStart) continue;
      const sa = closure(na, [...node.sa].flatMap((s) => step(na, s, ch)));
      if (sa.size === 0) continue;
      const sb = closure(nb, [...node.sb].flatMap((s) => step(nb, s, ch)));
      if (sb.size === 0) continue;
      const next: Node = { sa, sb, segStart: ch === "/", prev: node, ch };
      const k = key(next);
      if (seen.has(k)) continue;
      seen.add(k);
      queue.push(next);
    }
  }
  return null;
}

function findUnused(used: Set<string>): string {
  for (let code = 0x21; ; code++) {
    const c = String.fromCodePoint(code);
    if (c !== "*" && c !== "?" && !used.has(c)) return c;
  }
}
