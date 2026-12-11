// Read documents into paragraphs. Each paragraph keeps where it came from (page, lines,
// Word paragraph number, nearest heading), so answers can cite the exact place.

import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { extname } from "node:path";
import { listEntries, readEntry, ZipError } from "./zip.js";
import { safeText } from "./text.js";

export const TYPES = Object.freeze({
  ".txt": "text",
  ".text": "text",
  ".md": "markdown",
  ".markdown": "markdown",
  ".csv": "lines",
  ".tsv": "lines",
  ".html": "html",
  ".htm": "html",
  ".docx": "docx",
  ".pdf": "pdf",
});

export const LIMITS = Object.freeze({
  docxPartBytes: 64 * 1024 * 1024,
  pdfTextBytes: 64 * 1024 * 1024,
  pdfTimeoutMs: 120_000,
});

/** A file that cannot be read for a reason the user can act on. */
export class SkipError extends Error {
  constructor(message) {
    super(message);
    this.name = "SkipError";
  }
}

export function typeOf(path) {
  return TYPES[extname(path).toLowerCase()] ?? null;
}

/** Decode text bytes: UTF-8 (with or without BOM), UTF-16 with BOM, or Windows-1256 (old Arabic files) when most non-ASCII bytes are not valid UTF-8. */
export function decodeText(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return new TextDecoder("utf-8").decode(buf.subarray(3));
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf.subarray(2));
  // A real UTF-8 file with a few damaged bytes stays UTF-8. Only when invalid sequences
  // outnumber the valid non-ASCII characters is the file read as Windows-1256.
  const text = new TextDecoder("utf-8").decode(buf);
  let bad = 0;
  let good = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0xfffd) bad++;
    else if (c > 0x7f && !(c >= 0xdc00 && c <= 0xdfff)) good++;
  }
  return bad > good ? new TextDecoder("windows-1256").decode(buf) : text;
}

/** Split plain text into paragraphs at blank lines, with 1-based line numbers. */
export function paragraphsFromText(text, extra = {}) {
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let start = -1;
  const flush = (end) => {
    if (start < 0) return;
    const body = lines.slice(start, end).join("\n").trim();
    if (body) out.push({ text: body, lineStart: start + 1, lineEnd: end, ...extra });
    start = -1;
  };
  lines.forEach((line, i) => {
    if (line.trim() === "") flush(i);
    else if (start < 0) start = i;
  });
  flush(lines.length);
  return out;
}

/** One paragraph per non-empty line (CSV and TSV rows). */
export function paragraphsFromLines(text) {
  return String(text)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line, i) => ({ text: line.trim(), lineStart: i + 1, lineEnd: i + 1 }))
    .filter((p) => p.text);
}

// "Title ##" -> "Title". Written as a loop: a regex here can take quadratic time on long lines.
function headingTitle(raw) {
  const t = raw.trim();
  let k = t.length;
  while (k > 0 && t[k - 1] === "#") k--;
  if (k === 0) return "";
  if (k < t.length && (t[k - 1] === " " || t[k - 1] === "\t")) return t.slice(0, k).trim();
  return t;
}

/** Markdown: paragraphs with line numbers; "#" headings become the heading of what follows. */
export function paragraphsFromMarkdown(text) {
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let heading = null;
  let start = -1;
  let fence = null;
  const flush = (end) => {
    if (start < 0) return;
    const body = lines.slice(start, end).join("\n").trim();
    if (body) out.push({ text: body, lineStart: start + 1, lineEnd: end, heading });
    start = -1;
  };
  lines.forEach((line, i) => {
    const f = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      return;
    }
    if (f) {
      fence = f[1];
      if (start < 0) start = i;
      return;
    }
    const h = /^ {0,3}#{1,6}[ \t]+(.*)$/.exec(line);
    const title = h ? headingTitle(h[1]) : "";
    if (h && title) {
      flush(i);
      heading = title;
      out.push({ text: heading, lineStart: i + 1, lineEnd: i + 1, heading, isHeading: true });
      return;
    }
    if (line.trim() === "") flush(i);
    else if (start < 0) start = i;
  });
  flush(lines.length);
  return out;
}

const NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", shy: "", rlm: "", lrm: "", zwnj: "\u200C", zwj: "\u200D" };

export function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]{1,8}|#\d{1,8}|[a-z]{1,32});/gi, (m, e) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
    }
    const v = NAMED_ENTITIES[e.toLowerCase()];
    return v === undefined ? m : v;
  });
}

/**
 * Walk the tags of HTML or XML in one pass, in time linear in the input. Calls
 * onText(text) for text between tags and onTag(name, raw, end) for each tag, where name is
 * lower case with a leading "/" for closing tags, raw is the text inside < >, and end is the
 * index after ">". onTag may return a new position to skip to (for example past </script>).
 * A "<" that does not start a tag is text. An unclosed comment ends the input.
 */
