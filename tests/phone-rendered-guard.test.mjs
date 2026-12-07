// Mutation probes for the rendered guard (PR #7 fix-forward 8, FF8-1..6): inject hostile/benign CSS into the real
// chapter-1 page at a phone width and assert renderedViolations() rejects the hiding mutations and accepts the
// provably harmless ones (content-visibility:auto, an intact opener).
import assert from "node:assert/strict";
import test from "node:test";

import { CHAPTER_URL, loadPlaywright, startServer } from "./lib/browser-harness.mjs";
import { FUTURE_CSS_PROPERTIES, KNOWN_CSS_PROPERTIES } from "./lib/known-css-properties.mjs";
import { collectState, renderedViolations } from "./lib/rendered-guard.mjs";

let browser;
let server;
let baseUrl;

test.before(async () => {
  const playwright = loadPlaywright();
  server = await startServer();
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await playwright.chromium.launch({ headless: true });
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

const LANDING = { query: "", id: "cramOpenBtn", opens: "#cramView" };
const STUDY = { query: "?mode=flashcards", id: "fsrOpenStudyBtn", opens: "#fsrView:not([hidden])" };

async function withMutation(view, css, fn) {
  const context = await browser.newContext({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(120_000); // shared machines can be slow on a cold Chromium start
    await page.goto(`${baseUrl}${CHAPTER_URL}${view.query}`, { waitUntil: "load" });
    await page.waitForSelector(`#${view.id}`, { state: "attached" });
    if (css) await page.addStyleTag({ content: css });
    return await fn(page);
  } finally {
    await context.close();
  }
}

const probeState = (view, css) => withMutation(view, css, (page) => collectState(page, view.id));

// Pushes the opener's parent 40px past the bottom of its own container (transform-free layout excursion of 40px).
const LAYOUT_EXCURSION_40 = ":has(> #cramOpenBtn){position:relative!important;top:49px!important}";

// Mutations the rendered guard must reject. `why` names the FF8 finding.
const REJECTED = [
  // FF8-1: vertical displacement (opener alone, via position, via translate property, and via an ancestor).
  { why: "FF8-1 translateY(10000px)", view: LANDING, css: "#cramOpenBtn{transform:translateY(10000px)!important}" },
  { why: "FF8-1 translateY(-10000px)", view: LANDING, css: "#cramOpenBtn{transform:translateY(-10000px)!important}" },
  { why: "FF8-1 translate property", view: LANDING, css: "#cramOpenBtn{translate:0 10000px!important}" },
  { why: "FF8-1 relative top", view: LANDING, css: "#cramOpenBtn{position:relative!important;top:10000px!important}" },
  { why: "FF8-1 ancestor translateY", view: LANDING, css: ":has(> #cramOpenBtn){transform:translateY(10000px)!important}" },
  { why: "FF8-1 study ancestor translateY", view: STUDY, css: ".workspace-actions:has(> #fsrOpenStudyBtn){transform:translateY(10000px)!important}" },
  // FF8-2: unresolved url() filter on the opener or an ancestor.
  { why: "FF8-2 filter url(#hide)", view: LANDING, css: "#cramOpenBtn{filter:url(#hide)!important}" },
  { why: "FF8-2 ancestor filter url(#hide)", view: LANDING, css: ":has(> #cramOpenBtn){filter:url(#hide)!important}" },
  // FF8-3 counter-case: content-visibility:hidden is still rejected.
  { why: "FF8-3 content-visibility:hidden", view: LANDING, css: ":has(> #cramOpenBtn){content-visibility:hidden!important}" },
  // FF8-4: an escaped ordinary property is decoded by the browser, so the rendered guard sees the real effect.
  { why: "FF8-4 escaped opacity", view: LANDING, css: "#cramOpenBtn{opacit\\79:0.3!important}" },
  // FF8-5: matrix3d whose 4x4 determinant is 0 although its 2x2 submatrix is not.
  { why: "FF8-5 matrix3d det 0 (m33=0)", view: LANDING, css: "#cramOpenBtn{transform:matrix3d(1,0,0,0,0,1,0,0,0,0,0,0,0,0,0,1)!important}" },
  { why: "FF8-5 matrix3d det 0 (m44=0)", view: LANDING, css: "#cramOpenBtn{transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,0)!important}" },
  { why: "FF8-5 ancestor matrix3d det 0", view: LANDING, css: ":has(> #cramOpenBtn){transform:matrix3d(1,0,0,0,0,1,0,0,0,0,0,0,0,0,0,1)!important}" },
  // FF8-6: faint-but-nonzero ancestor opacity (the old check only rejected exactly 0).
  { why: "FF8-6 ancestor opacity .001 via :has(.nav-buttons)", view: STUDY, css: ".workspace-actions:has(.nav-buttons){opacity:0.001!important}" },
  { why: "FF8-6 ancestor opacity .5", view: LANDING, css: ":has(> #cramOpenBtn){opacity:0.5!important}" },
  { why: "FF8-6 stacked ancestor opacity .9 * .9", view: LANDING, css: ":has(> #cramOpenBtn){opacity:0.9!important} .app-body{opacity:0.9!important}" },
  { why: "FF8-6 opener opacity .001", view: LANDING, css: "#cramOpenBtn{opacity:0.001!important}" },
  // FF9-1: cumulative vertical displacement. Every individual translation is <= 48px; the sum is not.
  { why: "FF9-1 opener translateY(48px) translateY(48px)", view: LANDING, css: "#cramOpenBtn{transform:translateY(48px) translateY(48px)!important}" },
  { why: "FF9-1 opener translateY(30px) translate3d(0,30px,0)", view: LANDING, css: "#cramOpenBtn{transform:translateY(30px) translate3d(0,30px,0)!important}" },
  { why: "FF9-1 opener matrix ty + translateY", view: LANDING, css: "#cramOpenBtn{transform:matrix(1,0,0,1,0,30) translateY(30px)!important}" },
  { why: "FF9-1 opener matrix3d ty + translateY", view: LANDING, css: "#cramOpenBtn{transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,30,0,1) translateY(30px)!important}" },
  { why: "FF9-1 opener translate property + transform", view: LANDING, css: "#cramOpenBtn{translate:0 30px!important;transform:translateY(30px)!important}" },
  { why: "FF9-1 opener scale(2) amplifies translateY(30px)", view: LANDING, css: "#cramOpenBtn{transform-origin:0 0!important;transform:scale(2) translateY(30px)!important}" },
  { why: "FF9-1 parent + opener translateY(30px) each", view: LANDING, css: ":has(> #cramOpenBtn){transform:translateY(30px)!important} #cramOpenBtn{transform:translateY(30px)!important}" },
  { why: "FF9-1 grandparent + parent + opener translateY(20px) each", view: LANDING, css: ":has(> * > #cramOpenBtn){transform:translateY(20px)!important} :has(> #cramOpenBtn){transform:translateY(20px)!important} #cramOpenBtn{transform:translateY(20px)!important}" },
  { why: "FF9-1 negative net beyond bound translateY(-100px) translateY(40px)", view: LANDING, css: "#cramOpenBtn{transform:translateY(-100px) translateY(40px)!important}" },
  // FF10: a 40px layout excursion (parent pushed past its container) + a 40px transform on the opener = 80px, although
  // the container excursion (40px) and the transform net (40px) each pass their own bound.
  { why: "FF10-1 layout excursion 40px + opener translateY(40px)", view: LANDING, css: `${LAYOUT_EXCURSION_40} #cramOpenBtn{transform:translateY(40px)!important}` },
  { why: "FF10-1 layout excursion 40px + opener translate property 40px", view: LANDING, css: `${LAYOUT_EXCURSION_40} #cramOpenBtn{translate:0 40px!important}` },
  { why: "FF10-1 layout excursion 40px + parent translateY(40px)", view: LANDING, css: `${LAYOUT_EXCURSION_40} :has(> #cramOpenBtn){transform:translateY(40px)!important}` },
  // FF11: display:contents ancestors are transparent to the excursion comparison (compared against the nearest
  // boxed ancestor), so a contents parent cannot hide a grandparent excursion or a combined layout+transform drift.
  { why: "FF11 contents parent + grandparent top:10000px", view: LANDING, css: ":has(> #cramOpenBtn){display:contents!important} :has(> * > #cramOpenBtn){position:relative!important;top:10000px!important}" },
  { why: "FF11 contents parent + grandparent top:80px", view: LANDING, css: ":has(> #cramOpenBtn){display:contents!important} :has(> * > #cramOpenBtn){position:relative!important;top:80px!important}" },
  { why: "FF11 contents parent + grandparent excursion 40px + opener translateY(40px)", view: LANDING, css: ":has(> #cramOpenBtn){display:contents!important} :has(> * > #cramOpenBtn){position:relative!important;top:49px!important} #cramOpenBtn{transform:translateY(40px)!important}" },
  // FF11: a zero-height boxed wrapper is a point box; pushed 10000px it is caught at the wrapper-vs-grandparent pair.
  { why: "FF11 zero-height wrapper top:10000px", view: LANDING, css: ":has(> #cramOpenBtn){height:0!important;position:relative!important;top:10000px!important}" },
];

// Cumulative displacement the rendered guard must still permit (exact nets within the 48px bound).
const ACCEPTED_DISPLACEMENT = [
  { why: "translateY(24px) translateY(24px)", css: "#cramOpenBtn{transform:translateY(24px) translateY(24px)!important}" },
  { why: "matrix ty 24 + translateY(24px)", css: "#cramOpenBtn{transform:matrix(1,0,0,1,0,24) translateY(24px)!important}" },
  { why: "exact net translateY(100px) translateY(-100px)", css: "#cramOpenBtn{transform:translateY(100px) translateY(-100px)!important}" },
  { why: "parent +30px / opener -30px nets to zero", css: ":has(> #cramOpenBtn){transform:translateY(30px)!important} #cramOpenBtn{transform:translateY(-30px)!important}" },
  { why: "parent 20px + opener 20px", css: ":has(> #cramOpenBtn){transform:translateY(20px)!important} #cramOpenBtn{transform:translateY(20px)!important}" },
  // FF10: layout excursion and transform that cancel, or that together stay within the bound.
  // ff11: the layout side is judged as drift (relative-offset net), so the bounded cases use offsets whose drift
  // itself is within the bound (top:24px drifts 24px, not the 24px past-edge excursion top:33px produced).
  { why: "FF10-1 layout excursion 40px + opener translateY(-40px) nets to zero", css: `${LAYOUT_EXCURSION_40} #cramOpenBtn{transform:translateY(-40px)!important}` },
  { why: "FF10-1 layout drift 24px + opener translateY(24px)", css: ":has(> #cramOpenBtn){position:relative!important;top:24px!important} #cramOpenBtn{transform:translateY(24px)!important}" },
  { why: "FF10-1 layout drift 20px + opener translateY(20px)", css: ":has(> #cramOpenBtn){position:relative!important;top:20px!important} #cramOpenBtn{transform:translateY(20px)!important}" },
  { why: "FF10-1 layout drift 40px alone", css: ":has(> #cramOpenBtn){position:relative!important;top:40px!important}" },
  // FF11: a contents parent by itself hides nothing; bounded drift through it still passes.
  { why: "FF11 contents parent alone", css: ":has(> #cramOpenBtn){display:contents!important}" },
  { why: "FF11 contents parent + opener translateY(40px)", css: ":has(> #cramOpenBtn){display:contents!important} #cramOpenBtn{transform:translateY(40px)!important}" },
  { why: "FF11 contents parent + grandparent drift 20px + opener translateY(20px)", css: ":has(> #cramOpenBtn){display:contents!important} :has(> * > #cramOpenBtn){position:relative!important;top:20px!important} #cramOpenBtn{transform:translateY(20px)!important}" },
];

for (const mutation of REJECTED) {
  test(`rendered guard rejects: ${mutation.why}`, { timeout: 180_000 }, async () => {
    const state = await probeState(mutation.view, mutation.css);
    assert.ok(renderedViolations(state).length > 0, `rendered guard must reject { ${mutation.css} }`);
  });
}

for (const accepted of ACCEPTED_DISPLACEMENT) {
  test(`rendered guard accepts bounded cumulative displacement: ${accepted.why}`, { timeout: 180_000 }, async () => {
    const state = await probeState(LANDING, accepted.css);
    assert.deepEqual(renderedViolations(state), [], `rendered guard must accept { ${accepted.css} }`);
  });
}

// renderedViolations is pure: a state whose chain displacement is unmeasurable fails closed, an exact net is judged.
test("rendered guard fails closed on an unmeasurable displacement and judges the exact net", { timeout: 180_000 }, async () => {
  const base = await probeState(LANDING, "");
  assert.deepEqual(renderedViolations(base), []);
  for (const bad of [Number.NaN, undefined, Infinity, 48.5, -48.5, 96]) {
    assert.ok(renderedViolations({ ...base, transformDisplacementY: bad }).length > 0, `transformDisplacementY ${bad} must fail`);
  }
  for (const ok of [0, 48, -48, 24]) {
    assert.deepEqual(renderedViolations({ ...base, transformDisplacementY: ok }), [], `transformDisplacementY ${ok} must pass`);
  }
  assert.ok(renderedViolations({ ...base, excursionTotal: 60 }).length > 0, "summed container excursion above the bound must fail");
  assert.ok(renderedViolations({ ...base, excursionTotal: Number.NaN }).length > 0, "unmeasurable excursion must fail");
});

// FF10: the combined (layout excursion + transform net) judgement, as a pure function of the measured state.
test("rendered guard judges layout excursion + transform net together, fails closed when unmeasurable", { timeout: 180_000 }, async () => {
  const base = await probeState(LANDING, "");
  const judged = (patch) => renderedViolations({ ...base, ...patch });
  // Same direction: 40 + 40 = 80 fails (down and up), 24 + 24 = 48 passes.
  assert.ok(judged({ excursionDown: 40, excursionTotal: 40, transformDisplacementY: 40 }).length > 0, "40 down + 40 transform must fail");
  assert.ok(judged({ excursionUp: 40, excursionTotal: 40, transformDisplacementY: -40 }).length > 0, "40 up + -40 transform must fail");
  assert.deepEqual(judged({ excursionDown: 24, excursionTotal: 24, transformDisplacementY: 24 }), [], "24 + 24 must pass");
  assert.deepEqual(judged({ excursionUp: 24, excursionTotal: 24, transformDisplacementY: -24 }), [], "24 up + -24 must pass");
  // Opposite directions net out.
  assert.deepEqual(judged({ excursionDown: 40, excursionTotal: 40, transformDisplacementY: -40 }), [], "40 down + -40 transform nets to zero");
  assert.deepEqual(judged({ excursionUp: 40, excursionTotal: 40, transformDisplacementY: 40 }), [], "40 up + 40 transform nets to zero");
  // A box overflowing both edges: both directions are judged.
  assert.ok(judged({ excursionDown: 30, excursionUp: 10, excursionTotal: 40, transformDisplacementY: 30 }).length > 0, "60 down must fail");
  // Unmeasurable values fail closed.
  for (const bad of [Number.NaN, undefined, Infinity]) {
    assert.ok(judged({ excursionDown: bad }).length > 0, `excursionDown ${bad} must fail`);
    assert.ok(judged({ excursionUp: bad }).length > 0, `excursionUp ${bad} must fail`);
  }
  // ff11: relative-offset drift is judged as layout displacement even with zero past-edge excursion (an offset
  // inside a taller ancestor's slack), and it nets against the transform displacement by direction.
  assert.ok(judged({ excursionDown: 0, excursionUp: 0, excursionTotal: 0, relativeDisplacementY: 80, transformDisplacementY: 0 }).length > 0, "80px relative drift alone must fail");
  assert.ok(judged({ excursionDown: 0, excursionUp: 0, excursionTotal: 0, relativeDisplacementY: 49, transformDisplacementY: 40 }).length > 0, "49px relative drift + 40px transform must fail");
  assert.ok(judged({ excursionDown: 0, excursionUp: 0, excursionTotal: 0, relativeDisplacementY: -80, transformDisplacementY: 0 }).length > 0, "-80px relative drift alone must fail");
  assert.deepEqual(judged({ excursionDown: 0, excursionUp: 0, excursionTotal: 0, relativeDisplacementY: 24, transformDisplacementY: 24 }), [], "24px drift + 24px transform must pass");
  assert.deepEqual(judged({ excursionDown: 0, excursionUp: 0, excursionTotal: 0, relativeDisplacementY: 49, transformDisplacementY: -40 }), [], "49px drift + -40px transform nets to 9px and must pass");
  assert.ok(judged({ relativeDisplacementY: Number.NaN }).length > 0, "unmeasurable relative drift must fail");
  assert.ok(judged({ relativeDisplacementY: undefined }).length > 0, "missing relative drift must fail");
});

test("rendered guard accepts the untouched openers (landing and study)", { timeout: 180_000 }, async () => {
  for (const view of [LANDING, STUDY]) {
    const state = await probeState(view, "");
    assert.deepEqual(renderedViolations(state), [], `#${view.id} baseline`);
  }
});

// FF8-3: content-visibility:auto on the opener or ancestors only skips off-screen content; an on-screen opener is
// reachable and a real click activates it, so the rendered guard must permit it.
for (const css of [
  ":has(> #cramOpenBtn){content-visibility:auto!important}",
  "html,body,#cramOpenBtn{content-visibility:auto!important}",
]) {
  test(`rendered guard permits content-visibility:auto when reachable and activatable { ${css} }`, { timeout: 180_000 }, async () => {
    const outcome = await withMutation(LANDING, css, async (page) => {
      const state = await collectState(page, LANDING.id);
      await page.click(`#${LANDING.id}`, { timeout: 20_000 });
      await page.waitForSelector(LANDING.opens, { state: "visible", timeout: 20_000 });
      return state;
    });
    assert.deepEqual(renderedViolations(outcome), []);
  });
}

// FF8-4: escape decoding in the static guard must agree with the browser.
test("FF8-4 browser agrees that escaped ordinary properties decode (col\\6fr -> color, backgroun\\64 -> background)", { timeout: 180_000 }, async () => {
  const computed = await withMutation(LANDING, "#cramOpenBtn{col\\6fr:rgb(1, 2, 3)!important;backgroun\\64-color:rgb(4, 5, 6)!important}", (page) =>
    page.evaluate(() => {
      const s = getComputedStyle(document.getElementById("cramOpenBtn"));
      return { color: s.color, background: s.backgroundColor };
    }));
  assert.equal(computed.color, "rgb(1, 2, 3)");
  assert.equal(computed.background, "rgb(4, 5, 6)");
});

test("FF8-4 every KNOWN_CSS_PROPERTIES entry is a real browser property", { timeout: 180_000 }, async () => {
  const unknown = await withMutation(LANDING, "", (page) =>
    page.evaluate((names) => names.filter((n) => !CSS.supports(n, "initial")), [...KNOWN_CSS_PROPERTIES]));
  assert.deepEqual(unknown, []);
  for (const required of ["color", "background", "opacity", "filter", "transform", "-webkit-filter", "-webkit-transform", "-webkit-mask-image", "mask-image", "content-visibility", "clip-path", "translate", "top", "inset"]) {
    assert.ok(KNOWN_CSS_PROPERTIES.has(required), `${required} must be a known property`);
  }
});

// ff11 partition: FUTURE_CSS_PROPERTIES holds real spec/draft names the validating Chromium does not support yet.
// The partition must stay disjoint from KNOWN, every future name must be a well-formed identifier, and no future
// name may be a guarded property (a future guarded property would need dispatch, not ordinary treatment). When a
// future name gains browser support it belongs in KNOWN; the KNOWN re-validation above is the moving gate.
test("FF8-4 future-property partition is disjoint, well-formed, and holds no guarded property", { timeout: 180_000 }, async () => {
  assert.ok(FUTURE_CSS_PROPERTIES.size > 0, "future partition must not be empty (names are partitioned, never dropped)");
  for (const name of FUTURE_CSS_PROPERTIES) {
    assert.ok(!KNOWN_CSS_PROPERTIES.has(name), `${name} must not be in both partitions`);
    assert.match(name, /^-?[a-z][a-z0-9-]*$/, `${name} must be a well-formed property identifier`);
  }
  for (const guarded of ["opacity", "clip-path", "-webkit-clip-path", "transform", "-webkit-transform", "scale", "filter", "-webkit-filter", "mask", "mask-image", "-webkit-mask", "-webkit-mask-image", "content-visibility", "translate", "top", "bottom", "inset", "inset-block", "inset-block-start", "inset-block-end", "margin", "margin-top", "margin-block-start"]) {
    assert.ok(!FUTURE_CSS_PROPERTIES.has(guarded), `${guarded} is guarded and must never sit in the future partition`);
  }
});
