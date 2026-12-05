// Exam-schedule fetch probe must time out instead of hanging forever.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { mock } from "node:test";

const require = createRequire(import.meta.url);
const countdown = require("../general-psychology/chapter-1/exam-countdown.js");

class FakeElement {
  constructor() {
    this.attributes = {};
    this.children = [];
    this.dataset = {};
    this.hidden = true;
    this.textContent = "";
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  append(...children) {
    this.children.push(...children);
  }
  replaceChildren(...children) {
    this.children = children;
  }
}

function fakeBrowser(mount) {
  const documentListeners = new Map();
  const windowListeners = new Map();
  // Observable interval bookkeeping (init() polling must be exactly one per mount).
  const activeIntervals = new Map();
  let intervalsStarted = 0;
  let nextIntervalId = 1;
  return {
    intervals: {
      active: activeIntervals,
      get started() { return intervalsStarted; },
    },
    document: {
      hidden: false,
      getElementById: (id) => (id === "examCountdown" ? mount : null),
      createElement: () => new FakeElement(),
      addEventListener: (name, handler) => documentListeners.set(name, handler),
      removeEventListener: (name) => documentListeners.delete(name),
    },
    window: {
      addEventListener: (name, handler) => windowListeners.set(name, handler),
      removeEventListener: (name) => windowListeners.delete(name),
      setInterval: (_handler, ms) => {
        intervalsStarted += 1;
        const id = nextIntervalId;
        nextIntervalId += 1;
        activeIntervals.set(id, ms);
        return id;
      },
      clearInterval: (id) => { activeIntervals.delete(id); },
    },
  };
}

test("production schedule probe timeout is 5 seconds", () => {
  assert.equal(countdown.DEFAULT_PROBE_TIMEOUT_MS, 5_000);
});

test("probeSignal aborts within the injected bound", { timeout: 2_000 }, async () => {
  const signal = countdown.probeSignal(80);
  assert.ok(signal, "AbortSignal must be available in the test runtime");
  const started = Date.now();
  await new Promise((resolve, reject) => {
    signal.addEventListener("abort", resolve, { once: true });
    setTimeout(() => reject(new Error("probeSignal did not abort in time")), 1_500);
  });
  assert.ok(Date.now() - started < 1_000);
});

test("hanging schedule fetch fails closed within the probe timeout", { timeout: 3_000 }, async () => {
  const mount = new FakeElement();
  const browser = fakeBrowser(mount);
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;

  globalThis.document = browser.document;
  globalThis.window = browser.window;
  globalThis.fetch = (_url, options = {}) =>
    new Promise((resolve, reject) => {
      const signal = options.signal;
      if (!signal) return; // hang forever — this is the pre-fix defect
      if (signal.aborted) {
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        return;
      }
      signal.addEventListener(
        "abort",
        () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        { once: true },
      );
    });

  try {
    const started = Date.now();
    const controller = countdown.init({ probeTimeoutMs: 120 });
    assert.ok(controller);
    await controller.refresh();
    assert.ok(Date.now() - started < 1_500, "refresh must not hang past the probe timeout");
    assert.equal(mount.hidden, true, "failed probe must suppress the countdown");
    controller.stop();
  } finally {
    globalThis.document = originalDocument;
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// Fail-closed / retry / whole-operation deadline coverage (PR #6 fix-forward).
// ---------------------------------------------------------------------------

// Captured before any mock.timers.enable() so the watchdog below stays real.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const never = () => new Promise(() => {});
const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function validSchedule() {
  const date = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
  return { timeZone: "UTC", calendar: null, exams: [{ id: "exam-2", label: "Exam 2", date }] };
}

// Fetch that settles only when the supplied signal aborts (a well-behaved hang).
function hangUntilAborted(_url, options = {}) {
  return new Promise((_resolve, reject) => {
    const signal = options.signal;
    if (!signal) return;
    if (signal.aborted) return reject(abortError());
    signal.addEventListener("abort", () => reject(abortError()), { once: true });
  });
}

async function withBrowser(fetchImpl, body, { noAbort = false, noAbortSignalTimeout = false } = {}) {
  const mount = new FakeElement();
  const browser = fakeBrowser(mount);
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    fetch: globalThis.fetch,
    AbortController: globalThis.AbortController,
    signalTimeout: AbortSignal.timeout,
  };
  globalThis.document = browser.document;
  globalThis.window = browser.window;
  globalThis.fetch = fetchImpl;
  if (noAbort) globalThis.AbortController = undefined;
  if (noAbort || noAbortSignalTimeout) AbortSignal.timeout = undefined;
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  let watchdog;
  try {
    // A defective (hanging) probe must fail this test AND still restore globals.
    await Promise.race([
      body({ mount, unhandled, browser }),
      new Promise((_resolve, reject) => {
        watchdog = realSetTimeout(() => reject(new Error("probe hung: no deadline enforced")), 2_500);
      }),
    ]);
  } finally {
    realClearTimeout(watchdog);
    process.off("unhandledRejection", onUnhandled);
    globalThis.document = saved.document;
    globalThis.window = saved.window;
    globalThis.fetch = saved.fetch;
    globalThis.AbortController = saved.AbortController;
    AbortSignal.timeout = saved.signalTimeout;
  }
}

test("slow-drip body (headers arrive, body never finishes) fails closed within the deadline", { timeout: 3_000 }, async () => {
  await withBrowser(
    // Ignores the signal on purpose: only an overall deadline can save us.
    async () => ({ ok: true, json: never }),
    async ({ mount, unhandled }) => {
      const controller = countdown.init({ probeTimeoutMs: 120 });
      const started = Date.now();
      await controller.refresh();
      assert.ok(Date.now() - started < 1_500, "body read must be bounded by the same deadline");
      assert.equal(mount.hidden, true);
      controller.stop();
      await sleep(50);
      assert.deepEqual(unhandled, []);
    },
  );
});

test("no AbortController/AbortSignal.timeout: probeSignal is undefined but the probe is still bounded", { timeout: 3_000 }, async () => {
  await withBrowser(
    (_url, options = {}) => {
      assert.equal(options.signal, undefined, "environment has no abort support");
      return never();
    },
    async ({ mount }) => {
      assert.equal(countdown.probeSignal(100), undefined);
      const controller = countdown.init({ probeTimeoutMs: 120 });
      const started = Date.now();
      await controller.refresh();
      assert.ok(Date.now() - started < 1_500, "Promise.race deadline must bound the probe");
      assert.equal(mount.hidden, true);
      controller.stop();
    },
    { noAbort: true },
  );
});

test("failure path renders fail-closed and raises no unhandled rejection (late rejections included)", { timeout: 4_000 }, async () => {
  await withBrowser(
    // Rejects LONG after the deadline: must not surface as an unhandled rejection.
    () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error("late network failure")), 300)),
    async ({ mount, unhandled }) => {
      mount.hidden = false; // prove it is actively hidden, not just never shown
      const controller = countdown.init({ probeTimeoutMs: 80 });
      await controller.refresh();
      assert.equal(mount.hidden, true);
      assert.deepEqual(mount.children, []);
      assert.equal("signature" in mount.dataset, false);
      await sleep(500);
      controller.stop();
      assert.deepEqual(unhandled, [], "no unhandled rejection from timed-out or late-failing probes");
    },
  );
});

