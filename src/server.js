// A small web page and JSON API for asking questions from a browser, on this machine or,
// with a token, from the office network. One question is answered at a time.

import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { stat } from "node:fs/promises";
import { ask } from "./answer.js";
import { search } from "./search.js";
import { indexPath, loadIndex } from "./index-store.js";
import { classifyAddress } from "./net.js";
import { detectLanguage, safeText } from "./text.js";
import { formatLocation } from "./answer.js";
import { PAGE_HTML, PAGE_SCRIPT, PAGE_STYLE } from "./page.js";

export const DEFAULT_PORT = 8765;
const MAX_BODY = 64 * 1024;
const MAX_QUESTION = 2000;
export const MIN_TOKEN_LENGTH = 16;

const sha256 = (s) => createHash("sha256").update(s).digest();
const b64hash = (s) => createHash("sha256").update(s).digest("base64");

function isLoopbackHost(host) {
  const h = String(host).replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost") return true;
  try {
    return classifyAddress(h) === "loopback";
  } catch {
    return false;
  }
}

/** Refuse a server that is reachable from other machines without a token. */
export function checkBinding(host, token) {
  if (isLoopbackHost(host)) return;
  if (!token) throw new Error(`Listening on ${host} makes the page reachable from other machines. Add --token <secret> (at least ${MIN_TOKEN_LENGTH} characters).`);
  if (token.length < MIN_TOKEN_LENGTH) throw new Error(`The token must have at least ${MIN_TOKEN_LENGTH} characters.`);
}

/**
 * Check the addresses given with --public-origin: "https://name[:port]" or "http://name[:port]", nothing more.
 * Returns the origins in lower case, as a browser sends them.
 */
