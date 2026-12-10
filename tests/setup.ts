// Runs before every test file. Points Claude Code's user config dir at a fresh empty temp dir, so no
// test (and no run guard a test creates) reads the developer's real ~/.claude. HOME is left alone, so
// git still finds the developer's identity for the few commands that need one.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// The real path, so the deny rules for it (configDirDenials) are one pair on every platform (macOS
// links /var to /private/var).
const dir = realpathSync(mkdtempSync(join(tmpdir(), "longrun-test-claude-")));
process.env["CLAUDE_CONFIG_DIR"] = dir;
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
