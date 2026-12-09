// Runs longrun's own eval suite (evals/markscheme.yml) with markscheme, the way CI does.
// markscheme is TypeScript run by Node's type stripping, which Node refuses inside node_modules, so it
// cannot come from npm or npx. This script clones the pinned tag into .tools/markscheme once and runs it.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MARKSCHEME_TAG = "v1";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tool = join(root, ".tools", "markscheme");

if (!existsSync(join(tool, "src", "cli.ts"))) {
  console.log(`Fetching markscheme ${MARKSCHEME_TAG} into .tools/markscheme (once)...`);
  execFileSync("git", ["clone", "--quiet", "--depth", "1", "--branch", MARKSCHEME_TAG, "https://github.com/boscofoulsham/markscheme.git", tool], { stdio: "inherit" });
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