test("failure after a successful render clears the stale countdown (fail closed)", { timeout: 3_000 }, async () => {
  let calls = 0;
  await withBrowser(
    async () => {
      calls += 1;
      if (calls === 1) return { ok: true, json: async () => validSchedule() };
      return { ok: false, status: 503, json: async () => ({}) };
    },
    async ({ mount }) => {
      const controller = countdown.init({ probeTimeoutMs: 120 });
      await sleep(30);
      assert.equal(mount.hidden, false, "first probe renders");
      await controller.refresh();
      assert.equal(mount.hidden, true, "failing probe must hide the previously rendered countdown");
      assert.deepEqual(mount.children, []);
      controller.stop();
    },
  );
});

test("failure then success: aborted probe hides, next probe recovers and renders", { timeout: 4_000 }, async () => {
  let calls = 0;
  const signals = [];
  await withBrowser(
    (url, options) => {
      calls += 1;
      signals.push(options.signal);
      if (calls === 1) return hangUntilAborted(url, options); // init() probe: aborts at deadline
      return Promise.resolve({ ok: true, json: async () => validSchedule() });
    },
    async ({ mount, unhandled }) => {
      const controller = countdown.init({ probeTimeoutMs: 100 });
      await sleep(400); // let the first probe hit its deadline and fail
      assert.equal(calls, 1);
      assert.equal(mount.hidden, true, "failed probe leaves the countdown hidden");
      await controller.refresh(); // retry
      assert.equal(calls, 2);
      assert.ok(signals[0] && signals[0].aborted, "first probe's signal timed out");
      assert.ok(signals[1] && signals[1] !== signals[0], "retry must get a fresh signal");
      assert.equal(signals[1].aborted, false, "fresh signal must not be pre-aborted");
      assert.equal(mount.hidden, false, "retry must render the countdown");
      assert.ok(mount.children.length > 0, "retry must populate the mount");
      assert.match(mount.attributes["aria-label"], /Exam 2/);
      assert.equal(mount.dataset.signature.includes("weekday"), true);
      controller.stop();
      assert.deepEqual(unhandled, []);
    },
  );
});

