// The scripted run is hand-written, so these tests check it is internally consistent without any harness:
// it parses, the contract is valid, each worker writes only what it owns, and the files it writes satisfy
// the contract's own checks and the held-out acceptance tests.
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseContract } from "../../src/contract/schema.ts";
import type { Contract } from "../../src/contract/schema.ts";
import { EvaluatorReplySchema, HandoffSchema } from "../../src/core/types.ts";
import { ScriptSchema } from "../../src/recording/format.ts";
import type { Script } from "../../src/recording/format.ts";
import { runAcceptance } from "../../scripts/acceptance.ts";

const execFileAsync = promisify(execFile);
const demoDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "examples", "demo-goal");

let script: Script;
let contract: Contract;
let work: string;

function fencedBlock(text: string, lang: string): string {
  const m = new RegExp("```" + lang + "\\n([\\s\\S]*?)```").exec(text);
  if (!m?.[1]) throw new Error(`no ${lang} block`);
  return m[1];
}

beforeAll(async () => {
  script = ScriptSchema.parse(parse(await readFile(join(demoDir, "scripted.yaml"), "utf8")));
  contract = parseContract(fencedBlock(script["planner:s1"]?.finalText ?? "", "yaml"));
  work = await mkdtemp(join(tmpdir(), "demo-scripted-test-"));
  await cp(join(demoDir, "repo"), work, { recursive: true });
  for (const worker of contract.workers) {
    const session = script[`worker:${worker.id}:r1:s1`];
    for (const [path, content] of Object.entries(session?.writes ?? {})) {
      if (content === null || path.startsWith(".longrun-")) continue;
      await mkdir(dirname(join(work, path)), { recursive: true });
      await writeFile(join(work, path), content);
    }
  }
});

afterAll(async () => {
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("scripted.yaml", () => {
  it("has the planner, one session per worker and one evaluator session", () => {
    expect(Object.keys(script).sort()).toEqual(
      ["evaluator:r1:s1", "planner:s1", "worker:cli:r1:s1", "worker:parser:r1:s1", "worker:summary:r1:s1"].sort(),
    );
  });

  it("contains a valid contract with three workers, cli depending on the other two", () => {
    expect(contract.workers.map((w) => w.id)).toEqual(["parser", "summary", "cli"]);
    expect(contract.workers.find((w) => w.id === "cli")?.depends_on).toEqual(["parser", "summary"]);
    expect(contract.status).toBe("draft");
  });

  it("gives every worker disjoint owned paths and writes nothing outside them", () => {
    const owned = new Map(contract.workers.map((w) => [w.id, new Set(w.owns)]));
    const all = contract.workers.flatMap((w) => w.owns);
    expect(new Set(all).size).toBe(all.length);
    for (const worker of contract.workers) {
      const writes = Object.keys(script[`worker:${worker.id}:r1:s1`]?.writes ?? {}).filter((p) => !p.startsWith(".longrun-"));
      expect(writes.sort()).toEqual([...(owned.get(worker.id) ?? [])].sort());
    }
  });

  it("writes a valid handoff for every worker", () => {
    for (const worker of contract.workers) {
      const text = script[`worker:${worker.id}:r1:s1`]?.writes[".longrun-handoff.json"];
      expect(HandoffSchema.parse(JSON.parse(text ?? "null")).status).toBe("done");
    }
  });

  it("has an evaluator reply with a verdict for every check, parseable by the real schema", () => {
    const reply = EvaluatorReplySchema.parse(JSON.parse(fencedBlock(script["evaluator:r1:s1"]?.finalText ?? "", "json")));
    expect(reply.items.map((i) => i.id).sort()).toEqual(contract.checks.map((c) => c.id).sort());
    expect(reply.items.every((i) => i.verdict === "pass")).toBe(true);
  });

  it("keeps the em dash out of the script", async () => {
    expect(await readFile(join(demoDir, "scripted.yaml"), "utf8")).not.toContain(String.fromCharCode(0x2014));
  });
});

describe("the files the scripted workers write", () => {
  it("pass every check in the contract when run from the repo root", async () => {
    for (const check of contract.checks) {
      const run = await execFileAsync("sh", ["-c", check.run], { cwd: work, env: { ...process.env, NODE_TEST_CONTEXT: "" } }).then(
        () => 0,
        (err: { code?: number }) => err.code ?? 1,
      );
      expect(run, `check ${check.id}: ${check.run}`).toBe(0);
    }
  }, 120_000);

  it("pass the held-out acceptance tests", async () => {
    const r = await runAcceptance(work);
    expect(r).toEqual({ passed: r.total, failed: 0, total: r.total });
    expect(r.total).toBeGreaterThanOrEqual(25);
  }, 120_000);
});

describe("the starting repo", () => {
  it("has no implementation and none of the held-out tests", async () => {
    const files = await execFileAsync("find", [join(demoDir, "repo"), "-type", "f"]).then((r) => r.stdout);
    expect(files).not.toMatch(/weekly\.mjs|acceptance|parse\.mjs|summary\.mjs/);
    const pkg = JSON.parse(await readFile(join(demoDir, "repo", "package.json"), "utf8")) as { type: string; scripts: Record<string, string>; dependencies?: unknown };
    expect(pkg.type).toBe("module");
    expect(pkg.scripts["test"]).toBe("node --test");
    expect(pkg.dependencies).toBeUndefined();
  });

  it("fails the acceptance tests as it stands", async () => {
    const r = await runAcceptance(join(demoDir, "repo"));
    expect(r.passed).toBe(0);
  }, 120_000);

  it("has five Monday weeks of sample data under the right header", async () => {
    const lines = (await readFile(join(demoDir, "repo", "samples", "metrics.csv"), "utf8")).trim().split("\n");
    expect(lines[0]).toBe("date,signups,active_users,revenue_gbp");
    expect(lines).toHaveLength(36);
    expect(lines[1]?.startsWith("2026-01-05,")).toBe(true);
  });
});
