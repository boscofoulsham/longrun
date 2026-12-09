// Runs the held-out acceptance tests for the demo goal against a repo directory.
// Usage: node scripts/acceptance.ts <repoDir>
// Prints {"passed": n, "failed": n, "total": n} and exits 0 whenever the tests ran, pass or fail.
import { execFile } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface AcceptanceResult {
  passed: number;
  failed: number;
  total: number;
}

const here = dirname(fileURLToPath(import.meta.url));
export const ACCEPTANCE_DIR = resolve(here, "..", "examples", "demo-goal", "acceptance");

/** Reads the counts from `node --test --test-reporter=tap` output. */
export function parseTapSummary(out: string): AcceptanceResult | null {
  const num = (label: string): number | null => {
    const m = new RegExp(`^# ${label} (\\d+)\\s*$`, "m").exec(out);
    return m ? Number(m[1]) : null;
  };
  const total = num("tests");
  const passed = num("pass");
  if (total === null || passed === null) return null;
  return { passed, failed: total - passed, total };
}

/**
 * Copies the acceptance tests to a temp directory (so nothing is written next to the originals and the
 * tests are not given to the agents: they sit outside the repo the agents work in, though an agent with
 * a shell could still find them on the same host), points them at repoDir and runs them with `node --test`.
 */
export async function runAcceptance(repoDir: string): Promise<AcceptanceResult> {
  const work = await mkdtemp(join(tmpdir(), "longrun-acceptance-"));
  try {
    await cp(ACCEPTANCE_DIR, work, { recursive: true });
    const env: NodeJS.ProcessEnv = { ...process.env, LONGRUN_ACCEPTANCE_REPO: resolve(repoDir) };
    delete env.NODE_TEST_CONTEXT;
    // The tests need no secrets, and the code under test is untrusted.
    delete env.ANTHROPIC_API_KEY;
    const out = await new Promise<string>((resolveOut) => {
      execFile(
        process.execPath,
        ["--test", "--test-reporter=tap"],
        { cwd: work, env, maxBuffer: 32 * 1024 * 1024, timeout: 10 * 60_000 },
        // A non-zero exit just means some tests failed; the counts are in stdout either way.
        (_err, stdout) => resolveOut(String(stdout)),
      );
    });
    const parsed = parseTapSummary(out);
    if (!parsed) throw new Error(`could not read a test summary from node --test output:\n${out.slice(-1000)}`);
    return parsed;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoDir = process.argv[2];
  if (!repoDir) {
    process.stderr.write("usage: node scripts/acceptance.ts <repoDir>\n");
    process.exit(1);
  }
  runAcceptance(repoDir).then(
    (r) => process.stdout.write(`${JSON.stringify(r)}\n`),
    (err: unknown) => {
      process.stderr.write(`${(err as Error).message}\n`);
      process.exit(1);
    },
  );
}