export function scanTags(input, onText, onTag) {
  const s = String(input);
  let i = 0;
  let nextGt = -2; // position of the next ">" at or after the current point; -1 when none is left
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt < 0) {
      onText(s.slice(i));
      break;
    }
    if (lt > i) onText(s.slice(i, lt));
    if (s.startsWith("<!--", lt)) {
      const close = s.indexOf("-->", lt + 4);
      if (close < 0) break;
      i = close + 3;
      continue;
    }
    if (nextGt !== -1 && nextGt < lt + 1) nextGt = s.indexOf(">", lt + 1);
    const nextLt = s.indexOf("<", lt + 1);
    if (nextGt < 0 || (nextLt >= 0 && nextLt < nextGt)) {
      // Not a tag: a lone "<" is text.
      onText("<");
      i = lt + 1;
      continue;
    }
    const raw = s.slice(lt + 1, nextGt);
    const m = /^(\/?)\s*([A-Za-z][\w:.-]*)/.exec(raw);
    const end = nextGt + 1;
    if (!m) {
      if (raw[0] !== "!" && raw[0] !== "?") onText(`<${raw}>`);
      i = end;
      continue;
    }
    const jump = onTag(m[1] + m[2].toLowerCase(), raw, end);
    i = typeof jump === "number" && jump > end ? jump : end;
  }
}

const HTML_SKIP = new Set(["script", "style", "noscript", "template", "head", "svg", "title"]);
const HTML_BLOCK = new Set(["p", "div", "section", "article", "li", "ul", "ol", "tr", "table", "blockquote", "pre", "header", "footer", "main", "nav", "aside", "dd", "dt", "dl", "figure", "figcaption", "form"]);

/** HTML: drop scripts, styles and comments, keep block structure, take headings from h1-h6. */
export function paragraphsFromHtml(html) {
  const source = String(html);
  const lower = source.toLowerCase();
  const blocks = []; // { text, heading: boolean }
  let buf = "";
  let inHeading = false;
  const flush = () => {
    if (buf.trim()) blocks.push({ text: buf, heading: inHeading });
    buf = "";
  };
  scanTags(
    source,
    (text) => {
      buf += text;
    },
    (name, raw, end) => {
      const bare = name.replace(/^\//, "");
      if (!name.startsWith("/") && HTML_SKIP.has(bare)) {
        if (raw.trimEnd().endsWith("/")) return end;
        const close = lower.indexOf(`</${bare}`, end);
        if (close < 0) return source.length; // unclosed: drop the rest
        const gt = lower.indexOf(">", close);
        return gt < 0 ? source.length : gt + 1;
      }
      if (/^h[1-6]$/.test(bare)) {
        flush();
        inHeading = !name.startsWith("/");
        return end;
      }
      if (bare === "br" || bare === "hr") buf += "\n";
      else if (HTML_BLOCK.has(bare)) {
        if (!inHeading) flush();
        else buf += " ";
      } else if (name === "/td" || name === "/th") buf += "\t";
      else if (inHeading) buf += " ";
      return end;
    },
  );
  flush();
  const out = [];
  let heading = null;
  for (const block of blocks) {
    const decoded = decodeEntities(block.text);
    if (block.heading) {
      heading = decoded.replace(/\s+/g, " ").trim() || heading;
      if (heading) out.push({ text: heading, heading, isHeading: true });
      continue;
    }
    for (const part of decoded.split(/\n[ \t\r\f\v]*\n/)) {
      const text = part.replace(/[ \t]+/g, " ").replace(/\n[ \t]+/g, "\n").replace(/\n{2,}/g, "\n").trim();
      if (text) out.push({ text, heading });
    }
  }
  return out;
}

const ATTR_VAL = (raw, attr) => {
  const at = raw.indexOf(`${attr}="`);
  if (at < 0) return null;
  const from = at + attr.length + 2;
  const to = raw.indexOf('"', from);
  return to < 0 ? null : raw.slice(from, to);
};

/** Word (.docx): paragraphs from word/document.xml, headings from Heading/Title styles and outline levels. */
export function paragraphsFromDocx(buf) {
  let entries;
  try {
    entries = listEntries(buf);
  } catch (e) {
    throw new SkipError(e instanceof ZipError ? `not a valid Word file (${e.message})` : "not a valid Word file");
  }
  const main = entries.find((e) => e.name === "word/document.xml") ?? entries.find((e) => /^word\/document\d*\.xml$/.test(e.name));
  if (!main) throw new SkipError("not a valid Word file (no word/document.xml)");
  let xml;
  try {
    xml = readEntry(buf, main, LIMITS.docxPartBytes).toString("utf8");
  } catch (e) {
    throw new SkipError(e instanceof ZipError ? e.message : "cannot read the Word file");
  }
  // Paragraphs can nest (a text box inside a paragraph holds its own paragraphs), so open
  // paragraphs are kept on a stack. A nested paragraph is emitted when it closes; the text of
  // the outer paragraph before and after it is kept.
  const out = [];
  const stack = [];
  let heading = null;
  let number = 0;
  let textTarget = null;
  const emit = (p) => {
    const text = p.text.trim();
    if (!text) return;
    if (/^(heading|title|berschrift|titre)/i.test(p.style) || /^[1-9]$/.test(p.style) || p.outline) {
      heading = text.replace(/\s+/g, " ");
      out.push({ text: heading, para: p.number, heading, isHeading: true });
    } else out.push({ text, para: p.number, heading });
  };
  scanTags(
    xml,
    (text) => {
      if (textTarget) textTarget.text += decodeEntities(text);
    },
    (name, raw, end) => {
      const top = stack.at(-1);
      const selfClosing = raw.trimEnd().endsWith("/");
      switch (name) {
        case "w:p":
          number++;
          if (!selfClosing) stack.push({ text: "", style: "", outline: false, number });
          break;
        case "/w:p":
          if (stack.length) emit(stack.pop());
          textTarget = null;
          break;
        case "w:t":
          textTarget = selfClosing ? null : top ?? null;
          break;
        case "/w:t":
          textTarget = null;
          break;
        case "w:tab":
          if (top) top.text += "\t";
          break;
        case "w:br":
        case "w:cr":
          if (top) top.text += "\n";
          break;
        case "w:pstyle":
          if (top) top.style = ATTR_VAL(raw, "w:val") ?? "";
          break;
        case "w:outlinelvl":
          // Levels 0-8 are heading levels; 9 means body text.
          if (top && /^[0-8]$/.test(ATTR_VAL(raw, "w:val") ?? "")) top.outline = true;
          break;
      }
      return end;
    },
  );
  for (const p of stack) emit(p); // unclosed paragraphs at the end of a damaged file
  return out;
}

function runPdftotext(command, file) {
  const [cmd, ...pre] = Array.isArray(command) ? command : [command];
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      [...pre, "-enc", "UTF-8", "-q", file, "-"],
      { encoding: "buffer", maxBuffer: LIMITS.pdfTextBytes, timeout: LIMITS.pdfTimeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          if (err.code === "ENOENT") return reject(new SkipError("PDF support needs pdftotext (Poppler). Install it, or pass --pdftotext <path>"));
          if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return reject(new SkipError("the PDF has too much text"));
          if (err.killed) return reject(new SkipError("pdftotext took too long"));
          const msg = Buffer.from(stderr ?? "").toString("utf8").trim().split("\n")[0];
          return reject(new SkipError(`pdftotext could not read it${msg ? ` (${msg.slice(0, 120)})` : ""}`));
        }
        resolve(stdout.toString("utf8"));
      },
    );
  });
}

