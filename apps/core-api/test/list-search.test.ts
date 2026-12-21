import assert from "node:assert/strict";
import test from "node:test";
import { parseListSearch } from "../src/list-search";

test("list search normalizes Vietnamese and escapes literal LIKE metacharacters", () => {
  assert.deepEqual(parseListSearch("  Đặng THỊ Ánh  "), { pattern: "%dang thi anh%" });
  assert.deepEqual(parseListSearch("%_\\"), { pattern: "%\\%\\_\\\\%" });
  assert.deepEqual(parseListSearch(undefined), { pattern: null });
  assert.deepEqual(parseListSearch(" "), { pattern: null });
  assert.notEqual(parseListSearch("😀".repeat(100)), null);
  assert.equal(parseListSearch("😀".repeat(101)), null);
  for (const value of [["a", "b"], {}, 1, "x".repeat(101), "a\0b", "a\nb", "a\u0085b"]) assert.equal(parseListSearch(value), null);
});
