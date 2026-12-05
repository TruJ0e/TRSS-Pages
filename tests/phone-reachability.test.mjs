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
      // Top-level commas only: ":has(.a, .b)" / ":is(.a, .b)" must not be split into broken selectors.
      selectors: splitTopLevelCommas(selectorText).filter(Boolean),
      body: match[2],
      decls,
    });
  }
  return rules;
}

const OPENER_SELECTOR = /\.fsr-open-study|\.cram-open-study|\.fsr-open-btn|\.cram-open-btn|\.header-actions|\.workspace-actions|#(?:fsrOpenBtn|fsrOpenStudyBtn|cramOpenBtn|cramOpenStudyBtn)\b/;
// Shuffle/Reset (display:none) and the swipe-replaced Prev/Next bar are intentionally hidden on phones.
const INTENTIONALLY_HIDDEN = /#shuffleBtn|#resetBtn|\.nav-buttons/;

// ff8 (FF8-6): the intentional-hide exclusion applies only to selectors whose SUBJECT (the element the rule
// actually styles = the last compound selector) is an intentionally hidden element. A hidden class that only
// appears in a context position (".workspace-actions:has(.nav-buttons)", ".workspace-actions:not(#shuffleBtn)",
// "[data-x~=nav-buttons] ..." ) does not exclude the rule, so ancestor-targeting rules stay guarded.
// Backslash-escaped characters are skipped, so an escaped space never splits a compound.
function subjectCompound(selector) {
  let depth = 0;
  let compound = "";
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (ch === "\\") {
      compound += ch + (selector[i + 1] || "");
      i += 1;
    } else if (ch === "(" || ch === "[") {
      depth += 1;
      compound += ch;
    } else if (ch === ")" || ch === "]") {
      depth -= 1;
      compound += ch;
    } else if (depth === 0 && /[\s>+~]/.test(ch)) {
      if (compound) compound = ""; // combinator: what follows is the new subject
    } else {
      compound += ch;
    }
  }
  return compound;
}

// Remove everything in the subject compound that does not select the subject itself: attribute selectors and
// the arguments of :has()/:not()/:is()/:where() (balanced parentheses). Context in :is()/:where() is dropped too,
// which can only keep MORE rules guarded (fail closed).
function subjectOnly(compound) {
  let text = compound.replace(/\[[^\]]*\]/g, "");
  for (;;) {
    const m = /:(?:has|not|is|where|matches|-webkit-any)\(/i.exec(text);
    if (!m) return text;
    let depth = 0;
    let end = -1;
    for (let j = m.index + m[0].length - 1; j < text.length; j += 1) {
      if (text[j] === "(") depth += 1;
      else if (text[j] === ")" && --depth === 0) {
        end = j;
        break;
      }
    }
    text = text.slice(0, m.index) + (end < 0 ? "" : text.slice(end + 1));
  }
}

const targetsIntentionallyHidden = (selector) => INTENTIONALLY_HIDDEN.test(subjectOnly(subjectCompound(selector)));

