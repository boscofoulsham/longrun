/** Returns [{ line, cells }]. `line` is where the record starts, because a quoted value may contain line breaks. */
export function parseCsv(text, delimiter = ",") {
  const records = [];
  let cells = [];
  let cell = "";
  let quoted = false;
  let line = 1;
  let start = 1;
  const end = () => {
    cells.push(cell);
    if (cells.length > 1 || cell !== "") records.push({ line: start, cells });
    cells = [];
    cell = "";
  };
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\n") line++;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (source[i + 1] === '"') cell += source[++i];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === delimiter) {
      cells.push(cell);
      cell = "";
    } else if (c === "\n") {
      end();
      start = line;
    } else cell += c;
  }
  end();
  return records;
}

export function toCsv(columns, rows) {
  const quote = (value) => (/[",\n]/.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : String(value));
  return [columns, ...rows.map((r) => columns.map((c) => r[c]))].map((r) => r.map(quote).join(",") + "\n").join("");
}
