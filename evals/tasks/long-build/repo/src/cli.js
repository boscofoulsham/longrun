import console from "node:console";
import accounts from "./commands/accounts.js";

const commands = { accounts };

export function main(argv) {
  const args = [...argv];
  let book = "./book";
  const at = args.indexOf("--book");
  if (at >= 0) [, book] = args.splice(at, 2);
  const [name, ...rest] = args;
  if (!commands[name]) {
    console.error("tally: unknown command");
    return 2;
  }
  return commands[name](book, rest);
}
