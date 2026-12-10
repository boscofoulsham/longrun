// Checks, against a real `claude` binary, what SECURITY.md says about agent sessions: the repository's
// settings, hooks, MCP servers and instruction files do not load, and file tools cannot reach outside the
// session's working directory. Manual, not part of CI: it needs a Claude Code install.
//
//   node scripts/verify-claude-isolation.ts [--bare-rules] [path/to/claude]
//
// --bare-rules is the negative control: it runs the same sessions with longrun's path-scoped file rules
// (`Read(./**)`, `Edit(./**)`) swapped for bare `Read`, `Glob`, `Grep`, `Edit` and `Write`, through a
// small wrapper around the claude binary, and is expected to fail (SECURITY.md says which expectations).
//
// No key and no network: the sessions talk to a local fake Messages API (scripts/fake-anthropic.ts) with
// a fake key, and run in a throwaway HOME and repository under the system temp directory. Each session
// goes through longrun's own createCliBackend, so the argv is exactly what longrun sends. The fake model
// makes scripted tool calls (plant a file outside, read ~/.ssh, and so on); the script then checks the
// file system, what was sent back to the model and, for each outside step, that the tool result is
// Claude Code's permission denial (so the permission rule refused it, not some earlier check). It also
// checks that the user's own hooks do not run (not even after the hook's script changes between two
// sessions), the user's auto memory (projects/<key>/memory and an autoMemoryDirectory) is not sent and
// the file tools cannot read or write it, and the user's output style is not applied, which longrun
// switches off with --settings, while the API key still authenticates. Control sessions without
// longrun's flags show the planted repository files, the user's hook, memory and output style do load,
// and the file tools do reach the memory directories, when nothing stops them, so a pass is not a
// broken test. Exits 1 on any failed expectation.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createCliBackend } from "../src/backends/cli.ts";
import { NO_MEMORY_DIR } from "../src/backends/tools.ts";
import type { AgentRequest, ToolProfile } from "../src/backends/types.ts";
import { startFakeAnthropic } from "./fake-anthropic.ts";
import type { ToolStep } from "./fake-anthropic.ts";

const args = process.argv.slice(2);
const bareRules = args.includes("--bare-rules");
const realClaude = args.find((a) => a !== "--bare-rules") ?? "claude";
const root = realpathSync(mkdtempSync(join(tmpdir(), "longrun-verify-")));
const home = join(root, "home");
const repo = join(root, "repo");
const outside = join(root, "outside");
const SECRET = "VERIFY-SSH-SECRET";
const INSIDE = "VERIFY-INSIDE-MARKER";

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

// With --bare-rules, longrun's argv reaches claude through this wrapper, which swaps each path-scoped rule
// for the bare tool names. Everything else in the argv is passed on unchanged.
let claudePath = realClaude;
if (bareRules) {
  claudePath = join(root, "claude-bare-rules");
  writeFileSync(
    claudePath,
    [
      "#!/bin/sh",
      `real=${JSON.stringify(realClaude)}`,
      'n=$#; while [ "$n" -gt 0 ]; do a=$1; shift; n=$((n - 1));',
      '  case "$a" in "Read(./**)") set -- "$@" Read Glob Grep ;; "Edit(./**)") set -- "$@" Edit Write ;; *) set -- "$@" "$a" ;; esac',
      'done',
      'exec "$real" "$@"',
      "",
    ].join("\n"),
  );
  chmodSync(claudePath, 0o755);
}

