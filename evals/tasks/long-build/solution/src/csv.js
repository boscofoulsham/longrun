/** Reads CSV into rows of { line, cells }, or throws { line, message }. */
export function readCsv(text, { comments = false, delimiter = "," } = {}) {
  const rows = [];
  let line = 1;
  let i = 0;
  while (i < text.length) {
    const eol = text.indexOf("\n", i) < 0 ? text.length : text.indexOf("\n", i);
    const whole = text.slice(i, eol);
    if (whole.trim() === "" || (comments && whole.startsWith("#"))) {
      i = eol + 1;
      line++;
      continue;
    }
    const row = { line, cells: [] };
    for (;;) {
      while (text[i] === " " || (text[i] === "\t" && delimiter !== "\t")) i++;
      let cell = "";
      if (text[i] === '"') {
        for (i++; ; i++) {
          if (i >= text.length) throw { line: row.line, message: "a quote is not closed" };
          if (text[i] === "\n") line++;
          if (text[i] !== '"') cell += text[i];
          else if (text[i + 1] === '"') cell += text[i++];
          else break;
        }
        i++;
        while (i < text.length && text[i] !== delimiter && text[i] !== "\n") if (text[i++].trim() !== "") throw { line: row.line, message: "text after a closing quote" };
      } else {
        while (i < text.length && text[i] !== delimiter && text[i] !== "\n") cell += text[i++];
        cell = cell.trim();
      }
      row.cells.push(cell);
      if (text[i] !== delimiter) break;
      i++;
    }
    rows.push(row);
    i++;
    line++;
  }
  return rows;
}
export function csvLine(cells) {
  return cells.map((c) => (/[",\r\n]|^\s|\s$/.test(String(c)) ? `"${String(c).replaceAll('"', '""')}"` : String(c))).join(",");
}
