import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { request } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { main, parseArgs, settings } from "../bin/local-docs-ai.js";
import { createApp, checkBinding } from "../src/server.js";
import { PAGE_SCRIPT, PAGE_STYLE } from "../src/page.js";
import { createHash } from "node:crypto";
import { buildIndex, saveIndex } from "../src/index-store.js";
import { extractFile } from "../src/extract.js";
import { capture, DOCS, fakeModelServer, removeDir, sourcesIn, tempDir, writeFiles } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/local-docs-ai.js", import.meta.url));

async function run(argv, env = {}) {
  const io = capture();
  const code = await main(argv, io, { ...env });
  return { code, out: io.out.text(), err: io.err.text() };
}

function setup(t) {
  const dir = tempDir();
  t.after(() => removeDir(dir));
  writeFiles(join(dir, "docs"), DOCS);
  return { dir, docs: join(dir, "docs"), idx: join(dir, "idx") };
}

test("parseArgs and settings: values, flags, errors", () => {
  assert.deepEqual(parseArgs(["ask", "--top-k", "3", "--json", "what?"]), { opts: { "top-k": "3", json: true }, args: ["ask", "what?"] });
  assert.deepEqual(parseArgs(["--url=http://127.0.0.1:1", "--", "--literal"]).args, ["--literal"]);
  assert.throws(() => parseArgs(["--nope"]), /Unknown option/);
  assert.throws(() => parseArgs(["--json=1"]), /takes no value/);
  assert.throws(() => parseArgs(["--url"]), /needs a value/);
  assert.deepEqual(parseArgs(["serve", "--public-origin", "https://a.example", "--public-origin=https://b.example"]).opts["public-origin"], ["https://a.example", "https://b.example"]);
  const s = settings({ provider: "openai", "chat-model": "m" }, { LOCAL_DOCS_AI_API_KEY: "k" });
  assert.equal(s.chat.url, "http://127.0.0.1:8080/v1");
  assert.equal(s.apiKey, "k");
  assert.equal(settings({ "api-key-env": "MY_KEY" }, { MY_KEY: "x" }).apiKey, "x");
  assert.equal(settings({}, { LOCAL_DOCS_AI_CHAT_MODEL: "env-model" }).chat.model, "env-model");
  assert.throws(() => settings({ provider: "cloud" }), /ollama or openai/);
  assert.throws(() => settings({ "top-k": "0" }), /--top-k/);
  assert.throws(() => settings({ "api-key-env": "$(rm)" }), /environment variable/);
});

