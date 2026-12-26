export default {
  summary: "shows this list",
  run(book, args, { parse, commands }) {
    parse(args, {}, 0);
    const list = Object.entries(commands).map(([name, c]) => ({ name, summary: c.summary }));
    return { json: { commands: list }, text: list.map((c) => `${c.name.padEnd(9)} ${c.summary}`).join("\n") };
  }
};
