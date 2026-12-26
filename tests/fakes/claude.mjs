#!/usr/bin/env node
/* global process, console, setInterval */
// Stands in for Claude Code. Scenario: FAKE_SCENARIO, or "fake:<name>" in the prompt.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "auth") {
  const loggedIn = process.env.FAKE_SCENARIO !== "noauth";
  console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? "oauth_token" : "none" }));
  process.exit(loggedIn ? 0 : 1);
}
const prompt = readFileSync(0, "utf8");
const scenario = /fake:([a-z]+)/.exec(prompt)?.[1] ?? process.env.FAKE_SCENARIO ?? "ok";
const say = (o) => console.log(JSON.stringify(o));
const limit = (status) => say({ type: "rate_limit_event", rate_limit_info: { status, resetsAt: 1798707600, rateLimitType: "seven_day" }, session_id: "s1" });
const result = (text, extra = {}) =>
  say({
    type: "result", subtype: "success", is_error: false, api_error_status: null, result: text, session_id: "s1", total_cost_usd: 0.001,
    modelUsage: {
      "fake-small": { inputTokens: 4, outputTokens: 90, cacheReadInputTokens: 1000, cacheCreationInputTokens: 200 },
      "fake-helper": { inputTokens: 1, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    },
    ...extra,
  });
const failed = (text, status) => {
  result(text, { is_error: true, api_error_status: status, modelUsage: {} });
  process.exitCode = 1;
};

if (scenario === "garbage") {
  console.log("not json {{{\n{\"type\":\n[1,2,3]\nnull");
  process.exit(0);
}
say({ type: "system", subtype: "init", session_id: "s1", model: "fake-small" });
if (scenario === "limit") {
  limit("rejected");
  failed("You've hit your weekly limit · resets Mon 12:00am", 429);
} else if (scenario === "busy") {
  limit("allowed");
  failed("API Error: Server is temporarily limiting requests (not your usage limit)", 429);
} else if (scenario === "noauth") {
  failed("Not logged in · Please run /login", null);
} else if (scenario === "hang") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
  writeFileSync("grandchild.pid", String(child.pid));
  process.on("SIGTERM", () => {}); // only SIGKILL ends it
  setInterval(() => {}, 1000);
} else if (scenario === "secret") {
  const token = "ghp_" + "a1B2".repeat(9);
  process.stderr.write(`Authorization: Bearer ${"z9".repeat(20)}\n`);
  result(`token ${token} and key ${process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "none"}`);
} else if (scenario === "flood") {
  const line = JSON.stringify({ type: "assistant", pad: "x".repeat(1024 * 1024) }) + "\n";
  for (let i = 0; i < 40; i++) if (!process.stdout.write(line)) await new Promise((r) => process.stdout.once("drain", r));
  result("after the flood");
} else if (scenario === "env") {
  result(JSON.stringify({ env: Object.keys(process.env).sort(), args, prompt }));
} else {
  limit("allowed");
  result("Finished.\nOUTCOME: done");
}
