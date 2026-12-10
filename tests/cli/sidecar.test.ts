import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planSidecarPath, readPlanSidecar, writePlanSidecar } from "../../src/cli/common.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
});

async function contractPath(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "longrun-sidecar-"));
  dirs.push(d);
  return join(d, "contract.yaml");
}

const base = { goal: "g", model: "m", createdAt: "2026-12-09T00:00:00.000Z", costUsd: 0.5, inputTokens: 10, outputTokens: 5, durationMs: 100, sessions: 2 };

describe("plan sidecar cache tokens", () => {
  it("round-trips cacheTokens", async () => {
    const p = await contractPath();
    await writePlanSidecar(p, { ...base, cacheTokens: 4321 });
    expect(await readPlanSidecar(p, "g")).toMatchObject({ cacheTokens: 4321, inputTokens: 10, sessions: 2 });
  });

  it("writes 0 when the plan result had no cache tokens", async () => {
    const p = await contractPath();
    await writePlanSidecar(p, base);
    expect((await readPlanSidecar(p, "g"))?.cacheTokens).toBe(0);
  });

  it("reads an old sidecar without cacheTokens as 0, and ignores a bad value", async () => {
    const p = await contractPath();
    const old = { format: "longrun.plan/v1", ...base };
    await writeFile(planSidecarPath(p), JSON.stringify(old));
    expect((await readPlanSidecar(p, "g"))?.cacheTokens).toBe(0);
    await writeFile(planSidecarPath(p), JSON.stringify({ ...old, cacheTokens: -3 }));
    expect((await readPlanSidecar(p, "g"))?.cacheTokens).toBe(0);
  });
});
