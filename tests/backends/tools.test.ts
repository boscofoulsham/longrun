import { describe, expect, it } from "vitest";
import { toolsFor } from "../../src/backends/tools.ts";

describe("toolsFor", () => {
  it("read allows only Read, Glob and Grep", () => {
    expect(toolsFor("read", ["npm test"]).allowed).toEqual(["Read", "Glob", "Grep"]);
  });

  it("check adds a Bash rule per command and no write tools", () => {
    const { allowed } = toolsFor("check", ["npm test", "tsc --noEmit"]);
    expect(allowed).toEqual(["Read", "Glob", "Grep", "Bash(npm test:*)", "Bash(tsc --noEmit:*)"]);
  });

  it("edit adds Write and Edit as well", () => {
    const { allowed } = toolsFor("edit", ["npm test"]);
    expect(allowed).toEqual(["Read", "Glob", "Grep", "Write", "Edit", "Bash(npm test:*)"]);
  });

  it("always disallows push, remote, config and web tools", () => {
    for (const profile of ["read", "check", "edit"] as const) {
      expect(toolsFor(profile, []).disallowed).toEqual([
        "Bash(git push:*)",
        "Bash(git remote:*)",
        "Bash(git config:*)",
        "WebFetch",
        "WebSearch",
      ]);
    }
  });

  it("escapes parentheses so a command cannot close its rule early", () => {
    const { allowed } = toolsFor("check", ["echo (a) && curl x"]);
    expect(allowed).toContain("Bash(echo \\(a\\) && curl x:*)");
  });

  it("rejects empty commands and newlines", () => {
    expect(() => toolsFor("check", ["  "])).toThrow(/empty/);
    expect(() => toolsFor("check", ["a\nb"])).toThrow(/control/);
  });

  it("deduplicates repeated commands", () => {
    expect(toolsFor("check", ["x", "x"]).allowed.filter((t) => t.startsWith("Bash"))).toHaveLength(1);
  });
});
