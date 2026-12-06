// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4664: the spacing measures, run in the page. Shared by tests/e2e/lin-4664-spacing-390.spec.js, which walks every
 * framed and public page, and tests/e2e/workshop/archive-spacing-390.spec.js, which measures the real archive (LIN-4762:
 * the archive is workshop-only). The measures and which of them fail a walk are documented in the walk's spec.
 */

/** The measures a walk asserts; any other is an annotation for a person. */
export const ASSERTED = new Set(['list-no-gutter', 'flush-edge', 'wrap-row-gap', 'markerless-indent', 'page-wider']);

// Runs in the page. Returns one entry per kind and place.
export function audit() {
  const W = window.innerWidth;
  const found = [];
  const px = (v) => parseFloat(v) || 0;
  const transparent = (c) => c === 'transparent' || /rgba\(.*,\s*0\)$/.test(c);
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    for (let e = el; e; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
      if (e.tagName === 'DETAILS' && !e.open && e !== el && !el.closest('summary')) return false;
    }
    return true;
  };
  const name = (el) => {
    const parts = [];
    for (let e = el, i = 0; e && e.nodeType === 1 && i < 3; e = e.parentElement, i += 1) {
      let p = e.tagName.toLowerCase();
      if (e.dataset.testid) p += `[data-testid="${e.dataset.testid}"]`;
      else if (e.classList.length) p += `.${[...e.classList].join('.')}`;
      parts.unshift(p);
    }
    return parts.join(' > ');
  };
  const textRects = (root, limit = 40) => {
    const rects = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n && rects.length < limit; n = walker.nextNode()) {
      if (!n.textContent.trim() || !visible(n.parentElement)) continue;
      if (n.parentElement.closest('pre, textarea, input, select, svg, canvas, [aria-hidden="true"]')) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of range.getClientRects()) if (r.width > 0) rects.push({ r, el: n.parentElement });
    }
    return rects;
  };
  const marks = (li) => {
    const s = getComputedStyle(li);
    return s.display === 'list-item' && s.listStyleType !== 'none' && s.listStylePosition === 'outside';
  };

  // 1. list-no-gutter, and 4. markerless-indent (the base gutter turned off by a later zero-specificity rule, which
  // any class rule still beats, so only a list whose padding is the base rule's changes)
  const lists = [...document.querySelectorAll('ul, ol')].filter(visible);
  const before = lists.map(l => getComputedStyle(l).paddingLeft);
  const off = document.createElement('style');
  off.textContent = ':where(ul, ol) { padding-left: 0; }';
  document.head.append(off);
  const without = lists.map(l => getComputedStyle(l).paddingLeft);
  off.remove();
  lists.forEach((list, i) => {
    const items = [...list.children].filter(c => c.tagName === 'LI' && visible(c));
    const li = items[0];
    if (!li) return;
    if (marks(li)) {
      const box = list.parentElement;
      const bs = getComputedStyle(box);
      const containerLeft = box.getBoundingClientRect().left + px(bs.borderLeftWidth) + px(bs.paddingLeft);
      const indent = Math.round(li.getBoundingClientRect().left - containerLeft);
      if (indent < px(getComputedStyle(li).fontSize)) found.push({ kind: 'list-no-gutter', where: name(list), detail: `item ${indent}px inside its container` });
    } else if (!items.some(marks) && before[i] !== without[i]) {
      found.push({ kind: 'markerless-indent', where: name(list), detail: `no markers, padding-left ${before[i]} from the base list gutter` });
    }
  });

  // 2. flush-edge
  for (const el of document.querySelectorAll('body *')) {
    if (!visible(el) || el.closest('pre, table, svg, button, summary, [role="button"], a, label, select, input, textarea')) continue;
    const s = getComputedStyle(el);
    if (!/block|flex|grid|list-item/.test(s.display)) continue;
    const bl = px(s.borderLeftWidth);
    const accent = bl >= 1 && s.borderLeftStyle !== 'none' && !transparent(s.borderLeftColor);
    const filled = !transparent(s.backgroundColor) && el !== document.body && el.tagName !== 'HTML';
    if (!accent && !filled) continue;
    if (px(s.paddingLeft) >= 2) continue;
    const inner = el.getBoundingClientRect().left + bl;
    const hit = textRects(el).find(({ r }) => r.left - inner < 2 && r.left - inner > -1);
    if (hit) found.push({ kind: 'flush-edge', where: name(el), detail: `${accent ? `${bl}px left border` : `fill ${s.backgroundColor}`}, padding-left ${s.paddingLeft}; text "${hit.el.textContent.trim().slice(0, 40)}"` });
  }

  // viewport-edge (reported, not asserted)
  for (const { r, el } of textRects(document.querySelector('main') || document.body, 4000)) {
    if (el.closest('[data-testid="frame-rail"], [data-testid="frame-band"]')) continue;
    if (r.left < 8 || r.right > W - 8) found.push({ kind: 'viewport-edge', where: name(el), detail: `text "${el.textContent.trim().slice(0, 40)}" at ${Math.round(r.left)}–${Math.round(r.right)} of ${W}` });
  }

  // page-wider: the page scrolls sideways, or a box's content runs past it. Each box's scrollWidth is compared with
  // its clientWidth, since html's `overflow-x: clip` hides an overflow from the page's own scrollWidth (Lesson,
  // docs/areas/front-end-browser.md, LIN-4560). A box that scrolls by design (overflow-x auto or scroll, a pre)
  // and whatever is inside it are skipped, and so are a field (its text scrolls inside it) and a box that truncates
  // its line with an ellipsis (the band's page name, a timeline bar's label).
  const doc = document.documentElement;
  if (doc.scrollWidth > doc.clientWidth + 1) found.push({ kind: 'page-wider', where: 'html', detail: `scrollWidth ${doc.scrollWidth} > clientWidth ${doc.clientWidth}` });
  const scrolls = (e) => { const x = getComputedStyle(e).overflowX; return x === 'auto' || x === 'scroll'; };
  for (const el of document.querySelectorAll('body *')) {
    if (el.clientWidth === 0 || el.scrollWidth <= el.clientWidth + 1 || !visible(el) || el.closest('pre, svg, canvas, textarea, select, input')) continue;
    if (getComputedStyle(el).textOverflow === 'ellipsis') continue;
    let inScroller = false;
    for (let e = el; e && e !== doc; e = e.parentElement) if (scrolls(e)) { inScroller = true; break; }
    if (inScroller) continue;
    // Name what sticks out: the deepest descendant past the box's right edge, a field included, so the failure says
    // what to fix rather than only which ancestors grew.
    const edge = el.getBoundingClientRect().left + el.clientLeft + el.clientWidth;
    const past = [...el.querySelectorAll('*')].filter(d => d.getBoundingClientRect().right > edge + 1 && d.getBoundingClientRect().width > 0);
    const culprit = past.find(d => !past.some(o => o !== d && d.contains(o)));
    const by = culprit ? `; ${name(culprit)} ends at ${Math.round(culprit.getBoundingClientRect().right - edge)}px past it, ${Math.round(culprit.getBoundingClientRect().width)}px wide, min-width ${getComputedStyle(culprit).minWidth}` : '';
    found.push({ kind: 'page-wider', where: name(el), detail: `scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}${by}` });
  }

  // 3. wrap-row-gap
  for (const el of document.querySelectorAll('body *')) {
    if (!visible(el)) continue;
    const s = getComputedStyle(el);
    if (!/flex/.test(s.display) || s.flexWrap !== 'wrap' || s.flexDirection !== 'row') continue;
    const kids = [...el.children].filter(visible);
    if (kids.length < 2) continue;
    const tops = new Set(kids.map(k => Math.round(k.getBoundingClientRect().top)));
    if (tops.size < 2) continue;
    const plain = kids.every(k => { const ks = getComputedStyle(k); return px(ks.borderTopWidth) === 0 && transparent(ks.backgroundColor); });
    const lh = px(s.lineHeight) || px(s.fontSize) * 1.2;
    if (plain && px(s.rowGap) > lh / 2) found.push({ kind: 'wrap-row-gap', where: name(el), detail: `row-gap ${s.rowGap} vs line ${Math.round(lh)}px, ${tops.size} rows` });
  }

  const seen = new Map();
  for (const f of found) {
    const k = `${f.kind}|${f.where}`;
    if (!seen.has(k)) seen.set(k, f);
  }
  return [...seen.values()];
}

/** Measures one loaded page: each asserted fault into `faults`, each other note into `notes`, labelled. */
export async function measure(page, label, faults, notes) {
  // A bounded settle: a page that polls may never go idle, and the measures read layout, not late data.
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  for (const f of await page.evaluate(audit)) {
    const line = `${label}: ${f.kind} ${f.where} (${f.detail})`;
    (ASSERTED.has(f.kind) ? faults : notes).push(line);
  }
}
