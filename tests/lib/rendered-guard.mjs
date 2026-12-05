// Rendered-layer guard for the phone openers.
//   collectState(page, id)   reads computed + layout state of the opener and every ancestor inside the page;
//   renderedViolations(state) judges it (pure, so mutation probes can assert rejection).
//
// PR #7 fix-forward 8 (FF8-1..6) additions: bounded vertical displacement / intended-container reachability,
// unresolved url() filters, content-visibility:auto allowed once reachable, 4x4 transform determinants and the
// *effective* (stacked) opacity along the ancestor chain.

// Visibility policy: the opener must be fully opaque. The static guard rejects any opacity < 1; the rendered guard
// tolerates only sub-percent rounding noise so a faint ancestor (opacity .001, .5, .9 * .9) is rejected.
export const OPAQUE_MIN = 0.99;
// Max vertical drift (CSS px) of an element outside its parent's box (matches the static guard's 48px bound).
export const CONTAINER_TOLERANCE_PX = 48;
export const MIN_TAP_TARGET_PX = 36;

export async function collectState(page, id) {
  return page.evaluate(({ targetId, tolerance }) => {
    const el = document.getElementById(targetId);
    if (!el) return { exists: false };
    const style = getComputedStyle(el);
    const labelOf = (node) => (node.id ? `#${node.id}` : node.tagName.toLowerCase() + (node.classList.length ? `.${node.classList[0]}` : ""));
    const rect = el.getBoundingClientRect();

    // Ancestor chain (opener first) with stacked opacity.
    let ancestorsRendered = true;
    let effectiveOpacity = 1;
    const maskedOrSkipped = [];
    const autoSkipNodes = [];
    const filterProblems = [];
    const singularTransforms = [];
    const det4 = (m) => {
      const a = [
        [m.m11, m.m12, m.m13, m.m14], [m.m21, m.m22, m.m23, m.m24],
        [m.m31, m.m32, m.m33, m.m34], [m.m41, m.m42, m.m43, m.m44],
      ];
      const det3 = (r, c) => {
        const rows = r.map((i) => c.map((j) => a[i][j]));
        return rows[0][0] * (rows[1][1] * rows[2][2] - rows[1][2] * rows[2][1])
          - rows[0][1] * (rows[1][0] * rows[2][2] - rows[1][2] * rows[2][0])
          + rows[0][2] * (rows[1][0] * rows[2][1] - rows[1][1] * rows[2][0]);
      };
      let sum = 0;
      for (let j = 0; j < 4; j += 1) {
        const cols = [0, 1, 2, 3].filter((x) => x !== j);
        sum += (j % 2 === 0 ? 1 : -1) * a[0][j] * det3([1, 2, 3], cols);
      }
      return sum;
    };
    for (let node = el; node; node = node.parentElement) {
      const s = getComputedStyle(node);
      const label = labelOf(node);
      if (node !== el && (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0)) ancestorsRendered = false;
      effectiveOpacity *= Number(s.opacity);
      const maskImage = s.maskImage || s.webkitMaskImage || "none";
      if (maskImage !== "none") maskedOrSkipped.push(`${label} mask-image:${maskImage}`);
      // content-visibility:auto only skips off-screen content; it is judged by reachability below, anything else
      // that is not `visible` (hidden, unknown) fails.
      if (s.contentVisibility === "auto") autoSkipNodes.push(label);
      else if (s.contentVisibility && s.contentVisibility !== "visible") maskedOrSkipped.push(`${label} content-visibility:${s.contentVisibility}`);
      const filter = s.filter || s.webkitFilter || "none";
      if (filter !== "none") {
        if (/url\(/i.test(filter)) filterProblems.push(`${label} filter:${filter} (unresolved url())`);
        for (const stage of filter.matchAll(/opacity\(\s*([^)]*)\)/gi)) {
          const raw = stage[1].trim();
          const factor = raw.endsWith("%") ? Number(raw.slice(0, -1)) / 100 : Number(raw);
          if (!(factor >= 1)) filterProblems.push(`${label} filter:${filter} (opacity stage)`);
        }
      }
      if (s.transform && s.transform !== "none") {
        let det = NaN;
        try { det = det4(new DOMMatrix(s.transform)); } catch (_error) { /* unparsable stays NaN */ }
        if (!(det !== 0 && Number.isFinite(det))) singularTransforms.push(`${label} transform:${s.transform} (determinant ${det})`);
      }
    }

    // Intended-container reachability: every node of the chain must stay inside its parent's box (+ tolerance), so a
    // translateY(10000px)/top:10000px on the opener *or an ancestor* is caught, while a scroll container may scroll.
    const displaced = [];
    for (let node = el; node.parentElement && node.parentElement !== document.documentElement; node = node.parentElement) {
      const parent = node.parentElement;
      const ps = getComputedStyle(parent);
      const pr = parent.getBoundingClientRect();
      const nr = node.getBoundingClientRect();
      if (ps.display === "contents" || getComputedStyle(node).display === "contents" || pr.height === 0 || nr.height === 0) continue;
      if (/auto|scroll/.test(ps.overflowY)) continue;
      if (nr.top < pr.top - tolerance || nr.bottom > pr.bottom + tolerance) {
        displaced.push(`${labelOf(node)} outside ${labelOf(parent)} (top ${Math.round(nr.top - pr.top)}px, bottom ${Math.round(nr.bottom - pr.bottom)}px)`);
      }
    }

    const layout = {
      width: rect.width,
      height: rect.height,
      left: rect.left,
      right: rect.right,
      viewport: window.innerWidth,
      clientRects: el.getClientRects().length,
    };

    // Reachability by normal scrolling: scroll the opener into view, then it must sit inside the viewport and be the
    // hit-test target at its centre. (Done last: it moves the scroll position.)
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    const after = el.getBoundingClientRect();
    const hit = document.elementFromPoint(after.left + after.width / 2, after.top + after.height / 2);
    const reachable = Boolean(hit) && (hit === el || el.contains(hit)) && after.top >= -0.5 && after.bottom <= window.innerHeight + 0.5;
    const skippedByAuto = autoSkipNodes.length > 0 && typeof el.checkVisibility === "function" && !el.checkVisibility({ contentVisibilityAuto: true });

    return {
      exists: true,
      hiddenAttr: el.hidden,
      display: style.display,
      visibility: style.visibility,
      opacity: Number(style.opacity),
      effectiveOpacity,
      ancestorsRendered,
      maskedOrSkipped,
      autoSkipNodes,
      skippedByAuto,
      filterProblems,
      singularTransforms,
      displaced,
      reachable,
      ...layout,
    };
  }, { targetId: id, tolerance: CONTAINER_TOLERANCE_PX });
}

