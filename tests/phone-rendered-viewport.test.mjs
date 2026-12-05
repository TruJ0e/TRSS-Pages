// Rendered-viewport check: loads the real chapter-1 page in headless Chromium
// (Playwright) at phone widths and asserts the Cram Sheet and Fullscreen Review
// openers are computed-visible and actually activatable (real click opens them).
//
// ff8 (seat3 FF7 FAIL): the checks live in checkOpener() so the same code path judges the shipped page and the
// browser mutation probes at the bottom of this file (inject a hiding CSS mutation, expect checkOpener to reject;
// inject an ordinary/benign mutation, expect it to pass).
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

// Visibility policy thresholds (kept in step with the static guard in phone-reachability.test.mjs):
//  * OPACITY_FLOOR: the static guard accepts opacity >= 1 only (every value < 1 on an opener rule is a violation).
//    Computed opacity is a float that can carry rounding/animation-settle noise, so the rendered layer rejects any
//    node (the opener or any ancestor) whose computed opacity is below 0.99, and rejects an effective (product)
//    opacity below 0.99. 0.001 / 0.01 / 0.5 all fail; only visually-opaque (>= 0.99) chains pass. The old
//    "exactly 0" test let opacity:0.001 through, which is invisible to layout and pointer actionability.
//  * MAX_DISPLACEMENT_PX: the static guard bounds translate/matrix offsets to 100px. The rendered layer measures how
//    far the opener's painted centre sits from where layout put it (offsetLeft/offsetTop chain, which ignores
//    transforms) and rejects more than 100px on either axis. Ordinary document scrolling does not change this
//    number (it is a layout-vs-painted delta, not a viewport coordinate), so a long page is fine while a
//    translateY(10000px) opener is not.
//  * DET_EPSILON: |det| of the computed 4x4 transform of the opener and each ancestor must exceed this; a
//    non-invertible transform (including a matrix3d whose 2x2 part is fine) suppresses rendering.
const OPACITY_FLOOR = 0.99;
const MAX_DISPLACEMENT_PX = 100;
const DET_EPSILON = 1e-9;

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
  return page.evaluate(({ targetId, opacityFloor, detEpsilon }) => {
    const el = document.getElementById(targetId);
    if (!el) return { exists: false };
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const labelOf = (node) => (node.id ? `#${node.id}` : node.className && typeof node.className === "string" ? `${node.tagName.toLowerCase()}.${node.className.trim().split(/\s+/)[0]}` : node.tagName.toLowerCase());
    // 4x4 determinant of a DOMMatrix (float, computed values).
    const det4 = (m) => {
      const a = [
        [m.m11, m.m12, m.m13, m.m14],
        [m.m21, m.m22, m.m23, m.m24],
        [m.m31, m.m32, m.m33, m.m34],
        [m.m41, m.m42, m.m43, m.m44],
      ];
      const det3 = (r, c) => {
        const rows = [0, 1, 2, 3].filter((i) => i !== r);
        const cols = [0, 1, 2, 3].filter((i) => i !== c);
        const s = rows.map((i) => cols.map((j) => a[i][j]));
        return s[0][0] * (s[1][1] * s[2][2] - s[1][2] * s[2][1]) - s[0][1] * (s[1][0] * s[2][2] - s[1][2] * s[2][0]) + s[0][2] * (s[1][0] * s[2][1] - s[1][1] * s[2][0]);
      };
      return [0, 1, 2, 3].reduce((sum, c) => sum + (c % 2 ? -1 : 1) * a[0][c] * det3(0, c), 0);
    };

    // Every ancestor must be rendered too (display:none / visibility:hidden on a parent hides the child).
    let ancestorsRendered = true;
    // Opacity chain: the opener and every ancestor, each and in product, must be visually opaque (>= opacityFloor).
    let effectiveOpacity = 1;
    const opacityIssues = [];
    // Mask images, content-visibility, URL/opacity filters and non-invertible transforms on the opener or any
    // ancestor can hide it without touching display/visibility/layout.
    const maskedOrSkipped = [];
    const filterIssues = [];
    const transformIssues = [];
    for (let node = el; node; node = node.parentElement) {
      const s = getComputedStyle(node);
      const label = labelOf(node);
      if (node !== el && (s.display === "none" || s.visibility === "hidden")) ancestorsRendered = false;
      const opacity = Number(s.opacity);
      effectiveOpacity *= opacity;
      if (!(opacity >= opacityFloor)) opacityIssues.push(`${label} opacity:${s.opacity}`);
      const maskImage = s.maskImage || s.webkitMaskImage || "none";
      if (maskImage !== "none") maskedOrSkipped.push(`${label} mask-image:${maskImage}`);
      // content-visibility: auto is acceptable (the box stays rendered and activatable near the viewport; the
      // click/visibility/size checks below decide actual reachability). hidden (or anything else) skips contents.
      if (s.contentVisibility && s.contentVisibility !== "visible" && s.contentVisibility !== "auto") maskedOrSkipped.push(`${label} content-visibility:${s.contentVisibility}`);
      const filter = s.filter || s.webkitFilter || "none";
      if (filter !== "none") {
        if (/url\(/i.test(filter)) filterIssues.push(`${label} filter:${filter}`);
        for (const stage of filter.matchAll(/opacity\(\s*([0-9.eE+-]+)(%?)\s*\)/gi)) {
          const factor = Number(stage[1]) / (stage[2] ? 100 : 1);
          if (!(factor >= opacityFloor)) filterIssues.push(`${label} filter:${filter}`);
        }
      }
      if (s.transform && s.transform !== "none") {
        const det = det4(new DOMMatrix(s.transform));
        if (!Number.isFinite(det) || Math.abs(det) <= detEpsilon) transformIssues.push(`${label} transform:${s.transform} (det ${det})`);
      }
    }

    // Displacement from the intended layout position: offsetLeft/offsetTop ignore transforms, getBoundingClientRect
    // includes them. Document scrolling cancels out (scrollX/scrollY are added back).
    let layoutX = 0;
    let layoutY = 0;
    for (let node = el; node; node = node.offsetParent) {
      layoutX += node.offsetLeft;
      layoutY += node.offsetTop;
    }
    const paintedCenterX = rect.left + window.scrollX + rect.width / 2;
    const paintedCenterY = rect.top + window.scrollY + rect.height / 2;
    const displacementX = paintedCenterX - (layoutX + el.offsetWidth / 2);
    const displacementY = paintedCenterY - (layoutY + el.offsetHeight / 2);

    return {
      exists: true,
      hiddenAttr: el.hidden,
      display: style.display,
      visibility: style.visibility,
      opacity: Number(style.opacity),
      effectiveOpacity,
      opacityIssues,
      ancestorsRendered,
      maskedOrSkipped,
      filterIssues,
      transformIssues,
      displacementX,
      displacementY,
      width: rect.width,
      height: rect.height,
      left: rect.left,
      right: rect.right,
      viewport: window.innerWidth,
      clientRects: el.getClientRects().length,
    };
  }, { targetId: id, opacityFloor: OPACITY_FLOOR, detEpsilon: DET_EPSILON });
}

