// Build, save and load the index: one JSON file with the files, their passages, their search
// terms and (optionally) their embeddings. Unchanged files are reused when re-indexing.

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, writeFile, lstat } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { chunkParagraphs, DEFAULT_CHUNK_CHARS } from "./chunk.js";
import { extractFile, SkipError, typeOf } from "./extract.js";
import { embed, prefixesFor } from "./models.js";
import { terms } from "./text.js";

export const FORMAT = "local-docs-ai/1";
export const INDEX_FILE = "index.json";
export const DEFAULT_INDEX_DIR = ".local-docs-ai";
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_FILES = 20_000;

// Files that often hold passwords or keys. They are never read, even if asked. Checked on the
// lower-case name: some prefixes match with anything after them ("passwords2025.csv",
// "Credentials (1).txt"), and some words match anywhere as a whole word ("my_passwords.md",
// "aws-credentials.csv", "api_keys.txt", "secret notes.docx").
const SECRET_NAMES = [
  /^\.env(\..*)?$/,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg|ovpn)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/,
  /^(credential|secret|password|passwd|passphrase)/,
  /(^|[^a-z])(passwords?|passwd|passphrases?|credentials?|secrets?|api[ ._-]?keys?|private[ ._-]?keys?|access[ ._-]?keys?|tokens?)([^a-z]|$)/,
  /^\.?(npmrc|pypirc|netrc|htpasswd|pgpass)$/,
  /(كلمات|كلمة) (السر|المرور)|كلمات_?السر|كلمة_?السر/,
];
const SKIP_DIRS = new Set(["node_modules", "__pycache__", "$RECYCLE.BIN", "System Volume Information"]);

export function isSecretName(name) {
  const lower = String(name).toLowerCase();
  return SECRET_NAMES.some((re) => re.test(lower));
}

const toPosix = (p) => p.split(sep).join("/");

/**
 * Find the files to index under the given paths. Hidden files and folders, symlinks,
 * secret-looking files and unsupported types are skipped and reported.
 */
export async function collectFiles(paths, { maxFiles = MAX_FILES } = {}) {
  const files = [];
  const skipped = [];
  const seen = new Set();
  const multi = paths.length > 1;

  const add = (abs, display) => {
    if (seen.has(abs)) return;
    seen.add(abs);
    if (files.length >= maxFiles) throw new Error(`More than ${maxFiles} files. Index a smaller folder.`);
    files.push({ abs, display });
  };

  const visit = async (dir, root, prefix) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      skipped.push({ display: toPosix(prefix + relative(root, dir)) || ".", reason: `cannot open folder (${e.code ?? e.message})` });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const abs = join(dir, e.name);
      const display = toPosix(prefix + relative(root, abs));
      if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
      if (e.isSymbolicLink()) {
        skipped.push({ display, reason: "symbolic link (not followed)" });
        continue;
      }
      if (e.isDirectory()) {
        await visit(abs, root, prefix);
        continue;
      }
      if (!e.isFile()) continue;
      if (isSecretName(e.name)) {
        skipped.push({ display, reason: "looks like a secret file (never read)" });
        continue;
      }
      if (!typeOf(e.name)) continue;
      add(abs, display);
    }
  };

  for (const p of paths) {
    const abs = resolve(p);
    let info;
    try {
      info = await lstat(abs);
    } catch {
      throw new Error(`Not found: ${p}`);
    }
    if (info.isSymbolicLink()) throw new Error(`${p} is a symbolic link. Give the real folder.`);
    if (info.isDirectory()) {
      await visit(abs, abs, multi ? `${basename(abs)}/` : "");
    } else if (info.isFile()) {
      const name = basename(abs);
      if (isSecretName(name)) skipped.push({ display: name, reason: "looks like a secret file (never read)" });
      else if (!typeOf(name)) skipped.push({ display: name, reason: "file type not supported" });
      else add(abs, name);
    }
  }
  return { files, skipped };
}

async function sha256File(path) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

export function encodeVector(v) {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64");
}

export function decodeVector(s) {
  const buf = Buffer.from(s, "base64");
  const copy = new Uint8Array(buf.length);
  copy.set(buf);
  return new Float32Array(copy.buffer);
}

/** The index folder's JSON file path. */
export function indexPath(dir = DEFAULT_INDEX_DIR) {
  return join(resolve(dir), INDEX_FILE);
}

/** Load an index, or null when there is none yet. */
export async function loadIndex(dir = DEFAULT_INDEX_DIR) {
  let text;
  try {
    text = await readFile(indexPath(dir), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`The index file ${indexPath(dir)} is damaged. Run "local-docs-ai index" again.`);
  }
  if (data.format !== FORMAT) throw new Error(`The index file ${indexPath(dir)} has an unknown format. Run "local-docs-ai index" again.`);
  return data;
}