export function renderedViolations(state) {
  const found = [];
  if (!state.exists) return ["opener must exist"];
  if (state.hiddenAttr !== false) found.push("hidden attribute must be cleared");
  if (state.display === "none") found.push("computed display");
  if (state.visibility !== "visible") found.push("computed visibility");
  if (!(state.opacity > 0)) found.push("computed opacity");
  if (!(state.effectiveOpacity >= OPAQUE_MIN)) found.push(`effective opacity ${state.effectiveOpacity} (opener x ancestors) is below ${OPAQUE_MIN}`);
  if (!state.ancestorsRendered) found.push("no ancestor may hide the opener");
  if (!(state.clientRects > 0 && state.width > 0 && state.height > 0)) found.push("opener must have a layout box");
  if (!(state.left >= 0 && state.right <= state.viewport + 0.5)) found.push("opener must sit inside the viewport horizontally");
  if (state.maskedOrSkipped.length) found.push(`mask/content-visibility: ${state.maskedOrSkipped.join("; ")}`);
  if (state.filterProblems.length) found.push(`filter: ${state.filterProblems.join("; ")}`);
  if (state.singularTransforms.length) found.push(`singular transform: ${state.singularTransforms.join("; ")}`);
  if (state.displaced.length) found.push(`displaced out of its container: ${state.displaced.join("; ")}`);
  // content-visibility:auto is permitted when the opener is reachable (hit-test after scrolling) and not skipped;
  // activation itself is asserted by the rendered viewport test's real click.
  if (!state.reachable) found.push("opener is not reachable by scrolling it into view (hit-test failed)");
  if (state.skippedByAuto) found.push(`content-visibility:auto skipped the opener (${state.autoSkipNodes.join(", ")})`);
  if (!(state.height >= MIN_TAP_TARGET_PX)) found.push(`tap target height ${state.height}`);
  if (!(state.width >= MIN_TAP_TARGET_PX)) found.push(`tap target width ${state.width}`);
  return found;
}
