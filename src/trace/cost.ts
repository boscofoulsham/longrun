// List prices in US dollars per million tokens.
// Source: https://platform.claude.com/docs/en/about-claude/pricing (checked 9 December 2026).
import type { Usage } from "../backends/types.ts";

export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWritePerMTok: number;
}

const OPUS: ModelPrice = { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2, cacheWritePerMTok: 5 };
const SONNET: ModelPrice = { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1, cacheWritePerMTok: 2.5 };
// Haiku prices apply to prompts up to 100k tokens. Longer prompts cost more and the estimate ignores that.
const HAIKU: ModelPrice = { inputPerMTok: 0.1, outputPerMTok: 0.5, cacheReadPerMTok: 0.01, cacheWritePerMTok: 0.125 };

// Cache write is the 5 minute price.
export const PRICES: Readonly<Record<string, ModelPrice>> = {
  "claude-opus-5-5": OPUS,
  "claude-sonnet-5-5": SONNET,
  "claude-haiku-5-5": HAIKU,
  opus: OPUS,
  sonnet: SONNET,
  haiku: HAIKU,
};

function lookup(model: string): ModelPrice | undefined {
  const id = model.trim().toLowerCase();
  if (Object.hasOwn(PRICES, id)) return PRICES[id];
  for (const base of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]) {
    // A date or suffix must follow a hyphen so "claude-sonnet-5-50" is not a match.
    if (id.startsWith(base + "-")) return PRICES[base];
  }
  return undefined;
}

/** Estimated cost in US dollars, or undefined for a model without a known price. */
export function estimateCostUsd(model: string, usage: Usage): number | undefined {
  const p = lookup(model);
  if (!p) return undefined;
  return (
    (usage.inputTokens * p.inputPerMTok +
      usage.outputTokens * p.outputPerMTok +
      usage.cacheReadTokens * p.cacheReadPerMTok +
      usage.cacheWriteTokens * p.cacheWritePerMTok) /
    1_000_000
  );
}
