// Exam countdown lifecycle: concurrent refresh ordering, stop() during a pending
// probe, idempotent init(), and timer hygiene (PR #6 fix-forward 2).
//
// Every test runs inside a timer ledger that records each setTimeout and
// window.setInterval still alive, so a leaked deadline timer or interval is a
// hard test failure rather than something only a live probe can notice.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const countdown = require("../general-psychology/chapter-1/exam-countdown.js");

// Captured before any ledger wraps the globals.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const flush = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const sleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });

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

function scheduleFor(label) {
  const date = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
  return { timeZone: "UTC", calendar: null, exams: [{ id: label, label, date }] };
}
const okResponse = (label) => ({ ok: true, json: async () => scheduleFor(label) });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// fetch whose every call stays pending until the test settles it explicitly.
function deferredFetch() {
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    const d = deferred();
    calls.push({ url, signal: options.signal, ...d });
    return d.promise;
  };
  return { fetchImpl, calls };
}

function installBrowser(mount) {
  const documentListeners = [];
  const windowListeners = [];
  const intervals = new Set();
  let nextInterval = 1;
  const remove = (list, name, handler) => {
    const index = list.findIndex((entry) => entry.name === name && entry.handler === handler);
    if (index >= 0) list.splice(index, 1);
  };
  globalThis.document = {
    hidden: false,
    getElementById: (id) => (id === "examCountdown" ? mount : null),
    createElement: () => new FakeElement(),
    addEventListener: (name, handler) => documentListeners.push({ name, handler }),
    removeEventListener: (name, handler) => remove(documentListeners, name, handler),
  };
  globalThis.window = {
    addEventListener: (name, handler) => windowListeners.push({ name, handler }),
    removeEventListener: (name, handler) => remove(windowListeners, name, handler),
    setInterval: () => {
      const id = nextInterval++;
      intervals.add(id);
      return id;
    },
    clearInterval: (id) => intervals.delete(id),
  };
  return {
    activeIntervals: () => intervals.size,
    activeListeners: () => documentListeners.length + windowListeners.length,
    // Synchronously dispatch a window event (e.g. "focus") to the live listeners.
    fire: (name) => {
      for (const entry of [...windowListeners]) if (entry.name === name) entry.handler({ type: name });
    },
  };
}

function installTimerLedger() {
  const active = new Set();
  globalThis.setTimeout = (fn, ms, ...args) => {
    const handle = realSetTimeout((...a) => { active.delete(handle); return fn(...a); }, ms, ...args);
    active.add(handle);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    active.delete(handle);
    return realClearTimeout(handle);
  };
  return { activeTimeouts: () => active.size };
}

async function withEnv(fetchImpl, body, { noAbortSignalTimeout = false } = {}) {
  const mount = new FakeElement();
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    signalTimeout: AbortSignal.timeout,
  };
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const browser = installBrowser(mount);
  const timers = installTimerLedger();
  globalThis.fetch = fetchImpl;
  if (noAbortSignalTimeout) AbortSignal.timeout = undefined;
  let watchdog;
  try {
    await Promise.race([
      body({ mount, browser, timers, unhandled }),
      new Promise((_resolve, reject) => {
        watchdog = realSetTimeout(() => reject(new Error("test hung")), 3_000);
      }),
    ]);
  } finally {
    realClearTimeout(watchdog);
    process.off("unhandledRejection", onUnhandled);
    globalThis.document = saved.document;
    globalThis.window = saved.window;
    globalThis.fetch = saved.fetch;
    globalThis.setTimeout = saved.setTimeout;
    globalThis.clearTimeout = saved.clearTimeout;
    AbortSignal.timeout = saved.signalTimeout;
  }
}

const labelOf = (mount) => mount.attributes["aria-label"] || "";

// --- D1: concurrent refresh -------------------------------------------------

test("D1: concurrent refresh calls coalesce onto exactly one fetch and one shared promise", { timeout: 5_000 }, async () => {
  const { fetchImpl, calls } = deferredFetch();
  await withEnv(fetchImpl, async ({ mount, timers, unhandled }) => {
    const controller = countdown.init();
    assert.equal(calls.length, 1, "init starts the one probe");
    const second = controller.refresh();
    const third = controller.refresh();
    assert.equal(calls.length, 1, "refresh while a probe is in flight must not fetch again");
    assert.equal(second, third, "concurrent callers share the same in-flight promise");
    assert.equal(calls[0].signal.aborted, false, "the in-flight probe is not cancelled or restarted");
    assert.equal(timers.activeTimeouts(), 1, "one deadline timer, not one per call");

    let settled = false;
    second.then(() => { settled = true; });
    await flush();
    assert.equal(settled, false, "shared promise stays pending until the single fetch settles");

    calls[0].resolve(okResponse("Exam SHARED"));
    await Promise.all([second, third]);
    assert.equal(mount.hidden, false);
    assert.match(labelOf(mount), /Exam SHARED/);
    assert.equal(calls.length, 1, "still exactly one fetch for all callers");
    assert.equal(timers.activeTimeouts(), 0);

    controller.stop();
    assert.deepEqual(unhandled, []);
  });
});

