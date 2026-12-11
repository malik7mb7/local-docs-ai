#!/usr/bin/env node
// local-docs-ai command line. Run with --help.

import { once } from "node:events";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ask, formatLocation, MESSAGES } from "../src/answer.js";
import { buildIndex, DEFAULT_INDEX_DIR, indexPath, loadIndex, saveIndex } from "../src/index-store.js";
import { DEFAULT_URLS, listModels, PROVIDERS } from "../src/models.js";
import { checkUrl, LocalOnlyError, verifyUrl } from "../src/net.js";
import { search } from "../src/search.js";
import { checkPublicOrigins, createApp, DEFAULT_PORT } from "../src/server.js";
import { clip, detectLanguage, safeText } from "../src/text.js";

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const EXIT = { ok: 0, error: 1, usage: 2, notFound: 3 };

const HELP = `local-docs-ai ${VERSION}
Ask questions about your own documents (PDF, Word, text, Markdown, HTML, CSV) in Arabic or English.
Everything stays on this machine: model servers that are not local are refused.

Usage:
  local-docs-ai index <folder or file>...   Read the documents and build the index
  local-docs-ai ask "<question>"            Answer from the documents, with sources
  local-docs-ai search "<words>"            Show the best matching passages (no chat model needed)
  local-docs-ai list                        Show indexed and skipped files
  local-docs-ai serve                       Start the local web page (http://127.0.0.1:${DEFAULT_PORT})
  local-docs-ai check                       Check the index and the model servers

Model servers:
  --provider ollama|openai      Server type for chat and embeddings (default: ollama)
  --url <url>                   Server URL (default: ${DEFAULT_URLS.ollama} for ollama, ${DEFAULT_URLS.openai} for openai)
  --chat-model <name>           Chat model for "ask" and "serve" (or LOCAL_DOCS_AI_CHAT_MODEL)
  --chat-provider, --chat-url   Use a different server for chat
  --embed-model <name>          Embedding model for "index" (for example bge-m3). Optional
  --embed-provider, --embed-url Use a different server for embeddings
  --no-embed                    index: build without embeddings. search, ask, serve: use word search only
  --api-key-env <NAME>          Read a server key from this environment variable (default: LOCAL_DOCS_AI_API_KEY)
  --allow-lan                   Allow a model server on your local network (for example a NAS)
  --allow-remote                Allow any model server. Your documents will leave this machine
  --timeout <seconds>           Time limit for one model request (default: 300)

Other options:
  --index <folder>              Where the index is kept (default: ${DEFAULT_INDEX_DIR}, or LOCAL_DOCS_AI_INDEX)
  --top-k <n>                   Passages given to the model (default: 5)
  --min-similarity <0..1>       Meaning match floor with embeddings (default: 0.5)
  --chunk-chars <n>             Passage size when indexing (default: 1000)
  --pdftotext <path>            pdftotext program for PDF files (default: pdftotext)
  --rebuild                     Index every file again, even unchanged ones
  --host <address>              Address for "serve" (default: 127.0.0.1)
  --port <n>                    Port for "serve" (default: ${DEFAULT_PORT})
  --token <secret>              Token for "serve" (or LOCAL_DOCS_AI_TOKEN). Needed when --host is not local
  --public-origin <url>         For "serve" behind a reverse proxy: the address users open, such as
                                https://docs.example.org. Can be given more than once
  --json                        Print JSON
  -h, --help                    Show this help
  -v, --version                 Show the version

Exit codes: 0 done, 1 error, 2 wrong usage, 3 the answer is not in your documents.
`;

// Options that may be given more than once; their values are collected in a list.
const LISTS = new Set(["public-origin"]);
const FLAGS = new Set(["allow-lan", "allow-remote", "json", "no-embed", "rebuild", "help", "version"]);
const VALUES = new Set([
  "provider", "url", "chat-model", "chat-provider", "chat-url", "embed-model", "embed-provider", "embed-url", "api-key-env",
  "timeout", "index", "top-k", "min-similarity", "chunk-chars", "pdftotext", "host", "port", "token",
  ...LISTS,
]);

class UsageError extends Error {}

export function parseArgs(argv) {
  const opts = {};
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      args.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-h") opts.help = true;
    else if (a === "-v") opts.version = true;
    else if (a.startsWith("--")) {
      let [name, value] = a.slice(2).split(/=(.*)/s);
      if (FLAGS.has(name)) {
        if (value !== undefined) throw new UsageError(`--${name} takes no value`);
        opts[name] = true;
      } else if (VALUES.has(name)) {
        if (value === undefined) {
          value = argv[++i];
          if (value === undefined || value.startsWith("--")) throw new UsageError(`--${name} needs a value`);
        }
        if (LISTS.has(name)) (opts[name] ??= []).push(value);
        else opts[name] = value;
      } else throw new UsageError(`Unknown option --${name}. Run local-docs-ai --help`);
    } else args.push(a);
  }
  return { opts, args };
}

