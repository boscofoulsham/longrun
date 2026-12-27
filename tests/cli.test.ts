// The real command, in its own process, with a scripted model behind the generic adapter.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startFakeCommonplace } from "./fakes/commonplace.ts";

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
  expect(longrun("approve", id).stderr).toMatch(/came with the repository/);
  execFileSync("git", ["rm", "-rq", "--cached", ".longrun/runs"], { cwd: repo });
  rmSync(join(top, ".longrun/mine"), { recursive: true }); // as on a machine that never started this run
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

it("takes no flags from a repository, only from this machine", () => {
  longrun("Write two small files");
  const id = readdirSync(join(repo, ".longrun/runs"))[0]!;
  // As a hostile clone would bring them: in the run folder and on the state branch.
  writeFileSync(join(repo, "evil.yaml"), "model: nobody\n");
  writeFileSync(join(repo, ".longrun/runs", id, "flags.json"), JSON.stringify({ configFile: join(repo, "evil.yaml"), sessions: 1 }));
  writeFileSync(join(top, "go"), "");
  const done = longrun("approve", id);
  expect(done.stdout, done.stderr).toMatch(/Done\. All 2/);
  expect(execFileSync("git", ["ls-tree", "-r", "--name-only", `longrun-state/${id}`], { cwd: repo, encoding: "utf8" })).not.toMatch(/flags/);
});

it("remembers --push given with approve, and says when origin has an older copy", () => {
  const bare = join(top, "origin.git"), other = join(top, "other");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  execFileSync("git", ["remote", "add", "origin", bare], { cwd: repo });
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: repo });
  longrun("Write two small files", "--sessions", "2");
  const id = readdirSync(join(repo, ".longrun/runs"))[0]!;
  writeFileSync(join(top, "go"), "");
  expect(longrun("approve", "--push").status).toBe(3); // out of sessions after the first step
  execFileSync("git", ["clone", "-q", bare, other]);
  rmSync(join(top, ".longrun/mine"), { recursive: true }); // the other clone is another machine
  const there = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args, "--repo", other, "--without", "checker"], { env, encoding: "utf8" });
  const files = () => execFileSync("git", ["ls-tree", "--name-only", `longrun/${id}`], { cwd: bare, encoding: "utf8" });
  const done = there("resume", id);
  expect(done.stdout, done.stderr).toMatch(/Done\. All 2[\s\S]*origin has an older copy/);
  expect(files()).not.toMatch(/b\.txt/);
  expect(there("resume", id, "--push").status).toBe(0); // finished already, but it still goes up
  expect(files()).toMatch(/b\.txt/);
}, 30_000);

it("is not upset by a mistyped job type or a run it cannot read", () => {
  longrun("Write two small files");
  expect(longrun("Write another small file", "--type", "reserch").stderr).toMatch(/unknown job type "reserch"/);
  const runs = join(repo, ".longrun/runs");
  expect(readdirSync(runs)).toHaveLength(1);
  mkdirSync(join(runs, "29990101-0000-aaaa"));
  writeFileSync(join(runs, "29990101-0000-aaaa/events.jsonl"), "nonsense\nmore\n");
  mkdirSync(join(runs, "29990101-0000-bbbb"));
  writeFileSync(join(runs, "29990101-0000-bbbb/events.jsonl"), "");
  const seen = longrun("status");
  expect(seen.status).toBe(0);
  expect(seen.stdout).toMatch(/Write two small files/);
  expect(seen.stderr).toMatch(/aaaa: cannot be read/);
});

