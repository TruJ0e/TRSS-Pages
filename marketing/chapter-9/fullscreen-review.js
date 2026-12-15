// TRSS — Fullscreen Review / Projection Mode (Candidate 3, SPEC 3 v1.0).
//
// A read-only, presenter-paced view of the chapter's existing flashcards
// (window.<PREFIX>_CORE_CARDS / _LESSON_CARDS / _EXTRA_CARDS — the same
// records study.js builds its deck from). It never calls into study.js and
// never writes study state, storage, cookies or network: everything lives in
// this closure and ends when the overlay closes or the page reloads.
//
// Card face: term first; the verified definition (`simple`) is revealed only
// on request. Text is written with textContent, verbatim from the source.
//
// Without JavaScript the entry buttons keep their `hidden` attribute and the
// overlay is never created (spec 6.5).
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.TRSSFullscreenReview = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const ORDER = Object.freeze({ SECTION: "section", SHUFFLE: "shuffle" });
  const THEME = Object.freeze({ DARK: "dark", LIGHT: "light" });
  const SOURCE_SUFFIXES = ["_CORE_CARDS", "_LESSON_CARDS", "_EXTRA_CARDS"];

  function cardSourcesFor(config, scope) {
    const prefix = config && config.prefix;
    if (!prefix || !scope) return [];
    return SOURCE_SUFFIXES.map((suffix) => scope[prefix + suffix]);
  }

  function nonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
  }

  // Build the deck from the source records, in the same concatenation order
  // study.js uses (core, lesson, extra). Section order is first appearance;
  // records keep their relative source order inside a section. Text is kept
  // byte-for-byte. Any invalid record makes the collection incomplete, which
  // is reported instead of silently skipped (spec 6.7, CON-08).
  function buildDeck(config, sources) {
    const issues = [];
    const sections = [];
    const byName = new Map();
    const records = [];
    const lists = Array.isArray(sources) ? sources : [];
    lists.forEach((list, listIndex) => {
      if (list === undefined) return;
      if (!Array.isArray(list)) {
        issues.push(`card source ${listIndex + 1} is not a list`);
        return;
      }
      list.forEach((card, index) => {
        const label = card && card.id ? card.id : `source ${listIndex + 1} record ${index + 1}`;
        if (!card || typeof card !== "object") return issues.push(`${label}: not a card record`);
        if (!nonEmptyString(card.term)) return issues.push(`${label}: missing term`);
        if (!nonEmptyString(card.category)) return issues.push(`${label}: missing section`);
        if (!nonEmptyString(card.simple)) return issues.push(`${label}: missing definition`);
        let section = byName.get(card.category);
        if (!section) {
          section = { name: card.category, index: sections.length, cards: [] };
          byName.set(card.category, section);
          sections.push(section);
        }
        section.cards.push({
          id: card.id || null,
          term: card.term,
          definition: card.simple,
          section: card.category,
        });
        records.push(card);
      });
    });
    const cards = [];
    sections.forEach((section) => {
      section.cards.forEach((card, pos) => {
        cards.push(
          Object.freeze({
            ...card,
            sectionIndex: section.index,
            sectionPos: pos,
            sectionSize: section.cards.length,
            deckIndex: cards.length,
          }),
        );
      });
    });
    const num = config && config.num;
    return Object.freeze({
      ok: cards.length > 0 && issues.length === 0,
      empty: cards.length === 0 && issues.length === 0,
      unitLabel: (config && config.unitLabel) || (num !== undefined && num !== null ? `Chapter ${num}` : "This chapter"),
      cards: Object.freeze(cards),
      sections: Object.freeze(sections.map((s) => Object.freeze({ name: s.name, count: s.cards.length }))),
      issues: Object.freeze(issues),
    });
  }

  // Fisher–Yates over deck indices. `rng` is injectable for tests.
  function shuffledOrder(n, rng) {
    const random = typeof rng === "function" ? rng : Math.random;
    const order = Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      const t = order[i];
      order[i] = order[j];
      order[j] = t;
    }
    return order;
  }

  function sectionOrder(n) {
    return Array.from({ length: n }, (_, i) => i);
  }

  // ---------------------------------------------------------------- session
  // Pure session state machine. Every transition returns a new object; the
  // sequence array is only replaced by newSession (explicit order change or
  // restart), never by navigation, reveal, theme or resize.
  function newSession(deckSize, mode, rng, theme) {
    const orderMode = mode === ORDER.SHUFFLE ? ORDER.SHUFFLE : ORDER.SECTION;
    return Object.freeze({
      order: Object.freeze(orderMode === ORDER.SHUFFLE ? shuffledOrder(deckSize, rng) : sectionOrder(deckSize)),
      mode: orderMode,
      index: 0,
      revealed: false,
      complete: false,
      theme: theme === THEME.LIGHT ? THEME.LIGHT : THEME.DARK,
    });
  }

  function patch(session, changes) {
    return Object.freeze({ ...session, ...changes });
  }

  function goTo(session, index) {
    if (session.complete) return session;
    const last = session.order.length - 1;
    const target = Math.max(0, Math.min(last, index));
    if (target === session.index) return session;
    return patch(session, { index: target, revealed: false });
  }

  const next = (s) => goTo(s, s.index + 1);
  const prev = (s) => goTo(s, s.index - 1);
  const first = (s) => goTo(s, 0);
  const last = (s) => goTo(s, s.order.length - 1);
  const isLast = (s) => s.index === s.order.length - 1;
  const reveal = (s) => (s.complete || s.revealed ? s : patch(s, { revealed: true }));
  const hide = (s) => (s.complete || !s.revealed ? s : patch(s, { revealed: false }));
  const toggleReveal = (s) => (s.revealed ? hide(s) : reveal(s));
  const toggleTheme = (s) => patch(s, { theme: s.theme === THEME.DARK ? THEME.LIGHT : THEME.DARK });
  const finish = (s) => (isLast(s) && !s.complete ? patch(s, { complete: true, revealed: false }) : s);
  // Changing order mid-review restarts; spec 4.4 asks for confirmation once
  // the presenter has moved past the first card.
  const orderChangeNeedsConfirm = (s) => s.index > 0 && !s.complete;
  const otherOrder = (s) => (s.mode === ORDER.SHUFFLE ? ORDER.SECTION : ORDER.SHUFFLE);
  const changeOrder = (s, mode, rng) => newSession(s.order.length, mode, rng, s.theme);
  const restart = (s, rng) => newSession(s.order.length, s.mode, rng, s.theme);

  function currentCard(deck, session) {
    return deck.cards[session.order[session.index]];
  }

  function progressText(session) {
    return `Card ${session.index + 1} of ${session.order.length}`;
  }

  function sectionText(deck, card) {
    return `Section ${card.sectionIndex + 1} of ${deck.sections.length}: ${card.section}`;
  }

  // ---------------------------------------------------------------- DOM
  const OVERLAY_HTML = `
<div class="fsr-frame">
  <header class="fsr-top">
    <div class="fsr-heading">
      <h2 class="fsr-title" id="fsrTitle" tabindex="-1">Fullscreen Review</h2>
      <p class="fsr-context" id="fsrContext"></p>
    </div>
    <div class="fsr-top-actions" role="group" aria-label="Presentation options">
      <button type="button" class="fsr-btn fsr-btn-quiet" id="fsrOrderBtn"></button>
      <button type="button" class="fsr-btn fsr-btn-quiet" id="fsrThemeBtn"></button>
      <button type="button" class="fsr-btn fsr-btn-quiet" id="fsrExitBtn" aria-label="Exit Fullscreen Review"><span aria-hidden="true">✕ </span>Exit</button>
    </div>
  </header>

  <div class="fsr-stage" id="fsrStage">
    <div class="fsr-card" id="fsrSurface" tabindex="0" role="group" aria-roledescription="flashcard" aria-labelledby="fsrProgress fsrTerm">
      <p class="fsr-progress" id="fsrProgress"></p>
      <p class="fsr-term" id="fsrTerm"></p>
      <div class="fsr-def-wrap">
        <p class="fsr-def" id="fsrDef" hidden></p>
        <p class="fsr-def-hint" id="fsrDefHint" aria-hidden="true">Definition hidden — press Reveal or Space</p>
      </div>
    </div>
  </div>

  <nav class="fsr-nav" aria-label="Card navigation">
    <button type="button" class="fsr-btn" id="fsrPrevBtn"><span aria-hidden="true">← </span>Previous</button>
    <button type="button" class="fsr-btn fsr-btn-reveal" id="fsrRevealBtn" aria-controls="fsrDef" aria-expanded="false">Reveal</button>
    <button type="button" class="fsr-btn fsr-btn-primary" id="fsrNextBtn">Next<span aria-hidden="true"> →</span></button>
  </nav>

  <div class="fsr-confirm" id="fsrConfirm" role="alertdialog" aria-modal="true" aria-labelledby="fsrConfirmTitle" aria-describedby="fsrConfirmText" hidden>
    <h3 class="fsr-confirm-title" id="fsrConfirmTitle" tabindex="-1">Restart the review?</h3>
    <p class="fsr-confirm-text" id="fsrConfirmText"></p>
    <div class="fsr-confirm-actions">
      <button type="button" class="fsr-btn fsr-btn-primary" id="fsrConfirmYes">Restart</button>
      <button type="button" class="fsr-btn" id="fsrConfirmNo">Cancel</button>
    </div>
  </div>

  <section class="fsr-done" id="fsrDone" aria-labelledby="fsrDoneTitle" hidden>
    <span class="fsr-done-icon" aria-hidden="true">✓</span>
    <h3 class="fsr-done-title" id="fsrDoneTitle" tabindex="-1">Review Complete</h3>
    <p class="fsr-done-count" id="fsrDoneCount"></p>
    <p class="fsr-done-note" id="fsrDoneNote"></p>
    <div class="fsr-done-actions">
      <button type="button" class="fsr-btn fsr-btn-primary" id="fsrRestartBtn"><span aria-hidden="true">↺ </span>Restart Review</button>
      <button type="button" class="fsr-btn" id="fsrShuffleRestartBtn"><span aria-hidden="true">🔀 </span>Shuffle and Restart</button>
      <button type="button" class="fsr-btn" id="fsrReturnBtn"><span aria-hidden="true">← </span>Return to Chapter</button>
    </div>
  </section>

  <section class="fsr-error" id="fsrError" aria-labelledby="fsrErrorTitle" hidden>
    <h3 class="fsr-error-title" id="fsrErrorTitle" tabindex="-1">Fullscreen Review is unavailable</h3>
    <p class="fsr-error-text" id="fsrErrorText"></p>
    <button type="button" class="fsr-btn fsr-btn-primary" id="fsrErrorReturnBtn">Return to Chapter</button>
  </section>

  <p class="fsr-sr-only" id="fsrLive" aria-live="polite" aria-atomic="true"></p>
</div>`;

  const FOCUSABLE = 'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

  function init(options) {
    const opts = options || {};
    const win = opts.window || window;
    const doc = opts.document || win.document;
    const config = opts.config || win.TRSS_CHAPTER || null;
    const rng = opts.rng || Math.random;
    const openers = Array.from(doc.querySelectorAll("[data-fsr-open]"));
    if (!openers.length || !config) return null;

    // Entry is offered only when the chapter has at least one valid verified
    // card (spec 6.7 / CON-07). The data is re-read at open time, so a later
    // loading failure is reported rather than masked.
    const initialDeck = buildDeck(config, cardSourcesFor(config, win));
    if (initialDeck.cards.length === 0) return null;
    openers.forEach((btn) => {
      btn.hidden = false;
      const label = btn.querySelector("[data-fsr-count]");
      if (label) label.textContent = String(initialDeck.cards.length);
    });

    let overlay = null;
    let els = null;
    let deck = null;
    let session = null;
    let open = false;
    let confirming = null;
    let nativeFs = false;
    let returnState = null;

    function $(id) {
      return doc.getElementById(id);
    }

    function build() {
      if (overlay) return;
      overlay = doc.createElement("div");
      overlay.id = "fsrView";
      overlay.className = "fsr fsr-theme-dark";
      overlay.setAttribute("role", "dialog");
      overlay.setAttribute("aria-modal", "true");
      overlay.setAttribute("aria-label", "Fullscreen Flashcard Review");
      overlay.hidden = true;
      overlay.innerHTML = OVERLAY_HTML;
      doc.body.appendChild(overlay);
      els = {
        title: $("fsrTitle"),
        context: $("fsrContext"),
        order: $("fsrOrderBtn"),
        theme: $("fsrThemeBtn"),
        exit: $("fsrExitBtn"),
        stage: $("fsrStage"),
        surface: $("fsrSurface"),
        progress: $("fsrProgress"),
        term: $("fsrTerm"),
        def: $("fsrDef"),
        defHint: $("fsrDefHint"),
        nav: overlay.querySelector(".fsr-nav"),
        prev: $("fsrPrevBtn"),
        reveal: $("fsrRevealBtn"),
        next: $("fsrNextBtn"),
        confirm: $("fsrConfirm"),
        confirmTitle: $("fsrConfirmTitle"),
        confirmText: $("fsrConfirmText"),
        confirmYes: $("fsrConfirmYes"),
        confirmNo: $("fsrConfirmNo"),
        done: $("fsrDone"),
        doneTitle: $("fsrDoneTitle"),
        doneCount: $("fsrDoneCount"),
        doneNote: $("fsrDoneNote"),
        restart: $("fsrRestartBtn"),
        shuffleRestart: $("fsrShuffleRestartBtn"),
        returnBtn: $("fsrReturnBtn"),
        error: $("fsrError"),
        errorTitle: $("fsrErrorTitle"),
        errorText: $("fsrErrorText"),
        errorReturn: $("fsrErrorReturnBtn"),
        live: $("fsrLive"),
      };
      els.exit.addEventListener("click", () => close());
      els.prev.addEventListener("click", () => update(prev(session), { announce: true }));
      els.next.addEventListener("click", () => {
        if (isLast(session)) update(finish(session), { focus: "done" });
        else update(next(session), { announce: true });
      });
      els.reveal.addEventListener("click", () => update(toggleReveal(session), { announceReveal: true }));
      els.theme.addEventListener("click", () => update(toggleTheme(session)));
      els.order.addEventListener("click", requestOrderChange);
      els.confirmYes.addEventListener("click", () => resolveConfirm(true));
      els.confirmNo.addEventListener("click", () => resolveConfirm(false));
      els.restart.addEventListener("click", () => update(restart(session, rng), { announce: true, focus: "surface" }));
      els.shuffleRestart.addEventListener("click", () =>
        update(changeOrder(session, ORDER.SHUFFLE, rng), { announce: true, focus: "surface" }),
      );
      els.returnBtn.addEventListener("click", () => close());
      els.errorReturn.addEventListener("click", () => close());
    }

    function announce(text) {
      if (!els) return;
      // Clear first so an identical consecutive message is still announced.
      els.live.textContent = "";
      win.setTimeout(() => {
        if (open && els) els.live.textContent = text;
      }, 30);
    }

    function render() {
      overlay.classList.toggle("fsr-theme-dark", session.theme === THEME.DARK);
      overlay.classList.toggle("fsr-theme-light", session.theme === THEME.LIGHT);
      els.theme.textContent = session.theme === THEME.DARK ? "Light theme" : "Dark theme";
      els.theme.setAttribute(
        "aria-label",
        session.theme === THEME.DARK ? "Switch to light presentation theme" : "Switch to dark presentation theme",
      );
      els.order.textContent = session.mode === ORDER.SHUFFLE ? "Order: Shuffled" : "Order: Section";
      els.order.setAttribute(
        "aria-label",
        session.mode === ORDER.SHUFFLE
          ? "Review order: shuffled. Switch to section order"
          : "Review order: section order. Switch to shuffled order",
      );
      overlay.classList.toggle("fsr-is-complete", session.complete);
      els.stage.hidden = session.complete;
      els.nav.hidden = session.complete;
      els.done.hidden = !session.complete;
      if (session.complete) {
        els.context.textContent = `${deck.unitLabel} · ${session.mode === ORDER.SHUFFLE ? "Shuffled order" : "Section order"}`;
        els.doneCount.textContent = `${session.order.length} / ${session.order.length}`;
        els.doneCount.setAttribute("aria-label", `End of sequence: card ${session.order.length} of ${session.order.length}`);
        els.doneNote.textContent = `End of ${deck.unitLabel} flashcard sequence`;
        return;
      }
      const card = currentCard(deck, session);
      els.context.textContent = `${deck.unitLabel} · ${sectionText(deck, card)}`;
      els.progress.textContent = progressText(session);
      els.term.textContent = card.term;
      els.def.textContent = card.definition;
      els.def.hidden = !session.revealed;
      els.defHint.hidden = session.revealed;
      els.reveal.textContent = session.revealed ? "Hide" : "Reveal";
      els.reveal.setAttribute("aria-label", session.revealed ? "Hide definition" : "Reveal definition");
      els.reveal.setAttribute("aria-expanded", session.revealed ? "true" : "false");
      els.prev.disabled = session.index === 0;
      els.prev.setAttribute("aria-label", "Previous card");
      if (isLast(session)) {
        els.next.innerHTML = 'Finish Review<span aria-hidden="true"> ✓</span>';
        els.next.setAttribute("aria-label", "Finish Review");
        els.next.classList.add("fsr-btn-finish");
      } else {
        els.next.innerHTML = 'Next<span aria-hidden="true"> →</span>';
        els.next.setAttribute("aria-label", "Next card");
        els.next.classList.remove("fsr-btn-finish");
      }
    }

    function update(nextSession, flags) {
      const f = flags || {};
      if (!open || !nextSession) return;
      const before = session;
      session = nextSession;
      const active = doc.activeElement;
      render();
      if (!session.complete && f.announce && (before.index !== session.index || before.order !== session.order || before.complete)) {
        announce(`${progressText(session)}: ${currentCard(deck, session).term}`);
      }
      if (f.announceReveal && before.revealed !== session.revealed) {
        announce(session.revealed ? `Definition: ${currentCard(deck, session).definition}` : "Definition hidden");
      }
      if (f.focus === "done") {
        els.doneTitle.focus();
        announce(`Review complete. End of sequence, ${session.order.length} of ${session.order.length}.`);
      } else if (f.focus === "surface") {
        els.surface.focus();
      } else if (active && (active.disabled || !overlay.contains(active) || active.closest("[hidden]"))) {
        // Previous became disabled (card 1) or the control vanished: keep
        // focus on a visible control instead of losing it (spec 7.3).
        (session.complete ? els.doneTitle : active === els.prev ? els.next : els.surface).focus();
      }
    }

    // --------------------------------------------------------- order change
    function requestOrderChange() {
      const target = otherOrder(session);
      if (!orderChangeNeedsConfirm(session)) {
        update(changeOrder(session, target, rng), { announce: true });
        return;
      }
      confirming = target;
      els.confirmText.textContent =
        target === ORDER.SHUFFLE
          ? "Switching to shuffled order restarts the review at card 1 with the definition hidden."
          : "Switching to section order restarts the review at card 1 with the definition hidden.";
      els.confirmYes.textContent = target === ORDER.SHUFFLE ? "Restart shuffled" : "Restart in section order";
      els.confirm.hidden = false;
      overlay.classList.add("fsr-confirming");
      els.confirmTitle.focus();
    }

    function resolveConfirm(accepted) {
      if (!confirming) return;
      const target = confirming;
      confirming = null;
      els.confirm.hidden = true;
      overlay.classList.remove("fsr-confirming");
      if (accepted) {
        update(changeOrder(session, target, rng), { announce: true, focus: "surface" });
      } else {
        els.order.focus();
      }
    }

    // --------------------------------------------------------- keyboard
    function focusables() {
      const scope = confirming ? els.confirm : overlay;
      return Array.from(scope.querySelectorAll(FOCUSABLE)).filter(
        (el) => !el.closest("[hidden]") && el.getClientRects().length > 0,
      );
    }

    // Window-capture: while open, no key reaches study.js's document-level
    // shortcuts or the cram sheet. Native activation (Enter/Space on a
    // focused button) is a default action and is unaffected.
    function onKey(event) {
      if (!open) return;
      event.stopPropagation();
      const key = event.key;
      if (key === "Tab") {
        const list = focusables();
        if (!list.length) return;
        const firstEl = list[0];
        const lastEl = list[list.length - 1];
        const activeEl = doc.activeElement;
        const inside = overlay.contains(activeEl) && list.includes(activeEl);
        if (event.shiftKey && (activeEl === firstEl || !inside)) {
          event.preventDefault();
          lastEl.focus();
        } else if (!event.shiftKey && (activeEl === lastEl || !inside)) {
          event.preventDefault();
          firstEl.focus();
        }
        return;
      }
      if (key === "Escape" || key === "Esc") {
        event.preventDefault();
        if (confirming) resolveConfirm(false);
        else close();
        return;
      }
      if (confirming || session.complete || event.altKey || event.ctrlKey || event.metaKey) return;
      const nav = { ArrowRight: next, ArrowLeft: prev, Home: first, End: last }[key];
      if (nav) {
        event.preventDefault();
        // Holding a key must not race through the deck (spec 4.2 / ACC-14).
        if (event.repeat) return;
        update(nav(session), { announce: true });
        return;
      }
      if ((key === " " || key === "Spacebar") && event.target === els.surface) {
        event.preventDefault();
        if (event.repeat) return;
        update(toggleReveal(session), { announceReveal: true });
      }
    }

    // --------------------------------------------------------- fullscreen
    function fullscreenElement() {
      return doc.fullscreenElement || doc.webkitFullscreenElement || null;
    }

    function requestNative() {
      const fn = overlay.requestFullscreen || overlay.webkitRequestFullscreen;
      const enabled = doc.fullscreenEnabled !== false && doc.webkitFullscreenEnabled !== false;
      if (typeof fn !== "function" || !enabled || opts.native === false) return;
      try {
        const result = fn.call(overlay);
        if (result && typeof result.then === "function") {
          result.then(
            () => {
              nativeFs = fullscreenElement() === overlay;
            },
            () => {
              nativeFs = false; // denied: the viewport-filling overlay stays (ENT-03)
            },
          );
        } else {
          nativeFs = fullscreenElement() === overlay;
        }
      } catch (_e) {
        nativeFs = false;
      }
    }

    function onFullscreenChange() {
      const el = fullscreenElement();
      if (el === overlay) {
        nativeFs = true;
        return;
      }
      // Browser/OS left native fullscreen (Esc, F11, system UI): close too.
      if (open && nativeFs && !el) {
        nativeFs = false;
        close();
      }
    }

    // --------------------------------------------------------- open / close
    function setBackgroundInert(on) {
      Array.from(doc.body.children).forEach((child) => {
        if (child === overlay || child.tagName === "SCRIPT") return;
        if (on) {
          child.dataset.fsrPrevAriaHidden = child.getAttribute("aria-hidden") || "";
          child.setAttribute("aria-hidden", "true");
          child.inert = true;
        } else if ("fsrPrevAriaHidden" in child.dataset) {
          const prevValue = child.dataset.fsrPrevAriaHidden;
          if (prevValue) child.setAttribute("aria-hidden", prevValue);
          else child.removeAttribute("aria-hidden");
          delete child.dataset.fsrPrevAriaHidden;
          child.inert = false;
        }
      });
    }

    function openReview(opener) {
      if (open) return;
      build();
      const views = Array.from(doc.querySelectorAll(".page-view"));
      returnState = {
        opener: opener || null,
        scroll: views.map((v) => [v, v.scrollTop]),
        winX: win.scrollX || 0,
        winY: win.scrollY || 0,
      };
      deck = buildDeck(config, cardSourcesFor(config, win));
      open = true;
      confirming = null;
      els.confirm.hidden = true;
      overlay.classList.remove("fsr-confirming");
      overlay.hidden = false;
      doc.documentElement.classList.add("trss-fsr-open");
      setBackgroundInert(true);
      win.addEventListener("keydown", onKey, true);
      if (!deck.ok) {
        session = null;
        overlay.classList.add("fsr-has-error", "fsr-theme-dark");
        els.stage.hidden = true;
        els.nav.hidden = true;
        els.done.hidden = true;
        els.error.hidden = false;
        els.context.textContent = deck.unitLabel;
        els.order.hidden = true;
        els.theme.hidden = true;
        els.errorText.textContent =
          "This chapter's flashcards could not be loaded completely, so no cards are shown. " +
          "Return to the chapter to study with the regular flashcards.";
        if (win.console) win.console.warn("TRSS fullscreen review data issues:", deck.issues);
        els.errorTitle.focus();
        return;
      }
      overlay.classList.remove("fsr-has-error");
      els.error.hidden = true;
      els.order.hidden = false;
      els.theme.hidden = false;
      session = newSession(deck.cards.length, ORDER.SECTION, rng, THEME.DARK);
      render();
      requestNative();
      els.surface.focus();
      announce(`Fullscreen Review. ${progressText(session)}: ${currentCard(deck, session).term}`);
    }

    function restoreFocus(state) {
      const opener = state.opener;
      const usable = opener && opener.isConnected && !opener.hidden && opener.getClientRects().length > 0;
      if (usable) {
        opener.focus({ preventScroll: true });
      } else {
        const heading = doc.querySelector(".page-view:not(.hidden) h1, .page-view:not(.hidden) h2");
        if (heading) {
          if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
          heading.focus({ preventScroll: true });
        }
      }
      // Focusing may scroll the container; put the page back where it was.
      state.scroll.forEach(([v, top]) => {
        v.scrollTop = top;
      });
      if (typeof win.scrollTo === "function") win.scrollTo(state.winX, state.winY);
    }

    function close() {
      if (!open) return;
      open = false;
      confirming = null;
      win.removeEventListener("keydown", onKey, true);
      const wasNative = fullscreenElement() === overlay;
      nativeFs = false;
      overlay.hidden = true;
      els.live.textContent = "";
      session = null;
      deck = null;
      setBackgroundInert(false);
      doc.documentElement.classList.remove("trss-fsr-open");
      const state = returnState;
      returnState = null;
      if (state) restoreFocus(state);
      if (wasNative) {
        // Leaving native fullscreen is asynchronous and the browser drops
        // focus to <body> when it finishes; restore focus/scroll again then.
        const settle = () => {
          if (open || !state) return;
          const active = doc.activeElement;
          if (!active || active === doc.body || active === doc.documentElement) restoreFocus(state);
        };
        const exit = doc.exitFullscreen || doc.webkitExitFullscreen;
        let pending = null;
        if (fullscreenElement() && typeof exit === "function") {
          try {
            pending = exit.call(doc);
          } catch (_e) {
            pending = null;
          }
        }
        if (pending && typeof pending.then === "function") pending.then(settle, settle);
        // The drop can land after the promise (fullscreenchange / resize), so
        // check on those events too, for a short window only.
        const onSettleEvent = () => settle();
        doc.addEventListener("fullscreenchange", onSettleEvent);
        win.addEventListener("resize", onSettleEvent);
        [100, 300, 600].forEach((ms) => win.setTimeout(settle, ms));
        win.setTimeout(() => {
          settle();
          doc.removeEventListener("fullscreenchange", onSettleEvent);
          win.removeEventListener("resize", onSettleEvent);
        }, 1000);
      }
    }

    openers.forEach((btn) => btn.addEventListener("click", () => openReview(btn)));
    doc.addEventListener("fullscreenchange", onFullscreenChange);
    doc.addEventListener("webkitfullscreenchange", onFullscreenChange);

    return {
      open: (opener) => openReview(opener || openers[0]),
      close,
      get isOpen() {
        return open;
      },
      get session() {
        return session;
      },
      get deck() {
        return deck;
      },
      get nativeFullscreen() {
        return nativeFs;
      },
    };
  }

  if (typeof document !== "undefined" && typeof window !== "undefined") {
    const start = () => {
      window.TRSSFullscreenReviewInstance = init();
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", start, { once: true });
    } else {
      start();
    }
  }

  return {
    ORDER,
    THEME,
    cardSourcesFor,
    buildDeck,
    shuffledOrder,
    sectionOrder,
    newSession,
    next,
    prev,
    first,
    last,
    isLast,
    reveal,
    hide,
    toggleReveal,
    toggleTheme,
    finish,
    orderChangeNeedsConfirm,
    otherOrder,
    changeOrder,
    restart,
    currentCard,
    progressText,
    sectionText,
    init,
  };
});