test("D1: two refresh() calls made while idle share one fetch and the same promise", { timeout: 5_000 }, async () => {
  const { fetchImpl, calls } = deferredFetch();
  await withEnv(fetchImpl, async ({ mount, unhandled }) => {
    const controller = countdown.init();
    calls[0].resolve(okResponse("Exam FIRST"));
    await flush();
    assert.equal(calls.length, 1);
    assert.match(labelOf(mount), /Exam FIRST/);

    const a = controller.refresh();
    const b = controller.refresh();
    assert.equal(calls.length, 2, "idle refresh starts exactly one new fetch");
    assert.equal(a, b, "second call returns the same promise");
    calls[1].resolve(okResponse("Exam SECOND"));
    await Promise.all([a, b]);
    assert.match(labelOf(mount), /Exam SECOND/);

    const c = controller.refresh(); // previous probe settled: a new one may start
    assert.equal(calls.length, 3, "after settlement the next refresh fetches again");
    assert.notEqual(c, a);
    calls[2].resolve(okResponse("Exam THIRD"));
    await c;
    assert.match(labelOf(mount), /Exam THIRD/);
    controller.stop();
    assert.deepEqual(unhandled, []);
  });
});

test("D1: a coalesced failing probe fails closed once for every caller and then retries", { timeout: 5_000 }, async () => {
  const { fetchImpl, calls } = deferredFetch();
  await withEnv(fetchImpl, async ({ mount, timers, unhandled }) => {
    const controller = countdown.init();
    mount.hidden = false; // a failure render flips this back
    const a = controller.refresh();
    const b = controller.refresh();
    assert.equal(a, b);
    assert.equal(calls.length, 1);

    calls[0].reject(new Error("network failure"));
    await Promise.all([a, b]);
    assert.equal(mount.hidden, true, "failure hides the countdown");
    assert.equal(timers.activeTimeouts(), 0);

    const retry = controller.refresh();
    assert.equal(calls.length, 2, "a failed probe does not wedge refresh(); the next call retries");
    calls[1].resolve(okResponse("Exam RETRY"));
    await retry;
    assert.match(labelOf(mount), /Exam RETRY/);
    controller.stop();
    assert.equal(timers.activeTimeouts(), 0);
    assert.deepEqual(unhandled, []);
  });
});

test("D1: focus, visibility and interval triggers during a probe do not restart it", { timeout: 5_000 }, async () => {
  const { fetchImpl, calls } = deferredFetch();
  await withEnv(fetchImpl, async ({ mount, browser, timers }) => {
    const controller = countdown.init();
    browser.fire("focus");
    browser.fire("focus");
    assert.equal(calls.length, 1, "focus during an in-flight probe coalesces");
    assert.equal(calls[0].signal.aborted, false);
    assert.equal(timers.activeTimeouts(), 1);
    calls[0].resolve(okResponse("Exam ONCE"));
    await flush();
    assert.match(labelOf(mount), /Exam ONCE/);
    controller.stop();
    assert.equal(timers.activeTimeouts(), 0);
  });
});

test("D1: a hung probe is bounded by its deadline and a later refresh then starts a fresh one", { timeout: 5_000 }, async () => {
  const calls = [];
  const fetchImpl = (_url, options = {}) => {
    const d = deferred();
    calls.push({ signal: options.signal, ...d });
    options.signal?.addEventListener("abort", () => d.reject(abortError()), { once: true });
    return d.promise;
  };
  await withEnv(fetchImpl, async ({ mount, timers, unhandled }) => {
    const controller = countdown.init({ probeTimeoutMs: 40 });
    const shared = controller.refresh();
    assert.equal(calls.length, 1);
    await shared; // deadline fires, probe fails closed, in-flight slot is released
    assert.equal(mount.hidden, true);
    assert.equal(timers.activeTimeouts(), 0);
    const next = controller.refresh();
    assert.equal(calls.length, 2, "timed-out probe must not coalesce later calls forever");
    assert.notEqual(next, shared);
    calls[1].resolve(okResponse("Exam AFTER TIMEOUT"));
    await next;
    assert.match(labelOf(mount), /Exam AFTER TIMEOUT/);
    controller.stop();
    assert.deepEqual(unhandled, []);
  });
});

