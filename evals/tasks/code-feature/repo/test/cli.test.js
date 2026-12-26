import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../src/cli.js";

function kiln(...argv) {
  const out = [];
  const err = [];
  const code = main(argv, { out: (t) => out.push(t), err: (t) => err.push(t), now: new Date("2026-03-20T12:00:00Z") });
  return { code, out, err };
}

test("members are listed by surname", () => {
  assert.deepEqual(kiln("members").out, [
    "M-031  Tomasz Abara  trial",
    "M-007  Zoë Eccles  studio",
    "M-012  Ana Ibbotson  payg",
    "M-044  Rhys Quill  payg"
  ]);
});

test("firings on a day", () => {
  assert.deepEqual(kiln("firings", "--day", "2026-03-03").out, ["F-0101  Ana Ibbotson  glaze  4"]);
  assert.deepEqual(kiln("firings", "--day", "2026-03-02").out, ["No firings on 2 Mar 2026."]);
});

test("quote", () => {
  assert.deepEqual(kiln("quote", "--type", "bisque", "--shelves", "1").out, ["£3.08"]);
});

test("mistakes are explained", () => {
  const bad = kiln("firings", "--day", "2026-02-30");
  assert.equal(bad.code, 2);
  assert.deepEqual(bad.err, ["kiln firings: --day must be a day. Try: --day 2026-03-04"]);
});
