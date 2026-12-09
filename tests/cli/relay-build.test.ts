import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.ts";
import { cleanupTempDirs, makeIo, tempDir, tempRepo, writeContract } from "./helpers.ts";

afterEach(cleanupTempDirs);

/** Answers every relay request under dir until stopped: workers write hello.txt, the evaluator passes. */
function answerRelay(dir: string): () => void {
  const answered = new Set<string>();
  const timer = setInterval(() => {
    for (const area of ["work", "review"]) {
      const areaDir = join(dir, area);
      if (!existsSync(areaDir)) continue;
      for (const name of readdirSync(areaDir).filter((n) => n.endsWith(".request.json") && !answered.has(n))) {
        answered.add(name);
        const req = JSON.parse(readFileSync(join(areaDir, name), "utf8")) as { role: string; nonce: string; cwd: string; resultFile: string };
        let finalText = "done";
        if (req.role === "worker") writeFileSync(join(req.cwd, "hello.txt"), "hello\n");
        if (req.role === "evaluator") {
          finalText = "```json\n" + JSON.stringify({ summary: "ok", items: [{ id: "file-exists", verdict: "pass", evidence: "hello.txt exists", notes_for_worker: "" }] }) + "\n```";
        }
        writeFileSync(req.resultFile, JSON.stringify({ nonce: req.nonce, finalText, model: "test answerer" }));
      }
    }
  }, 20);
  return () => clearInterval(timer);
}

describe("longrun build --backend relay", () => {
  it("warns at start what the relay cannot enforce and reports cost as unreported, not $0", async () => {
    const repo = tempRepo();
    writeContract(join(repo, "contract.yaml"), { status: "approved" });
    const relayDir = join(tempDir(), "relay");
    const stop = answerRelay(relayDir);
    try {
      const c = makeIo({ cwd: repo });
      const code = await main(["build", "--backend", "relay", "--relay-dir", relayDir], c.io);
      expect(c.stderr()).toContain("token and cost budgets and per-session spend caps are not enforced");
      expect(c.stderr()).toContain("wall-clock and round limits still apply");
      expect(c.stdout()).toContain("cost:     unreported");
      expect(c.stdout()).not.toContain("$0.00");
      expect(code).toBe(0);
      const runs = readdirSync(join(repo, ".longrun", "runs"));
      const report = readFileSync(join(repo, ".longrun", "runs", runs[0] ?? "", "report.md"), "utf8");
      expect(report).toContain("Total cost: unreported (relay)");
      expect(report).not.toContain("$0.0000");
    } finally {
      stop();
    }
  }, 60_000);
});
