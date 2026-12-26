#!/usr/bin/env node
/* global process, console */
// Stands in for Antigravity CLI. The signed-out reply is a recording of agy 1.6.1.
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "login") {
  console.log(process.env.FAKE_SCENARIO === "noauth" ? "Not signed in" : "Signed in");
  process.exit(process.env.FAKE_SCENARIO === "noauth" ? 1 : 0);
}
const { content: prompt } = JSON.parse(readFileSync(0, "utf8")).message;
const scenario = /fake:([a-z]+)/.exec(prompt)?.[1] ?? "ok";
const usage = { input_tokens: 600, output_tokens: 300, thinking_tokens: 200, cache_read_tokens: 400, total_tokens: 1300 };
const end = (status, response, error, used) => {
  console.log(JSON.stringify({ event: "result", result: { conversation_id: "a1", status, response, error, usage: used } }));
  if (status !== "SUCCESS") process.exitCode = 1;
};
if (scenario === "garbage") console.log("not json {{{");
else if (scenario === "noauth") {
  console.error("Error: authentication required. Run 'agy' to log in, then retry.\nerror: authentication failed or timed out");
  end("ERROR", "", "authentication failed or timed out", {});
} else if (scenario === "limit") end("ERROR", "", "You have exhausted your daily quota on this model.", {});
else if (scenario === "busy") end("ERROR", "", "503 The model is overloaded.", {});
else if (scenario === "refused") end("SUCCESS", "", undefined, usage);
else if (scenario === "env") end("SUCCESS", JSON.stringify({ env: Object.keys(process.env).sort(), args, prompt }), undefined, usage);
else end("SUCCESS", "Finished.\nOUTCOME: done", undefined, usage);
