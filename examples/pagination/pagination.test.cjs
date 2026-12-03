const assert = require("node:assert/strict");
const { test } = require("node:test");
const { getPage } = require("./pagination.cjs");

const items = ["amber", "coral", "peach", "clay", "copper"];

test("page one starts with the first item", () => {
  assert.deepEqual(getPage(items, 1, 2), ["amber", "coral"]);
});

test("the final page returns the remaining items", () => {
  assert.deepEqual(getPage(items, 3, 2), ["copper"]);
});
