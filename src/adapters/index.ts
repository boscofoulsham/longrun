import type { Adapter } from "../types.ts";
import { antigravity } from "./antigravity.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { FakeAdapter } from "./fake.ts";
import { gemini } from "./gemini.ts";
import { generic } from "./generic.ts";

const adapters = new Map<string, Adapter>(
  [claude, codex, gemini, antigravity, generic, new FakeAdapter("fake", () => ({}))].map((a) => [a.name, a]),
);

export function registerAdapter(a: Adapter): void {
  adapters.set(a.name, a);
}

export function getAdapter(name: string): Adapter {
  const found = adapters.get(name);
  if (!found) throw new Error(`Unknown adapter "${name}". Use one of: ${[...adapters.keys()].join(", ")}.`);
  return found;
}
