import fs from "node:fs";
import path from "node:path";

function read(folder, name) {
  return JSON.parse(fs.readFileSync(path.join(folder, name), "utf8"));
}

export function load(folder) {
  return {
    members: read(folder, "members.json"),
    firings: read(folder, "firings.json"),
    holidays: read(folder, "holidays.json")
  };
}