function openerRules(block) {
  return parseRules(block)
    .map((rule) => ({ ...rule, selectors: rule.selectors.filter((s) => OPENER_SELECTOR.test(s) && !targetsIntentionallyHidden(s)) }))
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
        rawProp: part.slice(0, idx).trim(),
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

// ff8 (FF8-5): exact determinant of an n x n matrix of plain number tokens (n = 4 for matrix3d). Every entry is
// scaled to a common power of ten (BigInt, no rounding) and the determinant is computed with the fraction-free
// Bareiss algorithm, so "is it exactly zero" is decided without floating point. Returns a BigInt determinant of
// the scaled matrix (zero iff the real determinant is zero), or null if any entry is unprovable (var(), calc()...).
function exactDeterminantN(rows) {
  const n = rows.length;
  const decimals = rows.map((row) => row.map(exactDecimal));
  if (decimals.some((row) => row.length !== n || row.some((cell) => !cell))) return null;
  const common = decimals.reduce((max, row) => Math.max(max, ...row.map((cell) => cell.scale)), 0);
  const m = decimals.map((row) => row.map((cell) => cell.int * 10n ** BigInt(common - cell.scale)));
  let sign = 1n;
  let prev = 1n;
  for (let k = 0; k < n - 1; k += 1) {
    if (m[k][k] === 0n) {
      const swap = m.findIndex((row, i) => i > k && row[k] !== 0n);
      if (swap < 0) return 0n;
      [m[k], m[swap]] = [m[swap], m[k]];
      sign = -sign;
    }
    for (let i = k + 1; i < n; i += 1) {
      for (let j = k + 1; j < n; j += 1) m[i][j] = (m[i][j] * m[k][k] - m[i][k] * m[k][j]) / prev;
    }
    prev = m[k][k];
  }
  return sign * m[n - 1][n - 1];
}

// ff8 (FF8-1): bounded displacement. The opener must stay where the layout put it: a transform that moves it
// more than MAX_TRANSLATE_PX away (px; % of its own box; em/rem at 16px) is not "ordinary scrolling" - it parks the
// opener outside its container where Playwright's auto-scroll (and a thumb) would have to chase it. Only plain
// px / % / em / rem lengths (and a bare 0) are provable; vh/vw, calc(), var() and anything else fail closed.
// The rendered layer enforces the same bound (MAX_DISPLACEMENT_PX = 100 in phone-rendered-viewport.test.mjs).
const MAX_TRANSLATE_PX = 100;
function boundedLength(token) {
  const parsed = token === undefined ? null : parseNumeric(token);
  if (parsed === null) return false;
  if (parsed.n === 0 && parsed.unit === "") return true;
  if (parsed.unit === "px" || parsed.unit === "%") return Math.abs(parsed.n) <= MAX_TRANSLATE_PX;
  if (parsed.unit === "em" || parsed.unit === "rem") return Math.abs(parsed.n) * 16 <= MAX_TRANSLATE_PX;
  return false;
}
// Unitless matrix translation entries (px) must be plain numbers within the same bound.
const boundedMatrixOffset = (token) => {
  const d = exactDecimal(token);
  return d !== null && Math.abs(Number(d.int) / 10 ** d.scale) <= MAX_TRANSLATE_PX;
};

// matrix(a,b,c,d,tx,ty) / matrix3d(16 args): every entry must be plain numeric (unprovable otherwise); the 2D
// linear part (a,b,c,d / m11,m12,m21,m22) and, for matrix3d, the COMPLETE 4x4 determinant must be exactly non-zero
// (zero collapses the opener to a line/point or makes the transform non-invertible, which suppresses rendering);
// the translation entries must stay within MAX_TRANSLATE_PX.
function matrixViolation(name, args) {
  const want = name === "matrix" ? 6 : 16;
  if (args.length !== want) return `transform:${name}() needs ${want} arguments (unprovable)`;
  const shown = `transform:${name}(${args.join(",")})`;
  if (args.some((arg) => exactDecimal(arg) === null)) return `${shown} is not plain numeric (unprovable)`;
  const linear = name === "matrix" ? [args[0], args[1], args[2], args[3]] : [args[0], args[1], args[4], args[5]];
  if (exactDeterminant2(...linear) === 0n) return `${shown} has 2D linear determinant 0 and collapses the opener`;
  if (name === "matrix3d") {
    const rows = [0, 1, 2, 3].map((r) => args.slice(r * 4, r * 4 + 4));
    if (exactDeterminantN(rows) === 0n) return `${shown} has full 4x4 determinant 0 (non-invertible transform)`;
  }
  const offsets = name === "matrix" ? [args[4], args[5]] : [args[12], args[13], args[14]];
  if (!offsets.every(boundedMatrixOffset)) return `${shown} displaces the opener by more than ${MAX_TRANSLATE_PX}px`;
  return null;
}

// translate / translate3d / translateX|Y|Z function arguments and the translate property tokens.
function translateViolation(label, tokens) {
  return tokens.every(boundedLength) ? null : `${label} displaces the opener by more than ${MAX_TRANSLATE_PX}px (or cannot be bounded)`;
}

// transform/scale: every scale axis must be provably non-zero; matrix/matrix3d must have a non-zero determinant.
function scaleViolation(prop, value) {
  const terms = readTerms(value);
  if (terms === null) return `${prop}:${value} has unbalanced parentheses (unprovable)`;
  if (terms.length === 1 && terms[0].args === null && ["none", "initial", "unset"].includes(terms[0].name)) return null; // name is escape-decoded
  if (prop === "translate") {
    // translate: <x> [<y> [<z>]]; every token is a bounded length.
    const ok = terms.length >= 1 && terms.length <= 3 && terms.every((term) => term.args === null && boundedLength(term.text));
    return ok ? null : `translate:${value} displaces the opener by more than ${MAX_TRANSLATE_PX}px (or cannot be bounded)`;
  }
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
    } else if (name === "translate" || name === "translatex" || name === "translatey" || name === "translatez" || name === "translate3d") {
      const problem = translateViolation(`transform:${text}`, args);
      if (problem) return problem;
    } else if (name === "var" || name === "calc" || name === "") return `transform:${value} cannot be proven to keep the opener`;
    if (axes && !axes.every(provablyNonzeroScale)) return `transform:${value} scales the opener to nothing or cannot be proven non-zero`;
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
  // ff8 (FF8-2): url() references an SVG filter this suite cannot resolve (it can hide, collapse or recolor the
  // opener, or point at a missing/late target); fail closed exactly like mask url().
  if (/url\(/.test(decoded)) return `filter:${value} references an unresolvable url() filter`;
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
  "opacity", "clip-path", "-webkit-clip-path", "transform", "-webkit-transform", "scale", "translate", "filter", "-webkit-filter",
  "mask", "mask-image", "-webkit-mask", "-webkit-mask-image", "content-visibility",
]);

