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

test("D1: a superseded probe resolving late must not overwrite the newer render", { timeout: 5_000 }, async () => {
  const { fetchImpl, calls } = deferredFetch();
  await withEnv(fetchImpl, async ({ mount, timers, unhandled }) => {
    const controller = countdown.init();
    assert.equal(calls.length, 1, "init starts probe A");
    const second = controller.refresh(); // probe B supersedes A
    assert.equal(calls.length, 2, "refresh starts probe B");

    calls[1].resolve(okResponse("Exam NEW"));
    await second;
    assert.equal(mount.hidden, false);
    assert.match(labelOf(mount), /Exam NEW/);

    calls[0].resolve(okResponse("Exam STALE")); // old probe answers after the newer one rendered
    await flush();
    assert.match(labelOf(mount), /Exam NEW/, "stale response must not replace the newer render");
    assert.doesNotMatch(labelOf(mount), /Exam STALE/);

    controller.stop();
    assert.equal(timers.activeTimeouts(), 0, "no deadline timer left after supersede + settle + stop");
    assert.deepEqual(unhandled, []);
  });
});

test("D1: a superseded probe failing late must not hide the newer render", { timeout: 5_000 }, async () => {
  const { fetchImpl, calls } = deferredFetch();
  await withEnv(fetchImpl, async ({ mount, timers, unhandled }) => {
    const controller = countdown.init();
    const second = controller.refresh();
    calls[1].resolve(okResponse("Exam NEW"));
    await second;
    assert.equal(mount.hidden, false);

    calls[0].reject(new Error("old probe network failure"));
    await flush();
    assert.equal(mount.hidden, false, "stale failure must not fail-close the newer render");
    assert.match(labelOf(mount), /Exam NEW/);

    controller.stop();
    assert.equal(timers.activeTimeouts(), 0);
    assert.deepEqual(unhandled, []);
  });
});

test("D1: only the latest of three overlapping probes may render, in any settle order", { timeout: 5_000 }, async () => {
  const { fetchImpl, calls } = deferredFetch();
  await withEnv(fetchImpl, async ({ mount, timers }) => {
    const controller = countdown.init(); // probe 0
    controller.refresh(); // probe 1
    const last = controller.refresh(); // probe 2
    assert.equal(calls.length, 3);

    calls[1].resolve(okResponse("Exam MID"));
    await flush();
    assert.equal(mount.hidden, true, "superseded probe must not render at all");
    calls[2].resolve(okResponse("Exam LAST"));
    await last;
    calls[0].resolve(okResponse("Exam FIRST"));
    await flush();
    assert.match(labelOf(mount), /Exam LAST/);

    controller.stop();
    assert.equal(timers.activeTimeouts(), 0);
  });
});

test("D1: superseding a probe aborts its signal and clears its deadline timer", { timeout: 5_000 }, async () => {
  const { fetchImpl, calls } = deferredFetch();
  await withEnv(fetchImpl, async ({ timers }) => {
    const controller = countdown.init();
    assert.equal(timers.activeTimeouts(), 1, "one live deadline timer for probe A");
    controller.refresh();
    assert.equal(timers.activeTimeouts(), 1, "A's timer cleared on supersede; only B's remains");
    assert.equal(calls[0].signal.aborted, true, "superseded probe's network is aborted");
    assert.equal(calls[1].signal.aborted, false);
    controller.stop();
    assert.equal(timers.activeTimeouts(), 0);
  });
});

// --- D2: stop() during a pending fetch -------------------------------------

test("D1: an abort listener that re-enters refresh() during supersede must not leak the nested probe", { timeout: 5_000 }, async () => {
  const signals = [];
  let outstanding = 0;
  let controller;
  let reenter = true;
  const fetchImpl = (_url, options = {}) => {
    const { signal } = options;
    signals.push(signal);
    outstanding += 1;
    const index = signals.length;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        outstanding -= 1;
        reject(abortError());
        // Only the first fetch's abort re-enters refresh(), synchronously.
        if (index === 1 && reenter) {
          reenter = false;
          controller.refresh();
        }
      }, { once: true });
    });
  };
  await withEnv(fetchImpl, async ({ browser, timers, unhandled }) => {
    controller = countdown.init();
    assert.equal(signals.length, 1, "init starts 1 fetch");
    assert.equal(timers.activeTimeouts(), 1, "init holds 1 deadline timer");

    controller.refresh(); // cancels probe 1 -> abort listener -> nested refresh()
    await flush();
    controller.stop();
    await flush();

    assert.ok(signals.length >= 2, "nested refresh must have started a fetch");
    assert.equal(outstanding, 0, "no fetch left outstanding after stop()");
    assert.equal(timers.activeTimeouts(), 0, "no deadline timer left after stop()");
    assert.equal(browser.activeListeners(), 0, "no lifecycle listeners left after stop()");
    assert.equal(browser.activeIntervals(), 0, "no interval left after stop()");
    signals.forEach((signal, i) => {
      assert.equal(signal.aborted, true, `signal ${i + 1} of ${signals.length} must be aborted`);
    });
    assert.deepEqual(unhandled, []);
  });
});

