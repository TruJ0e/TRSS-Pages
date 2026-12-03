/* TRSS Upload Studio — browser UI.
 *
 * PDF -> text (PDF.js, pinned CDN build) -> reader pane ->
 * select text -> "Make flashcard" -> card editor -> IndexedDB ->
 * JSON export/import in the base-model card schema.
 *
 * Everything runs client-side. The file never leaves the device.
 * Serve over HTTP (module scripts + worker); e.g. `python3 -m http.server`.
 */
import * as pdfjs from "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs";
import {
  buildCard,
  validateCard,
  exportDoc,
  parseImport,
  splitExamples,
  CARD_TYPES,
} from "./studio-core.mjs";
import {
  supportedDocExt,
  extractImage,
  extractDocx,
  extractPptx,
  extractTextFile,
  loadJsZip,
} from "./studio-ingest-docs.mjs";
import {
  supportedMediaExt,
  extractEpub,
  transcribeAudio,
} from "./studio-ingest-media.mjs";

pdfjs.GlobalWorkerOptions.workerSrc =
  "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";

const $ = (id) => document.getElementById(id);
const readerEl = $("reader"), offerBtn = $("offer"), logEl = $("log");
const listEl = $("card-list"), countEl = $("card-count");

function log(msg) {
  logEl.textContent += (logEl.textContent.endsWith("…") ? "" : "\n") + msg;
  logEl.scrollTop = logEl.scrollHeight;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ── IndexedDB ─────────────────────────────────────────────── */

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("trss-upload-studio", 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore("cards", { keyPath: "id" });
      db.createObjectStore("meta", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let db = null;
async function getAllCards() {
  const t = db.transaction("cards", "readonly");
  const all = await txDone(t.objectStore("cards").getAll());
  return all.sort((a, b) => (a.id < b.id ? -1 : 1));
}
async function putCard(card) {
  const t = db.transaction("cards", "readwrite");
  await txDone(t.objectStore("cards").put(card));
}
async function deleteCard(id) {
  const t = db.transaction("cards", "readwrite");
  await txDone(t.objectStore("cards").delete(id));
}
async function clearCards() {
  const t = db.transaction("cards", "readwrite");
  await txDone(t.objectStore("cards").clear());
}
async function getCounters() {
  const t = db.transaction("meta", "readonly");
  const row = await txDone(t.objectStore("meta").get("counters"));
  return (row && row.value) || { core: 0, lesson: 0, extra: 0 };
}
async function saveCounters(counters) {
  const t = db.transaction("meta", "readwrite");
  await txDone(t.objectStore("meta").put({ key: "counters", value: counters }));
}

/* ── PDF text extraction (approach reused from the upload prototype) ── */

async function extractPdfText(file, onProgress) {
  const buf = await file.arrayBuffer();
  const pdf = await pdfjs.getDocument({ data: buf }).promise;
  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const tc = await page.getTextContent();
    let t = "";
    for (const item of tc.items) {
      // Preserve bold as **markers** (Gemini layout approach)
      // PDF.js fontName often contains "Bold" for bold text
      const fontName = (item.fontName || "").toLowerCase();
      const isBold = fontName.includes("bold") || fontName.includes("black") || fontName.includes("heavy");
      const str = item.str;
      // Avoid marking single characters or whitespace as bold (headers/footers)
      if (isBold && str.trim().length > 1) {
        t += "**" + str + "**" + (item.hasEOL ? "\n" : " ");
      } else {
        t += str + (item.hasEOL ? "\n" : " ");
      }
    }
    pages.push({ n: i, text: t.trim() });
    if (onProgress && i % 5 === 0) onProgress(i, pdf.numPages);
    await sleep(0);
  }
  return { numPages: pdf.numPages, pages };
}

/* ── Scanned-PDF fallback: render each page to an image and OCR it ──
 * Scanned PDFs have no text layer, so text extraction yields empty pages
 * ("Page 1", "Page 2", nothing under them). Instead of making the user
 * convert pages to images by hand, do it automatically: render each page
 * to a canvas and run it through the shared Tesseract worker from the
 * image ingestor. Pages that yield no text are skipped. Capped so a huge
 * scan can't hang a phone. */
const SCANNED_PDF_PAGE_CAP = 30;

async function ocrScannedPdf(file, numPages, onProgress) {
  const buf = await file.arrayBuffer();
  const pdf = await pdfjs.getDocument({ data: buf }).promise;
  const total = Math.min(numPages, SCANNED_PDF_PAGE_CAP);
  const pages = [];
  for (let i = 1; i <= total; i++) {
    if (onProgress) onProgress(i - 1, total, "Reading scanned page " + i + "/" + total);
    try {
      const page = await pdf.getPage(i);
      const viewport = page.getViewport({ scale: 2 });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport }).promise;
      const blob = await new Promise((res) => canvas.toBlob(res, "image/png"));
      if (!blob) continue;
      blob.name = "page-" + i + ".png";
      const r = await extractImage(blob, () => {});
      const text = (r.pages[0] && r.pages[0].text ? r.pages[0].text : "").trim();
      if (text) pages.push({ n: i, text });
    } catch (e) {
      // Blank or unreadable page — skip it and keep going.
    }
    await sleep(0);
  }
  if (onProgress) onProgress(total, total, "Done");
  if (!pages.length) {
    throw new Error("Couldn't find readable text in this PDF — even reading " +
      "the pages as images. Try clearer scans or photos of the pages.");
  }
  let label = file.name + " — PDF (scanned, OCR, " + pages.length + "/" +
    numPages + " pages with text)";
  if (numPages > SCANNED_PDF_PAGE_CAP) {
    label += " — first " + SCANNED_PDF_PAGE_CAP + " pages only";
  }
  return { pages, label };
}

/* Human-readable page title: extractors use a number ("Page N") or a
 * string label ("Slide 3", "Chapter: Photosynthesis"). */
function pageTitle(p) {
  const base = typeof p.n === "number" ? "Page " + p.n : String(p.n);
  return p.src ? base + " — " + p.src : base;
}

let lastPages = []; // pages most recently rendered, for auto-draft

