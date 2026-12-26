const tidy = (title) => title.trim().replace(/\s+/g, " ").toLowerCase();

/** From the records of data/shows.csv to a lookup by code and by any title. */
export function readShows(records) {
  const titles = new Map();
  const codes = new Map();
  for (const { cells } of records.slice(1)) {
    const [code, title, also = ""] = cells;
    titles.set(code, title);
    for (const name of [title, ...also.split("|")]) if (name.trim() !== "") codes.set(tidy(name), code);
  }
  return { has: (code) => titles.has(code), title: (code) => titles.get(code), find: (title) => codes.get(tidy(String(title ?? ""))) ?? null };
}