// --- D2: stop() during a pending fetch -------------------------------------

test("D2: an abort listener that re-enters refresh() during stop() starts nothing and leaks nothing", { timeout: 5_000 }, async () => {
  const signals = [];
  let outstanding = 0;
  let controller;
  const fetchImpl = (_url, options = {}) => {
    const { signal } = options;
    signals.push(signal);
    outstanding += 1;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        outstanding -= 1;
        reject(abortError());
        controller.refresh(); // synchronous re-entry while stop() is cancelling
      }, { once: true });
    });
  };
  await withEnv(fetchImpl, async ({ browser, timers, unhandled }) => {
    controller = countdown.init();
    assert.equal(signals.length, 1, "init starts 1 fetch");
    assert.equal(timers.activeTimeouts(), 1, "init holds 1 deadline timer");

    controller.stop();
    await flush();

    assert.equal(signals.length, 1, "re-entrant refresh after stop() must not start a fetch");
    assert.equal(outstanding, 0, "no fetch left outstanding after stop()");
    assert.equal(timers.activeTimeouts(), 0, "no deadline timer left after stop()");
    assert.equal(browser.activeListeners(), 0, "no lifecycle listeners left after stop()");
    assert.equal(browser.activeIntervals(), 0, "no interval left after stop()");
    assert.equal(signals[0].aborted, true);
    assert.deepEqual(unhandled, []);
  });
});

test("D2: an abort listener that calls stop() again during stop() is harmless and idempotent", { timeout: 5_000 }, async () => {
  const signals = [];
  let controller;
  const fetchImpl = (_url, options = {}) => {
    signals.push(options.signal);
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => {
        reject(abortError());
        controller.stop();
      }, { once: true });
    });
  };
  await withEnv(fetchImpl, async ({ browser, timers, unhandled }) => {
    controller = countdown.init();
    const pending = controller.refresh(); // coalesces onto the init probe
    controller.stop();
    await pending; // the shared promise must still settle after stop()
    await flush();
    assert.equal(signals.length, 1);
    assert.equal(timers.activeTimeouts(), 0);
    assert.equal(browser.activeListeners(), 0);
    assert.equal(browser.activeIntervals(), 0);
    assert.deepEqual(unhandled, []);
  });
});

test("D2: a fetch that succeeds after stop() must not render", { timeout: 5_000 }, async () => {
  const { fetchImpl, calls } = deferredFetch();
  await withEnv(fetchImpl, async ({ mount, timers, unhandled }) => {
    const controller = countdown.init();
    assert.equal(calls.length, 1);
    controller.stop();
    calls[0].resolve(okResponse("Exam AFTER STOP"));
    await flush();
    assert.equal(mount.hidden, true, "stopped controller must not render a late success");
    assert.deepEqual(mount.children, []);
    assert.equal(timers.activeTimeouts(), 0, "stop() clears the in-flight probe's deadline timer");
    assert.deepEqual(unhandled, []);
  });
});

test("D2: stop() aborts the in-flight probe and a late failure stays silent", { timeout: 5_000 }, async () => {
  const { fetchImpl, calls } = deferredFetch();
  await withEnv(fetchImpl, async ({ mount, timers, unhandled }) => {
    const controller = countdown.init();
    mount.hidden = false; // a failure render would flip this
    controller.stop();
    assert.equal(calls[0].signal.aborted, true);
    calls[0].reject(abortError());
    await flush();
    assert.equal(mount.hidden, false, "stopped controller must not touch the mount on late failure");
    assert.equal(timers.activeTimeouts(), 0);
    assert.deepEqual(unhandled, []);
  });
});

test("D2: refresh() after stop() is a no-op (no fetch, no timer)", { timeout: 5_000 }, async () => {
  const { fetchImpl, calls } = deferredFetch();
  await withEnv(fetchImpl, async ({ timers }) => {
    const controller = countdown.init();
    controller.stop();
    await controller.refresh();
    assert.equal(calls.length, 1);
    assert.equal(timers.activeTimeouts(), 0);
  });
});

// --- D3: duplicate init() ---------------------------------------------------

