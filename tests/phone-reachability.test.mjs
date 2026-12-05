// Phone reachability for Cram Sheet + Fullscreen Review (chapter-1 live pack).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { KNOWN_CSS_PROPERTIES } from "./lib/known-css-properties.mjs";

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
      selectors: splitSelectorList(selectorText),
      body: match[2],
      decls,
    });
  }
  return rules;
}

const OPENER_SELECTOR = /\.fsr-open-study|\.cram-open-study|\.fsr-open-btn|\.cram-open-btn|\.header-actions|\.workspace-actions|#(?:fsrOpenBtn|fsrOpenStudyBtn|cramOpenBtn|cramOpenStudyBtn)\b/;
// Shuffle/Reset (display:none) and the swipe-replaced Prev/Next bar are intentionally hidden on phones.
// (ff8: exemption is decided by isIntentionallyHiddenSelector(): only when the selector SUBJECT is the hidden element.)

// ff8 (FF8-6): split a selector list at top-level commas only (commas inside :is()/:has()/:not(), [attr="a,b"]
// and strings do not separate selectors).
function splitSelectorList(text) {
  const parts = [];
  let current = "";
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      current += ch + (text[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth -= 1;
    if (!quote && depth === 0 && ch === ",") {
      parts.push(current.trim());
      current = "";
    } else current += ch;
  }
  parts.push(current.trim());
  return parts.filter(Boolean);
}

// ff8 (FF8-6): decode CSS escapes inside a selector while keeping its structure. An escaped character is a
// literal identifier character, so a decoded syntax character (e.g. \2e -> ".") becomes a placeholder.
function normalizeSelector(selector) {
  return selector.replace(/\\([0-9a-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?|\\([^\n\r\f])/g, (_m, hex, literal) => {
    const ch = literal !== undefined ? literal : decodeCssEscapes(`\\${hex} `);
    return /^[\w-]$|^[^\x00-\x7f]$/.test(ch) ? ch : "\u0001";
  });
}

// ff8 (FF8-6): the subject of a complex selector is its last compound (the element the rule styles). Functional
// pseudo arguments (:has/:is/:not/:where(...)), attribute values and strings are removed - they are conditions,
// not the styled element.
function selectorSubject(selector) {
  const text = normalizeSelector(selector);
  let compound = "";
  let depth = 0;
  let quote = null;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[") {
      depth += 1;
      if (depth === 1) compound += ch;
      continue;
    }
    if (ch === ")" || ch === "]") {
      depth -= 1;
      if (depth === 0) compound += ch;
      continue;
    }
    if (depth > 0) continue;
    if (/[\s>+~]/.test(ch)) {
      if (compound) compound = "";
      continue;
    }
    compound += ch;
  }
  return compound;
}

const HIDDEN_SUBJECT = /(?:#shuffleBtn|#resetBtn|\.nav-buttons)(?![\w-])/;

// A selector is exempt only when the *subject* is an intentionally hidden element and not also an opener
// (so `.workspace-actions:has(.nav-buttons)`, `.workspace-actions:not(.nav-buttons)` and `.nav-buttons ~ .opener` are judged).
function isIntentionallyHiddenSelector(selector) {
  const subject = selectorSubject(selector);
  return HIDDEN_SUBJECT.test(subject) && !OPENER_SELECTOR.test(subject);
}

function openerRules(block) {
  return parseRules(block)
    .map((rule) => ({
      ...rule,
      selectors: rule.selectors.filter((s) => OPENER_SELECTOR.test(normalizeSelector(s)) && !isIntentionallyHiddenSelector(s)),
    }))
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

// ff6: CSS identifier escapes. \HHHHHH (1-6 hex digits + one optional whitespace terminator) -> codepoint,
// \c -> c. Used for property names, function names and keyword comparisons only; numeric tokens are
// never decoded (a backslash inside a number stays unprovable and fails closed).
function decodeCssEscapes(text) {
  return String(text).replace(/\\([0-9a-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?|\\([^\n\r\f])/g, (_match, hex, literal) => {
    if (literal !== undefined) return literal;
    const cp = parseInt(hex, 16);
    return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? "\ufffd" : String.fromCodePoint(cp);
  });
}
// Whole-value keyword (none/initial/unset/inherit...) after escape decoding and lowercasing.
const keywordOf = (value) => decodeCssEscapes(value).trim().toLowerCase();
const isResetKeyword = (value) => ["none", "initial", "unset"].includes(keywordOf(value));

// Every declaration in a rule body, in order (no last-wins collapsing), !important stripped.
function declarationList(body) {
  return body
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(";")
    .map((part) => {
      const idx = part.indexOf(":");
      if (idx < 0) return null;
      return {
        prop: decodeCssEscapes(part.slice(0, idx).trim()).toLowerCase(),
        escapedProp: part.slice(0, idx).includes("\\"),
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
  if (["initial", "unset"].includes(keywordOf(value))) return null;
  const factor = opacityFactor(value);
  return factor !== null && factor >= 1 ? null : `opacity:${value} can hide the opener`;
}

// clip-path: none, or a zero-clip inset(0...) only. Every other basic shape, url(), path() or
// non-zero inset is a (potential) full clip and fails closed.
function clipPathViolation(value) {
  if (isResetKeyword(value)) return null;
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
    // Identifier chars: plain, or a CSS escape (\HHHHHH + optional whitespace terminator, or \c).
    const rawName = /^(?:\\[0-9a-fA-F]{1,6}(?:\r\n|[ \t\n\r\f])?|\\[^\n\r\f]|[^\s()\\])*/.exec(value.slice(i))[0];
    const name = decodeCssEscapes(rawName).toLowerCase();
    i += rawName.length;
    if (value[i] !== "(") {
      if (!rawName) return null; // stray ")" or dangling backslash
      terms.push({ name, args: null, text: rawName });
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

// Exact decimal for a plain unitless number token ("1", "-0.5", ".25", "+2."): { int: BigInt, scale } with
// value = int / 10^scale. Anything else (var(), calc(), units, %, exponents, backslashes) -> null (unprovable).
function exactDecimal(token) {
  const m = /^([+-]?)(\d*)\.?(\d*)$/.exec(String(token).trim());
  if (!m || (m[2] === "" && m[3] === "")) return null;
  const int = BigInt(`${m[1] === "-" ? "-" : ""}${m[2]}${m[3]}`);
  return { int, scale: m[3].length };
}

// 2x2 determinant a*d - b*c of four plain numbers, computed exactly. Returns null if any is unprovable.
function exactDeterminant2(a, b, c, d) {
  const [A, B, C, D] = [a, b, c, d].map(exactDecimal);
  if (!A || !B || !C || !D) return null;
  // a*d - b*c == 0  <=>  A.int*D.int * 10^(B.scale+C.scale) == B.int*C.int * 10^(A.scale+D.scale)
  const left = A.int * D.int * 10n ** BigInt(B.scale + C.scale);
  const right = B.int * C.int * 10n ** BigInt(A.scale + D.scale);
  return left - right;
}

// matrix(a,b,c,d,tx,ty) / matrix3d(16 args): the 2D linear part (a,b,c,d / m11,m12,m21,m22) must be provably
// numeric with a non-zero determinant; zero determinant collapses the opener to a line or point.
// ff8 (FF8-5): matrix3d is additionally judged by the exact full 4x4 determinant (a zero m33 or m44, or dependent
// rows, flatten the opener even though the 2x2 submatrix is invertible).
function matrixViolation(name, args) {
  const want = name === "matrix" ? 6 : 16;
  if (args.length !== want) return `transform:${name}() needs ${want} arguments (unprovable)`;
  const linear = name === "matrix" ? [args[0], args[1], args[2], args[3]] : [args[0], args[1], args[4], args[5]];
  const det = exactDeterminant2(...linear);
  if (det === null) return `transform:${name}(${args.join(",")}) linear part is not plain numeric (unprovable)`;
  if (det === 0n) return `transform:${name}(${args.join(",")}) has determinant 0 and collapses the opener`;
  if (name === "matrix3d") {
    const full = exactDeterminantN(args);
    if (full === null) return `transform:${name}(${args.join(",")}) is not plain numeric (unprovable)`;
    if (full === 0n) return `transform:${name}(${args.join(",")}) has 4x4 determinant 0 and collapses the opener`;
  }
  return null;
}

// Exact n x n determinant (Laplace expansion, BigInt) of a row-major list of plain decimal tokens, brought to a
// common power-of-ten scale so only the zero / non-zero outcome matters. null when any entry is not plain numeric.
function exactDeterminantN(tokens, size = 4) {
  const decimals = tokens.map(exactDecimal);
  if (decimals.some((d) => d === null)) return null;
  const top = decimals.reduce((max, d) => Math.max(max, d.scale), 0);
  const values = decimals.map((d) => d.int * 10n ** BigInt(top - d.scale));
  const det = (rows, cols) => {
    if (rows.length === 1) return values[rows[0] * size + cols[0]];
    let sum = 0n;
    cols.forEach((col, k) => {
      const entry = values[rows[0] * size + col];
      if (entry === 0n) return;
      const minor = det(rows.slice(1), cols.filter((_, idx) => idx !== k));
      sum += (k % 2 === 0 ? 1n : -1n) * entry * minor;
    });
    return sum;
  };
  const indices = Array.from({ length: size }, (_, i) => i);
  return det(indices, indices);
}

// ff8 (FF8-1): bounded vertical displacement. A decorative nudge (<= 48px, <= 3em/rem, <= 100% of the opener's own
// height) is fine; anything larger, in other units (vh, calc(), var()) or unprovable moves the opener out of its
// container. Normal document scrolling is unaffected - only displacement relative to the layout position is bounded.
const MAX_VERTICAL_PX = 48;
function boundedVertical(token, { allowAuto = false } = {}) {
  const value = String(token ?? "").trim().toLowerCase();
  if (allowAuto && value === "auto") return true;
  const parsed = parseNumeric(value);
  if (!parsed) return false;
  if (parsed.n === 0) return true;
  if (parsed.unit === "px") return Math.abs(parsed.n) <= MAX_VERTICAL_PX;
  if (parsed.unit === "em" || parsed.unit === "rem") return Math.abs(parsed.n) * 16 <= MAX_VERTICAL_PX;
  if (parsed.unit === "%") return Math.abs(parsed.n) <= 100;
  return false;
}
const boundedMatrixOffset = (token) => {
  const parsed = parseNumeric(token);
  return parsed !== null && parsed.unit === "" && Math.abs(parsed.n) <= MAX_VERTICAL_PX;
};

// translate property (<x> [<y> [<z>]]) plus the top/bottom/inset/margin-top family that shift an opener vertically.
function offsetViolation(prop, value) {
  if (isResetKeyword(value)) return null;
  const fail = () => `${prop}:${value} displaces the opener vertically beyond ${MAX_VERTICAL_PX}px (or cannot be proven bounded)`;
  if (prop === "translate") {
    const terms = readTerms(value);
    if (terms === null || terms.length < 1 || terms.length > 3 || terms.some((term) => term.args !== null)) return fail();
    return boundedVertical(terms.length > 1 ? terms[1].text : "0") ? null : fail();
  }
  const tokens = value.split(/\s+/).filter(Boolean);
  const allowAuto = true;
  let vertical;
  if (prop === "inset") vertical = tokens.length >= 1 && tokens.length <= 4 ? [tokens[0], tokens.length >= 3 ? tokens[2] : tokens[0]] : null;
  else if (prop === "inset-block") vertical = tokens.length >= 1 && tokens.length <= 2 ? tokens : null;
  else if (prop === "margin") vertical = tokens.length >= 1 && tokens.length <= 4 ? [tokens[0]] : null;
  else vertical = tokens.length === 1 ? tokens : null; // top, bottom, inset-block-start/end, margin-top, margin-block-start
  return vertical && vertical.every((token) => boundedVertical(token, { allowAuto })) ? null : fail();
}

// transform/scale: every scale axis must be provably non-zero; matrix/matrix3d must have a non-zero determinant.
function scaleViolation(prop, value) {
  const terms = readTerms(value);
  if (terms === null) return `${prop}:${value} has unbalanced parentheses (unprovable)`;
  if (terms.length === 1 && terms[0].args === null && ["none", "initial", "unset"].includes(terms[0].name)) return null; // name is escape-decoded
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
    else if (name === "matrix" || name === "matrix3d") {
      const problem = matrixViolation(name, args);
      if (problem) return problem;
      if (!boundedMatrixOffset(args[name === "matrix" ? 5 : 13])) return `transform:${value} translates the opener vertically beyond ${MAX_VERTICAL_PX}px (or unprovable)`;
    } else if (name === "var" || name === "calc" || name === "") return `transform:${value} cannot be proven to keep the opener`;
    if (axes && !axes.every(provablyNonzeroScale)) return `transform:${value} scales the opener to nothing or cannot be proven non-zero`;
    // ff8 (FF8-1): translate()/translateY()/translate3d() vertical component.
    const vertical = name === "translate" ? [args[1] ?? "0"] : name === "translatey" ? [args[0]] : name === "translate3d" ? [args[1]] : null;
    if (vertical && !vertical.every((token) => boundedVertical(token))) return `transform:${value} displaces the opener vertically beyond ${MAX_VERTICAL_PX}px (or cannot be proven bounded)`;
  }
  return null;
}

// mask / mask-image (and -webkit- forms): only none/initial/unset are provably non-masking; a gradient,
// url(), var(), calc() or any other keyword can mask the opener away without changing its box.
function maskViolation(prop, value) {
  return isResetKeyword(value) ? null : `${prop}:${value} can mask the opener away`;
}

// filter: unresolved values (var()/calc() anywhere, inherit and other keywords) fail closed; none/initial/unset
// pass; otherwise any opacity() stage below 1 (alone or inside a filter chain) fades the opener out.
function filterViolation(value) {
  if (isResetKeyword(value)) return null;
  const decoded = decodeCssEscapes(value).toLowerCase();
  if (/(?:var|calc)\(/.test(decoded)) return `filter:${value} is unresolved (var()/calc())`;
  // ff8 (FF8-2): url() references a filter element that the static layer cannot resolve (#hide may be an
  // all-transparent feColorMatrix), so it fails closed exactly like mask url().
  if (/url\(/.test(decoded)) return `filter:${value} references an unresolved url() filter`;
  const terms = readTerms(value);
  if (terms === null) return `filter:${value} has unbalanced parentheses (unprovable)`;
  if (terms.some((term) => term.args === null)) return `filter:${value} is an unresolved keyword`;
  for (const term of terms) {
    if (term.name === "opacity") {
      const factor = term.args.length === 1 ? opacityFactor(term.args[0]) : null;
      if (factor === null || factor < 1) return `filter:${value} fades the opener out`;
    }
  }
  for (const stage of value.matchAll(/opacity\(\s*([^)]*)\)/g)) {
    const factor = opacityFactor(stage[1]);
    if (factor === null || factor < 1) return `filter:${value} fades the opener out`;
  }
  return null;
}

// content-visibility: only visible/auto/none/initial/unset (whole value, escape-decoded) are provably non-hiding.
// hidden, var()/calc() anywhere, inherit/revert/revert-layer, unbalanced parentheses and every other keyword fail closed.
function contentVisibilityViolation(value) {
  if (["visible", "auto", "none", "initial", "unset"].includes(keywordOf(value))) return null;
  return `content-visibility:${value} can hide the opener (or cannot be proven visible)`;
}

const GUARDED_PROPS = new Set([
  "opacity", "clip-path", "-webkit-clip-path", "transform", "-webkit-transform", "scale", "filter", "-webkit-filter",
  "mask", "mask-image", "-webkit-mask", "-webkit-mask-image", "content-visibility",
  "translate", "top", "bottom", "inset", "inset-block", "inset-block-start", "inset-block-end", "margin", "margin-top", "margin-block-start",
]);
const OFFSET_PROPS = new Set(["translate", "top", "bottom", "inset", "inset-block", "inset-block-start", "inset-block-end", "margin", "margin-top", "margin-block-start"]);

// ff8 (FF8-4): an escaped property name is judged by what it decodes to. A decoded guarded property is dispatched
// like its plain spelling; a decoded known property (col\6fr -> color) or custom property (--x) is ordinary; a
// decoded name with non-identifier characters (U+FFFD, non-ASCII: content-vis\69bility) is malformed, and an
// identifier the browser does not know is unknown - both fail closed.
function escapedPropertyProblem(prop) {
  if (GUARDED_PROPS.has(prop) || KNOWN_CSS_PROPERTIES.has(prop) || /^--./.test(prop)) return null;
  return /^-?[a-z][a-z0-9-]*$/.test(prop) ? "an unknown property after decoding" : "a malformed property name after decoding";
}

// All value-level "present but invisible" violations in one opener rule body.
function hidingViolations(body) {
  const found = [];
  for (const { prop, value, escapedProp } of declarationList(body)) {
    let problem = null;
    // An escaped property name that does not decode to a guarded property (e.g. content-vis\69bility, where \69b is
    // greedy hex) cannot be proven harmless, so it fails closed.
    const escapedProblem = escapedProp ? escapedPropertyProblem(prop) : null;
    if (escapedProblem) found.push(`${prop}:${value} uses an escaped property name that is ${escapedProblem} (unprovable)`);
    if (prop === "opacity") problem = opacityViolation(value);
    else if (OFFSET_PROPS.has(prop)) problem = offsetViolation(prop, value);
    else if (prop === "clip-path" || prop === "-webkit-clip-path") problem = clipPathViolation(value);
    else if (prop === "transform" || prop === "-webkit-transform" || prop === "scale") problem = scaleViolation(prop, value);
    else if (prop === "filter" || prop === "-webkit-filter") problem = filterViolation(value);
    else if (prop === "mask" || prop === "mask-image" || prop === "-webkit-mask" || prop === "-webkit-mask-image") problem = maskViolation(prop, value);
    else if (prop === "content-visibility") problem = contentVisibilityViolation(value);
    if (problem) found.push(problem);
  }
  return found;
}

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
    // ff6 MASK: mask properties are undispatched in ff5; anything but none/initial/unset fails closed.
    "mask-image:linear-gradient(transparent,transparent)", "-webkit-mask-image:linear-gradient(transparent,transparent)",
    "mask:linear-gradient(transparent,transparent)", "mask-image:var(--m)", "mask-image:url(#x)",
    "-webkit-mask:linear-gradient(transparent,transparent)", "mask-image:calc(1)", "mask:inherit",
    // ff6 MATRIX: determinant a*d-b*c (matrix) / m11*m22-m12*m21 (matrix3d) of zero, or unprovable, collapses.
    "transform:matrix(1,1,1,1,0,0)", "transform:matrix3d(1,1,0,0,1,1,0,0,0,0,1,0,0,0,0,1)", "transform:matrix(0,0,0,0,0,0)",
    "transform:matrix(1,0,0,0,0,0)", "transform:matrix(calc(1),0,0,1,0,0)", "transform:matrix(2,4,1,2,0,0)",
    "transform:matrix(0.1,0.2,0.3,0.6,0,0)", "transform:matrix(1,0,0,1,0)", "transform:matrix(1e0,0,0,1,0,0)",
    "-webkit-transform:matrix(1,1,1,1,0,0)", "transform:matrix3d(1,2,0,0,0.5,1,0,0,0,0,1,0,0,0,0,1)",
    "transform:matrix3d(var(--a),0,0,0,0,1,0,0,0,0,1,0,0,0,0,1)", "transform:matrix(\\31,0,0,1,0,0)",
    // ff6 ESCAPES: CSS identifier escapes in property names, function names and keywords are decoded first.
    "transform:sc\\61le(0)", "transform:sc\\61 le(0)", "trans\\66orm:scale(0)", "\\74ransform:scale(0)", "opac\\69ty:0",
    "\\6d ask-image:linear-gradient(transparent,transparent)", "transform:\\6d atrix(1,1,1,1,0,0)", "filter:\\6fpacity(0)",
    "filter:opac\\69ty(0)", "transform:scale(\\30)", "transform:scale(\\31)", "transform:scale(0\\30)", "clip-path:\\69nset(100%)",
    "transform:sc\\000061le(0)", "transform:\\73 cale(0)",
    // ff6 FILTER UNRESOLVED: var()/calc() anywhere, inherit and other keywords fail closed.
    "filter:var(--x)", "-webkit-filter:var(--x)", "filter:inherit", "filter:var(--x, opacity(1))", "filter:blur(calc(0px))",
    "filter:revert", "filter:v\\61r(--x)", "-webkit-filter:inherit", "filter:blur(1px) var(--x)",
    // ff7 CONTENT-VISIBILITY: hidden, unresolved var()/calc(), inherit/revert, escaped keyword and escaped property fail closed.
    "content-visibility:hidden", "content-visibility:var(--cv)", "content-visibility:calc(var(--cv))", "content-visibility:inherit",
    "content-visibility:h\\69dden", "content-vis\\69bility:hidden", "content-vis\\69 bility:hidden", "content-visibility:HIDDEN !important",
    "content-visibility:var(--cv, visible)", "content-visibility:revert", "content-visibility:revert-layer",
    "content-visibility:visible(", "content-visibility:bogus", "content-visibility:v\\61r(--cv)",
  ];
  for (const decls of hides) {
    assert.ok(hidingViolations(decls).length > 0, `guard must fail for { ${decls} }`);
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
    // ff6: none/initial/unset masks, non-singular matrices (incl. rotation, det 1), escaped keywords/scale 1, resolved filters.
    "mask:none", "mask-image:none", "-webkit-mask-image:none", "-webkit-mask:none", "mask-image:initial", "mask:unset",
    "transform:matrix(1,0,0,1,0,0)", "transform:matrix(0,1,-1,0,0,0)", "transform:matrix(2,0,0,0.5,0,0)",
    "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1)", "transform:matrix(1,1,0,1,0,0)", "transform:matrix(.5,0,0,.5,10,10)",
    "transform:matrix3d(0,1,0,0,-1,0,0,0,0,0,1,0,0,0,0,1)", "transform:matrix(0.000001,0,0,0.000001,0,0)",
    "transform:sc\\61le(1)", "trans\\66orm:scale(1)", "transform:n\\6fne",
    "transform:sc\\61 le(1)", "\\74ransform:scale(1)", "opac\\69ty:1", "mask-image:n\\6fne", "filter:n\\6fne", "clip-path:n\\6fne",
    "filter:none", "filter:opacity(1)", "filter:blur(0)", "filter:initial", "filter:unset", "-webkit-filter:none",
    // ff7: provably non-hiding content-visibility keywords (auto renders near-viewport content).
    "content-visibility:visible", "content-visibility:auto", "content-visibility:none", "content-visibility:initial",
    "content-visibility:unset", "content-visibility:v\\69sible", "content-visibility:visible !important",
  ];
  for (const decls of clean) {
    assert.deepEqual(hidingViolations(decls), [], `guard must pass for { ${decls} }`);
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
    const matching = rules.filter((rule) => rule.selectors.some((s) => s.includes(cls) && !isIntentionallyHiddenSelector(s)));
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
// PR #7 fix-forward 8 (seat3 FF8-1..6): fail-first guards for the static layer.
// ---------------------------------------------------------------------------

test("FF8-1 static guard bounds vertical displacement (translate/matrix/top/inset), ordinary offsets stay clean", () => {
  const hides = [
    "transform:translateY(10000px)", "transform:translateY(-10000px)", "transform:translate(0, 10000px)", "transform:translate(0,-9999px)",
    "transform:translate3d(0, 10000px, 0)", "-webkit-transform:translateY(10000px)", "transform:translatey(100vh)",
    "transform:translateY(calc(10000px))", "transform:translateY(var(--dy))", "transform:matrix(1,0,0,1,0,10000)",
    "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,10000,0,1)", "transform:scale(1) translateY(10000px)", "transform:tr\\61nslateY(10000px)",
    "transform:translateY(49px)", "transform:translateY(-49px)", "transform:translateY(500%)", "transform:translateY(4em)",
    "translate:0 10000px", "translate:0 -10000px", "translate:var(--t)", "translate:0 100vh",
    "position:relative; top:10000px", "position:relative; top:-10000px", "bottom:10000px", "inset:10000px 0 0 0", "inset:0 0 -10000px 0",
    "inset-block-start:10000px", "inset-block:10000px 0", "margin-top:-10000px", "margin-block-start:-10000px", "top:calc(100vh)", "top:var(--y)",
  ];
  for (const decls of hides) {
    assert.ok(hidingViolations(decls).length > 0, `guard must fail for { ${decls} }`);
  }
  const clean = [
    "transform:translateY(2px)", "transform:translateY(-2px)", "transform:translateY(1px)", "transform:translate(0, 8px)",
    "transform:translate(10px, 0)", "transform:translateY(0)", "transform:translateY(48px)", "transform:translateY(-100%)",
    "transform:translateY(2em)", "transform:translate3d(0, 4px, 0)", "transform:translateX(100px)", "transform:matrix(1,0,0,1,0,2)",
    "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,2,0,1)", "translate:0 4px", "translate:none", "top:0", "top:auto", "bottom:0",
    "position:relative; top:2px", "inset:0", "inset:auto", "margin-top:8px", "margin-top:0", "margin-top:auto", "top:-4px",
  ];
  for (const decls of clean) {
    assert.deepEqual(hidingViolations(decls), [], `guard must pass for { ${decls} }`);
  }
});

test("FF8-2 static guard rejects unresolved url() filters (like mask urls)", () => {
  for (const decls of [
    "filter:url(#hide)", "-webkit-filter:url(#hide)", "filter:url('#hide')", "filter:url(\"x.svg#hide\")", "filter:blur(1px) url(#hide)",
    "filter:url(#hide) blur(1px)", "filter:ur\\6c(#hide)", "filter:\\75rl(#hide)", "mask-image:url(#x)",
  ]) {
    assert.ok(hidingViolations(decls).length > 0, `guard must fail for { ${decls} }`);
  }
  for (const decls of ["filter:none", "filter:blur(0) drop-shadow(0 1px 2px #000)", "filter:initial"]) {
    assert.deepEqual(hidingViolations(decls), [], `guard must pass for { ${decls} }`);
  }
});

test("FF8-3 static guard permits content-visibility:auto (whole value) but not hidden/unresolved", () => {
  for (const decls of ["content-visibility:auto", "content-visibility:auto !important", "content-visibility:a\\75to", "-webkit-filter:none; content-visibility: AUTO"]) {
    assert.deepEqual(hidingViolations(decls), [], `guard must pass for { ${decls} }`);
  }
  for (const decls of ["content-visibility:hidden", "content-visibility:auto hidden", "content-visibility:var(--cv)", "content-visibility:aut\\6f"]) {
    // aut\6f decodes to "auto"; the browser reads it as auto too, so it passes. Only the first three must fail.
    if (decls.endsWith("\\6f")) {
      assert.deepEqual(hidingViolations(decls), [], `guard must pass for { ${decls} }`);
    } else {
      assert.ok(hidingViolations(decls).length > 0, `guard must fail for { ${decls} }`);
    }
  }
});

test("FF8-4 escaped ordinary properties decode and pass; malformed/unknown escapes and escaped guarded props are judged", () => {
  for (const decls of [
    "col\\6fr:red", "backgroun\\64:red", "backgroun\\64-color:red", "col\\6fr: #fff; min-height:44px", "min-h\\65ight:44px",
    "font-siz\\65:1rem", "\\63olor:red", "--my\\2dvar:1", "-webkit-box-sh\\61 dow:none", "display:flex; col\\6fr:red; opacity:1",
  ]) {
    assert.deepEqual(hidingViolations(decls), [], `guard must pass for { ${decls} }`);
  }
  for (const decls of [
    "content-vis\\69bility:hidden", "content-vis\\69 bility:hidden", "opacit\\79:0", "opacit\\79:0.3", "col\\6fr\\6fr:red",
    "unknownpr\\6fp:1", "col\\6fr\\0:red", "backgroun\\64\\110000:red", "tr\\61nsform:scale(0)", "filte\\72:url(#hide)",
  ]) {
    assert.ok(hidingViolations(decls).length > 0, `guard must fail for { ${decls} }`);
  }
});

test("FF8-5 matrix3d is judged by the full 4x4 determinant (2x2 submatrix alone is not enough)", () => {
  for (const decls of [
    "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,0,0,0,0,0,1)", "transform:matrix3d(1,0,0,0, 0,1,0,0, 0,0,0,0, 0,0,0,1)",
    "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,0)", "transform:matrix3d(1,0,0,0,0,1,0,0,1,1,0,0,0,0,0,1)",
    "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,0.0)", "-webkit-transform:matrix3d(1,0,0,0,0,1,0,0,0,0,0,0,0,0,0,1)",
    "transform:matrix3d(1,0,0,0,0,1,0,0,2,0,0,0,0,0,0,1)", "transform:matrix3d(1,2,3,4,2,4,6,8,0,0,1,0,0,0,0,1)",
    "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,0.0001,0,0,0,0,0)",
  ]) {
    assert.ok(hidingViolations(decls).length > 0, `guard must fail for { ${decls} }`);
  }
  for (const decls of [
    "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1)", "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,-0.001,0,0,0,1)",
    "transform:matrix3d(0.98,0,0,0,0,0.98,0,0,0,0,1,0,0,2,0,1)", "transform:matrix3d(0,1,0,0,-1,0,0,0,0,0,1,0,0,0,0,1)",
    "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,0.5,0,0,0,0,1)", "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,0.5)",
  ]) {
    assert.deepEqual(hidingViolations(decls), [], `guard must pass for { ${decls} }`);
  }
});

test("FF8-6 selector exclusion only exempts selectors whose subject is the intentionally hidden element itself", () => {
  const rulesFor = (selector, body = "opacity:0.001!important") => openerRules(`${selector}{${body}}`);
  const flagged = (selector, body) => rulesFor(selector, body).flatMap((rule) => hidingViolations(rule.body));
  // Exempt: the hidden element itself is the subject (display:none on it is intentional and unrelated to the openers).
  for (const selector of [
    ".header-actions #shuffleBtn", ".header-actions #resetBtn", "#flashcardsWorkspace .workspace-actions .nav-buttons",
    ".workspace-actions .nav-buttons", ".workspace-actions > .nav-buttons", ".nav-buttons", ".workspace-actions .nav-buttons:not(.x)",
    ".workspace-actions .nav-buttons:has(button)", ".header-actions #shuffleBtn, .header-actions #resetBtn",
  ]) {
    assert.deepEqual(rulesFor(selector), [], `${selector} targets a hidden element itself and stays exempt`);
  }
  // Not exempt: the subject is an opener / ancestor of an opener, the hidden element only appears as a condition.
  for (const selector of [
    ".workspace-actions:has(.nav-buttons)", ".workspace-actions:has(#shuffleBtn)", ".header-actions:has(#resetBtn)",
    ".workspace-actions:not(.nav-buttons)", ".workspace-actions:is(.nav-buttons, .x)", ".workspace-actions:where(.nav-buttons)",
    ".nav-buttons ~ .fsr-open-study", ".nav-buttons + .workspace-actions", ".nav-buttons .fsr-open-study", ".nav-buttons > .header-actions",
    ".workspace-actions:is(.a,.nav-buttons)", "#flashcardsWorkspace .workspace-actions:has(> .nav-buttons)",
    ".fsr-open-study.nav-buttons", ".workspace-actions.nav-buttons", ".workspace-actions[data-x=\"nav-buttons\"]",
    ".workspace\\2d actions:has(.nav-buttons)", ".header-actions:has(.nav-buttons, #shuffleBtn)",
  ]) {
    assert.ok(flagged(selector).length > 0, `${selector}{opacity:0.001} must be judged as an opener rule and rejected`);
  }
  // Benign declarations on a judged selector still pass.
  assert.deepEqual(flagged(".workspace-actions:has(.nav-buttons)", "display:flex; min-height:44px"), []);
  // A broken top-level comma split must not smuggle a selector past the filter.
  assert.ok(flagged(".workspace-actions:is(.a, .nav-buttons) , .x").length > 0);
});