/** Save the index: written to a temporary file first, then renamed, so a crash never leaves half a file. */
export async function saveIndex(index, dir = DEFAULT_INDEX_DIR) {
  const folder = resolve(dir);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  // The index holds the text of your documents: keep it out of git by accident.
  // Created only when missing ("wx"): a .gitignore the user already has is never changed.
  await writeFile(join(folder, ".gitignore"), "*\n", { encoding: "utf8", flag: "wx" }).catch(() => {});
  const target = join(folder, INDEX_FILE);
  const tmp = `${target}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(index), { encoding: "utf8", mode: 0o600 });
  await rename(tmp, target);
}

/**
 * Build the index for the given paths. Reuses unchanged files from `previous`.
 * options.embedding: null, or { provider, url, model, apiKey } to add embeddings.
 * Returns { index, report } where report lists added, reused, removed and skipped files.
 */
export async function buildIndex(paths, { previous = null, embedding = null, apiKey, policy, chunkChars = DEFAULT_CHUNK_CHARS, pdftotext, maxFileBytes = MAX_FILE_BYTES, onProgress = () => {} } = {}) {
  const embedSettings = embedding
    ? { provider: embedding.provider ?? "ollama", url: embedding.url ?? null, model: embedding.model, prefixes: embedding.prefixes ?? prefixesFor(embedding.model), dims: null }
    : null;
  const sameEmbedding = (prev) => {
    if (!embedSettings && !prev.embedding) return true;
    if (!embedSettings || !prev.embedding) return false;
    return prev.embedding.model === embedSettings.model && prev.embedding.provider === embedSettings.provider && JSON.stringify(prev.embedding.prefixes) === JSON.stringify(embedSettings.prefixes);
  };
  const reusable = previous && previous.chunkChars === chunkChars && sameEmbedding(previous);
  const oldByAbs = new Map();
  if (reusable) {
    const byFile = previous.files.map(() => []);
    for (const c of previous.chunks) byFile[c.file]?.push(c);
    previous.files.forEach((f, i) => oldByAbs.set(f.abs, { file: f, chunks: byFile[i] }));
  }

  const { files: found, skipped } = await collectFiles(paths);
  const files = [];
  const chunks = [];
  const report = { added: [], updated: [], reused: [], removed: [], skipped: [...skipped] };
  const toEmbed = [];

  for (const f of found) {
    let info;
    try {
      info = await stat(f.abs);
    } catch (e) {
      report.skipped.push({ display: f.display, reason: `cannot read (${e.code ?? e.message})` });
      continue;
    }
    if (info.size > maxFileBytes) {
      report.skipped.push({ display: f.display, reason: `larger than ${Math.round(maxFileBytes / 1024 / 1024)} MB` });
      continue;
    }
    const old = oldByAbs.get(f.abs);
    let hash = null;
    if (old && old.file.size === info.size && old.file.mtimeMs === info.mtimeMs) hash = old.file.sha256;
    else {
      try {
        hash = await sha256File(f.abs);
      } catch (e) {
        report.skipped.push({ display: f.display, reason: `cannot read (${e.code ?? e.message})` });
        continue;
      }
    }
    const fileIndex = files.length;
    if (old && old.file.sha256 === hash) {
      files.push({ ...old.file, display: f.display, size: info.size, mtimeMs: info.mtimeMs });
      for (const c of old.chunks) chunks.push({ ...c, file: fileIndex });
      report.reused.push(f.display);
      continue;
    }
    onProgress(f.display);
    let extracted;
    try {
      extracted = await extractFile(f.abs, { pdftotext });
    } catch (e) {
      if (e instanceof SkipError) {
        report.skipped.push({ display: f.display, reason: e.message });
        continue;
      }
      report.skipped.push({ display: f.display, reason: `cannot read (${e.code ?? e.message})` });
      continue;
    }
    const pieces = chunkParagraphs(extracted.paragraphs, { maxChars: chunkChars });
    if (pieces.length === 0) {
      report.skipped.push({ display: f.display, reason: "no text found" });
      continue;
    }
    files.push({ display: f.display, abs: f.abs, type: extracted.type, size: info.size, mtimeMs: info.mtimeMs, sha256: hash });
    (old ? report.updated : report.added).push(f.display);
    for (const p of pieces) {
      const chunk = { file: fileIndex, ...p, terms: terms(`${p.heading ?? ""}\n${p.text}`).join(" ") };
      chunks.push(chunk);
      if (embedSettings) toEmbed.push(chunk);
    }
  }
  const kept = new Set(files.map((f) => f.abs));
  for (const [abs, old] of oldByAbs) if (!kept.has(abs)) report.removed.push(old.file.display);
  if (previous && !reusable) for (const f of previous.files) if (!kept.has(f.abs)) report.removed.push(f.display);

  if (embedSettings) {
    const texts = toEmbed.map((c) => (c.heading && !c.text.startsWith(c.heading) ? `${c.heading}\n${c.text}` : c.text));
    const vectors = texts.length ? await embed(texts, { ...embedSettings, apiKey, policy, kind: "document" }) : [];
    vectors.forEach((v, i) => (toEmbed[i].vec = encodeVector(v)));
    const any = chunks.find((c) => c.vec);
    embedSettings.dims = any ? decodeVector(any.vec).length : (reusable ? previous.embedding?.dims : null) ?? null;
    if (chunks.some((c) => c.vec && decodeVector(c.vec).length !== embedSettings.dims)) {
      throw new Error("The embedding model returned vectors of a different size than before. Run index with --rebuild.");
    }
  }

  const index = {
    format: FORMAT,
    updated: new Date().toISOString(),
    roots: paths.map((p) => resolve(p)),
    chunkChars,
    embedding: embedSettings,
    files,
    skipped: report.skipped,
    chunks,
  };
  return { index, report };
}