test("D3: init() twice on the same mount is idempotent (1 fetch, 1 interval, 1 listener set)", { timeout: 5_000 }, async () => {
  const { fetchImpl, calls } = deferredFetch();
  await withEnv(fetchImpl, async ({ browser, timers }) => {
    const first = countdown.init();
    const second = countdown.init();
    assert.equal(second, first, "second init returns the live controller");
    assert.equal(calls.length, 1, "exactly one fetch");
    assert.equal(browser.activeIntervals(), 1, "exactly one interval");
    assert.equal(browser.activeListeners(), 2, "visibilitychange + focus registered once");
    assert.equal(timers.activeTimeouts(), 1, "one probe deadline timer");

    first.stop();
    assert.equal(browser.activeIntervals(), 0);
    assert.equal(browser.activeListeners(), 0);
    assert.equal(timers.activeTimeouts(), 0);
  });
});

test("D3: init() after stop() starts a fresh controller", { timeout: 5_000 }, async () => {
  const { fetchImpl, calls } = deferredFetch();
  await withEnv(fetchImpl, async ({ browser, timers }) => {
    const first = countdown.init();
    first.stop();
    const second = countdown.init();
    assert.notEqual(second, first);
    assert.equal(calls.length, 2);
    assert.equal(browser.activeIntervals(), 1);
    second.stop();
    assert.equal(browser.activeIntervals(), 0);
    assert.equal(timers.activeTimeouts(), 0);
  });
});

// --- D4: timer counts return to baseline -----------------------------------

for (const [mode, options] of [
  ["AbortSignal.timeout available", {}],
  ["AbortSignal.timeout missing (AbortController fallback)", { noAbortSignalTimeout: true }],
]) {
  test(`D4 [${mode}]: successful probe leaves zero timers and zero intervals after stop`, { timeout: 5_000 }, async () => {
    await withEnv(async () => okResponse("Exam OK"), async ({ mount, browser, timers }) => {
      const controller = countdown.init();
      await controller.refresh();
      assert.equal(mount.hidden, false);
      await flush();
      assert.equal(timers.activeTimeouts(), 0, "success must clear the probe deadline timer(s)");
      assert.equal(browser.activeIntervals(), 1, "only the refresh interval remains while running");
      controller.stop();
      assert.equal(browser.activeIntervals(), 0);
      assert.equal(timers.activeTimeouts(), 0);
    }, options);
  });

  test(`D4 [${mode}]: failed and timed-out probes leave zero timers`, { timeout: 5_000 }, async () => {
    let calls = 0;
    await withEnv(
      (url, fetchOptions = {}) => {
        calls += 1;
        if (calls === 1) return Promise.resolve({ ok: false, status: 503, json: async () => ({}) });
        return new Promise((_resolve, reject) => {
          fetchOptions.signal?.addEventListener("abort", () => reject(abortError()), { once: true });
        });
      },
      async ({ mount, browser, timers }) => {
        const controller = countdown.init({ probeTimeoutMs: 60 });
        await flush();
        assert.equal(mount.hidden, true);
        assert.equal(timers.activeTimeouts(), 0, "HTTP failure clears the deadline timer");
        await controller.refresh(); // hangs until the 60ms deadline
        assert.equal(mount.hidden, true);
        assert.equal(timers.activeTimeouts(), 0, "timed-out probe leaves no timer behind");
        await sleep(100);
        assert.equal(timers.activeTimeouts(), 0);
        controller.stop();
        assert.equal(browser.activeIntervals(), 0);
      },
      options,
    );
  });

  test(`D4 [${mode}]: stop() during a pending coalesced probe returns timers to baseline`, { timeout: 5_000 }, async () => {
    const { fetchImpl } = deferredFetch();
    await withEnv(fetchImpl, async ({ browser, timers }) => {
      const baseline = timers.activeTimeouts();
      const controller = countdown.init();
      controller.refresh();
      controller.refresh();
      assert.equal(timers.activeTimeouts(), baseline + 1, "coalesced calls share one probe timer");
      controller.stop();
      assert.equal(timers.activeTimeouts(), baseline);
      assert.equal(browser.activeIntervals(), 0);
    }, options);
  });
}

// --- E1: synchronous reentrancy from inside fetch() --------------------------
//
// A fetch implementation (or anything it triggers: a focus handler, a service
// worker shim, a test double) may call refresh()/stop() *synchronously* while
// the very first fetch() of a probe is still on the stack, i.e. before the
// probe has been published as the active one. The in-flight promise is
// published before fetch runs, so re-entrant refresh() coalesces and stop()
// is still honored.

