#!/usr/bin/env node
/* global process, console */
// Stands in for Codex CLI. Scenario: FAKE_SCENARIO, or "fake:<name>" in the prompt.
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "login") {
  const ok = process.env.FAKE_SCENARIO !== "noauth";
  console.error(ok ? "Logged in" : "Not logged in");
  process.exit(ok ? 0 : 1);
}
const prompt = readFileSync(0, "utf8");
const scenario = /fake:([a-z]+)/.exec(prompt)?.[1] ?? process.env.FAKE_SCENARIO ?? "ok";
const say = (o) => console.log(JSON.stringify(o));
const turn = (input, cached, output) =>
  say({ type: "turn.completed", usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 3 } });
const fail = (message) => {
  say({ type: "error", message });
  say({ type: "turn.failed", error: { message } });
  process.exitCode = 1;
};

if (scenario === "garbage") {
  console.log("not json {{{\n{\"type\":");
  process.exit(0);
}
say({ type: "thread.started", thread_id: "t1" });
say({ type: "turn.started" });
if (scenario === "limit") fail("You’ve hit your usage limit. Upgrade to Pro, or try again at Dec 27th, 2026 3:05 PM.");
else if (scenario === "busy") fail("Selected model is at capacity. Please try a different model.");
else if (scenario === "noauth") fail("unexpected status 401 Unauthorized");
else if (scenario === "env") {
  say({ type: "item.completed", item: { id: "i1", type: "agent_message", text: JSON.stringify({ env: Object.keys(process.env).sort(), args, prompt }) } });
  turn(10, 0, 1);
} else {
  say({ type: "error", message: "Reconnecting... 1/5" });
  say({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "Looking." } });
  turn(100, 60, 20);
  say({ type: "item.completed", item: { id: "i2", type: "agent_message", text: "Finished.\nOUTCOME: done" } });
  turn(200, 150, 30);
}