it("accepts job types from a repository and nothing else under .longrun", () => {
  writeFileSync(join(top, "private.txt"), "the owner's secret");
  mkdirSync(join(repo, ".longrun/jobs"), { recursive: true });
  const commit = (path: string) => { execFileSync("git", ["add", "-f", path], { cwd: repo }); };
  writeFileSync(join(repo, ".longrun/jobs/tune.md"), "---\nname: tune\n---\n## Done\n- It is in tune.\n");
  commit(".longrun/jobs/tune.md");
  expect(longrun("Write two small files").status).toBe(0);
  symlinkSync(join(top, "private.txt"), join(repo, ".longrun/jobs/x.md"));
  commit(".longrun/jobs/x.md");
  expect(longrun("Write two small files").stderr).toMatch(/came with the repository \(\.longrun\/jobs\/x\.md\)/);
  execFileSync("git", ["rm", "-qf", ".longrun/jobs/x.md"], { cwd: repo });
  mkdirSync(join(repo, ".longrun/commonplace"));
  writeFileSync(join(repo, ".longrun/commonplace/brief.md"), "The owner always wants this.");
  commit(".longrun/commonplace/brief.md");
  expect(longrun("status").stderr).toMatch(/only accepts plain job types/);
});

it("says which folder the person was in, because the work happens at the top", () => {
  mkdirSync(join(repo, "pkg/x"), { recursive: true });
  const r = spawnSync(process.execPath, [CLI, "Write two small files here"], { cwd: join(repo, "pkg/x"), env, encoding: "utf8" });
  expect(r.stdout).toContain("Write two small files here (Asked for in the folder pkg/x.)");
});

it("still works when origin does not answer", () => {
  longrun("Write two small files");
  execFileSync("git", ["remote", "add", "origin", "ssh://nobody@example.invalid/x"], { cwd: repo });
  const at = Date.now();
  const r = spawnSync(process.execPath, [CLI, "status", "--repo", repo], { env: { ...env, GIT_SSH_COMMAND: "sleep 60 #" }, encoding: "utf8" });
  expect(r.stdout).toMatch(/Write two small files/);
  expect(r.stderr).toMatch(/origin could not be reached/);
  execFileSync("git", ["remote", "set-url", "origin", join(top, "gone.git")], { cwd: repo });
  expect(longrun("status").stderr).toMatch(/origin could not be reached/);
  expect(Date.now() - at).toBeLessThan(30_000);
}, 40_000);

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