test("D1: an abort listener that calls stop() during supersede leaves no fetch or timer", { timeout: 5_000 }, async () => {
  const signals = [];
  let controller;
  const fetchImpl = (_url, options = {}) => {
    signals.push(options.signal);
    const first = signals.length === 1;
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => {
        reject(abortError());
        if (first) controller.stop();
      }, { once: true });
    });
  };
  await withEnv(fetchImpl, async ({ browser, timers, unhandled }) => {
    controller = countdown.init();
    await controller.refresh(); // abort listener stops the controller mid-supersede
    await flush();
    assert.equal(signals.length, 1, "refresh after a re-entrant stop() must not start another fetch");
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

  test(`D4 [${mode}]: stop() and supersede during a pending probe return timers to baseline`, { timeout: 5_000 }, async () => {
    const { fetchImpl } = deferredFetch();
    await withEnv(fetchImpl, async ({ browser, timers }) => {
      const baseline = timers.activeTimeouts();
      const controller = countdown.init();
      controller.refresh();
      controller.refresh();
      assert.equal(timers.activeTimeouts(), baseline + 1, "only the newest probe holds a timer");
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
// probe has been published as the active one. The supersede design must still
// leave exactly one live probe once the stack unwinds.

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

test("E1: focus fired synchronously inside the first fetch leaves exactly one live probe", { timeout: 5_000 }, async () => {
  let browserRef;
  const { fetchImpl, calls } = reentrantFetch((n) => {
    if (n === 1) browserRef.fire("focus"); // refresh() re-enters before probe 1 is published
  });
  await withEnv(fetchImpl, async ({ mount, browser, timers, unhandled }) => {
    browserRef = browser;
    const controller = countdown.init();
    await flush();
    assert.equal(calls.length, 2, "init fetch + the re-entrant focus refresh");
    assert.equal(liveCalls(calls).length, 1, "exactly one probe still active after reentrancy settles");
    assert.equal(liveCalls(calls)[0], calls[1], "the newest probe is the survivor");
    assert.equal(calls[0].signal.aborted, true, "superseded probe is aborted");
    assert.ok(timers.activeTimeouts() <= 1, `pending deadline timers must be <= 1, got ${timers.activeTimeouts()}`);

    calls[0].resolve(okResponse("Exam STALE")); // stale settlement must never render
    await flush();
    assert.equal(mount.hidden, true, "stale settlement must not render");
    calls[1].resolve(okResponse("Exam LATEST"));
    await flush();
    assert.match(labelOf(mount), /Exam LATEST/);
    assert.doesNotMatch(labelOf(mount), /Exam STALE/);
    assert.equal(timers.activeTimeouts(), 0, "no deadline timer left once the live probe settles");

    controller.stop();
    assert.equal(browser.activeIntervals(), 0);
    assert.equal(browser.activeListeners(), 0);
    assert.equal(timers.activeTimeouts(), 0);
    assert.deepEqual(unhandled, []);
  });
});

test("E1: refresh() called synchronously inside a refresh's fetch leaves one live probe and no stale render", { timeout: 5_000 }, async () => {
  let controller;
  let armed = false;
  const { fetchImpl, calls } = reentrantFetch(() => {
    if (!armed) return;
    armed = false; // only the first armed fetch re-enters
    controller.refresh();
  });
  await withEnv(fetchImpl, async ({ mount, browser, timers, unhandled }) => {
    controller = countdown.init();
    assert.equal(calls.length, 1);
    armed = true;
    controller.refresh(); // fetch #2 synchronously calls refresh() -> fetch #3
    await flush();
    assert.equal(calls.length, 3, "outer refresh + nested refresh");
    assert.equal(liveCalls(calls).length, 1, "exactly one active probe after reentrancy settles");
    assert.equal(liveCalls(calls)[0], calls[2]);
    assert.equal(timers.activeTimeouts(), 1, "exactly one pending deadline timer, no accumulation");

    calls[2].resolve(okResponse("Exam NESTED"));
    await flush();
    assert.match(labelOf(mount), /Exam NESTED/);
    calls[1].resolve(okResponse("Exam OUTER STALE")); // outer (superseded) probe answers last
    calls[0].resolve(okResponse("Exam FIRST STALE"));
    await flush();
    assert.match(labelOf(mount), /Exam NESTED/, "stale settlement never renders");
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
    armed = true;
    await controller.refresh();
    await flush();
    assert.equal(calls.length, 2, "init fetch + the refresh whose fetch stopped the controller");
    assert.equal(liveCalls(calls).length, 0, "no probe may stay live after stop()");
    assert.equal(timers.activeTimeouts(), 0, "no deadline timer after stop()");
    assert.equal(browser.activeListeners(), 0);
    assert.equal(browser.activeIntervals(), 0);

    calls.forEach((call) => call.resolve(okResponse("Exam AFTER STOP")));
    await flush();
    assert.equal(mount.hidden, true, "stopped controller must not render");
    await controller.refresh();
    assert.equal(calls.length, 2, "refresh() after stop() starts no new probe");
    assert.equal(timers.activeTimeouts(), 0);
    assert.deepEqual(unhandled, []);
  });
});