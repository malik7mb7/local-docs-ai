import test from "node:test";
import assert from "node:assert/strict";
import { detectLanguage, terms, stemArabic, stemEnglish, safeText, clip } from "../src/text.js";
import { chunkParagraphs, sentences } from "../src/chunk.js";
import { decodeText, paragraphsFromMarkdown, paragraphsFromHtml, paragraphsFromText, paragraphsFromDocx, decodeEntities, SkipError } from "../src/extract.js";
import { listEntries, readEntry, ZipError } from "../src/zip.js";
import { prefixesFor, stripThinking, unit } from "../src/models.js";
import { docx, zip } from "./helpers.js";

test("language: Arabic letters decide, mixed text follows the majority", () => {
  assert.equal(detectLanguage("ما مدة الإجازة السنوية؟"), "ar");
  assert.equal(detectLanguage("How long is the annual leave?"), "en");
  assert.equal(detectLanguage("ما هو PDF؟"), "ar");
  assert.equal(detectLanguage("12345"), "en");
});

test("Arabic terms: spelling variants, diacritics and the article meet on one stem", () => {
  assert.deepEqual(terms("الإجازة"), terms("اجازه"));
  assert.deepEqual(terms("الإِجَازَةُ"), terms("إجازة"));
  assert.deepEqual(terms("والكتاب"), ["كتاب"]);
  assert.deepEqual(terms("بالمستندات"), terms("مستندات"));
  assert.equal(stemArabic("المعلمون"), "معلم");
  assert.equal(stemArabic("ولد"), "ولد", "a short word keeps its first و");
  assert.deepEqual(terms("في من إلى على هذا"), [], "stop words are dropped");
  assert.deepEqual(terms("المادة ٢١"), ["ماد", "21"], "Arabic-Indic digits become Latin");
});

test("English terms: lower case, plurals and stop words", () => {
  assert.deepEqual(terms("What is the refund period for Laptops?"), ["refund", "period", "laptop"]);
  assert.equal(stemEnglish("policies"), "policy");
  assert.equal(stemEnglish("boxes"), "box");
  assert.equal(stemEnglish("class"), "class");
  assert.equal(stemEnglish("status"), "status");
});

test("safeText removes terminal escapes, control characters and bidi overrides", () => {
  assert.equal(safeText("ok\x1b[31mred\x1b[0m\u202Eevil\x07\r\nline"), "okredevil\nline");
  assert.equal(safeText("\x1b]8;;http://x\x07link\x1b]8;;\x07"), "link");
  assert.equal(clip("one two three four", 9), "one two…");
});

test("decodeText: UTF-8, BOMs, UTF-16 and old Arabic Windows-1256 files", () => {
  assert.equal(decodeText(Buffer.from("\uFEFFسلام", "utf8")), "سلام");
  assert.equal(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("سلام", "utf16le")])), "سلام");
  const be = Buffer.from("سلام", "utf16le").swap16();
  assert.equal(decodeText(Buffer.concat([Buffer.from([0xfe, 0xff]), be])), "سلام");
  // "سلام" in Windows-1256.
  assert.equal(decodeText(Buffer.from([0xd3, 0xe1, 0xc7, 0xe3])), "سلام");
});

test("text paragraphs keep their line numbers", () => {
  const p = paragraphsFromText("first line\nstill first\n\n\nsecond\r\n");
  assert.deepEqual(p, [
    { text: "first line\nstill first", lineStart: 1, lineEnd: 2 },
    { text: "second", lineStart: 5, lineEnd: 5 },
  ]);
});

test("markdown: headings become sections, code fences stay whole", () => {
  const p = paragraphsFromMarkdown("# Leave\n\nAnnual leave is 21 days.\n\n```\na\n\nb\n```\n## Pay\nPaid monthly.\n");
  assert.equal(p[0].heading, "Leave");
  assert.equal(p[1].text, "Annual leave is 21 days.");
  assert.equal(p[1].heading, "Leave");
  assert.equal(p[2].text, "```\na\n\nb\n```");
  assert.equal(p.at(-1).heading, "Pay");
  assert.equal(p.at(-1).lineStart, 11);
});

test("html: scripts and styles are dropped, headings kept, entities decoded", () => {
  const p = paragraphsFromHtml("<head><style>p{}</style></head><script>evil()</script><h1>Title &amp; more</h1><p>A&nbsp;b &#1587;&#x644;</p><!-- hidden --><p>c<br>d</p>");
  assert.deepEqual(p.map((x) => x.text), ["Title & more", "A b سل", "c\nd"]);
  assert.equal(p[1].heading, "Title & more");
  assert.equal(decodeEntities("&unknown; &#0; &#xD800;"), "&unknown;  ");
});

test("docx: paragraphs, headings and paragraph numbers", () => {
  const p = paragraphsFromDocx(docx([{ heading: "الإجازات" }, "مدة الإجازة 21 يوماً.", "Tom & Jerry <3"]));
  assert.deepEqual(p.map((x) => x.text), ["الإجازات", "مدة الإجازة 21 يوماً.", "Tom & Jerry <3"]);
  assert.equal(p[1].heading, "الإجازات");
  assert.equal(p[1].para, 2);
});