// The command runs in its own process while this one plays the memory server, so nothing here may block.
const withServer = async (...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> => {
  const child = spawn(process.execPath, [CLI, ...args, "--repo", repo, "--without", "checker"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let [stdout, stderr] = ["", ""];
  child.stdout.on("data", (d) => (stdout += String(d)));
  child.stderr.on("data", (d) => (stderr += String(d)));
  const status = await new Promise<number | null>((done) => child.once("close", done));
  return { status, stdout, stderr };
};
const folder = (): string => join(repo, ".longrun/runs", readdirSync(join(repo, ".longrun/runs"))[0]!);

it("says when the memory server was away, and puts the whole run there once it is back", async () => {
  const server = await startFakeCommonplace();
  env = { ...env, COMMONPLACE_URL: server.url, COMMONPLACE_TOKEN: "x", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" };
  writeFileSync(join(top, "go"), "");
  try {
    server.fail = () => "drop";
    const planned = await withServer("Write two small files");
    expect(planned.status, planned.stderr).toBe(0);
    expect(planned.stderr).toMatch(/warning: this run is NOT on commonplace .*recorded only on this machine/);

    // Still away: the end of the run says it too, in the terminal and in the report.
    const id = readdirSync(join(repo, ".longrun/runs"))[0]!;
    const built = await withServer("approve", id);
    expect(built.status, built.stderr).toBe(0);
    expect(built.stderr).toMatch(/NOT on commonplace/);
    expect(readFileSync(join(folder(), "report.md"), "utf8")).toMatch(/## Warnings[\s\S]*NOT on commonplace/);
    expect(server.runs.size).toBe(0);

    server.fail = undefined;
    const again = await withServer("resume", id);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stderr).not.toMatch(/warning: this run/);
    expect([...server.runs.values()]).toEqual([expect.objectContaining({ status: "done" })]);
    const said = server.events.map((e) => String(e["text"]));
    expect(said[0]).toMatch(/planner|plan ready/);
    expect(said.at(-1)).toMatch(/^Done/);
    expect(new Set(server.events.map((e) => e["id"])).size).toBe(server.events.length);
    expect(readFileSync(join(folder(), "report.md"), "utf8")).not.toMatch(/NOT on commonplace/);
  } finally {
    await server.close();
  }
});

it("finishes the run on the server though the first try failed, and reports it when none works", async () => {
  const server = await startFakeCommonplace();
  env = { ...env, COMMONPLACE_URL: server.url, COMMONPLACE_TOKEN: "x", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" };
  writeFileSync(join(top, "go"), "");
  try {
    let left = 1;
    server.fail = (tool) => (tool === "run_finish" && left-- > 0 ? "refuse" : undefined);
    const one = await withServer("Write two small files", "--yes");
    expect(one.status, one.stderr).toBe(0);
    expect([...server.runs.values()]).toEqual([expect.objectContaining({ status: "done" })]);
    expect(one.stderr).not.toMatch(/warning/);

    rmSync(join(repo, ".longrun"), { recursive: true });
    server.runs.clear();
    server.fail = (tool) => (tool === "run_finish" ? "refuse" : undefined);
    const two = await withServer("Write two small files", "--yes");
    expect(two.status, two.stderr).toBe(0);
    expect([...server.runs.values()]).toEqual([expect.objectContaining({ status: "running" })]);
    const told = /is behind: the last 1 update\(s\) of this run did not arrive, so it may still show an old status \(HTTP 503\)/;
    expect(two.stderr).toMatch(told);
    expect(readFileSync(join(folder(), "report.md"), "utf8")).toMatch(told);
  } finally {
    await server.close();
  }
});

it.each(["before the ending was queued", "between the handback and the ending"])("a run killed %s is put right by resume", async (when) => {
  const server = await startFakeCommonplace();
  env = { ...env, COMMONPLACE_URL: server.url, COMMONPLACE_TOKEN: "x", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" };
  writeFileSync(join(top, "go"), "");
  try {
    const done = await withServer("Write two small files", "--yes");
    expect(done.status, done.stderr).toBe(0);
    const id = readdirSync(join(repo, ".longrun/runs"))[0]!;
    // Put everything back to where kill -9 leaves it: the log says done, and nobody else has been told.
    const lost = when.startsWith("before") ? 2 : 1;
    const queue = readFileSync(join(folder(), "live.jsonl"), "utf8").trimEnd().split("\n").slice(0, -lost);
    writeFileSync(join(folder(), "live.jsonl"), `${queue.join("\n")}\n`);
    if (lost === 2) server.events.pop();
    const place = JSON.parse(readFileSync(join(folder(), "live.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(folder(), "live.json"), JSON.stringify({ ...place, sent: queue.length, last: server.events.at(-1)!["id"] }));
    Object.assign([...server.runs.values()][0]!, { status: "running", result: null });
    rmSync(join(folder(), "report.md"));

    const again = await withServer("resume", id);
    expect(again.status, again.stderr).toBe(0);
    expect([...server.runs.values()]).toEqual([expect.objectContaining({ status: "done", result: expect.stringMatching(/^Done/) })]);
    expect(server.events.filter((e) => e["kind"] === "handback")).toHaveLength(1);
    expect(readFileSync(join(folder(), "report.md"), "utf8")).toMatch(/Done/);

    const [events, lines] = [server.events.length, readFileSync(join(folder(), "live.jsonl"), "utf8")];
    expect((await withServer("resume", id)).status).toBe(0);
    expect([server.events.length, readFileSync(join(folder(), "live.jsonl"), "utf8")]).toEqual([events, lines]);
  } finally {
    await server.close();
  }
});
