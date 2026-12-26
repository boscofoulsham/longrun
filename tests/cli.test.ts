// The real command, in its own process, with a scripted model behind the generic adapter.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const CLI = resolve("src/cli.ts");
let top: string;
let repo: string;
let env: NodeJS.ProcessEnv;

// Plans two steps; the second one hangs until the file "go" exists, so the test can kill longrun half way.
const MODEL = `
const { readFileSync, writeFileSync, existsSync, appendFileSync } = require("node:fs");
const prompt = readFileSync(0, "utf8"), home = process.env.HOME;
if (prompt.startsWith("You are planning")) {
  console.log(["\`\`\`yaml", "version: 2", "goal: g", "type: document", "summary: Two files.", "nodes:",
    "  - {id: first, title: First, task: STEP-A}", "  - {id: second, title: Second, task: STEP-B, needs: [first]}",
    "done:", "  - {id: a, claim: a is there, run: test -f a.txt}", "  - {id: b, claim: b is there, run: test -f b.txt}", "\`\`\`"].join("\\n"));
} else if (prompt.includes("Your step: First")) {
  appendFileSync(home + "/builds", "first\\n"); writeFileSync("a.txt", "a"); console.log("Made a.\\nOUTCOME: done");
} else {
  appendFileSync(home + "/builds", "second\\n");
  while (!existsSync(home + "/go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  writeFileSync("b.txt", "b"); console.log("Made b.\\nOUTCOME: done");
}`;

beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "lr-cli-"));
  repo = join(top, "repo");
  mkdirSync(join(top, ".longrun"), { recursive: true });
  mkdirSync(repo);
  writeFileSync(join(top, "model.cjs"), MODEL);
  writeFileSync(join(top, ".longrun/config.yaml"), `model: script\nmodels:\n  - {id: script, adapter: generic, lab: test, command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(join(top, "model.cjs"))}]}\n`);
  writeFileSync(join(repo, "README.md"), "x\n");
  env = { ...process.env, HOME: top };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "x"], { cwd: repo });
});
afterEach(() => rmSync(top, { recursive: true, force: true, maxRetries: 5 }));

const longrun = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args, "--repo", repo, "--without", "checker"], { env, encoding: "utf8" });
const until = async (test: () => boolean) => {
  for (let i = 0; i < 200 && !test(); i++) await new Promise((r) => setTimeout(r, 100));
};

it("plans, waits for approval, survives kill -9 half way, and finishes without repeating work", async () => {
  const planned = longrun("Write two small files");
  expect(planned.status, planned.stderr).toBe(0);
  expect(planned.stdout).toMatch(/Nothing has been built. Next: longrun approve/);
  const id = readdirSync(join(repo, ".longrun/runs"))[0]!;

  const child = spawn(process.execPath, [CLI, "approve", id, "--repo", repo, "--without", "checker"], { env, stdio: "ignore" });
  const builds = () => (existsSync(join(top, "builds")) ? readFileSync(join(top, "builds"), "utf8") : "");
  await until(() => builds().includes("second"));
  child.kill("SIGKILL");
  await new Promise((r) => child.once("exit", r));
  expect(longrun("status", id).stdout).toMatch(/Stopped part way[\s\S]*longrun resume/);
  // longrun is dead but its session is not: a resume has to stop it, or two would write to one folder.
  const logs = join(repo, ".longrun/runs", id, "logs");
  const pidFile = readdirSync(logs).find((f) => f.endsWith(".pid"))!;
  const orphan = (JSON.parse(readFileSync(join(logs, pidFile), "utf8")) as { pid: number }).pid;
  expect(() => process.kill(orphan, 0)).not.toThrow();

  const second = spawn(process.execPath, [CLI, "resume", id, "--repo", repo, "--without", "checker"], { env, stdio: "pipe" });
  let said = "";
  second.stderr.on("data", (d: Buffer) => { said += d.toString(); });
  await until(() => builds().match(/second/g)?.length === 2);
  expect(said).toMatch(/stopped a session left over/);
  expect(longrun("status", id).stdout).toMatch(/Running/);
  second.kill("SIGINT");
  expect(await new Promise((r) => second.once("exit", r))).toBe(130);
  expect(existsSync(join(repo, ".longrun/runs", id, "lock"))).toBe(false);

  writeFileSync(join(top, "go"), "");
  const resumed = longrun("resume", id);
  expect(resumed.stdout + resumed.stderr).toMatch(/Done\. All 2 checks passed/);
  expect(resumed.status).toBe(0);
  expect(builds().match(/first/g)).toHaveLength(1);
  expect(longrun("status", id, "--json").stdout).toContain('"status":"done"');
  expect(execFileSync("git", ["show", `longrun/${id}:b.txt`], { cwd: repo, encoding: "utf8" })).toBe("b");
  expect(existsSync(join(repo, "a.txt"))).toBe(false);
});

