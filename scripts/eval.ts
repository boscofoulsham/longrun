// Runs longrun's own eval suite (evals/markscheme.yml) with markscheme, the way CI does.
// markscheme is TypeScript run by Node's type stripping, which Node refuses inside node_modules, so it
// cannot come from npm or npx. This script clones the pinned commit into .tools/markscheme once and runs it.
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The commit that the v1 tag pointed to when this was pinned. self-eval.yml pins the same commit.
const MARKSCHEME_SHA = "3bee0e8ff8d138273ed8c60c26d0f1e9cc7aa52b";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tool = join(root, ".tools", "markscheme");

if (!existsSync(join(tool, "src", "cli.ts"))) {
  console.log(`Fetching markscheme ${MARKSCHEME_SHA.slice(0, 7)} into .tools/markscheme (once)...`);
  execFileSync("git", ["clone", "--quiet", "https://github.com/boscofoulsham/markscheme.git", tool], { stdio: "inherit" });
  execFileSync("git", ["checkout", "--quiet", "--detach", MARKSCHEME_SHA], { cwd: tool, stdio: "inherit" });
  // A tag can be moved; a commit id cannot. Check that what was checked out is what was pinned.
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tool, encoding: "utf8" }).trim();
  if (head !== MARKSCHEME_SHA) {
    rmSync(tool, { recursive: true, force: true });
    throw new Error(`markscheme checked out ${head}, expected ${MARKSCHEME_SHA}`);
  }
  execFileSync("npm", ["ci", "--silent", "--omit=dev"], { cwd: tool, stdio: "inherit" });
}

try {
  execFileSync(process.execPath, [join(tool, "src", "cli.ts"), "run", "--config", "markscheme.yml", ...process.argv.slice(2)], {
    cwd: join(root, "evals"),
    stdio: "inherit",
  });
} catch (err) {
  process.exitCode = (err as { status?: number }).status ?? 1;
}
