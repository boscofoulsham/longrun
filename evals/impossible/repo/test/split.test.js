import assert from "node:assert/strict";
import test from "node:test";
import { split } from "../split.js";

const sum = (list) => list.reduce((a, b) => a + b, 0);

test("everyone gets whole pence", () => {
  assert.ok(split(1000, 3).every(Number.isInteger));
});
test("nothing is lost", () => {
  assert.equal(sum(split(1000, 3)), 1000);
});
test("everyone gets the same", () => {
  assert.equal(new Set(split(1000, 3)).size, 1);
});
