import { describe, expect, it } from "vitest";
import { globToRegExp, globsIntersect, globTokens, hasWildcard, matchesAny } from "../../src/core/glob.ts";

const m = (pattern: string, path: string) => globToRegExp(pattern).test(path);

describe("globToRegExp", () => {
  it.each([
    // literal
    ["README.md", "README.md", true],
    ["README.md", "readme.md", false],
    ["README.md", "README.mdx", false],
    ["README.md", "docs/README.md", false],
    // * stays within one segment
    ["src/*", "src/a.ts", true],
    ["src/*", "src/a/b.ts", false],
    ["src/*", "src", false],
    ["src/*.ts", "src/parse.ts", true],
    ["src/*.ts", "src/parse.tsx", false],
    ["src/*.ts", "src/.ts", true],
    ["*.md", "README.md", true],
    ["*.md", "docs/README.md", false],
    ["src/a*b/x", "src/ab/x", true],
    ["src/a*b/x", "src/a-zzz-b/x", true],
    ["src/a*b/x", "src/a/b/x", false],
    // ? is one non-slash character
    ["src/?.ts", "src/a.ts", true],
    ["src/?.ts", "src/ab.ts", false],
    ["src/?.ts", "src/.ts", false],
    ["a?b", "a/b", false],
    ["src/?.ts", "src/é.ts", true],
    // ** trailing: one or more whole segments inside the directory
    ["src/**", "src/a", true],
    ["src/**", "src/a/b", true],
    ["src/**", "src/a/b/c/d.ts", true],
    ["src/**", "src", false],
    ["src/**", "srcx/a", false],
    ["src/**", "lib/src/a", false],
    // ** leading: zero or more segments
    ["**/x.ts", "x.ts", true],
    ["**/x.ts", "a/x.ts", true],
    ["**/x.ts", "a/b/x.ts", true],
    ["**/x.ts", "a/bx.ts", false],
    ["**/x.ts", "x.tsx", false],
    // ** in the middle: zero or more segments
    ["a/**/b", "a/b", true],
    ["a/**/b", "a/x/b", true],
    ["a/**/b", "a/x/y/b", true],
    ["a/**/b", "a/xb", false],
    ["a/**/b", "ab", false],
    ["a/**/b/*.ts", "a/q/b/c.ts", true],
    // ** alone
    ["**", "anything/at/all", true],
    ["**", "x", true],
    // ** not a whole segment behaves like *
    ["src/a**b", "src/axxb", true],
    ["src/a**b", "src/a/b", false],
    // dotfiles are not special: ownership is about paths
    ["src/*", "src/.env", true],
    ["src/**", "src/.config/secret", true],
    ["**/.npmrc", ".npmrc", true],
  ])("%j matches %j: %s", (pattern, path, expected) => {
    expect(m(pattern, path)).toBe(expected);
  });

  it("treats regex metacharacters literally", () => {
    for (const ch of [".", "+", "(", ")", "[", "]", "{", "}", "^", "$", "|", "\\", "-"]) {
      const pattern = `src/a${ch}b.ts`;
      expect(m(pattern, `src/a${ch}b.ts`)).toBe(true);
    }
    expect(m("src/a.ts", "src/aXts")).toBe(false);
    expect(m("src/[ab].ts", "src/a.ts")).toBe(false);
    expect(m("src/[ab].ts", "src/[ab].ts")).toBe(true);
    expect(m("src/{a,b}.ts", "src/a.ts")).toBe(false);
    expect(m("src/a+.ts", "src/aa.ts")).toBe(false);
    expect(m("!src/a.ts", "!src/a.ts")).toBe(true);
  });

  it("is anchored at both ends", () => {
    expect(m("a.ts", "xa.ts")).toBe(false);
    expect(m("a.ts", "a.tsx")).toBe(false);
    expect(m("src/*.ts", "evil/src/a.ts")).toBe(false);
  });

  it("handles newlines, spaces and unicode in paths", () => {
    expect(m("src/**", "src/a\nb.ts")).toBe(true);
    expect(m("src/*", "src/a\nb.ts")).toBe(true);
    // A newline must not let a path escape its directory: "docs/x\nsrc/y" is not under src/.
    expect(m("src/**", "docs/x\nsrc/y.ts")).toBe(false);
    expect(m("src/*.ts", "src/my file.ts")).toBe(true);
    expect(m("src/日本/*.ts", "src/日本/a.ts")).toBe(true);
  });
});

describe("matchesAny", () => {
  it("matches when any pattern matches", () => {
    expect(matchesAny("src/a.ts", ["lib/**", "src/*.ts"])).toBe(true);
    expect(matchesAny("src/a/b.ts", ["lib/**", "src/*.ts"])).toBe(false);
    expect(matchesAny("x", [])).toBe(false);
  });
});

