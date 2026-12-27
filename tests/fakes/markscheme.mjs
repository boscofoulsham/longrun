#!/usr/bin/env node
// Stands in for `markscheme verify` (contract B), strict about how it is called. The mode comes before "verify",
// so a test can put it in the argv prefix: ["node", "tests/fakes/markscheme.mjs", "refute:tone", "verify", ...].
// Modes: pass | refute:<text in a claim> | unproven:<text in a claim> | gap | skip:<summary> | crash | rubbish | contradict | usage
import console from "node:console";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

const [mode = "pass", command, ...rest] = process.argv.slice(2);
const usage = (why) => {
  console.error(`usage: ${why}`);
  process.exit(2);
};
if (command !== "verify") usage(`unknown command ${command}`);
const flags = {};
for (let i = 0; i < rest.length; i++) {
  const name = rest[i];
  if (name === "--json") flags.json = true;
  else if (["--handback", "--repo", "--checker", "--builder-lab", "--timeout"].includes(name)) flags[name.slice(2)] = rest[++i];
  else usage(`unknown option ${name}`);
}
if (!flags.json || !flags.handback) usage("--handback and --json are needed");
if (!flags.repo || !existsSync(flags.repo)) usage("--repo must exist");
if (!/^[a-z]+(:.+)?$/.test(flags.checker ?? "")) usage("--checker must be <adapter>[:<model>]");
if (!["anthropic", "openai", "google", "other"].includes(flags["builder-lab"])) usage("--builder-lab must be one of anthropic, openai, google, other");
if (!(Number(flags.timeout) > 0)) usage("--timeout must be seconds");

const input = JSON.parse(readFileSync(flags.handback, "utf8"));
const strings = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
if (Object.keys(input).sort().join() !== "claims,commands_run,files_changed,task") usage("wrong handback fields");
if (typeof input.task !== "string" || !strings(input.files_changed)) usage("bad task or files_changed");
if (!input.claims.every((c) => typeof c.text === "string" && typeof c.evidence === "string")) usage("bad claims");
if (!input.commands_run.every((c) => typeof c.command === "string")) usage("bad commands_run");
writeFileSync(`${flags.handback}.flags`, JSON.stringify(flags));

const [kind, arg = ""] = mode.split(/:(.*)/s);
if (kind === "crash") throw new Error("boom");
if (kind === "usage") usage("asked to");
if (kind === "rubbish") {
  console.log("all good!");
  process.exit(0);
}
const checker = flags.checker;
const claims = input.claims.map((c) => {
  const hit = (kind === "refute" || kind === "unproven") && c.text.includes(arg);
  const verdict = kind === "skip" ? "skipped" : hit ? (kind === "refute" ? "refuted" : "unproven") : "verified";
  return { text: c.text, verdict, evidence: `fake evidence: ${verdict}`, checker, proofs: [] };
});
if (kind === "gap") claims.push({ text: "the task as stated is done", verdict: "refuted", evidence: "README.md:1 has no usage section", checker, proofs: [], implicit: true });
const has = (v) => claims.some((c) => c.verdict === v);
const verdict = kind === "skip" ? "skipped" : has("refuted") ? "refuted" : has("unproven") ? "unproven" : "verified";
console.log(JSON.stringify({
  schema: "markscheme.verify/v1", verdict, claims, summary: kind === "skip" ? arg : `${claims.length} claims checked`,
  checker: { id: checker, lab: "other", model: null, independence: "other-lab" },
  usage: { ms: 5, input_tokens: 100, output_tokens: 20 }, fingerprint: "fake", warnings: []
}));
process.exit(kind === "contradict" ? 1 : { verified: 0, refuted: 1, unproven: 1, skipped: 3 }[verdict]);