// Every computed-state assertion for one opener (no click). Throws AssertionError on the first failure.
function assertOpenerState(state, id) {
  assert.ok(state.exists, `#${id} must exist`);
  assert.equal(state.hiddenAttr, false, "hidden attribute must be cleared");
  assert.notEqual(state.display, "none", "computed display");
  assert.equal(state.visibility, "visible", "computed visibility");
  assert.deepEqual(state.opacityIssues, [], `opener and every ancestor must be visually opaque (computed opacity >= ${OPACITY_FLOOR})`);
  assert.ok(state.effectiveOpacity >= OPACITY_FLOOR, `effective opacity ${state.effectiveOpacity} must be >= ${OPACITY_FLOOR}`);
  assert.ok(state.ancestorsRendered, "no ancestor may hide the opener");
  assert.ok(state.clientRects > 0 && state.width > 0 && state.height > 0, "opener must have a layout box");
  assert.ok(state.left >= 0 && state.right <= state.viewport + 0.5, "opener must sit inside the viewport horizontally");
  assert.ok(
    Math.abs(state.displacementX) <= MAX_DISPLACEMENT_PX && Math.abs(state.displacementY) <= MAX_DISPLACEMENT_PX,
    `opener is displaced from its layout position by (${Math.round(state.displacementX)}, ${Math.round(state.displacementY)})px; limit is ${MAX_DISPLACEMENT_PX}px`,
  );
  assert.deepEqual(state.maskedOrSkipped, [], "no mask-image / content-visibility:hidden on the opener or its ancestors");
  assert.deepEqual(state.filterIssues, [], "no url() / fading opacity() filter on the opener or its ancestors");
  assert.deepEqual(state.transformIssues, [], "opener and ancestors must keep an invertible transform");
  assert.ok(state.height >= 36, `opener tap target must be >= 36px tall (got ${state.height})`);
  // Width too: a rotated (edge-on) or squeezed opener can keep its height yet be untappable.
  assert.ok(state.width >= 36, `opener tap target must be >= 36 CSS px wide (got ${state.width})`);
}

