// Text helpers: language detection, search terms for Arabic and English, safe output.

import { searchKey } from "./vendor/arabic-kit/text.js";

const ARABIC_LETTER = /[ء-يٱ-ۓۺ-ۿ]/g;
const LATIN_LETTER = /[A-Za-zÀ-ɏ]/g;
const ARABIC_WORD = /[ء-ي]/;

/** "ar" when a text has at least as many Arabic letters as Latin ones (and at least one), otherwise "en". */
export function detectLanguage(text) {
  const ar = (String(text).match(ARABIC_LETTER) ?? []).length;
  const en = (String(text).match(LATIN_LETTER) ?? []).length;
  return ar > 0 && ar >= en ? "ar" : "en";
}

// Function words that say nothing about the topic. Written in normal spelling and normalized
// with searchKey below, so they match normalized text.
const ARABIC_STOPWORDS = `
في من إلى الى على عن مع هذا هذه ذلك تلك هؤلاء التي الذي الذين اللذان اللتان ما ماذا هل كم كيف متى أين اين لماذا
هو هي هم هن أنا انا نحن أنت انت أنتم انتم كان كانت يكون تكون كانوا أن إن ان او أو ثم قد لا لم لن ليس ليست كل بعد قبل بين
عند حتى أي اي أيضا ايضا إذا اذا لكن بل غير مثل منذ خلال حول عليه عليها فيه فيها منه منها به بها له لها لهم كما وقد وهو وهي
ما هو ما هي يا هناك هنا ذا ذو التى الذى
`;
const ENGLISH_STOPWORDS = `
a an the of to in on for is are was were be been being by with and or not no what which who whom whose when where how why
does do did done this that these those from at as about into than then there here it its i me my mine you your yours we us
our ours he him his she her they them their can could should would will shall may might must has have had having so if
any all some such please tell give show say said
`;

const STOPWORDS = new Set(
  [...ARABIC_STOPWORDS.split(/\s+/), ...ENGLISH_STOPWORDS.split(/\s+/)].filter(Boolean).map((w) => searchKey(w)),
);

// Light stemming for Arabic, after Larkey's light10: strip "و", then the definite article
// (with a joined preposition), then a short list of suffixes. No roots, no patterns.
// The input is already normalized: alef forms are "ا", "ة" is "ه", "ى" is "ي".
const ARTICLES = ["وال", "بال", "كال", "فال", "لل", "ال"];
const SUFFIXES = ["ها", "ان", "ات", "ون", "ين", "يه", "ه", "ي"];

export function stemArabic(word) {
  let w = word;
  if (w.length > 3 && w.startsWith("و")) w = w.slice(1);
  for (const p of ARTICLES) {
    if (w.startsWith(p) && w.length - p.length >= 2) {
      w = w.slice(p.length);
      break;
    }
  }
  for (const s of SUFFIXES) {
    if (w.length - s.length >= 2 && w.endsWith(s)) w = w.slice(0, -s.length);
  }
  return w;
}

/** A very small English stemmer: plurals and possessives only, so "laptops" finds "laptop". */
export function stemEnglish(word) {
  let w = word.replace(/'s$/, "");
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 4 && /(ss|x|z|ch|sh)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
  return w;
}

/** Search terms of a text: normalized, stop words removed, lightly stemmed. Numbers are kept. */
export function terms(text) {
  const out = [];
  // arabic-kit takes text only; a missing value has no terms.
  for (const raw of searchKey(String(text ?? "")).match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (STOPWORDS.has(raw)) continue;
    if (/^\p{N}+$/u.test(raw)) {
      out.push(raw);
      continue;
    }
    if (raw.length < 2) continue;
    const stem = ARABIC_WORD.test(raw) ? stemArabic(raw) : stemEnglish(raw);
    if (stem.length >= 2 && !STOPWORDS.has(stem)) out.push(stem);
  }
  return out;
}

// Control characters (except tab and newline), ANSI escapes and bidi overrides that could
// change how a terminal or page shows text. Text from documents and models passes through this.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)?|\x1b[@-_]/g;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202A-\u202E\u2066-\u2069]/g;

/** Text that is safe to print: no terminal escapes, no control characters, no bidi overrides. */
export function safeText(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n").replace(ANSI, "").replace(CONTROLS, "");
}

/** Shorten a text to `max` characters on a word boundary, with "…" when cut. */
export function clip(text, max) {
  const s = String(text).replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.6 ? cut.slice(0, space) : cut) + "…";
}