/** PDF: text layer through pdftotext; pages are split at form feeds. No text layer means it needs OCR. */
export async function paragraphsFromPdf(file, { pdftotext = "pdftotext" } = {}) {
  const text = await runPdftotext(pdftotext, file);
  const pages = text.split("\f");
  if (pages.length > 1 && pages.at(-1).trim() === "") pages.pop();
  const out = [];
  pages.forEach((page, i) => out.push(...paragraphsFromText(page, { page: i + 1 })));
  const letters = out.reduce((n, p) => n + (p.text.match(/[\p{L}\p{N}]/gu)?.length ?? 0), 0);
  if (letters < 20) throw new SkipError("the PDF has no text layer (a scan?). It needs OCR first");
  return out;
}

/** Read a file into paragraphs. Throws SkipError for files that cannot be used. */
export async function extractFile(file, options = {}) {
  const { type, paragraphs } = await readParagraphs(file, options);
  // Text and headings from every format lose control characters, terminal escapes and bidi
  // overrides here, so nothing from a document can change how the terminal or page shows it.
  const clean = [];
  for (const p of paragraphs) {
    const text = safeText(p.text).trim();
    if (!text) continue;
    const q = { ...p, text };
    if (p.heading != null) q.heading = safeText(p.heading).replace(/\s+/g, " ").trim() || null;
    clean.push(q);
  }
  return { type, paragraphs: clean };
}

async function readParagraphs(file, options) {
  const type = typeOf(file);
  if (!type) throw new SkipError("file type not supported");
  if (type === "pdf") return { type, paragraphs: await paragraphsFromPdf(file, options) };
  const buf = await readFile(file);
  if (type === "docx") return { type, paragraphs: paragraphsFromDocx(buf) };
  const text = decodeText(buf).replace(/\u0000/g, "");
  if (type === "markdown") return { type, paragraphs: paragraphsFromMarkdown(text) };
  if (type === "html") return { type, paragraphs: paragraphsFromHtml(text) };
  if (type === "lines") return { type, paragraphs: paragraphsFromLines(text) };
  return { type, paragraphs: paragraphsFromText(text) };
}
