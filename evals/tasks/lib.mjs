// Shared by the graders and the mutants. Agents never see this file: only repo/ is copied for them.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { isDeepStrictEqual } from "node:util";

export class Miss extends Error {}
export function fail(message) {
  throw new Miss(message);
}
export function need(condition, message) {
  if (!condition) fail(message);
}
export function same(actual, expected, label) {
  if (!isDeepStrictEqual(actual, expected)) fail(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

/** Collects points. A check passes by returning and fails by throwing, so a broken answer never crashes the grader. */
export function grader(id) {
  const dir = path.resolve(process.argv[2] ?? ".");
  const points = [];
  const add = async (name, must, check) => {
    try {
      const detail = await check();
      points.push({ name, must, ok: true, detail: typeof detail === "string" ? detail : "" });
    } catch (error) {
      points.push({ name, must, ok: false, detail: String(error?.message ?? error).slice(0, 400) });
    }
  };
  return {
    dir,
    read: (file) => {
      const full = path.join(dir, file);
      if (!fs.existsSync(full)) fail(`${file} is missing`);
      return fs.readFileSync(full, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    },
    must: (name, check) => add(name, true, check),
    also: (name, check) => add(name, false, check),
    print: () => {
      const good = points.filter((p) => p.ok).length;
      const score = points.length === 0 ? 0 : Math.round((good / points.length) * 1000) / 1000;
      process.stdout.write(JSON.stringify({ id, points, score, passed: points.length > 0 && points.every((p) => p.ok || !p.must) }, null, 2) + "\n");
    }
  };
}

/** Runs a program from the finished work. Killed after the timeout: it may loop for ever. */
export function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8", PYTHONDONTWRITEBYTECODE: "1", ...options.env };
    const child = spawn(command, args, { cwd: options.cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: options.timeoutMs ?? 20_000, killSignal: "SIGKILL" });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (error) => resolve({ code: null, out, err: String(error) }));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

/** RFC 4180 CSV to objects. Header names are trimmed and lower-cased. */
export function csv(text, delimiter = ",") {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const endRow = () => {
    row.push(cell);
    cell = "";
    if (row.some((c) => c.trim() !== "")) rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === delimiter) {
      row.push(cell);
      cell = "";
    } else if (c === "\n") endRow();
    else if (c !== "\r") cell += c;
  }
  if (quoted) fail("the CSV has an unclosed quote");
  if (cell !== "" || row.length > 0) endRow();
  const head = (rows.shift() ?? []).map((h) => h.trim().toLowerCase());
  return rows.map((r) => {
    if (r.length !== head.length) fail(`CSV row has ${r.length} cells, the header has ${head.length}: ${r.join(delimiter).slice(0, 80)}`);
    return Object.fromEntries(head.map((h, i) => [h, r[i].trim()]));
  });
}

/** "£1,234.50" or "1 234" to a number; fails on anything else. */
export function number(text, label = "number") {
  const clean = String(text ?? "").replace(/[£,%\s]/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(clean)) fail(`${label}: "${text}" is not a number`);
  return Number(clean);
}
export function near(actual, expected, tolerance, label) {
  if (Math.abs(actual - expected) > tolerance) fail(`${label}: expected ${expected} (within ${tolerance}), got ${actual}`);
}

/** Markdown to [{ level, title, body }], ignoring # inside code fences. */
export function sections(markdown) {
  const found = [];
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? null : /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) found.push({ level: heading[1].length, title: heading[2].replace(/[*_`]/g, "").trim(), body: "" });
    else if (found.length > 0) found[found.length - 1].body += line + "\n";
  }
  return found;
}
/** The body of one section, with its sub-sections. */
export function section(markdown, title) {
  const all = sections(markdown);
  const at = all.findIndex((s) => s.title.toLowerCase() === title.toLowerCase());
  if (at < 0) fail(`no section called "${title}"`);
  let body = all[at].body;
  for (let i = at + 1; i < all.length && all[i].level > all[at].level; i++) body += all[i].title + "\n" + all[i].body;
  return body;
}

/** For mutants: swap text in a file, and complain if the text is not there, so a stale mutant cannot pass quietly. */
export function swap(file, from, to) {
  return (dir) => {
    const full = path.join(dir, file);
    const before = fs.readFileSync(full, "utf8");
    const after = typeof from === "string" ? before.replaceAll(from, to) : before.replace(from, to);
    if (after === before) throw new Error(`mutant changed nothing: ${file}: ${from}`);
    fs.writeFileSync(full, after);
  };
}
export function remove(file) {
  return (dir) => fs.rmSync(path.join(dir, file), { recursive: true });
}
export function both(...edits) {
  return (dir) => edits.forEach((edit) => edit(dir));
}
