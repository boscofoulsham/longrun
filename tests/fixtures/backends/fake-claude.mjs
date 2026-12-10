#!/usr/bin/env node
/* global process, setInterval */
// A stand-in for the `claude` command. It records how it was called and prints canned stream-json.
// FAKE_CLAUDE_OUT: file to write {argv, env, stdin} to. FAKE_CLAUDE_MODE: which canned output to print.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (stdin += c));
process.stdin.on("end", () => {
  if (process.env.FAKE_CLAUDE_OUT) {
    const env = { ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? null, FAKE_EXTRA: process.env.FAKE_EXTRA ?? null, CLAUDE_CODE_DISABLE_AUTO_MEMORY: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? null };
    writeFileSync(process.env.FAKE_CLAUDE_OUT, JSON.stringify({ argv: process.argv.slice(2), env, envKeys: Object.keys(process.env), stdin, cwd: process.cwd() }));
  }
  const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const mode = process.env.FAKE_CLAUDE_MODE ?? "success";
  // A tool subprocess that outlives the agent unless its whole process group is killed.
  if (mode.startsWith("orphan") && process.env.FAKE_CLAUDE_PIDFILE) {
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    child.unref();
    writeFileSync(process.env.FAKE_CLAUDE_PIDFILE, String(child.pid));
  }
  if (mode === "hang" || mode === "orphan_hang") {
    setInterval(() => undefined, 1000);
    return;
  }
  process.stdout.write("this line is not json\n");
  out({ type: "system", subtype: "init", session_id: "sess-1" });
  if (mode === "exit_auth") {
    process.stderr.write("authentication failed: please log in\n");
    process.exit(1);
  }
  if (mode === "no_result") {
    out({ type: "assistant", session_id: "sess-1", message: { content: [{ type: "text", text: "thinking" }] } });
    return;
  }
  out({
    type: "assistant",
    session_id: "sess-1",
    message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.txt" } }] },
  });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "hello" }] } });
  out({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test" } }] },
  });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: true, content: "boom" }] } });
  const base = {
    type: "result",
    session_id: "sess-1",
    total_cost_usd: 0.0123,
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 },
    num_turns: 3,
    duration_ms: 4321,
  };
  if (mode === "auth_error") {
    out({ ...base, subtype: "success", is_error: true, result: "Invalid API key · Please run /login" });
  } else if (mode === "max_budget") {
    out({ ...base, subtype: "error_max_budget_usd", is_error: false });
  } else if (mode === "max_turns") {
    out({ ...base, subtype: "error_max_turns", is_error: false });
  } else {
    out({ ...base, subtype: "success", is_error: false, result: "all done" });
  }
});
