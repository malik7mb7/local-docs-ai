// Find the passages that best match a question: BM25 on normalized, lightly stemmed terms,
// and, when the index has embeddings, cosine similarity merged by reciprocal rank fusion.
// A passage must clear a relevance floor, so "nothing relevant" is a real answer.

import { embed } from "./models.js";
import { decodeVector } from "./index-store.js";
import { terms } from "./text.js";

export const DEFAULTS = Object.freeze({
  topK: 5,
  // Share of the question's distinct terms a passage must contain (rounded, at least one)
  // to count as a word match: 1 of 1-4 terms, 2 of 5-7, 3 of 8-10.
  minTermShare: 0.34,
  // Cosine similarity a passage needs to count as a meaning match (embeddings only).
  minSimilarity: 0.5,
  k1: 1.2,
  b: 0.75,
  rrfK: 60,
});

// Prepared search data is kept per index object, so a server does not rebuild it per question.
const prepared = new WeakMap();

function prepare(index) {
  let p = prepared.get(index);
  if (p) return p;
  const docs = index.chunks.map((c) => {
    const tf = new Map();
    const list = c.terms ? c.terms.split(" ") : [];
    for (const t of list) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { tf, length: list.length };
  });
  const df = new Map();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const avgLength = docs.reduce((n, d) => n + d.length, 0) / (docs.length || 1);
  const vectors = index.embedding ? index.chunks.map((c) => (c.vec ? decodeVector(c.vec) : null)) : null;
  p = { docs, df, avgLength, vectors };
  prepared.set(index, p);
  return p;
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * Search the index. Returns { hits, queryTerms, usedEmbeddings, embeddingError }.
 * When the embedding server fails, the search uses words only and embeddingError holds the reason.
 * options.useEmbeddings: false skips the embedding server.
 * Each hit: { chunk, index (chunk number), score, bm25, matched, similarity }.
 * options.embedding overrides the stored embedding settings (for example a different URL).
 */
export async function search(index, query, options = {}) {
  const o = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) };
  const empty = { hits: [], queryTerms: [], usedEmbeddings: false, embeddingError: null };
  if (!index || index.chunks.length === 0) return empty;
  const p = prepare(index);
  const queryTerms = [...new Set(terms(query))];
  const N = p.docs.length;

  // Word match: BM25 and the number of distinct question terms found.
  const lexical = [];
  if (queryTerms.length) {
    p.docs.forEach((d, i) => {
      let score = 0;
      let matched = 0;
      for (const t of queryTerms) {
        const f = d.tf.get(t);
        if (!f) continue;
        matched++;
        const n = p.df.get(t) ?? 0;
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        score += (idf * f * (o.k1 + 1)) / (f + o.k1 * (1 - o.b + (o.b * d.length) / (p.avgLength || 1)));
      }
      if (matched) lexical.push({ i, score, matched });
    });
  }
  lexical.sort((a, b) => b.score - a.score || a.i - b.i);
  const need = Math.max(1, Math.round(queryTerms.length * o.minTermShare));

  // Meaning match: cosine similarity with the question's embedding.
  let semantic = [];
  let usedEmbeddings = false;
  let embeddingError = null;
  if (p.vectors && index.embedding && options.useEmbeddings !== false) {
    const settings = { ...index.embedding, ...(options.embedding ?? {}) };
    let q = null;
    try {
      [q] = await embed([query], { ...settings, apiKey: options.apiKey, policy: options.policy, kind: "query" });
    } catch (e) {
      // Word search still works without the embedding server: fall back and say why.
      embeddingError = e.message;
    }
    if (q && index.embedding.dims && q.length !== index.embedding.dims) {
      throw new Error(`The embedding model returned ${q.length} numbers per text, but the index was built with ${index.embedding.dims}. Use the same model, or run index again.`);
    }
    if (q) {
      usedEmbeddings = true;
      semantic = p.vectors.map((v, i) => ({ i, similarity: v ? dot(v, q) : -1 })).sort((a, b) => b.similarity - a.similarity || a.i - b.i);
    }
  }

  // Merge the two rankings by reciprocal rank fusion; keep passages that clear either floor.
  const byChunk = new Map();
  const entry = (i) => {
    let e = byChunk.get(i);
    if (!e) byChunk.set(i, (e = { index: i, chunk: index.chunks[i], score: 0, bm25: 0, matched: 0, similarity: null }));
    return e;
  };
  lexical.forEach((l, rank) => {
    const e = entry(l.i);
    e.bm25 = l.score;
    e.matched = l.matched;
    e.score += 1 / (o.rrfK + rank + 1);
  });
  semantic.forEach((s, rank) => {
    if (rank >= Math.max(50, o.topK * 4)) return;
    const e = entry(s.i);
    e.similarity = s.similarity;
    e.score += 1 / (o.rrfK + rank + 1);
  });
  for (const s of semantic) if (byChunk.has(s.i)) byChunk.get(s.i).similarity = s.similarity;

  const hits = [...byChunk.values()]
    .filter((e) => e.matched >= need || (e.similarity !== null && e.similarity >= o.minSimilarity))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, o.topK);
  return { hits, queryTerms, usedEmbeddings, embeddingError };
}
