import { describe, expect, it } from "vitest";
import { estimateCostUsd, PRICES } from "../../src/trace/cost.ts";

const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 };

describe("estimateCostUsd", () => {
  it("prices each model from the table", () => {
    expect(estimateCostUsd("claude-opus-5-5", usage)).toBeCloseTo(4 + 20 + 0.2 + 5);
    expect(estimateCostUsd("claude-sonnet-5-5", usage)).toBeCloseTo(2 + 10 + 0.1 + 2.5);
    expect(estimateCostUsd("claude-haiku-5-5", usage)).toBeCloseTo(0.1 + 0.5 + 0.01 + 0.125);
  });

  it("accepts aliases", () => {
    expect(estimateCostUsd("opus", usage)).toBe(estimateCostUsd("claude-opus-5-5", usage));
    expect(estimateCostUsd("sonnet", usage)).toBe(estimateCostUsd("claude-sonnet-5-5", usage));
    expect(estimateCostUsd("haiku", usage)).toBe(estimateCostUsd("claude-haiku-5-5", usage));
    expect(Object.keys(PRICES)).toContain("haiku");
  });

  it("maps dated ids to the base model", () => {
    expect(estimateCostUsd("claude-sonnet-5-5-20261101", usage)).toBe(estimateCostUsd("claude-sonnet-5-5", usage));
  });

  it("returns undefined for unknown models and near misses", () => {
    expect(estimateCostUsd("gpt-5", usage)).toBeUndefined();
    expect(estimateCostUsd("scripted", usage)).toBeUndefined();
    expect(estimateCostUsd("claude-sonnet-5-50", usage)).toBeUndefined();
    expect(estimateCostUsd("constructor", usage)).toBeUndefined();
  });

  it("scales with token counts", () => {
    const u = { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(estimateCostUsd("sonnet", u)).toBeCloseTo((500 * 2 + 100 * 10) / 1e6);
  });
});
