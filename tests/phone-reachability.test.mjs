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

// CSS identifiers may be written with escapes (sc\61le == scale, \74ransform == transform, .fsr-open-st\75dy).
// Every selector, property, function and keyword is decoded BEFORE any matching. `\` + 1-6 hex digits
// (+ one optional whitespace) is a code point; `\` + any other character is that character.
function decodeCssEscapes(text) {
  return String(text).replace(/\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?|([^\n\r\f0-9a-fA-F]))/g, (_m, hex, ch) => {
    if (hex === undefined) return ch;
    const cp = parseInt(hex, 16);
    return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? "\ufffd" : String.fromCodePoint(cp);
  });
}

// Minimal CSS rule reader for the (flat) mobile block: [{ selectors, body, decls }].
// selectors, body and decls are all escape-decoded; body is the decoded declaration text.
function parseRules(block) {
  const rules = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let match;
  while ((match = re.exec(block))) {
    const selectorText = decodeCssEscapes(match[1].replace(/\/\*[\s\S]*?\*\//g, "")).trim();
    if (!selectorText || selectorText.startsWith("@")) continue;
    const decls = {};
    for (const part of match[2].replace(/\/\*[\s\S]*?\*\//g, "").split(";")) {
      const idx = part.indexOf(":");
      if (idx < 0) continue;
      decls[decodeCssEscapes(part.slice(0, idx)).trim().toLowerCase()] = decodeCssEscapes(part.slice(idx + 1)).replace(/!\s*important/i, "").trim().toLowerCase();
    }
    rules.push({
      selectors: splitTopLevelCommas(selectorText).filter(Boolean),
      body: decodeCssEscapes(match[2]),
      decls,
    });
  }
  return rules;
}

const OPENER_SELECTOR = /\.fsr-open-study|\.cram-open-study|\.fsr-open-btn|\.cram-open-btn|\.header-actions|\.workspace-actions|#(?:fsrOpenBtn|fsrOpenStudyBtn|cramOpenBtn|cramOpenStudyBtn)\b/;
// Shuffle/Reset (display:none) and the swipe-replaced Prev/Next bar are intentionally hidden on phones.
const INTENTIONALLY_HIDDEN = /#shuffleBtn|#resetBtn|\.nav-buttons/;

// The subject of a complex selector is its last compound (what the rule actually styles):
// ".workspace-actions:has(.nav-buttons)" -> ".workspace-actions:has(.nav-buttons)",
// "#flashcardsWorkspace .workspace-actions .nav-buttons" -> ".nav-buttons".
function subjectCompound(selector) {
  let depth = 0;
  let current = "";
  let last = "";
  for (const ch of selector) {
    if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth -= 1;
    if (depth === 0 && /[\s>+~]/.test(ch)) {
      if (current) last = current;
      current = "";
    } else {
      current += ch;
    }
  }
  return current || last;
}

// A selector is exempt only when its SUBJECT is an intentionally hidden control itself. A rule whose
// subject is an ancestor/opener (".workspace-actions:has(.nav-buttons)", ".workspace-actions:not(.nav-buttons)",
// ".workspace-actions.nav-buttons", ":is(.nav-buttons, .workspace-actions)") can hide the opener and stays in scope.
function targetsOnlyHiddenControl(selector) {
  const subject = subjectCompound(selector);
  let topLevel = subject; // hidden-control token must sit outside :has()/:is()/:not()
  for (let prev = ""; prev !== topLevel; ) {
    prev = topLevel;
    topLevel = topLevel.replace(/\([^()]*\)/g, "");
  }
  return INTENTIONALLY_HIDDEN.test(topLevel) && !OPENER_SELECTOR.test(subject);
}

function openerRules(block) {
  return parseRules(block)
    .map((rule) => ({ ...rule, selectors: rule.selectors.filter((s) => OPENER_SELECTOR.test(s) && !targetsOnlyHiddenControl(s)) }))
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
        prop: decodeCssEscapes(part.slice(0, idx)).trim().toLowerCase(),
        value: decodeCssEscapes(part.slice(idx + 1)).replace(/!\s*important\s*$/i, "").trim().toLowerCase(),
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

// --- ff7 (seat3 D1/D5): transform reachability ----------------------------------------------------
// Every transform/scale/translate/rotate value is reduced to a 2D affine matrix {a,b,c,d,e,f} (x' = ax + cy + e,
// y' = bx + dy + f). The opener must stay provably reachable: the linear part may not collapse (determinant /
// smallest singular value), and the net displacement must stay bounded. Anything unprovable fails closed.
const MIN_EFFECTIVE_SCALE = 0.5; // smallest singular value of the linear part (opener never shrinks below half size)
const MAX_TRANSLATE_PX = 64; // largest net displacement of the opener
const IDENTITY = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

// m * n (n is applied first).
const multiplyAffine = (m, n) => ({
  a: m.a * n.a + m.c * n.b,
  b: m.b * n.a + m.d * n.b,
  c: m.a * n.c + m.c * n.d,
  d: m.b * n.c + m.d * n.d,
  e: m.a * n.e + m.c * n.f + m.e,
  f: m.b * n.e + m.d * n.f + m.f,
});

const plainNumber = (token) => {
  const parsed = token === undefined ? null : parseNumeric(token);
  return parsed !== null && parsed.unit === "" && Number.isFinite(parsed.n) ? parsed.n : null;
};
// <number> | <percentage> -> factor; units, calc(), var() -> null.
const scaleFactor = (token) => {
  const parsed = token === undefined ? null : parseNumeric(token);
  if (parsed === null || !Number.isFinite(parsed.n)) return null;
  return parsed.unit === "" ? parsed.n : parsed.unit === "%" ? parsed.n / 100 : null;
};
// <length> -> px (0, px, rem/em at 16px); %, vw, calc(), var(), exponents -> null.
const lengthPx = (token) => {
  const parsed = token === undefined ? null : parseNumeric(token);
  if (parsed === null || !Number.isFinite(parsed.n)) return null;
  if (parsed.unit === "") return parsed.n === 0 ? 0 : null;
  if (parsed.unit === "px") return parsed.n;
  return parsed.unit === "rem" || parsed.unit === "em" ? parsed.n * 16 : null;
};
const ANGLE_TO_RAD = { deg: Math.PI / 180, grad: Math.PI / 200, rad: 1, turn: 2 * Math.PI };
const angleRad = (token) => {
  const parsed = token === undefined ? null : parseNumeric(token);
  if (parsed === null || !Number.isFinite(parsed.n)) return null;
  if (parsed.unit === "") return parsed.n === 0 ? 0 : null;
  return ANGLE_TO_RAD[parsed.unit] !== undefined ? parsed.n * ANGLE_TO_RAD[parsed.unit] : null;
};

// One transform function -> affine matrix, or null when it is not provably reachable/computable.
function transformTermAffine(name, args) {
  const make = (a = 1, b = 0, c = 0, d = 1, e = 0, f = 0) => ({ a, b, c, d, e, f });
  const all = (values) => values.every((v) => v !== null);
  if (name === "scale" || name === "scale3d") {
    const want = name === "scale" ? [1, 2] : [3];
    if (!want.includes(args.length)) return null;
    const x = scaleFactor(args[0]);
    const y = args.length === 1 ? x : scaleFactor(args[1]);
    const z = name === "scale3d" ? scaleFactor(args[2]) : 0;
    return all([x, y, z]) ? make(x, 0, 0, y) : null;
  }
  if (name === "scalex") return args.length === 1 && scaleFactor(args[0]) !== null ? make(scaleFactor(args[0])) : null;
  if (name === "scaley") return args.length === 1 && scaleFactor(args[0]) !== null ? make(1, 0, 0, scaleFactor(args[0])) : null;
  if (name === "scalez") return args.length === 1 && scaleFactor(args[0]) !== null ? make() : null;
  if (name === "translate" || name === "translate3d") {
    const want = name === "translate" ? [1, 2] : [3];
    if (!want.includes(args.length)) return null;
    const x = lengthPx(args[0]);
    const y = args.length === 1 ? 0 : lengthPx(args[1]);
    const z = name === "translate3d" ? lengthPx(args[2]) : 0;
    return all([x, y, z]) ? make(1, 0, 0, 1, x, y) : null;
  }
  if (name === "translatex") return args.length === 1 && lengthPx(args[0]) !== null ? make(1, 0, 0, 1, lengthPx(args[0]), 0) : null;
  if (name === "translatey") return args.length === 1 && lengthPx(args[0]) !== null ? make(1, 0, 0, 1, 0, lengthPx(args[0])) : null;
  if (name === "translatez") return args.length === 1 && lengthPx(args[0]) !== null ? make() : null;
  if (name === "rotate" || name === "rotatez") {
    const t = args.length === 1 ? angleRad(args[0]) : null;
    return t === null ? null : make(Math.cos(t), Math.sin(t), -Math.sin(t), Math.cos(t));
  }
  if (name === "rotatex" || name === "rotatey") {
    const t = args.length === 1 ? angleRad(args[0]) : null; // edge-on rotation projects to cos(t) (no perspective allowed)
    if (t === null) return null;
    return name === "rotatex" ? make(1, 0, 0, Math.cos(t)) : make(Math.cos(t), 0, 0, 1);
  }
  if (name === "skew" || name === "skewx" || name === "skewy") {
    if (args.length < 1 || args.length > (name === "skew" ? 2 : 1)) return null;
    const ax = angleRad(args[0]);
    const ay = name === "skew" && args.length === 2 ? angleRad(args[1]) : 0;
    if (ax === null || ay === null) return null;
    if (name === "skewy") return make(1, Math.tan(ax), 0, 1);
    return make(1, Math.tan(ay), Math.tan(ax), 1);
  }
  if (name === "matrix") {
    if (args.length !== 6) return null;
    const v = args.map(plainNumber);
    return all(v) ? make(...v) : null;
  }
  if (name === "matrix3d") {
    if (args.length !== 16) return null;
    const v = args.map(plainNumber);
    // Perspective components must be the identity; otherwise the projected footprint is unprovable.
    if (!all(v) || v[3] !== 0 || v[7] !== 0 || v[11] !== 0 || v[15] !== 1) return null;
    return make(v[0], v[1], v[4], v[5], v[12], v[13]);
  }
  return null; // perspective(), rotate3d(), var(), calc(), unknown functions ...
}

// transform / -webkit-transform / scale / translate / rotate value -> { matrix } or { problem }.
function transformAffine(prop, value) {
  const terms = readTerms(value);
  if (terms === null) return { problem: `${prop}:${value} has unbalanced parentheses (unprovable)` };
  if (terms.length === 1 && terms[0].args === null && ["none", "initial", "unset"].includes(terms[0].name)) return { matrix: IDENTITY };
  const unprovable = { problem: `${prop}:${value} cannot be proven to keep the opener reachable` };
  if (prop === "scale") {
    if (terms.length < 1 || terms.length > 3) return unprovable;
    const f = terms.map((term) => scaleFactor(term.text));
    return f.every((v) => v !== null) ? { matrix: { ...IDENTITY, a: f[0], d: f.length > 1 ? f[1] : f[0] } } : unprovable;
  }
  if (prop === "translate") {
    if (terms.length < 1 || terms.length > 3) return unprovable;
    const l = terms.map((term) => lengthPx(term.text));
    return l.every((v) => v !== null) ? { matrix: { ...IDENTITY, e: l[0], f: l.length > 1 ? l[1] : 0 } } : unprovable;
  }
  if (prop === "rotate") {
    // rotate: <angle> | [x|y|z] <angle>
    if (terms.length < 1 || terms.length > 2) return unprovable;
    const axis = terms.length === 2 ? terms[0].text : "z";
    const t = angleRad(terms[terms.length - 1].text);
    if (t === null || !["x", "y", "z"].includes(axis)) return unprovable;
    const matrix = axis === "x" ? { ...IDENTITY, d: Math.cos(t) } : axis === "y" ? { ...IDENTITY, a: Math.cos(t) } : transformTermAffine("rotate", [terms[terms.length - 1].text]);
    return { matrix };
  }
  let matrix = IDENTITY;
  for (const { name, args, text } of terms) {
    if (args === null) return { problem: `${prop}:${value} has unprovable term "${text}"` };
    const affine = transformTermAffine(name, args);
    if (affine === null) return { problem: `${prop}:${value} has term "${text}" that cannot be proven reachable (zero/var()/calc()/unknown)` };
    matrix = multiplyAffine(matrix, affine);
  }
  return { matrix };
}

// Linear part must not collapse (determinant, via smallest singular value) and the net move must stay bounded.
function geometryViolation(label, m) {
  const det = m.a * m.d - m.b * m.c;
  const sum = m.a * m.a + m.b * m.b + m.c * m.c + m.d * m.d;
  const spread = Math.sqrt(Math.max(0, sum * sum - 4 * det * det));
  const largest = Math.sqrt((sum + spread) / 2);
  const smallest = largest === 0 ? 0 : Math.abs(det) / largest;
  if (!Number.isFinite(smallest) || smallest < MIN_EFFECTIVE_SCALE - 1e-9) {
    return `${label} shrinks/flattens the opener (determinant ${det}, minimum effective scale ${smallest} < ${MIN_EFFECTIVE_SCALE})`;
  }
  const moved = Math.hypot(m.e, m.f);
  if (!Number.isFinite(moved) || moved > MAX_TRANSLATE_PX + 1e-9) {
    return `${label} moves the opener ${moved}px (> ${MAX_TRANSLATE_PX}px), possibly out of reach`;
  }
  return null;
}

// Every transform-family declaration in a rule: each one alone, then (when several) composed in CSS order
// translate -> rotate -> scale -> transform, because they stack on one element.
function transformViolations(decls) {
  const order = { translate: 0, rotate: 1, scale: 2, transform: 3, "-webkit-transform": 3 };
  const family = decls.filter(({ prop }) => prop in order);
  const found = [];
  const matrices = [];
  for (const { prop, value } of family) {
    const result = transformAffine(prop, value);
    const problem = result.problem || geometryViolation(`${prop}:${value}`, result.matrix);
    if (problem) found.push(problem);
    else matrices.push({ rank: order[prop], matrix: result.matrix, text: `${prop}:${value}` });
  }
  if (found.length === 0 && matrices.length > 1) {
    const combined = matrices
      .sort((x, y) => x.rank - y.rank)
      .reduce((acc, { matrix }) => multiplyAffine(acc, matrix), IDENTITY);
    const problem = geometryViolation(`combined ${matrices.map((entry) => entry.text).join(" + ")}`, combined);
    if (problem) found.push(problem);
  }
  return found;
}

// ff7 (seat3 D3): filter. Every stage must be a known, provably non-hiding function; url(), unknown
// functions, inherit/revert and unresolved var() fail closed. A lone var() is resolved through every
// definition/fallback (resolveCandidates) and each candidate must itself be safe.
function filterStageViolation(name, args) {
  const arg = args.length === 1 ? args[0] : null;
  if (name === "opacity") {
    const factor = arg === null ? null : opacityFactor(arg);
    return factor !== null && factor >= 1 ? null : `opacity(${args.join(",")}) fades the opener out`;
  }
  if (name === "brightness" || name === "contrast") {
    const factor = arg === null ? null : scaleFactor(arg);
    return factor !== null && factor >= 0.5 ? null : `${name}(${args.join(",")}) can blank the opener out`;
  }
  if (name === "blur") {
    const px = arg === null ? null : lengthPx(arg);
    return px !== null && px >= 0 && px <= 2 ? null : `blur(${args.join(",")}) can smear the opener away`;
  }
  if (name === "grayscale" || name === "sepia" || name === "invert" || name === "saturate") {
    return arg === "" || (arg !== null && scaleFactor(arg) !== null) ? null : `${name}(${args.join(",")}) is not provably numeric`;
  }
  if (name === "hue-rotate") return arg === "" || (arg !== null && angleRad(arg) !== null) ? null : `hue-rotate(${args.join(",")}) is not provably numeric`;
  if (name === "drop-shadow") return arg ? null : "drop-shadow() is malformed"; // adds a shadow; never hides the element
  return `${name}(...) is unknown/unprovable (url(), var() ...)`;
}

function filterViolation(prop, value, defs) {
  const candidates = resolveCandidates(value, defs);
  if (candidates === null) return `${prop}:${value} cannot be resolved (var() undefined, cyclic or unbalanced)`;
  for (const candidate of candidates) {
    const terms = readTerms(candidate);
    if (terms === null || terms.length === 0) return `${prop}:${value} is unbalanced or empty (unprovable)`;
    if (terms.length === 1 && terms[0].args === null && ["none", "initial", "unset"].includes(terms[0].name)) continue;
    for (const { name, args, text } of terms) {
      if (args === null) return `${prop}:${value} has unprovable keyword "${text}" (inherit/revert/...)`;
      const problem = filterStageViolation(name, args);
      if (problem) return `${prop}:${value} can hide the opener: ${problem}`;
    }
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
    const text = decodeCssEscapes(source.replace(/\/\*[\s\S]*?\*\//g, ""));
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
// `content-visibility:auto` is permitted (ff7 D4: the browser still paints an on-screen opener); inherit/revert depend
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
    else if (prop === "content-visibility") problem = keywordViolation(prop, value, defs, ["visible", "auto", "initial", "unset"]);
    else if (prop === "visibility") problem = keywordViolation(prop, value, defs, ["visible", "initial", "unset"]);
    else if (prop === "opacity") problem = opacityViolation(value);
    else if (prop === "clip-path" || prop === "-webkit-clip-path") problem = clipPathViolation(value);
    else if (prop === "filter" || prop === "-webkit-filter") problem = filterViolation(prop, value, defs);
    if (problem) found.push(problem);
  }
  found.push(...transformViolations(declarationList(body))); // transform/scale/translate/rotate: per declaration + composed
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
    "content-visibility:hidden", "content-visibility:HIDDEN !important", "content-visibility:var(--x, hidden)",
    "content-visibility: var(--x,hidden)", "content-visibility:var(--x)", "content-visibility:var(--a, var(--b, hidden))",
    "content-visibility:var(--defd, visible)", "content-visibility:var(--cyc, visible)", "content-visibility:var(--x, visible",
    "content-visibility:inherit", "content-visibility:var(--defd)",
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
    const matching = rules.filter((rule) => rule.selectors.some((s) => s.includes(cls) && !targetsOnlyHiddenControl(s)));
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

// ---------------------------------------------------------------------------
// PR #6 fix-forward 7 (seat3 retest D1-D6): fail-first regression tests.
// ---------------------------------------------------------------------------

const ff7Hides = (decls, defs = TEST_DEFS) => assert.ok(hidingViolations(decls, defs).length > 0, `guard must fail for { ${decls} }`);
const ff7Clean = (decls, defs = TEST_DEFS) => assert.deepEqual(hidingViolations(decls, defs), [], `guard must pass for { ${decls} }`);

test("ff7 D1: matrix()/matrix3d() are judged by determinant, not diagonals", () => {
  for (const d of [
    "transform:matrix(1,1,1,1,0,0)", "transform:matrix(2,1,2,1,0,0)", "transform:matrix(1,0,1,0,0,0)",
    "transform:matrix(0.5,0.5,0.5,0.5,0,0)", "transform:matrix(1,2,0.5,1,0,0)",
    "transform:matrix3d(1,1,0,0, 1,1,0,0, 0,0,1,0, 0,0,0,1)",
    "-webkit-transform:matrix(1,1,1,1,0,0)",
  ]) ff7Hides(d);
  for (const d of [
    "transform:matrix(0,1,-1,0,0,0)", "transform:matrix(0,-1,1,0,0,0)", "transform:matrix(-1,0,0,1,0,0)",
    "transform:matrix(1,0.2,-0.2,1,0,0)",
    "transform:matrix3d(0,1,0,0, -1,0,0,0, 0,0,1,0, 0,0,0,1)",
  ]) ff7Clean(d);
});

test("ff7 D2: CSS hex escapes are decoded before property/function/keyword matching", () => {
  for (const d of [
    "transform:sc\\61le(0)", "trans\\66orm:scale(0)", "\\74ransform:scale(0)", "opac\\69ty:0", "opacity:\\30", "OPAC\\49TY:0",
    "m\\61sk-image:linear-gradient(transparent, transparent)", "-webkit-m\\61sk-image:url(m.png)", "m\\61sk-image:url(m.png)",
    "cl\\69p-path:inset(100%)", "f\\69lter:opacity(0)", "filter:\\6fpacity(0)", "v\\69sibility:hidden", "visibility:h\\69dden",
    "content-v\\69sibility:hidden", "opacity:0 !\\69mportant", "tr\\61nsform:sc\\61le(0.001)",
  ]) ff7Hides(d);
  ff7Clean("opac\\69ty:1");
  ff7Clean("trans\\66orm:scale(1)");
  // Escaped selectors and escaped properties inside an opener rule body.
  const block = ".fsr-open-st\\75 dy{ opac\\69ty:0 }\n#fsrOpenBtn{ d\\69splay:none }";
  const rules = openerRules(block);
  assert.equal(rules.length, 2, "escaped opener selectors must still be recognised as opener rules");
  assert.ok(hidingViolations(rules[0].body).length > 0, "escaped opacity:0 must be flagged on the opener rule");
  assert.match(rules[1].body, /display\s*:\s*none/i, "rule body must expose decoded display:none");
});

test("ff7 D3: filter fails closed on unresolved/hiding values, resolves provably safe ones", () => {
  for (const d of [
    "filter:var(--x)", "-webkit-filter:var(--x)", "filter:inherit", "-webkit-filter:inherit", "filter:revert", "filter:revert-layer",
    "filter:url(#hide)", "-webkit-filter:url(#hide)", "filter:url(#hide) blur(0)", "filter:var(--hidef)", "filter:var(--nope, opacity(0))",
    "filter:var(--x, url(#h))", "filter:opacity(var(--o))", "filter:blur(var(--b))", "filter:brightness(0)", "filter:contrast(0)",
    "filter:blur(100px)", "filter:opacity(calc(0))", "filter:bogus(1)", "filter:blur(1px", "filter:foo",
  ]) ff7Hides(d);
  const defs = new Map([...TEST_DEFS, ["--okf", ["none"]], ["--blurry", ["blur(1px) drop-shadow(0 1px 2px #000)"]], ["--hidef", ["opacity(0)"]]]);
  ff7Hides("filter:var(--hidef)", defs);
  for (const d of ["filter:var(--okf)", "filter:var(--blurry)", "filter:var(--undef, none)", "filter:var(--undef, blur(0))", "-webkit-filter:var(--okf)"]) ff7Clean(d, defs);
  for (const d of ["filter:none", "filter:initial", "filter:unset", "filter:opacity(1)", "filter:blur(0) drop-shadow(0 1px 2px #000)", "filter:grayscale(1)", "filter:brightness(1.1) contrast(1)"]) ff7Clean(d, defs);
});

test("ff7 D4: content-visibility:auto is permitted; hidden and unresolved var() stay guarded", () => {
  for (const d of ["content-visibility:auto", "content-visibility:AUTO !important", "content-visibility:var(--x, auto)", "content-visibility:visible", "content-visibility:initial", "content-visibility:unset"]) ff7Clean(d);
  for (const d of ["content-visibility:hidden", "content-visibility:var(--x)", "content-visibility:var(--x, hidden)", "content-visibility:inherit", "content-visibility:revert", "content-visibility:var(--defd, auto)"]) ff7Hides(d);
  ff7Hides("visibility:auto");
});

test("ff7 D5: transforms must keep provably reachable geometry (min effective scale, bounded translation)", () => {
  for (const d of [
    "transform:scale(0.001)", "transform:scale(0.1)", "transform:scale(0.49)", "scale:0.001", "scale:1% 1%", "scale:0.01 1", "transform:scaleX(0.01)",
    "transform:scale(0.6) scale(0.6)", "transform:scale(0.7) matrix(0.5,0,0,0.5,0,0)", "transform:matrix(0.001,0,0,0.001,0,0)", "transform:matrix(1,0,0,0.001,0,0)",
    "transform:matrix3d(0.01,0,0,0, 0,0.01,0,0, 0,0,1,0, 0,0,0,1)", "transform:skewX(89.99deg)", "transform:rotateY(90deg)", "transform:rotateX(89.9deg)",
    "transform:translateX(10000px)", "transform:translateY(-10000px)", "transform:translate(500px, 0)", "transform:translate3d(0, 0, 0) translateX(1e9px)",
    "transform:translateX(100vw)", "transform:translateX(calc(1px + 2px))", "transform:translateX(var(--t))", "transform:translateX(-200%)", "transform:translateX(1000rem)",
    "transform:matrix(1,0,0,1,10000,0)", "transform:matrix(1,0,0,1,0,-10000)", "transform:matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 9999,0,0,1)",
    "transform:scale(0.5) translateX(400px)", "translate:10000px", "translate:0 10000px", "rotate:y 90deg", "transform:perspective(1px) rotateY(80deg)",
    "transform:rotate3d(1,0,0,90deg)", "-webkit-transform:scale(0.001)", "-webkit-transform:translateX(10000px)",
    "scale:0.6; transform:scale(0.6)", "translate:40px; transform:translateX(40px)",
  ]) ff7Hides(d);
  for (const d of [
    "transform:scale(0.5)", "transform:scale(0.98)", "scale:50% 50%", "transform:translateY(2px) scale(0.98)", "transform:translateX(-20px)", "transform:translate(10px, -10px)",
    "transform:rotate(180deg)", "transform:rotate(0.5turn)", "transform:rotate(-1deg) scale(1)", "transform:scale(-1, 1)", "transform:matrix(1,0,0,1,12,-8)",
    "transform:matrix(0.98,0,0,0.98,0,0)", "transform:translate3d(0,0,0)", "transform:translateX(0)", "transform:translateY(1px)", "transform:translateX(1rem)",
    "transform:translate(0, 0) scale(1)", "translate:4px", "rotate:1deg", "scale:2",
  ]) ff7Clean(d);
});

test("ff7 D6: openerRules exempts only rules whose subject is the hidden control, never an ancestor of the opener", () => {
  const block = [
    ".workspace-actions:has(.nav-buttons){display:none}",
    "#flashcardsWorkspace .workspace-actions:has(> .nav-buttons){display:none}",
    ".header-actions:has(#shuffleBtn){display:none}",
    ".header-actions:has(#resetBtn), .x{opacity:0}",
    ".workspace-actions:not(.nav-buttons){display:none}",
    ".workspace-actions.nav-buttons{display:none}",
    ".nav-buttons:has(.fsr-open-study){display:none}",
    ":is(.nav-buttons, .workspace-actions){display:none}",
  ].join("\n");
  const rules = openerRules(block);
  assert.equal(rules.length, 8, `every rule that can hide an ancestor/opener must stay in scope: ${rules.map((r) => r.selectors.join(",")).join(" | ")}`);
  for (const rule of rules) assert.match(rule.body, /display\s*:\s*none|opacity\s*:\s*0/i);
  // The legitimate exemptions (rule subject IS the hidden control) remain exempt.
  const exempt = [
    "#flashcardsWorkspace .workspace-actions .nav-buttons{display:none}", ".nav-buttons{display:none}", "#shuffleBtn{display:none}",
    ".header-actions #resetBtn{display:none}", ".workspace-actions > .nav-buttons{display:none}", ".nav-buttons .btn-nav{display:none}",
  ];
  for (const rule of exempt) assert.deepEqual(openerRules(rule), [], `${rule} targets only the intentionally hidden control`);
  // Real mobile CSS: the actual opener rules are still found and clean.
  assert.ok(openerRules(mobileBlock(css)).length >= 3);
});
