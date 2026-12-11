import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

// The vendored arabic-kit files must stay byte-for-byte copies of the tagged release named in
// src/vendor/arabic-kit/README.md. Line endings are made uniform first, so a Windows checkout passes.
const UPSTREAM = { "text.js": "2b15ee31426e1ddd2f585e987c426d65253710a714056f54512f56ab73200747" };

for (const [file, hash] of Object.entries(UPSTREAM)) {
  test(`vendored arabic-kit ${file} equals arabic-kit v0.1.2`, () => {
    const text = readFileSync(new URL(`../src/vendor/arabic-kit/${file}`, import.meta.url), "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    assert.equal(createHash("sha256").update(text, "utf8").digest("hex"), hash);
  });
}

test("the vendor README names the same tag and hashes", () => {
  const readme = readFileSync(new URL("../src/vendor/arabic-kit/README.md", import.meta.url), "utf8");
  assert.match(readme, /tag `v0\.1\.2`/);
  for (const hash of Object.values(UPSTREAM)) assert.ok(readme.includes(hash));
});
