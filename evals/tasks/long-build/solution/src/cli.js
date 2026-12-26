import process from "node:process";
import { parse, splitGlobal } from "./args.js";
import { Book } from "./book.js";
import accounts from "./commands/accounts.js";
import check from "./commands/check.js";
import close from "./commands/close.js";
import help from "./commands/help.js";
import importFile from "./commands/import.js";
import post from "./commands/post.js";
import query from "./commands/query.js";
import reopen from "./commands/reopen.js";
import report from "./commands/report.js";
import reverse from "./commands/reverse.js";
import rules from "./commands/rules.js";
import show from "./commands/show.js";
import yearEnd from "./commands/year-end.js";
import { TallyError, exitCode, refuse } from "./errors.js";

const commands = { accounts, show, check, post, reverse, import: importFile, rules, close, reopen, "year-end": yearEnd, query, report, help };

/** A command returns { json, text, exit? }. It prints nothing itself, so a refusal leaves standard output empty. */
export function main(argv) {
  let json = argv.includes("--json");
  try {
    const valued = new Set(Object.values(commands).flatMap((c) => Object.entries(c.options ?? {}).filter(([, k]) => k === "value").map(([n]) => `--${n}`)));
    const { rest, global } = splitGlobal(argv, valued);
    json = global.json ?? false;
    const [name, ...args] = rest;
    if (name === undefined || !Object.hasOwn(commands, name)) refuse("E-USAGE", `unknown command: ${name ?? "none"}`);
    const book = new Book(global.book ?? (process.env.TALLY_BOOK || "./book"));
    const result = commands[name].run(book, args, { json, parse, commands });
    const out = json ? JSON.stringify(result.json, null, 2) : result.text;
    process.stdout.write(out === "" ? "" : `${out}\n`);
    return result.exit ?? 0;
  } catch (error) {
    if (!(error instanceof TallyError)) throw error;
    const message = error.message.replace(/\s*\n\s*/g, " ");
    process.stderr.write(json ? `${JSON.stringify({ error: { code: error.code, message } })}\n` : `tally: ${error.code}: ${message}\n`);
    return exitCode(error.code);
  }
}