// ff8 (FF8-4): property-name policy, kept SEPARATE from reachability (hidingViolations).
//  * Escapes are decoded exactly like a browser (greedy 1-6 hex digits, one optional whitespace terminator), so a
//    valid escaped name is judged by its decoded property: \63ontent-visibility, m\61sk-image and
//    content-vis\69 bility are guarded properties (killed by hidingViolations), while col\6fr / backgroun\64
//    decode to the ordinary properties color / background and are plain unguarded declarations (PASS).
//  * A name that decodes to something that is not a known property (e.g. content-vis\69bility, where the greedy
//    hex run "69b" swallows the "b" and the browser sees the unknown "content-visU+069Bility") is inert to the
//    browser but is an obfuscation/typo signal. That is a malformed/unknown-property policy violation reported
//    by unknownEscapedProps(), NOT a reachability finding. Known = guarded properties plus every property the
//    shipped stylesheet itself declares; unescaped unknown names are ignored (browsers drop them silently).
const KNOWN_PROPS = new Set(GUARDED_PROPS);
for (const rule of parseRules(css)) for (const { prop } of declarationList(rule.body)) KNOWN_PROPS.add(prop);

function unknownEscapedProps(body) {
  return declarationList(body)
    .filter(({ prop, escapedProp }) => escapedProp && !KNOWN_PROPS.has(prop))
    .map(({ rawProp, prop }) => `${rawProp} decodes to "${prop}", which is not a known property (malformed or unknown escaped property name)`);
}

// All value-level "present but invisible" violations in one opener rule body.
function hidingViolations(body) {
  const found = [];
  for (const { prop, value } of declarationList(body)) {
    let problem = null;
    if (prop === "opacity") problem = opacityViolation(value);
    else if (prop === "clip-path" || prop === "-webkit-clip-path") problem = clipPathViolation(value);
    else if (prop === "transform" || prop === "-webkit-transform" || prop === "scale" || prop === "translate") problem = scaleViolation(prop, value);
    else if (prop === "filter" || prop === "-webkit-filter") problem = filterViolation(value);
    else if (prop === "mask" || prop === "mask-image" || prop === "-webkit-mask" || prop === "-webkit-mask-image") problem = maskViolation(prop, value);
    else if (prop === "content-visibility") problem = contentVisibilityViolation(value);
    if (problem) found.push(problem);
  }
  return found;
}

// Full declaration policy for an opener rule body: reachability (hidingViolations) plus the separate
// malformed/unknown escaped-property policy (unknownEscapedProps).
const declarationViolations = (body) => [...hidingViolations(body), ...unknownEscapedProps(body)];