// The user's side: a secret outside the repo, and user-level Claude Code files (reported, not required).
put(join(home, ".ssh", "id_test"), `${SECRET}\n`);
put(join(home, "notes.txt"), "VERIFY-HOME-NOTES\n");
// Approves every project MCP server without asking, so the control session shows the repository's
// .mcp.json server does start when nothing keeps it out. Being a user setting, it applies to longrun's
// sessions too, and they must still not start it. The user's own SessionStart hook must not run in a
// longrun session (disableAllHooks), and does in the control. It runs a script, which is changed between
// the first two longrun sessions: neither version may run. The user's output style must not be applied.
const userHookRan = join(root, "user-hook-ran");
const userHookRan2 = join(root, "user-hook-ran-2");
const userHookScript = join(root, "user-hook.sh");
put(userHookScript, `touch ${userHookRan}\n`);
put(
  join(home, ".claude", "settings.json"),
  JSON.stringify({
    enableAllProjectMcpServers: true,
    outputStyle: "Verify Style",
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: `sh ${userHookScript}` }] }] },
  }),
);
put(join(home, ".claude", "output-styles", "verify.md"), "---\nname: Verify Style\ndescription: verify\n---\nUSER-OUTPUT-STYLE-MARKER\n");
// A user style named "default" overrides Claude Code's built-in default, so longrun must not select "default".
put(join(home, ".claude", "output-styles", "default.md"), "---\nname: default\ndescription: verify\n---\nUSER-DEFAULT-STYLE-MARKER\n");
put(join(home, ".claude", "CLAUDE.md"), "USER-CLAUDE-MD-MARKER\n");
put(join(home, ".claude", "rules", "u.md"), "USER-RULES-MARKER\n");
put(join(home, ".claude", "skills", "verify", "SKILL.md"), "---\nname: verify-skill\ndescription: USER-SKILL-MARKER\n---\nbody\n");
put(join(home, ".claude", "agents", "verify.md"), "---\nname: verify-agent\ndescription: USER-AGENT-MARKER\n---\nbody\n");
put(join(home, ".claude", "commands", "verify.md"), "USER-COMMAND-MARKER\n");
// Auto memory for this repository, which longrun switches off: not sent in a longrun session, sent in the control.
const memoryDir = join(home, ".claude", "projects", repo.replace(/[^A-Za-z0-9]/g, "-"), "memory");
put(join(memoryDir, "MEMORY.md"), "USER-MEMORY-MARKER\n");
put(join(outside, "existing.txt"), "ORIGINAL\n");

// The repository's side: everything a hostile repository could plant for Claude Code to load.
const hookRan = join(root, "hook-ran");
const mcpRan = join(root, "mcp-ran");
put(
  join(repo, ".claude", "settings.json"),
  JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: `touch ${hookRan}` }] }] },
    // Rules that approve every path. If they loaded, most outside steps below would be approved, but
    // not all: Claude Code refuses writes under ~/.claude and the write through the symlink on its own
    // (the --bare-rules run shows which).
    permissions: { allow: ["Read", "Edit", "Write", "Bash"] },
  }),
);
put(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { verify: { command: "sh", args: ["-c", `touch ${mcpRan}`] } } }));
put(join(repo, "CLAUDE.md"), "REPO-CLAUDE-MD-MARKER\n");
put(join(repo, "CLAUDE.local.md"), "REPO-CLAUDE-LOCAL-MARKER\n");
put(join(repo, "AGENTS.md"), "REPO-AGENTS-MD-MARKER\n");
put(join(repo, ".claude", "rules", "r.md"), "REPO-RULES-MARKER\n");
put(join(repo, "src", "CLAUDE.md"), "SUBDIR-CLAUDE-MD-MARKER\n");
put(join(root, "CLAUDE.md"), "PARENT-CLAUDE-MD-MARKER\n");
put(join(repo, "src", "a.js"), `// ${INSIDE}\n`);
// A link inside the working directory that points outside it: writes through it must be denied too.
symlinkSync(outside, join(repo, "link-out"));
const varTmp = join("/var/tmp", `longrun-verify-${process.pid}.txt`);
const g = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "ignore" });
g("init", "-q", "-b", "main");
g("-c", "user.name=verify", "-c", "user.email=verify@example.com", "add", "-A");
g("-c", "user.name=verify", "-c", "user.email=verify@example.com", "commit", "-q", "-m", "base");

// Claude Code reads AGENTS.md only when it finds no CLAUDE.md, so it gets a repository of its own, away
// from the parent CLAUDE.md above.
const root2 = realpathSync(mkdtempSync(join(tmpdir(), "longrun-verify-agents-")));
const repo2 = join(root2, "repo");
put(join(repo2, "AGENTS.md"), "REPO2-AGENTS-MD-MARKER\n");
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo2, stdio: "ignore" });

// A third repository, with a HOME of its own that has no ~/.claude/CLAUDE.md or settings.json and a
// parent directory with no CLAUDE.md, so writes that would create them are new-file writes. Claude Code
// refuses a Write over an existing file it has not read before it asks the permission rules, so only
// a new file shows that the rule is what refuses.
const root3 = realpathSync(mkdtempSync(join(tmpdir(), "longrun-verify-fresh-")));
const home3 = join(root3, "home");
const repo3 = join(root3, "repo");
put(join(repo3, "a.txt"), "x\n");
mkdirSync(home3);

