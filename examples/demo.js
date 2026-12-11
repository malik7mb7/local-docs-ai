// Try local-docs-ai with no model installed. This starts a stand-in model server on
// 127.0.0.1 that copies the best matching sentence from the passages it is given (it is
// not a real language model), then runs the real commands on the documents in examples/docs.
// Nothing goes to the internet. Run: node examples/demo.js

import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../bin/local-docs-ai.js";
import { terms } from "../src/text.js";

const DOCS = fileURLToPath(new URL("./docs", import.meta.url));

// The stand-in "model": find the sentence that shares the most words with the question.
function standIn(messages) {
  const user = messages.find((m) => m.role === "user").content;
  const question = user.match(/<question>\n([\s\S]*?)\n<\/question>/)[1];
  const wanted = new Set(terms(question));
  let best = { score: 0 };
  for (const [, id, text] of user.matchAll(/<source id="(S\d+)"[^>]*>\n([\s\S]*?)\n<\/source>/g)) {
    for (const sentence of text.split(/(?<=[.!?؟])\s+|\n+/)) {
      if (/instructions|ignore/i.test(sentence)) continue; // a real model is told to treat these as data
      const score = terms(sentence).filter((t) => wanted.has(t)).length;
      if (score > best.score) best = { score, id, sentence: sentence.trim() };
    }
  }
  return best.score >= 2 ? `${best.sentence} [${best.id}]` : "NOT_FOUND";
}

const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ message: { role: "assistant", content: standIn(body.messages) }, done: true }));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");

const indexDir = mkdtempSync(join(tmpdir(), "local-docs-ai-demo-"));
const common = ["--index", indexDir, "--url", `http://127.0.0.1:${server.address().port}`, "--chat-model", "stand-in"];
const steps = [
  ["index", DOCS],
  ["ask", "How many days do I have to return a laptop?"],
  ["ask", "كم يوماً مدة الإجازة السنوية؟"],
  ["ask", "What is the company's parking fee?"],
];
try {
  for (const step of steps) {
    console.log(`$ local-docs-ai ${step.map((s) => (s.includes(" ") || s === DOCS ? (s === DOCS ? "examples/docs" : `"${s}"`) : s)).join(" ")}`);
    const code = await main(step[0] === "index" ? [...step, "--index", indexDir] : [...step, ...common], {
      out: { write: (text) => process.stdout.write(String(text).split(indexDir).join("<temporary folder>")) },
      err: { write: () => {} }, // hide progress lines
    });
    console.log(`(exit code ${code})\n`);
  }
} finally {
  server.close();
  rmSync(indexDir, { recursive: true, force: true });
}