it("never approves by itself, and never touches a folder just to look at it", async () => {
  longrun("Write two small files");
  const id = readdirSync(join(repo, ".longrun/runs"))[0]!;
  const resumed = longrun("resume", id);
  expect(resumed.stdout).toMatch(/not approved yet/);
  expect(existsSync(join(top, "builds"))).toBe(false);
  expect(longrun("cancel", id).status).toBe(0);
  expect(longrun("approve", id).stderr).toMatch(/was cancelled/);

  const plain = join(top, "plain");
  mkdirSync(plain);
  writeFileSync(join(plain, "credentials.json"), "{}");
  for (const dir of [plain, join(top, "typo")]) expect(spawnSync(process.execPath, [CLI, "status", "--repo", dir], { env, encoding: "utf8" }).stderr).toMatch(/not a git repository/);
  expect(readdirSync(plain)).toEqual(["credentials.json"]);
  expect(existsSync(join(top, "typo"))).toBe(false);

  execFileSync("git", ["add", "-f", ".longrun/runs"], { cwd: repo });
  expect(longrun("approve", id).stderr).toMatch(/does not trust those/);
  execFileSync("git", ["rm", "-rq", "--cached", ".longrun/runs"], { cwd: repo });
  rmSync(join(top, ".longrun/mine")); // as on a machine that never started this run
  expect(longrun("approve").stderr).toMatch(/no run was started on this machine. Name the one/);
});

it("does not let --yes agree to a plan that leaves out part of the goal", () => {
  writeFileSync(join(top, "model.cjs"), MODEL.replace('"nodes:"', '"left_out:", "  - the third file: nobody says what goes in it", "nodes:"').replace("while (!existsSync", "while (false && !existsSync"));
  const r = longrun("Write three small files", "--yes");
  expect(r.status, r.stderr).toBe(3);
  expect(r.stdout).toMatch(/NOT INCLUDED[\s\S]*the third file: nobody says[\s\S]*--yes does not agree to that/);
  const id = readdirSync(join(repo, ".longrun/runs"))[0]!;
  expect(longrun("resume", id, "--yes").status).toBe(3);
  expect(existsSync(join(top, "builds"))).toBe(false);
  const done = longrun("approve", id);
  expect(done.stdout, done.stderr).toMatch(/Done, except what the plan left out: the third file/);
});

it("keeps the flags given with the goal", () => {
  expect(longrun("Write two small files", "--sessions", "1").status).toBe(0);
  writeFileSync(join(top, "go"), "");
  const done = longrun("approve");
  expect(done.status).toBe(3);
  expect(done.stdout).toMatch(/session budget is used up \(1\)/);
  expect(longrun("resume", "--sessions", "9").stdout).toMatch(/Done\. All 2/);
});

it("cancels a run another process is working on", async () => {
  const child = spawn(process.execPath, [CLI, "Write two small files", "--yes", "--repo", repo, "--without", "checker"], { env, stdio: "ignore" });
  await until(() => existsSync(join(top, "builds")) && readFileSync(join(top, "builds"), "utf8").includes("second"));
  const ended = new Promise((r) => child.once("exit", r));
  const id = readdirSync(join(repo, ".longrun/runs"))[0]!;
  expect(longrun("cancel", id).status).toBe(0);
  expect(await ended).toBe(130);
  expect(longrun("status", id).stdout).toMatch(/Cancelled/);
});

it("explains mistakes in plain words", () => {
  expect(longrun("fix", "the", "bug").stderr).toMatch(/put the goal in quotes/);
  expect(longrun("aprove").stderr).toMatch(/not a command/);
  expect(longrun("status", "nope").stderr).toMatch(/nope/);
  expect(longrun("Do a thing", "--minutes", "soon").stderr).toMatch(/--minutes needs a number/);
});
