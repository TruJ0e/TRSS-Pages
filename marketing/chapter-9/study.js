// TRSS — TruReview Student Studier: Chapter Study & Practice Reference
// Standalone chapter page. Chapter identity comes from window.TRSS_CHAPTER
// (set by the page before this script loads).
(function() {
  "use strict";

  // Chapter identity (num/prefix/course) supplied by the hosting page.
  const TRSS_CHAPTER = window.TRSS_CHAPTER || { num: 7, prefix: "CH7", course: "general-psychology" };

  // Display label for the study unit. Multi-chapter units (e.g. the Exam
  // Guide) set TRSS_CHAPTER.unitLabel; plain chapters fall back to "Chapter N".
  const UNIT_LABEL = TRSS_CHAPTER.unitLabel || ("Chapter " + TRSS_CHAPTER.num);

  // Tag cards by canonical source set
  const coreCards = (window[TRSS_CHAPTER.prefix + "_CORE_CARDS"] || []).map(c => ({ ...c, sourceSet: "book-term" }));
  const lessonCards = (window[TRSS_CHAPTER.prefix + "_LESSON_CARDS"] || []).map(c => ({ ...c, sourceSet: "lesson-concept" }));
  const extraCards = (window[TRSS_CHAPTER.prefix + "_EXTRA_CARDS"] || []).map(c => ({ ...c, sourceSet: "research-skill" }));
  const allCards = [...coreCards, ...lessonCards, ...extraCards];

  // Helper: Fisher-Yates array shuffle
  function shuffleArray(arr) {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  // Scoped Quiz Queue Builder: Level 3 -> Level 2 -> Level 1 ordering
  function buildScopedQuizQueue(targets) {
    if (!targets || targets.length === 0) return [];

    // Level 3: Application Scenario
    const level3Questions = targets.map(card => {
      const applyPrompt = (card.apply && card.apply.length > 0)
        ? card.apply[0]
        : `Which concept applies to this scenario: "${card.examples ? card.examples[0] : card.simple}"?`;
      return {
        id: `${card.id}-apply`,
        cardId: card.id,
        term: card.term,
        category: card.category,
        cue: card.cue,
        simple: card.simple,
        compare: card.compare,
        levelNum: 3,
        level: "Level 3: Application Scenario",
        prompt: applyPrompt
      };
    });

    // Level 2: Lesson Context Scenario
    const level2Questions = targets.map(card => {
      const examplePrompt = (card.examples && card.examples.length > 0)
        ? `In the ${UNIT_LABEL} lesson: "${card.examples[0]}". Which concept is being described?`
        : `Which concept connects directly with: "${card.simple}"?`;
      return {
        id: `${card.id}-lesson`,
        cardId: card.id,
        term: card.term,
        category: card.category,
        cue: card.cue,
        simple: card.simple,
        compare: card.compare,
        levelNum: 2,
        level: "Level 2: Lesson Scenario",
        prompt: examplePrompt
      };
    });

    // Level 1: Core Concept Recognition
    const level1Questions = targets.map(card => ({
      id: `${card.id}-core`,
      cardId: card.id,
      term: card.term,
      category: card.category,
      cue: card.cue,
      simple: card.simple,
      compare: card.compare,
      levelNum: 1,
      level: "Level 1: Core Meaning",
      prompt: `Which concept means: "${card.simple}"?`
    }));

    // Randomize within each level
    const s3 = shuffleArray(level3Questions);
    const s2 = shuffleArray(level2Questions);
    const s1 = shuffleArray(level1Questions);

    // Avoid immediate target repeat across level transitions if multiple targets
    if (targets.length > 1) {
      if (s3.length > 0 && s2.length > 0 && s3[s3.length - 1].cardId === s2[0].cardId) {
        const swapIdx = s2.length > 1 ? 1 : 0;
        [s2[0], s2[swapIdx]] = [s2[swapIdx], s2[0]];
      }
      if (s2.length > 0 && s1.length > 0 && s2[s2.length - 1].cardId === s1[0].cardId) {
        const swapIdx = s1.length > 1 ? 1 : 0;
        [s1[0], s1[swapIdx]] = [s1[swapIdx], s1[0]];
      }
    }

    // Fixed order: Level 3 -> Level 2 -> Level 1
    return TRSS_CHAPTER.quizDepth === 1 ? s1 : [...s3, ...s2, ...s1];
  }

  // Storage Namespace & Keys: TRSS : schema/version : course : chapter
  const STORAGE_SCHEMA_VERSION = "v1";
  const COURSE_ID = TRSS_CHAPTER.course || "general-psychology";
  const QUIZ_DEPTH = TRSS_CHAPTER.quizDepth === 1 ? 1 : 3;
  const CHAPTER_ID = "chapter-" + TRSS_CHAPTER.num;
  const STORAGE_NAMESPACE = `TRSS:${STORAGE_SCHEMA_VERSION}:${COURSE_ID}:${CHAPTER_ID}`;
  const PROGRESS_STORAGE_KEY = `${STORAGE_NAMESPACE}:progress`;
  const QUIZ_SCORE_STORAGE_KEY = `${STORAGE_NAMESPACE}:quiz-score`;

  // Local Storage Service (strictly client-side isolation per visitor device/browser)
  const localStore = {
    loadProgress() {
      try {
        const raw = localStorage.getItem(PROGRESS_STORAGE_KEY) || (COURSE_ID === "general-psychology" ? localStorage.getItem("trss-chapter" + TRSS_CHAPTER.num + "-progress") : null);
        return raw ? JSON.parse(raw) : {};
      } catch (e) {
        console.warn("TRSS: localStorage unavailable, using session state", e);
        return {};
      }
    },
    saveProgress(progress) {
      try {
        localStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify(progress));
      } catch (e) {
        console.warn("TRSS: localStorage write failed", e);
      }
    },
    loadQuizScore() {
      try {
        const raw = localStorage.getItem(QUIZ_SCORE_STORAGE_KEY);
        return raw ? JSON.parse(raw) : { correct: 0, total: 0 };
      } catch (e) {
        return { correct: 0, total: 0 };
      }
    },
    saveQuizScore(score) {
      try {
        localStorage.setItem(QUIZ_SCORE_STORAGE_KEY, JSON.stringify(score));
      } catch (e) {
        console.warn("TRSS: localStorage write failed", e);
      }
    },
    resetAll() {
      try {
        localStorage.removeItem(PROGRESS_STORAGE_KEY);
        localStorage.removeItem(QUIZ_SCORE_STORAGE_KEY);
        if (COURSE_ID === "general-psychology") localStorage.removeItem("trss-chapter" + TRSS_CHAPTER.num + "-progress");
      } catch (e) {}
    }
  };

  // Application State
  const state = {
    currentView: "home", // "home" | "course" | "chapter" | "study"
    mode: "flashcards",  // "flashcards" | "quiz"
    setFilter: "all",    // "all" | "book-term" | "lesson-concept" | "research-skill"
    sectionFilter: "all",// "all" | <categoryName>
    searchQuery: "",
    flashcardDeck: [...allCards],
    flashcardIndex: 0,
    isFlipped: false,
    quizDeck: [],
    quizIndex: 0,
    quizSelectedAnswer: null,
    quizAnswered: false,
    quizScore: localStore.loadQuizScore(),
    progress: localStore.loadProgress()
  };

  // DOM Elements
  const els = {
    // Views
    homeView: document.getElementById("homeView"),
    courseView: document.getElementById("courseView"),
    chapterView: document.getElementById("chapterView"),
    studyView: document.getElementById("studyView"),

    // Breadcrumbs
    bcHome: document.getElementById("bcHome"),
    bcSepCourse: document.getElementById("bcSepCourse"),
    bcCourse: document.getElementById("bcCourse"),
    bcSepChapter: document.getElementById("bcSepChapter"),
    bcChapter: document.getElementById("bcChapter"),
    bcSepStudy: document.getElementById("bcSepStudy"),
    bcStudy: document.getElementById("bcStudy"),

    // Study Header & Mode Switcher
    modeFlashcardsBtn: document.getElementById("modeFlashcardsBtn"),
    modeQuizBtn: document.getElementById("modeQuizBtn"),
    shuffleBtn: document.getElementById("shuffleBtn"),
    resetBtn: document.getElementById("resetBtn"),
    searchInput: document.getElementById("searchInput"),

    // Custom Dropdown: Set
    setDropdown: document.getElementById("setDropdown"),
    typeFilterBtn: document.getElementById("typeFilterBtn"),
    typeFilterValue: document.getElementById("typeFilterValue"),
    typeFilterMenu: document.getElementById("typeFilterMenu"),
    typeFilter: document.getElementById("typeFilter"),

    // Custom Dropdown: Section
    sectionDropdown: document.getElementById("sectionDropdown"),
    categoryFilterBtn: document.getElementById("categoryFilterBtn"),
    categoryFilterValue: document.getElementById("categoryFilterValue"),
    categoryFilterMenu: document.getElementById("categoryFilterMenu"),
    categoryFilter: document.getElementById("categoryFilter"),

    // Back Controls
    studyTopBackBtn: document.getElementById("studyTopBackBtn"),

    // Status Bar & Empty State
    deckStatus: document.getElementById("deckStatus"),
    categoryStatus: document.getElementById("categoryStatus"),
    emptyState: document.getElementById("emptyState"),
    clearFiltersBtn: document.getElementById("clearFiltersBtn"),

    // Flashcards Workspace
    fcWorkspace: document.getElementById("flashcardsWorkspace"),
    fcElement: document.getElementById("flashcardElement"),
    fcSwipeHint: document.getElementById("fcSwipeHint"),
    fcTypeBadge: document.getElementById("fcTypeBadge"),
    fcCategoryBadge: document.getElementById("fcCategoryBadge"),
    fcCardNumber: document.getElementById("fcCardNumber"),
    fcTerm: document.getElementById("fcTerm"),
    fcBackTypeBadge: document.getElementById("fcBackTypeBadge"),
    fcBackCategoryBadge: document.getElementById("fcBackCategoryBadge"),
    fcBackCardNumber: document.getElementById("fcBackCardNumber"),
    fcBackTerm: document.getElementById("fcBackTerm"),
    fcCue: document.getElementById("fcCue"),
    fcSimple: document.getElementById("fcSimple"),
    fcLessonLayer: document.getElementById("fcLessonLayer"),
    fcExamplesList: document.getElementById("fcExamplesList"),
    fcApplicationLayer: document.getElementById("fcApplicationLayer"),
    fcCompareBox: document.getElementById("fcCompareBox"),
    fcCompareText: document.getElementById("fcCompareText"),
    fcPrevBtn: document.getElementById("fcPrevBtn"),
    fcNextBtn: document.getElementById("fcNextBtn"),

    // Quiz Workspace
    quizWorkspace: document.getElementById("quizWorkspace"),
    quizCategoryBadge: document.getElementById("quizCategoryBadge"),
    quizQuestionNumber: document.getElementById("quizQuestionNumber"),
    quizPromptText: document.getElementById("quizPromptText"),
    quizOptionsContainer: document.getElementById("quizOptionsContainer"),
    quizFeedbackBox: document.getElementById("quizFeedbackBox"),
    feedbackResultTitle: document.getElementById("feedbackResultTitle"),
    feedbackCueText: document.getElementById("feedbackCueText"),
    feedbackMeaningText: document.getElementById("feedbackMeaningText"),
    feedbackCompareText: document.getElementById("feedbackCompareText"),
    quizScoreText: document.getElementById("quizScoreText"),
    quizAccuracyText: document.getElementById("quizAccuracyText"),
    quizSkipBtn: document.getElementById("quizSkipBtn"),
    quizNextBtn: document.getElementById("quizNextBtn")
  };

  // ---------------------------------------------------------------------------
  // TRSS_TTS: browser-native text-to-speech (speechSynthesis). Zero-cost, no
  // network, no API keys. Purely additive: speaker buttons and the listen
  // toggle are injected into the DOM at runtime, so no template-HTML changes
  // are needed and every chapter built from this runtime gains TTS.
  //
  // iOS notes: speechSynthesis requires a user gesture (the speaker buttons
  // qualify); voices arrive asynchronously (handled via voiceschanged); long
  // utterances are truncated on iOS, so text is chunked by sentence and the
  // chain is guarded by a token so stop() always wins.
  // ---------------------------------------------------------------------------
  const TRSS_TTS = (function () {
    const SETTINGS_KEY = "TRSS:v1:tts-settings";
    const MAX_CHUNK = 180; // keep well under the iOS utterance cutoff

    const settings = { enabled: true, voiceURI: "", rate: 1 };
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) Object.assign(settings, JSON.parse(raw));
    } catch (e) { /* storage unavailable: run on defaults */ }

    let chainToken = 0;

    function save() {
      try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }
      catch (e) { /* ignore */ }
    }

    function supported() {
      return typeof window !== "undefined" &&
        "speechSynthesis" in window &&
        typeof window.SpeechSynthesisUtterance !== "undefined";
    }

    function voiceList() {
      if (!supported()) return [];
      try { return window.speechSynthesis.getVoices() || []; }
      catch (e) { return []; }
    }

    // Saved voice first, else the first English voice, else the device default.
    function pickVoice() {
      const vs = voiceList();
      if (!vs.length) return null;
      if (settings.voiceURI) {
        const saved = vs.find(v => v.voiceURI === settings.voiceURI);
        if (saved) return saved;
      }
      return vs.find(v => (v.lang || "").toLowerCase().indexOf("en") === 0) || vs[0];
    }

    // Split into sentence-sized chunks; merge short ones up to MAX_CHUNK.
    function chunkText(text) {
      const clean = String(text).replace(/\s+/g, " ").trim();
      if (!clean) return [];
      const sentences = clean.match(/[^.!?]+[.!?]+["'”)]?|\S[^.!?]*$/g) || [clean];
      const chunks = [];
      let cur = "";
      sentences.forEach(s => {
        s = s.trim();
        if (!s) return;
        if (cur && (cur + " " + s).length > MAX_CHUNK) {
          chunks.push(cur); cur = s;
        } else {
          cur = cur ? cur + " " + s : s;
        }
      });
      if (cur) chunks.push(cur);
      return chunks;
    }

    function speakChunks(chunks, voice, token) {
      if (token !== chainToken || !chunks.length) return;
      const synth = window.speechSynthesis;
      const u = new window.SpeechSynthesisUtterance(chunks[0]);
      if (voice) u.voice = voice;
      u.rate = settings.rate || 1;
      if (chunks.length > 1) {
        u.onend = () => speakChunks(chunks.slice(1), voice, token);
        u.onerror = () => { /* a failed chunk ends the chain */ };
      }
      synth.speak(u);
    }

    function speak(text) {
      if (!settings.enabled || !supported()) return;
      const chunks = chunkText(text);
      if (!chunks.length) return;
      stop();
      speakChunks(chunks, pickVoice(), chainToken);
    }

    function stop() {
      chainToken++;
      // Pre-generated audio shares the stop path: navigation, flip, and
      // mode switches silence it exactly like live synthesis.
      if (typeof TRSS_AUDIO !== "undefined") TRSS_AUDIO.stop();
      if (!supported()) return;
      try { window.speechSynthesis.cancel(); } catch (e) { /* ignore */ }
    }

    function setEnabled(on) {
      settings.enabled = Boolean(on);
      if (!settings.enabled) stop();
      save();
      paintToggle();
    }

    // -- current study content ------------------------------------------------
    function currentCard() {
      const deck = state.flashcardDeck || [];
      return deck.length ? deck[state.flashcardIndex] || deck[0] : null;
    }

    function currentQuestion() {
      const deck = state.quizDeck || [];
      return deck.length ? deck[state.quizIndex] || deck[0] : null;
    }

    function flashcardFrontText() {
      const c = currentCard();
      return c ? formatDisplayTerm(c.term) : "";
    }

    function flashcardBackText() {
      const c = currentCard();
      if (!c) return "";
      return [formatDisplayTerm(c.term), c.cue, formatSentenceCase(c.simple)]
        .filter(Boolean).join(". ");
    }

    function quizQuestionText() {
      const q = currentQuestion();
      if (!q) return "";
      const letters = ["A", "B", "C", "D"];
      const opts = (q.options || []).map((t, i) => letters[i] + ". " + formatDisplayTerm(t)).join(" ");
      return q.prompt + (opts ? " Options: " + opts : "");
    }

    // -- DOM injection (no template-HTML changes) ------------------------------
    let built = false; // init() runs once: the module is a page singleton
    let toggleBtn = null;
    let voiceSelect = null;
    let rateInput = null;

    function injectStyles() {
      if (document.getElementById("trss-tts-styles")) return;
      const st = document.createElement("style");
      st.id = "trss-tts-styles";
      st.textContent = [
        ".tts-controls{display:flex;align-items:center;gap:6px;}",
        ".tts-speak-btn{border:1px solid var(--border,#d8d2c4);background:var(--surface,#fffdf8);",
        " border-radius:999px;cursor:pointer;font-size:15px;line-height:1;padding:6px 9px;margin-left:8px;}",
        ".tts-speak-btn:hover{background:var(--surface-hover,#f4efe3);}",
        ".tts-speak-btn:focus-visible{outline:2px solid var(--accent,#b3541e);outline-offset:2px;}",
        ".tts-settings{position:relative;}",
        ".tts-settings>summary{list-style:none;cursor:pointer;border:1px solid var(--border,#d8d2c4);",
        " background:var(--surface,#fffdf8);border-radius:8px;padding:6px 9px;font-size:15px;}",
        ".tts-settings>summary::-webkit-details-marker{display:none;}",
        ".tts-settings-panel{position:absolute;right:0;top:calc(100% + 6px);z-index:60;min-width:220px;",
        " background:var(--surface,#fffdf8);border:1px solid var(--border,#d8d2c4);border-radius:10px;",
        " padding:10px 12px;box-shadow:0 8px 24px rgba(60,40,20,.18);display:flex;flex-direction:column;gap:8px;}",
        ".tts-settings-panel label{font-size:12px;font-weight:600;display:flex;flex-direction:column;gap:4px;}",
        ".tts-settings-panel select,.tts-settings-panel input{width:100%;}",
        ".tts-toggle[aria-pressed=\"false\"]{opacity:.55;}"
      ].join("\n");
      document.head.appendChild(st);
    }

    function paintToggle() {
      if (!toggleBtn) return;
      toggleBtn.setAttribute("aria-pressed", settings.enabled ? "true" : "false");
      toggleBtn.innerHTML = settings.enabled ? "🔊 Listen" : "🔇 Muted";
      toggleBtn.title = settings.enabled ? "Turn spoken audio off" : "Turn spoken audio on";
    }

    function refreshVoices() {
      if (!voiceSelect) return;
      const vs = voiceList();
      voiceSelect.innerHTML = "";
      vs.forEach(v => {
        const o = document.createElement("option");
        o.value = v.voiceURI;
        o.textContent = v.name + (v.lang ? " (" + v.lang + ")" : "");
        voiceSelect.appendChild(o);
      });
      const pick = pickVoice();
      voiceSelect.value = (pick && pick.voiceURI) || (vs[0] && vs[0].voiceURI) || "";
      if (!settings.voiceURI && pick) { settings.voiceURI = pick.voiceURI; save(); }
    }

    function buildHeaderControls() {
      const host = els.resetBtn && els.resetBtn.parentElement;
      if (!host) return;
      injectStyles();

      const wrap = document.createElement("div");
      wrap.className = "tts-controls";

      toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.id = "ttsToggleBtn";
      toggleBtn.className = "action-btn tts-toggle";
      toggleBtn.addEventListener("click", () => setEnabled(!settings.enabled));
      paintToggle();

      const det = document.createElement("details");
      det.className = "tts-settings";
      const sum = document.createElement("summary");
      sum.className = "tts-settings-toggle";
      sum.textContent = "⚙";
      sum.setAttribute("aria-label", "Voice settings");
      sum.title = "Voice settings";
      const panel = document.createElement("div");
      panel.className = "tts-settings-panel";

      const vLabel = document.createElement("label");
      vLabel.textContent = "Voice";
      voiceSelect = document.createElement("select");
      voiceSelect.id = "ttsVoiceSelect";
      voiceSelect.setAttribute("aria-label", "Voice");
      voiceSelect.addEventListener("change", () => {
        settings.voiceURI = voiceSelect.value; save();
      });
      vLabel.appendChild(voiceSelect);

      const rLabel = document.createElement("label");
      const rSpan = document.createElement("span");
      rSpan.id = "ttsRateLabel";
      rLabel.appendChild(rSpan);
      rateInput = document.createElement("input");
      rateInput.type = "range";
      rateInput.id = "ttsRateInput";
      rateInput.min = "0.5"; rateInput.max = "2"; rateInput.step = "0.1";
      rateInput.value = String(settings.rate || 1);
      rateInput.setAttribute("aria-label", "Speaking rate");
      const paintRate = () => { rSpan.textContent = "Rate: " + Number(rateInput.value).toFixed(1) + "×"; };
      paintRate();
      rateInput.addEventListener("input", () => {
        settings.rate = Number(rateInput.value) || 1; paintRate(); save();
      });
      rLabel.appendChild(rateInput);

      panel.appendChild(vLabel);
      panel.appendChild(rLabel);
      det.appendChild(sum);
      det.appendChild(panel);
      wrap.appendChild(toggleBtn);
      wrap.appendChild(det);
      host.appendChild(wrap);

      refreshVoices();
      if (supported() && "onvoiceschanged" in window.speechSynthesis) {
        window.speechSynthesis.onvoiceschanged = refreshVoices;
      }
    }

    function addSpeakButton(anchorEl, getText, getAudioUrl, label) {
      if (!anchorEl || !anchorEl.parentElement) return null;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "tts-speak-btn";
      b.textContent = "🔊";
      b.setAttribute("aria-label", label);
      b.title = label;
      // The flashcard face flips on click — keep the button from flipping it.
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        const url = (typeof getAudioUrl === "function") ? getAudioUrl() : null;
        // Pre-generated Piper audio wins when the build emitted it for this
        // card face; the header Listen/Muted toggle gates both paths.
        if (url && settings.enabled) { TRSS_AUDIO.play(url); return; }
        speak(getText());
      });
      anchorEl.insertAdjacentElement("afterend", b);
      return b;
    }

    // Pre-generated audio URLs for the current card faces (null = fall back
    // to live speechSynthesis). Quiz questions are generated and shuffled
    // client-side, so they always use live synthesis.
    function flashcardFrontAudio() {
      const c = currentCard();
      return c ? TRSS_AUDIO.urlFor(c.id, "front") : null;
    }

    function flashcardBackAudio() {
      const c = currentCard();
      return c ? TRSS_AUDIO.urlFor(c.id, "back") : null;
    }

    function buildSpeakButtons() {
      addSpeakButton(els.fcTerm, flashcardFrontText, flashcardFrontAudio, "Read term aloud");
      addSpeakButton(els.fcBackTerm, flashcardBackText, flashcardBackAudio, "Read definition aloud");
      addSpeakButton(els.quizPromptText, quizQuestionText, null, "Read question aloud");
    }

    function init() {
      if (built || !supported()) return; // no speechSynthesis: leave the page untouched
      built = true;
      buildHeaderControls();
      buildSpeakButtons();
    }

    return { speak, stop, chunkText, init, supported,
             get settings() { return settings; },
             setEnabled, refreshVoices };
  })();

  // TRSS_AUDIO: pre-generated Piper narration (build-time, feature 4).
  // Complements TRSS_TTS: when tools/piper-audio has emitted an
  // audio-manifest.js for this chapter (window.<PREFIX>_AUDIO), the speaker
  // buttons play the pre-generated file; otherwise they fall back to live
  // speechSynthesis. The manifest is read lazily at tap time, so it only
  // needs to load before the first tap. Zero runtime cost when absent.
  const TRSS_AUDIO = (function () {
    function manifest() {
      try { return window[TRSS_CHAPTER.prefix + "_AUDIO"] || null; }
      catch (e) { return null; }
    }

    function urlFor(cardId, face) {
      const m = manifest();
      if (!m || !m.cards || !cardId) return null;
      const entry = m.cards[cardId];
      const file = entry && entry[face];
      return file ? String(file) : null;
    }

    let el = null; // single shared <audio> element, created lazily
    function player() {
      if (!el) { el = new Audio(); el.preload = "auto"; }
      return el;
    }

    function play(url) {
      try {
        const a = player();
        a.pause();
        a.src = url;
        const p = a.play();
        if (p && typeof p.catch === "function") p.catch(() => { /* ignore */ });
      } catch (e) { /* caller falls back to synthesis */ }
    }

    function stop() {
      if (!el) return;
      try { el.pause(); el.removeAttribute("src"); } catch (e) { /* ignore */ }
    }

    function available() { return manifest() !== null; }

    return { urlFor, play, stop, available };
  })();

  const MINOR_WORDS = new Set(["a", "an", "and", "as", "at", "but", "by", "for", "in", "nor", "of", "on", "or", "per", "the", "to", "vs.", "vs", "via", "with"]);

  // Display-only Title Casing: preserves canonical terms for scoring and data
  function formatDisplayTerm(term) {
    if (!term) return "";
    return term.replace(/\b[a-zA-Z0-9'’]+\b|\([A-Za-z0-9]+\)/g, (match, offset) => {
      if (match.startsWith("(") && match.endsWith(")")) {
        return match;
      }
      if (/[A-Z]/.test(match)) {
        return match;
      }
      const lower = match.toLowerCase();
      if (offset === 0) {
        return lower.charAt(0).toUpperCase() + lower.slice(1);
      }
      if (MINOR_WORDS.has(lower)) {
        return lower;
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    });
  }

  // Display-only Sentence Casing for definitions
  function formatSentenceCase(str) {
    if (!str) return "";
    const trimmed = str.trim();
    return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  }

  function normalize(str) {
    return (str || "").toLowerCase().trim();
  }

  function labelForType(card) {
    if (!card) return "Concept";
    if (card.sourceSet === "book-term" || card.type === "book-term") return "Book term";
    if (card.sourceSet === "research-skill" || card.type === "research-skill") return "Research & detail";
    return "Lesson concept";
  }

  function populateCategories() {
    const categories = [...new Set(allCards.map(c => c.category))].sort((a, b) => a.localeCompare(b));

    // Hidden select
    if (els.categoryFilter) {
      els.categoryFilter.innerHTML = `<option value="all">All Sections (${categories.length})</option>`;
      categories.forEach(cat => {
        const opt = document.createElement("option");
        opt.value = cat;
        opt.textContent = cat;
        els.categoryFilter.appendChild(opt);
      });
    }

    // Custom dropdown menu
    if (els.categoryFilterMenu) {
      els.categoryFilterMenu.innerHTML = "";

      // Option: All Sections
      const allOpt = document.createElement("button");
      allOpt.type = "button";
      allOpt.className = "dropdown-option selected";
      allOpt.setAttribute("role", "option");
      allOpt.setAttribute("aria-selected", "true");
      allOpt.setAttribute("data-value", "all");
      allOpt.innerHTML = `<span class="option-check">✓</span><span class="option-text">All Sections (${categories.length})</span>`;
      els.categoryFilterMenu.appendChild(allOpt);

      // Section options with card counts
      categories.forEach(cat => {
        const count = allCards.filter(c => c.category === cat).length;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "dropdown-option";
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", "false");
        btn.setAttribute("data-value", cat);
        btn.innerHTML = `<span class="option-check"></span><span class="option-text">${cat} (${count})</span>`;
        els.categoryFilterMenu.appendChild(btn);
      });
    }
  }


  // Completion Behavior: reset temporary scope to All Cards and All Sections
  function completeScopedSession() {
    updateSetFilter("all");
    updateSectionFilter("all");
    if (els.searchInput) els.searchInput.value = "";
    applyFilters(true);
  }

  // Update Set Filter (syncs custom dropdown, select, state)
  function updateSetFilter(val) {
    state.setFilter = val;
    if (els.typeFilter) els.typeFilter.value = val;

    if (els.typeFilterMenu) {
      els.typeFilterMenu.querySelectorAll(".dropdown-option").forEach(opt => {
        const isMatch = opt.getAttribute("data-value") === val;
        opt.classList.toggle("selected", isMatch);
        opt.setAttribute("aria-selected", isMatch ? "true" : "false");
        const check = opt.querySelector(".option-check");
        if (check) check.textContent = isMatch ? "✓" : "";
        if (isMatch && els.typeFilterValue) {
          const textEl = opt.querySelector(".option-text");
          els.typeFilterValue.textContent = textEl ? textEl.textContent : opt.textContent.trim();
        }
      });
    }
  }

  // Update Section Filter (syncs custom dropdown, select, state)
  function updateSectionFilter(val) {
    state.sectionFilter = val;
    if (els.categoryFilter) els.categoryFilter.value = val;

    if (els.categoryFilterMenu) {
      els.categoryFilterMenu.querySelectorAll(".dropdown-option").forEach(opt => {
        const isMatch = opt.getAttribute("data-value") === val;
        opt.classList.toggle("selected", isMatch);
        opt.setAttribute("aria-selected", isMatch ? "true" : "false");
        const check = opt.querySelector(".option-check");
        if (check) check.textContent = isMatch ? "✓" : "";
        if (isMatch && els.categoryFilterValue) {
          const textEl = opt.querySelector(".option-text");
          els.categoryFilterValue.textContent = textEl ? textEl.textContent : opt.textContent.trim();
        }
      });
    }
  }

  // Apply Filters: Independent Set & Section dimensions combined by intersection
  function applyFilters(resetIndex = true) {
    const query = normalize(els.searchInput ? els.searchInput.value : "");
    state.searchQuery = query;
    const setVal = state.setFilter || "all";
    const secVal = state.sectionFilter || "all";

    // Filter eligible targets
    const eligibleTargets = allCards.filter(card => {
      // Set dimension
      let setMatches = false;
      if (setVal === "all") {
        setMatches = true;
      } else if (setVal === "book-term") {
        setMatches = (card.sourceSet === "book-term" || card.type === "book-term");
      } else if (setVal === "lesson-concept") {
        setMatches = (card.sourceSet === "lesson-concept");
      } else if (setVal === "research-skill") {
        setMatches = (card.sourceSet === "research-skill");
      }

      // Section dimension
      const secMatches = (secVal === "all") || (card.category === secVal);

      // Search dimension
      const searchHaystack = [
        card.term,
        card.cue,
        card.simple,
        card.category,
        ...(card.examples || []),
        ...(card.apply || []),
        card.compare || ""
      ].join(" ").toLowerCase();
      const searchMatches = !query || searchHaystack.includes(query);

      return setMatches && secMatches && searchMatches;
    });

    state.flashcardDeck = eligibleTargets;
    state.quizDeck = buildScopedQuizQueue(eligibleTargets);

    if (resetIndex) {
      state.flashcardIndex = 0;
      state.quizIndex = 0;
    }
    state.isFlipped = false;
    state.quizAnswered = false;
    state.quizSelectedAnswer = null;

    render();
  }

  function switchMode(newMode) {
    state.mode = newMode;
    TRSS_TTS.stop();
    if (newMode === "quiz") {
      state.quizScore = { correct: 0, total: 0 };
      localStore.saveQuizScore(state.quizScore);
    }
    const isFc = newMode === "flashcards";
    if (els.modeFlashcardsBtn) {
      els.modeFlashcardsBtn.classList.toggle("active", isFc);
      els.modeFlashcardsBtn.setAttribute("aria-selected", isFc ? "true" : "false");
    }
    if (els.modeQuizBtn) {
      els.modeQuizBtn.classList.toggle("active", !isFc);
      els.modeQuizBtn.setAttribute("aria-selected", isFc ? "false" : "true");
    }

    if (els.fcWorkspace) els.fcWorkspace.classList.toggle("hidden", !isFc);
    if (els.quizWorkspace) els.quizWorkspace.classList.toggle("hidden", isFc);

    state.isFlipped = false;
    render();
  }

  // Flashcards Navigation & Render with Scaffolded Breakdown
  function renderFlashcards() {
    const deck = state.flashcardDeck;
    const isEmpty = deck.length === 0;

    if (els.emptyState) els.emptyState.classList.toggle("hidden", !isEmpty);
    if (els.fcWorkspace) els.fcWorkspace.classList.toggle("hidden", isEmpty);
    if (isEmpty) return;

    if (state.flashcardIndex >= deck.length) state.flashcardIndex = 0;
    const card = deck[state.flashcardIndex];

    const typeLabel = labelForType(card);
    const counterText = `${state.flashcardIndex + 1} / ${deck.length}`;

    // Front Face
    if (els.fcTypeBadge) els.fcTypeBadge.textContent = typeLabel;
    if (els.fcCategoryBadge) els.fcCategoryBadge.textContent = card.category;
    if (els.fcCardNumber) els.fcCardNumber.textContent = counterText;
    if (els.fcTerm) {
      els.fcTerm.textContent = formatDisplayTerm(card.term);
      els.fcTerm.classList.toggle("term-long", card.term.length > 26);
    }

    // Back Face: Scaffolded Breakdown
    if (els.fcBackTypeBadge) els.fcBackTypeBadge.textContent = typeLabel;
    if (els.fcBackCategoryBadge) els.fcBackCategoryBadge.textContent = card.category;
    if (els.fcBackCardNumber) els.fcBackCardNumber.textContent = counterText;
    if (els.fcBackTerm) els.fcBackTerm.textContent = formatDisplayTerm(card.term);
    if (els.fcCue) els.fcCue.textContent = card.cue;
    if (els.fcSimple) els.fcSimple.textContent = formatSentenceCase(card.simple);

    // Lesson Connections / Examples (Naturally shown)
    const hasExamples = (card.examples || []).length > 0;
    if (els.fcLessonLayer) {
      els.fcLessonLayer.classList.toggle("hidden", !hasExamples);
      if (hasExamples && els.fcExamplesList) {
        els.fcExamplesList.innerHTML = "";
        card.examples.forEach(ex => {
          const li = document.createElement("li");
          li.textContent = ex;
          els.fcExamplesList.appendChild(li);
        });
      }
    }

    // Distinguish It (Naturally shown when present)
    const hasCompare = Boolean(card.compare);
    if (els.fcApplicationLayer) {
      els.fcApplicationLayer.classList.toggle("hidden", !hasCompare);
      if (hasCompare && els.fcCompareBox && els.fcCompareText) {
        els.fcCompareBox.classList.remove("hidden");
        els.fcCompareText.textContent = card.compare;
      }
    }

    // Flip state
    if (els.fcElement) {
      els.fcElement.classList.toggle("flipped", state.isFlipped);
      els.fcElement.setAttribute("aria-expanded", state.isFlipped ? "true" : "false");
    }

    if (els.fcPrevBtn) els.fcPrevBtn.disabled = deck.length <= 1;
    if (els.fcNextBtn) els.fcNextBtn.disabled = deck.length <= 1;
  }

  function toggleFlip() {
    if (!state.flashcardDeck.length || !els.fcElement) return;
    TRSS_TTS.stop();
    state.isFlipped = !state.isFlipped;
    els.fcElement.classList.toggle("flipped", state.isFlipped);
    els.fcElement.setAttribute("aria-expanded", state.isFlipped ? "true" : "false");
  }

  function nextFlashcard() {
    if (!state.flashcardDeck.length) return;
    TRSS_TTS.stop();
    if (state.flashcardIndex >= state.flashcardDeck.length - 1) {
      const isFiltered = state.setFilter !== "all" || state.sectionFilter !== "all" || Boolean(state.searchQuery);
      if (isFiltered) {
        completeScopedSession();
        return;
      }
      state.flashcardIndex = 0;
    } else {
      state.flashcardIndex += 1;
    }
    state.isFlipped = false;
    renderFlashcards();
    renderStatusBar();
  }

  function prevFlashcard() {
    if (!state.flashcardDeck.length) return;
    TRSS_TTS.stop();
    state.flashcardIndex = (state.flashcardIndex - 1 + state.flashcardDeck.length) % state.flashcardDeck.length;
    state.isFlipped = false;
    renderFlashcards();
    renderStatusBar();
  }

  // Flashcard Swipe Navigation for Mobile
  function initFlashcardSwipe() {
    if (!els.fcElement) return;

    let startX = 0;
    let startY = 0;
    let startTime = 0;
    let isSwiping = false;
    let isScrolling = false;
    let justSwiped = false;

    els.fcElement.addEventListener("touchstart", (e) => {
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      startX = touch.clientX;
      startY = touch.clientY;
      startTime = Date.now();
      isSwiping = false;
      isScrolling = false;

      // Ignore edge touches (<= 25px) to preserve iOS Safari back swipe
      if (startX <= 25) return;
    }, { passive: true });

    els.fcElement.addEventListener("touchmove", (e) => {
      if (e.touches.length !== 1 || startX <= 25) return;
      const touch = e.touches[0];
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;

      if (!isSwiping && !isScrolling) {
        // Vertical dominance: user is scrolling inside card back
        if (Math.abs(dy) > 7 && Math.abs(dy) > Math.abs(dx)) {
          isScrolling = true;
          return;
        }
        // Horizontal dominance: user intends to swipe cards
        if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          isSwiping = true;
        }
      }

      if (isSwiping && !isScrolling) {
        if (e.cancelable) e.preventDefault();
      }
    }, { passive: false });

    els.fcElement.addEventListener("touchend", (e) => {
      if (e.changedTouches.length !== 1 || startX <= 25 || isScrolling) return;
      const touch = e.changedTouches[0];
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      const duration = Date.now() - startTime;
      const vx = Math.abs(dx) / (duration || 1);

      // Distinct swipe detection
      const isHorizontalSwipe = Math.abs(dx) > Math.abs(dy) * 1.2 && (Math.abs(dx) > 35 || (Math.abs(dx) > 20 && vx > 0.35));

      if (isHorizontalSwipe) {
        justSwiped = true;
        setTimeout(() => { justSwiped = false; }, 320);

        if (dx < 0) {
          // Swipe LEFT -> Next card
          triggerCardSwipeTransition("left", () => nextFlashcard());
        } else {
          // Swipe RIGHT -> Previous card
          triggerCardSwipeTransition("right", () => prevFlashcard());
        }
      }
    }, { passive: true });

    // Distinct Tap to Flip
    els.fcElement.addEventListener("click", (e) => {
      if (e.target.closest("button") || e.target.closest("a")) return;
      if (justSwiped || isScrolling) return;
      toggleFlip();
    });
  }

  function triggerCardSwipeTransition(direction, callback) {
    if (!els.fcElement) {
      callback();
      return;
    }
    const outClass = direction === "left" ? "swipe-out-left" : "swipe-out-right";
    const inClass = direction === "left" ? "swipe-in-right" : "swipe-in-left";

    els.fcElement.classList.add(outClass);
    setTimeout(() => {
      callback();
      els.fcElement.classList.remove(outClass);
      els.fcElement.classList.add(inClass);
      requestAnimationFrame(() => {
        setTimeout(() => {
          els.fcElement.classList.remove(inClass);
        }, 150);
      });
    }, 120);
  }

  // Quiz Mode Logic
  function generateOptions(question) {
    const correctTerm = question.term;
    const pool = (state.quizDeck && state.quizDeck.length >= 4) ? state.quizDeck : allCards;
    const sameCatCards = pool.filter(c => c.category === question.category && c.term !== correctTerm);
    const diffCatCards = pool.filter(c => c.category !== question.category && c.term !== correctTerm);

    const shuffledSame = shuffleArray(sameCatCards);
    const shuffledDiff = shuffleArray(diffCatCards);

    const distractors = [];
    while (distractors.length < 3 && shuffledSame.length > 0) {
      const c = shuffledSame.pop();
      if (!distractors.includes(c.term)) distractors.push(c.term);
    }
    while (distractors.length < 3 && shuffledDiff.length > 0) {
      const c = shuffledDiff.pop();
      if (!distractors.includes(c.term)) distractors.push(c.term);
    }

    return shuffleArray([correctTerm, ...distractors]);
  }

  function renderQuiz() {
    const deck = state.quizDeck;
    const isEmpty = deck.length === 0;

    if (els.emptyState) els.emptyState.classList.toggle("hidden", !isEmpty);
    if (els.quizWorkspace) els.quizWorkspace.classList.toggle("hidden", isEmpty);
    if (isEmpty) return;

    if (state.quizIndex >= deck.length) state.quizIndex = 0;
    const q = deck[state.quizIndex];

    if (els.quizCategoryBadge) els.quizCategoryBadge.textContent = q.category;
    if (els.quizQuestionNumber) els.quizQuestionNumber.textContent = `${state.quizIndex + 1} / ${deck.length}`;
    if (els.quizPromptText) els.quizPromptText.textContent = q.prompt;

    // Render answer choices
    if (els.quizOptionsContainer) {
      els.quizOptionsContainer.innerHTML = "";
      els.quizOptionsContainer.classList.toggle("answered", state.quizAnswered);
      const letters = ["A", "B", "C", "D"];
      if (!q.options) {
        q.options = generateOptions(q);
      }
      const options = q.options;

      options.forEach((optText, i) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "quiz-option-btn";
        btn.setAttribute("role", "radio");
        btn.setAttribute("aria-checked", "false");
        btn.disabled = state.quizAnswered;

        const letterSpan = document.createElement("span");
        letterSpan.className = "option-letter";
        letterSpan.textContent = letters[i];

        const textSpan = document.createElement("span");
        textSpan.className = "option-text";
        textSpan.textContent = formatDisplayTerm(optText);

        btn.appendChild(letterSpan);
        btn.appendChild(textSpan);

        if (state.quizAnswered) {
          const isCorrectChoice = optText === q.term;
          const isSelectedChoice = optText === state.quizSelectedAnswer;

          if (isCorrectChoice) {
            btn.classList.add("correct");
            btn.setAttribute("aria-checked", "true");
            const tag = document.createElement("span");
            tag.className = "option-status-tag tag-correct";
            tag.textContent = isSelectedChoice ? "✓ Your choice (Correct)" : "✓ Correct answer";
            btn.appendChild(tag);
          } else if (isSelectedChoice) {
            btn.classList.add("wrong");
            btn.setAttribute("aria-checked", "true");
            const tag = document.createElement("span");
            tag.className = "option-status-tag tag-wrong";
            tag.textContent = "✕ Your choice";
            btn.appendChild(tag);
          } else {
            // Collapse other irrelevant choices
            btn.classList.add("collapsed");
          }
        }

        btn.addEventListener("click", () => handleQuizAnswer(optText, q));
        els.quizOptionsContainer.appendChild(btn);
      });
    }

    // Feedback box
    if (els.quizFeedbackBox) {
      if (state.quizAnswered) {
        els.quizFeedbackBox.classList.remove("hidden");
        const isCorrect = state.quizSelectedAnswer === q.term;

        if (els.feedbackResultTitle) {
          els.feedbackResultTitle.textContent = isCorrect
            ? "✅ Correct! Excellent recall."
            : `❌ Incorrect. The correct concept is "${formatDisplayTerm(q.term)}".`;
          els.feedbackResultTitle.className = `feedback-title ${isCorrect ? "correct" : "wrong"}`;
        }

        if (els.feedbackCueText) els.feedbackCueText.textContent = q.cue;
        if (els.feedbackMeaningText) els.feedbackMeaningText.textContent = formatSentenceCase(q.simple);
        if (els.feedbackCompareText) {
          if (q.compare) {
            els.feedbackCompareText.classList.remove("hidden");
            els.feedbackCompareText.textContent = `Distinction: ${q.compare}`;
          } else {
            els.feedbackCompareText.classList.add("hidden");
          }
        }
      } else {
        els.quizFeedbackBox.classList.add("hidden");
      }
    }

    // Quiz score display
    if (els.quizScoreText) els.quizScoreText.textContent = `${state.quizScore.correct} / ${state.quizScore.total}`;
    if (els.quizAccuracyText) {
      const pct = state.quizScore.total > 0
        ? Math.round((state.quizScore.correct / state.quizScore.total) * 100)
        : 0;
      els.quizAccuracyText.textContent = `(${pct}%)`;
    }

    if (els.quizNextBtn) els.quizNextBtn.disabled = !state.quizAnswered;
  }

  function handleQuizAnswer(selectedTerm, question) {
    if (state.quizAnswered) return;
    state.quizAnswered = true;
    state.quizSelectedAnswer = selectedTerm;

    const isCorrect = selectedTerm === question.term;
    state.quizScore.total += 1;
    if (isCorrect) state.quizScore.correct += 1;

    localStore.saveQuizScore(state.quizScore);

    renderQuiz();
    renderStatusBar();
  }

  function nextQuizQuestion() {
    if (!state.quizDeck.length) return;
    TRSS_TTS.stop();
    if (state.quizIndex >= state.quizDeck.length - 1) {
      showQuizComplete();
      return;
    }
    state.quizIndex += 1;
    state.quizAnswered = false;
    state.quizSelectedAnswer = null;
    renderQuiz();
    renderStatusBar();
  }

  function showQuizComplete() {
    let ov = document.getElementById("quizCompleteOverlay");
    if (!ov) {
      ov = document.createElement("div");
      ov.id = "quizCompleteOverlay";
      ov.style.cssText = "position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.6);padding:20px;";
      ov.innerHTML =
        '<div style="background:#fff;border-radius:16px;max-width:420px;width:100%;padding:32px;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,0.3);">' +
        '<div style="font-size:48px;margin-bottom:8px;">🎉</div>' +
        '<h2 style="margin:0 0 8px;font-size:24px;">Quiz Complete!</h2>' +
        '<p id="quizCompleteStats" style="font-size:18px;margin:0 0 24px;color:#333;"></p>' +
        '<button id="quizRestartBtn" style="display:block;width:100%;padding:14px;margin-bottom:12px;font-size:16px;font-weight:600;border:none;border-radius:10px;background:#4f46e5;color:#fff;cursor:pointer;">Restart Quiz</button>' +
        '<button id="quizBackBtn" style="display:block;width:100%;padding:14px;font-size:16px;border:1px solid #ddd;border-radius:10px;background:#fff;cursor:pointer;">Review Flashcards</button>' +
        '</div>';
      document.body.appendChild(ov);
      ov.querySelector("#quizRestartBtn").addEventListener("click", () => {
        ov.style.display = "none";
        state.quizScore = { correct: 0, total: 0 };
        localStore.saveQuizScore(state.quizScore);
        state.quizIndex = 0;
        state.quizAnswered = false;
        state.quizSelectedAnswer = null;
        renderQuiz();
        renderStatusBar();
      });
      ov.querySelector("#quizBackBtn").addEventListener("click", () => {
        ov.style.display = "none";
        switchMode("flashcards");
      });
    }
    const pct = state.quizScore.total > 0
      ? Math.round((state.quizScore.correct / state.quizScore.total) * 100) : 0;
    ov.querySelector("#quizCompleteStats").textContent =
      "You scored " + state.quizScore.correct + " / " + state.quizScore.total + " (" + pct + "%)";
    ov.style.display = "flex";
  }

  // Status Bar
  function renderStatusBar() {
    const isFc = state.mode === "flashcards";
    const inViewCount = isFc ? state.flashcardDeck.length : state.quizDeck.length;
    const totalCount = isFc ? allCards.length : (allCards.length * QUIZ_DEPTH);

    if (els.deckStatus) {
      els.deckStatus.textContent = `${inViewCount} ${isFc ? "cards" : "questions"} in view · ${totalCount} total`;
    }

    if (els.categoryStatus) {
      els.categoryStatus.textContent = state.sectionFilter !== "all"
        ? `· Section: ${state.sectionFilter}`
        : "";
    }

    // Update Mode Tab counts
    const fcTabCount = document.querySelector("#modeFlashcardsBtn .tab-count");
    if (fcTabCount) fcTabCount.textContent = `(${state.flashcardDeck.length})`;
    const quizTabCount = document.querySelector("#modeQuizBtn .tab-count");
    if (quizTabCount) quizTabCount.textContent = `(${state.quizDeck.length})`;
  }

  function render() {
    renderStatusBar();
    if (state.mode === "flashcards") {
      renderFlashcards();
    } else {
      renderQuiz();
    }
  }

  // Multi-View Site Router
  function showView(viewId) {
    state.currentView = viewId;

    if (els.homeView) els.homeView.classList.toggle("hidden", viewId !== "home");
    if (els.courseView) els.courseView.classList.toggle("hidden", viewId !== "course");
    if (els.chapterView) els.chapterView.classList.toggle("hidden", viewId !== "chapter");
    if (els.studyView) els.studyView.classList.toggle("hidden", viewId !== "study");

    // Update Breadcrumbs
    updateBreadcrumbs(viewId);

    // Scroll view to top if landing page
    if (viewId === "home" && els.homeView) els.homeView.scrollTop = 0;
    if (viewId === "course" && els.courseView) els.courseView.scrollTop = 0;
    if (viewId === "chapter" && els.chapterView) els.chapterView.scrollTop = 0;

    if (viewId === "study") {
      render();
    }
  }

  function updateBreadcrumbs(viewId) {
    if (!els.bcHome) return;

    if (viewId === "home") {
      els.bcHome.classList.add("active");
      if (els.bcSepCourse) els.bcSepCourse.style.display = "none";
      if (els.bcCourse) els.bcCourse.style.display = "none";
      if (els.bcSepChapter) els.bcSepChapter.style.display = "none";
      if (els.bcChapter) els.bcChapter.style.display = "none";
      if (els.bcSepStudy) els.bcSepStudy.style.display = "none";
      if (els.bcStudy) els.bcStudy.style.display = "none";
    } else if (viewId === "course") {
      els.bcHome.classList.remove("active");
      if (els.bcSepCourse) els.bcSepCourse.style.display = "inline";
      if (els.bcCourse) {
        els.bcCourse.style.display = "inline";
        els.bcCourse.classList.add("active");
      }
      if (els.bcSepChapter) els.bcSepChapter.style.display = "none";
      if (els.bcChapter) els.bcChapter.style.display = "none";
      if (els.bcSepStudy) els.bcSepStudy.style.display = "none";
      if (els.bcStudy) els.bcStudy.style.display = "none";
    } else if (viewId === "chapter") {
      els.bcHome.classList.remove("active");
      if (els.bcSepCourse) els.bcSepCourse.style.display = "inline";
      if (els.bcCourse) {
        els.bcCourse.style.display = "inline";
        els.bcCourse.classList.remove("active");
      }
      if (els.bcSepChapter) els.bcSepChapter.style.display = "inline";
      if (els.bcChapter) {
        els.bcChapter.style.display = "inline";
        els.bcChapter.classList.add("active");
      }
      if (els.bcSepStudy) els.bcSepStudy.style.display = "none";
      if (els.bcStudy) els.bcStudy.style.display = "none";
    } else if (viewId === "study") {
      els.bcHome.classList.remove("active");
      if (els.bcSepCourse) els.bcSepCourse.style.display = "inline";
      if (els.bcCourse) {
        els.bcCourse.style.display = "inline";
        els.bcCourse.classList.remove("active");
      }
      if (els.bcSepChapter) els.bcSepChapter.style.display = "inline";
      if (els.bcChapter) {
        els.bcChapter.style.display = "inline";
        els.bcChapter.classList.remove("active");
      }
      if (els.bcSepStudy) els.bcSepStudy.style.display = "inline";
      if (els.bcStudy) els.bcStudy.style.display = "inline";
    }
  }

  // Chapter landing is the default; explicit mode links enter the existing
  // study workspace without changing flashcard or quiz state.
  function handleRouting() {
    const params = new URLSearchParams(window.location.search || "");
    const mode = params.get("mode");
    if (params.get("view") === "guide") {
      showView("chapter");
    } else if (mode === "quiz") {
      showView("study");
      switchMode("quiz");
    } else {
      showView("study");
      switchMode("flashcards");
    }
  }

  // Custom Anchored Dropdown Component Engine
  function setupCustomDropdowns() {
    function clampDropdownToViewport(menuEl) {
      if (!menuEl) return;
      menuEl.style.transform = "";
      const rect = menuEl.getBoundingClientRect();
      const safeMargin = 12;
      const vw = window.innerWidth;

      let shiftX = 0;
      if (rect.right > vw - safeMargin) {
        shiftX = (vw - safeMargin) - rect.right;
      } else if (rect.left < safeMargin) {
        shiftX = safeMargin - rect.left;
      }

      if (shiftX !== 0) {
        menuEl.style.transform = `translateX(${Math.round(shiftX)}px)`;
      }
    }

    function toggleDropdown(triggerBtn, menuEl) {
      const isOpen = menuEl.classList.contains("open");
      closeAllDropdowns();
      if (!isOpen) {
        // Viewport bounding check: open upward if overflowing bottom
        const rect = triggerBtn.getBoundingClientRect();
        const menuHeight = menuEl.offsetHeight || 220;
        const spaceBelow = window.innerHeight - rect.bottom;
        const openUpward = spaceBelow < menuHeight && rect.top > menuHeight;

        menuEl.classList.toggle("open-upward", openUpward);
        menuEl.classList.add("open");
        triggerBtn.setAttribute("aria-expanded", "true");
        clampDropdownToViewport(menuEl);
      }
    }

    function closeAllDropdowns() {
      document.querySelectorAll(".dropdown-menu.open").forEach(m => {
        m.classList.remove("open");
        m.style.transform = "";
        const trigger = m.parentElement.querySelector(".dropdown-trigger");
        if (trigger) trigger.setAttribute("aria-expanded", "false");
      });
    }

    // Set dropdown trigger
    if (els.typeFilterBtn && els.typeFilterMenu) {
      els.typeFilterBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleDropdown(els.typeFilterBtn, els.typeFilterMenu);
      });

      els.typeFilterMenu.addEventListener("click", (e) => {
        const opt = e.target.closest(".dropdown-option");
        if (!opt) return;
        const val = opt.getAttribute("data-value");
        updateSetFilter(val);
        closeAllDropdowns();
        els.typeFilterBtn.focus();
        applyFilters(true);
      });
    }

    // Section dropdown trigger
    if (els.categoryFilterBtn && els.categoryFilterMenu) {
      els.categoryFilterBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleDropdown(els.categoryFilterBtn, els.categoryFilterMenu);
      });

      els.categoryFilterMenu.addEventListener("click", (e) => {
        const opt = e.target.closest(".dropdown-option");
        if (!opt) return;
        const val = opt.getAttribute("data-value");
        updateSectionFilter(val);
        closeAllDropdowns();
        els.categoryFilterBtn.focus();
        applyFilters(true);
      });
    }

    // Close on outside click
    document.addEventListener("click", (e) => {
      if (!e.target.closest(".trss-dropdown")) {
        closeAllDropdowns();
      }
    });

    // Close on Escape or handle keyboard navigation
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        closeAllDropdowns();
      }
    });
  }

  // Handle study back buttons
  function handleStudyBack(e) {
    e.preventDefault();
    window.location.href = "./?view=guide";
  }

  // Event Listeners

  if (els.modeFlashcardsBtn) els.modeFlashcardsBtn.addEventListener("click", () => switchMode("flashcards"));
  if (els.modeQuizBtn) els.modeQuizBtn.addEventListener("click", () => switchMode("quiz"));

  if (els.searchInput) els.searchInput.addEventListener("input", () => applyFilters(true));
  if (els.typeFilter) {
    els.typeFilter.addEventListener("change", () => {
      updateSetFilter(els.typeFilter.value);
      applyFilters(true);
    });
  }
  if (els.categoryFilter) {
    els.categoryFilter.addEventListener("change", () => {
      updateSectionFilter(els.categoryFilter.value);
      applyFilters(true);
    });
  }

  if (els.clearFiltersBtn) {
    els.clearFiltersBtn.addEventListener("click", () => {
      if (els.searchInput) els.searchInput.value = "";
      updateSetFilter("all");
      updateSectionFilter("all");
      applyFilters(true);
    });
  }

  if (els.shuffleBtn) {
    els.shuffleBtn.addEventListener("click", () => {
      if (state.mode === "flashcards") {
        state.flashcardDeck = shuffleArray(state.flashcardDeck);
        state.flashcardIndex = 0;
        state.isFlipped = false;
        renderFlashcards();
      } else {
        state.quizDeck = shuffleArray(state.quizDeck);
        state.quizIndex = 0;
        state.quizAnswered = false;
        state.quizSelectedAnswer = null;
        renderQuiz();
      }
    });
  }

  if (els.resetBtn) {
    els.resetBtn.addEventListener("click", () => {
      if (confirm("Reset your study progress for " + UNIT_LABEL + "?")) {
        state.progress = {};
        state.quizScore = { correct: 0, total: 0 };
        localStore.resetAll();
        applyFilters(true);
      }
    });
  }

  // Flashcards interaction
  if (els.fcNextBtn) els.fcNextBtn.addEventListener("click", nextFlashcard);
  if (els.fcPrevBtn) els.fcPrevBtn.addEventListener("click", prevFlashcard);

  // Quiz interaction
  if (els.quizNextBtn) els.quizNextBtn.addEventListener("click", nextQuizQuestion);
  if (els.quizSkipBtn) els.quizSkipBtn.addEventListener("click", () => {
    // Skipping counts as an answered miss, not a free pass.
    if (!state.quizAnswered) {
      state.quizAnswered = true;
      state.quizScore.total += 1;
      localStore.saveQuizScore(state.quizScore);
      renderQuiz();
      renderStatusBar();
      return;
    }
    nextQuizQuestion();
  });

  // Back button listener
  if (els.studyTopBackBtn) els.studyTopBackBtn.addEventListener("click", handleStudyBack);

  // Keyboard Shortcuts
  document.addEventListener("keydown", (e) => {
    if (state.currentView !== "study") return;
    const activeEl = document.activeElement;
    const isTyping = activeEl && (activeEl.tagName === "INPUT" || activeEl.tagName === "SELECT" || activeEl.tagName === "TEXTAREA");
    if (isTyping) return;

    if (state.mode === "flashcards") {
      if (e.code === "Space") {
        e.preventDefault();
        toggleFlip();
      } else if (e.key === "ArrowRight") {
        nextFlashcard();
      } else if (e.key === "ArrowLeft") {
        prevFlashcard();
      }
    } else if (state.mode === "quiz") {
      if (!state.quizAnswered && ["1", "2", "3", "4"].includes(e.key)) {
        const idx = Number(e.key) - 1;
        const btns = els.quizOptionsContainer.querySelectorAll(".quiz-option-btn");
        if (btns[idx]) btns[idx].click();
      } else if (state.quizAnswered && (e.key === "Enter" || e.key === "ArrowRight")) {
        nextQuizQuestion();
      }
    }
  });

  // Initialize
  populateCategories();
  setupCustomDropdowns();
  initFlashcardSwipe();
  TRSS_TTS.init();
  applyFilters(false);
  handleRouting();

  // Test hook: exposes quiz builders to the Node quiz-logic test only.
  // Fires only when the harness defines window.__TRSS_TEST_HOOK__.
  if (typeof window !== "undefined" &&
      typeof window.__TRSS_TEST_HOOK__ === "function") {
    window.__TRSS_TEST_HOOK__({
      allCards,
      buildScopedQuizQueue,
      generateOptions,
      TRSS_TTS,
      TRSS_AUDIO
    });
  }
})();
