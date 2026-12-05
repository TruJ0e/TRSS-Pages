// Rendered-viewport check: loads the real chapter-1 page in headless Chromium
// (Playwright) at phone widths and asserts the Cram Sheet and Fullscreen Review
// openers are computed-visible and actually activatable (real click opens them).
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

const ROOT = process.cwd();
const CHAPTER_URL = "/general-psychology/chapter-1/";
const WIDTHS = [320, 360, 390, 767, 768];
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = ["playwright-core", "playwright"];
  if (process.env.PLAYWRIGHT_CORE_PATH) candidates.unshift(process.env.PLAYWRIGHT_CORE_PATH);
  try {
    const globalRoot = execSync("npm root -g", { encoding: "utf8" }).trim();
    candidates.push(path.join(globalRoot, "@playwright", "cli", "node_modules", "playwright-core"));
    candidates.push(path.join(globalRoot, "playwright-core"));
    candidates.push(path.join(globalRoot, "playwright"));
  } catch (_error) { /* npm unavailable; rely on the other candidates */ }
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (_error) { /* try next */ }
  }
  throw new Error(
    "playwright-core not found (npm i -D playwright-core, or set PLAYWRIGHT_CORE_PATH). " +
      "Rendered-viewport tests are required, not skipped.",
  );
}

function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    let file = path.join(ROOT, decodeURIComponent(url.pathname));
    if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!fs.existsSync(file)) { res.writeHead(404).end("not found"); return; }
    res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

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

async function computedState(page, id) {
  return page.evaluate((targetId) => {
    const el = document.getElementById(targetId);
    if (!el) return { exists: false };
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    // Every ancestor must be rendered too (display:none on a parent hides the child).
    let ancestorsRendered = true;
    for (let node = el.parentElement; node; node = node.parentElement) {
      const s = getComputedStyle(node);
      if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) ancestorsRendered = false;
    }
    // Mask images and content-visibility on the opener or any ancestor can hide it without touching
    // display/visibility/opacity. Anything but `none` / `visible` fails (computed values, so var()
    // fallbacks are already resolved by the engine).
    const maskedOrSkipped = [];
    for (let node = el; node; node = node.parentElement) {
      const s = getComputedStyle(node);
      const maskImage = s.maskImage || s.webkitMaskImage || "none";
      const label = node.id ? `#${node.id}` : node.tagName.toLowerCase();
      if (maskImage !== "none") maskedOrSkipped.push(`${label} mask-image:${maskImage}`);
      if (s.contentVisibility && s.contentVisibility !== "visible") maskedOrSkipped.push(`${label} content-visibility:${s.contentVisibility}`);
    }
    return {
      exists: true,
      hiddenAttr: el.hidden,
      display: style.display,
      visibility: style.visibility,
      opacity: Number(style.opacity),
      ancestorsRendered,
      maskedOrSkipped,
      width: rect.width,
      height: rect.height,
      left: rect.left,
      right: rect.right,
      viewport: window.innerWidth,
      clientRects: el.getClientRects().length,
    };
  }, id);
}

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
      test(`${width}px ${view.name}: #${opener.id} is visible and opens ${opener.opens}`, { timeout: 60_000 }, async () => {
        const context = await browser.newContext({
          viewport: { width, height: 800 },
          isMobile: width < 768,
          hasTouch: width < 768,
          deviceScaleFactor: 2,
        });
        const page = await context.newPage();
        const pageErrors = [];
        page.on("pageerror", (error) => pageErrors.push(String(error)));
        try {
          await page.goto(`${baseUrl}${CHAPTER_URL}${view.query}`, { waitUntil: "load" });
          assert.equal(await page.evaluate(() => window.innerWidth), width, "viewport width applied");
          await page.waitForSelector(`#${opener.id}`, { state: "attached" });

          const state = await computedState(page, opener.id);
          assert.ok(state.exists, `#${opener.id} must exist`);
          assert.equal(state.hiddenAttr, false, "hidden attribute must be cleared");
          assert.notEqual(state.display, "none", "computed display");
          assert.equal(state.visibility, "visible", "computed visibility");
          assert.ok(state.opacity > 0, "computed opacity");
          assert.ok(state.ancestorsRendered, "no ancestor may hide the opener");
          assert.ok(state.clientRects > 0 && state.width > 0 && state.height > 0, "opener must have a layout box");
          assert.ok(state.left >= 0 && state.right <= state.viewport + 0.5, "opener must sit inside the viewport horizontally");
          assert.deepEqual(state.maskedOrSkipped, [], "no mask-image / content-visibility on the opener or its ancestors");
          assert.ok(state.height >= 36, `opener tap target must be >= 36px tall (got ${state.height})`);
          // Width too: a rotated (edge-on) or squeezed opener can keep its height yet be untappable.
          assert.ok(state.width >= 36, `opener tap target must be >= 36 CSS px wide (got ${state.width})`);
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "page must not scroll horizontally");

          // Real, actionability-checked click (visible, enabled, receives pointer events).
          await page.click(`#${opener.id}`, { timeout: 5_000 });
          await page.waitForSelector(opener.opens, { state: "visible", timeout: 5_000 });
          if (opener.opens === "#cramView") {
            await page.waitForSelector("#cramHeading", { state: "visible", timeout: 5_000 });
          } else {
            await page.waitForSelector("#fsrView:not([hidden])", { timeout: 5_000 });
          }
          assert.deepEqual(pageErrors, [], "no uncaught page errors");
        } finally {
          await context.close();
        }
      });
    }
  }
}
