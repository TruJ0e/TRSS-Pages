// Phone reachability for Cram Sheet + Fullscreen Review (chapter-1 live pack).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const ROOT = process.cwd();
const chapter = (...parts) => path.join(ROOT, "general-psychology", "chapter-1", ...parts);
const html = fs.readFileSync(chapter("index.html"), "utf8");
const css = fs.readFileSync(chapter("reference.css"), "utf8");

function mobileBlock(source) {
  const start = source.indexOf("@media (max-width: 767px)");
  assert.ok(start >= 0, "mobile breakpoint must exist");
  // Take through the next top-level @media or EOF.
  const rest = source.slice(start);
  const next = rest.slice(1).search(/\n@media/);
  return next >= 0 ? rest.slice(0, next + 1) : rest;
}

test("chapter landing exposes Cram Sheet and Fullscreen Review entry points", () => {
  assert.match(html, /id="cramOpenBtn"[^>]*data-cram-open/);
  assert.match(html, /id="fsrOpenBtn"[^>]*data-fsr-open/);
  assert.match(html, /id="cramOpenStudyBtn"[^>]*data-cram-open/);
  assert.match(html, /id="fsrOpenStudyBtn"[^>]*data-fsr-open/);
  const hero = html.slice(html.indexOf('class="page-hero"'), html.indexOf('class="launcher-grid"'));
  assert.match(hero, /Cram Sheet/);
  assert.match(html, /id="examCountdown"/);
});