test("fake timers: hanging fetch in a no-AbortController runtime fails closed at exactly the 5s default", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await withBrowser(
      () => never(),
      async ({ mount }) => {
        mount.hidden = false;
        const controller = countdown.init();
        let settled = false;
        const pending = controller.refresh().then(() => { settled = true; });
        mock.timers.tick(countdown.DEFAULT_PROBE_TIMEOUT_MS - 1);
        await flush();
        assert.equal(settled, false, "must still be pending just before the deadline");
        mock.timers.tick(1);
        await flush();
        assert.equal(settled, true, "must settle at the 5000ms deadline");
        await pending;
        assert.equal(mount.hidden, true);
        controller.stop();
      },
      { noAbort: true },
    );
  } finally {
    mock.timers.reset();
  }
});

test("fake timers: slow body is cut off at the 5s default even when headers arrived", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await withBrowser(
      async () => ({ ok: true, json: never }),
      async ({ mount }) => {
        mount.hidden = false;
        const controller = countdown.init();
        let settled = false;
        const pending = controller.refresh().then(() => { settled = true; });
        await flush();
        assert.equal(settled, false, "body still draining");
        mock.timers.tick(countdown.DEFAULT_PROBE_TIMEOUT_MS);
        await flush();
        assert.equal(settled, true);
        await pending;
        assert.equal(mount.hidden, true);
        controller.stop();
      },
    );
  } finally {
    mock.timers.reset();
  }
});

test("fake timers: probeSignal fallback (no AbortSignal.timeout) aborts at the bound", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const saved = AbortSignal.timeout;
  AbortSignal.timeout = undefined;
  try {
    const signal = countdown.probeSignal(5_000);
    assert.ok(signal, "AbortController fallback must supply a signal");
    mock.timers.tick(4_999);
    assert.equal(signal.aborted, false);
    mock.timers.tick(1);
    assert.equal(signal.aborted, true);
  } finally {
    AbortSignal.timeout = saved;
    mock.timers.reset();
  }
});

