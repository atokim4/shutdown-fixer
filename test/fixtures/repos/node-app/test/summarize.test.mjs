import assert from "node:assert/strict";
import { test } from "node:test";
import { summarize } from "../src/summarize.mjs";

test("summarize returns text from the API", async () => {
  const out = await summarize("hello");
  assert.equal(typeof out, "string");
  assert.ok(out.length > 0);
});
