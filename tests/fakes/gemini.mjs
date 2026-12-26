#!/usr/bin/env node
/* global process, console */
// Stands in for Gemini CLI. Scenario: FAKE_SCENARIO, or "fake:<name>" in the prompt.
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("0.0.0-fake");
  process.exit(0);
}
const prompt = readFileSync(0, "utf8");
const scenario = /fake:([a-z]+)/.exec(prompt)?.[1] ?? process.env.FAKE_SCENARIO ?? "ok";
const say = (o) => console.log(JSON.stringify({ timestamp: new Date().toISOString(), ...o }));
const stats = { models: { "fake-flash": { total_tokens: 1300, input_tokens: 1000, output_tokens: 100, cached: 400, input: 600 } } };
const fail = (code, message, exit) => {
  say({ type: "result", status: "error", error: { type: "ApiError", code, message }, stats: {} });
  process.exitCode = exit;
};

if (scenario === "garbage") {
  console.log("not json {{{");
  process.exit(0);
}
if (scenario === "noauth") {
  console.error(JSON.stringify({ session_id: "g1", error: { type: "Error", message: "Please set an Auth method.", code: 41 } }, null, 2));
  process.exit(41);
}
say({ type: "init", session_id: "g1", model: "fake-flash" });
if (scenario === "limit") fail(429, "You have exhausted your daily quota on this model.", 173);
else if (scenario === "busy") fail(503, "The model is overloaded.", 247);
else if (scenario === "env") {
  const policy = args.includes("--policy") ? readFileSync(args[args.indexOf("--policy") + 1], "utf8") : null;
  say({ type: "message", role: "assistant", content: JSON.stringify({ env: Object.keys(process.env).sort(), args, prompt, policy }), delta: true });
  say({ type: "result", status: "success", stats });
} else {
  say({ type: "message", role: "assistant", content: "Let me look.", delta: true });
  say({ type: "tool_use", tool_name: "run_shell_command", tool_id: "1", parameters: {} });
  say({ type: "tool_result", tool_id: "1", status: "success", output: "" });
  say({ type: "message", role: "assistant", content: "Finished.\n", delta: true });
  say({ type: "message", role: "assistant", content: "OUTCOME: done", delta: true });
  say({ type: "result", status: "success", stats });
}
