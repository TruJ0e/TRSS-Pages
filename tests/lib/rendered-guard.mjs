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
// Sub-pixel layout rounding allowed on the displacement bounds (an exact 24px + 24px chain measures 48px +/- noise).
export const DISPLACEMENT_EPSILON_PX = 0.05;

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
    // ff9 (FF8-1 residual): each node may stay within `tolerance` of its parent, and the excursions of the whole chain are
    // also summed (opener +48 and parent +48 is 96 from the grandparent), see excursionTotal below.
    const displaced = [];
    // ff11 (seat3 contents bypass): a display:contents ancestor has no box, so it must be transparent to the
    // excursion comparison, not a reason to skip it. The subject (starting at the opener) is compared against its
    // nearest boxed ancestor; contents ancestors are walked through without resetting the subject, so
    // contents + grandparent top:80px registers the opener's 80px excursion past the grandparent. A zero-height
    // boxed ancestor is a point box: the subject's top must sit within tolerance of that point (its bottom has no
    // extent to overflow), and the point itself is then judged against the next boxed ancestor, so a zero-height
    // wrapper at top:10000px is caught at the wrapper-vs-grandparent pair.
    const chainExcursions = (onNode) => {
      let total = 0;
      let down = 0;
      let up = 0;
      let subject = el;
      for (let anc = el.parentElement; anc && anc !== document.documentElement; anc = anc.parentElement) {
        const as = getComputedStyle(anc);
        if (as.display === "contents") continue;
        const ar = anc.getBoundingClientRect();
        const sr = subject.getBoundingClientRect();
        if (/auto|scroll/.test(as.overflowY)) { subject = anc; continue; }
        const pairDown = ar.height === 0 ? Math.max(0, sr.top - ar.top) : Math.max(0, sr.bottom - ar.bottom);
        const pairUp = Math.max(0, ar.top - sr.top);
        total += Math.max(pairDown, pairUp);
        down += pairDown;
        up += pairUp;
        if (onNode) onNode(subject, anc, sr, ar);
        subject = anc;
      }
      return { total, down, up };
    };
    chainExcursions((node, parent, nr, pr) => {
      const downPx = pr.height === 0 ? nr.top - pr.top : nr.bottom - pr.bottom;
      if (nr.top < pr.top - tolerance || downPx > tolerance) {
        displaced.push(`${labelOf(node)} outside ${labelOf(parent)} (top ${Math.round(nr.top - pr.top)}px, bottom ${Math.round(downPx)}px)`);
      }
    });

    // ff9: exact net vertical displacement caused by the whole transform chain (transform, translate, scale and rotate
    // on the opener and every ancestor). The opener's centre is measured with and without those properties; the browser
    // has already composed every translateY()/matrix ty/translate3d()/translate/scale-amplified offset, so this is the
    // exact net (cancelling offsets cancel, same-sign offsets add). A measurement that is not a finite number fails closed.
    const TRANSFORM_PROPS = ["transform", "translate", "scale", "rotate"];
    const centreY = () => {
      const r = el.getBoundingClientRect();
      return r.top + r.height / 2;
    };
    const withTransforms = centreY();
    const nodes = [];
    for (let node = el; node; node = node.parentElement) if (node.style) nodes.push(node);
    const snapshot = (node, props) => props.map((p) => [p, node.style.getPropertyValue(p), node.style.getPropertyPriority(p)]);
    const put = (node, saved) => {
      for (const [p, v, priority] of saved) {
        if (v) node.style.setProperty(p, v, priority);
        else node.style.removeProperty(p);
      }
    };
    // `transition:none` is applied in the same style change so removing/restoring a transform is instantaneous (an
    // in-flight transition would otherwise report the old position and hide the displacement).
    const savedTransforms = nodes.map((node) => snapshot(node, TRANSFORM_PROPS));
    const savedTransitions = nodes.map((node) => snapshot(node, ["transition"]));
    for (const node of nodes) {
      node.style.setProperty("transition", "none", "important");
      for (const p of TRANSFORM_PROPS) node.style.setProperty(p, "none", "important");
    }
    const withoutTransforms = centreY();
    // Container excursions are summed on the transform-free layout: transform displacement is already judged as an exact net
    // above, and a parent moved +30px with an opener moved -30px must not count as 60px of excursion.
    // ff10: the same excursions are kept signed (down = past a parent's bottom edge, up = past its top edge) so they can
    // be combined with the signed transform net: cancelling layout and transform offsets net out, same-sign ones add.
    const { total: excursionTotal, down: excursionDown, up: excursionUp } = chainExcursions();
    nodes.forEach((node, i) => put(node, savedTransforms[i]));
    centreY(); // flush layout while transitions are still off, then give the page its own transition back
    nodes.forEach((node, i) => put(node, savedTransitions[i]));
    const transformDisplacementY = withTransforms - withoutTransforms;

    // ff11: exact net vertical displacement caused by relative-position offsets (top/bottom/inset-block on
    // position:relative nodes in the chain), measured the same way as the transform net. Box excursion alone
    // cannot see a relative offset that stays inside a taller ancestor's slack (grandparent top:80px inside an
    // 800px-slack container registers 0 excursion at every pair), and a display:contents parent made that blind
    // spot total. Relative offsets are pure visual offsets (they do not move flow), so neutralizing them measures
    // their exact signed net: cancelling offsets cancel, same-sign offsets add. Absolutely-positioned nodes are
    // excluded (their offsets are judged by box excursion against the parent chain); sticky offsets are
    // scroll-dependent and likewise left to box excursion. Flow offsets (margins) are not neutralized: the
    // intended layout includes them, and the static guard bounds their declarations.
    const RELATIVE_PROPS = ["top", "bottom", "inset-block-start", "inset-block-end"];
    const relativeNodes = nodes.filter((node) => getComputedStyle(node).position === "relative");
    const withRelative = centreY();
    const savedRelative = relativeNodes.map((node) => snapshot(node, RELATIVE_PROPS));
    const savedRelativeTransitions = relativeNodes.map((node) => snapshot(node, ["transition"]));
    for (const node of relativeNodes) {
      node.style.setProperty("transition", "none", "important");
      for (const p of RELATIVE_PROPS) node.style.setProperty(p, "auto", "important");
    }
    const withoutRelative = centreY();
    relativeNodes.forEach((node, i) => put(node, savedRelative[i]));
    centreY(); // flush layout while transitions are still off, then give the page its own transition back
    relativeNodes.forEach((node, i) => put(node, savedRelativeTransitions[i]));
    const relativeDisplacementY = withRelative - withoutRelative;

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
      excursionTotal,
      excursionDown,
      excursionUp,
      transformDisplacementY,
      relativeDisplacementY,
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
  // ff9: bounds are on cumulative displacement. NaN/undefined/Infinity (unmeasurable) fail the `<=` comparisons, so they fail closed.
  if (!(state.excursionTotal <= CONTAINER_TOLERANCE_PX + DISPLACEMENT_EPSILON_PX)) {
    found.push(`cumulative container excursion ${state.excursionTotal}px exceeds ${CONTAINER_TOLERANCE_PX}px (summed along the ancestor chain)`);
  }
  if (!(Math.abs(state.transformDisplacementY) <= CONTAINER_TOLERANCE_PX + DISPLACEMENT_EPSILON_PX)) {
    found.push(`cumulative transform displacement ${state.transformDisplacementY}px exceeds ${CONTAINER_TOLERANCE_PX}px (net of the whole transform chain, unmeasurable fails closed)`);
  }
  // ff10: combined layout + transform displacement. The layout excursion (transform-free layout, past a parent's bottom
  // edge = +, past its top edge = -) and the signed transform net must together stay within the bound, so 40px of layout
  // excursion + 40px of transform in the same direction (80px) fails while +40 layout with -40 transform nets out. Both
  // directions of excursion are judged (a box can overflow both edges), and unmeasurable values fail closed.
  // ff11: the layout side is the larger of the past-edge excursion and the relative-offset drift (exact net of
  // top/bottom/inset-block on position:relative ancestors): a relative offset inside a taller ancestor's slack
  // registers no excursion, but it is still displacement of the opener from its intended position, and the static
  // guard already bounds such offsets cumulatively. Math.max with a NaN side stays NaN, so unmeasurable fails closed.
  const layoutDown = Math.max(state.excursionDown, Math.max(0, state.relativeDisplacementY));
  const layoutUp = Math.max(state.excursionUp, Math.max(0, -state.relativeDisplacementY));
  const combinedDown = layoutDown + state.transformDisplacementY;
  const combinedUp = -layoutUp + state.transformDisplacementY;
  if (!(Math.abs(combinedDown) <= CONTAINER_TOLERANCE_PX + DISPLACEMENT_EPSILON_PX && Math.abs(combinedUp) <= CONTAINER_TOLERANCE_PX + DISPLACEMENT_EPSILON_PX)) {
    found.push(`combined layout excursion + transform displacement (${combinedDown}px down / ${combinedUp}px up) exceeds ${CONTAINER_TOLERANCE_PX}px (unmeasurable fails closed)`);
  }
  // content-visibility:auto is permitted when the opener is reachable (hit-test after scrolling) and not skipped;
  // activation itself is asserted by the rendered viewport test's real click.
  if (!state.reachable) found.push("opener is not reachable by scrolling it into view (hit-test failed)");
  if (state.skippedByAuto) found.push(`content-visibility:auto skipped the opener (${state.autoSkipNodes.join(", ")})`);
  if (!(state.height >= MIN_TAP_TARGET_PX)) found.push(`tap target height ${state.height}`);
  if (!(state.width >= MIN_TAP_TARGET_PX)) found.push(`tap target width ${state.width}`);
  return found;
}