export function checkPublicOrigins(list = []) {
  return list.map((value) => {
    let u;
    try {
      u = new URL(value);
    } catch {
      u = null;
    }
    const plain = u && (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && (u.pathname === "/" || u.pathname === "") && !u.search && !u.hash;
    if (!plain || !/^https?:\/\/[^/?#]+\/?$/i.test(value)) throw new Error(`--public-origin must be an address such as https://docs.example.org (scheme and host, no path), not ${JSON.stringify(value)}`);
    return u.origin.toLowerCase();
  });
}

const lower = (s) => String(s ?? "").toLowerCase();

/**
 * Create the server (not yet listening).
 * options: { indexDir, host, token, publicOrigins, askOptions, onError }
 * publicOrigins: the addresses a reverse proxy serves the page at, such as "https://docs.example.org".
 */
export function createApp({ indexDir, host = "127.0.0.1", token = null, publicOrigins = [], askOptions = {}, onError = () => {} } = {}) {
  checkBinding(host, token);
  const tokenHash = token ? sha256(token) : null;
  const loopbackOnly = isLoopbackHost(host);
  const allowedOrigins = new Set(checkPublicOrigins(publicOrigins));
  const publicHosts = new Set([...allowedOrigins].map((o) => new URL(o).host));

  // The page's own origin: the same host and port as the Host header, over http or over https
  // (TLS can end at a reverse proxy that keeps Host), or one of the --public-origin addresses.
  function originAllowed(origin, hostHeader) {
    const o = lower(origin);
    if (allowedOrigins.has(o)) return true;
    const m = o.match(/^(https?):\/\/([^/?#]+)$/);
    return Boolean(m) && m[2] === lower(hostHeader);
  }
  const csp = [
    "default-src 'none'",
    `script-src 'sha256-${b64hash(PAGE_SCRIPT)}'`,
    `style-src 'sha256-${b64hash(PAGE_STYLE)}'`,
    "connect-src 'self'",
    "img-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");

  let cached = { mtimeMs: -1, index: null };
  async function currentIndex() {
    let mtimeMs = 0;
    try {
      mtimeMs = (await stat(indexPath(indexDir))).mtimeMs;
    } catch {
      return null;
    }
    if (mtimeMs !== cached.mtimeMs) cached = { mtimeMs, index: await loadIndex(indexDir) };
    return cached.index;
  }

  let queue = Promise.resolve();
  const serial = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };

  const send = (res, status, body, type = "application/json; charset=utf-8") => {
    const data = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": csp,
      "cross-origin-resource-policy": "same-origin",
    });
    res.end(data);
  };

  function authorized(req) {
    if (!tokenHash) return true;
    const header = String(req.headers.authorization ?? "");
    const m = header.match(/^Bearer\s+(.+)$/i);
    if (!m) return false;
    return timingSafeEqual(sha256(m[1].trim()), tokenHash);
  }

  async function readJson(req) {
    const type = String(req.headers["content-type"] ?? "");
    if (!/^application\/json\b/i.test(type)) throw Object.assign(new Error("Send JSON (content-type: application/json)."), { status: 415 });
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) throw Object.assign(new Error("Request too large."), { status: 413 });
      chunks.push(c);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw Object.assign(new Error("Not valid JSON."), { status: 400 });
    }
  }

  function textField(body, name) {
    const v = body?.[name];
    if (typeof v !== "string" || !v.trim()) throw Object.assign(new Error(`Missing "${name}".`), { status: 400 });
    if (v.length > MAX_QUESTION) throw Object.assign(new Error(`"${name}" is longer than ${MAX_QUESTION} characters.`), { status: 400 });
    return v.trim();
  }

  const server = createServer(async (req, res) => {
    try {
      // A page on another site must not reach this server through DNS rebinding.
      const hostHeader = String(req.headers.host ?? "").replace(/:\d+$/, "");
      if (loopbackOnly && !isLoopbackHost(hostHeader) && !publicHosts.has(lower(req.headers.host))) return send(res, 403, { error: "Forbidden host." });
      const url = new URL(req.url ?? "/", "http://local");
      if (req.method === "GET" && url.pathname === "/") return send(res, 200, PAGE_HTML, "text/html; charset=utf-8");
      if (!url.pathname.startsWith("/api/")) return send(res, 404, { error: "Not found." });
      // A browser sends Origin on cross-site requests: only this page's own origin may call the API.
      const origin = req.headers.origin;
      if (origin !== undefined && !originAllowed(origin, req.headers.host)) {
        return send(res, 403, { error: "Forbidden origin." });
      }
      if (!authorized(req)) return send(res, 401, { error: "Missing or wrong token." });
      if (req.method === "GET" && url.pathname === "/api/status") {
        const index = await currentIndex();
        return send(res, 200, { files: index?.files.length ?? 0, passages: index?.chunks.length ?? 0, embeddings: Boolean(index?.embedding), updated: index?.updated ?? null, tokenRequired: Boolean(tokenHash) });
      }
      if (req.method !== "POST") return send(res, 405, { error: "Method not allowed." });
      if (url.pathname === "/api/ask") {
        const question = textField(await readJson(req), "question");
        const result = await serial(async () => ask(await currentIndex(), question, askOptions));
        return send(res, 200, result);
      }
      if (url.pathname === "/api/search") {
        const query = textField(await readJson(req), "query");
        const index = await currentIndex();
        const { hits } = await serial(() => search(index, query, { ...askOptions, apiKey: askOptions.embedApiKey ?? askOptions.apiKey }));
        return send(res, 200, {
          hits: hits.map((h) => ({ file: index.files[h.chunk.file].display, location: formatLocation(h.chunk, detectLanguage(query)), text: safeText(h.chunk.text), score: h.score })),
        });
      }
      return send(res, 404, { error: "Not found." });
    } catch (e) {
      const status = e.status ?? 500;
      if (status === 500) onError(e);
      // Errors from the model server are shown; they name only the local server address.
      send(res, status, { error: status === 500 ? safeText(e.message) : e.message });
    }
  });
  return server;
}
