/** Rows of cells, two spaces apart. Columns named in `right` are aligned to the right. A string is a line of its own. */
export function table(rows, right) {
  const cells = rows.filter(Array.isArray);
  const widths = [];
  for (const row of cells) row.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, c.length)));
  return rows
    .map((row) => (typeof row === "string" ? row : row.map((c, i) => (right.includes(i) ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join("  ").trimEnd()))
    .join("\n");
}
