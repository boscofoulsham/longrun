import { describe, expect, it } from "vitest";
import { ContractError, parseContract, RESERVED_PATHS, stringifyContract } from "../../src/contract/schema.ts";

type Raw = Record<string, unknown>;

function worker(id: string, extra: Raw = {}): Raw {
  return { id, role: `role ${id}`, owns: [`src/${id}/**`], brief: "build it", ...extra };
}

function valid(): Raw {
  return {
    version: 1,
    goal: "ship it",
    deliverables: [{ id: "d1", description: "thing", owner: "a" }],
    checks: [{ id: "c1", description: "proves it", run: "true", deliverables: ["d1"] }],
    workers: [worker("a")],
  };
}

function issuesOf(raw: Raw): string[] {
  try {
    parseContract(JSON.stringify(raw));
  } catch (err) {
    expect(err).toBeInstanceOf(ContractError);
    return (err as ContractError).issues;
  }
  throw new Error("expected the contract to be rejected");
}

function withWorkers(workers: Raw[]): Raw {
  return { ...valid(), workers };
}

describe("parseContract defaults", () => {
  it("fills budgets, models, memory, status and base", () => {
    const c = parseContract(JSON.stringify(valid()));
    expect(c.status).toBe("draft");
    expect(c.base).toBe("HEAD");
    expect(c.models).toEqual({});
    expect(c.memory).toEqual({ read: [] });
    expect(c.budgets).toEqual({
      max_cost_usd: 5,
      max_tokens: 5_000_000,
      max_wall_minutes: 60,
      max_rounds: 3,
      max_turns_per_session: 40,
      max_sessions_per_worker: 2,
    });
    expect(c.workers[0]?.depends_on).toEqual([]);
    expect(c.checks[0]?.timeout_ms).toBe(120_000);
  });

  it("round-trips through stringifyContract", () => {
    const c = parseContract(JSON.stringify(valid()));
    expect(parseContract(stringifyContract(c))).toEqual(c);
  });
});

describe("parseContract cross-checks", () => {
  it("rejects duplicate worker, deliverable and check ids", () => {
    const raw = valid();
    raw["workers"] = [worker("a"), worker("a", { owns: ["other/**"] })];
    raw["deliverables"] = [
      { id: "d1", description: "x", owner: "a" },
      { id: "d1", description: "y", owner: "a" },
    ];
    raw["checks"] = [
      { id: "c1", description: "x", run: "true", deliverables: ["d1"] },
      { id: "c1", description: "y", run: "true", deliverables: ["d1"] },
    ];
    const issues = issuesOf(raw);
    expect(issues).toContain('duplicate worker id "a"');
    expect(issues).toContain('duplicate deliverable id "d1"');
    expect(issues).toContain('duplicate check id "c1"');
  });

  it("rejects a deliverable owned by an unknown worker", () => {
    const raw = valid();
    raw["deliverables"] = [{ id: "d1", description: "x", owner: "ghost" }];
    expect(issuesOf(raw)).toContain('deliverable "d1" is owned by unknown worker "ghost"');
  });

  it("rejects a check covering an unknown deliverable", () => {
    const raw = valid();
    raw["checks"] = [{ id: "c1", description: "x", run: "true", deliverables: ["d1", "nope"] }];
    expect(issuesOf(raw)).toContain('check "c1" covers unknown deliverable "nope"');
  });

  it("rejects a deliverable with no check", () => {
    const raw = valid();
    raw["deliverables"] = [
      { id: "d1", description: "x", owner: "a" },
      { id: "d2", description: "y", owner: "a" },
    ];
    const issues = issuesOf(raw);
    expect(issues.some((i) => i.startsWith('deliverable "d2" has no acceptance check'))).toBe(true);
    expect(issues.some((i) => i.includes('"d1" has no acceptance check'))).toBe(false);
  });

  it("rejects a dependency on an unknown worker", () => {
    expect(issuesOf(withWorkers([worker("a", { depends_on: ["ghost"] })]))).toContain('worker "a" depends on unknown worker "ghost"');
  });

  it("rejects a worker depending on itself", () => {
    const issues = issuesOf(withWorkers([worker("a", { depends_on: ["a"] })]));
    expect(issues).toContain('worker "a" depends on itself');
    expect(issues).toContain("workers have a dependency cycle");
  });

  it("rejects dependency cycles of length 2 and 3", () => {
    const two = issuesOf(withWorkers([worker("a", { depends_on: ["b"] }), worker("b", { depends_on: ["a"] })]));
    expect(two).toContain("workers have a dependency cycle");
    const three = issuesOf(
      withWorkers([worker("a", { depends_on: ["c"] }), worker("b", { depends_on: ["a"] }), worker("c", { depends_on: ["b"] })]),
    );
    expect(three).toContain("workers have a dependency cycle");
  });

  it("accepts a diamond of dependencies", () => {
    const c = parseContract(
      JSON.stringify(
        withWorkers([
          worker("a"),
          worker("b", { depends_on: ["a"] }),
          worker("c", { depends_on: ["a"] }),
          worker("d", { depends_on: ["b", "c"] }),
        ]),
      ),
    );
    expect(c.workers).toHaveLength(4);
  });

  it.each([...RESERVED_PATHS])("rejects a worker claiming reserved path %s, and a nested path under it", (reserved) => {
    expect(issuesOf(withWorkers([worker("a", { owns: [reserved] })]))).toContain(`worker "a" claims reserved path "${reserved}"`);
    expect(issuesOf(withWorkers([worker("a", { owns: [`${reserved}/inner/file.txt`] })]))).toContain(
      `worker "a" claims reserved path "${reserved}/inner/file.txt"`,
    );
  });

  it("does not treat a path that merely starts with a reserved name as reserved", () => {
    expect(parseContract(JSON.stringify(withWorkers([worker("a", { owns: [".github/**", ".gitignore"] })]))).workers).toHaveLength(1);
  });
});

