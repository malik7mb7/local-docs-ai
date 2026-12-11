// Test helpers: fake model servers on 127.0.0.1, tiny made-up documents, a small ZIP writer
// for .docx files. No test downloads a model or talks to a real server.

import { createServer } from "node:http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync, crc32 } from "node:zlib";
import { terms } from "../src/text.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = join(HERE, ".tmp");

export function tempDir() {
  mkdirSync(TMP_ROOT, { recursive: true });
  return mkdtempSync(join(TMP_ROOT, "t-"));
}

export function removeDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

/** Write files { "a/b.txt": "text" | Buffer } under dir. */
export function writeFiles(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

// A made-up "meaning" table: words in Arabic and English that the fake embedding model treats
// as the same idea, so meaning search across languages can be tested without a real model.
const CONCEPTS = {
  leav: "LEAVE", vacation: "LEAVE", holiday: "LEAVE", اجاز: "LEAVE", عطل: "LEAVE",
  day: "DAY", ايام: "DAY", يوم: "DAY",
  refund: "REFUND", return: "REFUND", returned: "REFUND", استرجاع: "REFUND", ارجاع: "REFUND",
  laptop: "LAPTOP", حاسوب: "LAPTOP", لابتوب: "LAPTOP",
  salary: "SALARY", راتب: "SALARY", رواتب: "SALARY",
  annual: "ANNUAL", سنوي: "ANNUAL", سنو: "ANNUAL",
};
const DIMS = 64;

function hash(s) {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ ch.codePointAt(0), 16777619);
  return (h >>> 0) % DIMS;
}

/** Deterministic fake embedding: hashed concepts, so related words land on the same numbers. */
export function fakeEmbedding(text) {
  const v = new Array(DIMS).fill(0);
  const body = String(text).replace(/^(query: |passage: |search_query: |search_document: )/, "");
  for (const t of terms(body)) v[hash(CONCEPTS[t] ?? t)] += 1;
  v[DIMS - 1] += 0.01; // never an all-zero vector
  return v;
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Start a fake model server. `reply(messages, body)` returns the chat answer text.
 * Speaks Ollama (/api/...) and OpenAI (/v1/...). Every request is kept in `requests`.
 */
export async function fakeModelServer({ reply = () => "NOT_FOUND", models = ["llama-test", "bge-m3"], embedding = fakeEmbedding, status = null } = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    requests.push({ method: req.method, path: req.url, headers: req.headers, body });
    const json = (code, data) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (status) return status(req, res);
    const inputs = body ? (Array.isArray(body.input) ? body.input : [body.input]) : [];
    switch (`${req.method} ${req.url}`) {
      case "GET /api/tags":
        return json(200, { models: models.map((name) => ({ name: `${name}:latest` })) });
      case "GET /v1/models":
        return json(200, { data: models.map((id) => ({ id })) });
      case "POST /api/embed":
        return json(200, { model: body.model, embeddings: inputs.map(embedding) });
      case "POST /v1/embeddings":
        return json(200, { data: inputs.map((t, index) => ({ index, embedding: embedding(t) })).reverse() });
      case "POST /api/chat":
        return json(200, { model: body.model, message: { role: "assistant", content: await reply(body.messages, body) }, done: true });
      case "POST /v1/chat/completions":
        return json(200, { choices: [{ index: 0, message: { role: "assistant", content: await reply(body.messages, body) }, finish_reason: "stop" }] });
      default:
        return json(404, { error: "not found" });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    openaiUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    chats: () => requests.filter((r) => /chat/.test(r.path)),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Pull the source blocks out of the prompt a fake model received. */
export function sourcesIn(messages) {
  const user = messages.find((m) => m.role === "user").content;
  return [...user.matchAll(/<source id="(S\d+)" file="([^"]*)"[^>]*>\n([\s\S]*?)\n<\/source>/g)].map((m) => ({ id: m[1], file: m[2], text: m[3] }));
}

/** A small ZIP writer (stored or deflated), for building .docx files in tests. */
export function zip(entries, { deflate = true } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const packed = deflate ? deflateRawSync(data) : data;
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length / 2, 8);
  end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A minimal .docx: paragraphs are strings, or { heading: "..." }. */
export function docx(paragraphs) {
  const body = paragraphs
    .map((p) =>
      typeof p === "string"
        ? `<w:p><w:r><w:t xml:space="preserve">${esc(p)}</w:t></w:r></w:p>`
        : `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${esc(p.heading)}</w:t></w:r></w:p>`,
    )
    .join("");
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:p/></w:body></w:document>`;
  return zip({
    "[Content_Types].xml": '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    "word/document.xml": xml,
  });
}

/** A fake pdftotext: a Node script that prints the text stored next to the PDF in <file>.out. */
export function fakePdftotext(dir) {
  const script = join(dir, "fake-pdftotext.mjs");
  writeFileSync(
    script,
    `import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const file = args[args.length - 2];
if (readFileSync(file, "utf8").startsWith("BROKEN")) { process.stderr.write("Syntax Error: broken file\\n"); process.exit(1); }
process.stdout.write(readFileSync(file + ".out", "utf8"));
`,
  );
  return [process.execPath, script];
}

/** Capture CLI output. */
export function capture() {
  const make = () => {
    const parts = [];
    return { write: (s) => parts.push(String(s)), text: () => parts.join("") };
  };
  return { out: make(), err: make() };
}

export const DOCS = {
  "policies/returns.md": `# Returns policy

Laptops can be returned within 14 days of purchase, with the receipt.

Phones can be returned within 30 days if the box is unopened.
`,
  "policies/leave-ar.txt": `سياسة الإجازات

يحق للموظف إجازة سنوية مدتها 21 يوماً بعد إكمال سنة من العمل.

تُصرف الرواتب في اليوم الخامس والعشرين من كل شهر.
`,
  "notes/meeting.html": `<html><head><title>x</title><script>alert("no")</script></head><body>
<h2>Office move</h2><p>The office moves to the third floor on 3 March.</p></body></html>`,
};
