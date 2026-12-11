// Arabic text helpers: clean, normalize, compare and convert digits.

const DIACRITICS = /[\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E8\u06EA-\u06ED]/g;
const TATWEEL = /\u0640/g;
const PRESENTATION_FORMS = /[\uFB50-\uFDFF\uFE70-\uFEFF]+/g;
// Whitespace: exactly the characters of JavaScript's \s, written out so that PHP uses the same set.
export const SPACE_CHARS = "\\t\\n\\v\\f\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF";
// Invisible direction marks that Arabic apps put around numbers (ALM, LRM, RLM, embeddings, overrides, isolates).
export const BIDI_MARKS = "\\u061C\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069";
const SPACES = new RegExp(`[${SPACE_CHARS}]+`, "g");
const ARABIC_INDIC = "٠١٢٣٤٥٦٧٨٩";
const PERSIAN = "۰۱۲۳۴۵۶۷۸۹";

const DEFAULTS = {
  diacritics: true,
  tatweel: true,
  alef: true,
  yaa: true,
  taaMarbuta: false,
  hamza: false,
  persianLetters: true,
  presentationForms: true,
  digits: false,
  whitespace: true,
};

// The text functions take text. A number is written as text; undefined, null and objects
// are a mistake by the caller and throw, as the PHP version does.
function asText(text) {
  if (typeof text === "string") return text;
  if (typeof text === "number" || typeof text === "bigint") return String(text);
  throw new TypeError(`Expected text, got ${text === null ? "null" : typeof text}`);
}

/** Remove harakat, tanween, shadda, sukun, the dagger alef and Quranic marks. */
export function removeDiacritics(text) {
  return asText(text).replace(DIACRITICS, "");
}

/** Remove the tatweel (kashida) stretching character. */
export function removeTatweel(text) {
  return asText(text).replace(TATWEEL, "");
}

/** Arabic-Indic (٠-٩) and Persian (۰-۹) digits to 0-9. Other characters stay as they are. */
export function toLatinDigits(text) {
  return asText(text).replace(/[٠-٩۰-۹]/g, (d) => {
    const i = ARABIC_INDIC.indexOf(d);
    return String(i >= 0 ? i : PERSIAN.indexOf(d));
  });
}

/** 0-9 to Arabic-Indic digits (٠-٩). */
export function toArabicDigits(text) {
  return asText(text).replace(/[0-9]/g, (d) => ARABIC_INDIC[d]);
}

/**
 * Make Arabic text uniform for searching and comparing (not for display).
 * Each option can be turned on or off; see DEFAULTS.
 */
export function normalize(text, options = {}) {
  const o = { ...DEFAULTS, ...options };
  let s = asText(text);
  if (o.presentationForms) s = s.replace(PRESENTATION_FORMS, (m) => m.normalize("NFKC"));
  if (o.diacritics) s = removeDiacritics(s);
  if (o.tatweel) s = removeTatweel(s);
  if (o.alef) s = s.replace(/[أإآٱ]/g, "ا");
  if (o.persianLetters) s = s.replace(/ک/g, "ك").replace(/[یې]/g, "ي");
  if (o.yaa) s = s.replace(/ى/g, "ي");
  if (o.taaMarbuta) s = s.replace(/ة/g, "ه");
  if (o.hamza) s = s.replace(/ؤ/g, "و").replace(/ئ/g, "ي");
  if (o.digits === "latin") s = toLatinDigits(s);
  else if (o.digits === "arabic") s = toArabicDigits(toLatinDigits(s));
  if (o.whitespace) s = s.replace(SPACES, " ").trim();
  return s;
}

/** A key for search and matching: everything normalized, Latin digits, lower case. */
export function searchKey(text) {
  return normalize(text, { taaMarbuta: true, hamza: true, digits: "latin" }).toLowerCase();
}

let collator;
/** Compare two strings in Arabic alphabetical order, ignoring diacritics and letter forms. For Array.sort. */
export function compare(a, b) {
  collator ??= new Intl.Collator("ar", { sensitivity: "base", numeric: true });
  const primary = collator.compare(searchKey(a), searchKey(b));
  if (primary !== 0) return primary;
  return codePointOrder(asText(a), asText(b));
}

// Tie-break by Unicode code points, the same order as PHP's strcmp on UTF-8.
function codePointOrder(x, y) {
  const a = [...x];
  const b = [...y];
  for (let i = 0; i < a.length && i < b.length; i++) {
    const d = a[i].codePointAt(0) - b[i].codePointAt(0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}