// Full rendered reachability check: computed state, no horizontal page scroll, then a real
// actionability-checked click that must open the target view.
async function checkOpener(page, opener, { clickTimeout = 15_000 } = {}) {
  await page.waitForSelector(`#${opener.id}`, { state: "attached" });
  // Let style/layout settle for two frames: content-visibility:auto decides relevance at the next rendering
  // update, so measuring in the same task as an injected style would see a transient size-contained box.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const state = await computedState(page, opener.id);
  assertOpenerState(state, opener.id);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "page must not scroll horizontally");

  // Real, actionability-checked click (visible, enabled, receives pointer events).
  await page.click(`#${opener.id}`, { timeout: clickTimeout });
  await page.waitForSelector(opener.opens, { state: "visible", timeout: clickTimeout });
  if (opener.opens === "#cramView") {
    await page.waitForSelector("#cramHeading", { state: "visible", timeout: clickTimeout });
  } else {
    await page.waitForSelector("#fsrView:not([hidden])", { timeout: clickTimeout });
  }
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

async function openPage(width, view) {
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    isMobile: width < 768,
    hasTouch: width < 768,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(120_000); // slow/loaded CI machines: never fail a probe on a transient stall
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  const load = async () => {
    await page.goto(`${baseUrl}${CHAPTER_URL}${view.query}`, { waitUntil: "load", timeout: 120_000 });
    assert.equal(await page.evaluate(() => window.innerWidth), width, "viewport width applied");
  };
  await load();
  return { context, page, pageErrors, load };
}

for (const width of WIDTHS) {
  for (const view of VIEWS) {
    for (const opener of view.openers) {
      test(`${width}px ${view.name}: #${opener.id} is visible and opens ${opener.opens}`, { timeout: 240_000 }, async () => {
        const { context, page, pageErrors } = await openPage(width, view);
        try {
          await checkOpener(page, opener);
          assert.deepEqual(pageErrors, [], "no uncaught page errors");
        } finally {
          await context.close();
        }
      });
    }
  }
}

