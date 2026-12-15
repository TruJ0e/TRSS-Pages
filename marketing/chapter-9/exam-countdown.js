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

  // Minimal AbortSignal look-alike for runtimes with neither AbortSignal.timeout
  // nor AbortController. It is not accepted by fetch(), so init() only hands
  // fetch a real AbortSignal; the abort event still drives the race below.
  function fallbackAbortable() {
    const listeners = [];
    const signal = {
      aborted: false,
      reason: undefined,
      onabort: null,
      addEventListener(type, handler) {
        if (type === "abort" && typeof handler === "function") listeners.push(handler);
      },
      removeEventListener(type, handler) {
        const index = listeners.indexOf(handler);
        if (type === "abort" && index >= 0) listeners.splice(index, 1);
      },
      throwIfAborted() {
        if (signal.aborted) throw signal.reason;
      },
    };
    function abort(reason) {
      if (signal.aborted) return;
      signal.aborted = true;
      signal.reason = reason;
      const event = { type: "abort", target: signal };
      if (typeof signal.onabort === "function") signal.onabort(event);
      listeners.splice(0).forEach((handler) => handler(event));
    }
    return { signal, abort };
  }

  // One deadline: a timer that aborts a signal (real AbortController when
  // present, look-alike otherwise). clear() cancels the timer.
  function createDeadline(timeoutMs, { unref = false } = {}) {
    let signal;
    let abort;
    if (typeof AbortController === "function") {
      const controller = new AbortController();
      signal = controller.signal;
      abort = () => controller.abort();
    } else {
      ({ signal, abort } = fallbackAbortable());
    }
    const timer = setTimeout(abort, timeoutMs);
    if (unref && typeof timer === "object" && typeof timer.unref === "function") timer.unref();
    return { signal, clear: () => clearTimeout(timer) };
  }

  function probeSignal(timeoutMs) {
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      return AbortSignal.timeout(timeoutMs);
    }
    const deadline = createDeadline(timeoutMs, { unref: true });
    deadline.signal.addEventListener("abort", deadline.clear, { once: true });
    return deadline.signal;
  }

  // Run work(signal) under one deadline covering the whole probe, including
  // response.json(). Rejects when the deadline fires even if work ignores it.
  async function withDeadline(timeoutMs, work) {
    const deadline = createDeadline(timeoutMs);
    const expired = new Promise((_resolve, reject) => {
      deadline.signal.addEventListener(
        "abort",
        () => reject(new Error(`schedule probe timed out after ${timeoutMs}ms`)),
        { once: true },
      );
    });
    expired.catch(() => {});
    const fetchSignal = typeof AbortSignal !== "undefined" && deadline.signal instanceof AbortSignal
      ? deadline.signal
      : undefined;
    try {
      return await Promise.race([work(fetchSignal), expired]);
    } finally {
      deadline.clear();
    }
  }
  function init(options = {}) {
    if (typeof document === "undefined" || typeof fetch !== "function") return null;
    const mount = document.getElementById(options.mountId || "examCountdown");
    if (!mount) return null;
    const scheduleUrl = options.scheduleUrl || "exam-schedule.json";
    const probeTimeoutMs = Number.isFinite(options.probeTimeoutMs)
      ? options.probeTimeoutMs
      : DEFAULT_PROBE_TIMEOUT_MS;
    let stopped = false;

    async function refresh() {
      if (stopped) return;
      try {
        const config = await withDeadline(probeTimeoutMs, async (signal) => {
          const options = { cache: "no-cache", credentials: "same-origin" };
          if (signal) options.signal = signal;
          const response = await fetch(scheduleUrl, options);
          if (!response.ok) throw new Error(`schedule HTTP ${response.status}`);
          return response.json();
        });
        renderCountdown(mount, deriveCountdown(config, new Date()));
      } catch (_error) {
        renderCountdown(mount, null);
      }
    }

    function onVisibility() {
      if (!document.hidden) refresh();
    }
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", refresh);
    const timer = window.setInterval(refresh, 60000);
    refresh();
    return {
      refresh,
      stop() {
        stopped = true;
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("focus", refresh);
        window.clearInterval(timer);
      },
    };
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
  };
});