describe("parseContract field validation", () => {
  it.each(["A", "1a", "a_b", "a b", "", "x".repeat(33), "-a"])("rejects the invalid id %j", (id) => {
    expect(issuesOf(withWorkers([worker(id)])).length).toBeGreaterThan(0);
  });

  it.each([
    ["..", "../escape"],
    ["a middle ..", "src/../escape"],
    ["a trailing ..", "src/.."],
    ["a leading slash", "/etc/passwd"],
    ["a backslash", "src\\file"],
  ])("rejects an ownership pattern with %s", (_name, pattern) => {
    const issues = issuesOf(withWorkers([worker("a", { owns: [pattern] })]));
    expect(issues.some((i) => i.includes("relative to the repo root"))).toBe(true);
  });

  it("accepts dots inside a segment name", () => {
    expect(parseContract(JSON.stringify(withWorkers([worker("a", { owns: ["src/a..b.ts"] })]))).workers).toHaveLength(1);
  });

  it("rejects unknown fields", () => {
    expect(issuesOf({ ...valid(), surprise: true }).length).toBeGreaterThan(0);
  });

  it("rejects the wrong version", () => {
    expect(issuesOf({ ...valid(), version: 2 }).length).toBeGreaterThan(0);
  });
});

describe("parseContract errors", () => {
  it("wraps invalid YAML in a ContractError", () => {
    expect.assertions(3);
    try {
      parseContract("goal: [unclosed\n  - : :");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
      expect((err as ContractError).message).toContain("contract is not valid YAML");
      expect((err as ContractError).issues).toHaveLength(1);
    }
  });

  it("lists every issue in the message and in issues", () => {
    const raw = valid();
    raw["deliverables"] = [{ id: "d1", description: "x", owner: "ghost" }];
    raw["checks"] = [{ id: "c1", description: "x", run: "true", deliverables: ["nope"] }];
    raw["workers"] = [worker("a", { depends_on: ["a"], owns: [".git"] })];
    try {
      parseContract(JSON.stringify(raw));
      throw new Error("should have thrown");
    } catch (err) {
      const e = err as ContractError;
      expect(e).toBeInstanceOf(ContractError);
      expect(e.name).toBe("ContractError");
      expect(e.issues.length).toBeGreaterThanOrEqual(5);
      for (const issue of e.issues) expect(e.message).toContain(`  - ${issue}`);
    }
  });

  it("prefixes zod issues with their path", () => {
    const raw = valid();
    raw["goal"] = "";
    expect(issuesOf(raw).some((i) => i.startsWith("goal:"))).toBe(true);
  });
});

describe("worker_commands", () => {
  it("defaults to none and keeps the given command prefixes", () => {
    expect(parseContract(JSON.stringify(valid())).worker_commands).toEqual([]);
    const c = parseContract(JSON.stringify({ ...valid(), worker_commands: ["npm install", "node scripts/gen.mjs"] }));
    expect(c.worker_commands).toEqual(["npm install", "node scripts/gen.mjs"]);
    expect(parseContract(stringifyContract(c)).worker_commands).toEqual(c.worker_commands);
  });

  it("is validated like check commands", () => {
    expect(issuesOf({ ...valid(), worker_commands: [""] }).join("\n")).toMatch(/worker_commands/);
    expect(issuesOf({ ...valid(), worker_commands: ["x".repeat(2001)] }).join("\n")).toMatch(/worker_commands/);
    expect(issuesOf({ ...valid(), worker_commands: "npm install" }).join("\n")).toMatch(/worker_commands/);
  });
});
