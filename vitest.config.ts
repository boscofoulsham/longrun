import { defineConfig } from "vitest/config";

// The suite is git-heavy and runs many test files at once, so a busy machine can push a test past
// vitest's 5 s default. 30 s leaves room without hiding a real hang.
export default defineConfig({ test: { include: ["tests/**/*.test.ts"], setupFiles: ["tests/setup.ts"], testTimeout: 30_000, hookTimeout: 30_000 } });