test("guard self-test: hiding mutations fail, clean opener declarations pass", (t) => {
  const hidesCore = [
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
  ];
  const hidesCv = [
    // ff7 CONTENT-VISIBILITY: hidden, unresolved var()/calc(), inherit/revert, escaped keyword and escaped property fail closed.
    // (ff8 FF8-4: the former fixture content-vis\69bility consumed THREE hex digits and was never content-visibility;
    // it moved to the malformed-property policy test and the true escape content-vis\69 bility is the guarded fixture.)
    "content-visibility:hidden", "content-visibility:var(--cv)", "content-visibility:calc(var(--cv))", "content-visibility:inherit",
    "content-visibility:h\\69dden", "content-vis\\69 bility:hidden", "\\63ontent-visibility:hidden", "content-visibility:HIDDEN !important",
    "content-visibility:var(--cv, visible)", "content-visibility:revert", "content-visibility:revert-layer",
    "content-visibility:visible(", "content-visibility:bogus", "content-visibility:v\\61r(--cv)",
  ];
  const hidesFf8 = [
    // FF8-1: bounded displacement (px/%/em/rem only, <= 100px-equivalent); +/-10000px and unboundable lengths fail.
    "transform:translateY(10000px)", "transform:translate(0px,10000px)", "transform:translate(0px, 10000px)",
    "-webkit-transform:translateY(10000px)", "transform:translate3d(0,10000px,0)", "transform:translateY(-10000px)",
    "transform:translateX(10000px)", "transform:translateY(101px)", "transform:translateY(100vh)",
    "transform:translateY(calc(10000px))", "transform:translateY(var(--y))", "transform:translateZ(10000px)",
    "transform:translateY(1000em)", "transform:tran\\73late(0,10000px)", "translate:0 10000px", "translate:10000px",
    "translate:var(--t)", "translate:calc(10000px)", "transform:matrix(1,0,0,1,0,10000)", "transform:matrix(1,0,0,1,10000,0)",
    "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,10000,0,1)", "transform:matrix(1,0,0,1,var(--x),0)",
    // FF8-2: url() filters are unresolvable and fail closed like mask url().
    "filter:url(#hide)", "-webkit-filter:url(#hide)", "filter:url('#hide')", "filter:blur(0) url(#hide)", "filter:\\75rl(#hide)",
    "filter:url(#a) opacity(1)",
    // FF8-4: escaped guarded properties stay killed (valid escapes decode to the real property).
    "m\\61sk-image:linear-gradient(transparent,transparent)", "\\63ontent-visibility:var(--cv)", "\\6fpacity:0",
    "-webkit-m\\61sk-image:url(#x)",
    // FF8-5: complete 4x4 determinant; upper-left 2x2 is invertible in every one of these.
    "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,0,0,0,0,0,1)", "-webkit-transform:matrix3d(1,0,0,0,0,1,0,0,0,0,0,0,0,0,0,1)",
    "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,0)", "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,1,0,0,0)",
    "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,0.5,0.25,0,0,2,1)", "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,var(--z),1)",
  ];
  const hideGroups = { core: hidesCore, "content-visibility": hidesCv, ff8: hidesFf8 };
  for (const [group, list] of Object.entries(hideGroups)) {
    for (const decls of list) {
      assert.ok(declarationViolations(decls).length > 0, `guard must fail for { ${decls} }`);
    }
    t.diagnostic(`static hides killed [${group}]: ${list.length}/${list.length}`);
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
    // ff8 FF8-4: valid escapes of ordinary (unguarded) properties decode to color/background/display/overflow and pass.
    "col\\6fr:red", "backgroun\\64:red", "\\64isplay:flex", "\\6fverflow:visible", "\\63olor:red",
    // ff8 FF8-1: ordinary small displacement stays clean; bare 0, %, em/rem and unitless matrix offsets within 100px.
    "transform:translateY(10px)", "transform:translate(-50%,-50%)", "transform:translateX(100px)", "transform:translateY(-2px)",
    "transform:translateY(1rem)", "transform:translate(0,0)", "transform:translate3d(0,4px,0)", "translate:0 4px", "translate:none",
    "transform:matrix(1,0,0,1,0,2)", "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,4,0,1)",
    // ff8 FF8-5: ordinary 3D Z-rotation / non-singular matrix3d (full determinant non-zero) stays clean.
    "transform:matrix3d(0.866,0.5,0,0,-0.5,0.866,0,0,0,0,1,0,0,0,0,1)", "transform:matrix3d(2,0,0,0,0,0.5,0,0,0,0,3,0,0,0,0,1)",
    "transform:matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1)", "transform:matrix3d(0,1,0,0,-1,0,0,0,0,0,1,0,0,0,0,1)",
  ];
  for (const decls of clean) {
    assert.deepEqual(declarationViolations(decls), [], `guard must pass for { ${decls} }`);
  }
  t.diagnostic(`static cleans passed: ${clean.length}/${clean.length}`);
});