test("docx: outline levels 0 to 8 mark a heading, level 9 is body text", () => {
  const para = (lvl, text) => `<w:p><w:pPr><w:outlineLvl w:val="${lvl}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${para(0, "Leave")}<w:p><w:r><w:t>Annual leave is 21 days.</w:t></w:r></w:p>${para(9, "Body text at level 9.")}<w:p><w:r><w:t>Sick leave needs a note.</w:t></w:r></w:p>${para(8, "Pay")}<w:p><w:r><w:t>Salaries are paid monthly.</w:t></w:r></w:p></w:body></w:document>`;
  const p = paragraphsFromDocx(zip({ "[Content_Types].xml": "<Types/>", "word/document.xml": xml }));
  assert.equal(p.find((x) => x.text === "Sick leave needs a note.").heading, "Leave");
  assert.equal(p.find((x) => x.text === "Salaries are paid monthly.").heading, "Pay");
});

test("docx: damaged, encrypted and oversized files are refused with a reason", () => {
  assert.throws(() => paragraphsFromDocx(Buffer.from("not a zip")), SkipError);
  assert.throws(() => paragraphsFromDocx(zip({ "other.xml": "x" })), /no word\/document\.xml/);
  const big = zip({ "a.txt": "x".repeat(100_000) });
  const [entry] = listEntries(big);
  assert.throws(() => readEntry(big, entry, 1000), ZipError);
  // The entry says it is small, but unpacks to more: the limit still holds.
  const lying = Buffer.from(big);
  const cd = lying.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  lying.writeUInt32LE(10, cd + 24);
  assert.throws(() => readEntry(lying, listEntries(lying)[0], 1000), /larger than 1000 bytes/);
  const enc = { ...entry, flags: 1 };
  assert.throws(() => readEntry(big, enc, 1e9), /encrypted/);
});

test("sentences split on Arabic and Latin punctuation, with line ranges", () => {
  const s = sentences({ text: "ما المدة؟ هي 21 يوماً. Next one!\nNew line", lineStart: 4 });
  assert.deepEqual(s.map((x) => x.text), ["ما المدة؟", "هي 21 يوماً.", "Next one!", "New line"]);
  assert.equal(s[3].lineStart, 5);
});

test("chunks respect the size, pages and headings, and overlap by one sentence", () => {
  const long = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} is here.`).join(" ");
  const chunks = chunkParagraphs([{ text: long, lineStart: 1, lineEnd: 1 }], { maxChars: 200 });
  assert.ok(chunks.length > 3);
  assert.ok(chunks.every((c) => c.text.length <= 200 + 40), "overlap adds at most one short sentence");
  assert.ok(chunks[1].text.startsWith(chunks[0].text.split(/(?<=\.) /).at(-1)), "the next chunk starts with the last sentence of the previous one");
  const pages = chunkParagraphs([
    { text: "Page one text.", page: 1 },
    { text: "Page two text.", page: 2 },
  ]);
  assert.deepEqual(pages.map((c) => c.page), [1, 2]);
  const sections = chunkParagraphs([
    { text: "A", heading: "A", isHeading: true },
    { text: "About A.", heading: "A" },
    { text: "B", heading: "B", isHeading: true },
    { text: "About B.", heading: "B" },
  ]);
  assert.deepEqual(sections.map((c) => c.text), ["A\nAbout A.", "B\nAbout B."]);
  const huge = chunkParagraphs([{ text: "word ".repeat(1000) }], { maxChars: 300 });
  assert.ok(huge.every((c) => c.text.length <= 300));
});

test("embedding prefixes follow each model card", () => {
  assert.deepEqual(prefixesFor("bge-m3"), { query: "", document: "" });
  assert.deepEqual(prefixesFor("jeffh/intfloat-multilingual-e5-large:f16"), { query: "query: ", document: "passage: " });
  assert.equal(prefixesFor("nomic-embed-text-v2-moe").query, "search_query: ");
  assert.equal(prefixesFor("embeddinggemma:300m").document, "title: none | text: ");
  assert.match(prefixesFor("qwen3-embedding:0.6b").query, /^Instruct: .*\nQuery:$/);
  assert.equal(prefixesFor("gte5-base").query, "", "e5 only as a whole name part");
});

test("model helpers: thinking is removed, vectors are scaled to length 1", () => {
  assert.equal(stripThinking("<think>hmm</think>\nAnswer [S1]"), "Answer [S1]");
  assert.equal(stripThinking("reasoning without start</think>Answer"), "Answer");
  const v = unit([3, 4]);
  assert.ok(Math.abs(v[0] - 0.6) < 1e-6 && Math.abs(v[1] - 0.8) < 1e-6);
  assert.throws(() => unit([0, 0]), /empty or invalid/);
});

test("terms of a missing value are empty, numbers are text", () => {
  assert.deepEqual(terms(undefined), []);
  assert.deepEqual(terms(null), []);
  assert.deepEqual(terms(21), ["21"]);
});
