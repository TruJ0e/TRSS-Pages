// Rendered-viewport check: loads the real chapter-1 page in headless Chromium
// (Playwright) at phone widths and asserts the Cram Sheet and Fullscreen Review
// openers pass the rendered guard (lib/rendered-guard.mjs: computed visibility, effective opacity,
// bounded displacement / container reachability, filters, transforms, masks, content-visibility) and
// are actually activatable (real click opens them).
import assert from "node:assert/strict";
import test from "node:test";

import { CHAPTER_URL, loadPlaywright, startServer } from "./lib/browser-harness.mjs";
import { collectState, renderedViolations } from "./lib/rendered-guard.mjs";

const WIDTHS = [320, 360, 390, 767, 768];

const VIEWS = [
  {
    name: "landing",
    query: "",
    openers: [
      { id: "cramOpenBtn", opens: "#cramView" },
      { id: "fsrOpenBtn", opens: "#fsrView" },
    ],
  },
  {
    name: "study (flashcards)",
    query: "?mode=flashcards",
    openers: [
      { id: "cramOpenStudyBtn", opens: "#cramView" },
      { id: "fsrOpenStudyBtn", opens: "#fsrView" },
    ],
  },
];

let playwright;
let browser;
let server;
let baseUrl;

test.before(async () => {
  playwright = loadPlaywright();
  server = await startServer();
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await playwright.chromium.launch({ headless: true });
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

for (const width of WIDTHS) {
  for (const view of VIEWS) {
    for (const opener of view.openers) {
      test(`${width}px ${view.name}: #${opener.id} is visible and opens ${opener.opens}`, { timeout: 180_000 }, async () => {
        const context = await browser.newContext({
          viewport: { width, height: 800 },
          isMobile: width < 768,
          hasTouch: width < 768,
          deviceScaleFactor: 2,
        });
        const page = await context.newPage();
        page.setDefaultTimeout(120_000); // cold Chromium start can be slow on shared machines
        const pageErrors = [];
        page.on("pageerror", (error) => pageErrors.push(String(error)));
        try {
          await page.goto(`${baseUrl}${CHAPTER_URL}${view.query}`, { waitUntil: "load" });
          assert.equal(await page.evaluate(() => window.innerWidth), width, "viewport width applied");
          await page.waitForSelector(`#${opener.id}`, { state: "attached" });

          const state = await collectState(page, opener.id);
          assert.ok(state.exists, `#${opener.id} must exist`);
          assert.deepEqual(renderedViolations(state), [], `#${opener.id} must satisfy the rendered guard`);
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "page must not scroll horizontally");

          // Real, actionability-checked click (visible, enabled, receives pointer events).
          await page.click(`#${opener.id}`, { timeout: 20_000 });
          await page.waitForSelector(opener.opens, { state: "visible", timeout: 20_000 });
          if (opener.opens === "#cramView") {
            await page.waitForSelector("#cramHeading", { state: "visible", timeout: 20_000 });
          } else {
            await page.waitForSelector("#fsrView:not([hidden])", { timeout: 20_000 });
          }
          assert.deepEqual(pageErrors, [], "no uncaught page errors");
        } finally {
          await context.close();
        }
      });
    }
  }
}
