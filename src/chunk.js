// Cut paragraphs into passages of about `maxChars` characters, on sentence boundaries
// (Arabic and Latin punctuation). A passage never crosses a page or a heading, so its
// citation points to one place. One sentence overlaps between neighbouring passages.

export const DEFAULT_CHUNK_CHARS = 1000;

// After one of these marks, followed by space, a sentence ends. ؟ and ؛ are Arabic.
// One mark at a time (not "[.!?]+"), so a long run of dots cannot make matching quadratic.
const SENTENCE_END = /[.!?؟؛。…]["'»”)\]]*\s+|\n+/g;

/** Split a paragraph into sentence units, each with its own line range. */
export function sentences(paragraph) {
  const text = paragraph.text;
  const units = [];
  let start = 0;
  const push = (end) => {
    const raw = text.slice(start, end);
    const body = raw.trim();
    if (body) {
      const lead = raw.length - raw.trimStart().length;
      const before = (text.slice(0, start + lead).match(/\n/g) ?? []).length;
      const inside = (body.match(/\n/g) ?? []).length;
      const unit = { text: body };
      if (paragraph.lineStart) {
        unit.lineStart = paragraph.lineStart + before;
        unit.lineEnd = unit.lineStart + inside;
      }
      units.push(unit);
    }
  };
  for (const m of text.matchAll(SENTENCE_END)) {
    const end = m.index + m[0].length;
    push(end);
    start = end;
  }
  push(text.length);
  return units;
}

/** Break a unit longer than max into pieces on spaces. */
function splitLong(unit, max) {
  if (unit.text.length <= max) return [unit];
  const out = [];
  let rest = unit.text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf(" ", max);
    if (cut < max * 0.5) cut = max;
    out.push({ ...unit, text: rest.slice(0, cut).trim() });
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push({ ...unit, text: rest });
  return out;
}

function sameGroup(a, b) {
  return (a.page ?? null) === (b.page ?? null) && (a.heading ?? null) === (b.heading ?? null);
}

/**
 * Turn paragraphs into passages: { text, page?, lineStart?, lineEnd?, paraStart?, paraEnd?, heading? }.
 */
export function chunkParagraphs(paragraphs, { maxChars = DEFAULT_CHUNK_CHARS, overlap = true } = {}) {
  const chunks = [];
  let current = null;

  const close = () => {
    if (current && current.units.some((u) => !u.overlap)) chunks.push(finish(current));
    current = null;
  };
  const open = (p, carry) => {
    current = { page: p.page, heading: p.heading, units: carry ? [{ ...carry, overlap: true }] : [], size: carry ? carry.text.length : 0 };
  };

  for (const p of paragraphs) {
    if (current && !sameGroup(current, p)) close();
    const units = sentences(p).flatMap((u) => splitLong(u, maxChars)).map((u) => ({ ...u, para: p.para }));
    for (const u of units) {
      if (!current) open(p, null);
      if (current.size > 0 && current.size + 1 + u.text.length > maxChars) {
        const last = current.units.at(-1);
        close();
        const carry = overlap && last && !last.overlap && last.text.length <= maxChars / 3 ? last : null;
        open(p, carry);
      }
      current.units.push(u);
      current.size += (current.size ? 1 : 0) + u.text.length;
    }
  }
  close();
  return chunks;
}

function finish(group) {
  const units = group.units;
  // Join sentences of one line with a space and different lines with a newline.
  let text = "";
  units.forEach((u, i) => {
    if (i === 0) text = u.text;
    else {
      const prev = units[i - 1];
      const sameLine = prev.lineEnd !== undefined && u.lineStart === prev.lineEnd && prev.para === u.para;
      const samePara = prev.lineEnd === undefined && prev.para === u.para && u.para !== undefined;
      text += (sameLine || samePara ? " " : "\n") + u.text;
    }
  });
  const chunk = { text };
  if (group.page !== undefined) chunk.page = group.page;
  if (group.heading) chunk.heading = group.heading;
  const lines = units.filter((u) => u.lineStart !== undefined);
  if (lines.length) {
    chunk.lineStart = Math.min(...lines.map((u) => u.lineStart));
    chunk.lineEnd = Math.max(...lines.map((u) => u.lineEnd));
  }
  const paras = units.filter((u) => u.para !== undefined);
  if (paras.length) {
    chunk.paraStart = Math.min(...paras.map((u) => u.para));
    chunk.paraEnd = Math.max(...paras.map((u) => u.para));
  }
  return chunk;
}