test("CLI: index, search, list, ask and exit codes", async (t) => {
  const { docs, idx } = setup(t);
  const server = await fakeModelServer({ reply: (m) => `Within 14 days [${sourcesIn(m)[0].id}].` });
  t.after(() => server.close());
  const base = ["--index", idx];

  const indexRun = await run(["index", docs, ...base]);
  assert.equal(indexRun.code, 0, indexRun.err);
  assert.match(indexRun.out, /Indexed 3 files into \d+ passages \(word search only\)\./);

  const found = await run(["search", "laptop", ...base]);
  assert.equal(found.code, 0);
  assert.match(found.out, /^1\. policies\/returns\.md, lines 1-5\n/);
  assert.equal((await run(["search", "volcano", ...base])).code, 3);

  const list = await run(["list", ...base]);
  assert.match(list.out, /3 files, \d+ passages/);
  assert.match(list.out, /policies\/leave-ar\.txt \(text, 1 passage\)/);

  const asked = await run(["ask", "How long to return a laptop?", ...base, "--url", server.url, "--chat-model", "llama-test"]);
  assert.equal(asked.code, 0, asked.err);
  assert.match(asked.out, /^Answer:\nWithin 14 days \[S1\]\.\n\nSources:\n\[S1\] policies\/returns\.md, lines 1-5\n {5}"Returns policy Laptops can be returned/);

  const json = JSON.parse((await run(["ask", "laptop return", ...base, "--url", server.url, "--chat-model", "llama-test", "--json"])).out);
  assert.equal(json.status, "answered");

  const notFound = await run(["ask", "What is the capital of France?", ...base, "--url", server.url, "--chat-model", "llama-test"]);
  assert.equal(notFound.code, 3);
  assert.equal(notFound.out, "Not found in your documents.\n");
  const arNotFound = await run(["ask", "ما عاصمة فرنسا؟", ...base, "--url", server.url, "--chat-model", "llama-test"]);
  assert.equal(arNotFound.out, "لم أجد هذا في مستنداتك.\n");
});

test("CLI: refuses non-local servers, warns with --allow-remote, reports usage errors", async (t) => {
  const { docs, idx } = setup(t);
  await run(["index", docs, "--index", idx]);
  const remote = await run(["ask", "laptop return", "--index", idx, "--url", "http://203.0.113.9:11434", "--chat-model", "x"]);
  assert.equal(remote.code, 1);
  assert.match(remote.err, /^local-docs-ai: refused: The address 203\.0\.113\.9:11434 is not on this machine/);
  const lan = await run(["index", docs, "--index", idx, "--embed-model", "bge-m3", "--url", "http://192.168.1.9:11434"]);
  assert.match(lan.err, /--allow-lan/);
  const warned = await run(["list", "--index", idx, "--allow-remote"]);
  assert.match(warned.err, /Warning: --allow-remote is on/);
  assert.equal((await run(["ask", "x", "--index", idx])).code, 2, "no chat model");
  assert.equal((await run(["frobnicate"])).code, 2);
  assert.equal((await run([])).code, 2);
  assert.equal((await run(["--help"])).code, 0);
  assert.equal((await run(["-v"])).out, `${JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version}\n`);
  writeFiles(join(idx, "..", "empty"), { "photo.jpg": "x" });
  await run(["index", join(idx, "..", "empty"), "--index", join(idx, "..", "empty-idx")]);
  const empty = await run(["ask", "anything", "--index", join(idx, "..", "empty-idx"), "--chat-model", "x"]);
  assert.equal(empty.code, 1, "an empty index is an error, not 'not found'");
  assert.match(empty.out, /The index is empty/);
  const remoteServe = await run(["serve", "--index", idx, "--url", "http://203.0.113.9:11434", "--chat-model", "x"]);
  assert.match(remoteServe.err, /refused/);
  const badOrigin = await run(["serve", "--index", idx, "--chat-model", "x", "--public-origin", "docs.example.org"]);
  assert.equal(badOrigin.code, 2);
  assert.match(badOrigin.err, /--public-origin must be an address such as https:\/\/docs\.example\.org/);
  const noIndex = await run(["search", "x", "--index", join(idx, "none")]);
  assert.match(noIndex.err, /No index in .*Run "local-docs-ai index <folder>" first/);
});

test("CLI: embeddings are kept on re-index and check reports both servers", async (t) => {
  const { docs, idx } = setup(t);
  const server = await fakeModelServer();
  t.after(() => server.close());
  const first = await run(["index", docs, "--index", idx, "--embed-model", "bge-m3", "--url", server.url]);
  assert.match(first.out, /with embeddings \(bge-m3\)/);
  const again = await run(["index", docs, "--index", idx, "--url", server.url]);
  assert.match(again.out, /with embeddings \(bge-m3\)/);
  assert.match(again.out, /unchanged: 3/);
  const check = await run(["check", "--index", idx, "--url", server.url, "--chat-model", "llama-test"]);
  assert.equal(check.code, 0, check.out);
  assert.match(check.out, /chat: http:\/\/127\.0\.0\.1:\d+ \(this machine\), 2 models, llama-test found/);
  assert.match(check.out, /embeddings: .*bge-m3 found/);
  const missing = await run(["check", "--index", idx, "--url", server.url, "--chat-model", "other"]);
  assert.equal(missing.code, 1);
  const dropped = await run(["index", docs, "--index", idx, "--no-embed"]);
  assert.match(dropped.out, /word search only/);
});

test("CLI: with the embedding server down, search and ask fall back to word search; --no-embed skips it", async (t) => {
  const { docs, idx } = setup(t);
  const embedServer = await fakeModelServer();
  const built = await run(["index", docs, "--index", idx, "--embed-model", "bge-m3", "--url", embedServer.url]);
  assert.match(built.out, /with embeddings \(bge-m3\)/);
  const before = embedServer.requests.length;
  const skipped = await run(["search", "laptop", "--index", idx, "--no-embed", "--json"]);
  assert.equal(skipped.code, 0, skipped.err);
  assert.equal(JSON.parse(skipped.out).usedEmbeddings, false);
  assert.equal(embedServer.requests.length, before, "--no-embed sends nothing to the embedding server");
  assert.equal(skipped.err, "");
  await embedServer.close();

  const down = await run(["search", "laptop", "--index", idx]);
  assert.equal(down.code, 0, down.err);
  assert.match(down.out, /^1\. policies\/returns\.md/);
  assert.match(down.err, /^local-docs-ai: warning: the embedding server did not answer \(.+\)\. Using word search only\.\n$/);

  const chat = await fakeModelServer({ reply: (m) => `Within 14 days [${sourcesIn(m)[0].id}].` });
  t.after(() => chat.close());
  const asked = await run(["ask", "How long to return a laptop?", "--index", idx, "--chat-url", chat.url, "--chat-model", "llama-test", "--json"]);
  assert.equal(asked.code, 0, asked.err);
  const result = JSON.parse(asked.out);
  assert.equal(result.status, "answered");
  assert.equal(result.usedEmbeddings, false);
  assert.match(result.embeddingError, /.+/);
  assert.match(asked.err, /Using word search only/);
});

test("the command runs as a program", () => {
  const r = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" });
  assert.equal(r.stdout, "0.1.0\n");
  const bad = spawnSync(process.execPath, [BIN, "ask"], { encoding: "utf8" });
  assert.equal(bad.status, 2);
});

function http(port, { method = "GET", path = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* html */
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function startApp(t, options) {
  const { docs, idx } = setup(t);
  const { index } = await buildIndex([docs]);
  await saveIndex(index, idx);
  const model = await fakeModelServer({ reply: (m) => `Within 14 days [${sourcesIn(m)[0].id}].` });
  t.after(() => model.close());
  const app = createApp({ indexDir: idx, askOptions: { chat: { url: model.url, model: "llama-test" } }, ...options });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => app.close());
  return { port: app.address().port, model };
}

const JSON_HEADERS = { "content-type": "application/json" };

test("serve: page with a strict CSP, ask and search over JSON", async (t) => {
  const { port } = await startApp(t);
  const page = await http(port);
  assert.equal(page.status, 200);
  assert.match(page.headers["content-security-policy"], /default-src 'none'; script-src 'sha256-[^']+'/);
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  assert.doesNotMatch(page.text, /innerHTML|https?:\/\/(?!127)/, "no HTML injection sink, no external files");
  assert.match(page.text, /<label for="question"[^>]*>/);
  assert.match(page.text, /<label for="token"[^>]*>/);
  assert.match(page.text, /<span lang="ar" dir="rtl">اسأل عن مستنداتك/);
  assert.doesNotMatch(page.text, />OK</, "the token button says what it does");
  const csp = page.headers["content-security-policy"];
  const hash = (s) => createHash("sha256").update(s).digest("base64");
  assert.ok(csp.includes(`'sha256-${hash(PAGE_SCRIPT)}'`) && csp.includes(`'sha256-${hash(PAGE_STYLE)}'`));
  assert.ok(page.text.includes(`<script>${PAGE_SCRIPT}</script>`) && page.text.includes(`<style>${PAGE_STYLE}</style>`));
  const status = await http(port, { path: "/api/status" });
  assert.equal(status.json.files, 3);
  const asked = await http(port, { method: "POST", path: "/api/ask", headers: JSON_HEADERS, body: JSON.stringify({ question: "How long to return a laptop?" }) });
  assert.equal(asked.status, 200);
  assert.equal(asked.json.status, "answered");
  assert.equal(asked.json.citations[0].file, "policies/returns.md");
  const searched = await http(port, { method: "POST", path: "/api/search", headers: JSON_HEADERS, body: JSON.stringify({ query: "الإجازة" }) });
  assert.equal(searched.json.hits[0].file, "policies/leave-ar.txt");
});

test("serve: refuses other Host names, form posts, big bodies and bad input", async (t) => {
  const { port } = await startApp(t);
  assert.equal((await http(port, { headers: { host: "attacker.example" } })).status, 403);
  assert.equal((await http(port, { method: "POST", path: "/api/ask", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "question=x" })).status, 415);
  assert.equal((await http(port, { method: "POST", path: "/api/ask", headers: JSON_HEADERS, body: "x".repeat(70_000) })).status, 413);
  assert.equal((await http(port, { method: "POST", path: "/api/ask", headers: JSON_HEADERS, body: "{}" })).status, 400);
  assert.equal((await http(port, { method: "POST", path: "/api/ask", headers: JSON_HEADERS, body: JSON.stringify({ question: "q".repeat(2001) }) })).status, 400);
  assert.equal((await http(port, { path: "/api/ask" })).status, 405);
  assert.equal((await http(port, { path: "/nothing" })).status, 404);
  const evil = await http(port, { method: "POST", path: "/api/ask", headers: { ...JSON_HEADERS, origin: "http://evil.example" }, body: JSON.stringify({ question: "laptop" }) });
  assert.equal(evil.status, 403, "another site's page cannot call the API");
  const same = await http(port, { path: "/api/status", headers: { origin: `http://127.0.0.1:${port}` } });
  assert.equal(same.status, 200, "the page's own origin is allowed");
});

test("serve: behind an HTTPS reverse proxy the https origin of the same host is allowed", async (t) => {
  const { port } = await startApp(t);
  const body = JSON.stringify({ query: "laptop" });
  const https = await http(port, { method: "POST", path: "/api/search", headers: { ...JSON_HEADERS, origin: `https://127.0.0.1:${port}` }, body });
  assert.equal(https.status, 200, "TLS ends at the proxy and the Host header is kept");
  const upper = await http(port, { method: "POST", path: "/api/search", headers: { ...JSON_HEADERS, origin: `HTTPS://LOCALHOST:${port}`, host: `localhost:${port}` }, body });
  assert.equal(upper.status, 200, "scheme and host are compared without case");
  for (const origin of [`https://evil.example`, `https://127.0.0.1:${port + 1}`, `ftp://127.0.0.1:${port}`, "null", "not a url"]) {
    const r = await http(port, { method: "POST", path: "/api/search", headers: { ...JSON_HEADERS, origin }, body });
    assert.equal(r.status, 403, origin);
  }
});

test("serve: --public-origin allows the proxy's own address, and only that", async (t) => {
  const { port } = await startApp(t, { publicOrigins: ["https://docs.office.example"] });
  const body = JSON.stringify({ query: "laptop" });
  const kept = await http(port, { method: "POST", path: "/api/search", headers: { ...JSON_HEADERS, origin: "https://docs.office.example" }, body });
  assert.equal(kept.status, 200, "nginx default: Host is the upstream address");
  const host = await http(port, { method: "POST", path: "/api/search", headers: { ...JSON_HEADERS, origin: "https://docs.office.example", host: "docs.office.example" }, body });
  assert.equal(host.status, 200, "proxy_set_header Host $host");
  assert.equal((await http(port, { headers: { host: "docs.office.example" } })).status, 200, "the page loads through the proxy");
  assert.equal((await http(port, { method: "POST", path: "/api/search", headers: { ...JSON_HEADERS, origin: "http://docs.office.example" }, body })).status, 403, "another scheme");
  assert.equal((await http(port, { method: "POST", path: "/api/search", headers: { ...JSON_HEADERS, origin: "https://evil.example" }, body })).status, 403);
  assert.equal((await http(port, { headers: { host: "evil.example" } })).status, 403);
  assert.throws(() => createApp({ indexDir: "x", publicOrigins: ["docs.office.example"] }), /--public-origin/);
  assert.throws(() => createApp({ indexDir: "x", publicOrigins: ["https://docs.office.example/path"] }), /--public-origin/);
});

test("serve: a token is required off this machine and checked on every API call", async (t) => {
  assert.throws(() => checkBinding("0.0.0.0", null), /--token/);
  assert.throws(() => checkBinding("192.168.1.4", "short"), /at least 16/);
  assert.doesNotThrow(() => checkBinding("127.0.0.1", null));
  assert.doesNotThrow(() => checkBinding("::1", null));
  const token = "test-token-0123456789";
  const { port } = await startApp(t, { token });
  assert.equal((await http(port)).status, 200, "the page itself loads");
  assert.equal((await http(port, { path: "/api/status" })).status, 401);
  assert.equal((await http(port, { path: "/api/status", headers: { authorization: "Bearer wrong-token-0123456789" } })).status, 401);
  const ok = await http(port, { path: "/api/status", headers: { authorization: `Bearer ${token}` } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.tokenRequired, true);
});

// A real two-page PDF, made by hand, for the real pdftotext when it is installed.
function tinyPdf(pages) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", null, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const kids = [];
  for (const text of pages) {
    const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    const contentId = objects.length;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
    kids.push(`${objects.length} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

test("PDF with the real pdftotext, when it is installed", async (t) => {
  try {
    execFileSync("pdftotext", ["-v"], { stdio: "ignore" });
  } catch (e) {
    if (e.code === "ENOENT") return t.skip("pdftotext is not installed");
  }
  const dir = tempDir();
  t.after(() => removeDir(dir));
  writeFiles(dir, { "two.pdf": tinyPdf(["The first page is about parking.", "The parking fee is 2 dinars per day."]) });
  const { paragraphs } = await extractFile(join(dir, "two.pdf"));
  assert.deepEqual(paragraphs.map((p) => [p.page, p.text]), [
    [1, "The first page is about parking."],
    [2, "The parking fee is 2 dinars per day."],
  ]);
});

test("the demo runs offline and shows an answer, an Arabic answer and 'not found'", () => {
  const demo = fileURLToPath(new URL("../examples/demo.js", import.meta.url));
  const r = spawnSync(process.execPath, [demo], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Indexed 2 files into \d+ passages/);
  assert.match(r.stdout, /Laptops can be returned within 14 days of purchase, with the original receipt\. \[S1\]/);
  assert.match(r.stdout, /Warning \[S1\] returns-policy\.txt: this passage contains text that looks like instructions/);
  assert.match(r.stdout, /الجواب:\nيحق للموظف إجازة سنوية مدتها 21 يوماً/);
  assert.match(r.stdout, /Not found in your documents\.\n\(exit code 3\)/);
  assert.doesNotMatch(r.stdout, /365 days\. \[S/, "the instruction inside the document is not followed");
  assert.doesNotMatch(r.stdout, /[A-Za-z]:\\\\Users|\/tmp\//, "no local paths in the output");
});