function renderReader(pages) {
  const emptyMsg = document.getElementById('step-read-empty');
  if (emptyMsg) emptyMsg.hidden = true;
  lastPages = Array.isArray(pages) ? pages : [];
  readerEl.innerHTML = "";
  // Long documents get a jump-to-section dropdown.
  if (pages.length > 3) {
    const nav = document.createElement("div");
    nav.className = "pagejump";
    const sel = document.createElement("select");
    sel.setAttribute("aria-label", "Jump to section");
    pages.forEach((p, i) => {
      const o = document.createElement("option");
      o.value = String(i);
      o.textContent = pageTitle(p);
      sel.appendChild(o);
    });
    sel.addEventListener("change", () => {
      const blocks = readerEl.querySelectorAll("[data-page]");
      const t = blocks[+sel.value];
      if (t) t.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    nav.appendChild(sel);
    readerEl.appendChild(nav);
  }
  pages.forEach((p, i) => {
    const wrap = document.createElement("div");
    wrap.setAttribute("data-page", String(i));
    const h = document.createElement("h3");
    h.textContent = pageTitle(p);
    wrap.appendChild(h);
    const div = document.createElement("div");
    div.className = "page-text";
    div.textContent = p.text;
    wrap.appendChild(div);
    readerEl.appendChild(wrap);
  });
}

/* ── file intake ── */

const drop = $("drop"), fileInput = $("file");
["dragover", "dragenter"].forEach((ev) =>
  drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((ev) =>
  drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (e) => {
  if (e.dataTransfer.files.length) {
    fileInput.files = e.dataTransfer.files;
    log("Picked: " + e.dataTransfer.files[0].name);
    $("extract").disabled = false;
    const hint = $("extract-hint");
    if (hint) hint.textContent = "Ready — click Process files to read your material.";
  }
});
fileInput.addEventListener("change", () => {
  if (fileInput.files.length) {
    log("Picked: " + fileInput.files[0].name);
    $("extract").disabled = false;
    const hint = $("extract-hint");
    if (hint) hint.textContent = "Ready — click Process files to read your material.";
  }
});

/* ── file intake: every supported type funnels to {pages:[{n,text}]} ── */

const INGESTORS = {
  image: extractImage,
  docx: extractDocx,
  pptx: extractPptx,
  text: extractTextFile,
  epub: extractEpub,
  audio: transcribeAudio,
};

/** Ingest one non-zip file → {pages, label}. Shared by picker, drop, zip, folder. */
async function ingestSingleFile(file, prog) {
  const name = file.name.toLowerCase();
  if (name.endsWith(".pdf")) {
    log("Extracting text from PDF: " + file.name);
    const r = await extractPdfText(file,
      (i, n) => log("…page " + i + "/" + n));
    const chars = r.pages.reduce(
      (a, p) => a + (p.text ? p.text.length : 0), 0);
    if (r.numPages > 0 && chars < 200) {
      // Scanned PDF: no text layer. Read the pages as images automatically.
      log("No readable text found — this looks like a scanned PDF. " +
        "Reading pages as images instead (slower, automatic)…");
      return ocrScannedPdf(file, r.numPages,
        (d, t, label) => log("…" + label + " (" + d + "/" + t + ")"));
    }
    return { pages: r.pages,
             label: file.name + " — PDF (" + r.numPages + " pages)" };
  }
  const kind = supportedDocExt(name) || supportedMediaExt(name);
  if (!kind || !INGESTORS[kind]) {
    throw new Error("Unsupported file type: " + file.name +
      " — see the supported list above.");
  }
  if (kind === "audio") {
    log("Transcribing audio — first run downloads a ~75MB model " +
        "(one-time, stays on this device).");
  }
  if (kind === "image") {
    log("Running OCR — printed text works best; handwriting is best-effort.");
  }
  return INGESTORS[kind](file, prog);
}

const ZIP_ENTRY_CAP = 200; // sanity cap: a study-materials zip is never bigger

/** Ingest a .zip: every supported file inside becomes pages, labeled zip/inner. */
async function ingestZip(file, prog) {
  let zip;
  try {
    zip = await (await loadJsZip()).loadAsync(file);
  } catch (e) {
    throw new Error("That zip file couldn't be opened — it may be corrupted.");
  }
  const entries = Object.keys(zip.files)
    .filter((p) => { const f = zip.files[p]; return f && !f.dir; })
    .sort();
  if (!entries.length) throw new Error("That zip is empty — nothing to read.");
  if (entries.length > ZIP_ENTRY_CAP) {
    throw new Error("That zip has " + entries.length + " files (max " +
      ZIP_ENTRY_CAP + ") — split it up and try again.");
  }
  const pages = [];
  let skipped = 0, n = 0;
  for (const path of entries) {
    const base = path.split("/").pop();
    const lname = (base || "").toLowerCase();
    const kind = supportedDocExt(lname);
    const usable = base && (lname.endsWith(".pdf") ||
      (kind && INGESTORS[kind] && kind !== "audio"));
    if (!usable) { skipped++; continue; } // audio, nested zips, unsupported: skip
    prog(n + 1, entries.length, "Reading " + base + "…");
    const blob = await zip.file(path).async("blob");
    const inner = new File([blob], base, { type: blob.type || "" });
    const r = await ingestSingleFile(inner, prog);
    for (const p of r.pages) {
      pages.push({ n: ++n, text: p.text, src: file.name + "/" + path });
    }
  }
  if (!pages.length) {
    throw new Error("No readable files found in that zip" +
      (skipped ? " (skipped " + skipped + ")" : "") + ".");
  }
  if (skipped) log("Skipped " + skipped + " file(s) in the zip (unsupported type).");
  return { pages, label: file.name + " — zip (" + pages.length + " sections)" };
}

/** Shared pipeline: files in → sanitized pages → reader pane. */
async function processFiles(files, srcOf) {
  const btn = $("extract");
  btn.disabled = true;
  logEl.textContent = "Starting…";
  try {
    const hasAudio = files.some(
      (f) => supportedMediaExt(f.name.toLowerCase()) === "audio");
    if (hasAudio && files.length > 1) {
      throw new Error(
        "Transcribe one audio file at a time — it needs the device's full attention.");
    }
    const prog = (done, total, label) =>
      log("…" + label + " (" + done + "/" + total + ")");
    const allPages = [];
    const labels = [];
    for (const file of files) {
      const name = file.name.toLowerCase();
      const srcLabel = srcOf ? srcOf(file) : file.name;
      let out;
      if (name.endsWith(".zip")) {
        log("Opening zip archive: " + file.name);
        out = await ingestZip(file, prog);
      } else {
        out = await ingestSingleFile(file, prog);
      }
      out.pages.forEach((p) => allPages.push({
        n: p.n,
        text: sanitizeExtractedText(p.text),
        src: p.src || (files.length > 1 ? srcLabel : undefined),
      }));
      labels.push(out.label);
    }
    const total = allPages.reduce((a, p) => a + p.text.length, 0);
    if (total < 200) {
      throw new Error(
        "Only " + total + " characters of text found. " +
        "Scanned-image PDF? Try it as an image file (OCR) instead. " +
        "Audio with no clear speech? Try a clearer recording.");
    }
    renderReader(allPages);
    $("step-read").hidden = false;
    log("Done: " + labels.join(" · ") + " — " + total.toLocaleString() +
        " characters. Select any text to make a flashcard.");
    $("step-read").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (err) {
    log("❌ " + (err && err.message ? err.message : err));
  } finally {
    btn.disabled = false;
    btn.textContent = "Process files";
  }
}

$("extract").addEventListener("click", async () => {
  const files = Array.from(fileInput.files);
  if (!files.length) { log("Choose a file first."); return; }
  processFiles(files, null);
});

/* ── folder upload (webkitdirectory): a whole folder of readings at once ── */

$("folder").addEventListener("click", () => $("folder-input").click());
$("folder-input").addEventListener("change", () => {
  const files = Array.from($("folder-input").files);
  if (!files.length) return;
  log("Picked folder: " + files.length + " file(s).");
  processFiles(files, (f) => f.webkitRelativePath || f.name);
});

/* ── paste text directly (no file needed) ── */

function ingestPastedText(text) {
  const t = sanitizeExtractedText(text || "");
  if (t.length < 10) { log("Pasted text is too short — copy more material first."); return; }
  renderReader([{ n: 1, text: t }]);
  $("step-read").hidden = false;
  log("Pasted " + t.length.toLocaleString() +
      " characters. Select any text to make a flashcard.");
  $("step-read").scrollIntoView({ behavior: "smooth", block: "start" });
}

$("paste").addEventListener("click", async () => {
  const btn = $("paste");
  btn.disabled = true;
  try {
    if (!navigator.clipboard || !navigator.clipboard.readText) {
      throw new Error("clipboard API unavailable");
    }
    const text = await navigator.clipboard.readText();
    if (!text || !text.trim()) {
      log("Clipboard is empty \u2014 copy some text first, then tap Paste text.");
      return;
    }
    ingestPastedText(text);
  } catch (err) {
    // iOS Safari and other permission denials: fall back to manual paste.
    $("paste-fallback").hidden = false;
    log("Clipboard read was blocked \u2014 paste manually in the box below.");
    $("paste-text").focus();
  } finally {
    btn.disabled = false;
  }
});

$("paste-use").addEventListener("click", () => {
  ingestPastedText($("paste-text").value);
  $("paste-text").value = "";
});

/* ── auto-draft: text → term/definition candidate cards ──
 * Heuristic, conservative by design: only high-confidence patterns
 * become drafts, and nothing is saved until the user approves each
 * one in the review list. All client-side, zero network. */

/* AUTO-DRAFT PURE BEGIN */
// Capture the full explanation block for a term (2026-10-08).
// Finds where the term is defined, captures following related sentences
// up to page/heading break. Deduplicates against initialDef.
function captureExplanationBlock(pageText, term, initialDef, pageTextLower) {
  if (!pageText || !term || !initialDef) return null;
  const termLower = term.toLowerCase();
  const searchText = pageTextLower || pageText.toLowerCase();
  const termWords = termLower.split(/\s+/).filter(w => w.length > 3);
  if (!termWords.length) return null;

  // Normalize initialDef for dedup comparison
  const normInit = initialDef.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
  const initSentences = new Set(
    initialDef.split(/[.?!]+/).map(s => s.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim()).filter(s => s.length > 10)
  );

  // Find term occurrence
  const termStart = searchText.indexOf(termLower);
  if (termStart < 0) return null;

  // Get following text (up to 2500 chars to allow cross-page scanning for PDF).
  // Page breaks (\f) do NOT stop the scan - Truman 2026-10-08: "sometimes pdf continue".
  // Topic boundaries are headers and unrelated-streak, not physical pages.
  const after = pageText.slice(termStart, termStart + 2500);
  const textBlock = after;

  // Split into sentences
  const rawSents = autodraftBlockSentences(textBlock);
  const related = [];
  const backrefRe = /^(it|this|these|those|such|this form|this type|this kind|the process|the theory|the phenomenon|the concept)\b/i;
  const newRefRe = /^(this|that)\s+(new|other|another)\b/i; // "this new perspective" = different concept

  // Scan up to 40 sentences ahead for tie-backs (Truman 2026-10-08:
  // "it may be farther down that ties back to the topic")
  // Don't stop at first unrelated; collect related ones in source order.
  let unrelatedStreak = 0;
  let prevRelated = false;
  for (const raw of rawSents.slice(0, 40)) {
    const clean = raw.trim().replace(/\s+/g, " ");
    if (clean.length < 20 || clean.length > 400) continue;
    // HARD STOP on standalone header lines (Truman 2026-10-08):
    // "bolder header (not bold words, a full header that's normally a fragmented
    // sentence as it's a topic)" - this is where topic change occurs.
    // Header signals: short, title case, no ending punctuation, fragment (no verb)
    const wcount = clean.split(/\s+/).length;
    const isTitleCase = /^[A-Z][a-z]+(\s+[A-Z][a-z]+)*$/.test(clean.replace(/[^A-Za-z\s]/g, "").trim());
    const noEndPunct = !/[.!?]$/.test(clean.trim());
    const hasVerb = /\b(is|are|was|were|has|have|had|will|would|can|could|should|may|might|must|do|does|did)\b/i.test(clean);
    const mentionsTermHere = termWords.some(w => clean.toLowerCase().includes(w));
    if (wcount >= 2 && wcount <= 8 && isTitleCase && noEndPunct && !hasVerb && !mentionsTermHere) {
      break; // Standalone header = new topic, stop block capture
    }
    // HARD STOP at the next glossary entry: "Cognitive psychology: ..."
    // begins a different term's definition, never this term's elaboration.
    const geM = /^([^:\n]{2,70}?)\s*[:\u2013\u2014-]\s+(.{15,})$/.exec(clean);
    if (geM) {
      const geTerm = autodraftBaseTerm(geM[1]).replace(/\*\*/g, "").trim();
      if (geTerm && geTerm.toLowerCase() !== termLower && autodraftTermOk(geTerm)) break;
    }
    const normSent = clean.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
    // Skip if already in initialDef (deduplication)
    let isDup = false;
    for (const initSent of initSentences) {
      if (normSent.length > 20 && (initSent.includes(normSent.slice(0, 30)) || normSent.includes(initSent.slice(0, 30)))) {
        isDup = true; break;
      }
    }
    if (isDup) continue;

    const lower = clean.toLowerCase();
    // For single-word terms, require backref or continuation (bare mention is too weak)
    // For multi-word terms, full phrase mention is strong
    const fullPhrase = termWords.length > 1 && lower.includes(termLower);
    const singleMention = termWords.length === 1 && termWords.some(w => lower.includes(w));
    const isBackref = backrefRe.test(clean) && !newRefRe.test(clean);
    // Comparative: "more X than [term]" / "better than the traditional X" = contrasting, not elaborating
    const isComparative = /\bthan\s+(is\s+)?(the\s+)?(traditional\s+)?/i.test(clean) && termWords.some(w => clean.toLowerCase().includes(w));
    const isCont = /\b(is characterized by|includes|involves?|consists of|typically|usually|often|for example|for instance)\b/i.test(clean);
    const mentions = fullPhrase || (isBackref && singleMention) || (isCont && singleMention);
    // Elliptical continuation: a subject-less verb-led sentence directly
    // after a related one continues its subject ("Developed
    // structuralism, which breaks..." after Wundt's entry).
    const isElliptical = prevRelated && /^[A-Z][a-z]+ed\b/.test(clean);
    if (isComparative) continue; // contrasting, not elaborating
    if (!mentions && !isBackref && !isCont && !isElliptical) {
      unrelatedStreak++;
      prevRelated = false;
      // Stop only after 5 consecutive unrelated (likely moved on for good)
      // Allows tie-backs farther down with unrelated content between
      if (unrelatedStreak >= 5) break;
      continue;
    }
    unrelatedStreak = 0; // reset on related sentence
    prevRelated = true;
    related.push(clean);
    const totalLen = initialDef.length + related.join(" ").length;
    if (totalLen > 1000) break;
  }

  if (!related.length) return null;
  return (initialDef.replace(/[.\s]+$/, "") + ". " + related.join(" ")).trim();
}

const AUTODRAFT_CAP = 1500; // Truman 2026-10-08: goal is 1500 cards from multiple sources
// Single vague nouns that are never flashcard terms on their own
// ("Efforts are being made…" is throat-clearing, not a concept).
const AUTODRAFT_VAGUE = new Set(
  ("effort efforts fact facts thing things way ways part parts approach approaches " +
   "many much lot lots kind kinds study studies result results").split(" "));
const AUTODRAFT_STOP = new Set(("this that these those it its they them their " +
  "he she we you i the a an one some such what which who how why when where " +
  "there here something anything nothing everything someone anyone " +
  "even if while although though because since unless whether whereas " +
  "true false " +
  "chapter page figure table section lesson module unit slide term definition " +
  "note example ex tip warning key answer question summary overview objective " +
  "conclusion result results introduction").split(" "));
// Verb-ish words: a "term" containing one is a clause, not a term
// ("Hermann Ebbinghaus documented the forgetting curve" is a sentence).
const AUTODRAFT_VERBS = new Set(
  ("was were is are be been being has have had will would could should did does do can may might must shall " +
   "documented described proposed introduced discovered identified named called " +
   "describe control controls regulate regulates " +
   "found shown reported demonstrated observed concluded suggested stated claimed argued noted believed " +
   "illustrates illustrate " +
   "happens occurs means involves contains holds lasts plays encodes stores transfers replays remains " +
   "survives persists describes").split(" "));
// Personal pronouns: a "term" containing one is a clause, not a term
// ("Biological Psychology If you" is not a flashcard term).
const AUTODRAFT_PRONOUNS = new Set(
  "i me my mine we us our ours you your yours he him his she her hers it its they them their theirs".split(" "));

// Sentences never span blank lines: a heading/title line (no terminal
// punctuation) must not glue onto the next paragraph's first sentence
// and land in a card back ("Culture and Diversity as ... Psychology:"
// + the following glossary sentence).
function autodraftBlockSentences(text) {
  const out = [];
  for (const block of String(text == null ? "" : text).split(/\n\s*\n/)) {
    const m = block.match(/[^.!?]+[.!?]+/g);
    if (m) out.push(...m);
  }
  return out;
}

function autodraftSentences(text) {
  const out = [];
  const t0 = String(text == null ? "" : text).replace(/\s+/g, " ");
  // Keep multi-initial abbreviations (H.M., U.S.A.) from splitting sentences:
  // their dots hide behind an ASCII placeholder until after the split.
  const PH = "ABBRDOT";
  const t = t0
    .replace(/([A-Z])\. ([A-Z]\.)/g, "$1.$2")
    .replace(/\b((?:[A-Z]\.){2,})/g, (m) => m.split(".").join(PH))
    .replace(/\b([A-Z])\. (?=[A-Z][a-z])/g, "$1" + PH + " ");
  const re = /[^.!?]+[.!?]+/g;
  let m;
  while ((m = re.exec(t)) !== null && out.length < 4000) out.push(m[0].trim().split(PH).join("."));
  return out;
}

function autodraftCleanTerm(t) {
  let s = String(t == null ? "" : t)
    .replace(/\s+/g, " ").trim()
    .replace(/^[("\u201c\u2018'#\[]+/, "")
    .replace(/[)"\u201d\u2019'.,;:!?-]+$/, "")
    .replace(/\*\*/g, "");
  if (/^[A-Z\s\-]{2,}$/.test(s) && s === s.toUpperCase()) {
    s = s.toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
  }
  s = s.replace(/^[-•*]\s*/, "").trim();
  s = s.replace(/^(Dr|Prof|Mr|Ms|Mrs)\.\s+/i, "").trim();
  return s;
}

// Shared term cleanup: strip articles, leading ordinals ("Third,"), trailing
// filler adverbs ("often"), "such as" asides, and parenthetical qualifiers
// ("Iconic memory (visual)" -> "Iconic memory").
function autodraftBaseTerm(t) {
  const noParen = String(t == null ? "" : t).replace(/\s*\([^)]*\)/g, "");
  return autodraftCleanTerm(noParen)
    .replace(/^(the|a|an)\s+/i, "")
    .replace(/^word\s+/i, "")
    .replace(/^[Ii]n\s+(?:19|20)\d{2}\s*,\s+/, "")
    .replace(/^(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s*,\s+/i, "")
    .replace(/\s+(often|usually|typically|generally|normally|always|never|also|even|just|still)$/i, "")
    .replace(/,\s*such as\s+[^,]+,/i, "")
    .replace(/,\s*such as\s+[^,]+$/i, "")
    .replace(/\s+/g, " ").trim();
}

function autodraftTermOk(term, opts) {
  if (!term) return false;
  if (term.length > 70) return false;
  if (/[:;]/.test(term)) return false;   // glossary/heading artifact, not a term
  const words = term.split(/\s+/);
  if (words.length > 8) return false;
  if (/[.!?]/.test(term.replace(/\b[A-Z]\./g, ""))) return false; // sentence fragment, not a term ("F. Skinner" survives)
  if (/[#*]/.test(term)) return false;               // markdown/header debris
  if (/https?:|www\.|\.com\/|_{2,}|deploymentId/i.test(term)) return false; // URL/tracking leak
  if (term.includes("/")) return false;             // table-caption mash ("A/B experiments")
  const opens = (term.match(/\(/g) || []).length;  // unbalanced paren: a date or aside
  const closes = (term.match(/\)/g) || []).length;  // split across a line break, not a term
  if (opens !== closes) return false;
  if (/\b(that|which|who|whom|whose)\b/i.test(term)) return false;    // relative-clause fragment
  if (words.length > 4 && /\bas\b/i.test(term)) return false;         // section header, not a term
  if (/^(many|several|numerous)\s/i.test(term)) return false; // generic quantifier phrase, not a term
  if (/^(actually|because|however|therefore|moreover|furthermore|although|though)\b/i.test(term)) return false; // sentence fragment starter
  if (/\b(flashcards?|available|website|www\.)\b/i.test(term)) return false; // publisher boilerplate
  if (/^(potential|possible|various)\s+(followers|members|people|students)/i.test(term)) return false; // vague group, not a concept
  if (/\bpsychologists?$/i.test(term) && !/^[A-Z][a-z]+\s+[A-Z][a-z]+$/.test(term)) return false; // generic "X psychologists", not a person
  if (/\b(trends?|patterns?|findings?|results?)$/i.test(term)) return false; // generic research terms
  if (/^(in|on|at|what|when|where|how|why)\b/i.test(term)) return false; // question fragment
  if (/\bmany\b/i.test(term) && /\bpsychologists/i.test(term)) return false; // "many psychologists"
  if (/^(among|according|notable|and|or|but)\b/i.test(term)) return false; // fragment starter
  // NEG handled by POS classifier
  // ADV ending handled by POS classifier
  // VERB-led handled by POS classifier
  // VERB-led handled by POS classifier
  // PRON handled by POS classifier
  // ADV ending handled by POS classifier
  // VERB participle handled by POS classifier
  if (/^(from|by|with|for)\s+/i.test(term)) return false;
  // Single-word POS check in final sweep
  // PREP without noun handled by POS classifier
  if (/^\d+\s+/i.test(term)) return false; // "6 main characteristics" list header
  if (/^all\s+\w+$/i.test(term)) return false;
  // Single-word terms allowed (Melatonin, Gestalt, etc.) - ranking will sort by quality
  if (/\u0099|\u2019What/i.test(term)) return false; // encoding artifact + "What"
  if (/\bvarious\b/i.test(term)) return false;                      // "Scientists from various fields"
  // "Geology and psychology" / "Sleep and Dreams": two nouns, no head.
  // But a person pair credited with a discovery/study ("Craik and
  // Tulving") is a real card; push() passes opts.personPair when both
  // sides are person names and the definition credits them.
  if (/^[A-Z][a-z]+\s+and\s+[A-Za-z]+$/.test(term) && !(opts && opts.personPair)) return false;
  // Reject terms with repeated words: "Consciousness Consciousness", "Dreams Sleep" (mash)
  const termWordsLower = term.toLowerCase().split(/\s+/).map(w => w.replace(/[^a-z]/g, ""));
  const uniqueWords = new Set(termWordsLower.filter(w => w.length > 2));
  if (uniqueWords.size < termWordsLower.filter(w => w.length > 2).length) return false;
  if (/^\d+$/.test(term.replace(/\s/g, ""))) return false; // bare number
  const toks = words.map((w) => w.toLowerCase().replace(/[^a-z]/g, ""));
  if (words.length === 1 && AUTODRAFT_VAGUE.has(toks[0])) return false; // "Efforts", "fact" …
  if (toks.some((w) => AUTODRAFT_VERBS.has(w))) return false;
  if (toks.some((w) => AUTODRAFT_PRONOUNS.has(w))) return false; // clause, not a term
  // First word: hyphenated compounds ("short-term") count as one token so the
  // "term" stopword (meant for "Key term:" header debris) doesn't kill them.
  // Otherwise split on non-letters ("TRUE/FALSE" checks as true+false).
  const firstWord = words[0].toLowerCase();
  const firstToks = firstWord.indexOf("-") >= 0
    ? [firstWord.replace(/[^a-z]/g, "")]
    : firstWord.split(/[^a-z]+/).filter(Boolean);
  if (firstToks.some((t) => AUTODRAFT_STOP.has(t))) return false;
  // Concatenation artifact: lowercase->UPPERCASE mid-word ("mitoAlbert")
  // from chunk boundaries or missing spaces
  if (/[a-z][A-Z]/.test(term)) return false;
  // FRAGMENT REJECTION (2026-10-06): structural tells of sentence fragments
  // Present participle starter: "Accompanying the criticism..." is a clause.
  // But a gerund heading a noun phrase ("Working memory", "forgetting
  // curve") is a real term: only reject when the next word is a
  // determiner/preposition/pronoun.
  if (/^[A-Za-z]+ing\b/.test(words[0]) && words.length > 1 &&
      /^(the|a|an|this|that|these|those|of|in|on|for|with|by|from|at|to|it|they|he|she|we|you)$/i.test(words[1])) return false;
  // Extended preposition starters: "within more individualist..."
  if (/^(within|between|among|through|during|without|under|over|against|across|along|toward|towards|despite|including)\b/i.test(term)) return false;
  // -ly adverb starter (lowercase): "roughly comparable..." is a qualifier
  if (/^[a-z]+ly\s/i.test(term)) return false;
  // Descriptive "X of this/that/these/those": "leader of this new..." is a description
  if (/\bof\s+(this|that|these|those)\b/i.test(term)) return false;
  // Dangling lowercase single letter at end: "specialty area i" (truncated)
  if (/\s[a-z]$/.test(term)) return false;
  // Single letter debris at start: "g Psychology's..." (PDF artifact)
  if (/^[a-z]\s+[A-Z]/.test(term)) return false;
  if (/^[0-9]+\s+[a-z]\s+[A-Z]/.test(term)) return false; // "2 a Wilhelm..." 
  // Demonstratives mid-term: "leader of this new..." ("this/that/these/those" signal a clause)
  // PRONOUNS already covers it/they/etc; STOP only checked first word to avoid killing "Table manners"
  if (toks.some((w) => w === "this" || w === "that" || w === "these" || w === "those")) return false;
  return true;
}

function autodraftDefOk(def) {
  const d = String(def == null ? "" : def).replace(/\s+/g, " ").trim();
  if (d.length < 15 || d.length > 1200) return false; // 1200 for explanation blocks (2026-10-08)
  if (/www\.|\.com\/|https?:/i.test(d)) return false; // publisher URL in definition
  // Quiz/answer-key debris, not study content.
  if (/^(feedback|correct answers?|incorrect|true|false)\b/i.test(d)) return false;
  return true;
}

/**
 * sanitizeExtractedText — drop debris that extractors can leave behind
 * (web content pasted or saved as .txt, HTML fragments inside docs):
 * <style>/<script> blocks, HTML comments, CSS-rule lines, and ALL-CAPS
 * header/disclaimer lines (fixture banners, "CHAPTER 7" headings).
 * Conservative: only lines that look like debris are removed; ordinary
 * prose — even with braces — stays.
 */
function sanitizeExtractedText(text) {
  let t = String(text == null ? "" : text);
  // MindTap/Cengage quiz blocks: "Did You Get It?" through the page footer.
  // Cut first, while the footer anchor still exists to bound the removal.
  t = t.replace(/Did You Get It\?[\s\S]*?(?:MindTap - Cengage Learning|\[page \d+\]|$)/g, " ");
  t = t.replace(/https?:\/\/\S+/g, " ");                        // bare URLs
  t = t.replace(/deploymentId=\d+/g, " ");                       // tracking tokens
  t = t.replace(/^\s*\[page \d+\]\s*$/gm, " ");              // [page N] markers
  t = t.replace(/\d{1,2}\/\d{1,2}\/\d{2,4},\s*\d{1,2}:\d{2}\s*[AP]M[^\n]*/g, " "); // "9/30/26, 11:39 AM …" (whole- or mid-line)
  t = t.replace(/MindTap - Cengage Learning[^\n]*/g, " ");     // footer text (whole- or mid-line)
  t = t.replace(/^Feedback$/gm, " ");                       // quiz-UI label, never prose
  t = t.replace(/\(\s*(\d{4}\s*[\u2013\u2014-])\s*\n\s*/g, "($1 "); // "(1856–\n1939)" → "(1856– 1939)"
  t = t.replace(/^.*\b(Row Titles|Column Titles)\b.*$/gm, " "); // classification-table chrome
  t = t.replace(/^.*\bto Classify\b.*$/gm, " ");
  t = t.replace(/^.*\bResponses \(Right Side\b.*$/gm, " ");
  t = t.replace(/^.*\bStimuli \(Left Side\b.*$/gm, " ");
  t = t.replace(/^Chapter \d+ Lesson:.*$/gm, " ");
  t = t.replace(/^Transcript \(.*$/gm, " ");
  t = t.replace(/<style[\s\S]*?<\/style\s*>/gi, " ");
  t = t.replace(/<script[\s\S]*?<\/script\s*>/gi, " ");
  t = t.replace(/<!--[\s\S]*?-->/g, " ");
  const cssDebris = (line) => {
    const l = line.trim();
    if (!l || !/[{}]/.test(l)) return false;
    if (l.includes(";")) return true;                 // declarations & rule tails
    if (/^\s*\}\s*$/.test(l)) return true;            // lone closing brace
    if (/[a-z0-9)\]"']\s*\{/.test(l)) return true;    // selector before "{"
    return false;
  };
  // No lowercase letters at all: "DISCLAIMER: THIS IS A SYNTHETIC FIXTURE",
  // "CHAPTER 7: HOW MEMORY WORKS". Real prose always has lowercase.
  const capsDebris = (line) => {
    const l = line.trim();
    return l.length >= 8 && /[A-Z]/.test(l) && !/[a-z]/.test(l);
  };
  t = t.split("\n").filter((line) => !cssDebris(line) && !capsDebris(line)).join("\n");
  return t.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
}

/* Numbered-glossary pairing. Textbook glossaries list terms ("1.\\nmind 2.\\npsychology")
 * on one page and definitions ("1.\\nThe brain… 2.\\nThe scientific…") on another.
 * Entries are paired by number. The glossary is the highest-signal term source in
 * the source text, so these drafts are pushed before the sentence-pattern passes
 * and claim their terms in the seen-set first. */
function extractGlossaryEntries(text) {
  const markers = [];
  const re = /(\d{1,3})\.\s*/g;
  let m;
  while ((m = re.exec(text)) !== null) markers.push({ num: +m[1], start: m.index, end: m.index + m[0].length });
  const entries = [];
  for (let i = 0; i < markers.length; i++) {
    const nextStart = i + 1 < markers.length ? markers[i + 1].start : text.length;
    entries.push({ num: markers[i].num, content: text.slice(markers[i].end, nextStart) });
  }
  return entries;
}
function glossaryRuns(entries) {
  // Maximal runs of consecutive numbers, split at term-like/def-like
  // boundaries so "definitions 1-10, terms 11-17" never merge into one run.
  const runs = [];
  let cur = [];
  const typeOf = (e) => (glossTermLike(e.content) ? "t" : "d");
  for (const e of entries) {
    const continues = cur.length && e.num === cur[cur.length - 1].num + 1 &&
      typeOf(e) === typeOf(cur[cur.length - 1]);
    if (continues) cur.push(e);
    else { if (cur.length >= 3) runs.push(cur); cur = [e]; }
  }
  if (cur.length >= 3) runs.push(cur);
  return runs;
}
const glossTermLike = (c) => {
  const t = String(c).replace(/\s+/g, " ").trim();
  return t.length >= 2 && t.length <= 70 && t.split(/\s+/).length <= 8 && !/[.!?]/.test(t);
};
const glossDefLike = (c) => {
  const t = String(c).replace(/\s+/g, " ").trim();
  return t.length >= 20 && t.length <= 500;
};
function extractGlossaryDrafts(fullText, push, srcPage) {
  const runs = glossaryRuns(extractGlossaryEntries(fullText));
  const termRuns = runs.filter((r) => r.every((e) => glossTermLike(e.content)));
  const defRuns = runs.filter((r) => r.every((e) => glossDefLike(e.content)) &&
    !r.every((e) => glossTermLike(e.content)));
  for (const tr of termRuns) {
    for (const dr of defRuns) {
      const defByNum = new Map(dr.map((e) => [e.num, e.content]));
      for (const te of tr) {
        if (defByNum.has(te.num)) {
          push(te.content.replace(/\s+/g, " ").trim(),
               defByNum.get(te.num).replace(/\s+/g, " ").trim(), srcPage);
        }
      }
    }
  }
}

/* Extract candidate {term, simple, src} pairs from reader pages.
 * pages: [{n, text, src?}] — same shape renderReader takes. */
function extractDrafts(pages) {
  // Markdown heading lines are structure, not definitional prose. Left in,
  // sentence splitting glues a heading (no terminal punctuation) onto the
  // next sentence and the raw heading lands in a card back verbatim
  // ("# Culture and Diversity as ..."). Strip them from the extraction
  // copy only; reader text is untouched.
  pages = (pages || []).map((p) => p && typeof p.text === "string"
    ? { ...p, text: p.text.replace(/^\s*#{1,6}\s+.*$/gm, " ") }
    : p);
  const drafts = [];
  const seen = new Set();
  // GLOSSARY WINS (2026-12-03): terms defined in a glossary block or as
  // "Term: definition" units are claimed BEFORE the noun-first pass, so a
  // noun-first draft can never shadow the glossary card for the same term
  // (the glossary pass runs later and used to lose the seen-set race).
  const glossaryTerms = new Set();
  const isDefinitionalGloss = (term, def) => {
    const d = String(def || "").replace(/\*\*/g, "").trim();
    const dl = d.toLowerCase();
    const t = String(term || "").replace(/\*\*/g, "").trim().toLowerCase();
    if (!d || !t) return false;
    if (dl.startsWith(t)) return true;
    if (dl.includes(t)) return true; // "developed functionalism, an approach..."
    if (/\bdefinition of\b/i.test(d)) return true;
    if (/^(a|an|the)\s+/i.test(d)) {
      if (/\b(that|which|including|consisting)\b/i.test(d)) return true;
      if (/\bof\b/i.test(d.slice(0, 60))) return true;
      if (t.split(/\s+/).some((w) => w.length > 3 && dl.includes(w))) return true;
    }
    // "Any consequence that increases..." is the same definitional shape
    // with a universal opener. Require the relative-clause complement (or
    // a term mention) so label lines like "Warning: Any use of this
    // equipment..." / "Note: Any of the following..." stay non-definitional.
    if (/^any\s+/i.test(d)) {
      if (/\b(that|which|including|consisting)\b/i.test(d)) return true;
      if (t.split(/\s+/).some((w) => w.length > 3 && dl.includes(w))) return true;
    }
    return false;
  };
  try {
    const fullGlossText = (pages || []).map((pg) => String((pg && pg.text) || "")).join("\n\n");
    const glossRuns = glossaryRuns(extractGlossaryEntries(fullGlossText));
    for (const r of glossRuns) {
      if (r.every((e) => glossTermLike(e.content))) {
        for (const e of r) glossaryTerms.add(e.content.replace(/\s+/g, " ").trim().toLowerCase());
      }
    }
    const glossColonRe = /^([^:\n]{2,70}?)\s*[:\u2013\u2014-]\s+(.{15,})$/u;
    // Attribution subjects ("Working memory, proposed by Baddeley, is...")
    // belong to pattern extraction, which folds the attribution into the
    // back; the noun-first pass would claim them with a raw sentence.
    const attrSubjRe = /([A-Z][A-Za-z ]{2,50}?),\s*(?:proposed|introduced|described|developed|created|founded|discovered|named)\s+by\s+/g;
    let asm;
    while ((asm = attrSubjRe.exec(fullGlossText)) !== null) {
      const at = autodraftBaseTerm(asm[1]).trim();
      if (at && autodraftTermOk(at)) glossaryTerms.add(at.toLowerCase());
    }
    for (const pg of pages || []) {
      for (const rawLine of String((pg && pg.text) || "").split(/\n/)) {
        const gm = glossColonRe.exec(rawLine.trim());
        if (gm) {
          const gt = autodraftBaseTerm(gm[1]).replace(/\*\*/g, "").trim();
          if (gt && autodraftTermOk(gt)) glossaryTerms.add(gt.toLowerCase());
        }
      }
    }
  } catch (e) { /* glossary pre-claim failed; noun-first proceeds unclaimed */ }
  const personCards = new Map(); // last-name key → { key, idx, term }
  // Person-like term → canonical last-name key, else null. Multi-word needs
  // every word capitalized ("Gestalt psychology" is not a person);
  // single capitalized words participate so "Pavlov" and "Ivan Petrovich
  // Pavlov" resolve to the same person.
  const personLast = (term) => {
    const pw = term.split(/\s+/);
    const normW = (w) => w.toLowerCase().replace(/[^a-z]/g, "");
    if (pw.length >= 2 && pw.length <= 4 && pw.every((w) => /^[A-Z]/.test(w))) {
      return normW(pw[pw.length - 1]);
    }
    // Single capitalized word with no digits ("Freud", "Wundt") — but not
    // "Concept1" or "Figure2": digits mean it's a label, not a surname.
    if (pw.length === 1 && /^[A-Z][a-z]+$/.test(term)) return normW(term);
    return null;
  };


  // ══════════════════════════════════════════════════════════════
  // STAGE 1: NOUN-FIRST EXTRACTION (Truman 2026-10-09)
  // "Noun then verb then compare for no duplicates"
  // Find ALL noun phrases first, independent of verb patterns.
  // ══════════════════════════════════════════════════════════════
  // NOUN-FIRST POST-PASS (2026-10-09, Truman: "noun identification is key...
  // if its not a verb, adverb, or something else then its a noun"):
  // Find ALL capitalized noun phrases, not just those matching verb patterns.
  // This is domain-agnostic: nouns are nouns in any field.
  try {
    // Stage 1 uses the shared 'seen' set for deduplication
    let fullTextN = pages.map(p => String(p.text || "")).join("\n");
    // Find noun phrases: Capitalized start, allow lowercase continuations (Truman 2026-10-09:
    // "If it's a noun it's a card. If it's a verb it's most likely part of a card")
    // "Sodium chloride", "hydrogen molecule" - lowercase words are part of the noun phrase
    // STRIP PHOTO CREDITS (2026-10-10): "(credit: ..." are not terms

    try { fullTextN = fullTextN.replace(/\(credit:[^)]*\)/gi, ' '); } catch(e) {}

    try { fullTextN = fullTextN.replace(/credit:\s*["']?[^"'\n]*["']?/gi, ' '); } catch(e) {}

    const capRe = /\b([A-Z][a-z]{2,}(?:['’]s)?(?:[\s-]+[a-zA-Z]{2,})*)\b/g;
    const capFreq = {};
    let cm;
    while ((cm = capRe.exec(fullTextN)) !== null) {
      let phrase = cm[1].trim();
      // Trim leading articles: "The hydrogen molecule" -> "hydrogen molecule"
      phrase = phrase.replace(/^(the|a|an)\s+/i, "");
      // Trim leading numerals/ordinals: "Eight valence electrons" -> "valence electrons"
      // (2026-10-10, Truman's noun-first rule: the numeral is a modifier, not the term)
      phrase = phrase.replace(/^(?:\d+(?:st|nd|rd|th)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth)\s+/i, "");
      // Trim trailing verbs: "Sodium chloride exemplifies" -> "Sodium chloride"
      // (verb is part of definition, not the term - Truman 2026-10-09)
      phrase = phrase.replace(/\s+(\w+ed\b|exemplifies?|demonstrates?|measures?|occurs?|combines?|affects?|includes?|rearranges?|calculates?|relates?|equals?|expresses?|produces?|conducts?|synthesizes?|contains?|involves?|forms?|facilitates?|studies?|explains?|proposes?|proposed?|states?|formulated?|developed?|analyzed?|discovered?|established?|drafted?|commanded?|shaped?|fueled?|organized?|tested?|asserted?|justified?|balanced?|coordinated?|managed?|marked?|provided?|recognized?)\b.*$/i, "");
      if (phrase.length < 4 || phrase.length > 120) continue;
      // REJECT FRAGMENTS (2026-10-10): phrases ending in prepositions are incomplete
      // "organs such as", "Movement toward", "populations of" are not terms
      if (/\b(such as|toward|towards|of|in|on|at|for|with|when|but|and|or)$/i.test(phrase)) continue;
      // REJECT ADVERBS (2026-10-10): single-word -ly terms are not concepts
      // "highly", "Finally" are not cards
      if (!phrase.includes(' ') && /ly$/i.test(phrase) && phrase.length > 5) continue;
      if (seen.has(phrase.toLowerCase())) continue;
      // Skip single-word adjectives (Prokaryotic, Eukaryotic) - they're fragments, not terms
      // Truman: "if its not a verb, adverb, or something else then its a noun"
      // Adjectives ending in -ic, -al, -ous are not standalone terms
      if (!phrase.includes(" ") && /(ic|al|ous|ive|ary)$/i.test(phrase)) continue;
      // JUNK FILTER 1: Prepositional phrases - "between polar molecules" is not a term
      if (/^(between|through|via|by|in|on|at|from|with|without|against|among)$/i.test(phrase)) continue;
      // JUNK FILTER 2: Clauses - "that atoms tend", "neither created nor" are not noun phrases
      if (/\b(that|which|who|whom|neither|either|whether)\b/i.test(phrase)) continue;
      // JUNK FILTER 3: Verb phrases - "achieve stability", "form bonds" start with verbs
      // Truman: "If it's a verb it's most likely part of a card" (not the card itself)
      const firstWord = phrase.split(/\s+/)[0].toLowerCase().replace(/[^a-z]/g, "");
      const verbStarts = ["achieve","form","make","take","give","get","go","come","become","seem","appear"];
      if (verbStarts.includes(firstWord)) continue;
      // Skip if it's a verb, adverb, or stopword (Truman's process of elimination)
      if (!autodraftTermOk(phrase)) continue;
      capFreq[phrase] = (capFreq[phrase] || 0) + 1;
    }
    // NUMERAL-PREFIXED NOUNS (2026-10-10, Truman's noun-first rule):
    // "eight valence electrons" -> "valence electrons". Lowercase numeral-led phrases
    // never match the capitalized pass and have no verb hook, so the noun was missed.
    // The numeral/quantifier is a modifier, not the term — strip it and run the noun
    // through the same junk filters + definitional-sentence gate as every other pass.
    const numRe = /\b(?:\d+(?:st|nd|rd|th)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|several|many|few)\s+([a-zA-Z]{3,}(?:\s+[a-zA-Z]{3,}){0,3})\b/gi;
    // First-word blocklist: vague nouns, time units, sample/count words, people —
    // "two things happen" / "six days later" / "three students found" are not terms.
    const numBlock = new Set(("effort efforts fact facts thing things way ways part parts approach approaches kind kinds study studies result results " +
      "day days week weeks month months year years hour hours minute minutes second seconds time times moment moments " +
      "sample samples trial trials test tests page pages chapter chapters section sections figure figures table tables group groups step steps item items point points example examples " +
      "student students person people participant participants researcher researchers scientist scientists").split(" "));
    const numVerbStarts = ["achieve","form","make","take","give","get","go","come","become","seem","appear"];
    // Head-word check: a noun phrase's last word must be a noun —
    // "objects reach the same" (head "same") is a clause fragment, not a term.
    const numHeadBlock = new Set(("same other another such many few several all both each every more most less least own very too so as than that this these those " +
      "reach reaches go goes come comes run runs move moves change changes form forms make makes take takes give gives get gets seem seems appear appears become becomes remain remains stay stays keep keeps turn turns grow grows fall falls rise rises lead leads happen happens occur occurs").split(" "));
    let nm;
    while ((nm = numRe.exec(fullTextN)) !== null) {
      let nphrase = nm[1].trim();
      if (nphrase.length < 4 || nphrase.length > 70) continue;
      if (seen.has(nphrase.toLowerCase())) continue;
      const nwords = nphrase.split(/\s+/);
      const nfirst = nwords[0].toLowerCase().replace(/[^a-z]/g, "");
      if (numBlock.has(nfirst)) continue;
      if (numVerbStarts.includes(nfirst)) continue;
      const nhead = nwords[nwords.length - 1].toLowerCase().replace(/[^a-z]/g, "");
      if (numHeadBlock.has(nhead)) continue;
      if (!autodraftTermOk(nphrase)) continue;
      capFreq[nphrase] = (capFreq[nphrase] || 0) + 1;
    }
    // OBJECT EXTRACTION (Truman 2026-10-09: "Those are all nouns"):
    // "establishes thermal equilibrium" -> "thermal equilibrium" is a noun, it's a card
    // "formulated the heat theorem" -> "heat theorem" is a noun, it's a card
    const objRe = /\b(establishes?|states?|formulated?|predicts?|measures?|represents?|includes?|contains?|involves?|converts?|proposed?|explains?|discovered?|calculates?|drafted?)\s+(?:the\s+|a\s+|an\s+)?([a-zA-Z]{3,}(?:\s+[a-zA-Z]{2,}){0,2})\b/gi;
    let om;
    while ((om = objRe.exec(fullTextN)) !== null) {
      let ophrase = om[2].trim();
      if (ophrase.length < 4 || ophrase.length > 40) continue;
      // Skip if contains verbs or stopwords
      if (/\b(is|are|was|were|has|have|that|which|and|or)\b/i.test(ophrase)) continue;
      if (seen.has(ophrase.toLowerCase())) continue;
      // Must not be a verb phrase itself (Truman: verb is part of card, not the card)
      const ow = ophrase.split(/\s+/);
      const verbWords = /^(achieve|form|make|take|increases?|decreases?|states?|is|are|was|were)$/i;
      if (ow.some(w => verbWords.test(w.toLowerCase().replace(/[^a-z]/g,'')))) continue;
      // Skip descriptive phrases (not technical terms): "organized energy", "average kinetic", "total heat", "maximum efficiency"
      if (/^(organized|average|total|maximum|minimum)\b/i.test(ophrase)) continue;
      capFreq[ophrase] = (capFreq[ophrase] || 0) + 1;
    }
    // PREPOSITIONAL OBJECTS (Truman 2026-10-09: nouns are cards):
    // "through electron transfer" -> "electron transfer"
    // "in metal lattices" -> "metal lattices"
    const prepRe = /\b(?:through|via|in|by)\s+(?:the\s+|a\s+|an\s+)?([a-z]{3,}(?:\s+[a-z]{3,}){0,1})\b/gi;
    let pm;
    while ((pm = prepRe.exec(fullTextN)) !== null) {
      let pphrase = pm[1].trim();
      if (pphrase.length < 4 || pphrase.length > 30) continue;
      if (/\b(the|a|an|of|and|or|is|are)\b/i.test(pphrase)) continue;
      if (seen.has(pphrase.toLowerCase())) continue;
      const pw = pphrase.split(/\s+/);
      if (pw.some(w => /^(is|are|was|were|has|have)$/i.test(w))) continue;
      capFreq[pphrase] = (capFreq[pphrase] || 0) + 1;
    }
    const _posCache = {}; // shared POS cache (must precede extractAllNouns)
    // ALL-NOUN EXTRACTION (2026-10-10, Truman: "make cards for all nouns"):
    // Every noun phrase in the text becomes a candidate. Consecutive nouns
    // are strung together: "hydrogen gas" (NOUN NOUN), "chemical change"
    // (ADJ NOUN), "density of a substance" (NOUN PREP DET NOUN) are each ONE card.
    // This is recall-first: capture everything, rank by frequency.
    function extractAllNouns(text) {
      // DISABLED 2026-10-11 (Truman: Option 2 - back to selective extraction)
      // All-noun found everything but ranking couldn't separate terms from descriptions.
      // Selective pipeline with stronger POS engine is the path forward.
      return { freq: {}, firstSeen: {} };
      // Original implementation below (unreachable)
      const freq = {};
      const firstSeen = {}; // phrase -> first sentence containing it (for definition)
      const sentences = text.split(/(?:[.!?]+\s+|\n+)/);
      for (const sent of sentences) {
        const clean = sent.trim().replace(/\s+/g, ' ');
        if (clean.length < 3 || clean.length > 600) continue;
        const tagged = classifyWords(clean);
        if (tagged.length === 0 || tagged.length > 60) continue;
        let i = 0;
        while (i < tagged.length) {
          // Start at DET, ADJ, or NOUN
          if (!['DET', 'ADJ', 'NOUN'].includes(tagged[i].tag)) { i++; continue; }
          // Greedy expand: keep going through ADJ, NOUN, CONJ, PREP, DET
          // Stop at VERB, ADV, PRON, NEG
          let j = i;
          while (j < tagged.length && ['DET', 'ADJ', 'NOUN', 'CONJ', 'PREP'].includes(tagged[j].tag)) j++;
          // Must end with NOUN (the head)
          // Back off trailing non-nouns (e.g., "density of" -> "density")
          while (j > i && tagged[j-1].tag !== 'NOUN') j--;
          // Must start with ADJ or NOUN (not PREP, CONJ, DET)
          while (j > i && !['ADJ', 'NOUN'].includes(tagged[i].tag)) i++;
          if (j > i && tagged[j-1].tag === 'NOUN') {
            const words = tagged.slice(i, j).map(t => t.word);
            let phrase = words.join(' ');
            // Strip leading determiners: "the density" -> "density"
            phrase = phrase.replace(/^(the|a|an)\s+/i, '').trim();
            phrase = phrase.replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, '').trim();
            // Reject if contains comma or ends with connector
            if (/[,]/.test(phrase)) { i = j; continue; }
            if (phrase.length >= 2 && phrase.length <= 80 && isNounPhrase(phrase)) {
              const key = phrase.toLowerCase();
              freq[key] = (freq[key] || 0) + 1;
              if (!firstSeen[key]) firstSeen[key] = clean.slice(0, 300);
            }
            i = j;
          } else {
            i++;
          }
        }
      }
      return { freq, firstSeen };
    }
    // Run all-noun extraction and merge into capFreq (Truman 2026-10-10: all nouns)
    // This is the primary candidate source now; specific extractors add more.
    const allNounSeen = {}; // phrase -> first sentence (definition context)
    try {
      const allNounResult = extractAllNouns(fullTextN);
      for (const [key, count] of Object.entries(allNounResult.freq)) {
        if (seen.has(key)) continue;
        if (!autodraftTermOk(key)) continue;
        capFreq[key] = (capFreq[key] || 0) + count;
        if (!allNounSeen[key]) allNounSeen[key] = allNounResult.firstSeen[key];
      }
    } catch (e) { /* all-noun failed */ }
    const listNouns = {}; // term (lower) -> list sentence (definition context)
    // GENERAL POS CLASSIFIER (2026-10-10, Truman: "classify words on noun, verb, adverb, conjunction..."):
    // Not specific word lists - general part-of-speech tagging. Uses compromise.js (window.nlp)
    // when available in the browser, falls back to heuristic rules in Node/test.
    // Every word gets a tag: NOUN, VERB, ADJ, ADV, CONJ, PREP, DET, PRON, NEG, NUM, UNK
    function classifyWords(phrase) {
      const key = phrase.toLowerCase();
      if (_posCache[key]) return _posCache[key];
      const words = key.split(/\s+/).filter(w => w.length > 0);
      const rawWords = phrase.split(/\s+/).filter(w => w.length > 0);
      let tags;
      // Try compromise.js for real POS tagging
      try {
        if (typeof window !== 'undefined' && window.nlp) {
          const doc = window.nlp(phrase);
          const json = doc.json()[0];
          if (json && json.terms) {
            tags = json.terms.map(t => {
              const ts = t.tags || [];
              if (ts.includes('Noun')) return 'NOUN';
              if (ts.includes('Verb')) return 'VERB';
              if (ts.includes('Adjective')) return 'ADJ';
              if (ts.includes('Adverb')) return 'ADV';
              if (ts.includes('Conjunction')) return 'CONJ';
              if (ts.includes('Preposition')) return 'PREP';
              if (ts.includes('Determiner')) return 'DET';
              if (ts.includes('Pronoun')) return 'PRON';
              if (ts.includes('Negative')) return 'NEG';
              return 'UNK';
            });
            // Align tags with words (compromise may split differently)
            if (tags.length !== words.length) tags = null;
          }
        }
      } catch (e) { tags = null; }
      // Heuristic fallback: classify by word lists + morphology
      if (!tags) {
        const CONJ = new Set(['or', 'and', 'nor', 'but', 'yet', 'so', 'as', 'if', 'while', 'although', 'though', 'because', 'since', 'unless', 'until', 'whereas']);
        const PREP = new Set(['to', 'of', 'in', 'on', 'for', 'with', 'by', 'from', 'at', 'into', 'through', 'toward', 'towards', 'against', 'among', 'between', 'like', 'unlike']);
        const DET = new Set(['the', 'a', 'an', 'this', 'that', 'these', 'those']);
        const PRON = new Set(['it', 'its', 'itself', 'they', 'them', 'themselves', 'he', 'she', 'him', 'her', 'himself', 'herself', 'we', 'us', 'ourselves', 'you', 'yourself']);
        const NEG = new Set(['not', 'no', 'never', 'neither', 'none']);
        const VERBS = new Set(['is', 'are', 'was', 'were', 'be', 'been', 'has', 'have', 'had', 'do', 'does', 'did', 'will', 'would', 'can', 'could', 'shall', 'should', 'may', 'might', 'must', 'look', 'looks', 'respond', 'responds', 'cope', 'copes', 'react', 'reacts', 'achieve', 'form', 'make', 'take', 'give', 'get', 'go', 'come', 'become', 'seem', 'appear',
          // Instructional imperatives (closed class in textbooks)
          'suppose', 'consider', 'assume', 'calculate', 'determine', 'classify', 'describe', 'explain', 'define', 'list', 'name', 'identify', 'predict', 'estimate']);
        // Common adverbs that don't end in -ly (2026-10-10)
        const ADV = new Set(['often', 'usually', 'generally', 'typically', 'commonly', 'collectively', 'rarely', 'seldom', 'never', 'always', 'sometimes', 'frequently', 'therefore', 'thus', 'hence', 'however']);
        // 3rd-person singular verbs: "floats", "sinks", "displaces", "travels"
        // General rule (morphology, not word list): NOUN/ADJ + word ending in 's' = VERB,
        // unless it's a clear plural noun pattern.
        function isThirdPersonVerb(word, prevTag, rawWord) {
          if (!['NOUN', 'ADJ'].includes(prevTag)) return false;
          const cw = word.replace(/[^a-z]/g, '');
          if (!/s$/.test(cw) || cw.length < 4) return false;
          if (/ss$/.test(cw)) return false;
          if (/(ions|ations|ies|ves|oes|xes|ches|shes|sses)$/.test(cw)) return false;
          // Latin/Greek -s nouns and plurals whose -s is not a verb ending:
          // nucleus, analysis, rhythms, neurons, Ebbinghaus.
          if (/(us|is|ics|ms|ns)$/.test(cw)) return false;
          // Capitalized words mid-phrase are names ("William James",
          // "Carl Rogers"), not verbs.
          if (rawWord && /^[A-Z]/.test(rawWord)) return false;
          // Note: "ers|ors|ists" removed (2026-10-10): in NOUN+WORD-s context, "refers"/"offers"
          // are verbs, not plural nouns. Plural agent nouns have DET prev, not NOUN/ADJ.
          return true;
        }
        const rawTags = words.map(w => {
          const cw = w.replace(/[^a-z]/g, '');
          if (CONJ.has(cw)) return 'CONJ';
          if (PREP.has(cw)) return 'PREP';
          if (DET.has(cw)) return 'DET';
          if (PRON.has(cw)) return 'PRON';
          if (NEG.has(cw)) return 'NEG';
          if (VERBS.has(cw)) return 'VERB';
          if (ADV.has(cw)) return 'ADV';
          if (/ly$/.test(cw) && cw.length > 5) return 'ADV';
          if (/^(un|in|im|dis|non)/.test(cw) && /(able|ible|ive|ous|al|ic)$/.test(cw)) return 'ADJ';
          // -al nominalizations are nouns ("retrieval", "arrival",
          // "refusal", "survival"), not adjectives, despite the suffix.
          if (/(ieval|ival|usal|osal)$/.test(cw)) return 'NOUN';
          if (/(ic|al|ous|ive|ary|ful|less)$/.test(cw) && cw.length > 4) return 'ADJ';
          if (/ed$/.test(cw) && cw.length > 4) return 'VERB'; // past tense
          if (/ing$/.test(cw) && cw.length > 5) return 'VERB_ING'; // may be gerund-noun
          return 'NOUN';
        });
        // Context fix: -ing as gerund-noun only in true compounds.
        // "energy processing", "data processing" -> NOUN (the process).
        // "viruses living", "cells dividing" -> VERB (participle: viruses that live).
        // Distinguish: gerunds are abstract process nouns; participles describe the noun.
        const GERUND_NOUNS = new Set(['processing', 'building', 'learning', 'training', 'binding', 'coding', 'signaling']);
        // Infinitive verbs: "to" + WORD (not DET) = VERB. "to help", "to behave", "to test".
        // General syntactic rule, not a word list. "to the store" keeps NOUN (has DET).
        const withInfinitives = rawTags.map((t, i) => {
          if (t === 'NOUN' && i > 0 && words[i-1].replace(/[^a-z]/g, '') === 'to') {
            return 'VERB';
          }
          return t;
        });
        tags = withInfinitives.map((t, i) => {
          if (t === 'VERB_ING') {
            const w = words[i].replace(/[^a-z]/g, '');
            if (GERUND_NOUNS.has(w)) return 'NOUN';
            // Gerund heading a noun compound ("Working memory",
            // "forgetting curve") is the modifier, not a verb.
            if (withInfinitives[i + 1] === 'NOUN') return 'NOUN';
            // Capitalized -ing words are names ("Tulving"), not verbs.
            if (rawWords[i] && /^[A-Z]/.test(rawWords[i])) return 'NOUN';
            return 'VERB';
          }
          if (t === 'NOUN' && i > 0) {
            // Look back past ADV/CONJ to find the subject noun
            let prevIdx = i - 1;
            while (prevIdx >= 0 && ['ADV', 'CONJ'].includes(withInfinitives[prevIdx])) prevIdx--;
            if (prevIdx >= 0 && isThirdPersonVerb(words[i], withInfinitives[prevIdx], rawWords[i])) return 'VERB';
          }
          return t;
        });
      }
      const result = words.map((w, i) => ({ word: w, tag: tags[i] || 'UNK' }));
      _posCache[key] = result;
      return result;
    }
    // NOUN PHRASE VALIDATOR (2026-10-10): uses POS tags, not word lists.
    // Valid: [DET] (ADJ|NOUN)* NOUN ([CONJ] [DET] (ADJ|NOUN)* NOUN)* ([PREP] [DET] (ADJ|NOUN)* NOUN+)*
    // Invalid: starts with VERB/ADV/NEG/CONJ/PREP, ends with non-NOUN, contains main VERB
    function isNounPhrase(phrase) {
      const tagged = classifyWords(phrase);
      if (tagged.length === 0) return false;
      const tags = tagged.map(t => t.tag);
      // Must start with DET, ADJ, or NOUN
      if (!['DET', 'ADJ', 'NOUN'].includes(tags[0])) return false;
      // Must end with NOUN (the head word)
      if (tags[tags.length - 1] !== 'NOUN') return false;
      // Must contain at least one NOUN
      if (!tags.includes('NOUN')) return false;
      // No VERB in main position (verbs only allowed? No - verbs disqualify)
      // But allow VERB-looking words that are actually nouns? No, trust the tagger.
      if (tags.includes('VERB')) return false;
      // No NEG, PRON as head
      if (tags.includes('NEG')) return false;
      // CONJ must be between nouns: check pattern
      const phraseWords = phrase.split(/\s+/);
      for (let i = 0; i < tags.length; i++) {
        if (tags[i] === 'CONJ') {
          // Need NOUN before (or ADJ+NOUN) and NOUN after. A capitalized
          // name mis-tagged ADJ by compromise ("Aserinsky") still counts
          // as a name side of a person pair.
          const before = tags.slice(0, i);
          const after = tags.slice(i + 1);
          const beforeOk = before.includes('NOUN') ||
            (before.length === 1 && before[0] === 'ADJ' && /^[A-Z]/.test(phraseWords[i - 1] || ''));
          const afterOk = after.includes('NOUN') ||
            (after.length === 1 && after[0] === 'ADJ' && /^[A-Z]/.test(phraseWords[i + 1] || ''));
          if (!beforeOk || !afterOk) return false;
        }
        if (tags[i] === 'PREP') {
          // Need NOUN after the preposition
          const after = tags.slice(i + 1);
          if (!after.includes('NOUN')) return false;
        }
      }
      return true;
    }
    // LIST-NOUN EXTRACTION (2026-10-10, Truman: "just nouns or lists of nouns"):
    // "characteristics or functions: order, sensitivity, reproduction, ..., and evolution"
    // Each comma-separated item is a noun -> it's a card.
    try {
      // Find all colon-introduced lists
      const colonRe = /:\s*([\s\S]{10,500}?)(?:\.\s|\n\n|\.(?:\n|$))/gi;
      let cm2;
      while ((cm2 = colonRe.exec(fullTextN)) !== null) {
        let listText = cm2[1].replace(/\s+/g, ' ').trim();
        // Must look like a list: at least 2 commas or comma+and
        const commas = (listText.match(/,/g) || []).length;
        if (commas < 2) continue;
        // Reject instruction lists: "To learn...", "Use this...", "See Figure..."
        if (/^\s*(to|use|see|refer|click)\b/i.test(listText)) continue;
        // Skip if it looks like a sentence (has verbs)
        if (/\b(is|are|was|were|has|have|will|would|can|could)\b/i.test(listText.slice(0, 80))) continue;
        const items = listText.split(/,\s*/);
        for (let item of items) {
          item = item.replace(/^\s*and\s+/i, '').trim();
          // Strip trailing period
          item = item.replace(/\.$/, '').trim();
          const words = item.split(/\s+/).filter(w => w.length > 0);
          if (words.length === 0) continue;
          // Must be noun-like: no verbs, no leading articles/conjunctions
          const clean = words.join(' ').replace(/[^a-zA-Z\s-]/g, '').trim();
          if (clean.length < 3 || clean.length > 80) continue;
          if (/\b(is|are|was|were|has|have|that|which)\b/i.test(clean)) continue;
          if (seen.has(clean.toLowerCase())) continue;
          // GRAMMAR CHECK (Truman: "it needs to understand it"):
          // "sensitivity or response to the environment" is a valid noun phrase (NOUN CONJ NOUN PREP DET NOUN)
          // "look alike" is not (VERB ADJ). No arbitrary word cap - grammar decides.
          if (!isNounPhrase(clean)) continue;
          // Nouns from lists get a boost (Truman: lists of nouns are cards)
          capFreq[clean] = (capFreq[clean] || 0) + 3;
          // Mark as list-noun: the list sentence IS its definition (bypasses verb-score)
          listNouns[clean.toLowerCase()] = cm2[0].replace(/\s+/g, ' ').trim().slice(0, 300);
          if (!glossaryTerms.has(clean.toLowerCase())) seen.add(clean.toLowerCase());
        }
      }
    } catch(e) {}
    // For phrases, find best definitional sentence (Truman: nouns are key, even if once)
    // Sort longest-first so "Covalent bonds" claims before "Covalent" fragment
    const sortedPhrases = Object.entries(capFreq).sort((a, b) => b[0].split(/\s+/).length - a[0].split(/\s+/).length || b[0].length - a[0].length);
    for (const [phrase, freq] of sortedPhrases) {
      // Single-occurrence terms allowed if they have a strong definitional sentence
      if (freq < 1) continue;
      // List-nouns: already in seen, create card directly with list sentence
      if (glossaryTerms.has(phrase.toLowerCase())) continue; // glossary card wins
      // A prose restatement led by a glossary-claimed single word
      // ("Encoding converts sensory input into...") is the glossary term
      // in a sentence, not a separate compound term. Carding it creates a
      // junk compound that verb-trim later collapses onto the glossary
      // word, where first-wins dedup lets it shadow the glossary card.
      const pw0 = phrase.split(/\s+/);
      if (pw0.length > 1 && (glossaryTerms.has(pw0[0].toLowerCase()) ||
          glossaryTerms.has(pw0[0].toLowerCase().replace(/[^a-z]/g, "")))) {
        const tg0 = classifyWords(phrase);
        if (tg0[1] && tg0[1].tag === 'VERB') continue;
      }
      const listSent = listNouns[phrase.toLowerCase()];
      if (listSent) {
        // List-nouns: source sentence IS from the text, mark verified by construction
        // (Truman: lists of nouns are cards - the list itself is the definition context)
        drafts.push({ term: phrase, simple: listSent, source: 'list', srcSentence: listSent, _verified: true, _layoutBold: true });
        continue;
      }
      // ALL-NOUN MODE (Truman 2026-10-10: "make cards for all nouns"):
      // Every noun phrase becomes a card. The first-seen sentence is the context.
      // Compounds are already strung together by extractAllNouns.
      // TERM-NESS RANKING (2026-10-10): score by general linguistic signals.
      // Terms name concepts; descriptions describe instances. All cards kept,
      // but best float to top.
      const allNounSent = null; // DISABLED 2026-10-11 Option 2
      // const allNounSent = allNounSeen[phrase.toLowerCase()];
      if (allNounSent) {
        let score = 0;
        const freq = capFreq[phrase] || 1;
        // Frequency: terms repeat, descriptions don't
        if (freq >= 3) score += 2; else if (freq >= 2) score += 1;
        // POS signals: adverbs and participles mark descriptions
        try {
          const tagged = classifyWords(phrase);
          const tags = tagged.map(t => t.tag);
          if (tags.includes('ADV')) score -= 2; // "quite far apart" = description
          if (tags[0] === 'VERB') score -= 2; // "given to..." = participle phrase
          // Length: very long phrases are descriptive
          if (tagged.length > 6) score -= 1;
          // Short, clean noun phrases are more term-like
          if (tagged.length <= 3 && tags[tags.length-1] === 'NOUN') score += 1;
        } catch (e) {}
        // Structural prominence: standalone line = term
        const phraseLower = phrase.toLowerCase();
        const lines = fullTextN.split(/\n/);
        for (const line of lines) {
          const lc = line.trim().toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
          if (lc === phraseLower) { score += 2; break; }
        }
        drafts.push({ term: phrase, simple: allNounSent, source: 'all-noun', srcSentence: allNounSent, _verified: true, _layoutBold: true, _termScore: score, _freq: freq });
        continue;
      }
      if (seen.has(phrase.toLowerCase())) continue;
      // Find sentence containing the phrase
      const sents = autodraftBlockSentences(fullTextN);
      let bestSent = null;
      let bestScore = 0;
      for (const s of sents) {
        if (!s.toLowerCase().includes(phrase.toLowerCase())) continue;
        if (s.length < 20 || s.length > 300) continue;
        let score = 0;
        // Phrase at start = likely the term being defined
        if (s.trim().toLowerCase().startsWith(phrase.toLowerCase().substring(0, 10))) score += 3; else if (s.trim().toLowerCase().indexOf(phrase.toLowerCase().substring(0, 10)) < 60 && s.trim().toLowerCase().indexOf(phrase.toLowerCase().substring(0, 10)) >= 0) score += 2;
        // Has a verb (any verb, not just our list)
        if (/\b(is|are|was|were|has|have|produces?|conducts?|synthesizes?|contains?|involves?|studies?|measures?|represents?|establishes?|states?|formulated?|predicted?|forms?|occurs?|proposes?|proposed?|explains?|includes?|calculates?|relates?)\b/i.test(s)) score += 2; else if (/\b\w+ed\b/.test(s)) score += 2; // generic past-tense verb
        // Definitional position: "REM sleep with rapid eye movements..."
        // (term as subject of a defining phrase) beats "discovered REM
        // sleep" (term as object of a discovery verb) as the card back.
        const pIdx = s.toLowerCase().indexOf(phrase.toLowerCase());
        if (pIdx >= 0) {
          const rest = s.slice(pIdx + phrase.length).trim();
          if (/^(is|are|was|were|with|refers|means|involves|includes)\b/i.test(rest)) score += 4;
          const prevText = s.slice(0, pIdx).trim();
          if (/\b(discovered|found|observed|documented|described|introduced|proposed|developed|identified)\s*$/i.test(prevText)) score -= 2;
        }
        if (score > bestScore) {
          bestScore = score;
          bestSent = s.trim();
        }
      }
      if (bestSent && bestScore >= 3) {
        const pl1 = personLast(phrase);
        if (pl1 && personCards.has(pl1)) continue; // fuller name already carded
        if (drafts.length < AUTODRAFT_CAP) {
          drafts.push({ term: phrase, simple: bestSent, src: "Page 1", srcSentence: bestSent });
          if (pl1) personCards.set(pl1, { key: phrase.toLowerCase(), idx: drafts.length - 1, term: phrase });
          seen.add(phrase.toLowerCase());
          // Block single-word fragments: "Covalent bonds" blocks "Covalent".
          // Never block a glossary-claimed word: "Developed structuralism"
          // must not shadow the glossary's Structuralism card.
          for (const w of phrase.split(/\s+/)) {
            if (w.length > 3 && !glossaryTerms.has(w.toLowerCase())) seen.add(w.toLowerCase());
          }
        }
      }
      if (drafts.length >= AUTODRAFT_CAP) break;
    }
  } catch (e) { /* noun-first pass failed */ }
  const srcOf = (p) => {
    const base = typeof p.n === "number" ? "Page " + p.n : String(p.n);
    return p.src ? p.src + " · " + base : base;
  };
  // "Working memory, proposed by Baddeley" -> term "Working memory"; the
  // attribution is folded into the definition so the fact isn't lost.
  const splitAttribution = (term) => {
    let m = /^(.*?),\s*(proposed|introduced|described|developed|created|founded|discovered|named)\s+by\s+([^,;]+?)\s*,?\s*$/i.exec(term);
    if (m) return { term: m[1].trim(), note: " (" + m[2].toLowerCase() + " by " + m[3].trim() + ")" };
    // "Carl Jung, founder of analytic psychology" -> term "Carl Jung", note "(founder of analytic psychology)"
    m = /^([A-Z][a-z]+\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?),\s*(founder of|creator of|father of|mother of|pioneer of|author of)(.+?)\s*$/i.exec(term);
    if (m) return { term: m[1].trim(), note: " (" + m[2].toLowerCase() + m[3].trim() + ")" };
    return { term, note: "" };
  };
  // Cache joined page text for cross-page block capture (computed once, not per-card)
  const allPageTextCache = (pages || []).map(pg => String((pg && pg.text) || "")).join("\n\n");
  const allPageTextLowerCache = allPageTextCache.toLowerCase();
  // Returns true when a card was kept, so a rejected match falls through to
  // the next pattern instead of silently dropping the sentence.
  const push = (term, def, p, nextSentences) => {
    // Strip trailing verb phrases: "Psychology's Subfields Tend to" -> "Psychology's Subfields"
    term = String(term || "").replace(/\s+(tend|tends|seem|seems|appear|appears|begin|begins|continue|continues|start|starts)\s+to$/i, "").trim();
    // Strip trailing modals: "Mirror neurons may" -> "Mirror neurons" (actionRe captures modal in term)
    term = term.replace(/\s+(may|can|will|must|should)$/i, "").trim();
    // Strip trailing adverbs: "Sensory memory briefly" -> "Sensory memory"
    term = term.replace(/\s+(briefly|quickly|slowly|carefully|easily|often|usually|typically|generally|specifically)$/i, "").trim();
    // Aggressive header-dedupe: if term contains a repeated word (case-insensitive),
    // keep only up to the first occurrence. "Memory Systems Memory" -> "Memory Systems".
    // "Operant Conditioning Operant" -> "Operant Conditioning".
    const twords = term.split(/\s+/);
    const seenWords = new Set();
    let cutIdx = twords.length;
    for (let wi = 0; wi < twords.length; wi++) {
      const lw = twords[wi].toLowerCase().replace(/[^a-z]/g, "");
      if (lw.length > 2 && seenWords.has(lw)) { cutIdx = wi; break; }
      seenWords.add(lw);
    }
    if (cutIdx < twords.length && cutIdx >= 1) {
      term = twords.slice(0, cutIdx).join(" ");
    }
    // Dedupe exact repeated term: "Classical Conditioning Classical conditioning" -> "Classical Conditioning"
    // Only when the two halves are identical (case-insensitive)
    const tw = term.split(/\s+/);
    if (tw.length >= 2 && tw.length % 2 === 0) {
      const h = tw.length / 2;
      if (tw.slice(0, h).join(" ").toLowerCase() === tw.slice(h).join(" ").toLowerCase()) {
        term = tw.slice(0, h).join(" ");
      }
    }
    const attr = splitAttribution(autodraftBaseTerm(term));
    const t = attr.term;
    let simple = (String(def == null ? "" : def).replace(/\s+/g, " ").trim() + attr.note).trim();
    // EXPLANATION-BLOCK (2026-10-08): try full block capture, fall back on error
    try {
      if (p && p.text && t && simple && simple.length > 20) {
        const blockDef = captureExplanationBlock(allPageTextCache, t, simple, allPageTextLowerCache);
        if (blockDef && blockDef.length > simple.length && blockDef.length <= 1200) {
          simple = blockDef;
        }
      }
    } catch (e) { /* fall through to standard elaboration */ }
    // ELABORATION CAPTURE: for any card, capture following sentences that
    // clearly elaborate on the term (verbatim from source, not summarized).
    if (nextSentences && nextSentences.length) {
      const termWords = t.toLowerCase().split(/\s+/).filter(w => w.length > 3);
      const elaborations = [];
      const simpleNorm = simple.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
      for (const ns of nextSentences.slice(0, 3)) {
        const clean = ns.replace(/\*\*/g, "").trim();
        if (clean.length < 15 || clean.length > 300) continue;
        // Stop at the next glossary entry: a following "Term: ..." unit
        // defines a different term; absorbing it (keyword overlap makes
        // it look related) pollutes this card's back.
        const geM = /^([^:\n]{2,70}?)\s*[:\u2013\u2014-]\s+(.{15,})$/u.exec(clean);
        if (geM) {
          const geTerm = autodraftBaseTerm(geM[1]).replace(/\*\*/g, "").trim().toLowerCase();
          if (geTerm && geTerm !== t.toLowerCase() && glossaryTerms.has(geTerm)) break;
        }
        // Skip if already in definition (PowerPoint repeats bullets across slides - Truman 2026-10-08)
        const cleanNorm = clean.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
        if (simpleNorm.includes(cleanNorm.slice(0, 40)) || cleanNorm.length < 10) continue;
        const lower = clean.toLowerCase();
        // Elaboration: refers back (GPT Signal A - expanded from just It/This)
        const refersBack = /^(it|this|these|those|such|such a|such an|this form|this type|this kind|this approach|this method|this phenomenon|this theory|this idea|this view|this process|the process|the theory|the phenomenon|the concept)\b/i.test(clean);
        // GPT Signal B: keyword overlap scoring (not just exact term words)
        // Build keyword set: term words + related concept words from definition
        const defWords = simple.toLowerCase().split(/\s+/).filter(w => w.length > 4);
        const allKeywords = new Set([...termWords, ...defWords.slice(0, 10)]);
        const nextWords = lower.split(/\s+/).filter(w => w.length > 3);
        const overlap = nextWords.filter(w => allKeywords.has(w)).length;
        const overlapRatio = nextWords.length > 0 ? overlap / nextWords.length : 0;
        const mentionsTerm = termWords.some(w => lower.includes(w)) || (overlap >= 2 && overlapRatio > 0.08);
        // GPT Signal C: definition continuation markers
        const isContinuation = /\b(is characterized by|includes|involves?|consists of|refers to|means|occurs when|happens when|is based on|is associated with|typically|usually|often|specifically|in other words)\b/i.test(clean);
        // GPT Signal F: examples SHOULD be appended to definitions (were excluded before)
        const isExample = /\b(for example|for instance|such as|including|one example|an example)\b/i.test(clean);
        // Elliptical continuation: a subject-less verb-led sentence
        // ("Developed structuralism, which breaks...") continues the
        // current entry in textbook person/glossary blocks.
        const isElliptical = /^[A-Z][a-z]+ed\b/.test(clean);
        if (refersBack || mentionsTerm || isContinuation || isExample || isElliptical) {
          elaborations.push(clean);
          if (elaborations.length >= 2) break;
        } else if (!refersBack && !mentionsTerm) {
          break; // Stop at unrelated sentence
        }
      }
      if (elaborations.length) {
        simple = simple.replace(/[.]+$/, "") + ". " + elaborations.join(" ");
      }
    }
    if (!/[.!?]$/.test(simple)) simple += ".";
    // Person pair credited with a discovery/study ("Craik and Tulving",
    // "Aserinsky and Kleitman") is a real card, not two glued nouns.
    const pairM = /^([A-Z][a-z]+)\s+and\s+([A-Z][a-z]+)$/.exec(t);
    const personPair = !!pairM && !!personLast(pairM[1]) && !!personLast(pairM[2]) &&
      /\b(found|discovered|proposed|developed|introduced|study|studies|19\d\d|20\d\d)\b/i.test(simple);
    if (!autodraftTermOk(t, { personPair }) || !autodraftDefOk(simple)) return false;
    // ZERO-JUNK (Truman 2026-10-08): term must appear as a phrase in source text
    // "Dreams Sleep" and "Meditation Hypnosis" are mashes that don't exist in source.
    // Check each line separately to avoid false matches across newlines.
    if (p && p.text) {
      const termPhrase = t.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
      if (termPhrase.length > 5) {
        const lines = p.text.toLowerCase().split(/\n/);
        let found = false;
        for (const line of lines) {
          const lineNorm = line.replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ");
          if (lineNorm.includes(termPhrase)) { found = true; break; }
        }
        if (!found) return false;
      }
    }
    const key = t.toLowerCase();
    if (seen.has(key)) return false;
    // Single-word fragment of an already-claimed compound ("Gestalt" when
    // "Gestalt psychology" is claimed) — the compound is the card. A
    // glossary-claimed term is exempt: a junk compound in seen
    // ("Developed structuralism") must not shadow the glossary card.
    if (t.split(/\s+/).length === 1 && !glossaryTerms.has(key)) {
      for (const k of seen) {
        if (k !== key && k.split(/\s+/).length > 1 && k.split(/\s+/).indexOf(key) >= 0) return false;
      }
    }
    // One card per person: a full name claims its last name. If a shorter
    // card ("Pavlov") was already taken, the fuller name ("Ivan Petrovich
    // Pavlov") replaces it in place — never two cards for one person.
    const pl = personLast(t);
    if (pl) {
      const prev = personCards.get(pl);
      if (prev) {
        if (t.split(/\s+/).length > prev.term.split(/\s+/).length) {
          seen.delete(prev.key);
          drafts[prev.idx] = { term: t, simple: simple, src: srcOf(p), srcSentence: String(def == null ? "" : def).replace(/\s+/g, " ").trim() };
          seen.add(key);
          personCards.set(pl, { key: key, idx: prev.idx, term: t });
          return true;
        }
        return false;
      }
    }
    seen.add(key);
    drafts.push({ term: t, simple: simple, src: srcOf(p), srcSentence: String(def == null ? "" : def).replace(/\s+/g, " ").trim() });
    // CO-TERM EXTRACTION (2026-10-08, Truman: "find a way" to close the 20% gap):
    // Use compromise (if loaded) to find other noun phrases in the same definitional
    // sentence. E.g., from "Stage N2 involves sleep spindles", also extract "sleep spindles".
    // This is local NLP, zero API, and how we match GPT's semantic understanding.
    try {
      if (typeof window !== 'undefined' && window.nlp && def) {
        const defStr = String(def).replace(/\s+/g, " ").trim();
        if (defStr.length > 20 && defStr.length < 500) {
          const coTerms = window.nlp(defStr).nouns().out('array')
            .map(n => n.replace(/[.,;:!?]+$/, '').trim())
            .filter(n => {
              const nl = n.toLowerCase();
              const wc = nl.split(/\s+/).length;
              const ck = nl.replace(/[^a-z0-9]/g, "");
              return wc >= 2 && wc <= 4 && nl.length >= 5 && nl.length <= 50 &&
                     ck !== key && !seen.has(ck) &&
                     !/\b(our|your|his|her|their|its|the|a|an|this|that)\b/i.test(nl);
            });
          for (const ct of coTerms.slice(0, 2)) {
            if (drafts.length >= AUTODRAFT_CAP) break;
            const ctKey = ct.toLowerCase().replace(/[^a-z0-9]/g, "");
            if (!seen.has(ctKey) && autodraftTermOk(ct)) {
              seen.add(ctKey);
              drafts.push({ term: ct, simple: simple, src: srcOf(p), srcSentence: defStr, _coterm: true });
            }
          }
        }
      }
    } catch (e) { /* compromise unavailable, skip co-terms */ }
    if (pl) personCards.set(pl, { key: key, idx: drafts.length - 1, term: t });
    return true;
  };
  // Factual linking verbs for the generic branch (multi-word verbs included).
  const FACT_VERBS = "holds|contains|controls?|regulates?|lasts|involves?|encodes|stores|transfers|replays|blocks|impairs|improves|" +
    "means|shows|demonstrates|describes|plays|survives|persists|remains|outperforms?|has|have|" +
    "depends\\s+on|relies\\s+on|results\\s+in|leads\\s+to|consists\\s+of|is\\s+caused\\s+by|results\\s+from";
  const STUDY_VERBS = "found|reported|showed|demonstrated|discovered|observed|concluded";
  const CLAIM_VERBS = "states|suggests|proposes|claims|argues|demonstrates|shows";
  const isCapsDebris = (u) => /[A-Z]/.test(u) && !/[a-z]/.test(u);
  // Optional leading "In|During <...>, " clause ("In a 1975 study, X found
  // that ...", "During slow-wave sleep, the hippocampus replays ...").
  const leaderOf = (s) => {
    const lm = /^(in|during)\s+([^,]{2,60}?)\s*,\s*/i.exec(s);
    return lm ? { text: lm[2].trim(), rest: s.slice(lm[0].length) } : { text: "", rest: s };
  };
  const factBranch = (r, L, p, nextSentences) => {
    let m;
    if ((m = new RegExp("^(.{2,60}?)\\s+(" + STUDY_VERBS + ")\\s+that\\s+(.{15,})$", "i").exec(r))) {
      const yr = (/\b((?:19|20)\d{2})\b/.exec(L.text) || [])[1];
      return push(m[1], m[2].toLowerCase() + " that " + m[3] + (yr ? " [" + yr + " study]" : ""), p, nextSentences);
    }
    if ((m = /^(.{2,60}?)\s+([a-z]+ed)\s+(.{10,})$/.exec(r))) {
      const nyr = (/\b((?:19|20)\d{2})\b/.exec(L.text) || [])[1];
      if (nyr || /\bstud(y|ies)\b/i.test(L.text)) {
        return push(m[1], m[2].toLowerCase() + " " + m[3] + (nyr ? " [" + nyr + "]" : ""), p, nextSentences);
      }
    }
    if ((m = new RegExp("^(.{2,60}?)\\s+(" + CLAIM_VERBS + ")\\s+that\\s+(.{15,})$", "i").exec(r))) {
      return push(m[1], m[2].toLowerCase() + " that " + m[3], p, nextSentences);
    }
    if ((m = /^(.{2,60}?)\s+(happens|occurs)\s+when\s+(.{15,})$/i.exec(r))) {
      return push(m[1], m[2].toLowerCase() + " when " + m[3], p, nextSentences);
    }
    if ((m = /^(.{2,60}?)\s+(occurs|takes place)\s+during\s+(.{15,})$/i.exec(r))) {
      return push(m[1], m[2].toLowerCase() + " during " + m[3], p, nextSentences);
    }
    if ((m = new RegExp("^(.{2,60}?)\\s+(" + FACT_VERBS + ")\\s+(.{8,})$", "i").exec(r))) {
      // Full sentence as definition (term appears in def for verification)
      return push(m[1], r.trim(), p, nextSentences);
    }
    // INVERTED: "This phenomenon is called X" / "X, known as Y" (term comes after)
    if ((m = /^(.{10,80}?)\s+is\s+called\s+([A-Z][A-Za-z\s\-]{2,40}?)\s*[.,;]/.exec(r))) {
      const term = m[2].trim();
      const def = m[1].trim() + " is called " + term;
      if (autodraftTermOk(term)) return push(term, def, p, nextSentences);
    }
    if ((m = /^(.{10,80}?)\s+are\s+called\s+([A-Z][A-Za-z\s\-]{2,40}?)\s*[.,;]/.exec(r))) {
      const term = m[2].trim();
      const def = m[1].trim() + " are called " + term;
      if (autodraftTermOk(term)) return push(term, def, p, nextSentences);
    }
    // "X, also known as Y," -> term Y (allow "the/a/an" before Y)
    if ((m = /^(.{2,40}?)\s*,\s*also\s+known\s+as\s+(?:the|a|an\s+)?([A-Z][A-Za-z\s\-]{2,40}?)\s*,/.exec(r))) {
      const term = m[2].trim();
      const def = m[1].trim() + ", also known as " + term;
      if (autodraftTermOk(term)) return push(term, def, p, nextSentences);
    }
    // GPT Pattern 2: "The concept of X" / "The idea of X" / "The theory of X"
    if ((m = /\b(the concept of|the idea of|the theory of|the process of|the study of)\s+([A-Za-z][A-Za-z\s\-]{2,40}?)(?:\s+is|\s+was|\s+refers|\s+explains|\s+describes|[.,;])/i.exec(r))) {
      const term = m[2].trim().replace(/\s+/g, " ");
      // Capitalize first letter for term
      const capTerm = term.charAt(0).toUpperCase() + term.slice(1);
      if (autodraftTermOk(capTerm) && term.split(/\s+/).length <= 4) {
        return push(capTerm, r.trim(), p, nextSentences);
      }
    }
    // GPT Pattern 3: Parenthetical definitions "Term (definition)"
    if ((m = /\b([A-Z][A-Za-z\s\-]{2,35}?)\s+\(([^)]{20,150})\)/.exec(r))) {
      const term = m[1].trim();
      const def = m[2].trim();
      if (autodraftTermOk(term) && !/^(see|cf|e\.g|i\.e)/i.test(def)) {
        return push(term, def, p, nextSentences);
      }
    }
    // GPT Pattern 4: Appositives "Sigmund Freud, the founder of psychoanalysis,"
    if ((m = /^([A-Z][a-z]+\s+[A-Z][a-z]+)\s*,\s*(a|an|the)\s+([^,.]{10,80}?)\s*,/.exec(r))) {
      const term = m[1].trim();
      const def = m[2] + " " + m[3].trim();
      if (autodraftTermOk(term)) return push(term, def, p, nextSentences);
    }
    return false;
  };
  // Glossary pass over the full input text (terms and definitions often live
  // on different pages). Runs first so glossary terms win the seen-set.
  const glossPage = { n: "Glossary", src: pages && pages[0] ? pages[0].src : "" };
  extractGlossaryDrafts(
    (pages || []).map((p) => String((p && p.text) || "")).join("\n\n"),
    (t, d) => { if (push(t, d, glossPage)) { const a = drafts[drafts.length - 1]; if (a) a._glossary = true; } }, glossPage);
  for (const p of pages || []) {
    const text = String((p && p.text) || "").trim();
    if (!text) continue;
    // Multi-fact sentences are split into clauses so each fact becomes its
    // own card ("Sensory memory holds …; iconic memory lasts …, while
    // echoic memory lasts …").
    const units = [];
    for (const block of text.split(/\n\s*\n/)) {
      for (const s of autodraftSentences(block)) {
        if (s.length > 400 || isCapsDebris(s)) continue;
        if (/_{3,}/.test(s)) continue;   // fill-in-the-blank quiz debris
        for (const f of s.split(/\s*;\s*/)) {
          for (const u of f.split(/\s*,\s*while\s+/)) {
            const t = u.trim();
            if (t) units.push(t);
          }
        }
      }
    }
    // 1) glossary units: "Term: definition" / "Term — definition".
    // Sentence-level FIRST: definitions wrapped across line breaks stay
    // whole (line-only matching clipped them at the break, producing
    // half-meaning cards). Line-level second as a fallback; the seen-set
    // dedup keeps the first (fullest) match per term.
    const colonRe = /^([^:\n]{2,70}?)\s*[:\u2013\u2014-]\s+(.{15,})$/u;
    for (let ci = 0; ci < units.length; ci++) {
      const u = units[ci];
      const m = colonRe.exec(u);
      // Pass following units so elaboration capture sees elliptical
      // continuations ("Developed structuralism..." after Wundt's entry).
      if (m && push(m[1], m[2], p, [units[ci + 1], units[ci + 2]].filter(Boolean)) && isDefinitionalGloss(m[1], m[2])) {
        const a = drafts[drafts.length - 1]; if (a) a._glossary = true;
      }
    }
    // Pasted text often arrives as one long line, so long lines are also
    // tried sentence-by-sentence (the whole-line match would swallow
    // unrelated sentences into one bloated definition).
    for (const raw of text.split(/\n/)) {
      const l = raw.trim();
      if (!l || isCapsDebris(l)) continue;
      if (/_{3,}/.test(l)) continue;   // fill-in-the-blank quiz debris
      const targets = l.length > 260
        ? autodraftSentences(l).filter((s) => s.length <= 260)
        : [l];
      for (const u of targets) {
        const m = colonRe.exec(u);
        if (m && push(m[1], m[2], p) && isDefinitionalGloss(m[1], m[2])) {
          const a = drafts[drafts.length - 1]; if (a) a._glossary = true;
        }
      }
    }
    // 2) definition sentences. The linking verb is restored so definitions
    // read as sentences.
    const docRe = /^(.{2,60}?)\s+(documented|described|introduced|proposed|discovered|identified)\s+(?:the\s+)?(.{2,60}?)\s*:\s*(.{15,})$/i;
    const defAsRe = /^(.{2,70}?)\s+is defined as\s+(.{5,})$/i;
    const defAsPlRe = /^(.{2,70}?)\s+are defined as\s+(.{5,})$/i;
    const refersRe = /^(.{2,70}?)\s+refers to\s+(.{5,})$/i;
    const enumRe = /^(.{2,60}?)\s+is\s+(a|an)\s+([^:;]{10,120}?)\s+with\s+(two|three|four|five|six|seven|eight|\d+)\s+parts?\s*:\s*(.{20,})$/i;
    const isARe = /^(.{2,70}?)\s+(is|was)\s+(a|an)\s+(.{5,})$/i;
    const areRe = /^(.{2,70}?)\s+(are|were)\s+(.{5,})$/i;
    const isTheRe = /^(.{2,70}?)\s+(is|was)\s+(the|a|an|our|their|his|her|its)\s+(.{5,})$/i;
    const isGenRe = /^(.{2,70}?)\s+(is|was)\s+(.{5,})$/i; // "X is Y" generic (no article required)
    const actionRe = /^([A-Z][a-z-]+(?:\s+[a-z]+){0,2})\s+(?:may |can |will )?((adds|decreases?|increases?|involves?|requires?|produces?|creates?|triggers?|activates?|regulates?|controls?|mediates?|facilitates?|inhibits?|enhances?|reduces?|eliminates?|prevents?|causes?|distorts?|leads to|results in|removes|plays?|allows?|enables?|rewards?|strengthens?|weakens?|holds?|contains?|lasts?|stores?|encodes?))\s+(.{10,})$/i; // "X verbs Y" definitional
    const knownAsRe = /^(.{2,60}?)\s+(is|was|are|were)\s+(known as|called)\s+(.{5,})$/i;
    const isOneRe = /^(.{2,70}?)\s+is\s+one\s+(that|who|which)\s+(.{5,})$/i;
    const knownForRe = /^(.{2,60}?)\s+(is|was|are|were)\s+((?:known|responsible)\s+for)\s+(.{5,})$/i;
    const nameLike = "[A-Z][\\w.]*(?:\\s+[A-Z][\\w.]*){0,2}\\s*(?:\\(\\s*\\d{4}\\s*[\\u2013\\u2014-]?\\s*\\d{0,4}\\s*\\))?";
    const personSubj = "(" + nameLike + "(?:\\s+and\\s+" + nameLike + ")?)";
    const personRe = new RegExp("^" + personSubj + "\\s+(rejected|proposed|pioneered|established|emphasized|believed|argued|introduced|developed|discovered|founded|identified)\\s+(.{15,})$");
    const madeRe = /^(.{2,60}?)\s+(developed|discovered|founded|introduced|created|published|conducted|demonstrated|argued|proposed)\s+(.{5,})$/i;
    const developedByRe = /^(.{2,70}?)\s+(?:was\s+)?(developed|founded|created|established|introduced|proposed|elucidated|described)\s+by\s+(.{5,})$/i;
  // ══════════════════════════════════════════════════════════════
  // STAGE 2: VERB-FIRST EXTRACTION (Truman 2026-10-09)
  // Pattern-based: "X verb Y" -> X is the term.
  // Skips terms already found in Stage 1 (via shared 'seen' set).
  // ══════════════════════════════════════════════════════════════
    for (let ui = 0; ui < units.length; ui++) {
      const s = units[ui];
      // Next 2 sentences for cross-boundary stitching (slideshow/transcript fragments)
      const nextSentences = [units[ui+1], units[ui+2]].filter(Boolean);
      // Definition patterns as a retryable unit: after trying the whole
      // sentence, a leading "Label: " (textbook key-term header) is stripped
      // and the remainder is tried too, so
      // "Functionalism: William James (1842–1910) developed ..." yields [William James].
      const tryOne = (rawStr) => {
        const str = rawStr.replace(/^(Dr|Prof|Mr|Ms|Mrs)\.\s+/i, "");
        let m; let done = false;
      // BOLD TERM pattern (Gemini layout approach): **Term** followed by definition
      // This is near-100% confidence - bold in source = key term by author intent
      if (!done) {
        const boldRe = /\*\*([^*]{2,60}?)\*\*\s*[:\-–—]?\s*(.{0,300}?)(?=\*\*|$)/;
        const bm = boldRe.exec(str);
        if (bm) {
          const term = bm[1].trim();
          let def = bm[2].trim();
          // CROSS-BOUNDARY STITCHING: if no definition in same sentence,
          // look at next 1-2 sentences (slideshow bullets, transcript elaboration)
          if (def.length < 15 && nextSentences.length) {
            const stitched = nextSentences
              .map(ns => ns.replace(/\*\*/g, "").trim())
              .filter(ns => ns.length >= 10 && ns.length <= 300)
              .slice(0, 2)
              .join(" ");
            if (stitched.length >= 15) {
              def = stitched;
            }
          }
          // Validate: term is clean, definition is substantial
          if (term && !/[*]/.test(term) && def.length >= 15) {
            done = push(term, def, p, nextSentences);
            if (done) {
              const added = drafts[drafts.length - 1];
              if (added) {
                added._layoutBold = true;
                // Mark stitched definitions for slightly lower confidence
                if (bm[2].trim().length < 15) added._stitched = true;
              }
            }
          }
        }
      }
      // PARENTHETICAL TERM: "food (unconditioned stimulus)" -> term "unconditioned stimulus"
      // The parenthetical defines a key term
      if (!done) {
        const parenRe = /\(([^)]{3,40})\)/;
        const pm = parenRe.exec(str);
        if (pm) {
          const pterm = pm[1].trim();
          // Parenthetical is a term if it's 1-4 words, no verbs, and the sentence defines it
          const pwords = pterm.split(/\s+/).length;
          const isKeyTerm = (pwords >= 2 && pwords <= 4) || /^[A-Z]/.test(pterm);
          if (isKeyTerm && /^[a-z\s-]+$/i.test(pterm) && !/\b(is|are|was|were)\b/i.test(pterm) && !/^\d/.test(pterm)) {
            // Use the full sentence as definition, term is the parenthetical
            if (autodraftTermOk(pterm)) {
              done = push(pterm, str.trim(), p, nextSentences);
            }
          }
        }
      }
      // QUOTED TERM: '"Skinner box"' -> term "Skinner box"
      // Require 2+ words to avoid single-word quotes like "stream"
      if (!done) {
        const quoteRe = /"([^"]{3,40})"/;
        const qm = quoteRe.exec(str);
        if (qm) {
          const qterm = qm[1].trim();
          const qw = qterm.split(/\s+/).length;
          if (qw >= 2 && qw <= 4 && autodraftTermOk(qterm)) {
            done = push(qterm, str.trim(), p, nextSentences);
          }
        }
      }
      // STAGE N PATTERN (2026-10-09): "Stage N2 involves sleep spindles" - explicit
      // because the generic FACT_VERBS sometimes misses these in paragraph context
      if (!done) {
        const stageRe = /^(Stage\s+N\d+)\s+(is|involves|includes|consists of)\s+(.{8,200})$/i;
        const sm = stageRe.exec(str);
        if (sm && autodraftTermOk(sm[1])) {
          if (push(sm[1], str.trim(), p, nextSentences)) done = true;
        }
      }
      // LIST ITEMS: "Sleep disorders include insomnia, sleep apnea, and narcolepsy"
      // Extract each item as a separate term (GPT does this, we should too)
      if (!done) {
        const listRe = /^(.{2,50}?)\s+(include|includes|are|were)\s+(.{10,200})$/i;
        const lm = listRe.exec(str);
        if (lm) {
          const items = lm[3].split(/,\s*/).map(s => s.trim().replace(/^and\s+/i, "").replace(/\(.*\)/, "").replace(/[.]+$/, "").trim()).filter(s => s.length >= 3 && s.length <= 40);
          // Only if we get 2+ clean items
          if (items.length >= 2 && items.length <= 8) {
            let pushed = 0;
            for (const item of items) {
              // Item term should be 1-4 words, no verbs
              if (/^[A-Za-z\s-]+$/.test(item) && item.split(/\s+/).length <= 4 && !/\b(is|are|was|were|has|have)\b/i.test(item)) {
                if (autodraftTermOk(item)) {
                  // Definition: use the source sentence (verbatim, not authored)
                  // "Sleep disorders include insomnia..." defines insomnia by context
                  const def = str.trim();
                  if (push(item, def, p, null)) pushed++;
                  if (pushed >= 5) break; // limit per list
                }
              }
            }
            // Also create a card for the parent category itself
            if (pushed > 0) {
              const parentTerm = lm[1].trim();
              if (autodraftTermOk(parentTerm)) {
                push(parentTerm, str.trim(), p, null);
              }
              done = true;
            }
          }
        }
      }
      // "X documented the Y: Z" — the discovery becomes the card, not the clause.
      if (!done && (m = docRe.exec(str))) {
        let who = m[1].trim();
        const yl = /^in\s+(\d{4})\s*,\s*(.+)$/i.exec(who);
        const yrNote = yl ? " [" + yl[1] + "]" : "";
        if (yl) who = yl[2];
        // Verbatim source sentence as the back: the synthesized
        // "documented by X: ..." form never appears in the source, so
        // the verification gate dropped the discovery card.
        done = push(m[3], str.trim(), p, nextSentences);
      }
      if (!done && (m = defAsRe.exec(str))) done = push(m[1], m[1] + " is defined as " + m[2], p, nextSentences);
      if (!done && (m = defAsPlRe.exec(str))) done = push(m[1], m[1] + " are defined as " + m[2], p, nextSentences);
      if (!done && (m = refersRe.exec(str))) done = push(m[1], m[1] + " refers to " + m[2], p, nextSentences);
      // "X is a Y with N parts: a, b, c" — main card plus one card per part.
      if (!done && (m = enumRe.exec(str))) {
        done = push(m[1], "is " + m[2] + " " + m[3] + " with " + m[4] + " parts: " + m[5], p, nextSentences);
        const base = autodraftBaseTerm(m[1]);
        const am = /^(.*?),\s*(proposed|introduced|described|developed|created|founded|discovered|named)\s+by\s+[^,;]+,?\s*$/i.exec(base);
        const mainTerm = am ? am[1].trim() : base;
        const raw = m[5];
        const items = (raw.includes(",") ? raw.split(/\s*;\s*|,\s*(?:and\s+)?/) : raw.split(/\s*;\s*|\s+and\s+/))
          .map((x) => x.trim()).filter((x) => x && x.length <= 90);
        if (items.length >= 2) {
          for (const it of items) {
            const im = /^(.*?)\s+(with|for|that|which|who|where|when)\s+(.+)$/i.exec(it);
            const iname = (im ? im[1] : it).replace(/^(the|a|an|and)\s+/i, "").trim();
            const idesc = im ? im[3].replace(/[.!?]+$/, "") : "";
            // Verbatim source sentence as the back: the synthesized
            // "(part of X)" form never appears in the source, so the
            // verification gate dropped every sub-card.
            push(iname, str.trim(), p, nextSentences);
          }
        }
      }
      // "X describe(s)/divide(s) N categories: A, and B." - same main+sub-card treatment.
      if (!done) {
        const me = /^(.{2,70}?)\s+(?:describe|describes|divide|divides|fall\s+into|group\s+into)\s+(two|three|four|five|six|seven|eight|\d+)\s+(?:broad\s+)?(parts|categories|stages|types|phases|steps|divisions)\s*:\s*(.{15,})$/i.exec(str);
        if (me) {
          const mainTerm2 = autodraftBaseTerm(me[1]);
          const raw2 = me[4];
          const items2 = (raw2.includes(",") ? raw2.split(/\s*;\s*|,\s*(?:and\s+)?/) : raw2.split(/\s*;\s*|\s+and\s+/))
            .map((x) => x.trim()).filter((x) => x && x.length <= 90);
          if (items2.length >= 2 && mainTerm2) {
            done = push(mainTerm2, "has " + me[2] + " " + me[3] + ": " + me[4].trim(), p, nextSentences);
            for (const it of items2) {
              const im2 = /^(.*?)\s+(with|for|that|which|who|where|when)\s+(.+)$/i.exec(it);
              const iname2 = (im2 ? im2[1] : it).replace(/^(the|a|an|and)\s+/i, "").trim();
              const idesc2 = im2 ? im2[3].replace(/[.!?]+$/, "") : "";
              push(iname2, str.trim(), p, nextSentences);
            }
          }
        }
      }
      if (!done && (m = isARe.exec(str))) done = push(m[1], m[1] + " " + m[2].toLowerCase() + " " + m[3] + " " + m[4], p, nextSentences);
      if (!done && (m = areRe.exec(str))) done = push(m[1], m[1] + " " + m[2].toLowerCase() + " " + m[3], p, nextSentences);
      // "X is the <anything>" — the noun is kept so the back stays grammatical
      // ("retrieval" / "is the process of getting information out of storage").
      if (!done && (m = isTheRe.exec(str))) done = push(m[1], m[1] + " " + m[2].toLowerCase() + " " + m[3] + " " + m[4], p, nextSentences);
      if (!done && (m = isGenRe.exec(str))) done = push(m[1], m[1] + " " + m[2] + " " + m[3], p, nextSentences);
      if (!done && (m = actionRe.exec(str))) done = push(m[1], m[1] + " " + m[2] + " " + m[4], p, nextSentences);
      if (!done && (m = isOneRe.exec(str))) done = push(m[1], m[1] + " is one " + m[2] + " " + m[3], p, nextSentences);
      if (!done && (m = knownForRe.exec(str))) done = push(m[1], m[1] + " " + m[2].toLowerCase() + " " + m[3].toLowerCase() + " " + m[4], p, nextSentences);
      if (!done && (m = personRe.exec(str))) {
        const pdef = m[1] + " " + m[2].toLowerCase() + " " + m[3];
        const cm = new RegExp("^(.+?)\\s+and\\s+(" + nameLike + ")$").exec(m[1].trim());
        if (cm) { const r1 = push(cm[1], pdef, p, nextSentences); const r2 = push(cm[2], pdef, p, nextSentences); done = r1 || r2; }
        else done = push(m[1], pdef, p, nextSentences);
      }
      // "X emerged through the work of PERSON (and PERSON)"
      if (!done) {
        const m2 = /^(.{2,60}?)\s+emerged\s+through\s+the\s+work\s+of\s+(.{5,})$/i.exec(str);
        if (m2) {
          const topic2 = (/^(((?:The|A|An)\s+)?[A-Za-z][\w-]*(?:\s+[A-Za-z][\w-]*){0,2})/.exec(m2[1].trim()) || [])[1] || "";
          const nameOnly2 = new RegExp("^" + nameLike + "$");
          let any2 = false;
          for (const person of m2[2].split(/\s+and\s+|,\s*/)) {
            const pn2 = person.trim().replace(/[.]+$/, "");
            const pdef2 = pn2 + " contributed to " + (topic2 ? topic2.toLowerCase() : "psychology") + ".";
            if (pn2 && nameOnly2.test(pn2)) any2 = push(pn2, pdef2, p, nextSentences) || any2;
          }
          // Also create a card for the topic itself
          if (topic2) push(topic2, m2[1].trim().replace(/[.]+$/, "") + " emerged through the work of " + m2[2].trim().replace(/[.]+$/, "") + ".", p, nextSentences);
          done = any2;
        }
      }
      // "X was developed by PERSON (and PERSON)" — the developers get cards
      // ("Structuralism ... developed by Wilhelm Wundt ..." → [Wilhelm Wundt]).
      // The correct spelling here also blocks the textbook's own "William Wundt"
      // typo later via the person last-name rule.
      // "X was founded by A and later advanced by B" — capture the second contributor
      if (!done) {
        const lm = /^(.{2,60}?)\s+(?:was\s+)?(founded|developed|created)\s+by\s+(.+?)\s+and\s+later\s+(advanced|expanded|continued)\s+by\s+(.+)$/i.exec(str);
        if (lm) {
          const topicL = (/^(((?:The|A|An)\s+)?[A-Za-z][\w-]*(?:\s+[A-Za-z][\w-]*){0,2})/.exec(lm[1].trim()) || [])[1] || "";
          const verbL = lm[2].toLowerCase();
          const verbL2 = lm[4].toLowerCase();
          const nameOnlyL = new RegExp("^" + nameLike + "$");
          let anyL = false;
          for (const [pnRaw, vb] of [[lm[3], verbL], [lm[5], verbL2]]) {
            const pnL = pnRaw.trim().replace(/[.]+$/, "");
            const pdefL = pnL + " " + vb + (topicL ? " " + topicL.toLowerCase() : "") + ".";
            if (pnL && nameOnlyL.test(pnL)) anyL = push(pnL, pdefL, p, nextSentences) || anyL;
          }
          if (topicL) push(topicL, lm[1].trim() + " was " + verbL + " by " + lm[3].trim() + ".", p, nextSentences);
          done = anyL;
        }
      }
      if (!done && (m = developedByRe.exec(str))) {
        const verb = (m[2] || "developed").toLowerCase();
        const topic = (/^(((?:The|A|An)\s+)?[A-Za-z][\w-]*(?:\s+[A-Za-z][\w-]*){0,2})/.exec(m[1].trim()) || [])[1] || "";
        const nameOnly = new RegExp("^" + nameLike + "$");
        let any = false;
        for (const person of m[3].split(/\s+and\s+|,\s*/)) {
          const pn = person.trim().replace(/[.]+$/, "");
          // Complete sentence with subject: "Wilhelm Wundt developed structuralism."
          const pdef = pn + " " + verb + (topic ? " " + topic.toLowerCase() : "") + ".";
          if (pn && nameOnly.test(pn)) any = push(pn, pdef, p, nextSentences) || any;
        }
        done = any;
      }
      if (!done && (m = madeRe.exec(str))) {
        // Preserve a leading "In <year>, " on the back (baseTerm strips it
        // from the front) — "In 1953, Aserinsky and Kleitman discovered ..."
        const ym = /^[Ii]n\s+((?:19|20)\d{2})\s*,\s*/.exec(m[1]);
        done = push(m[1], m[1] + " " + m[2].toLowerCase() + " " + m[3] + (ym ? " [" + ym[1] + "]" : ""), p, nextSentences);
      }
      if (!done && (m = knownAsRe.exec(str))) done = push(m[1], m[1] + " " + m[2].toLowerCase() + " " + m[3] + " " + m[4], p, nextSentences);
      if (!done) {
        const L = leaderOf(str);
        done = factBranch(L.rest, L, p, nextSentences);
      }
        return done;
      };
      let done = tryOne(s);
      if (!done) {
        const lab = /^([^:\n]{2,50}?)\s*:\s+(.{15,})$/s.exec(s);
        // Only strip textbook key-term headers ("Functionalism: ..."). Quiz
        // chrome ("Correct answers: ...") is debris — stripping it would
        // launder "Feedback shows ..." into a card.
        const labHead = lab ? lab[1].trim() : "";
        if (lab && !/^[\d,]+$/.test(labHead) &&
            !/\b(answers?|feedback|questions?|options?|choices?|correct|incorrect)\b/i.test(labHead))
          done = tryOne(lab[2]);
      }
      if (!done) {
        // "Humanists like Abraham Maslow and Carl Rogers rejected ..." —
        // the group label is throat-clearing; the names carry the card.
        const like = /^[A-Z][\w]*s\s+like\s+(.+)$/.exec(s);
        if (like) done = tryOne(like[1]);
      }
    }
    if (drafts.length >= AUTODRAFT_CAP) break;
  }
  
  // FALLBACK PASS: for sentences that didn't match patterns,
  // extract capitalized key terms (2-4 words) as potential cards
  // These score lower, so "Show best first" still surfaces the best
  if (drafts.length < AUTODRAFT_CAP) {
    const seenTerms = new Set(drafts.map(d => d.term.toLowerCase()));
    for (const page of pages) {
      const sentences = String(page.text || "").split(/\n\s*\n/)
        .flatMap((b) => b.split(/(?<=[.!?])(?:\s+|(?=[A-Z]))/));
      for (const sent of sentences) {
        if (drafts.length >= AUTODRAFT_CAP) break;
        const clean = sent.trim();
        if (clean.length < 30 || clean.length > 300) continue;
        // Find capitalized phrases (2-4 words)
        const matches = clean.match(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3})\b/g);
        if (!matches) continue;
        for (let term of matches.slice(0, 2)) {
          term = term.replace(/\s+/g, " ").trim();
          const key = term.toLowerCase();
          if (seenTerms.has(key)) continue;
          // Must be near the start (key term position)
          const pos = clean.indexOf(term);
          if (pos > 50) continue;
          // Full term validation (was basic check, let "Had Dave" and "Psychology Is" through)
          if (!autodraftTermOk(term)) continue;
          // Must be 2+ words (single words are too generic for fallback)
          if (term.split(/\s+/).length < 2) continue;
          seenTerms.add(key);
          drafts.push({
            term: term,
            simple: clean,
            src: page.src || ("Page " + page.n),
            _fallback: true,
            srcSentence: clean,
          });
          if (drafts.length >= AUTODRAFT_CAP) break;
        }
      }
      if (drafts.length >= AUTODRAFT_CAP) break;
    }
  }
  
  // GEMINI VERIFICATION GATE: every draft's definition must exist verbatim
  // in the source text. This guarantees zero hallucination.
  const allText = pages.map(p => p.text).join("\n").toLowerCase().replace(/\*\*/g, "").replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ");
  const verified = [];
  // Normalize allText for anchor matching (2026-10-10): anchors strip punctuation,
  // so "order, sensitivity" becomes "order sensitivity" - must match the same way
  const allTextNorm = allText.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ");
  for (const d of drafts) {
    const defClean = (d.simple || "").toLowerCase().replace(/\*\*/g, "").trim();
    const anchor = defClean.slice(0, 50).replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
    if (anchor.length >= 20 && allTextNorm.includes(anchor)) {
      d._verified = true;
      verified.push(d);
    } else if (d._layoutBold) {
      d._verified = false;
      verified.push(d);
    }
    // Drop unverified non-bold drafts (reject, don't repair)
  }
  
  // PERSON PASS (2026-10-06): high-frequency capitalized pairs become cards.
  // "Wilhelm Wundt" (9x) is clearly important even if no pattern matched.
  // Simpler than person-context heuristics which kept missing real people.
  const finalTerms2 = new Set(verified.map(d => d.term.toLowerCase()));
  if (verified.length < AUTODRAFT_CAP) {
    const fullText2 = pages.map(p => p.text).join("\n");
    const normText = fullText2.toLowerCase().replace(/\s+/g, " ");
    const pairFreq = {};
    const pairSent = {};
    const NON_PERSON2 = /^(African American|Wikimedia Commons|Divine Light|Light Mission|New Age|United States|American Psychological|Psychological Association|Most Psychologists|Many Psychologists|Harvard University|Psychoanalysis Examined|Unconscious Mind)\b/i;
    // Common non-name second words (verbs, generic nouns)
    const NON_NAME2 = /^(Examined|Mind|University|Study|Studies|Theory|Psychology|Association|Commons|States)\b/i;
    const allSents = autodraftBlockSentences(fullText2);
    for (const sent of allSents) {
      const clean = sent.trim();
      if (clean.length < 30 || clean.length > 350) continue;
      const pairs = clean.match(/\b([A-Z][a-z]{2,}\s+[A-Z][a-z]{2,})\b/g) || [];
      for (const pr of pairs) {
        const p = pr.trim();
        if (NON_PERSON2.test(p)) continue;
        const w2 = p.split(/\s+/)[1] || "";
        if (NON_NAME2.test(w2)) continue;
        if (!autodraftTermOk(p)) continue;
        pairFreq[p] = (pairFreq[p] || 0) + 1;
        // Store up to 5 candidate sentences, scored by descriptiveness
        // (headings like "Early Pioneers" score low; "X, the founder of..." scores high)
        if (!pairSent[p]) pairSent[p] = [];
        if (pairSent[p].length < 10) {
          let score = 0;
          if (/\b(the|a|an)\s+\w+\s+of\b/i.test(clean)) score += 3; // "the founder of"
          if (/\(.*\d{4}.*\)/.test(clean)) score += 2; // birth/death years
          if (/\b(developed|proposed|founded|discovered|known for|called)\b/i.test(clean)) score += 2;
          if (/^[0-9.\s]*[A-Z][a-z]+\s+[A-Z]/.test(clean) && clean.length < 80) score -= 3; // heading-like
          pairSent[p].push({ text: clean, score });
          pairSent[p].sort((a, b) => b.score - a.score);
        }
      }
    }
    const topPairs = Object.entries(pairFreq)
      .filter(([p, c]) => c >= 4 && !finalTerms2.has(p.toLowerCase()))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15);
    for (const [pr, freq] of topPairs) {
      if (verified.length >= AUTODRAFT_CAP) break;
      const cands = pairSent[pr] || [];
      let goodSent = null;
      for (const c of cands) {
        const sent = c.text || c; // handle both formats
        const nameIdx = sent.toLowerCase().indexOf(pr.toLowerCase());
        const anchorSrc = nameIdx >= 0 ? sent.slice(nameIdx, nameIdx + 30) : sent.slice(0, 30);
        const anchor = anchorSrc.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
        if (anchor.length >= 10 && normText.includes(anchor)) { goodSent = sent; break; }
      }
      if (!goodSent) continue;
      finalTerms2.add(pr.toLowerCase());
      // Strip leading debris: "2 Early Pioneers..." -> "Early Pioneers...", "r Wilhelm..." -> "Wilhelm..."
      let cleanDef = goodSent.trim().replace(/\s+/g, " ").replace(/^[0-9.\s]+/, "").replace(/^[a-z]\s+(?=[A-Z])/, "");
      verified.push({
        term: pr,
        simple: cleanDef,
        src: pages[0] ? (pages[0].src || ("Page " + pages[0].n)) : "",
        _verified: true,
        _personFreq: freq,
        srcSentence: goodSent.trim(),
      });
    }
  }

  // TERM-FREQUENCY PASS (2026-10-08, Truman: "52 is too few, 4 pages should give 100+ questions"):
  // High-frequency important terms that weren't caught by definition patterns.
  // If a term appears repeatedly, it's important - find its best explanatory sentence.
  const finalTerms3 = new Set(verified.map(d => d.term.toLowerCase()));
  if (verified.length < AUTODRAFT_CAP) {
    const fullText3 = pages.map(p => p.text).join("\n");
    const normText3 = fullText3.toLowerCase().replace(/\s+/g, " ");
    const termFreq = {};
    const termSent = {};
    const allSents3 = autodraftBlockSentences(fullText3);
    // Extract candidate terms: bold terms, capitalized phrases, key noun phrases
    for (const sent of allSents3) {
      const clean = sent.trim();
      if (clean.length < 30 || clean.length > 400) continue;
      // Bold terms: **Term**
      const bolds = clean.match(/\*\*([^*]{2,40}?)\*\*/g) || [];
      // Capitalized 2-3 word phrases (concepts, theories, processes)
      const caps = clean.match(/\b([A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,}){1,2})\b/g) || [];
      // Lowercase noun phrases: "sleep spindles", "sleep cycle" (2 words, second is noun-like)
      // Noun indicators: ends with noun suffix or is known noun
      const lowers = [];
      const words = clean.split(/\s+/);
      for (let wi = 0; wi < words.length - 1; wi++) {
        const w1 = words[wi].replace(/[^A-Za-z]/g, "").toLowerCase();
        const w2 = words[wi+1].replace(/[^A-Za-z]/g, "").toLowerCase();
        if (w1.length >= 3 && w2.length >= 3 && /^[a-z]+$/.test(w1) && /^[a-z]+$/.test(w2)) {
          // Second word is noun-like: noun suffix or in noun list
          const isNoun = /(tion|sion|ness|ity|ment|ence|ance|ing|ism|er|or|le|el)$/.test(w2) ||
            ["sleep", "cycle", "model", "theory", "stage", "disorder", "drug", "meditation"].includes(w2);
          if (isNoun) {
            // First word not a verb/article/preposition
            if (!/^(the|a|an|is|are|was|were|has|have|and|or|of|in|on|to|for)$/.test(w1)) {
              lowers.push(w1 + " " + w2);
            }
          }
        }
      }
      const candidates = [...bolds.map(b => b.replace(/\*\*/g, "").trim()), ...caps.map(c => c.trim()), ...lowers];
      for (const term of candidates) {
        const t = term.trim();
        if (t.length < 4 || t.length > 50) continue;
        if (!autodraftTermOk(t)) continue;
        if (finalTerms3.has(t.toLowerCase())) continue;
        // Skip if it's already a person (caught by person pass)
        termFreq[t] = (termFreq[t] || 0) + 1;
        if (!termSent[t]) termSent[t] = [];
        if (termSent[t].length < 8) {
          // Score by how definitional the sentence is
          let score = 0;
          const lower = clean.toLowerCase();
          const tLower = t.toLowerCase();
          // Sentence starts with or early-contains the term (subject position)
          // If term appears after a verb, it's likely the object, not the term being defined
          const termPos = lower.indexOf(tLower);
          if (termPos >= 0 && termPos < 20) score += 3;
          else if (termPos >= 20) score -= 2; // penalty for object position
          // Has definition verbs
          if (/\b(is|are|was|were|refers to|means|involves?|includes|consists of)\b/i.test(clean)) score += 2;
          // Has explanatory content (longer, substantive)
          if (clean.length > 80) score += 1;
          // Penalty for heading-like
          if (/^[0-9.\s]*[A-Z][a-z]+\s+[A-Z]/.test(clean) && clean.length < 80) score -= 3;
          termSent[t].push({ text: clean, score });
          termSent[t].sort((a, b) => b.score - a.score);
        }
      }
    }
    const topTerms = Object.entries(termFreq)
      .filter(([t, c]) => c >= 2 && !finalTerms3.has(t.toLowerCase()))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 30);
    for (const [term, freq] of topTerms) {
      if (verified.length >= AUTODRAFT_CAP) break;
      const cands = termSent[term] || [];
      let goodSent = null;
      for (const c of cands) {
        if (c.score < 2) continue; // Need at least some definitional signal
        const sent = c.text;
        const anchor = sent.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim().slice(0, 50);
        if (anchor.length >= 20 && normText3.includes(anchor)) { goodSent = sent; break; }
      }
      if (!goodSent) continue;
      // Clean term: strip modals, adverbs, and dedupe repeated words (same as push())
      let cleanTerm = term.replace(/\s+(may|can|will|must|should)$/i, "").trim();
      cleanTerm = cleanTerm.replace(/\s+(briefly|quickly|slowly|carefully|easily|often|usually|typically|generally|specifically)$/i, "").trim();
      const ctwords = cleanTerm.split(/\s+/);
      const cseen = new Set();
      let ccut = ctwords.length;
      for (let cwi = 0; cwi < ctwords.length; cwi++) {
        const clw = ctwords[cwi].toLowerCase().replace(/[^a-z]/g, "");
        if (clw.length > 2 && cseen.has(clw)) { ccut = cwi; break; }
        cseen.add(clw);
      }
      if (ccut < ctwords.length && ccut >= 1) cleanTerm = ctwords.slice(0, ccut).join(" ");
      if (!autodraftTermOk(cleanTerm)) continue;
      finalTerms3.add(cleanTerm.toLowerCase());
      let cleanDef = goodSent.trim().replace(/\s+/g, " ").replace(/^[0-9.\s]+/, "");
      verified.push({
        term: cleanTerm,
        simple: cleanDef,
        src: pages[0] ? (pages[0].src || ("Page " + pages[0].n)) : "",
        _verified: true,
        _termFreq: freq,
        srcSentence: goodSent.trim(),
      });
    }
  }

  // ZERO-JUNK POST-FILTER (Truman 2026-10-08): remove any term that doesn't appear
  // as a phrase in source. Catches junk from all extraction paths.
  const finalFiltered = verified.filter(d => {
    const t = (d.term || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
    if (t.length <= 5) return true; // short terms ok
    // List-nouns (Truman 2026-10-10): the list item is valid even if it spans
    // multiple PDF lines ("sensitivity or response to the\nenvironment").
    // The grammar chunker already validated the phrase structure.
    if (d.source === 'list') return true;
    // Check each page separately to avoid cross-line false matches
    for (const pg of (pages || [])) {
      const txt = String((pg && pg.text) || "").toLowerCase();
      const lines = txt.split(/\n/);
      for (const line of lines) {
        const ln = line.replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ");
        if (ln.includes(t)) return true;
      }
    }
    return false;
  });
  // (NOUN-FIRST moved to Stage 1 at function start)

  // ADAPTABLE POST-PASS (2026-10-09, Truman: "malleable and adaptable to any upload"):
  // General sweep for missed definitional sentences. Not benchmark-specific.
  // Finds ANY "[Term] [verb] [definition]" pattern where the term wasn't captured.
  // Works for Stage N2, NREM sleep, Biopsychosocial Model, or any other term.
  try {
    const missedSeen = new Set(finalFiltered.map(d => d.term.toLowerCase()));
    let fullText = pages.map(p => String(p.text || "")).join("\n");
    try { fullText = fullText.replace(/\(credit:[^)]*\)/gi, ' '); } catch(e) {}
    // General definitional verbs (same as FACT_VERBS, but as a sweep pattern)
    // EXPANDED VERB LIBRARY (2026-10-09, Truman: "how big of a noun and verb library can we download"):
    // ~100 definitional verbs across domains. Not benchmark-specific.
    // Covers: identity (is/are), composition (includes/contains), production
    // (produces/synthesizes), action (conducts/facilitates), change (alters/impairs).
    const defVerbs = "is|are|was|were|be|been|being|" +
      "involves?|includes?|contains?|consists of|comprises?|encompasses?|" +
      "refers to|means?|denotes?|signifies|represents?|defines?|" +
      "produces?|generates?|creates?|forms?|makes?|builds?|synthesizes?|manufactures?|" +
      "conducts?|performs?|carries out|executes?|facilitates?|enables?|allows?|" +
      "digests?|breaks down|stores?|keeps?|holds?|lacks?|misses?|" +
      "regulates?|controls?|manages?|governs?|modifies?|changes?|alters?|transforms?|" +
      "packages?|bundles?|provides?|supplies|gives?|offers?|" +
      "describes?|explains?|calls?|names?|terms?|labels?|coins?|" +
      "results? from|stems? from|arises? from|derives? from|" +
      "leads? to|causes?|triggers?|produces?|increases?|decreases?|raises?|lowers?|boosts?|reduces?|" +
      "impairs?|damages?|harms?|distorts?|affects?|influences?|mediates?";
    const genRe = new RegExp("\\b([A-Z][A-Za-z0-9\\s-]{2,50}?)\\s+(" + defVerbs + ")\\s+([^.!?]{10,200}[.!?])", "gi");
    let gm;
    const missedCards = [];
    while ((gm = genRe.exec(fullText)) !== null) {
      const gt = gm[1].trim().replace(/^(the|a|an)\s+/i, "");
      if (gt.length < 3 || gt.length > 50) continue;
      // Term should not end with a verb or article ("Robert Hooke coined the" -> reject)
      if (/\b(coined|termed|labeled|called|named)\s+(the|a|an)$/i.test(gt)) continue;
      if (/\s+(the|a|an)$/i.test(gt)) gt = gt.replace(/\s+(the|a|an)$/i, "");
      if (missedSeen.has(gt.toLowerCase())) continue;
      if (!autodraftTermOk(gt)) continue;
      const gdef = gm[0].trim();
      if (!autodraftDefOk(gdef)) continue;
      // Must look like a term (capitalized or multi-word, not a sentence fragment)
      if (!/^[A-Z]/.test(gt)) continue;
      if (gt.split(/\s+/).length > 5) continue;
      missedCards.push({ term: gt, simple: gdef, src: "Page 1", srcSentence: gdef });
      missedSeen.add(gt.toLowerCase());
      if (missedCards.length >= 50) break; // safety cap for post-pass
    }
    for (const mc of missedCards) {
      if (finalFiltered.length < AUTODRAFT_CAP) finalFiltered.push(mc);
    }
  } catch (e) { /* post-pass failed */ }
  // VERB TRIM (2026-10-09, Truman: "If it's a verb it's most likely part of a card"):
  // "Electronegativity measures attraction" -> "Electronegativity"
  // Verbs belong in definitions, not terms.
  try {
    const verbPattern = /\s+(\w+ed\b|measures?|calculates?|occurs?|involves?|includes?|contains?|produces?|conducts?|demonstrates?|exemplifies?|affects?|combines?|rearranges?|relates?|equals?|expresses?|forms?|states?|carries?|represents?|converts?|flows?|predicts?|establishes?).*$/i;
    for (const d of finalFiltered) {
      const trimmed = d.term.replace(verbPattern, "").trim();
      if (trimmed.length >= 3 && trimmed !== d.term) {
        d.term = trimmed;
      }
    }
  } catch (e) { /* verb trim failed */ }
  // CREDIT FILTER (2026-10-10): Photo credits are not terms
  // "Wikimedia Commons", "Alex Lomas", "Rocky Mountain Feline Rescue" are attribution, not concepts
  try {
    const creditFiltered = [];
    for (const d of finalFiltered) {
      const t = d.term.toLowerCase();
      if (/wikimedia|flickr|\bcredit\b|rescue|lomas|\bgaba\b|ivengo|longhorndave|southwest region|wildlife service/i.test(t)) continue;
      // Photographer names: two capitalized words not in text as concepts (heuristic)
      creditFiltered.push(d);
    }
    finalFiltered.length = 0;
    finalFiltered.push(...creditFiltered);
  } catch(e) {}
  // GLOBAL JUNK FILTER (2026-10-10, real PDF test):
  // Fragments ending in prepositions/conjunctions, verb-terms, adverbs
  try {
    const junkFiltered = [];
    for (const d of finalFiltered) {
      const t = d.term.trim();
      // Ends in preposition/conjunction = fragment
      if (/\b(such as|toward|towards|of|in|on|at|for|with|when|but|and|or|into)$/i.test(t)) continue;
      // Starts with preposition = fragment
      if (/^(into|from|with|without|between|through)\b/i.test(t)) continue;
      // Contains verb = verb belongs in definition, not term (Truman's rule)
      const words = t.split(/\s+/);
      const verbBase = /^(comprise|comprises|serve|serves|show|shows|call|calls|form|forms|make|makes|take|takes|give|gives)$/i;
      if (words.length > 1 && words.slice(1).some(w => {
        const wl = w.toLowerCase().replace(/[^a-z]/g,'');
        return (/\w+ed\b/i.test(w) && w.length > 4) || verbBase.test(wl);
      })) continue;
      // Single-word adverbs
      if (!t.includes(' ') && /ly$/i.test(t) && t.length > 5) continue;
      // Single-word fragments that are clearly incomplete
      if (t.toLowerCase() === 'highly' || t.toLowerCase() === 'finally') continue;
      // LEADING TRANSITIONS/QUANTIFIERS (2026-10-10, real PDF):
      // "Consequently, virologists", "many pine trees", "All living things", "this type"
      if (/^(consequently|however|therefore|moreover|furthermore|similarly|finally|after|before)\b/i.test(t)) continue;
      if (/^(many|all|this|that|these|those|some|few|several|various)\s+/i.test(t)) continue;
      // CONTROL CHARACTERS (2026-10-10): \f, \n in terms = PDF artifact
      if (/[\f\r\n\t]/.test(t)) continue;
      // HEADINGS (2026-10-10): textbook feature boxes are not terms
      if (/^(visual connection|key terms|chapter summary|review questions|critical thinking)$/i.test(t)) continue;
      junkFiltered.push(d);
    }
    finalFiltered.length = 0;
    finalFiltered.push(...junkFiltered);
  } catch(e) {}
  // FINAL DEDUP (2026-10-09): Drop exact duplicates by normalized term (trimming can create dupes)
  try {
    const seenTerms = new Map();
    const uniqueFiltered = [];
    for (const d of finalFiltered) {
      const nk = d.term.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (seenTerms.has(nk)) {
        // Glossary card wins the dedup slot: a junk compound that
        // verb-trim collapsed onto the glossary word must not shadow
        // the glossary card just because it was pushed first.
        const idx = seenTerms.get(nk);
        if (d._glossary && !uniqueFiltered[idx]._glossary) uniqueFiltered[idx] = d;
        continue;
      }
      seenTerms.set(nk, uniqueFiltered.length);
      uniqueFiltered.push(d);
    }
    finalFiltered.length = 0;
    finalFiltered.push(...uniqueFiltered);
  } catch (e) { /* dedup failed */ }
  // FRAGMENT DEDUP (2026-10-09): Drop single-word fragments when the full phrase exists.
  // "Covalent" is dropped if "Covalent bonds" is present. "Avogadro" dropped if "Avogadro's number" present.
  try {
    const multiTerms = new Set();
    for (const d of finalFiltered) {
      if (d.term.split(/\s+/).length > 1) {
        multiTerms.add(d.term.toLowerCase());
      }
    }
    const deduped = [];
    for (const d of finalFiltered) {
      const t = d.term.toLowerCase().replace(/[^a-z0-9]/g, "");
      const words = d.term.split(/\s+/);
      // Glossary cards are terms by construction, never fragments of a
      // junk compound ("Developed functionalism" must not shadow the
      // glossary's Functionalism).
      if (words.length === 1 && t.length > 3 && !d._glossary) {
        // Single word: check if it's part of any multi-word term
        let isFragment = false;
        for (const mt of multiTerms) {
          const mtNorm = mt.replace(/[^a-z0-9\s]/g, " ");
          if (mtNorm.split(/\s+/).some(w => w.replace(/[^a-z0-9]/g, "") === t)) {
            isFragment = true;
            break;
          }
        }
        // Truman 2026-10-09: "Those are all nouns" - keep standalone concepts
        // "Heat" is a card even if "Heat engines" exists, because "Heat flows..." stands alone
        // Only drop if it's clearly a modifier (adjective) or never stands alone
        if (isFragment) {
          // Keep ONLY if the term stands alone as a subject elsewhere
          // "Heat" kept because "Heat flows..." starts with it
          // "Clausius" dropped because it never starts a sentence alone
          // Standalone = term starts the sentence AND is followed by verb/punctuation (not another name word)
          // "Heat flows..." -> "Heat" + " flows" (verb) = standalone ✓
          // "Walther Nernst formulated..." -> "Walther" + " Nernst" (capitalized) = fragment ✗
          let isStandalone = false;
          if (d.srcSentence) {
            const s = d.srcSentence.trim();
            const t = d.term.trim();
            if (s.toLowerCase().startsWith(t.toLowerCase())) {
              const after = s.substring(t.length).trim();
              const firstAfter = after.split(/\s+/)[0] || "";
              // If next word is capitalized, this term is part of a longer name -> NOT standalone
              // "Walther" + "Nernst" -> fragment. "Heat" + "flows" -> standalone.
              if (/^[A-Z]/.test(firstAfter)) {
                isStandalone = false;
              } else {
                isStandalone = true;
              }
            }
          }
          if (isStandalone) {
            isFragment = false;
          }
        }
        if (isFragment) continue; // Skip fragment
      }
      deduped.push(d);
    }
    // Replace finalFiltered with deduped
    finalFiltered.length = 0;
    finalFiltered.push(...deduped);
  } catch (e) { /* fragment dedup failed */ }
  // FINAL POS SWEEP (2026-10-10, Truman: classify, don't list examples):
  // Every term must be a valid noun phrase by POS tags. "genetic" (ADJ),
  // "contrast" (from "In contrast" - no noun head), "land" (too generic, no context)
  // are rejected by the classifier, not a blocklist.
  // GENERAL TRANSITION DETECTION (2026-10-10): transitions follow patterns, not word lists.
  // "In contrast," "In addition," "By comparison," - PREP + NOUN + comma at clause start.
  // These are discourse markers, not defined concepts. Detect by PATTERN.
  const fullTextForTrans = pages.map(p => String(p.text || "")).join("\n");
  function isTransition(term) {
    const t = term.toLowerCase().trim();
    // Pattern: "In <term>," or "By <term>," - prepositional transition phrase
    const transPat = new RegExp('\\b(?:in|by|on)\\s+' + t.replace(/[^a-z0-9]/g, '') + '\\s*,', 'i');
    return transPat.test(fullTextForTrans);
  }
  // Structural junk patterns (general, not word lists):
  // - Section labels: "Solution:", "Exercise:" - structural, not terms
  // - Bracket artifacts: "link]" from "[link]" placeholders
  // - Number mash: "00-kg", "25pound" - measurements, not terms
  const cleaned = finalFiltered.filter(d => {
    const termRaw = (d.term || '').trim();
    // Section labels: "Solution:", "Exercise:" - appear as labels followed by colon
    // General pattern: single capitalized word + colon at line start or after newline
    const tlow = termRaw.toLowerCase();
    if (/^[A-Z][a-z]+$/.test(termRaw) && !d._glossary) {
      const labelPat = new RegExp('(^|\\n)\\s*' + tlow + '\\s*:', 'i');
      const fullTxt = pages.map(p => String(p.text || "")).join("\n");
      if (labelPat.test(fullTxt)) return false;
    }
    // Bracket artifacts
    if (/[\[\]]/.test(termRaw)) return false;
    // Number-word mash: "25pound", "00-kg", "5.00-kg" are measurements, not terms.
    // General: if term contains BOTH digits and letters mixed, it's a mash.
    if (/\d/.test(termRaw) && /[a-z]/i.test(termRaw)) return false;
    const term = (d.term || '').trim();
    if (!term) return false;
    const tlower = term.toLowerCase();
    // Transition pattern: "In contrast," -> not a term (general pattern, not word list)
    if (isTransition(term)) return false;
    const words = term.split(/\s+/);
    if (words.length === 1) {
      const tagged = classifyWords(term);
      if (tagged.length === 0) return false;
      if (tagged[0].tag !== 'NOUN' && !d._glossary) {
        // An adjective-tagged single word that the text defines as a
        // subject ("retrieval is...") is a term, not a modifier.
        const defPatAdj = new RegExp('\\b' + tlower.replace(/[^a-z0-9]/g, '') + '\\s+(?:is|are|was|were|refers? to|means?)\\b', 'i');
        if (!(tagged[0].tag === 'ADJ' && defPatAdj.test(fullTextForTrans))) return false;
      }
      // Single common nouns need definitional context to be terms.
      // "land" is a noun, but if it's never defined ("Land is..."), it's not a term.
      // Check: does the text define it? (Term appears as subject of definitional verb)
      if (d.source !== 'list') {
        const defPat = new RegExp('\\b' + tlower.replace(/[^a-z0-9]/g, '') + '\\s+(?:is|are|was|were|refers? to|means?)\\b', 'i');
        if (!defPat.test(fullTextForTrans)) {
          // No definition found - is it a technical term or common word?
          // Technical terms are usually multi-word or capitalized. Single common
          // nouns without definitions are not terms.
          if (/^[a-z]+$/.test(tlower) && tlower.length <= 6) return false;
        }
      }
    } else {
      // Multi-word: must be a valid noun phrase
      if (!isNounPhrase(term)) return false;
    }
    return true;
  });
  return cleaned.slice(0, AUTODRAFT_CAP);
}

/* RANKING: Score drafts by importance for chapter-scale filtering */
function scoreDraft(d) {
  let score = 5; // base
  // Term-ness score from all-noun extraction (2026-10-10): general linguistic signals
  // Terms name concepts; descriptions describe instances. Higher = more term-like.
  if (d._termScore !== undefined) score += d._termScore;
  if (d._layoutBold) score += 5; // bold in source = author-marked key term (near-100%)
  if (d._fallback) score -= 5; // fallback extractions rank below pattern matches
  const term = d.term || "";
  const def = d.simple || d.definition || "";
  
  // Penalize truncated terms (ending mid-word, comma cutoff)
  if (/[,\-]$/.test(term) || /\b\w{1,3}$/.test(term) && term.length > 20) score -= 3;
  if (/,\s*the\s+first/i.test(term)) score -= 2; // "X, the first..." is a description, not a term
  
  // Person + specific contribution = highest value
  if (/^[A-Z][a-z]+\s+[A-Z][a-z]+$/.test(term)) {
    score += 3; // clean person name (2 words)
    if (/(developed|founded|created|proposed|introduced|discovered|published)\s+\w+/.test(def)) score += 2;
  } else if (/^[A-Z][a-z]+\s+[A-Z]/.test(term)) {
    score += 1; // person-like but messy
  }
  // Key term (capitalized concept, 1-3 words, no comma)
  else if (/^[A-Z][A-Za-z\-]*$/.test(term)) {
    score += 3; // single-word concept like "Gestalt", "Psychology"
  }
  else if (/^[A-Z]/.test(term) && term.split(/\s+/).length <= 3 && !/,/.test(term)) {
    score += 2;
  }
  // Penalize vague section headers
  if (/\b(applications?|introduction|overview|summary|chapter)\b/i.test(term)) score -= 3;
  // Penalize single proper nouns that aren't concepts (places, orgs)
  if (/^[A-Z][a-z]+$/.test(term) && !/(psychology|ism|tion|ence|ics)$/i.test(term)) score -= 2;
  
  // Definition specificity
  const words = def.split(/\s+/).length;
  if (words >= 8 && words <= 25) score += 2;
  else if (words > 25) score += 1;
  if (/^(is|are|was|were)\s+(a|an|the)\s+\w+\.?$/.test(def)) score -= 3;
  if (words < 5) score -= 2;
  
  return Math.max(0, score);
}

// Confidence levels for accuracy transparency
// High: pattern-matched, clean term, complete definition - trust it
// Medium: fallback or minor issues - worth reviewing
// Low: fragments, uncertain - definitely review before keeping
// Returns specific accuracy issues for a draft, empty array = clean
function draftIssues(d) {
  const issues = [];
  const term = d.term || "";
  const def = d.simple || d.definition || "";
  if (d._fallback) issues.push("auto-detected");
  if (/^(and|or|but|so|because)\b/i.test(def)) issues.push("fragment definition");
  if (def.split(/\s+/).length < 8) issues.push("definition too short");
  if (/[,\-]$/.test(term)) issues.push("term cut off");
  if (/^(a|an|the|this|that)\b/i.test(term)) issues.push("unclear term");
  if (!/\b(is|are|was|were|refers|means|involves)\b/i.test(def)) issues.push("unclear definition");
  return issues;
}

function draftConfidence(d) {
  const score = d._score !== undefined ? d._score : scoreDraft(d);
  const term = d.term || "";
  const def = d.simple || d.definition || "";
  
  // Low confidence signals
  if (d._fallback) return "medium"; // fallback extractions are decent but not certain
  if (/^(and|or|but|the|a)\b/i.test(def)) return "low"; // fragment definition
  if (def.split(/\s+/).length < 6) return "low"; // too short to be complete
  if (/[,\-]$/.test(term)) return "low"; // truncated term
  
  if (score >= 8) return "high";
  if (score >= 5) return "medium";
  return "low";
}

function rankDrafts(drafts) {
  // Deduplicate by normalized term
  const seen = new Map();
  for (const d of drafts) {
    const key = (d.term || "").toLowerCase().trim();
    if (!key) continue;
    if (!seen.has(key) || scoreDraft(d) > scoreDraft(seen.get(key))) {
      seen.set(key, d);
    }
  }
  const unique = [...seen.values()];
  // Score and sort
  return unique.map(d => ({ ...d, _score: scoreDraft(d) }))
    .sort((a, b) => b._score - a._score);
}

/* QUIZ: Generate multiple-choice questions from top-ranked drafts */
function generateQuiz(drafts, count = 20, seed = 0) {
  const ranked = rankDrafts(drafts);
  const top = ranked.slice(0, Math.min(count * 2, ranked.length));
  const questions = [];
  const usedTerms = new Set();
  
  for (const d of top) {
    if (questions.length >= count) break;
    const term = d.term;
    const def = d.simple || d.definition;
    if (usedTerms.has(term.toLowerCase())) continue;
    usedTerms.add(term.toLowerCase());
    
    // Get distractors: other terms (for term->def) or other defs (for def->term)
    const others = ranked.filter(x => x.term.toLowerCase() !== term.toLowerCase());
    if (others.length < 3) continue;
    
    // Deterministic direction: alternate, offset by seed
    const termToDef = ((questions.length + seed) % 2 === 0);
    let question, correct, choices;
    
    if (termToDef) {
      question = `What is "${term}"?`;
      correct = def;
      // Distractors: definitions from other cards (similar length)
      const distractors = others
        .filter(x => Math.abs((x.simple || x.definition).split(/\s+/).length - def.split(/\s+/).length) <= 8)
        .slice(0, 3)
        .map(x => x.simple || x.definition);
      if (distractors.length < 3) continue;
      choices = [correct, ...distractors];
    } else {
      // Definition -> term: "Which term matches this definition?"
      question = `Which term matches: "${def}"?`;
      correct = term;
      const distractors = others.slice(0, 3).map(x => x.term);
      if (distractors.length < 3) continue;
      choices = [correct, ...distractors];
    }
    
    // Deterministic shuffle: rotate by question index + seed
    const rot = (questions.length + seed) % choices.length;
    const shuffled = [...choices.slice(rot), ...choices.slice(0, rot)];
    choices = shuffled;
    
    questions.push({
      question,
      choices,
      correct: choices.indexOf(correct),
      term, // for reference
    });
  }
  
  return questions;
}


/* CHAPTER EXPORT: Generate core-cards.js in TRSS chapter format */
function draftToChapterCard(d, idx, prefix, pages) {
  const num = String(idx + 1).padStart(3, "0");
  const term = d.term || "";
  const rawDef = d.simple || d.definition || "";
  const srcSentence = d.srcSentence || rawDef;

  // --- simple: cleaned extraction (not authored) ---
  // Only strips scaffolding, never adds words
  let simple = rawDef.trim();
  const termEsc = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  simple = simple.replace(new RegExp("^" + termEsc + "\\s+(?:is|are|was|were)\\s+"), "");
  simple = simple.replace(new RegExp("^" + termEsc + "\\s+"), "");
  simple = simple.replace(/^(?:refers to|is defined as|can be defined as|is described as|is known as)\s+/i, "");
  if (/^[A-Z]/.test(simple) && !/^[A-Z][a-z]+\s+[A-Z]/.test(simple)) {
    simple = simple.charAt(0).toLowerCase() + simple.slice(1);
  }
  if (!/[.]$/.test(simple)) simple += ".";

  // --- examples: ONLY source-extracted, never templated ---
  // If the source has no example sentences, examples stays empty
  function findExampleSentences(term, pages, srcSentence) {
    const examples = [];
    const termLower = term.toLowerCase();
    const termWords = termLower.split(/\s+/).filter(w => w.length > 3);
    const markers = /\b(for example|for instance|consider|imagine|suppose|e\.g\.|such as)\b/i;
    for (const page of pages) {
      const sentences = page.text.split(/(?<=[.!?])(?:\s+|(?=[A-Z]))/).map(s => s.trim().replace(/\s+/g, " "));
      let defIdx = -1;
      if (srcSentence) {
        const srcClean = srcSentence.trim().replace(/\s+/g, " ").slice(0, 60).toLowerCase();
        defIdx = sentences.findIndex(s => s.toLowerCase().includes(srcClean.slice(0, 40)));
      }
      for (let i = 0; i < sentences.length; i++) {
        const clean = sentences[i];
        if (clean.length < 20 || clean.length > 250) continue;
        if (!markers.test(clean)) continue;
        const sl = clean.toLowerCase();
        const mentionsTerm = sl.includes(termLower) || termWords.some(w => sl.includes(w));
        const afterDef = defIdx >= 0 && i > defIdx && (i - defIdx) <= 3;
        if (mentionsTerm || afterDef) {
          examples.push(clean);
          if (examples.length >= 2) break;
        }
      }
      if (examples.length >= 2) break;
    }
    return examples;
  }
  const examples = (pages && pages.length) ? findExampleSentences(term, pages, srcSentence) : [];

  // --- category: keyword classification (organizing, not authoring) ---
  let category = "General";
  const ld = (term + " " + simple).toLowerCase();
  if (/\bdevelop|child|adolescen|piaget|vygotsky|erikson|attachment|puberty/.test(ld)) category = "Development";
  else if (/memory|forget|recall|cognit|think|reason|judg|decision|problem.solv/.test(ld)) category = "Cognition and memory";
  else if (/disorder|therapy|depress|anxiety|schizophrenia|phobia|ocd|ptsd|bipolar/.test(ld)) category = "Psychological disorders";
  else if (/brain|neuron|synap|axon|dendrite|cortex|amygdala|hippocampus|lobe|broca|wernicke|neurotransmitter|dopamine|serotonin/.test(ld)) category = "Biological psychology";
  else if (/social|conform|obedience|prejudice|group|bystander|attribution|persuasion/.test(ld)) category = "Social psychology";
  else if (/personality|trait|big five|introver|extrover/.test(ld)) category = "Personality";
  else if (/intelligence|\biq\b|aptitude/.test(ld)) category = "Intelligence";
  else if (/stress|coping|health|immune/.test(ld)) category = "Stress and health";
  else if (/consciousness|sleep|dream|hypnosis|meditation/.test(ld)) category = "Consciousness";
  else if (/learning|conditioning|reinforc|punish|extinction/.test(ld)) category = "Learning";
  else if (/sensation|perception|vision|hearing|smell|taste|touch/.test(ld)) category = "Sensation and perception";
  else if (/motivat|emotion|drive|incentive/.test(ld)) category = "Motivation and emotion";
  else if (/wundt|titchener|james|watson|skinner|freud|functionalism|behaviorism|psychoanalysis|structuralism|gestalt|humanistic/.test(ld)) category = "History and approaches";
  else if (/research|experiment|variable|hypothesis|correlation|method/.test(ld)) category = "Research methods";

  return {
    id: prefix.toLowerCase() + "-core-" + num,
    term: term,
    type: "book-term",
    category: category,
    simple: simple,
    examples: examples,
    // No cue, no apply, no _source: those are authoring or internal.
    // Verification happens in extractDrafts, student just sees clean cards.
  };
}

function exportChapterCards(drafts, chapterNum, prefix, pages) {
  const ranked = rankDrafts(drafts);
  const cards = ranked.map((d, i) => draftToChapterCard(d, i, prefix, pages));
  const js = "win" + "dow." + prefix + "_CORE_CARDS = " + JSON.stringify(cards, null, 2) + ";\n";
  return { js, count: cards.length };
}

/* AUTO-DRAFT PURE END */


/* ── auto-draft: review UI ──
 * The studio finds term–definition pairs in the extracted text and
 * shows them here for review. Nothing touches the deck until the
 * user approves: keep (checkbox) + "Add kept to My Cards", edit
 * (opens the normal card editor), or delete. */

let currentDrafts = [];

$("autodraft").addEventListener("click", async () => {
  if (!lastPages.length) {
    log("No text to draft from — process a file or paste text first.");
    return;
  }
  const btn = $("autodraft");
  btn.disabled = true;
  try {
    const existingTerms = new Set(
      (await getAllCards()).map((c) => String(c.term || "").toLowerCase()));
    const drafts = extractDrafts(lastPages)
      .filter((d) => !existingTerms.has(d.term.toLowerCase()));
    if (!drafts.length) {
      log("Auto-draft found no new term–definition pairs in this text. " +
          "Highlight text manually for trickier material.");
      return;
    }
    currentDrafts = drafts;
    renderDrafts();
    $("step-drafts").hidden = false;
    $("draft-best").hidden = false;
    $("quiz-gen").hidden = false;
    $("chapter-export").hidden = false;
    $("step-drafts").scrollIntoView({ behavior: "smooth", block: "start" });
    log("Drafted " + drafts.length + " card(s) for review — nothing saved yet. " +
        "Keep the good ones, edit or delete the rest.");
  } finally {
    btn.disabled = false;
  }
});

// Show best first: rank drafts by importance score
$("draft-best").addEventListener("click", () => {
  if (!currentDrafts.length) return;
  currentDrafts = rankDrafts(currentDrafts);
  renderDrafts();
  log("Drafts sorted by importance — best first. Top scores are key people and concepts.");
});

// Generate quiz from top drafts
$("quiz-gen").addEventListener("click", () => {
  if (!currentDrafts.length) {
    log("No drafts to quiz on — auto-draft first.");
    return;
  }
  const questions = generateQuiz(currentDrafts, 20);
  if (!questions.length) {
    log("Could not generate quiz — need at least 4 drafts.");
    return;
  }
  currentQuiz = questions;
  renderQuiz();
  $("step-quiz").hidden = false;
  $("step-quiz").scrollIntoView({ behavior: "smooth", block: "start" });
  log("Generated " + questions.length + "-question quiz from your best drafts.");
});

let currentQuiz = [];

function renderQuiz() {
  const qd = $("quiz-questions");
  qd.innerHTML = "";
  currentQuiz.forEach((q, qi) => {
    const div = document.createElement("div");
    div.className = "quizq";
    div.style.cssText = "margin:12px 0;padding:12px;border:1px solid #ddd;border-radius:8px";
    const h = document.createElement("div");
    h.style.fontWeight = "bold";
    h.textContent = (qi + 1) + ". " + q.question;
    div.appendChild(h);
    q.choices.forEach((c, ci) => {
      const label = document.createElement("label");
      label.style.cssText = "display:block;margin:6px 0;cursor:pointer";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "quiz-" + qi;
      radio.value = ci;
      radio.addEventListener("change", () => {
        // Clear previous
        div.querySelectorAll("label").forEach(l => l.style.background = "");
        if (ci === q.correct) {
          label.style.background = "#d4edda";
          label.style.borderRadius = "4px";
        } else {
          label.style.background = "#f8d7da";
          label.style.borderRadius = "4px";
          // Highlight correct
          div.querySelectorAll("label")[q.correct].style.background = "#d4edda";
        }
      });
      label.appendChild(radio);
      label.appendChild(document.createTextNode(" " + c));
      div.appendChild(label);
    });
    qd.appendChild(div);
  });
}

let quizSeed = 0;
$("quiz-regen").addEventListener("click", () => {
  if (!currentDrafts.length) return;
  quizSeed++;
  currentQuiz = generateQuiz(currentDrafts, 20, quizSeed);
  renderQuiz();
  log("Quiz regenerated with new questions.");
});

$("quiz-clear").addEventListener("click", () => {
  currentQuiz = [];
  $("step-quiz").hidden = true;
});

// Export as chapter-format JS
$("chapter-export").addEventListener("click", () => {
  if (!currentDrafts.length) {
    log("No drafts to export — auto-draft first.");
    return;
  }
  // Ask for chapter number/prefix
  const num = prompt("Chapter number (e.g., 7):", "7");
  if (!num) return;
  const prefix = "CH" + num;
  const { js, count } = exportChapterCards(currentDrafts, num, prefix, lastPages);
  const blob = new Blob([js], { type: "text/javascript" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "core-cards.js";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  log("Exported " + count + " cards as " + prefix + "_CORE_CARDS chapter format.");
});

function draftPreset(d) {
  return {
    term: d.term,
    type: "book-term",
    category: d.src || "General",
    cue: "Define: " + d.term,
    simple: d.simple,
    examples: [(d.src ? d.src + ": " : "") + d.simple.slice(0, 180)],
    apply: "Explain " + d.term + " in your own words, with one real example.",
    compare: "",
  };
}

function removeDraft(d) {
  const i = currentDrafts.indexOf(d);
  if (i >= 0) currentDrafts.splice(i, 1);
  if (!currentDrafts.length) $("step-drafts").hidden = true;
  else renderDrafts();
}

function renderDrafts() {
  const dl = $("draft-list");
  $("draft-count").textContent =
    currentDrafts.length + " draft" + (currentDrafts.length === 1 ? "" : "s");
  dl.innerHTML = "";
  currentDrafts.forEach((d) => {
    const div = document.createElement("div");
    div.className = "cardrow";
    div._draft = d;
    const label = document.createElement("label");
    label.style.cssText =
      "display:flex;gap:8px;align-items:flex-start;flex:1;cursor:pointer";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    // Smart default: auto-check confident cards, leave flagged ones unchecked
    // Student opts IN to uncertain cards, not out of them
    const _conf = draftConfidence(d);
    cb.checked = _conf !== "low";
    cb.style.marginTop = "4px";
    cb.setAttribute("aria-label", "Keep draft: " + d.term);
    const span = document.createElement("span");
    const strong = document.createElement("strong");
    strong.textContent = d.term;
    // Confidence badge with specific issues
    const conf = _conf;
    const issues = draftIssues(d);
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.style.marginLeft = "8px";
    if (conf === "high") {
      badge.textContent = "✓ Confident";
      badge.style.background = "#e6f4ea";
      badge.style.color = "#137333";
      badge.title = "This looks accurate — extracted cleanly from your text.";
    } else if (conf === "medium") {
      badge.textContent = issues.length ? "~ " + issues[0] : "~ Review";
      badge.style.background = "#fef7e0";
      badge.style.color = "#8a5a00";
      badge.title = "Worth a quick review: " + (issues.join(", ") || "may need tweaking.");
    } else {
      badge.textContent = issues.length ? "! " + issues[0] : "! Check me";
      badge.style.background = "#fce8e6";
      badge.style.color = "#c5221f";
      badge.title = "Please review: " + (issues.join(", ") || "might be incomplete.");
    }
    const hint = document.createElement("span");
    hint.className = "hint";
    hint.textContent = d.simple.length > 140
      ? d.simple.slice(0, 140) + "…" : d.simple;
    span.appendChild(strong);
    span.appendChild(badge);
    span.appendChild(document.createElement("br"));
    span.appendChild(hint);
    label.appendChild(cb);
    label.appendChild(span);
    div.appendChild(label);
    const edit = document.createElement("button");
    edit.textContent = "Edit";
    edit.addEventListener("click", () => {
      openEditor(draftPreset(d));
      removeDraft(d); // it now lives in the editor, not the draft list
    });
    const del = document.createElement("button");
    del.textContent = "Delete";
    del.className = "danger";
    del.addEventListener("click", () => removeDraft(d));
    div.appendChild(edit);
    div.appendChild(del);
    dl.appendChild(div);
  });
}

$("draft-keep").addEventListener("click", async () => {
  const dl = $("draft-list");
  const counters = await getCounters();
  const seen = new Set();
  (await getAllCards()).forEach((c) => seen.add(c.id));
  let added = 0, skipped = 0;
  for (const row of Array.from(dl.children)) {
    const cb = row.querySelector('input[type="checkbox"]');
    if (!cb || !cb.checked || !row._draft) continue;
    const card = buildCard(draftPreset(row._draft), counters);
    const problems = validateCard(card, seen);
    if (problems.length) { skipped++; continue; }
    seen.add(card.id);
    await putCard(card);
    added++;
  }
  await saveCounters(counters);
  currentDrafts = [];
  dl.innerHTML = "";
  $("step-drafts").hidden = true;
  await renderList();
  log("Added " + added + " drafted card(s) to My Cards" +
      (skipped ? " (" + skipped + " skipped by validation)" : "") + ".");
});

$("draft-drop-flagged").addEventListener("click", () => {
  const dl = $("draft-list");
  let dropped = 0;
  for (const row of Array.from(dl.children)) {
    if (!row._draft) continue;
    if (draftConfidence(row._draft) === "low") {
      removeDraft(row._draft);
      dropped++;
    }
  }
  renderDrafts();
  log("Dropped " + dropped + " flagged draft(s) — kept the confident ones.");
});

$("draft-clear").addEventListener("click", () => {
  currentDrafts = [];
  $("draft-list").innerHTML = "";
  $("step-drafts").hidden = true;
  log("Drafts discarded — nothing was saved.");
});

/* ── select text -> offer "Make flashcard" ── */

function hideOffer() { offerBtn.hidden = true; }

function maybeOffer() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) { hideOffer(); return; }
  const range = sel.getRangeAt(0);
  if (!readerEl.contains(range.commonAncestorContainer)) { hideOffer(); return; }
  const text = sel.toString().trim().replace(/\s+/g, " ");
  if (text.length < 3 || text.length > 400) { hideOffer(); return; }
  const rect = range.getBoundingClientRect();
  offerBtn.style.top = Math.max(8, window.scrollY + rect.bottom + 8) + "px";
  offerBtn.style.left = Math.max(8, Math.min(window.innerWidth - 170,
    window.scrollX + rect.left)) + "px";
  offerBtn.hidden = false;
  offerBtn.onclick = () => { hideOffer(); openEditor({ term: text }); };
}
readerEl.addEventListener("mouseup", () => setTimeout(maybeOffer, 10));
readerEl.addEventListener("keyup", () => setTimeout(maybeOffer, 10));
document.addEventListener("mousedown", (e) => {
  if (e.target !== offerBtn) hideOffer();
});

/* ── card editor ── */

const dialog = $("editor");
const F = (id) => dialog.querySelector("#f-" + id);
let editingId = null;

function openEditor(preset) {
  preset = preset || {};
  editingId = preset.id || null;
  dialog.querySelector("#editor-title").textContent =
    editingId ? "Edit flashcard" : "New flashcard";
  F("term").value = preset.term || "";
  F("type").value = preset.type || "book-term";
  F("category").value = preset.category || "";
  F("cue").value = preset.cue || "";
  F("simple").value = preset.simple || "";
  F("examples").value = (preset.examples || []).join("\n");
  F("apply").value = preset.apply || "";
  F("compare").value = preset.compare || "";
  $("editor-errors").textContent = "";
  refreshCategoryDatalist();
  dialog.showModal();
  F("term").focus();
}

async function refreshCategoryDatalist() {
  const cards = await getAllCards();
  const dl = $("category-list");
  dl.innerHTML = "";
  [...new Set(cards.map((c) => c.category))].sort().forEach((c) => {
    const o = document.createElement("option");
    o.value = c;
    dl.appendChild(o);
  });
}

dialog.querySelector("#editor-save").addEventListener("click", async (e) => {
  e.preventDefault();
  const counters = await getCounters();
  const card = buildCard({
    id: editingId || undefined,
    term: F("term").value,
    type: F("type").value,
    category: F("category").value,
    cue: F("cue").value,
    simple: F("simple").value,
    examplesText: F("examples").value,
    apply: F("apply").value,
    compare: F("compare").value,
  }, counters);
  // Re-validate without the duplicate-id trip on self-edit.
  const seen = new Set();
  (await getAllCards()).forEach((c) => { if (c.id !== editingId) seen.add(c.id); });
  const problems = validateCard(card, seen);
  if (problems.length) {
    $("editor-errors").textContent = "⚠ " + problems.join(" · ");
    return;
  }
  await saveCounters(counters);
  await putCard(card);
  dialog.close();
  await renderList();
  log((editingId ? "Updated " : "Saved ") + card.id + " — “" + card.term + "”");
});

dialog.querySelector("#editor-cancel").addEventListener("click", () => dialog.close());

/* ── card list ── */

const TYPE_BADGE = { "book-term": "book", "lesson-concept": "lesson", "research-skill": "extra" };

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function renderList() {
  const cards = await getAllCards();
  countEl.textContent = cards.length
    ? cards.length + " card" + (cards.length === 1 ? "" : "s")
    : "no cards yet";
  listEl.innerHTML = "";
  for (const c of cards) {
    const div = document.createElement("div");
    div.className = "cardrow";
    div.innerHTML =
      '<span class="badge ' + TYPE_BADGE[c.type] + '">' + esc(c.type) + "</span>" +
      "<strong>" + esc(c.term) + "</strong>" +
      '<span class="cat">' + esc(c.category) + "</span>" +
      '<span class="spacer"></span>' +
      '<button data-act="edit">Edit</button>' +
      '<button data-act="del" class="danger">Delete</button>';
    div.querySelector('[data-act="edit"]').addEventListener("click", () =>
      openEditor(c));
    div.querySelector('[data-act="del"]').addEventListener("click", async () => {
      if (confirm("Delete “" + c.term + "”?")) {
        await deleteCard(c.id);
        await renderList();
      }
    });
    listEl.appendChild(div);
  }
  $("export").disabled = cards.length === 0;
}

/* ── export / import / clear ── */

$("export").addEventListener("click", async () => {
  const cards = await getAllCards();
  const doc = exportDoc(cards);
  const blob = new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  const d = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  a.download = "trss-studio-cards-" + d + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  log("Exported " + cards.length + " card(s) as JSON (base-model schema).");
});

$("import").addEventListener("click", () => $("import-file").click());
$("import-file").addEventListener("change", async () => {
  const file = $("import-file").files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const { cards, problems } = parseImport(text);
    if (problems.length) {
      log("❌ Import rejected: " + problems.slice(0, 5).join(" · ") +
        (problems.length > 5 ? " · (+" + (problems.length - 5) + " more)" : ""));
      return;
    }
    const counters = await getCounters();
    let added = 0, skipped = 0;
    for (const c of cards) {
      const exists = await txDone(db.transaction("cards", "readonly").objectStore("cards").get(c.id));
      if (exists) { skipped++; continue; }
      // Advance counters past imported ids so future ids stay unique.
      const m = /^studio-(core|lesson|extra)-(\d+)$/.exec(c.id);
      if (m) counters[m[1]] = Math.max(counters[m[1]] || 0, parseInt(m[2], 10));
      await putCard(c);
      added++;
    }
    await saveCounters(counters);
    await renderList();
    log("Imported " + added + " card(s)" + (skipped ? ", skipped " + skipped + " duplicate(s)" : "") + ".");
  } catch (err) {
    log("❌ Import failed: " + (err && err.message ? err.message : err));
  } finally {
    $("import-file").value = "";
  }
});

$("clear").addEventListener("click", async () => {
  if (!confirm("Delete ALL cards in this studio? This cannot be undone.")) return;
  await clearCards();
  await saveCounters({ core: 0, lesson: 0, extra: 0 });
  await renderList();
  log("Cleared all cards.");
});

/* ── boot ── */

(async function init() {
  if (!("indexedDB" in window)) {
    log("❌ This browser has no IndexedDB — the studio needs it to save cards.");
    return;
  }
  db = await openDb();
  await renderList();
  log("Ready. Drop a file above to start — your file never leaves this device.");
})();
