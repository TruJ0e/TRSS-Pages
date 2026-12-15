// TRSS — Chapter Cram Sheet (Candidate 2).
//
// A read-only consumer of the chapter's existing card data
// (window.<PREFIX>_CORE_CARDS / _LESSON_CARDS / _EXTRA_CARDS — the same
// records that feed the flashcards). It never calls into study.js and never
// writes study state: opening the sheet only swaps which .page-view is
// visible and restores the exact previous view on return.
//
// Layout is resolved deterministically (spec 3.3): full → compact → minimum
// readable → mixed definitions → term-only → selected terms → safe failure.
// Columns are packed explicitly from measured block heights, so the printed
// page never depends on browser column fragmentation.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.TRSSCramSheet = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const PX_PER_IN = 96;
  const PAGE = Object.freeze({
    paper: "US Letter",
    widthIn: 8.5,
    heightIn: 11,
    marginIn: 1,
    contentWidthIn: 6.5,
    contentHeightIn: 9,
    gutterIn: 0.25,
    columnWidthIn: 3.125,
    toleranceIn: 0.15,
    columns: 2,
  });
  // Usable vertical space for the whole sheet, after the tolerance reserve.
  const SHEET_LIMIT_PX = (PAGE.contentHeightIn - PAGE.toleranceIn) * PX_PER_IN;

  // Typography per stage (points). Minimums follow spec 4.2.
  const TYPE = Object.freeze({
    full: { id: "full", bodyPt: 11, titlePt: 16, sectionPt: 12, idPt: 10, noticePt: 10, metaPt: 9, compact: false },
    compact: { id: "compact", bodyPt: 11, titlePt: 16, sectionPt: 12, idPt: 10, noticePt: 10, metaPt: 9, compact: true },
    minimum: { id: "minimum", bodyPt: 10, titlePt: 14, sectionPt: 11, idPt: 9, noticePt: 10, metaPt: 9, compact: true },
  });
  const MIN_BODY_PT = 10;
  const MIN_META_PT = 9;

  const STATES = Object.freeze({
    COMPLETE: "complete",
    PARTIAL: "partial-definitions",
    TERM_ONLY: "term-only",
    SELECTED: "selected-terms",
    MISSING: "missing-content",
    FAILED: "fit-failed",
  });

  function normalizeWhitespace(text) {
    return String(text).replace(/\s+/g, " ").trim();
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function canonicalUrl(config) {
    if (config && typeof config.canonicalUrl === "string" && config.canonicalUrl.trim()) {
      return config.canonicalUrl.trim();
    }
    const course = (config && config.course) || "general-psychology";
    return `https://trss.trujoedigital.com/${course}/chapter-${config && config.num}/`;
  }

  function cardSourcesFor(config, scope) {
    const prefix = config && config.prefix;
    if (!prefix || !scope) return [];
    return ["_CORE_CARDS", "_LESSON_CARDS", "_EXTRA_CARDS"].map((suffix) => scope[prefix + suffix]);
  }

  // Build the read-only content model. Sections appear in first-appearance
  // order of the source records (the chapter order); records keep their
  // relative order inside a section. Nothing is deduplicated or rewritten.
  function buildModel(config, sources) {
    const issues = [];
    const sections = [];
    const byName = new Map();
    let order = 0;
    const lists = Array.isArray(sources) ? sources : [];
    lists.forEach((list, listIndex) => {
      if (list === undefined) return;
      if (!Array.isArray(list)) {
        issues.push(`card source ${listIndex + 1} is not a list`);
        return;
      }
      list.forEach((card, index) => {
        const label = card && card.id ? card.id : `source ${listIndex + 1} record ${index + 1}`;
        if (!card || typeof card !== "object") {
          issues.push(`${label}: not a card record`);
          return;
        }
        if (typeof card.term !== "string" || !card.term.trim()) {
          issues.push(`${label}: missing term`);
          return;
        }
        if (typeof card.category !== "string" || !card.category.trim()) {
          issues.push(`${label}: missing section`);
          return;
        }
        const definition =
          typeof card.simple === "string" && card.simple.trim() ? normalizeWhitespace(card.simple) : null;
        if (definition === null) issues.push(`${label}: definition not available`);
        let section = byName.get(card.category);
        if (!section) {
          section = { name: normalizeWhitespace(card.category), entries: [] };
          byName.set(card.category, section);
          sections.push(section);
        }
        section.entries.push({
          key: `e${order}`,
          order: order++,
          id: card.id || null,
          term: normalizeWhitespace(card.term),
          definition,
        });
      });
    });
    const totalTerms = sections.reduce((n, s) => n + s.entries.length, 0);
    const definitionsAvailable = sections.reduce(
      (n, s) => n + s.entries.filter((e) => e.definition !== null).length,
      0,
    );
    const num = config && config.num;
    const title = config && typeof config.title === "string" ? normalizeWhitespace(config.title) : "";
    return {
      ok: totalTerms > 0 && Boolean(title) && num !== undefined && num !== null,
      unitLabel: (config && config.unitLabel) || `Chapter ${num}`,
      title,
      courseName: (config && config.courseName) || "",
      canonicalUrl: canonicalUrl(config),
      sections,
      totalTerms,
      definitionsAvailable,
      issues,
    };
  }

  // Round-robin across sections in chapter order: the 1st entry of every
  // section, then the 2nd of every section, and so on (spec 2.4 / 3.5).
  function roundRobinOrder(sections) {
    const out = [];
    const depth = Math.max(0, ...sections.map((s) => s.entries.length));
    for (let i = 0; i < depth; i++) {
      sections.forEach((s) => {
        if (s.entries[i]) out.push(s.entries[i]);
      });
    }
    return out;
  }

  // Pack included entries into columns. Entries are atomic; a section heading
  // always travels with its first entry; a section continuing in a new column
  // repeats its heading with a "continued" label. Returns null on overflow.
  function packColumns(sections, plan, metrics, columnHeight, columnCount) {
    const count = columnCount || PAGE.columns;
    const columns = [[]];
    let used = 0;
    for (const section of sections) {
      const entries = section.entries.filter((e) => plan.terms.has(e.key));
      let headingPlaced = false;
      for (const entry of entries) {
        const withDef = plan.definitions.has(entry.key);
        const entryH = metrics.entry(entry, withDef);
        const lead = headingPlaced ? 0 : metrics.heading(section, false);
        if (used + lead + entryH <= columnHeight) {
          if (!headingPlaced) columns[columns.length - 1].push({ kind: "heading", section, continued: false });
          columns[columns.length - 1].push({ kind: "entry", entry, withDef });
          used += lead + entryH;
          headingPlaced = true;
          continue;
        }
        if (columns.length >= count) return null;
        columns.push([]);
        const continued = headingPlaced;
        const head = metrics.heading(section, continued);
        if (head + entryH > columnHeight) return null;
        columns[columns.length - 1].push({ kind: "heading", section, continued });
        columns[columns.length - 1].push({ kind: "entry", entry, withDef });
        used = head + entryH;
        headingPlaced = true;
      }
    }
    while (columns.length < count) columns.push([]);
    return columns;
  }

  function plural(n, one, many) {
    return `${n} ${n === 1 ? one : many}`;
  }

  // Interface wording only — never academic content. Counts come from data.
  function coverageNotice(model, plan, state) {
    const included = model.sections.flatMap((s) => s.entries.filter((e) => plan.terms.has(e.key)));
    const nTerms = included.length;
    const withDef = included.filter((e) => plan.definitions.has(e.key)).length;
    const missing = included.filter((e) => e.definition === null).length;
    const missingNote = missing
      ? ` ${plural(missing, "term has", "terms have")} no definition in the chapter source.`
      : "";
    if (state === STATES.COMPLETE) {
      if (!missing) {
        return `Complete coverage: all ${plural(model.totalTerms, "term", "terms")} and definitions in this chapter.`;
      }
      return `All ${plural(model.totalTerms, "term", "terms")} included; definitions shown for ${withDef} of ${nTerms}.${missingNote}`;
    }
    if (state === STATES.PARTIAL) {
      return (
        `All ${plural(model.totalTerms, "term", "terms")} included. Complete definitions shown for ${withDef} of ${nTerms} terms; ` +
        `the rest are listed by name only because their definitions did not fit on one readable page.${missingNote} ` +
        "See the full chapter for the remaining definitions."
      );
    }
    if (state === STATES.TERM_ONLY) {
      return (
        `All ${plural(model.totalTerms, "term", "terms")} included without definitions — definitions did not fit on one readable page. ` +
        "See the full chapter for definitions."
      );
    }
    if (state === STATES.SELECTED) {
      return (
        "Selected terms only — not a complete chapter review. " +
        `${nTerms} of ${model.totalTerms} terms included, without definitions. See the full chapter for remaining terms.`
      );
    }
    return "";
  }

  function makePlan(terms, definitions) {
    return { terms: new Set(terms.map((e) => e.key)), definitions: new Set(definitions.map((e) => e.key)) };
  }

  // Try a plan at a typography stage: measure the frame with the notice the
  // plan would print, pack, then verify the composed sheet.
  function attempt(model, measurer, typeId, plan, state) {
    const m = measurer(typeId);
    const notice = coverageNotice(model, plan, state);
    const frame = m.frame(notice);
    const columnHeight = SHEET_LIMIT_PX - frame;
    if (columnHeight <= 0) return null;
    const columns = packColumns(model.sections, plan, m, columnHeight);
    if (!columns) return null;
    const layout = { state, typeId, plan, columns, notice, columnHeight };
    if (m.verify && !m.verify(layout)) return null;
    return layout;
  }

  function allEntries(model) {
    return model.sections.flatMap((s) => s.entries);
  }

  // Deterministic fit-resolution sequence (spec 3.3). `measurer(typeId)`
  // returns { heading(section, continued), entry(entry, withDef),
  // frame(noticeText), verify?(layout) } in CSS pixels.
  function resolveLayout(model, measurer) {
    if (!model || !model.ok) {
      return { state: STATES.MISSING, stage: 0, columns: null, notice: "", plan: makePlan([], []) };
    }
    const entries = allEntries(model);
    const defined = entries.filter((e) => e.definition !== null);
    const full = makePlan(entries, defined);
    const stages = [
      [1, "full"],
      [2, "compact"],
      [3, "minimum"],
    ];
    for (const [stage, typeId] of stages) {
      const layout = attempt(model, measurer, typeId, full, STATES.COMPLETE);
      if (layout) return { ...layout, stage };
    }

    // Stage 4/5: keep every term; add complete definitions round-robin.
    const termOnly = makePlan(entries, []);
    if (attempt(model, measurer, "minimum", termOnly, STATES.TERM_ONLY)) {
      const chosen = [];
      for (const entry of roundRobinOrder(model.sections)) {
        if (entry.definition === null) continue;
        const trial = makePlan(entries, chosen.concat(entry));
        if (attempt(model, measurer, "minimum", trial, STATES.PARTIAL)) chosen.push(entry);
      }
      if (chosen.length) {
        const layout = attempt(model, measurer, "minimum", makePlan(entries, chosen), STATES.PARTIAL);
        if (layout) return { ...layout, stage: 4 };
      }
      const layout = attempt(model, measurer, "minimum", termOnly, STATES.TERM_ONLY);
      if (layout) return { ...layout, stage: 5 };
    }

    // Stage 6: representative round-robin selection of term names.
    const picked = [];
    for (const entry of roundRobinOrder(model.sections)) {
      const trial = picked.concat(entry);
      if (attempt(model, measurer, "minimum", makePlan(trial, []), STATES.SELECTED)) picked.push(entry);
    }
    const representative = model.sections.every((s) => s.entries.some((e) => picked.includes(e)));
    if (representative) {
      const layout = attempt(model, measurer, "minimum", makePlan(picked, []), STATES.SELECTED);
      if (layout) return { ...layout, stage: 6 };
    }

    // Stage 7: safe failure — printing disabled, nothing silently overflows.
    return { state: STATES.FAILED, stage: 7, columns: null, notice: "", plan: makePlan([], []) };
  }

  function formatPrintDate(date) {
    try {
      return date.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
    } catch (_e) {
      return date.toDateString();
    }
  }

  // ---------- HTML builders (strings; escaped) ----------

  function headerHtml(model) {
    const id = ["TRSS — TruReview Student Studier", model.courseName].filter(Boolean).join(" · ");
    return (
      '<div class="cram-sheet-header">' +
      `<p class="cram-sheet-id">${escapeHtml(id)}</p>` +
      `<p class="cram-sheet-title">${escapeHtml(model.unitLabel)}: ${escapeHtml(model.title)}</p>` +
      '<p class="cram-sheet-kind">Chapter Cram Sheet</p>' +
      "</div>"
    );
  }

  function noticeHtml(notice) {
    return notice ? `<p class="cram-sheet-notice">${escapeHtml(notice)}</p>` : "";
  }

  function footerHtml(model, dateText) {
    return (
      '<div class="cram-sheet-footer">' +
      `<p class="cram-sheet-url">${escapeHtml(model.canonicalUrl)}</p>` +
      '<p class="cram-sheet-meta">' +
      `<span>Printed: <span class="cram-print-date">${escapeHtml(dateText)}</span></span>` +
      '<span class="cram-page-no">1 of 1</span></p>' +
      "</div>"
    );
  }

  function headingHtml(section, continued) {
    return (
      `<div class="cram-sheet-section${continued ? " is-continued" : ""}">` +
      escapeHtml(section.name) +
      (continued ? ' <span class="cram-continued">(continued)</span>' : "") +
      "</div>"
    );
  }

  function entryHtml(entry, withDef) {
    return (
      `<div class="cram-sheet-entry" data-key="${escapeHtml(entry.key)}">` +
      `<b class="cram-sheet-term">${escapeHtml(entry.term)}</b>` +
      (withDef && entry.definition !== null ? ` <span class="cram-sheet-def">${escapeHtml(entry.definition)}</span>` : "") +
      "</div>"
    );
  }

  function sheetHtml(model, layout, dateText) {
    const cols = layout.columns
      .map(
        (col) =>
          '<div class="cram-sheet-col">' +
          col.map((item) => (item.kind === "heading" ? headingHtml(item.section, item.continued) : entryHtml(item.entry, item.withDef))).join("") +
          "</div>",
      )
      .join("");
    return (
      `<div class="cram-sheet type-${layout.typeId}" data-state="${layout.state}" data-stage="${layout.stage}">` +
      headerHtml(model) +
      noticeHtml(layout.notice) +
      `<div class="cram-sheet-cols">${cols}</div>` +
      footerHtml(model, dateText) +
      "</div>"
    );
  }

  // Accessible on-screen document: h1 → h2 per section → dl of terms, in
  // chapter order, showing exactly the printable selection.
  function screenHeadHtml(model) {
    return (
      '<p class="cram-doc-id">' + escapeHtml(["TRSS — TruReview Student Studier", model.courseName].filter(Boolean).join(" · ")) + "</p>" +
      `<h1 id="cramHeading" class="cram-doc-title" tabindex="-1">${escapeHtml(model.unitLabel)}: ${escapeHtml(model.title)} <span class="cram-doc-kind">— Chapter Cram Sheet</span></h1>`
    );
  }

  function screenDocHtml(model, layout) {
    return screenHeadHtml(model) + screenBodyHtml(model, layout);
  }

  function screenBodyHtml(model, layout) {
    const parts = [];
    if (layout && layout.columns) {
      parts.push(`<p class="cram-doc-notice" id="cramCoverage">${escapeHtml(layout.notice)}</p>`);
      model.sections.forEach((section) => {
        const entries = section.entries.filter((e) => layout.plan.terms.has(e.key));
        if (!entries.length) return;
        parts.push(`<section class="cram-doc-section"><h2>${escapeHtml(section.name)}</h2><dl>`);
        entries.forEach((e) => {
          parts.push(`<div class="cram-doc-entry"><dt>${escapeHtml(e.term)}</dt>`);
          if (layout.plan.definitions.has(e.key)) parts.push(`<dd>${escapeHtml(e.definition)}</dd>`);
          else if (e.definition === null) parts.push('<dd class="cram-doc-missing">Definition not available in the chapter source.</dd>');
          else parts.push('<dd class="cram-doc-missing">Definition omitted from this one-page sheet — see the full chapter.</dd>');
          parts.push("</div>");
        });
        parts.push("</dl></section>");
      });
    }
    parts.push(`<p class="cram-doc-source">Source: <span class="cram-doc-url">${escapeHtml(model.canonicalUrl)}</span></p>`);
    return parts.join("");
  }

  // ---------- Browser runtime ----------

  // Measures blocks with the real print stylesheet in an off-screen sheet
  // that is exactly one column/one content box wide (absolute units only).
  function createDomMeasurer(doc, model) {
    const host = doc.createElement("div");
    host.className = "cram-measure-host";
    host.setAttribute("aria-hidden", "true");
    doc.body.appendChild(host);
    const cache = new Map();

    function probeFor(typeId) {
      host.innerHTML =
        `<div class="cram-sheet type-${typeId}"><div class="cram-sheet-cols"><div class="cram-sheet-col" data-probe></div></div></div>`;
      return host.querySelector("[data-probe]");
    }

    function forType(typeId) {
      if (cache.has(typeId)) return cache.get(typeId);
      const heights = new Map();
      let probe = null;
      function blockHeight(html) {
        if (heights.has(html)) return heights.get(html);
        if (!probe || !probe.isConnected) probe = probeFor(typeId);
        probe.innerHTML = html;
        const value = probe.firstElementChild.getBoundingClientRect().height;
        if (!(value > 0)) throw new Error("cram sheet: measurement unavailable");
        heights.set(html, value);
        return value;
      }
      const metrics = {
        heading: (section, continued) => blockHeight(headingHtml(section, continued)),
        entry: (entry, withDef) => blockHeight(entryHtml(entry, withDef)),
        frame(notice) {
          probe = null;
          host.innerHTML =
            `<div class="cram-sheet type-${typeId}">${headerHtml(model)}${noticeHtml(notice)}` +
            `<div class="cram-sheet-cols"></div>${footerHtml(model, formatPrintDate(new Date()))}</div>`;
          return host.firstElementChild.getBoundingClientRect().height;
        },
        verify(layout) {
          probe = null;
          host.innerHTML = sheetHtml(model, { ...layout, stage: 0 }, formatPrintDate(new Date()));
          const sheet = host.firstElementChild;
          const fitsHeight = sheet.getBoundingClientRect().height <= SHEET_LIMIT_PX;
          const noSideways = Array.from(
            sheet.querySelectorAll(".cram-sheet-col, .cram-sheet-entry, .cram-sheet-footer p, .cram-sheet-header p, .cram-sheet-notice"),
          ).every((el) => el.scrollWidth <= Math.ceil(el.clientWidth) + 1);
          const withinWidth = sheet.scrollWidth <= Math.ceil(PAGE.contentWidthIn * PX_PER_IN) + 1;
          return fitsHeight && noSideways && withinWidth;
        },
      };
      cache.set(typeId, metrics);
      return metrics;
    }

    return {
      measurer: forType,
      destroy() {
        host.remove();
      },
    };
  }

  function layoutSignature(layout) {
    if (!layout || !layout.columns) return `${layout && layout.state}`;
    return JSON.stringify([
      layout.state,
      layout.typeId,
      layout.columns.map((col) => col.map((i) => (i.kind === "heading" ? `h:${i.section.name}:${i.continued}` : `e:${i.entry.key}:${i.withDef}`))),
    ]);
  }

  const PAGE_STYLE_ID = "cramPageStyle";
  const PAGE_RULE = `@page { size: letter portrait; margin: ${PAGE.marginIn}in; }`;

  function init(options) {
    if (typeof document === "undefined") return null;
    const opts = options || {};
    const win = opts.window || window;
    const doc = win.document;
    const config = opts.config || win.TRSS_CHAPTER;
    const view = doc.getElementById("cramView");
    const sheetHost = doc.getElementById("cramPrintSheet");
    if (!view || !sheetHost || !config) return null;
    if (view.dataset.cramReady === "1") return null;
    view.dataset.cramReady = "1";

    const docEl = view.querySelector("#cramDoc");
    const headEl = view.querySelector("#cramHead");
    const status = view.querySelector("#cramStatus");
    const printBtn = view.querySelector("#cramPrintBtn");
    const backBtn = view.querySelector("#cramBackBtn");
    const printHelp = view.querySelector("#cramPrintHelp");
    const fullLink = view.querySelector("#cramFullChapterLink");
    const openers = Array.from(doc.querySelectorAll("[data-cram-open]"));

    let model = null;
    let layout = null;
    let returnState = null;
    let open = false;
    let printing = false;
    const printSupported = typeof win.print === "function";

    function setStatus(text) {
      if (status) status.textContent = text;
    }

    function setPrintEnabled(enabled, reason) {
      if (!printBtn) return;
      printBtn.disabled = !enabled;
      printBtn.setAttribute("aria-disabled", enabled ? "false" : "true");
      if (printHelp) {
        printHelp.textContent = reason || "";
        printHelp.hidden = !reason;
      }
    }

    function stampDate() {
      const text = formatPrintDate(new Date());
      sheetHost.querySelectorAll(".cram-print-date").forEach((el) => {
        el.textContent = text;
      });
    }

    function compute() {
      model = buildModel(config, cardSourcesFor(config, win));
      if (model.issues.length && win.console) win.console.warn("TRSS cram sheet data issues:", model.issues);
      if (!model.ok) {
        layout = resolveLayout(model, null);
        return layout;
      }
      const dom = createDomMeasurer(doc, model);
      try {
        layout = resolveLayout(model, dom.measurer);
      } catch (_e) {
        // Could not measure: refuse to print rather than guess (safe failure).
        layout = { state: STATES.FAILED, stage: 7, columns: null, notice: "", plan: { terms: new Set(), definitions: new Set() } };
      } finally {
        dom.destroy();
      }
      return layout;
    }

    function render() {
      const date = formatPrintDate(new Date());
      if (headEl) headEl.innerHTML = model ? screenHeadHtml(model) : "";
      if (docEl) docEl.innerHTML = model ? (headEl ? screenBodyHtml(model, layout) : screenDocHtml(model, layout)) : "";
      if (layout && layout.columns) {
        sheetHost.innerHTML = sheetHtml(model, layout, date);
        if (fullLink) fullLink.hidden = layout.state === STATES.COMPLETE;
        if (!printSupported) {
          setPrintEnabled(false, "Your browser does not offer printing from this page. Use your browser's Share or Print menu if it has one; the summary above remains available to read.");
        } else {
          setPrintEnabled(true, "");
        }
        setStatus(layout.state === STATES.COMPLETE ? "Cram sheet ready." : "Cram sheet ready with limited coverage — see the coverage note.");
      } else if (layout && layout.state === STATES.MISSING) {
        sheetHost.innerHTML = '<p class="cram-sheet-unavailable">This chapter\'s content is unavailable, so no cram sheet was produced.</p>';
        if (fullLink) fullLink.hidden = true;
        setPrintEnabled(false, "Printing is unavailable because this chapter's verified content could not be loaded.");
        setStatus("Cram sheet unavailable: chapter content could not be loaded.");
      } else {
        sheetHost.innerHTML = '<p class="cram-sheet-unavailable">A readable one-page cram sheet could not be produced for this chapter.</p>';
        if (fullLink) fullLink.hidden = false;
        setPrintEnabled(false, "One-page printing is disabled: this chapter's terms cannot fit on one readable page. Use the full chapter instead.");
        setStatus("Cram sheet could not be laid out on one readable page.");
      }
    }

    function ensurePageRule(on) {
      let el = doc.getElementById(PAGE_STYLE_ID);
      if (on && !el) {
        el = doc.createElement("style");
        el.id = PAGE_STYLE_ID;
        el.textContent = PAGE_RULE;
        doc.head.appendChild(el);
      } else if (!on && el) {
        el.remove();
      }
    }

    // While the sheet is open, keys must not reach study.js's document-level
    // shortcuts (Space/arrows/1-4/Enter drive flashcards and quiz). Stopping
    // propagation at the window capture phase leaves default activation of
    // the sheet's own buttons and Tab navigation intact.
    function keyGuard(event) {
      if (open) event.stopPropagation();
    }

    function openSheet(opener) {
      if (open) return;
      const views = Array.from(doc.querySelectorAll(".page-view")).filter((v) => v !== view);
      returnState = {
        opener,
        visible: views.filter((v) => !v.classList.contains("hidden")),
        scroll: views.map((v) => [v, v.scrollTop]),
      };
      returnState.visible.forEach((v) => v.classList.add("hidden"));
      view.classList.remove("hidden");
      doc.documentElement.classList.add("trss-cram-open");
      ensurePageRule(true);
      open = true;
      if (backBtn) {
        const fromStudy = returnState.visible.some((v) => v.id === "studyView");
        backBtn.textContent = fromStudy ? "Back to Study" : "Back to Chapter";
      }
      setStatus("Preparing cram sheet…");
      setPrintEnabled(false, "");
      const fontsReady = doc.fonts && doc.fonts.ready ? doc.fonts.ready : Promise.resolve();
      return fontsReady.then(() => {
        if (!open) return;
        compute();
        render();
        const heading = doc.getElementById("cramHeading");
        if (heading) heading.focus();
      });
    }

    function closeSheet() {
      if (!open) return;
      open = false;
      view.classList.add("hidden");
      doc.documentElement.classList.remove("trss-cram-open");
      ensurePageRule(false);
      if (returnState) {
        returnState.visible.forEach((v) => v.classList.remove("hidden"));
        returnState.scroll.forEach(([v, top]) => {
          v.scrollTop = top;
        });
        const target = returnState.opener && returnState.opener.isConnected ? returnState.opener : null;
        if (target && typeof target.focus === "function") target.focus();
      }
      returnState = null;
    }

    // Re-run the fit check right before printing (late font fallback), then
    // hand off to the native dialog. Nothing is reported as printed.
    function printMediaActive() {
      return typeof win.matchMedia === "function" && win.matchMedia("print").matches;
    }

    function refitBeforePrint() {
      if (!open || !model || !model.ok) return;
      // Measuring needs screen layout (the measuring host is not rendered for
      // print), so a refit only happens from the Print button, never while
      // print media is already active.
      if (printMediaActive()) {
        stampDate();
        return;
      }
      const before = layoutSignature(layout);
      compute();
      if (layoutSignature(layout) !== before) render();
      stampDate();
    }

    function doPrint() {
      if (!open || !printSupported || !layout || !layout.columns || printing) return;
      refitBeforePrint();
      if (!layout.columns) return;
      printing = true;
      try {
        win.print();
      } catch (_e) {
        setPrintEnabled(true, "Printing could not be started here. Use your browser's Share or Print menu instead.");
      } finally {
        printing = false;
      }
    }

    openers.forEach((btn) => btn.addEventListener("click", () => openSheet(btn)));
    if (backBtn) backBtn.addEventListener("click", closeSheet);
    if (printBtn) printBtn.addEventListener("click", doPrint);
    win.addEventListener("keydown", keyGuard, true);
    // Keyboard/menu printing (Ctrl+P) only refreshes the date; the layout was
    // already fitted when the sheet opened (after fonts loaded).
    win.addEventListener("beforeprint", () => {
      if (open) stampDate();
    });

    return {
      open: (opener) => openSheet(opener || openers[0] || null),
      close: closeSheet,
      print: doPrint,
      get layout() {
        return layout;
      },
      get model() {
        return model;
      },
    };
  }

  if (typeof document !== "undefined" && typeof window !== "undefined") {
    const start = () => {
      window.TRSSCramSheetInstance = init();
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", start, { once: true });
    } else {
      start();
    }
  }

  return {
    PAGE,
    PX_PER_IN,
    SHEET_LIMIT_PX,
    TYPE,
    STATES,
    MIN_BODY_PT,
    MIN_META_PT,
    normalizeWhitespace,
    escapeHtml,
    canonicalUrl,
    cardSourcesFor,
    buildModel,
    roundRobinOrder,
    packColumns,
    coverageNotice,
    resolveLayout,
    formatPrintDate,
    headerHtml,
    footerHtml,
    headingHtml,
    entryHtml,
    sheetHtml,
    screenDocHtml,
    screenHeadHtml,
    screenBodyHtml,
    layoutSignature,
    createDomMeasurer,
    init,
  };
});