function number(opts, name, { min = 0, max = Infinity, integer = true } = {}) {
  if (opts[name] === undefined) return undefined;
  const n = Number(opts[name]);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) throw new UsageError(`--${name} must be a number from ${min} to ${max}`);
  return n;
}

function provider(value, name) {
  if (value === undefined) return undefined;
  if (!PROVIDERS.includes(value)) throw new UsageError(`--${name} must be ${PROVIDERS.join(" or ")}`);
  return value;
}

/** Turn options into settings for the library. Model server keys come from the environment, never from flags. */
export function settings(opts, env = process.env) {
  const policy = { allowLan: Boolean(opts["allow-lan"]), allowRemote: Boolean(opts["allow-remote"]) };
  const baseProvider = provider(opts.provider, "provider") ?? "ollama";
  const keyName = opts["api-key-env"] ?? "LOCAL_DOCS_AI_API_KEY";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyName)) throw new UsageError("--api-key-env must be the name of an environment variable");
  const apiKey = env[keyName] || undefined;
  const timeoutMs = (number(opts, "timeout", { min: 1, max: 86_400 }) ?? 300) * 1000;
  const chatProvider = provider(opts["chat-provider"], "chat-provider") ?? baseProvider;
  const chat = {
    provider: chatProvider,
    url: opts["chat-url"] ?? opts.url ?? DEFAULT_URLS[chatProvider],
    model: opts["chat-model"] ?? env.LOCAL_DOCS_AI_CHAT_MODEL,
    apiKey,
    timeoutMs,
  };
  const embedProvider = provider(opts["embed-provider"], "embed-provider") ?? (opts["embed-model"] ? baseProvider : undefined);
  const embedUrl = opts["embed-url"] ?? (embedProvider || opts.url ? (opts.url ?? DEFAULT_URLS[embedProvider ?? baseProvider]) : undefined);
  const embedOverride = {};
  if (embedProvider) embedOverride.provider = embedProvider;
  if (embedUrl) embedOverride.url = embedUrl;
  embedOverride.timeoutMs = timeoutMs;
  return {
    policy,
    apiKey,
    chat,
    embedModel: opts["embed-model"],
    embedOverride,
    indexDir: opts.index ?? env.LOCAL_DOCS_AI_INDEX ?? DEFAULT_INDEX_DIR,
    topK: number(opts, "top-k", { min: 1, max: 50 }),
    minSimilarity: number(opts, "min-similarity", { min: 0, max: 1, integer: false }),
    chunkChars: number(opts, "chunk-chars", { min: 200, max: 20_000 }),
    pdftotext: opts.pdftotext,
    json: Boolean(opts.json),
    useEmbeddings: !opts["no-embed"],
  };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function print(out, text) {
  out.write(text.endsWith("\n") ? text : `${text}\n`);
}

function warnRemote(s, err) {
  if (s.policy.allowRemote) print(err, "Warning: --allow-remote is on. If a model server is not on this machine, your documents and questions are sent to it.");
}

async function cmdIndex(args, opts, s, io) {
  if (args.length === 0) throw new UsageError('Give at least one folder or file: local-docs-ai index <folder>');
  const previous = opts.rebuild ? null : await loadIndex(s.indexDir).catch(() => null);
  let embedding = null;
  if (s.embedModel && !opts["no-embed"]) {
    embedding = { provider: s.embedOverride.provider ?? "ollama", url: s.embedOverride.url ?? null, model: s.embedModel };
  } else if (!opts["no-embed"] && previous?.embedding) {
    embedding = { ...previous.embedding, ...(s.embedOverride.provider ? { provider: s.embedOverride.provider } : {}), ...(s.embedOverride.url ? { url: s.embedOverride.url } : {}) };
  }
  const { index, report } = await buildIndex(args, {
    previous,
    embedding,
    apiKey: s.apiKey,
    policy: s.policy,
    chunkChars: s.chunkChars,
    pdftotext: s.pdftotext,
    onProgress: s.json ? undefined : (name) => print(io.err, `reading ${safeText(name)}`),
  });
  await saveIndex(index, s.indexDir);
  if (s.json) return print(io.out, JSON.stringify({ index: indexPath(s.indexDir), files: index.files.length, passages: index.chunks.length, embedding: index.embedding?.model ?? null, ...report }, null, 2));
  const lines = [
    `Indexed ${plural(index.files.length, "file")} into ${plural(index.chunks.length, "passage")}${index.embedding ? ` with embeddings (${index.embedding.model})` : " (word search only)"}.`,
    `New: ${report.added.length}, changed: ${report.updated.length}, unchanged: ${report.reused.length}, removed: ${report.removed.length}, skipped: ${report.skipped.length}.`,
  ];
  for (const sk of report.skipped) lines.push(`  skipped ${safeText(sk.display)}: ${sk.reason}`);
  lines.push(`Index: ${indexPath(s.indexDir)}`);
  print(io.out, lines.join("\n"));
}

