// Talk to local model servers: Ollama's own API, or any OpenAI-compatible server
// (llama.cpp llama-server, LM Studio, vLLM, Ollama's /v1). Every request goes through
// net.requestJson, which refuses servers that are not local.

import { requestJson } from "./net.js";

export const PROVIDERS = Object.freeze(["ollama", "openai"]);
export const DEFAULT_URLS = Object.freeze({ ollama: "http://127.0.0.1:11434", openai: "http://127.0.0.1:8080/v1" });

// Some embedding models are trained with a prefix on queries and documents and work worse
// without it. Checked against each model card (see SPEC.md). Models not listed get no prefix.
const PREFIXES = [
  { match: /(^|[^a-z0-9])e5([^a-z0-9]|$)/i, query: "query: ", document: "passage: " },
  { match: /nomic-embed/i, query: "search_query: ", document: "search_document: " },
  { match: /embeddinggemma/i, query: "task: search result | query: ", document: "title: none | text: " },
  { match: /qwen3-embedding/i, query: "Instruct: Given a question, retrieve passages from the user's documents that answer it\nQuery:", document: "" },
];

/** The query and document prefixes for an embedding model name. */
export function prefixesFor(model) {
  const p = PREFIXES.find((x) => x.match.test(String(model)));
  return { query: p?.query ?? "", document: p?.document ?? "" };
}

function checkProvider(provider) {
  if (!PROVIDERS.includes(provider)) throw new RangeError(`Unknown provider "${provider}". Use ${PROVIDERS.join(" or ")}.`);
}

/** Scale a vector to length 1, as a Float32Array. */
export function unit(vector) {
  const v = Float32Array.from(vector);
  let sum = 0;
  for (const x of v) sum += x * x;
  const len = Math.sqrt(sum);
  if (!(len > 0) || !Number.isFinite(len)) throw new Error("the embedding model returned an empty or invalid vector");
  for (let i = 0; i < v.length; i++) v[i] /= len;
  return v;
}

/**
 * Embed texts. `kind` is "query" or "document" and picks the prefix.
 * Returns unit-length Float32Arrays in the same order.
 */
export async function embed(texts, { provider = "ollama", url, model, apiKey, policy, timeoutMs = 300_000, kind = "document", prefixes, batchSize = 16 } = {}) {
  checkProvider(provider);
  if (!model) throw new TypeError("No embedding model given");
  const base = url ?? DEFAULT_URLS[provider];
  const prefix = (prefixes ?? prefixesFor(model))[kind] ?? "";
  const out = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const input = texts.slice(i, i + batchSize).map((t) => prefix + t);
    let vectors;
    if (provider === "ollama") {
      const data = await requestJson(base, "/api/embed", { body: { model, input, truncate: true }, apiKey, timeoutMs, policy });
      vectors = data.embeddings;
    } else {
      const data = await requestJson(base, "/embeddings", { body: { model, input }, apiKey, timeoutMs, policy });
      vectors = Array.isArray(data.data) ? [...data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding) : undefined;
    }
    if (!Array.isArray(vectors) || vectors.length !== input.length || !vectors.every(Array.isArray)) {
      throw new Error(`The embedding server returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${input.length} texts`);
    }
    out.push(...vectors.map(unit));
  }
  const dims = out[0]?.length;
  if (out.some((v) => v.length !== dims)) throw new Error("The embedding server returned vectors of different sizes");
  return out;
}

/** Remove the hidden reasoning that some models put before the answer. */
export function stripThinking(text) {
  return String(text ?? "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^[\s\S]*?<\/think>/i, "")
    .trim();
}

/** Send a chat and return the answer text. Temperature 0, no streaming, no tools. */
export async function chat(messages, { provider = "ollama", url, model, apiKey, policy, timeoutMs = 300_000, maxTokens = 1024 } = {}) {
  checkProvider(provider);
  if (!model) throw new TypeError("No chat model given. Pass --chat-model or set LOCAL_DOCS_AI_CHAT_MODEL.");
  const base = url ?? DEFAULT_URLS[provider];
  if (provider === "ollama") {
    const data = await requestJson(base, "/api/chat", {
      body: { model, messages, stream: false, options: { temperature: 0, seed: 42, num_predict: maxTokens } },
      apiKey,
      timeoutMs,
      policy,
    });
    if (data.error) throw new Error(`The chat server reported an error: ${String(data.error).slice(0, 200)}`);
    return stripThinking(data.message?.content);
  }
  const data = await requestJson(base, "/chat/completions", {
    body: { model, messages, stream: false, temperature: 0, seed: 42, max_tokens: maxTokens },
    apiKey,
    timeoutMs,
    policy,
  });
  return stripThinking(data.choices?.[0]?.message?.content);
}

/** List model names, to check that a server answers. */
export async function listModels({ provider = "ollama", url, apiKey, policy, timeoutMs = 10_000 } = {}) {
  checkProvider(provider);
  const base = url ?? DEFAULT_URLS[provider];
  if (provider === "ollama") {
    const data = await requestJson(base, "/api/tags", { method: "GET", apiKey, timeoutMs, policy });
    return (data.models ?? []).map((m) => m.name ?? m.model).filter(Boolean);
  }
  const data = await requestJson(base, "/models", { method: "GET", apiKey, timeoutMs, policy });
  return (data.data ?? []).map((m) => m.id).filter(Boolean);
}