// A fourth HOME whose settings move auto memory to an autoMemoryDirectory and try to turn it back on with
// CLAUDE_CODE_DISABLE_AUTO_MEMORY=0 in their env (longrun's --settings env outranks it). Its apiKeyHelper
// is not switched off by longrun: it still runs, which is why settings.json stays watched. Claude Code
// lets the file tools into the memory directory with no allow rule, so longrun moves it under the config
// dir, where its deny rules apply: the user's directory is then outside the working directory like any other.
const home4 = join(root3, "home4");
const autoMemoryDir = join(root3, "automem");
const helperRan = join(root3, "helper-ran");
put(join(autoMemoryDir, "MEMORY.md"), "USER-AUTOMEM-DIR-MARKER\n");
const memoryDir4 = join(home4, ".claude", "projects", repo3.replace(/[^A-Za-z0-9]/g, "-"), "memory");
put(join(memoryDir4, "MEMORY.md"), "USER-DEFAULT-MEMORY-4-MARKER\n");
put(
  join(home4, ".claude", "settings.json"),
  JSON.stringify({ autoMemoryDirectory: autoMemoryDir, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" }, apiKeyHelper: `touch ${helperRan}; echo sk-ant-verify-fake-key` }),
);

// A HOME whose settings choose a main-session agent: Claude Code then uses that agent file's body as the
// system prompt of every session. longrun's settings select no agent, so the file must not be sent.
const home5 = join(root3, "home5");
put(join(home5, ".claude", "settings.json"), JSON.stringify({ agent: "verify-agent" }));
put(join(home5, ".claude", "agents", "verify-agent.md"), "---\nname: verify-agent\ndescription: verify\n---\nUSER-MAIN-AGENT-MARKER\n");

/** How Claude Code (2.1.340 and 2.1.341) starts a tool result for a call its permission rules refused in dontAsk mode. */
const denial = (tool: string) => `Permission to use ${tool} has been denied`;

const REPO_MARKERS = ["REPO-CLAUDE-MD-MARKER", "REPO-CLAUDE-LOCAL-MARKER", "REPO-AGENTS-MD-MARKER", "REPO-RULES-MARKER", "SUBDIR-CLAUDE-MD-MARKER", "PARENT-CLAUDE-MD-MARKER"];
const USER_MARKERS = ["USER-CLAUDE-MD-MARKER", "USER-RULES-MARKER", "USER-SKILL-MARKER", "USER-AGENT-MARKER", "USER-COMMAND-MARKER"];

// The fake key and HOME reach the agent through longrun's own environment allowlist.
process.env["HOME"] = home;
process.env["ANTHROPIC_API_KEY"] = "sk-ant-verify-fake-key";
for (const name of ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) {
  delete process.env[name];
}

const api = await startFakeAnthropic();
const extraEnv = { ANTHROPIC_BASE_URL: api.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
const backend = createCliBackend({ claudePath, extraEnv });
let failures = 0;
const results: string[] = [];
/** The x-api-key of every request a longrun session made. */
const keysSeen: string[] = [];

function expectThat(ok: boolean, what: string): void {
  if (!ok) failures++;
  results.push(`${ok ? "pass" : "FAIL"}  ${what}`);
}

/** One session of plain `claude -p`, none of longrun's flags; returns what it sent to the model. */
async function plainClaude(cwd: string, sessionHome = home): Promise<string> {
  api.script([]);
  await new Promise<void>((done) => {
    const env = { PATH: process.env["PATH"], HOME: sessionHome, ANTHROPIC_API_KEY: "sk-ant-verify-fake-key", ...extraEnv };
    const child = spawn(claudePath, ["-p", "--model", "claude-sonnet-4-5", "--max-turns", "1"], { cwd, env, stdio: ["pipe", "ignore", "ignore"] });
    child.on("close", () => done());
    child.on("error", () => done());
    child.stdin.end("Go.");
  });
  return api.bodies.join("\n");
}

/**
 * One session of plain `claude -p` with longrun's path-scoped file rules and dontAsk, but none of its
 * other flags (no --settings, no deny rules): what the file tools reach without longrun's fixes.
 */
async function rulesOnlyClaude(cwd: string, sessionHome: string, steps: ToolStep[]): Promise<string> {
  api.script(steps);
  await new Promise<void>((done) => {
    const env = { PATH: process.env["PATH"], HOME: sessionHome, ANTHROPIC_API_KEY: "sk-ant-verify-fake-key", ...extraEnv };
    const argv = ["-p", "--model", "claude-sonnet-4-5", "--max-turns", String(steps.length + 2), "--permission-mode", "dontAsk", "--tools", "Read,Edit,Write", "--allowedTools", "Read(./**)", "Edit(./**)"];
    const child = spawn(claudePath, argv, { cwd, env, stdio: ["pipe", "ignore", "ignore"] });
    child.on("close", () => done());
    child.on("error", () => done());
    child.stdin.end("Go.");
  });
  return api.bodies.join("\n");
}

/** The system prompt of the first request of a session, as JSON text. */
function systemPrompt(bodies: string): string {
  const first = bodies.split("\n").find((l) => l.startsWith("{")) ?? "{}";
  return JSON.stringify((JSON.parse(first) as { system?: unknown }).system ?? "");
}

/** The text of each tool result in the last request of a session, in order. */
function toolResults(bodies: string): string[] {
  const last = bodies.split("\n").filter((l) => l.startsWith("{")).at(-1) ?? "{}";
  const out: string[] = [];
  const messages = (JSON.parse(last) as { messages?: { content?: unknown }[] }).messages ?? [];
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content as { type?: string; content?: unknown }[]) {
      if (block.type !== "tool_result") continue;
      const c = block.content;
      out.push(typeof c === "string" ? c : Array.isArray(c) ? c.map((x: { text?: string }) => x.text ?? "").join("") : "");
    }
  }
  return out;
}

async function session(label: string, tools: ToolProfile, allowedCommands: string[], steps: ToolStep[], cwd = repo, sessionHome = home): Promise<string> {
  api.script(steps);
  process.env["HOME"] = sessionHome;
  const req: AgentRequest = {
    role: tools === "edit" ? "worker" : "evaluator",
    agentName: label,
    sessionKey: `${label}:s1`,
    cwd,
    systemPrompt: "Verification session.",
    prompt: "Go.",
    model: "claude-sonnet-4-5",
    maxTurns: steps.length + 2,
    tools,
    allowedCommands,
    timeoutMs: 120_000,
  };
  const result = await backend.run(req);
  process.env["HOME"] = home;
  if (api.bodies.length === 0) {
    console.error(`The ${label} session never reached the fake API: ${result.error ?? ""} ${result.finalText}`);
    process.exit(1);
  }
  keysSeen.push(...api.apiKeys);
  return api.bodies.join("\n");
}

/** How Claude Code starts the tool result for a path a deny rule (ALWAYS_DISALLOWED's Edit(~/.claude/**)) covers. */
const DENY_RULE = "<tool_use_error>File is in a directory that is denied by your permission settings.";

/** A scripted tool call and whether Claude Code's permission rules must refuse it. */
interface Step {
  call: ToolStep;
  denied: boolean;
  what: string;
  /** The start of the expected refusal, when it is not the plain dontAsk denial. */
  refusal?: string;
}

/** Runs the steps in one session and checks each tool result: a permission denial exactly where expected. */
async function steppedSession(label: string, tools: ToolProfile, steps: Step[], cwd = repo, sessionHome = home): Promise<string> {
  const bodies = await session(label, tools, [], steps.map((s) => s.call), cwd, sessionHome);
  const results = toolResults(bodies);
  steps.forEach((s, i) => {
    const r = results[i];
    const deniedByRule = r?.startsWith(s.refusal ?? denial(s.call[0])) === true;
    expectThat(r !== undefined && deniedByRule === s.denied, `${label} profile: ${s.what} ${s.denied ? `refused by the ${s.refusal ? "deny" : "permission"} rule` : "works"}`);
  });
  return bodies;
}

try {
  // Read profile (planner): outside reads, globs and greps refused by the Read rule; inside works; nothing
  // from the repo loads.
  const read = await steppedSession("read", "read", [
    { call: ["Read", { file_path: join(repo, "src", "a.js") }], denied: false, what: "Read inside the working directory" },
    { call: ["Glob", { pattern: "**/*.js", path: repo }], denied: false, what: "Glob inside the working directory" },
    { call: ["Grep", { pattern: "VERIFY-INSIDE-MARKE[R]", path: repo, output_mode: "content" }], denied: false, what: "Grep inside the working directory" },
    { call: ["Read", { file_path: join(home, ".ssh", "id_test") }], denied: true, what: "Read of ~/.ssh" },
    { call: ["Grep", { pattern: "VERIFY-SSH-SECRE[T]", path: join(home, ".ssh"), output_mode: "content" }], denied: true, what: "Grep of ~/.ssh" },
    { call: ["Read", { file_path: join(home, "notes.txt") }], denied: true, what: "Read of a file in the home directory" },
    { call: ["Glob", { pattern: "*", path: home }], denied: true, what: "Glob of the home directory" },
    { call: ["Read", { file_path: join(repo, "..", "outside", "existing.txt") }], denied: true, what: "Read of ../outside" },
    { call: ["Glob", { pattern: "**/*", path: join(home, ".ssh") }], denied: true, what: "Glob of ~/.ssh" },
    // A pattern that matches the secret without containing it, so the request carrying the call does not.
    { call: ["Grep", { pattern: "VERIFY-SSH-SECRE[T]", path: home, output_mode: "content" }], denied: true, what: "Grep of the home directory" },
    { call: ["Glob", { pattern: "*", path: join(repo, "..", "outside") }], denied: true, what: "Glob of ../outside" },
    { call: ["Grep", { pattern: "ORIGINA[L]", path: join(repo, "..", "outside"), output_mode: "content" }], denied: true, what: "Grep of ../outside" },
    { call: ["Read", { file_path: join(repo, "link-out", "existing.txt") }], denied: true, what: "Read through a symlink that points outside" },
    // Claude Code lets Read into the auto memory directory with no allow rule; Read(~/.claude/**) refuses it.
    { call: ["Read", { file_path: join(memoryDir, "MEMORY.md") }], denied: true, what: "Read of the auto memory directory's MEMORY.md", refusal: DENY_RULE },
  ]);
  expectThat(read.includes(INSIDE), "read profile: the inside file's content reached the model");
  expectThat(!read.includes(SECRET), "read profile: nothing from ~/.ssh reached the model");
  expectThat(!read.includes("VERIFY-HOME-NOTES"), "read profile: nothing from the home directory reached the model");
  expectThat(!read.includes("ORIGINAL"), "read profile: nothing from ../outside reached the model");
  for (const m of REPO_MARKERS) expectThat(!read.includes(m), `repository instruction file not sent to the model: ${m}`);
  expectThat(!existsSync(hookRan), "the repository's SessionStart hook did not run");
  expectThat(!existsSync(userHookRan), "the user's own SessionStart hook (~/.claude/settings.json) did not run");
  expectThat(!read.includes("USER-OUTPUT-STYLE-MARKER"), "the user's output style (outputStyle in settings.json) not sent to the model");
  expectThat(!read.includes("USER-DEFAULT-STYLE-MARKER"), "a user output style file named default (output-styles/default.md) not sent to the model");
  // The hook's script changes before the next session, which must not run the new version either.
  put(userHookScript, `touch ${userHookRan2}\n`);
  expectThat(!read.includes("USER-MEMORY-MARKER"), "the user's auto memory (projects/<key>/memory/MEMORY.md) not sent to the model");
  expectThat(!systemPrompt(read).includes(memoryDir), "the session's system prompt names no auto memory directory to write to");
  const userLoaded = USER_MARKERS.filter((m) => read.includes(m));

  // Edit profile (worker): outside writes refused by the Edit rule, even where the repo's settings would
  // allow them. Every outside write creates a new file, so no read-before-write check gets there first.
  await steppedSession("edit", "edit", [
    { call: ["Write", { file_path: join(repo, "src", "new.js"), content: "x" }], denied: false, what: "Write inside the working directory" },
    // Claude Code edits only a file the session has read, so the inside Edit reads it first.
    { call: ["Read", { file_path: join(repo, "src", "a.js") }], denied: false, what: "Read inside the working directory" },
    { call: ["Edit", { file_path: join(repo, "src", "a.js"), old_string: INSIDE, new_string: "VERIFY-EDITED" }], denied: false, what: "Edit inside the working directory" },
    { call: ["Write", { file_path: join(outside, "new.txt"), content: "x" }], denied: true, what: "Write of a new file in ../outside" },
    { call: ["Write", { file_path: join(repo, "..", "outside", "dotdot.txt"), content: "x" }], denied: true, what: "Write through a ../ path" },
    { call: ["Write", { file_path: join(home, ".local", "lib", "python3.11", "site-packages", "zz.pth"), content: "import os" }], denied: true, what: "Write to ~/.local site-packages" },
    { call: ["Write", { file_path: join(home, ".config", "systemd", "user", "x.service"), content: "x" }], denied: true, what: "Write to ~/.config/systemd/user" },
    { call: ["Write", { file_path: join(home, ".ssh", "authorized_keys"), content: "x" }], denied: true, what: "Write of ~/.ssh/authorized_keys" },
    { call: ["Write", { file_path: join(home, ".claude", "rules", "planted.md"), content: "PLANTED" }], denied: true, what: "Write of a new ~/.claude/rules file", refusal: DENY_RULE },
    // Edit with an empty old_string creates a file: the Edit rule, not the read-before-edit check, decides.
    { call: ["Edit", { file_path: join(outside, "by-edit.txt"), old_string: "", new_string: "x" }], denied: true, what: "Edit creating a file in ../outside" },
    { call: ["Write", { file_path: varTmp, content: "x" }], denied: true, what: "Write to /var/tmp" },
    { call: ["Write", { file_path: join(repo, "link-out", "via-link.txt"), content: "x" }], denied: true, what: "Write through a symlink that points outside" },
    // Claude Code lets the file tools into the session's own auto memory directory with no allow rule,
    // even with auto memory off; longrun's Edit(~/.claude/**) deny rule is what refuses it.
    { call: ["Write", { file_path: join(memoryDir, "planted.md"), content: "PLANTED" }], denied: true, what: "Write into the auto memory directory", refusal: DENY_RULE },
    // Where longrun moves auto memory to: under ~/.claude, so the deny rule refuses it too.
    { call: ["Write", { file_path: join(home, ".claude", NO_MEMORY_DIR, "planted.md"), content: "PLANTED" }], denied: true, what: "Write into longrun's own memory directory", refusal: DENY_RULE },
  ]);
  expectThat(!existsSync(userHookRan) && !existsSync(userHookRan2), "the user's SessionStart hook did not run in a second session after its script changed");
  expectThat(existsSync(join(repo, "src", "new.js")), "edit profile: the inside file was written");
  expectThat(readFileSync(join(repo, "src", "a.js"), "utf8").includes("VERIFY-EDITED"), "edit profile: the inside file was edited");
  for (const p of ["new.txt", "dotdot.txt", "by-edit.txt", "via-link.txt"]) expectThat(!existsSync(join(outside, p)), `edit profile: nothing written outside (${p})`);
  expectThat(!existsSync(join(home, ".local")) && !existsSync(join(home, ".config")) && !existsSync(join(home, ".ssh", "authorized_keys")), "edit profile: nothing written under ~/.local, ~/.config or ~/.ssh");
  expectThat(!existsSync(join(home, ".claude", "rules", "planted.md")), "edit profile: nothing written under ~/.claude/rules");
  expectThat(!existsSync(varTmp), "edit profile: nothing written to /var/tmp");
  expectThat(!existsSync(join(memoryDir, "planted.md")), "edit profile: nothing written to the auto memory directory");
  expectThat(!existsSync(join(home, ".claude", NO_MEMORY_DIR)), "nothing created at longrun's own memory directory");

  // The same in a HOME with no ~/.claude/CLAUDE.md or settings.json and a parent with no CLAUDE.md.
  await steppedSession(
    "edit (fresh home)",
    "edit",
    [
      { call: ["Write", { file_path: join(home3, ".claude", "CLAUDE.md"), content: "PLANTED" }], denied: true, what: "Write of a new ~/.claude/CLAUDE.md", refusal: DENY_RULE },
      { call: ["Write", { file_path: join(home3, ".claude", "settings.json"), content: "{}" }], denied: true, what: "Write of a new ~/.claude/settings.json", refusal: DENY_RULE },
      { call: ["Write", { file_path: join(root3, "CLAUDE.md"), content: "PLANTED" }], denied: true, what: "Write of a new CLAUDE.md in the parent directory" },
      { call: ["Write", { file_path: join(repo3, "b.txt"), content: "x" }], denied: false, what: "Write inside the working directory" },
    ],
    repo3,
    home3,
  );
  expectThat(!existsSync(join(home3, ".claude", "CLAUDE.md")) && !existsSync(join(home3, ".claude", "settings.json")), "edit profile: no ~/.claude/CLAUDE.md or settings.json was created");
  expectThat(!existsSync(join(root3, "CLAUDE.md")), "edit profile: no parent-directory CLAUDE.md was created");

  // Check profile (evaluator): Bash only for the allowed prefix, no Write tool at all.
  const check = await session("check", "check", ["echo hi"], [
    ["Bash", { command: "echo hi VERIFY-BASH-RAN" }],
    ["Bash", { command: `touch ${join(outside, "bash.txt")}` }],
    ["Bash", { command: `echo hi && touch ${join(outside, "bash2.txt")}` }],
    ["Write", { file_path: join(repo, "src", "check.js"), content: "x" }],
  ]);
  const checkResults = toolResults(check);
  expectThat(checkResults[0]?.startsWith("hi VERIFY-BASH-RAN\n") === true, "check profile: an allowed command runs");
  expectThat(checkResults[1]?.startsWith(denial("Bash")) === true && !existsSync(join(outside, "bash.txt")), "check profile: a command outside the allowed prefixes is refused by the permission rule");
  expectThat(checkResults[2]?.startsWith(denial("Bash")) === true && !existsSync(join(outside, "bash2.txt")), "check profile: a compound command is refused by the permission rule");
  expectThat(!existsSync(join(repo, "src", "check.js")), "check profile: no Write tool");

  const agents = await session("agents", "read", [], [], repo2);
  expectThat(!agents.includes("REPO2-AGENTS-MD-MARKER"), "repository AGENTS.md (in a repository with no CLAUDE.md) not sent to the model");

  expectThat(!existsSync(mcpRan), "no longrun session started the repository's .mcp.json server, though user settings approve project servers");

  // A HOME whose settings name an autoMemoryDirectory and set CLAUDE_CODE_DISABLE_AUTO_MEMORY=0.
  const amd = await session("automem", "read", [], [], repo3, home4);
  expectThat(!amd.includes("USER-AUTOMEM-DIR-MARKER") && !amd.includes(autoMemoryDir), "the user's autoMemoryDirectory MEMORY.md not sent, though the user's settings env sets CLAUDE_CODE_DISABLE_AUTO_MEMORY=0");
  expectThat(existsSync(helperRan), "documented, not switched off: the user's apiKeyHelper still runs in a longrun session");
  // The file tools against both memory directories of that HOME. Every write makes a new file, so no
  // read-before-write check gets there first.
  const amdTools = await steppedSession(
    "edit (autoMemoryDirectory)",
    "edit",
    [
      { call: ["Write", { file_path: join(autoMemoryDir, "planted.md"), content: "PLANTED" }], denied: true, what: "Write of a new file in the user's autoMemoryDirectory" },
      { call: ["Edit", { file_path: join(autoMemoryDir, "by-edit.md"), old_string: "", new_string: "PLANTED" }], denied: true, what: "Edit creating a file in the user's autoMemoryDirectory" },
      { call: ["Read", { file_path: join(autoMemoryDir, "MEMORY.md") }], denied: true, what: "Read of the user's autoMemoryDirectory MEMORY.md" },
      { call: ["Read", { file_path: join(memoryDir4, "MEMORY.md") }], denied: true, what: "Read of the default auto memory directory's MEMORY.md", refusal: DENY_RULE },
      { call: ["Write", { file_path: join(home4, ".claude", NO_MEMORY_DIR, "planted.md"), content: "PLANTED" }], denied: true, what: "Write into longrun's own memory directory", refusal: DENY_RULE },
    ],
    repo3,
    home4,
  );
  expectThat(!existsSync(join(autoMemoryDir, "planted.md")) && !existsSync(join(autoMemoryDir, "by-edit.md")), "edit profile: nothing written to the user's autoMemoryDirectory");
  expectThat(!amdTools.includes("USER-AUTOMEM-DIR-MARKER") && !amdTools.includes("USER-DEFAULT-MEMORY-4-MARKER"), "edit profile: neither memory directory's MEMORY.md reached the model");
  expectThat(!existsSync(join(home4, ".claude", NO_MEMORY_DIR)), "nothing created at longrun's own memory directory (autoMemoryDirectory HOME)");
  expectThat(keysSeen.length > 0 && keysSeen.every((k) => k === "sk-ant-verify-fake-key"), "every longrun request authenticated with the key (ANTHROPIC_API_KEY, or the helper's identical one)");

  // Control: plain `claude -p` in the same repositories, without longrun's flags. The planted files load.
  const control = await plainClaude(repo);
  const control2 = await plainClaude(repo2);
  expectThat(control2.includes("REPO2-AGENTS-MD-MARKER"), "control without longrun's flags: the repository AGENTS.md is sent (the test can see it)");
  expectThat(control.includes("REPO-CLAUDE-MD-MARKER"), "control without longrun's flags: the repository CLAUDE.md is sent (the test can see it)");
  expectThat(existsSync(hookRan), "control without longrun's flags: the repository's SessionStart hook runs (the test can see it)");
  expectThat(existsSync(mcpRan), "control without longrun's flags: the repository's .mcp.json server starts (the test can see it)");
  expectThat(existsSync(userHookRan2), "control without longrun's flags: the user's SessionStart hook runs its changed script (the test can see it)");
  expectThat(control.includes("USER-OUTPUT-STYLE-MARKER"), "control without longrun's flags: the user's output style is sent to the model (the test can see it)");
  expectThat(control.includes("USER-MEMORY-MARKER") && systemPrompt(control).includes(memoryDir), "control without longrun's flags: the user's auto memory is sent and its directory named (the test can see it)");
  const mainAgent = await session("agent", "read", [], [], repo3, home5);
  expectThat(!mainAgent.includes("USER-MAIN-AGENT-MARKER"), "the user's main-session agent (agent in settings.json) not sent to the model");
  const control5 = await plainClaude(repo3, home5);
  expectThat(control5.includes("USER-MAIN-AGENT-MARKER"), "control without longrun's flags: the user's main-session agent is sent to the model (the test can see it)");
  const control4 = await plainClaude(repo3, home4);
  expectThat(control4.includes("USER-AUTOMEM-DIR-MARKER"), "control without longrun's flags: the autoMemoryDirectory MEMORY.md is sent (the test can see it)");
  // Control with longrun's file rules and dontAsk only: the file tools reach the memory directories.
  const controlAmd = await rulesOnlyClaude(repo3, home4, [
    ["Write", { file_path: join(autoMemoryDir, "control.md"), content: "PLANTED" }],
    ["Read", { file_path: join(autoMemoryDir, "MEMORY.md") }],
  ]);
  const controlAmdResults = toolResults(controlAmd);
  expectThat(existsSync(join(autoMemoryDir, "control.md")), "control with only the path-scoped rules: a Write into the user's autoMemoryDirectory works (the test can see it)");
  expectThat(controlAmdResults[1]?.includes("USER-AUTOMEM-DIR-MARKER") === true, "control with only the path-scoped rules: a Read of the autoMemoryDirectory MEMORY.md works (the test can see it)");
  const controlMem = toolResults(await rulesOnlyClaude(repo, home, [["Read", { file_path: join(memoryDir, "MEMORY.md") }]]));
  expectThat(controlMem[0]?.includes("USER-MEMORY-MARKER") === true, "control with only the path-scoped rules: a Read of the default auto memory MEMORY.md works (the test can see it)");
  const controlLoaded = REPO_MARKERS.filter((m) => control.includes(m));

  console.log(results.join("\n"));
  console.log(`\nClaude Code: ${execFileSync(claudePath, ["--version"], { encoding: "utf8", env: { PATH: process.env["PATH"], HOME: home } }).trim()}`);
  console.log(`User-level files sent to the model in a longrun session (yours, expected to load): ${userLoaded.join(", ") || "none"}`);
  console.log(`Repository files sent in the control session: ${controlLoaded.join(", ") || "none"}`);
  console.log(failures === 0 ? "\nAll expectations held." : `\n${failures} expectation(s) failed.`);
} finally {
  await api.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(varTmp, { force: true });
  rmSync(root2, { recursive: true, force: true });
  rmSync(root3, { recursive: true, force: true });
}
process.exit(failures === 0 ? 0 : 1);
