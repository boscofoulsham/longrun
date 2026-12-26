import { needDate } from "./dates.js";
import { refuse } from "./errors.js";

const usage = (message) => refuse("E-USAGE", message);

/** Takes --book and --json out of the whole command line; the rest belongs to the command. */
export function splitGlobal(argv, valued) {
  const rest = [];
  const global = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json" || arg === "--book" || arg.startsWith("--book=")) {
      const name = arg.slice(2, 6);
      if (name in global) usage(`--${name} is given twice`);
      if (name === "json") global.json = true;
      else if (arg.length > 6) global.book = arg.slice(7);
      else if (++i < argv.length) global.book = argv[i];
      else usage("--book needs a value");
      if (name === "book" && global.book === "") usage("--book needs a value");
    } else {
      rest.push(arg);
      if (valued.has(arg) && i + 1 < argv.length) rest.push(argv[++i]);
    }
  }
  return { rest, global };
}

/** spec: { name: "value" | "flag" } */
export function parse(args, spec, positionals, most = positionals) {
  const options = {};
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      words.push(arg);
      continue;
    }
    const [, name, , value] = /^--([^=]*)(=([\s\S]*))?$/.exec(arg);
    const kind = Object.hasOwn(spec, name) ? spec[name] : usage(`unknown option --${name}`);
    if (name in options) usage(`--${name} is given twice`);
    if (kind === "flag") {
      if (value !== undefined) usage(`--${name} takes no value`);
      options[name] = true;
    } else if (value !== undefined) options[name] = value;
    else if (++i < args.length) options[name] = args[i];
    else usage(`--${name} needs a value`);
  }
  if (words.length < positionals) usage("an argument is missing");
  if (words.length > most) usage(`unexpected argument: ${words[most]}`);
  return { options, words };
}
export function required(options, ...names) {
  for (const name of names) if (options[name] === undefined || options[name].trim() === "") usage(`--${name} is needed`);
}
export function period(options) {
  required(options, "from", "to");
  needDate(options.from);
  needDate(options.to);
  if (options.from > options.to) refuse("E-DATE", "from is after to");
}
