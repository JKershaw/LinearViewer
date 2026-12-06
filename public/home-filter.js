// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * public/home-filter.js — Home's search filters the page you are on (LIN-4650).
 *
 * Typing in the rail's search field (or, on a phone, the band's field) narrows the rows Home has drawn, in place: no
 * navigation, no reload, no change of URL. Enter still submits the field's form to the search page, and a line under the
 * page header offers that full search for the same words, one step away. It is a filter, not a results panel (LIN-4563
 * retired the panel because it hid the desk behind its results): it never draws a second copy of a row, only hides the
 * rows that do not match.
 *
 * What it filters: the top-level rows of Running and recently moved (Running and "In the last day") and Up next, and any
 * rows a fold the reader opened has added there. Never Waiting on you: a question hidden by a filter is worse than a long
 * list. A row matches on what it shows (its identifier, title and project name), so a task's description, assignee or
 * labels are the full search's to match. A row stays when it or any row drawn under it matches (a matching child keeps
 * its parent, and does not open it), and a row whose details are open always stays, so typing never takes away the task
 * the reader is working in. A block or section with no row left is hidden whole, header included.
 *
 * Hiding uses its own attribute, `data-filtered-out` (public/style.css), never the `.hidden` class, which is the collapse
 * state that expand, collapse and the live placement's replay own.
 *
 * Live change: rows reach the desk by the placement swap, a "show N more" fold and lazy details. One MutationObserver on
 * `<main>` re-applies the filter after any change there (a row added or removed, or a row's details opened or closed;
 * coalesced to one pass per microtask, ignoring the filter line's own writes and the live region), so a future path that adds rows is covered without a call of its own.
 *
 * A module that touches no global at load (docs/areas/front-end-browser.md): `initHomeFilter` is called from
 * public/app.js's DOMContentLoaded, and the pure functions are its test seams.
 */

/** The desk sections the filter narrows, in page order. Waiting on you is deliberately not one of them. */
const FILTERED_SECTIONS = '.running-section, .up-next-section';
/** The blocks inside those sections that hold rows, each hidden whole when no row in it is left. */
const ROW_BLOCKS = '.running-items, .running-recent, .up-next-items';
const FILTERED_OUT = 'data-filtered-out';

/**
 * The query's words: trimmed, lowercased, split on whitespace. No words means no filter.
 * @param {string} query
 * @returns {string[]}
 */
export function queryWords(query) {
  return String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Whether one drawn row (or any row drawn under it) matches every word. An open row always matches.
 * @param {string[]} words
 * @param {{identifier?: string, title?: string, project?: string, open?: boolean, children?: Array}} row
 * @returns {boolean}
 */
export function rowMatches(words, row) {
  if (words.length === 0 || row.open) return true;
  const text = [row.identifier, row.title, row.project].filter(Boolean).join(' ').toLowerCase();
  if (words.every(word => text.includes(word))) return true;
  return (row.children || []).some(child => rowMatches(words, child));
}

/**
 * Which top-level rows show for a query.
 * @param {string} query
 * @param {Array} rows - rowFacts of each top-level row
 * @returns {boolean[]} one per row, true when it shows
 */
export function decideRows(query, rows) {
  const words = queryWords(query);
  return rows.map(row => rowMatches(words, row));
}

/**
 * The facts the filter reads from one drawn `.node`: what its line shows, whether its details are open, and its
 * children's facts (drawn ones, collapsed or not).
 * @param {Element} node
 */
export function rowFacts(node) {
  const line = node.querySelector(':scope > .line');
  const children = [...node.querySelectorAll(':scope > .children > .node')].map(rowFacts);
  return {
    identifier: line?.getAttribute('data-identifier') || '',
    title: line?.querySelector(':scope > .title')?.textContent || '',
    project: line?.querySelector(':scope > .in-progress-project')?.textContent || '',
    open: !!node.querySelector('.details:not(.hidden)'),
    children,
  };
}

/** The top-level rows under `root`: each `.node` with no `.node` above it. */
function topRows(root) {
  return [...root.querySelectorAll('.node')].filter(node => !node.parentElement?.closest('.node'));
}

function setOut(el, out) {
  if (out) el.setAttribute(FILTERED_OUT, '');
  else el.removeAttribute(FILTERED_OUT);
}

/**
 * Apply a query to Home's desk under `main`: mark the rows, blocks and sections that do not match. Idempotent, and
 * writes `data-filtered-out` only (so the observer, which watches the child list and `class`, is not woken by it).
 * @param {Element} main
 * @param {string} query
 * @returns {{shown: number, total: number}} the top-level rows left and drawn
 */
export function applyHomeFilter(main, query) {
  const active = queryWords(query).length > 0;
  let shown = 0;
  let total = 0;
  for (const section of main.querySelectorAll(FILTERED_SECTIONS)) {
    const rows = topRows(section);
    const keep = decideRows(query, rows.map(rowFacts));
    rows.forEach((row, i) => setOut(row, !keep[i]));
    total += rows.length;
    const left = keep.filter(Boolean).length;
    shown += left;
    for (const block of section.querySelectorAll(ROW_BLOCKS)) {
      setOut(block, active && !topRows(block).some(row => !row.hasAttribute(FILTERED_OUT)));
    }
    setOut(section, active && left === 0);
  }
  return { shown, total };
}

/**
 * The full search for the same words: the rail form's own action, `q` trimmed, capped at the field's maxlength, encoded.
 * @param {string} action - the search page's path (`/workspace/<urlKey>/search`)
 * @param {string} query
 * @param {number} [max]
 */
export function fullSearchHref(action, query, max) {
  const q = String(query || '').trim();
  const capped = max > 0 ? q.slice(0, max) : q;
  return `${action}?q=${encodeURIComponent(capped)}`;
}

/**
 * The words the filter line says, as parts: `{ text }` and the one `{ link }`. Empty for no query.
 * @param {string} query
 * @param {{shown: number, total: number}} counts
 */
export function filterLineParts(query, { shown, total }) {
  const q = String(query || '').trim();
  if (!q) return [];
  const lead = shown > 0
    ? `Showing ${shown} of ${total} ${total === 1 ? 'row' : 'rows'} for “${q}”. `
    : `No row on Home matches “${q}”. `;
  return [{ text: lead }, { link: `Search the whole workspace for “${q}” ›` }];
}

/** What the live region says for a count, once per change of it. */
export function filterAnnouncement(query, { shown, total }) {
  if (!String(query || '').trim()) return 'Filter cleared: every row shown';
  return shown > 0 ? `${shown} of ${total} rows shown` : 'No row on Home matches';
}

/**
 * Wire the filter on Home. No-op off Home (no `home-filter-line`) or without the rail's field.
 * @param {{doc?: Document, Observer?: Function}} [opts] - `Observer` is MutationObserver, injectable for tests
 * @returns {{apply: Function, setQuery: Function}|null}
 */
export function initHomeFilter({ doc = document, Observer = (typeof MutationObserver === 'function' ? MutationObserver : null) } = {}) {
  const main = doc.querySelector('main');
  const line = doc.querySelector('[data-testid="home-filter-line"]');
  const rail = doc.querySelector('[data-testid="rail-search-input"]');
  if (!main || !line || !rail) return null;
  const action = rail.closest('form')?.getAttribute('action') || '';
  const max = Number(rail.getAttribute('maxlength')) || 0;
  const band = doc.querySelector('[data-testid="frame-band-search-input"]');
  const bandForm = band?.closest('form') || null;
  const bandLink = doc.querySelector('[data-testid="frame-band-search"]');
  const fields = [rail, band].filter(Boolean);

  // The one query state both fields write and read.
  let query = rail.value || '';
  let lastLine = null;
  let lastAnnounced = null;

  function liveRegion() {
    let live = main.querySelector('[data-testid="home-desk-live"]') || main.querySelector('[data-testid="home-filter-live"]');
    if (!live) {
      // A member's Home has no desk live region (public/app.js initWaitingOnYou draws it for the owner): the filter's own.
      live = doc.createElement('div');
      live.className = 'sr-only';
      live.setAttribute('role', 'status');
      live.setAttribute('aria-live', 'polite');
      live.dataset.testid = 'home-filter-live';
      main.prepend(live);
    }
    return live;
  }

  function writeLine(counts) {
    const parts = filterLineParts(query, counts);
    const key = JSON.stringify(parts);
    if (key === lastLine) return;
    lastLine = key;
    // Text parts go in as strings (text nodes): the query is the reader's own words and never markup.
    line.replaceChildren(...parts.map(part => {
      if (part.text) return part.text;
      const a = doc.createElement('a');
      a.setAttribute('href', fullSearchHref(action, query, max));
      a.dataset.testid = 'home-filter-search-link';
      a.textContent = part.link;
      return a;
    }));
    line.classList.toggle('hidden', parts.length === 0);
  }

  function apply() {
    const counts = applyHomeFilter(main, query);
    writeLine(counts);
    const words = queryWords(query).length > 0;
    const announced = words ? `${counts.shown}/${counts.total}` : '';
    if (announced !== lastAnnounced) {
      // The first pass with no query says nothing: the page is as it was drawn.
      if (lastAnnounced !== null || words) liveRegion().textContent = filterAnnouncement(query, counts);
      lastAnnounced = announced;
    }
    return counts;
  }

  function setQuery(value, from = null) {
    query = value || '';
    for (const field of fields) if (field !== from && field.value !== query) field.value = query;
    return apply();
  }

  for (const field of fields) field.addEventListener('input', () => setQuery(field.value, field));

  // The phone band's Search opens the band's field on Home instead of leaving (the link stays as the no-JS way).
  if (band && bandForm && bandLink) {
    bandLink.addEventListener('click', (e) => {
      e.preventDefault();
      bandForm.hidden = false;
      bandLink.hidden = true;
      bandForm.closest('.frame-band')?.classList.add('frame-band--finding');
      band.value = query;
      band.focus();
    });
  }

  // Re-apply after any change to the desk's rows, once per burst. The line and the live region are the filter's own writes.
  if (Observer) {
    let pending = false;
    const observer = new Observer((records) => {
      if (pending) return;
      // A change of the desk's rows (childList), or a row's details opening or closing (a class change on `.details`:
      // show/hide toggle `hidden`, so closing the open row must re-apply the filter and let a non-matching row go).
      const outside = records.some(r => !line.contains(r.target) && !r.target.closest?.('[role="status"]')
        && (r.type !== 'attributes' || r.target.classList?.contains('details')));
      if (!outside) return;
      pending = true;
      Promise.resolve().then(() => { pending = false; apply(); });
    });
    observer.observe(main, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  }

  // Back-navigation can bring the field's value back.
  if (query) setQuery(query, rail);
  return { apply, setQuery };
}