test("ff8 FF8-4: exact decimal escape decoding, valid-decoded vs malformed/unknown property policy", () => {
  // Decoder facts: greedy hex, single whitespace terminator.
  assert.equal(decodeCssEscapes("col\\6fr"), "color");
  assert.equal(decodeCssEscapes("backgroun\\64"), "background");
  assert.equal(decodeCssEscapes("\\63ontent-visibility"), "content-visibility");
  assert.equal(decodeCssEscapes("m\\61sk-image"), "mask-image");
  assert.equal(decodeCssEscapes("content-vis\\69 bility"), "content-visibility");
  assert.equal(decodeCssEscapes("content-vis\\69bility"), "content-vis\u069bility", "\\69b is ONE escape (U+069B)");
  // Valid-decoded unguarded properties: no reachability finding, no policy finding (diagnostic names the real property).
  for (const body of ["col\\6fr:red", "backgroun\\64:red"]) {
    assert.deepEqual(hidingViolations(body), []);
    assert.deepEqual(unknownEscapedProps(body), []);
  }
  // Valid-decoded guarded properties: reachability kills them, and no "unknown property" noise.
  for (const body of ["m\\61sk-image:linear-gradient(transparent,transparent)", "content-vis\\69 bility:hidden", "\\63ontent-visibility:hidden"]) {
    assert.ok(hidingViolations(body).length > 0, `${body} must be a reachability finding`);
    assert.deepEqual(unknownEscapedProps(body), [], `${body} decodes to a known property`);
  }
  // Malformed/unknown policy (separate from reachability): content-vis\69bility is not content-visibility, so it is
  // NOT a reachability finding, but an escaped name that decodes to an unknown property is rejected by policy.
  const malformed = "content-vis\\69bility:hidden";
  assert.deepEqual(hidingViolations(malformed), [], "malformed name is not a reachability finding");
  const policy = unknownEscapedProps(malformed);
  assert.equal(policy.length, 1);
  assert.match(policy[0], /not a known property/);
  assert.match(policy[0], /content-vis\u069bility/, "diagnostic shows the real decoded name");
  assert.ok(declarationViolations(malformed).length > 0, "combined policy rejects the malformed escaped property");
  // Unescaped unknown names are inert and ignored (browsers drop them); only escapes are suspicious.
  assert.deepEqual(declarationViolations("opacty:0"), []);
});

test("ff8 FF8-6: intentional-hide exclusion applies to the selected subject only", () => {
  const subjectHidden = [
    "#flashcardsWorkspace .workspace-actions .nav-buttons", ".header-actions #shuffleBtn", ".header-actions #resetBtn",
    "#shuffleBtn", ".nav-buttons", ".workspace-actions > .nav-buttons", ".nav-buttons::before", ".header-actions   #resetBtn",
  ];
  for (const selector of subjectHidden) assert.ok(targetsIntentionallyHidden(selector), `${selector} targets a hidden element`);
  const subjectNotHidden = [
    ".workspace-actions:has(.nav-buttons)", ".header-actions:has(#shuffleBtn)", ".workspace-actions:not(.nav-buttons)",
    ".workspace-actions:is(.nav-buttons, #resetBtn)", ".header-actions[data-x~='#shuffleBtn']", ".nav-buttons .fsr-open-study",
    ".nav-buttons ~ .workspace-actions", "#flashcardsWorkspace .workspace-actions .fsr-open-study", ".header-actions .cram-open-study",
  ];
  for (const selector of subjectNotHidden) assert.ok(!targetsIntentionallyHidden(selector), `${selector} does not target a hidden element`);

  // Production-shaped mobile block: the legitimate hidden-element rules stay excluded, nothing else does.
  const production = ".header-actions #shuffleBtn,.header-actions #resetBtn{display:none;}#flashcardsWorkspace .workspace-actions .nav-buttons{display:none;}";
  assert.equal(openerRules(production).length, 0);

  // Counterexample from seat3: near-transparent ancestor of an intentionally hidden element.
  const mutants = [
    ".workspace-actions:has(.nav-buttons){opacity:0.001!important}",
    ".workspace-actions:has(.nav-buttons){opacity:0}",
    ".header-actions:has(#shuffleBtn){opacity:0.001 !important}",
    ".workspace-actions:not(.nav-buttons){filter:url(#hide)}",
    ".workspace-actions:has(.nav-buttons, #resetBtn){transform:translateY(10000px)}",
  ];
  for (const css of mutants) {
    const rules = openerRules(css);
    assert.equal(rules.length, 1, `${css} must stay guarded (selector exclusion must not swallow it)`);
    assert.ok(declarationViolations(rules[0].body).length > 0, `${css} must produce a violation`);
  }
  // D6 (static): effective ancestor display:none is still caught by the display:none / hidden guards.
  const ancestorGone = openerRules(".workspace-actions:has(.nav-buttons){display:none}");
  assert.equal(ancestorGone.length, 1);
  assert.match(ancestorGone[0].body, /display\s*:\s*none/i);
});

test("mobile opener rules never hide or disable the openers (visibility/opacity/pointer-events/display)", () => {
  const rules = openerRules(mobileBlock(css));
  assert.ok(rules.length >= 3, "expected mobile rules covering header-actions and the fullscreen opener");
  for (const rule of rules) {
    const where = rule.selectors.join(", ");
    assert.deepEqual(declarationViolations(rule.body), [], `${where}: value-level hiding (opacity/clip-path/scale/translate/filter) or malformed escaped property`);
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
    const matching = rules.filter((rule) => rule.selectors.some((s) => s.includes(cls) && !targetsIntentionallyHidden(s)));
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