// fetch whose calls stay pending until settled, reject on abort like real
// fetch, and run `hook(callNumber)` synchronously on entry.
function reentrantFetch(hook) {
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    const d = deferred();
    const call = { url, signal: options.signal, ...d };
    calls.push(call);
    options.signal?.addEventListener("abort", () => d.reject(abortError()), { once: true });
    hook(calls.length, call);
    return d.promise;
  };
  return { fetchImpl, calls };
}

const liveCalls = (calls) => calls.filter((call) => !call.signal.aborted);

test("E1: focus fired synchronously inside the first fetch coalesces onto that probe", { timeout: 5_000 }, async () => {
  let browserRef;
  const { fetchImpl, calls } = reentrantFetch((n) => {
    if (n === 1) browserRef.fire("focus"); // refresh() re-enters before probe 1 returns
  });
  await withEnv(fetchImpl, async ({ mount, browser, timers, unhandled }) => {
    browserRef = browser;
    const controller = countdown.init();
    await flush();
    assert.equal(calls.length, 1, "re-entrant focus refresh must coalesce, not start a second fetch");
    assert.equal(liveCalls(calls).length, 1, "the one probe is still live (not aborted)");
    assert.equal(timers.activeTimeouts(), 1, "exactly one pending deadline timer");

    calls[0].resolve(okResponse("Exam ONLY"));
    await flush();
    assert.match(labelOf(mount), /Exam ONLY/);
    assert.equal(timers.activeTimeouts(), 0, "no deadline timer left once the probe settles");

    controller.stop();
    assert.equal(browser.activeIntervals(), 0);
    assert.equal(browser.activeListeners(), 0);
    assert.equal(timers.activeTimeouts(), 0);
    assert.deepEqual(unhandled, []);
  });
});

test("E1: refresh() called synchronously inside a refresh's fetch coalesces onto the outer probe", { timeout: 5_000 }, async () => {
  let controller;
  let armed = false;
  let nested;
  const { fetchImpl, calls } = reentrantFetch(() => {
    if (!armed) return;
    armed = false; // only the first armed fetch re-enters
    nested = controller.refresh();
  });
  await withEnv(fetchImpl, async ({ mount, browser, timers, unhandled }) => {
    controller = countdown.init();
    calls[0].resolve(okResponse("Exam FIRST"));
    await flush();
    assert.equal(calls.length, 1);
    armed = true;
    const outer = controller.refresh(); // fetch #2 synchronously calls refresh()
    assert.equal(calls.length, 2, "outer refresh fetches once; the nested call must not fetch");
    assert.equal(nested, outer, "nested call returns the outer in-flight promise");
    assert.equal(calls[1].signal.aborted, false);
    assert.equal(timers.activeTimeouts(), 1, "exactly one pending deadline timer, no accumulation");

    calls[1].resolve(okResponse("Exam NESTED"));
    await outer;
    assert.match(labelOf(mount), /Exam NESTED/);
    assert.equal(timers.activeTimeouts(), 0);

    controller.stop();
    assert.equal(browser.activeIntervals(), 0);
    assert.equal(timers.activeTimeouts(), 0);
    assert.deepEqual(unhandled, []);
  });
});

test("E1: stop() called synchronously inside fetch is honored (no render, no live probe, no new probe)", { timeout: 5_000 }, async () => {
  let controller;
  let armed = false;
  const { fetchImpl, calls } = reentrantFetch(() => {
    if (!armed) return;
    armed = false;
    controller.stop(); // before the probe is published
  });
  await withEnv(fetchImpl, async ({ mount, browser, timers, unhandled }) => {
    controller = countdown.init();
    calls[0].resolve(okResponse("Exam FIRST"));
    await flush();
    armed = true;
    await controller.refresh();
    await flush();
    assert.equal(calls.length, 2, "init fetch + the refresh whose fetch stopped the controller");
    assert.equal(calls[1].signal.aborted, true, "the probe started during stop() is cancelled");
    assert.equal(timers.activeTimeouts(), 0, "no deadline timer after stop()");
    assert.equal(browser.activeListeners(), 0);
    assert.equal(browser.activeIntervals(), 0);

    calls[1].resolve(okResponse("Exam AFTER STOP"));
    await flush();
    assert.doesNotMatch(labelOf(mount), /AFTER STOP/, "stopped controller must not render");
    await controller.refresh();
    assert.equal(calls.length, 2, "refresh() after stop() starts no new probe");
    assert.equal(timers.activeTimeouts(), 0);
    assert.deepEqual(unhandled, []);
  });
});

