# Copied from arabic-kit

`text.js` is copied without changes from [arabic-kit](https://github.com/malik7mb7/arabic-kit), commit `3571a88`, file `js/text.js`. Only the first comment line was added.

local-docs-ai uses `searchKey` from it to make Arabic text uniform before searching: no diacritics or tatweel, one form of alef, ى as ي, ة as ه, and Latin digits.

arabic-kit is MIT licensed, by the same author. It is copied, not installed, so that local-docs-ai keeps zero dependencies.
To update it, copy the same file from a newer arabic-kit release, keep the first comment line, and run `npm test`.