async function requireIndex(s) {
  const index = await loadIndex(s.indexDir);
  if (!index) throw new Error(`No index in ${s.indexDir}. Run "local-docs-ai index <folder>" first.`);
  return index;
}

async function cmdSearch(args, opts, s, io) {
  const query = args.join(" ").trim();
  if (!query) throw new UsageError('Give the words to search for: local-docs-ai search "<words>"');
  const index = await requireIndex(s);
  const lang = detectLanguage(query);
  const { hits, usedEmbeddings, embeddingError } = await search(index, query, { topK: s.topK, minSimilarity: s.minSimilarity, embedding: s.embedOverride, apiKey: s.apiKey, policy: s.policy, useEmbeddings: s.useEmbeddings });
  warnEmbedding(embeddingError, io.err);
  if (s.json) {
    print(io.out, JSON.stringify({ usedEmbeddings, hits: hits.map((h) => ({ file: index.files[h.chunk.file].display, location: formatLocation(h.chunk, lang), score: Number(h.score.toFixed(4)), matchedTerms: h.matched, similarity: h.similarity === null ? null : Number(h.similarity.toFixed(4)), text: safeText(h.chunk.text) })) }, null, 2));
    return hits.length ? EXIT.ok : EXIT.notFound;
  }
  if (hits.length === 0) {
    print(io.out, MESSAGES[lang].notFound);
    return EXIT.notFound;
  }
  const lines = [];
  hits.forEach((h, i) => {
    const loc = formatLocation(h.chunk, lang);
    lines.push(`${i + 1}. ${safeText(index.files[h.chunk.file].display)}${loc ? `, ${loc}` : ""}`);
    lines.push(`   ${clip(safeText(h.chunk.text), 240)}`);
  });
  print(io.out, lines.join("\n"));
  return EXIT.ok;
}

export function formatAnswer(result) {
  const m = MESSAGES[result.language] ?? MESSAGES.en;
  const lines = [];
  if (result.status !== "answered") {
    lines.push(result.message);
  } else {
    lines.push(`${m.answer}:`, result.answer, "", `${m.sources}:`);
    for (const c of result.citations) {
      lines.push(`[${c.id}] ${safeText(c.file)}${c.location ? `, ${c.location}` : ""}`);
      lines.push(`     "${clip(c.text, 300)}"`);
    }
  }
  if (result.omittedSentences) lines.push("", m.omitted(result.omittedSentences));
  for (const w of result.warnings ?? []) lines.push("", `${m.warning} [${w.id}] ${safeText(w.file)}: ${w.message}`);
  return lines.join("\n");
}

function askOptions(s) {
  return { topK: s.topK, minSimilarity: s.minSimilarity, embedding: s.embedOverride, apiKey: s.apiKey, policy: s.policy, chat: s.chat, useEmbeddings: s.useEmbeddings };
}

function warnEmbedding(error, err) {
  if (error) print(err, `local-docs-ai: warning: the embedding server did not answer (${safeText(error)}). Using word search only.`);
}

async function cmdAsk(args, opts, s, io) {
  const question = args.join(" ").trim();
  if (!question) throw new UsageError('Give a question: local-docs-ai ask "<question>"');
  if (!s.chat.model) throw new UsageError("No chat model. Pass --chat-model <name> or set LOCAL_DOCS_AI_CHAT_MODEL.");
  const index = await requireIndex(s);
  const result = await ask(index, question, askOptions(s));
  warnEmbedding(result.embeddingError, io.err);
  print(io.out, s.json ? JSON.stringify(result, null, 2) : formatAnswer(result));
  if (result.status === "empty_index") return EXIT.error;
  return result.status === "answered" ? EXIT.ok : EXIT.notFound;
}

async function cmdList(args, opts, s, io) {
  const index = await requireIndex(s);
  const counts = new Map();
  for (const c of index.chunks) counts.set(c.file, (counts.get(c.file) ?? 0) + 1);
  if (s.json) {
    print(io.out, JSON.stringify({ updated: index.updated, embedding: index.embedding?.model ?? null, files: index.files.map((f, i) => ({ file: f.display, type: f.type, passages: counts.get(i) ?? 0 })), skipped: index.skipped ?? [] }, null, 2));
    return;
  }
  const lines = [`${plural(index.files.length, "file")}, ${plural(index.chunks.length, "passage")}, updated ${index.updated}${index.embedding ? `, embeddings: ${index.embedding.model}` : ""}`];
  index.files.forEach((f, i) => lines.push(`  ${safeText(f.display)} (${f.type}, ${plural(counts.get(i) ?? 0, "passage")})`));
  for (const sk of index.skipped ?? []) lines.push(`  skipped ${safeText(sk.display)}: ${sk.reason}`);
  print(io.out, lines.join("\n"));
}