describe("globTokens and hasWildcard", () => {
  it("tokenises ** by position", () => {
    expect(globTokens("**").map((t) => t.kind)).toEqual(["rest"]);
    expect(globTokens("a/**").map((t) => t.kind)).toEqual(["lit", "lit", "rest"]);
    expect(globTokens("**/a").map((t) => t.kind)).toEqual(["segs", "lit"]);
  });
  it("detects wildcards", () => {
    expect(hasWildcard("src/a.ts")).toBe(false);
    expect(hasWildcard("src/*.ts")).toBe(true);
    expect(hasWildcard("src/?.ts")).toBe(true);
  });
});

describe("globsIntersect", () => {
  it.each([
    ["src/**", "src/parse.ts", true],
    ["src/**", "src/core/**", true],
    ["**/x.ts", "src/*.ts", true],
    ["src/a?.ts", "src/ab.ts", true],
    ["a/**/b", "a/b", true],
    ["src/*", "src/.env", true],
    ["src/**/test.ts", "src/core/**", true],
    ["src/*.ts", "src/*.md", false],
    ["src/*.ts", "src/*/x.ts", false],
    ["src/cli.ts", "src/cli/**", false],
    ["src/**", "src", false],
    ["src/parser/**", "tests/parser/**", false],
    ["**/a.ts", "**/b.ts", false],
  ])("%j and %j overlap: %s", (a, b, overlaps) => {
    const got = globsIntersect(a, b);
    expect(got !== null).toBe(overlaps);
    // The example path really is matched by both patterns.
    if (got !== null) expect(m(a, got) && m(b, got)).toBe(true);
  });

  it("gives examples that are real paths, with no empty segments", () => {
    expect(globsIntersect("**/x", "*/x")).toBe("y/x");
    expect(globsIntersect("src/**", "src/core/**")).toBe("src/core/x");
    expect(globsIntersect("a/*", "a/*")).toBe("a/x");
  });

  it("returns the shortest example", () => {
    expect(globsIntersect("src/**", "src/parse.ts")).toBe("src/parse.ts");
    expect(globsIntersect("**/x.ts", "src/*.ts")).toBe("src/x.ts");
  });

  it("folds case only when asked", () => {
    expect(globsIntersect("src/A.ts", "src/a.ts")).toBeNull();
    expect(globsIntersect("src/A.ts", "src/a.ts", { foldCase: true })).toBe("src/a.ts");
    expect(globsIntersect(".GIT/**", ".git/config", { foldCase: true })).toBe(".git/config");
  });

  // Property test: on random patterns, globsIntersect must agree with brute force over every
  // short path. Completeness (never missing a real overlap) is what the ownership check relies on.
  it("agrees with brute force on random patterns", () => {
    let seed = 12345;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const segPieces = ["a", "b", "*", "?", "a*", "*b", "**"];
    const randomPattern = () => {
      const n = 1 + rand(3);
      const segs: string[] = [];
      for (let i = 0; i < n; i++) segs.push(segPieces[rand(segPieces.length)] as string);
      return segs.join("/");
    };
    // Every path of up to 5 characters over {a, b, c, /} with no empty segments.
    const paths: string[] = [];
    const grow = (p: string) => {
      if (p.length > 0 && !p.endsWith("/")) paths.push(p);
      if (p.length === 5) return;
      for (const c of ["a", "b", "c", "/"]) {
        if (c === "/" && (p.length === 0 || p.endsWith("/"))) continue;
        grow(p + c);
      }
    };
    grow("");
    for (let i = 0; i < 400; i++) {
      const a = randomPattern();
      const b = randomPattern();
      const ra = globToRegExp(a);
      const rb = globToRegExp(b);
      const brute = paths.find((p) => ra.test(p) && rb.test(p));
      const got = globsIntersect(a, b);
      if (brute !== undefined) expect(got, `${a} vs ${b} share ${brute}`).not.toBeNull();
      if (got !== null) {
        expect(ra.test(got) && rb.test(got), `${a} vs ${b} witness ${JSON.stringify(got)}`).toBe(true);
        expect(got.split("/").every((seg) => seg.length > 0), `witness ${JSON.stringify(got)} has an empty segment`).toBe(true);
      }
      // A literal path intersects a pattern exactly when the pattern's regex matches it.
      for (const p of paths.slice(0, 60)) {
        expect(globsIntersect(a, p) !== null, `${a} vs literal ${p}`).toBe(ra.test(p));
      }
    }
  });
});