// ---------------------------------------------------------------------------
// ff8 browser mutation probes. Each mutation is CSS injected into the real page (after load) that targets the
// opener ([data-probe-target]), its parent ([data-probe-parent]) or grandparent ([data-probe-grandparent]), or
// uses a real production selector. A "kill" mutation must make checkOpener() reject; a "clean" mutation is an
// ordinary/benign change that must still pass the whole check including the real click.
// ---------------------------------------------------------------------------
// ":not(#a):not(#b)" lifts specificity above the stylesheet's ID-based !important rules (e.g. #flashcardsWorkspace .workspace-actions).
const BOOST = ":not(#probe-a):not(#probe-b)";
const T = `[data-probe-target]${BOOST}`;
const P = `[data-probe-parent]${BOOST}`;
const G = `[data-probe-grandparent]${BOOST}`;
const KILLS = [
  // FF8-1 (+ D5 carry-forward): displacement.
  ["FF8-1 translateY(10000px)", `${T}{transform:translateY(10000px)!important}`],
  ["FF8-1 translate(0px,10000px)", `${T}{transform:translate(0px,10000px)!important}`],
  ["FF8-1 translate:0 10000px (property)", `${T}{translate:0 10000px!important}`],
  ["FF8-1 translateY(-10000px)", `${T}{transform:translateY(-10000px)!important}`],
  ["FF8-1 matrix(1,0,0,1,0,10000)", `${T}{transform:matrix(1,0,0,1,0,10000)!important}`],
  ["FF8-1 parent translateY(10000px)", `${P}{transform:translateY(10000px)!important}`],
  ["D5 scale(0.001)", `${T}{transform:scale(0.001)!important}`],
  ["D5 translateX(10000px)", `${T}{transform:translateX(10000px)!important}`],
  ["D5 matrix(1,0,0,1,10000,0)", `${T}{transform:matrix(1,0,0,1,10000,0)!important}`],
  // FF8-2: URL filters (computed filter keeps the url()).
  ["FF8-2 filter:url(#hide)", `${T}{filter:url(#hide)!important}`],
  ["FF8-2 -webkit-filter:url(#hide)", `${T}{-webkit-filter:url(#hide)!important}`],
  ["FF8-2 parent filter:url(#hide)", `${P}{filter:url(#hide)!important}`],
  ["filter opacity(0.001) chain", `${T}{filter:blur(0px) opacity(0.001)!important}`],
  // FF8-3: content-visibility:hidden stays killed (auto is a clean case below).
  ["FF8-3 content-visibility:hidden (opener)", `${T}{content-visibility:hidden!important}`],
  ["FF8-3 content-visibility:hidden (parent)", `${P}{content-visibility:hidden!important}`],
  // FF8-5: non-invertible matrix3d whose upper-left 2x2 is invertible.
  ["FF8-5 matrix3d(1,0,0,0,0,1,0,0,0,0,0,0,0,0,0,1)", `${T}{transform:matrix3d(1,0,0,0,0,1,0,0,0,0,0,0,0,0,0,1)!important}`],
  ["FF8-5 parent matrix3d noninvertible", `${P}{transform:matrix3d(1,0,0,0,0,1,0,0,0,0,0,0,0,0,0,1)!important}`],
  // FF8-6: near-transparent ancestors/opener, including the seat3 counterexample selector.
  ["FF8-6 parent opacity:0.001", `${P}{opacity:0.001!important}`],
  ["FF8-6 grandparent opacity:0.001", `${G}{opacity:0.001!important}`],
  ["FF8-6 opener opacity:0.001", `${T}{opacity:0.001!important}`],
  ["FF8-6 parent opacity:0.5", `${P}{opacity:0.5!important}`],
  ["FF8-6 .workspace-actions:has(.nav-buttons){opacity:0.001}", ".workspace-actions:has(.nav-buttons){opacity:0.001!important}", { only: "fsrOpenStudyBtn" }],
  // D6: effective ancestor hiding.
  ["D6 parent display:none", `${P}{display:none!important}`],
  ["D6 grandparent display:none", `${G}{display:none!important}`],
  ["D6 parent visibility:hidden", `${P}{visibility:hidden!important}`],
  ["D6 #flashcardsWorkspace .workspace-actions:has(.nav-buttons){display:none}", "#flashcardsWorkspace .workspace-actions:has(.nav-buttons){display:none!important}", { only: "fsrOpenStudyBtn" }],
];
const CLEANS = [
  ["baseline (no mutation)", ""],
  ["FF8-3 content-visibility:auto (opener)", `${T}{content-visibility:auto!important}`],
  ["FF8-3 content-visibility:auto (parent)", `${P}{content-visibility:auto!important}`],
  ["FF8-5 2D rotation matrix(0,1,-1,0,0,0)", `${T}{transform:matrix(0,1,-1,0,0,0)!important}`],
  ["FF8-5 3D Z-rotation matrix3d(0,1,0,0,-1,0,0,0,0,0,1,0,0,0,0,1)", `${T}{transform:matrix3d(0,1,0,0,-1,0,0,0,0,0,1,0,0,0,0,1)!important}`],
  ["FF8-1 ordinary translateY(2px)", `${T}{transform:translateY(2px)!important}`],
  ["FF8-4 col\\6fr:red + backgroun\\64:red (valid escapes of ordinary props)", `${T}{col\\6fr:red!important;backgroun\\64:red!important}`],
];