test("mobile CSS keeps Cram Sheet and Fullscreen Review reachable at phone widths", () => {
  const mobile = mobileBlock(css);
  assert.doesNotMatch(
    mobile,
    /\.header-actions\s*\{\s*display:\s*none\s*;/,
    "header-actions must not be fully hidden on phones",
  );
  assert.match(mobile, /\.header-actions\s*\{[^}]*display:\s*flex/s);
  assert.match(mobile, /#shuffleBtn/);
  assert.match(mobile, /#resetBtn/);
  assert.doesNotMatch(
    mobile,
    /#flashcardsWorkspace \.workspace-actions\s*\{\s*display:\s*none\s*!important/,
    "fullscreen entry bar must not be fully hidden on phones",
  );
  assert.match(
    mobile,
    /#flashcardsWorkspace \.workspace-actions\s*\{\s*display:\s*flex\s*!important/s,
  );
  assert.match(
    mobile,
    /#flashcardsWorkspace \.workspace-actions \.fsr-open-study\s*\{\s*display:\s*inline-flex\s*!important/s,
    "fullscreen opener must stay visible in mobile flashcards actions",
  );
  assert.match(
    mobile,
    /#flashcardsWorkspace \.workspace-actions \.nav-buttons\s*\{\s*display:\s*none\s*;/,
  );
});

// ---------------------------------------------------------------------------
// PR #6 seat3 hardening: structural guards that string-presence checks miss.
// ---------------------------------------------------------------------------

// Minimal CSS rule reader for the (flat) mobile block: [{ selectors, body, decls }].
function parseRules(block) {
  const rules = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let match;
  while ((match = re.exec(block))) {
    const selectorText = match[1].replace(/\/\*[\s\S]*?\*\//g, "").trim();
    if (!selectorText || selectorText.startsWith("@")) continue;
    const decls = {};
    for (const part of match[2].replace(/\/\*[\s\S]*?\*\//g, "").split(";")) {
      const idx = part.indexOf(":");
      if (idx < 0) continue;
      decls[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).replace(/!important/i, "").trim().toLowerCase();
    }
    rules.push({
      selectors: selectorText.split(",").map((s) => s.trim()).filter(Boolean),
      body: match[2],
      decls,
    });
  }
  return rules;
}

const OPENER_SELECTOR = /\.fsr-open-study|\.cram-open-study|\.fsr-open-btn|\.cram-open-btn|\.header-actions|\.workspace-actions|#(?:fsrOpenBtn|fsrOpenStudyBtn|cramOpenBtn|cramOpenStudyBtn)\b/;
// Shuffle/Reset (display:none) and the swipe-replaced Prev/Next bar are intentionally hidden on phones.
const INTENTIONALLY_HIDDEN = /#shuffleBtn|#resetBtn|\.nav-buttons/;

function openerRules(block) {
  return parseRules(block)
    .map((rule) => ({ ...rule, selectors: rule.selectors.filter((s) => OPENER_SELECTOR.test(s) && !INTENTIONALLY_HIDDEN.test(s)) }))
    .filter((rule) => rule.selectors.length > 0);
}

const px = (value) => {
  const m = /^(-?\d+(?:\.\d+)?)px$/.exec(String(value || "").trim());
  return m ? Number(m[1]) : null;
};

// ---------------------------------------------------------------------------
// PR #6 fix-forward 4 (seat3 E2): value-level "invisible but present" guards.
// The regex guards above miss near-hidden values (opacity:0.01, clip-path:inset(100%)),
// so every declaration on an opener rule is parsed and judged by value.
// ---------------------------------------------------------------------------

// Every declaration in a rule body, in order (no last-wins collapsing), !important stripped.
function declarationList(body) {
  return body
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(";")
    .map((part) => {
      const idx = part.indexOf(":");
      if (idx < 0) return null;
      return {
        prop: part.slice(0, idx).trim().toLowerCase(),
        value: part.slice(idx + 1).replace(/!\s*important\s*$/i, "").trim().toLowerCase(),
      };
    })
    .filter((decl) => decl && decl.prop);
}

// "0", "0.0", ".5", "50%", "10px" -> { n, unit }; anything else (var(), calc(), keywords) -> null.
function parseNumeric(token) {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(%|[a-z]+)?$/.exec(String(token).trim());
  return m ? { n: Number(m[1]), unit: m[2] || "" } : null;
}
// Opacity-like factor in [0, 1+]: plain number or percentage. null = not provably numeric.
function opacityFactor(token) {
  const parsed = parseNumeric(token);
  if (!parsed) return null;
  if (parsed.unit === "%") return parsed.n / 100;
  return parsed.unit === "" ? parsed.n : null;
}
const isZeroLength = (token) => {
  const parsed = parseNumeric(token);
  return parsed !== null && parsed.n === 0;
};

// opacity: absent or >= 1 only. Any value < 1 (0, 0.0, 0.01, 0.5, 1%...) or one we cannot
// prove opaque (var(), calc(), inherit...) fails closed.
function opacityViolation(value) {
  if (value === "initial" || value === "unset") return null;
  const factor = opacityFactor(value);
  return factor !== null && factor >= 1 ? null : `opacity:${value} can hide the opener`;
}

// clip-path: none, or a zero-clip inset(0...) only. Every other basic shape, url(), path() or
// non-zero inset is a (potential) full clip and fails closed.
function clipPathViolation(value) {
  if (value === "none" || value === "initial" || value === "unset") return null;
  const inset = /^inset\(\s*([^)]*?)\s*\)$/.exec(value);
  if (inset) {
    const offsets = inset[1].split(/\s+round\s+/)[0].split(/\s+/).filter(Boolean);
    if (offsets.length >= 1 && offsets.length <= 4 && offsets.every(isZeroLength)) return null;
  }
  return `clip-path:${value} can clip the opener away`;
}

// Split a comma list at depth 0 only (empty entries kept, so a missing argument is "").
function splitTopLevelCommas(text) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const ch of text) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    if (depth === 0 && ch === ",") {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current.trim());
  return parts;
}

// Read a transform list / scale value into top-level terms with balanced parentheses:
// "translatey(2px) scale(calc(0))" -> [{ name, args, text }, ...]. Bare keywords have args = null.
// Returns null when the parentheses are unbalanced (unprovable -> caller fails closed).
function readTerms(value) {
  const terms = [];
  let i = 0;
  while (i < value.length) {
    if (/\s/.test(value[i])) {
      i += 1;
      continue;
    }
    const start = i;
    const name = /^[^\s()]*/.exec(value.slice(i))[0];
    i += name.length;
    if (value[i] !== "(") {
      if (!name) return null; // stray ")"
      terms.push({ name, args: null, text: name });
      continue;
    }
    let depth = 0;
    let end = -1;
    for (let j = i; j < value.length; j += 1) {
      if (value[j] === "(") depth += 1;
      else if (value[j] === ")" && --depth === 0) {
        end = j;
        break;
      }
    }
    if (end < 0) return null; // unclosed "("
    terms.push({ name, args: splitTopLevelCommas(value.slice(i + 1, end)), text: value.slice(start, end + 1) });
    i = end + 1;
  }
  return terms;
}

// A scale axis is acceptable only when it is a plain, provably non-zero number (or percentage).
// Zero, calc(), var(), keywords, units and anything unparseable all fail closed.
function provablyNonzeroScale(token) {
  const parsed = token === undefined ? null : parseNumeric(token);
  return parsed !== null && parsed.n !== 0 && (parsed.unit === "" || parsed.unit === "%");
}

// transform/scale: every scale axis (and matrix a/d diagonal) must be provably non-zero.
function scaleViolation(prop, value) {
  const terms = readTerms(value);
  if (terms === null) return `${prop}:${value} has unbalanced parentheses (unprovable)`;
  if (terms.length === 1 && terms[0].args === null && ["none", "initial", "unset"].includes(terms[0].name)) return null;
  if (prop === "scale") {
    // scale: <x> [<y> [<z>]]; x and y are the visible axes.
    const ok = terms.length >= 1 && terms.length <= 3 && terms.slice(0, 2).every((term) => provablyNonzeroScale(term.text));
    return ok ? null : `scale:${value} collapses the opener or cannot be proven non-zero`;
  }
  for (const { name, args, text } of terms) {
    if (args === null) return `transform:${value} has unprovable term "${text}"`;
    let axes = null;
    if (name === "scale") axes = [args[0], args.length > 1 ? args[1] : args[0]];
    else if (name === "scale3d") axes = [args[0], args[1]];
    else if (name === "scalex" || name === "scaley") axes = [args[0]];
    else if (name === "matrix") axes = [args[0], args[3]]; // a, d
    else if (name === "matrix3d") axes = [args[0], args[5]]; // m11, m22
    else if (name === "var" || name === "calc" || name === "") return `transform:${value} cannot be proven to keep the opener`;
    if (axes && !axes.every(provablyNonzeroScale)) return `transform:${value} scales the opener to nothing or cannot be proven non-zero`;
  }
  return null;
}

// filter: any opacity() stage below 1 (alone or inside a filter chain) fades the opener out.
function filterViolation(value) {
  for (const stage of value.matchAll(/opacity\(\s*([^)]*)\)/g)) {
    const factor = opacityFactor(stage[1]);
    if (factor === null || factor < 1) return `filter:${value} fades the opener out`;
  }
  return null;
}

// --- ff6 (seat3 F1/F2): mask images, content-visibility and var() fallback resolution -----------

// Every custom-property definition visible in the given sources (stylesheet, inline styles in the
// page, @property initial-value): lowercase name -> [every lowercase value seen]. A property that is
// defined several times (or in several places) contributes ALL of its values, never just the last.
function collectCustomProperties(...sources) {
  const defs = new Map();
  const add = (name, raw) => {
    const key = name.toLowerCase();
    const value = raw.replace(/!\s*important\s*$/i, "").trim().toLowerCase();
    if (!defs.has(key)) defs.set(key, []);
    defs.get(key).push(value);
  };
  for (const source of sources) {
    const text = source.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of text.matchAll(/(--[\w-]+)\s*:\s*([^;{}"'<]*)/g)) add(m[1], m[2]);
    for (const m of text.matchAll(/@property\s+(--[\w-]+)\s*\{[^}]*?initial-value\s*:\s*([^;}]*)/g)) add(m[1], m[2]);
  }
  return defs;
}

// Every value a declaration could resolve to once var() is expanded: each definition of the custom
// property AND its fallback, recursively. null = unprovable (undefined with no fallback, a cycle,
// unbalanced parentheses, absurd nesting) and the caller must fail closed.
function resolveCandidates(value, defs, trail = []) {
  const terms = readTerms(value.trim());
  if (terms === null) return null;
  if (terms.length !== 1) return [value.trim()];
  const [term] = terms;
  if (term.name !== "var" || term.args === null) return [term.text];
  const [name, ...fallback] = term.args;
  if (!/^--[\w-]+$/.test(name) || trail.includes(name) || trail.length >= 8) return null;
  const sources = [...(defs.get(name) || [])];
  if (fallback.length) sources.push(fallback.join(","));
  if (sources.length === 0) return null;
  const out = [];
  for (const source of sources) {
    const resolved = resolveCandidates(source, defs, [...trail, name]);
    if (resolved === null) return null;
    out.push(...resolved);
  }
  return out;
}

// visibility / content-visibility: every resolvable candidate must be a provably non-hiding keyword.
// `content-visibility:auto` is rejected too (it may skip painting the opener); inherit/revert depend
// on an ancestor we cannot see, so they fail closed as well.
function keywordViolation(prop, value, defs, safe) {
  const candidates = resolveCandidates(value, defs);
  if (candidates === null) return `${prop}:${value} cannot be resolved (var() undefined, cyclic or unbalanced)`;
  const bad = candidates.find((candidate) => !safe.includes(candidate));
  return bad === undefined ? null : `${prop}:${value} can hide the opener (resolves to "${bad}")`;
}

const NAMED_OPAQUE = new Set(["black", "white", "red", "green", "blue", "gray", "grey", "silver", "yellow", "orange", "purple", "navy", "teal", "maroon", "lime", "aqua", "fuchsia", "olive"]);

// Colors that are provably fully opaque: hex (3/6 digits, or 4/8 digits ending in full alpha), a short
// list of opaque named colors, and rgb()/hsl()/hwb() whose alpha is a plain number/percentage >= 1.
// transparent, currentcolor, var(), calc(), relative colors, color-mix(), lab() etc. all fail closed.
function isOpaqueColor(token) {
  const text = token.trim();
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/.test(text)) return true;
  if (/^#[0-9a-f]{3}f$/.test(text) || /^#[0-9a-f]{6}ff$/.test(text)) return true;
  if (NAMED_OPAQUE.has(text)) return true;
  const terms = readTerms(text);
  const fn = terms !== null && terms.length === 1 && terms[0].args !== null ? terms[0] : null;
  if (!fn || !["rgb", "rgba", "hsl", "hsla", "hwb"].includes(fn.name)) return false;
  const inner = text.slice(text.indexOf("(") + 1, -1);
  if (/\b(?:var|calc|env|attr|from|min|max|clamp)\b/.test(inner)) return false;
  let alpha = null;
  if (inner.includes("/")) {
    alpha = inner.slice(inner.indexOf("/") + 1).trim();
  } else if (fn.args.length === 4) {
    alpha = fn.args[3];
  } else if (fn.args.length !== 3 && !/^[^,]+$/.test(inner)) {
    return false;
  }
  if (alpha === null) return true;
  const factor = opacityFactor(alpha);
  return factor !== null && factor >= 1;
}

// One gradient argument is either configuration (direction, shape, position, `in <space>`), a bare
// color hint (a single position), or a color stop (opaque color + up to two positions).
const GRADIENT_CONFIG = /^(?:to\s|from\s|at\s|in\s|circle\b|ellipse\b|closest-|farthest-|[+-]?\.?\d)/;
function gradientArgSafe(arg) {
  const text = arg.trim();
  if (!text) return false;
  if (GRADIENT_CONFIG.test(text) && /^[a-z0-9\s.%+\-/]+$/.test(text)) return true;
  const terms = readTerms(text);
  if (terms === null || terms.length < 1 || terms.length > 3) return false;
  return isOpaqueColor(terms[0].text) && terms.slice(1).every((term) => parseNumeric(term.text) !== null);
}

// A mask image layer is acceptable only when it is `none` or a gradient whose every color stop is
// provably fully opaque (an opaque gradient masks nothing). url(), image-set(), var() and everything
// else are unprovable and fail closed.
function maskLayerSafe(layer) {
  const terms = readTerms(layer.trim());
  if (terms === null || terms.length !== 1) return false; // extra terms: mode/size/repeat can hide
  const [term] = terms;
  if (term.args === null) return term.name === "none";
  if (!/^(?:repeating-)?(?:linear|radial|conic)-gradient$/.test(term.name)) return false;
  return term.args.length >= 2 && term.args.every(gradientArgSafe);
}

const MASK_PROP = /^(?:-webkit-)?mask(?:-|$)/;
const MASK_IMAGE_PROP = /^(?:(?:-webkit-)?mask(?:-image)?|(?:-webkit-)?mask-border(?:-source)?|-webkit-mask-box-image(?:-source)?)$/;
function maskViolation(prop, value) {
  if (value === "initial" || value === "unset") return null;
  if (MASK_IMAGE_PROP.test(prop)) {
    const layers = splitTopLevelCommas(value);
    return layers.every(maskLayerSafe) ? null : `${prop}:${value} can mask the opener away (only none / fully opaque gradients are provable)`;
  }
  return `${prop}:${value} changes the mask geometry/mode and cannot be proven non-hiding`;
}

const PAGE_DEFS = collectCustomProperties(css, html);

// All value-level "present but invisible" violations in one opener rule body.
function hidingViolations(body, defs = PAGE_DEFS) {
  const found = [];
  for (const { prop, value } of declarationList(body)) {
    let problem = null;
    if (MASK_PROP.test(prop)) problem = maskViolation(prop, value);
    else if (prop === "content-visibility") problem = keywordViolation(prop, value, defs, ["visible", "initial", "unset"]);
    else if (prop === "visibility") problem = keywordViolation(prop, value, defs, ["visible", "initial", "unset"]);
    else if (prop === "opacity") problem = opacityViolation(value);
    else if (prop === "clip-path" || prop === "-webkit-clip-path") problem = clipPathViolation(value);
    else if (prop === "transform" || prop === "-webkit-transform" || prop === "scale") problem = scaleViolation(prop, value);
    else if (prop === "filter" || prop === "-webkit-filter") problem = filterViolation(value);
    if (problem) found.push(problem);
  }
  return found;
}

// Custom properties the self-test pretends the stylesheet defines (name -> every definition seen).
const TEST_DEFS = new Map([["--defd", ["hidden"]], ["--ok", ["visible"]], ["--cyc", ["var(--cyc)"]]]);

test("guard self-test: hiding mutations fail, clean opener declarations pass", () => {
  const hides = [
    "opacity:0", "opacity: 0.0", "opacity:0.01", "opacity:0.01 !important", "opacity: .5",
    "opacity:0.5 !important", "opacity:0 !important", "opacity: 1%", "opacity:var(--x)",
    "display:flex; opacity:0.01",
    "clip-path:inset(100%)", "clip-path: inset(100% 100% 100% 100%)", "clip-path:inset(50% 50%)",
    "clip-path:inset(0 0 100% 0)", "clip-path:inset(0 100% 0 0)", "-webkit-clip-path:inset(100%)",
    "clip-path:circle(0)", "clip-path:circle(0 at 50% 50%)", "clip-path:circle(0%)", "clip-path:ellipse(0 0)",
    "clip-path:ellipse(0px 0px at 50% 50%)", "clip-path:polygon(0 0, 0 0, 0 0)", "clip-path:polygon(0 0, 100% 0)",
    "clip-path:url(#gone)", "clip-path:inset(1px)",
    "transform:scale(0)", "transform: scale(0, 0)", "transform:scale(0.0)", "transform:scaleX(0)",
    "transform:scaleY(0)", "transform:scale(1, 0)", "transform:scale(0, 1)", "transform:translateY(2px) scale(0)",
    "transform:scale3d(0, 1, 1)", "scale:0", "scale: 0 1",
    // ff5 (E2-A/B/C): vendor-prefixed transform, nested calc()/var(), scale property, matrix collapse.
    "-webkit-transform:scale(0)", "-webkit-transform:scale(calc(0))", "transform:scale(calc(0))",
    "transform:scale(var(--factor,0))", "transform:translateY(2px) scale(calc(0))", "scale:calc(0)", "scale:var(--x)",
    "transform:matrix(0,0,0,0,0,0)", "transform:matrix(1,0,0,0,0,0)",
    "transform:matrix3d(0,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1)",
    "transform:matrix(0,0,0,1,0,0)", "transform:matrix(var(--a),0,0,1,0,0)", "transform:matrix(1,0,0,calc(0),0,0)",
    "transform:matrix3d(1,0,0,0, 0,0,0,0, 0,0,1,0, 0,0,0,1)", "transform:matrix3d(1,0,0,0, 0,var(--m),0,0, 0,0,1,0, 0,0,0,1)",
    "transform:scale3d(var(--x),1,1)", "transform:scale3d(1,calc(0),1)", "transform:scaleX(calc(0))", "transform:scaleY(var(--y,0))",
    "transform:scale(1) scale(calc(0))", "transform:scale(1)scale(0)", "transform:translateY(calc(1px + 2px)) scale(0)",
    "transform:scale(calc(var(--a) * 0))", "transform:scale(0px)", "transform:var(--t)", "transform:inherit", "transform:scale(calc(0)",
    "scale:inherit", "scale:1 calc(0)", "scale:calc(1 + 2) 0", "scale:0 0 1",
    "filter:opacity(0)", "filter:opacity(0%)", "filter:opacity(0.0)", "filter:blur(1px) opacity(0)",
    "filter:opacity(0) blur(1px)", "filter:brightness(1) opacity(0.01) contrast(1)", "-webkit-filter:opacity(0)",
    // ff6 (seat3 F1): transparent / unprovable mask images hide the opener.
    "mask-image:linear-gradient(transparent, transparent)", "-webkit-mask-image:linear-gradient(to bottom, #000, transparent)",
    "mask:linear-gradient(rgba(0,0,0,0), #000)", "-webkit-mask:linear-gradient(#0000, #000)", "mask-image:linear-gradient(#0000,#000)",
    "mask-image:url(#m)", "mask-image:url(m.svg)", "-webkit-mask-image:url(m.png)", "mask-image:var(--m)", "mask-image:var(--m, none)",
    "mask:radial-gradient(circle, transparent 0, #000 100%)", "mask-image:linear-gradient(rgb(0 0 0 / 0), #000)",
    "mask-image:linear-gradient(rgba(0,0,0,.5), #000)", "mask-image:linear-gradient(hsl(0 0% 0% / 0), #000)",
    "mask-image:linear-gradient(#000, #000), url(#m)", "mask-image:linear-gradient(#000, transparent), none",
    "mask-image:linear-gradient(currentcolor, #000)", "mask-image:linear-gradient(var(--c), #000)",
    "mask-image:linear-gradient(#000, #000", "mask-image:image-set(url(m.png) 1x)", "mask-image:conic-gradient(from 0deg, #fff0, #000)",
    "mask:linear-gradient(#000, #000) no-repeat 0 0 / 0 0", "mask:url(m.svg) no-repeat center", "-webkit-mask-box-image:url(m.png)",
    "mask-size:0", "mask-repeat:no-repeat", "mask-mode:luminance", "-webkit-mask-size:0 0", "mask-border-source:url(m.png)",
    // ff6 (seat3 F2): content-visibility / visibility dispatched with var() fallback resolution.
    "content-visibility:hidden", "content-visibility:HIDDEN !important", "content-visibility:auto", "content-visibility:var(--x, hidden)",
    "content-visibility: var(--x,hidden)", "content-visibility:var(--x)", "content-visibility:var(--a, var(--b, hidden))",
    "content-visibility:var(--defd, visible)", "content-visibility:var(--cyc, visible)", "content-visibility:var(--x, visible",
    "content-visibility:inherit", "content-visibility:var(--x, auto)", "content-visibility:var(--defd)",
    "visibility:var(--x, hidden)", "visibility:hidden", "visibility:collapse", "visibility:var(--defd, visible)", "visibility:var(--x)",
  ];
  for (const decls of hides) {
    assert.ok(hidingViolations(decls, TEST_DEFS).length > 0, `guard must fail for { ${decls} }`);
  }
  const clean = [
    "display:flex", "opacity:1", "opacity: 1.0 !important", "opacity:100%", "opacity:1 !important",
    "clip-path:none", "clip-path:inset(0)", "clip-path: inset(0px 0px 0px 0px)", "clip-path:inset(0% 0)",
    "clip-path:inset(0 round 8px)", "-webkit-clip-path:none",
    "transform:none", "transform:scale(1)", "transform:scale(0.98)", "transform:translateY(1px)", "transform:scaleX(1) scaleY(1)",
    // ff5: plain non-zero scale/matrix values and the none/initial/unset keywords stay clean.
    "-webkit-transform:none", "-webkit-transform:scale(1)", "transform:matrix(1,0,0,1,0,0)", "transform:matrix(0.98, 0, 0, 0.98, 0, 0)",
    "transform:matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1)", "transform:translateY(2px) scale(0.98)", "transform:initial",
    "scale:none", "scale:1 1", "scale:initial", "scale:unset", "scale:0.98", "scale:50% 50%", "transform:scale(1, 0.98)",
    "filter:none", "filter:opacity(1)", "filter:opacity(100%)", "filter:blur(0) drop-shadow(0 1px 2px #000)",
    "min-height:44px; max-width:100%; opacity:1; filter:none; clip-path:none",
    "mask:none", "mask-image:none", "-webkit-mask-image:none", "-webkit-mask:none", "mask-image:initial", "mask-image:unset",
    "mask-image:linear-gradient(#000, #000)", "-webkit-mask-image:linear-gradient(to bottom, rgba(0,0,0,1), rgb(0 0 0 / 100%))",
    "mask-image:linear-gradient(black, white)", "mask:linear-gradient(#000000ff, #000f)", "mask-image:none, none",
    "mask-image:radial-gradient(circle at 50% 50%, #fff 0, #fff 100%)", "mask-image:linear-gradient(180deg, #000 0%, 50%, #000 100%)",
    "mask-size:initial", "mask-repeat:unset",
    "content-visibility:visible", "content-visibility:initial", "content-visibility:unset", "content-visibility:var(--undef, visible)",
    "content-visibility:var(--ok, visible)", "content-visibility:var(--ok)", "content-visibility:var(--undef, var(--ok, visible))",
    "visibility:visible", "visibility:var(--v, visible)", "visibility:var(--ok, visible)",
  ];
  for (const decls of clean) {
    assert.deepEqual(hidingViolations(decls, TEST_DEFS), [], `guard must pass for { ${decls} }`);
  }
});

test("mobile opener rules never hide or disable the openers (visibility/opacity/pointer-events/display)", () => {
  const rules = openerRules(mobileBlock(css));
  assert.ok(rules.length >= 3, "expected mobile rules covering header-actions and the fullscreen opener");
  for (const rule of rules) {
    const where = rule.selectors.join(", ");
    assert.deepEqual(hidingViolations(rule.body), [], `${where}: value-level hiding (opacity/clip-path/scale/filter)`);
    assert.doesNotMatch(rule.body, /visibility\s*:\s*(?:hidden|collapse)/i, `${where}: visibility:hidden hides the opener`);
    assert.doesNotMatch(rule.body, /opacity\s*:\s*0(?:\.0+)?\s*(?:!important\s*)?(?:;|$)/i, `${where}: opacity:0 hides the opener`);
    assert.doesNotMatch(rule.body, /pointer-events\s*:\s*none/i, `${where}: pointer-events:none makes the opener untappable`);
    assert.doesNotMatch(rule.body, /display\s*:\s*none/i, `${where}: display:none removes the opener`);
    assert.doesNotMatch(rule.body, /(?:^|[;\s])(?:height|max-height|width|max-width)\s*:\s*0(?:px)?\s*(?:!important\s*)?(?:;|$)/i, `${where}: zero-size box`);
    assert.doesNotMatch(rule.body, /font-size\s*:\s*0(?:px|rem|em)?\s*(?:!important\s*)?(?:;|$)/i, `${where}: zero font-size`);
  }
});

test("mobile openers keep a tappable size (min-height >= 36px or equivalent vertical padding)", () => {
  const rules = parseRules(mobileBlock(css));
  for (const cls of [".cram-open-study", ".fsr-open-study"]) {
    const matching = rules.filter((rule) => rule.selectors.some((s) => s.includes(cls) && !INTENTIONALLY_HIDDEN.test(s)));
    assert.ok(matching.length > 0, `${cls} needs an explicit mobile rule`);
    const tappable = matching.some((rule) => {
      const minHeight = px(rule.decls["min-height"]);
      if (minHeight !== null) return minHeight >= 36;
      const pad = rule.decls.padding ? rule.decls.padding.split(/\s+/).map(px) : [];
      const top = px(rule.decls["padding-top"]) ?? pad[0];
      const bottom = px(rule.decls["padding-bottom"]) ?? (pad.length >= 3 ? pad[2] : pad[0]);
      return top != null && bottom != null && top + bottom >= 20; // + ~16px of text >= 36px
    });
    assert.ok(tappable, `${cls} mobile rule must keep min-height >= 36px (or >= 20px vertical padding)`);
    for (const rule of matching) {
      const minHeight = px(rule.decls["min-height"]);
      assert.ok(minHeight === null || minHeight >= 36, `${cls}: min-height ${rule.decls["min-height"]} is below the tap target`);
    }
  }
});

test("320px layout guard: header-actions wraps and opener rules cap their width", () => {
  const mobile = mobileBlock(css);
  const rules = parseRules(mobile);
  const headerActions = rules.filter((rule) => rule.selectors.includes(".header-actions"));
  assert.ok(headerActions.some((rule) => /^wrap(?:-reverse)?$/.test(rule.decls["flex-wrap"] || "")), ".header-actions must flex-wrap on phones");
  assert.ok(headerActions.every((rule) => !/^(?:nowrap)$/.test(rule.decls["flex-wrap"] || "")), ".header-actions must never be nowrap");
  for (const cls of [".cram-open-study", ".fsr-open-study", ".cram-open-btn", ".fsr-open-btn"]) {
    const matching = rules.filter((rule) => rule.selectors.some((s) => s.includes(cls)));
    assert.ok(matching.length > 0, `${cls} needs a mobile rule`);
    assert.ok(
      matching.some((rule) => rule.decls["max-width"] === "100%"),
      `${cls} must set max-width:100% in the mobile block so 320px cannot overflow horizontally`,
    );
    for (const rule of matching) {
      assert.ok(
        !/^(?:\d+(?:\.\d+)?)px$/.test(rule.decls["min-width"] || "") || px(rule.decls["min-width"]) <= 280,
        `${cls}: fixed min-width above 280px would overflow a 320px viewport`,
      );
      assert.ok(
        !/^(?:\d+(?:\.\d+)?)px$/.test(rule.decls.width || "") || px(rule.decls.width) <= 280,
        `${cls}: fixed width above 280px would overflow a 320px viewport`,
      );
    }
  }
});
