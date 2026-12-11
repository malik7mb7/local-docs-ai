// The built-in page. No external files; the script and style are allowed by hash in the CSP.
// Answers and passages are inserted with textContent only, never as HTML.

export const PAGE_STYLE = `
:root { color-scheme: light dark; font-family: system-ui, "Segoe UI", Tahoma, sans-serif; }
body { max-width: 52rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.6; }
h1 { font-size: 1.4rem; margin-bottom: .25rem; }
.muted { opacity: .7; font-size: .9rem; }
form { display: flex; gap: .5rem; margin: 1rem 0; flex-wrap: wrap; }
textarea { flex: 1 1 30rem; min-height: 4rem; font: inherit; padding: .5rem; unicode-bidi: plaintext; }
input { font: inherit; padding: .4rem; }
button { font: inherit; padding: .5rem 1rem; cursor: pointer; }
#answer { white-space: pre-wrap; unicode-bidi: plaintext; padding: .75rem; border-radius: .4rem; background: rgba(127,127,127,.12); }
.notfound { font-weight: 600; }
.source { margin: .75rem 0; padding: .5rem .75rem; border-inline-start: 3px solid rgba(127,127,127,.5); }
.source p { white-space: pre-wrap; unicode-bidi: plaintext; margin: .25rem 0 0; }
.warning { color: #b45309; }
[hidden] { display: none !important; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
`;

export const PAGE_SCRIPT = `
const $ = (id) => document.getElementById(id);
const tokenBox = $("token");
let token = sessionStorage.getItem("ldai-token") || "";
function headers() {
  const h = { "content-type": "application/json" };
  if (token) h.authorization = "Bearer " + token;
  return h;
}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
// English text, then the Arabic in its own span with lang="ar", so screen readers use an Arabic voice.
function both(e, en, ar) {
  const span = el("span", "", ar);
  span.lang = "ar";
  span.dir = "rtl";
  e.replaceChildren(en + " · ", span);
  return e;
}
async function status() {
  const r = await fetch("/api/status", { headers: headers() });
  if (r.status === 401) { $("auth").hidden = false; both($("status"), "Token required", "مطلوب رمز الدخول"); return; }
  const s = await r.json();
  $("status").textContent = s.files + " files · " + s.passages + " passages" + (s.embeddings ? " · embeddings" : "");
}
$("save-token").addEventListener("click", () => {
  token = tokenBox.value.trim();
  sessionStorage.setItem("ldai-token", token);
  status();
});
$("ask").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const question = $("question").value.trim();
  if (!question) return;
  const out = $("result");
  out.replaceChildren(el("p", "muted", "…"));
  try {
    const r = await fetch("/api/ask", { method: "POST", headers: headers(), body: JSON.stringify({ question }) });
    const data = await r.json();
    out.replaceChildren();
    if (!r.ok) { out.append(el("p", "warning", data.error || ("Error " + r.status))); return; }
    const box = el("div", data.status === "answered" ? "" : "notfound", data.status === "answered" ? data.answer : data.message);
    box.id = "answer";
    box.dir = "auto";
    out.append(box);
    if (data.omittedSentences) out.append(both(el("p", "muted"), "Sentences without a source were left out: " + data.omittedSentences, "جمل بلا مصدر حُذفت: " + data.omittedSentences));
    for (const w of data.warnings || []) out.append(el("p", "warning", "[" + w.id + "] " + w.file + ": " + w.message));
    for (const c of data.citations || []) {
      const s = el("div", "source");
      s.dir = "auto";
      s.append(el("strong", "", "[" + c.id + "] " + c.file + (c.location ? " · " + c.location : "")));
      s.append(el("p", "", c.text));
      out.append(s);
    }
  } catch (e) {
    out.replaceChildren(el("p", "warning", String(e)));
  }
});
status();
`;

export const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>local-docs-ai</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<h1>local-docs-ai</h1>
<p class="muted">Ask about your documents. They are sent only to your local model server. · <span lang="ar" dir="rtl">اسأل عن مستنداتك. لا تُرسَل إلا إلى خادم النماذج المحلي لديك.</span></p>
<p class="muted" id="status"></p>
<div id="auth" hidden>
  <label for="token" class="visually-hidden">Token · <span lang="ar" dir="rtl">رمز الدخول</span></label>
  <input id="token" type="password" autocomplete="off" placeholder="Token / رمز الدخول">
  <button id="save-token" type="button">Save token · <span lang="ar" dir="rtl">حفظ الرمز</span></button>
</div>
<form id="ask">
  <label for="question" class="visually-hidden">Your question · <span lang="ar" dir="rtl">سؤالك</span></label>
  <textarea id="question" dir="auto" placeholder="Your question / سؤالك"></textarea>
  <button type="submit">Ask · <span lang="ar" dir="rtl">اسأل</span></button>
</form>
<div id="result" aria-live="polite"></div>
<script>${PAGE_SCRIPT}</script>
</body>
</html>
`;