// Observes the REAL clear: wraps setTimeout/clearTimeout and tracks which
// deadline timers (matching `delay`) are still pending. The old test only
// ticked past the deadline, which is invisible when the stray timer's late
// reject() hits an already-settled promise (false negative for D4).
function trackTimers(delay) {
  const originalSet = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  const active = new Set();
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms !== delay) return originalSet(fn, ms, ...args);
    const handle = originalSet((...fired) => {
      active.delete(handle);
      return fn(...fired);
    }, ms, ...args);
    active.add(handle);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    active.delete(handle);
    return originalClear(handle);
  };
  return {
    get pending() { return active.size; },
    restore() {
      for (const handle of active) originalClear(handle);
      active.clear();
      globalThis.setTimeout = originalSet;
      globalThis.clearTimeout = originalClear;
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const jsonResponse = (value) => ({ ok: true, json: async () => value });
const scheduleLabeled = (label) => ({ ...validSchedule(), exams: [{ ...validSchedule().exams[0], label }] });

test("successful probe clears its deadline timer (no leaked timeout)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const timers = trackTimers(countdown.DEFAULT_PROBE_TIMEOUT_MS);
  try {
    await withBrowser(
      async () => ({ ok: true, json: async () => validSchedule() }),
      async ({ mount }) => {
        const controller = countdown.init();
        assert.equal(timers.pending, 1, "an in-flight probe holds exactly one deadline timer");
        await controller.refresh();
        assert.equal(mount.hidden, false);
        // D4: the success path must actually clear its deadline timer.
        assert.equal(timers.pending, 0, "success path leaked its deadline timer (clearTimeout not called)");
        // Ticking past the deadline must not hide the rendered countdown.
        mock.timers.tick(countdown.DEFAULT_PROBE_TIMEOUT_MS * 2);
        await flush();
        assert.equal(mount.hidden, false);
        controller.stop();
      },
    );
  } finally {
    timers.restore();
    mock.timers.reset();
  }
});

test("failed probe clears its deadline timer too (rejection path, no leaked timeout)", async () => {
  const timers = trackTimers(7_777);
  try {
    await withBrowser(
      async () => ({ ok: false, status: 503, json: async () => ({}) }),
      async ({ mount }) => {
        const controller = countdown.init({ probeTimeoutMs: 7_777 });
        await controller.refresh();
        assert.equal(mount.hidden, true);
        assert.equal(timers.pending, 0, "rejection path leaked its deadline timer");
        controller.stop();
      },
    );
  } finally {
    timers.restore();
  }
});

// ---------------------------------------------------------------------------
// Round 2 (seat3 D1-D3): concurrency, stop() and init() idempotence.
// ---------------------------------------------------------------------------

test("D1: overlapping refresh() calls do not accumulate probe deadline timers", { timeout: 3_000 }, async () => {
  const timers = trackTimers(7_777);
  const gate = deferred();
  try {
    await withBrowser(
      () => gate.promise,
      async ({ mount }) => {
        const controller = countdown.init({ probeTimeoutMs: 7_777 });
        assert.equal(timers.pending, 1);
        const second = controller.refresh();
        const third = controller.refresh();
        await flush();
        assert.equal(timers.pending, 1, "overlapping refreshes must not each add a deadline timer");
        gate.resolve(jsonResponse(validSchedule()));
        await Promise.all([second, third]);
        await flush();
        assert.equal(timers.pending, 0, "no timer may outlive the settled probe");
        assert.equal(mount.hidden, false);
        controller.stop();
      },
    );
  } finally {
    timers.restore();
  }
});

test("D1: a stale settlement never overwrites a newer render", { timeout: 3_000 }, async () => {
  const stale = deferred();
  let calls = 0;
  await withBrowser(
    () => {
      calls += 1;
      if (calls === 1) return stale.promise; // refresh A: pending
      return Promise.resolve(jsonResponse(scheduleLabeled("Fresh B"))); // refresh B: succeeds
    },
    async ({ mount }) => {
      const rendered = [];
      const originalSetAttribute = mount.setAttribute.bind(mount);
      mount.setAttribute = (name, value) => {
        if (name === "aria-label") rendered.push(value);
        originalSetAttribute(name, value);
      };
      const controller = countdown.init({ probeTimeoutMs: 2_000 });
      const second = controller.refresh(); // B (coalesces into A, or supersedes it)
      await flush();
      stale.resolve(jsonResponse(scheduleLabeled("Stale A"))); // A settles last
      await second;
      await flush();
      const lastFresh = rendered.findLastIndex((label) => /Fresh B/.test(label));
      const staleAfterFresh = rendered.some((label, i) => /Stale A/.test(label) && i > lastFresh && lastFresh !== -1);
      assert.equal(staleAfterFresh, false, `stale render overwrote newer one: ${JSON.stringify(rendered)}`);
      if (lastFresh !== -1) assert.match(mount.attributes["aria-label"], /Fresh B/);
      controller.stop();
    },
  );
});

test("D2: stop() invalidates an active refresh (late success must not render)", { timeout: 3_000 }, async () => {
  const gate = deferred();
  await withBrowser(
    () => gate.promise,
    async ({ mount }) => {
      const controller = countdown.init({ probeTimeoutMs: 2_000 });
      await flush();
      controller.stop();
      gate.resolve(jsonResponse(validSchedule()));
      await flush();
      assert.equal(mount.hidden, true, "countdown rendered after stop()");
      assert.deepEqual(mount.children, []);
      assert.equal("signature" in mount.dataset, false);
    },
  );
});

test("D2: stop() invalidates an active refresh (late failure must not touch the mount)", { timeout: 3_000 }, async () => {
  const gate = deferred();
  await withBrowser(
    () => gate.promise,
    async ({ mount }) => {
      const controller = countdown.init({ probeTimeoutMs: 2_000 });
      await flush();
      mount.hidden = false; // sentinel: a post-stop fail-closed render would hide it
      controller.stop();
      gate.reject(new Error("late failure"));
      await flush();
      assert.equal(mount.hidden, false, "stopped controller rendered (fail-closed) after stop()");
    },
  );
});

test("D2 guard: stop() is idempotent and leaves no interval; refresh() after stop() is a no-op", { timeout: 3_000 }, async () => {
  let fetches = 0;
  await withBrowser(
    async () => { fetches += 1; return jsonResponse(validSchedule()); },
    async ({ browser }) => {
      const controller = countdown.init({ probeTimeoutMs: 2_000 });
      await flush();
      assert.equal(browser.intervals.active.size, 1);
      controller.stop();
      assert.doesNotThrow(() => controller.stop());
      assert.equal(browser.intervals.active.size, 0);
      const before = fetches;
      await controller.refresh();
      assert.equal(fetches, before, "refresh() after stop() must not probe");
    },
  );
});

test("D3: init() twice for the same mount keeps one interval and one initial probe", { timeout: 3_000 }, async () => {
  let fetches = 0;
  await withBrowser(
    async () => { fetches += 1; return jsonResponse(validSchedule()); },
    async ({ browser }) => {
      const first = countdown.init({ probeTimeoutMs: 2_000 });
      const second = countdown.init({ probeTimeoutMs: 2_000 });
      await flush();
      assert.equal(browser.intervals.active.size, 1, "exactly one live interval per mount");
      assert.equal(fetches, 1, "exactly one initial probe per mount");
      assert.ok(second, "second init() still yields a usable controller");
      second.stop();
      first.stop();
      assert.equal(browser.intervals.active.size, 0, "stopping cleans up every interval");
    },
  );
});

test("D3 guard: init() after stop() starts a fresh live controller", { timeout: 3_000 }, async () => {
  let fetches = 0;
  await withBrowser(
    async () => { fetches += 1; return jsonResponse(validSchedule()); },
    async ({ browser }) => {
      const first = countdown.init({ probeTimeoutMs: 2_000 });
      await flush();
      first.stop();
      const second = countdown.init({ probeTimeoutMs: 2_000 });
      await flush();
      assert.equal(browser.intervals.active.size, 1);
      assert.equal(fetches, 2);
      second.stop();
      assert.equal(browser.intervals.active.size, 0);
    },
  );
});