async function checkServer(label, cfg, s) {
  try {
    const { kind } = await verifyUrl(cfg.url, s.policy);
    const where = { loopback: "this machine", lan: "local network", remote: "NOT LOCAL" }[kind] ?? kind;
    const models = await listModels({ provider: cfg.provider, url: cfg.url, apiKey: s.apiKey, policy: s.policy });
    const has = cfg.model ? models.some((m) => m === cfg.model || m === `${cfg.model}:latest`) : null;
    return { label, ok: has !== false, line: `${label}: ${cfg.url} (${where}), ${plural(models.length, "model")}${cfg.model ? `, ${cfg.model} ${has ? "found" : "NOT found"}` : ""}` };
  } catch (e) {
    return { label, ok: false, line: `${label}: ${e.message}` };
  }
}

async function cmdCheck(args, opts, s, io) {
  const lines = [];
  let ok = true;
  const index = await loadIndex(s.indexDir).catch((e) => ({ error: e.message }));
  if (!index) lines.push(`index: none yet in ${s.indexDir}`);
  else if (index.error) {
    ok = false;
    lines.push(`index: ${index.error}`);
  } else lines.push(`index: ${plural(index.files.length, "file")}, ${plural(index.chunks.length, "passage")}${index.embedding ? `, embeddings ${index.embedding.model}` : ""}`);
  const chat = await checkServer("chat", s.chat, s);
  lines.push(chat.line);
  ok &&= chat.ok;
  const embedding = index && !index.error ? index.embedding : null;
  if (embedding || s.embedModel) {
    const cfg = { provider: s.embedOverride.provider ?? embedding?.provider ?? "ollama", url: s.embedOverride.url ?? embedding?.url ?? DEFAULT_URLS[s.embedOverride.provider ?? embedding?.provider ?? "ollama"], model: s.embedModel ?? embedding?.model };
    const r = await checkServer("embeddings", cfg, s);
    lines.push(r.line);
    ok &&= r.ok;
  }
  print(io.out, lines.join("\n"));
  return ok ? EXIT.ok : EXIT.error;
}

async function cmdServe(args, opts, s, io, env) {
  const host = opts.host ?? "127.0.0.1";
  const port = number(opts, "port", { min: 0, max: 65_535 }) ?? DEFAULT_PORT;
  const token = opts.token ?? env.LOCAL_DOCS_AI_TOKEN ?? null;
  if (!s.chat.model) throw new UsageError("No chat model. Pass --chat-model <name> or set LOCAL_DOCS_AI_CHAT_MODEL.");
  checkUrl(s.chat.url, s.policy);
  let publicOrigins;
  try {
    publicOrigins = checkPublicOrigins(opts["public-origin"] ?? []);
  } catch (e) {
    throw new UsageError(e.message);
  }
  const server = createApp({ indexDir: s.indexDir, host, token, publicOrigins, askOptions: askOptions(s), onError: (e) => print(io.err, `error: ${e.message}`) });
  server.listen(port, host);
  await once(server, "listening");
  const address = server.address();
  const shown = address.family === "IPv6" ? `[${address.address}]` : address.address;
  print(io.out, `local-docs-ai is running on http://${shown}:${address.port} (press Ctrl+C to stop)`);
  io.onServer?.(server);
  return new Promise(() => {});
}

const COMMANDS = { index: cmdIndex, ask: cmdAsk, search: cmdSearch, list: cmdList, check: cmdCheck, serve: cmdServe };

export async function main(argv, io = { out: process.stdout, err: process.stderr }, env = process.env) {
  try {
    const { opts, args } = parseArgs(argv);
    if (opts.version) {
      print(io.out, VERSION);
      return EXIT.ok;
    }
    const [command, ...rest] = args;
    if (opts.help || !command) {
      print(command || opts.help ? io.out : io.err, HELP);
      return opts.help ? EXIT.ok : EXIT.usage;
    }
    const fn = COMMANDS[command];
    if (!fn) throw new UsageError(`Unknown command "${command}". Run local-docs-ai --help`);
    const s = settings(opts, env);
    warnRemote(s, io.err);
    return (await fn(rest, opts, s, io, env)) ?? EXIT.ok;
  } catch (e) {
    if (e instanceof UsageError) {
      print(io.err, `local-docs-ai: ${e.message}`);
      return EXIT.usage;
    }
    print(io.err, `local-docs-ai: ${e instanceof LocalOnlyError ? "refused: " : ""}${safeText(e.message)}`);
    return EXIT.error;
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}
if (isMain()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
