// Exam-schedule fetch probe must time out instead of hanging forever.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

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
  return {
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
      setInterval: () => 42,
      clearInterval: () => {},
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