async function markTargets(page, id) {
  await page.evaluate((targetId) => {
    const el = document.getElementById(targetId);
    el.setAttribute("data-probe-target", "");
    el.parentElement?.setAttribute("data-probe-parent", "");
    el.parentElement?.parentElement?.setAttribute("data-probe-grandparent", "");
  }, id);
}

async function withMutation(page, css, fn) {
  const handle = css ? await page.addStyleTag({ content: css }) : null;
  try {
    return await fn();
  } finally {
    if (handle) await handle.evaluate((node) => node.remove());
  }
}

for (const width of WIDTHS) {
  for (const view of VIEWS) {
    for (const opener of view.openers) {
      test(`${width}px ${view.name}: #${opener.id} browser mutation probes (kills + cleans)`, { timeout: 600_000 }, async (t) => {
        const { context, page, load } = await openPage(width, view);
        const survivors = [];
        const falsePositives = [];
        let killed = 0;
        let applicable = 0;
        let dirty = false; // a click reached the page (or timed out mid-flight): reload before the next mutation
        const fresh = async () => {
          if (dirty) await load();
          dirty = false;
          await page.waitForSelector(`#${opener.id}`, { state: "attached" });
          await markTargets(page, opener.id);
        };
        try {
          for (const [name, css, opts] of KILLS) {
            if (opts?.only && opts.only !== opener.id) continue;
            applicable += 1;
            await fresh();
            let verdict = null;
            await withMutation(page, css, async () => {
              try {
                await checkOpener(page, opener, { clickTimeout: 2_000 });
              } catch (error) {
                // A kill must be a failed assertion of the rendered layer; an infrastructure error (timeout,
                // navigation, crash) is not evidence and must fail the probe loudly instead of counting as a kill.
                if (error.code !== "ERR_ASSERTION") throw error;
                verdict = String(error.message || error).split("\n")[0].slice(0, 120);
              }
            });
            if (process.env.PROBE_VERBOSE) t.diagnostic(`${width}px ${opener.id} ${verdict === null ? "SURVIVED" : "KILLED"} ${name} :: ${verdict ?? ""}`);
            if (verdict === null) survivors.push(name);
            else killed += 1;
            // Computed-state kills happen before any click; anything else may have touched the page.
            if (verdict === null || /Timeout|waiting for/i.test(verdict)) dirty = true;
          }
          let cleanPassed = 0;
          for (const [name, css] of CLEANS) {
            await fresh();
            dirty = true;
            try {
              await withMutation(page, css, () => checkOpener(page, opener));
              cleanPassed += 1;
            } catch (error) {
              falsePositives.push(`${name}: ${String(error.message || error).split("\n")[0].slice(0, 160)}`);
            }
          }
          t.diagnostic(`${width}px ${opener.id}: kills ${killed}/${applicable}, cleans ${cleanPassed}/${CLEANS.length}`);
          assert.deepEqual(survivors, [], "every hiding mutation must be killed by the rendered layer");
          assert.deepEqual(falsePositives, [], "every ordinary mutation must pass the rendered layer");
        } finally {
          await context.close();
        }
      });
    }
  }
}
