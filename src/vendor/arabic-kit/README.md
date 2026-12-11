# Copied from arabic-kit

`text.js` is a byte-for-byte copy of `js/text.js` from [arabic-kit](https://github.com/malik7mb7/arabic-kit) at tag `v0.1.2` (commit `68e013d`). Nothing in the file was changed.

| File | sha256 at arabic-kit v0.1.2 |
|---|---|
| `text.js` | `2b15ee31426e1ddd2f585e987c426d65253710a714056f54512f56ab73200747` |

`test/vendor.test.js` checks this hash, so an edit to the copy fails the tests.

local-docs-ai uses `searchKey` from it to make Arabic text uniform before searching: no diacritics or tatweel, one form of alef, ى as ي, ة as ه, and Latin digits.

arabic-kit is MIT licensed, by the same author. It is copied, not installed, so that local-docs-ai keeps zero dependencies.
To update it, copy `js/text.js` from a newer arabic-kit tag without changes, write the tag, commit and hash here and in `test/vendor.test.js`, and run `npm test`.
