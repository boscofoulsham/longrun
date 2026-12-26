// TODO: quotes. Good enough for the accounts we started with.
export function parseCsv(text) {
  const [head, ...lines] = text.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("#"));
  const names = head.split(",");
  return lines.map((line) => Object.fromEntries(line.split(",").map((cell, i) => [names[i], cell])));
}
