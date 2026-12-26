#!/usr/bin/env node
import process from "node:process";
import { main } from "../src/cli.js";

process.exitCode = main(process.argv.slice(2), {
  out: (text) => process.stdout.write(text + "\n"),
  err: (text) => process.stderr.write(text + "\n"),
  now: new Date()
});
