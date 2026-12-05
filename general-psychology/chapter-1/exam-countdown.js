(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.TRSSExamCountdown = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
  const DAY_MS = 86400000;

  function parseIsoDate(value) {
    if (typeof value !== "string") return null;
    const match = ISO_DATE.exec(value);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) return null;
    return { value, epochDay: Math.floor(date.getTime() / DAY_MS), weekday: date.getUTCDay() };
  }

  function isoFromEpochDay(epochDay) {
    return new Date(epochDay * DAY_MS).toISOString().slice(0, 10);
  }

  function dateInTimeZone(now, timeZone) {
    try {
      const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      const parts = Object.fromEntries(
        formatter.formatToParts(now).filter((part) => part.type !== "literal")
          .map((part) => [part.type, part.value]),
      );
      const value = `${parts.year}-${parts.month}-${parts.day}`;
      return parseIsoDate(value) ? value : null;
    } catch (_error) {
      return null;
    }
  }

  function formatDate(isoDate) {
    const parsed = parseIsoDate(isoDate);
    if (!parsed) return "";
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    }).format(new Date(parsed.epochDay * DAY_MS));
  }

  function validExams(config) {
    if (!config || !Array.isArray(config.exams)) return [];
    return config.exams
      .filter((exam) => exam && typeof exam.label === "string" && exam.label.trim() && parseIsoDate(exam.date))
      .map((exam) => ({ ...exam, label: exam.label.trim() }));
  }

  function verifiedCalendar(calendar, currentDate, examDate) {
    if (!calendar || typeof calendar !== "object") return null;
    const coverageStart = parseIsoDate(calendar.coverage?.start);
    const coverageEnd = parseIsoDate(calendar.coverage?.end);
    const current = parseIsoDate(currentDate);
    const exam = parseIsoDate(examDate);
    const weekdays = Array.isArray(calendar.instructionalWeekdays)
      ? calendar.instructionalWeekdays.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
      : [];
    const singular = calendar.dayLabels?.singular;
    const plural = calendar.dayLabels?.plural;
    if (
      !calendar.id || !calendar.term || !current || !exam || !coverageStart || !coverageEnd ||
      !weekdays.length || typeof singular !== "string" || !singular.trim() ||
      typeof plural !== "string" || !plural.trim() ||
      current.epochDay < coverageStart.epochDay || exam.epochDay > coverageEnd.epochDay
    ) return null;
    return {
      weekdays: new Set(weekdays),
      excluded: new Set((calendar.excludedDates || []).filter((value) => parseIsoDate(value))),
      overrides: new Set((calendar.instructionalOverrides || []).filter((value) => parseIsoDate(value))),
      singular: singular.trim(),
      plural: plural.trim(),
    };
  }

  function isInstructionalDate(isoDate, rules) {
    if (rules.overrides.has(isoDate)) return true;
    if (rules.excluded.has(isoDate)) return false;
    return rules.weekdays.has(parseIsoDate(isoDate).weekday);
  }

  function countDays(currentDate, examDate, rules) {
    const current = parseIsoDate(currentDate);
    const exam = parseIsoDate(examDate);
    let count = 0;
    for (let day = current.epochDay + 1; day <= exam.epochDay; day += 1) {
      if (isInstructionalDate(isoFromEpochDay(day), rules)) count += 1;
    }
    return count;
  }

  function joinLabels(labels) {
    if (labels.length < 2) return labels[0] || "Exam";
    if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
    return `${labels.slice(0, -1).join(", ")}, and ${labels.at(-1)}`;
  }

  function deriveCountdown(config, now = new Date()) {
    try {
      if (!config || typeof config.timeZone !== "string") return null;
      const currentDate = dateInTimeZone(now, config.timeZone);
      if (!currentDate) return null;
      const current = parseIsoDate(currentDate);
      const upcoming = validExams(config)
        .filter((exam) => parseIsoDate(exam.date).epochDay >= current.epochDay)
        .sort((a, b) => a.date.localeCompare(b.date));
      if (!upcoming.length) return null;

      const examDate = upcoming[0].date;
      const exams = upcoming.filter((exam) => exam.date === examDate);
      const labels = exams.map((exam) => exam.label);
      const labelText = joinLabels(labels);
      const scheduledDate = formatDate(examDate);
      const dayDelta = parseIsoDate(examDate).epochDay - current.epochDay;

      if (dayDelta === 0) {
        const message = `${labelText} ${labels.length === 1 ? "is" : "are"} today`;
        return {
          state: "today", examDate, exams, labels, message,
          accessibleText: `Upcoming exam: ${labelText}. ${message}. Scheduled exam date: ${scheduledDate}.`,
        };
      }

      const calendar = verifiedCalendar(config.calendar, currentDate, examDate);
      const rules = calendar || {
        weekdays: new Set([1, 2, 3, 4, 5]),
        excluded: new Set(),
        overrides: new Set(),
        singular: "weekday",
        plural: "weekdays",
      };
      const count = countDays(currentDate, examDate, rules);
      const dayUnit = count === 1 ? rules.singular : rules.plural;
      const calendarMode = calendar ? "verified" : "weekday";
      let state = "upcoming";
      let message = `${count} ${dayUnit} until ${labelText}`;
      if (count === 0 && dayDelta === 1) {
        state = "tomorrow";
        message = `${labelText} ${labels.length === 1 ? "is" : "are"} tomorrow`;
      } else if (count === 0) {
        state = "none-remaining";
        message = `No ${rules.plural} remaining before ${labelText}`;
      }
      const remainingSentence = count === 0
        ? message
        : `${count} ${dayUnit} remaining`;
      return {
        state, count, dayUnit, calendarMode, examDate, exams, labels, message,
        accessibleText: `Upcoming exam: ${labelText}. ${remainingSentence}. Scheduled exam date: ${scheduledDate}.`,
      };
    } catch (_error) {
      return null;
    }
  }

  function renderCountdown(mount, model) {
    if (!mount) return;
    if (!model) {
      mount.hidden = true;
      mount.replaceChildren();
      delete mount.dataset.signature;
      return;
    }
    const signature = JSON.stringify([model.state, model.message, model.examDate, model.calendarMode]);
    if (mount.dataset.signature === signature) return;
    mount.dataset.signature = signature;
    mount.hidden = false;
    mount.setAttribute("role", "status");
    mount.setAttribute("aria-live", "polite");
    mount.setAttribute("aria-atomic", "true");
    mount.setAttribute("aria-label", model.accessibleText);

    const eyebrow = document.createElement("span");
    eyebrow.className = "exam-countdown__eyebrow";
    eyebrow.textContent = "Upcoming exam";
    const body = document.createElement("div");
    body.className = "exam-countdown__body";
    if (model.state === "upcoming") {
      const number = document.createElement("strong");
      number.className = "exam-countdown__number";
      number.textContent = String(model.count);
      number.setAttribute("aria-hidden", "true");
      body.append(number);
    }
    const copy = document.createElement("div");
    const message = document.createElement("p");
    message.className = "exam-countdown__message";
    message.textContent = model.message;
    message.setAttribute("aria-hidden", "true");
    const date = document.createElement("p");
    date.className = "exam-countdown__date";
    date.textContent = `Exam date: ${formatDate(model.examDate)}`;
    date.setAttribute("aria-hidden", "true");
    copy.append(message, date);
    body.append(copy);
    const note = document.createElement("span");
    note.className = "exam-countdown__note";
    note.textContent = model.calendarMode === "verified"
      ? "Based on the course's verified academic calendar."
      : "Weekday estimate; holidays and academic breaks are not yet verified.";
    note.setAttribute("aria-hidden", "true");
    mount.replaceChildren(eyebrow, body, note);
  }

  // Schedule probe must fail closed on a hung network instead of leaving the
  // countdown pending forever (phones on flaky radios were the trigger).
  const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

  function probeSignal(timeoutMs) {
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      return AbortSignal.timeout(timeoutMs);
    }
    if (typeof AbortController !== "function") return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer === "object" && typeof timer.unref === "function") timer.unref();
    controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    return controller.signal;
  }

  // One deadline for the whole probe (headers AND body). The abort signal
  // cancels the network where supported; the timer race is the guarantee when
  // a slow-drip body or a runtime without AbortSignal/AbortController would
  // otherwise leave the probe pending.
  //
  // startProbe owns the single deadline timer and the AbortController, and
  // exposes cancel() so a superseded or stopped probe releases its timer and
  // network immediately instead of living until the deadline.
  function startProbe(task, timeoutMs) {
    let settled = false;
    let timer;
    let rejectProbe;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const abort = () => {
      try { if (controller) controller.abort(); } catch (_error) { /* best effort */ }
    };
    const promise = new Promise((resolve, reject) => {
      const settle = (fn, value) => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        fn(value);
        return true;
      };
      rejectProbe = (error) => settle(reject, error);
      timer = setTimeout(() => {
        if (settle(reject, new Error("schedule probe timed out"))) abort();
      }, timeoutMs);
      let pending;
      try {
        pending = Promise.resolve(task(controller ? controller.signal : undefined));
      } catch (error) {
        settle(reject, error);
        return;
      }
      pending.then(
        (value) => { settle(resolve, value); },
        (error) => { settle(reject, error); },
      );
    });
    return {
      promise,
      cancel() {
        if (!rejectProbe(new Error("schedule probe cancelled"))) return;
        abort();
      },
    };
  }

  function boundedProbe(task, timeoutMs) {
    return startProbe(task, timeoutMs).promise;
  }

  // One live controller per mount: a second init() (for example the automatic
  // DOMContentLoaded init plus a manual one) returns the running controller
  // instead of stacking another fetch, interval and listener set.
  const liveControllers = typeof WeakMap === "function" ? new WeakMap() : null;

  function init(options = {}) {
    if (typeof document === "undefined" || typeof fetch !== "function") return null;
    const mount = document.getElementById(options.mountId || "examCountdown");
    if (!mount) return null;
    const existing = liveControllers && liveControllers.get(mount);
    if (existing) return existing;
    const scheduleUrl = options.scheduleUrl || "exam-schedule.json";
    const probeTimeoutMs = Number.isFinite(options.probeTimeoutMs)
      ? options.probeTimeoutMs
      : DEFAULT_PROBE_TIMEOUT_MS;
    let stopped = false;
    let generation = 0;
    let activeProbe = null;

    // cancel() dispatches abort synchronously, so an abort listener may
    // re-enter refresh() and install a new active probe mid-cancel. Keep
    // cancelling until the active reference is stable (null) so no superseded
    // probe is ever overwritten without being cancelled.
    function cancelActiveProbe() {
      while (activeProbe) {
        const probe = activeProbe;
        activeProbe = null;
        probe.cancel();
      }
    }

    // Coalescing: while a probe is in flight, refresh() returns that probe's
    // promise instead of starting (or restarting) another one, so overlapping
    // triggers (init, focus, visibility, interval) share exactly one fetch and
    // one deadline timer. The in-flight promise is published *before* the
    // probe's fetch runs, so a synchronous re-entrant refresh() from inside
    // fetch() coalesces too. Only the probe that still holds the current
    // generation (and a running controller) may touch the mount; stop()
    // bumps the generation so a late settlement is ignored.
    let inFlight = null;

    function refresh() {
      if (stopped) return Promise.resolve();
      if (inFlight) return inFlight;
      generation += 1;
      const id = generation;
      let release;
      const flight = new Promise((resolve) => { release = resolve; });
      inFlight = flight;
      runProbe(id).catch(() => {}).then(() => {
        if (inFlight === flight) inFlight = null;
        release();
      });
      return flight;
    }

    async function runProbe(id) {
      const isCurrent = () => !stopped && id === generation;
      const probe = startProbe(async (signal) => {
        const response = await fetch(scheduleUrl, {
          cache: "no-cache",
          credentials: "same-origin",
          signal,
        });
        if (!response.ok) throw new Error(`schedule HTTP ${response.status}`);
        return response.json();
      }, probeTimeoutMs);
      // fetch() runs synchronously inside startProbe, so it (or anything it
      // triggers) may have called stop() before this probe was ever published.
      // If so this probe is already invalidated: cancel it instead of
      // publishing it as the active probe (which would orphan its fetch and
      // deadline timer).
      if (!isCurrent()) {
        probe.promise.catch(() => {});
        probe.cancel();
        return;
      }
      activeProbe = probe;
      try {
        const config = await probe.promise;
        if (!isCurrent()) return;
        renderCountdown(mount, deriveCountdown(config, new Date()));
      } catch (_error) {
        if (!isCurrent()) return;
        renderCountdown(mount, null);
      } finally {
        if (activeProbe === probe) activeProbe = null;
      }
    }

    function onVisibility() {
      if (!document.hidden) refresh();
    }
    function onFocus() {
      refresh();
    }
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(refresh, 60000);
    const controller = {
      refresh,
      stop() {
        if (stopped) return;
        stopped = true;
        generation += 1;
        inFlight = null;
        cancelActiveProbe();
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("focus", onFocus);
        window.clearInterval(timer);
        if (liveControllers && liveControllers.get(mount) === controller) liveControllers.delete(mount);
      },
    };
    if (liveControllers) liveControllers.set(mount, controller);
    refresh();
    return controller;
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => init(), { once: true });
    } else {
      init();
    }
  }

  return {
    parseIsoDate,
    dateInTimeZone,
    formatDate,
    deriveCountdown,
    renderCountdown,
    init,
    DEFAULT_PROBE_TIMEOUT_MS,
    probeSignal,
    boundedProbe,
  };
});
