// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4650: Home's search filters the page you are on (public/home-filter.js).
 *
 * Witnesses, over Home's real markup (lib/render.js renderPage, its `<main>` and band parsed into the one fake DOM):
 *  - the pure rules: identifier, title and project match; case and surrounding space do not matter; words are ANDed; a
 *    drawn child (even collapsed) keeps its parent; an open row always stays; an empty query shows everything;
 *  - the page: rows, blocks and sections that do not match carry `data-filtered-out` (never `.hidden`, the collapse
 *    state), Waiting on you is never touched, the line says what is left and links to the full search (trimmed, capped,
 *    encoded), and clearing the field brings every row back;
 *  - the fields: typing in the rail's field filters, the band's field is kept in step, and the band's Search opens the
 *    field instead of leaving;
 *  - live change: the observer re-applies the filter to rows added after typing, and ignores the line's own writes;
 *  - the markup: only Home draws the line and the band's field (the band's Search link stays as the no-JS way).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4650-home-filter.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { renderPage } from '../../lib/render.js';
import { renderFrame } from '../../lib/components/frame.js';
import { createFakeDom } from './helpers/fake-dom.js';
import {
  queryWords, rowMatches, decideRows, applyHomeFilter, fullSearchHref, filterLineParts, initHomeFilter,
} from '../../public/home-filter.js';

const NOW = new Date().toISOString();
const n = (identifier, title, type, children = [], depth = 0, extra = {}) => ({
  issue: { id: identifier, identifier, title, state: { type }, description: 'a description that says durian' },
  children,
  depth,
  ...extra,
});

/** Home for the owner: Running (TEST-1 with its collapsed child TEST-2), "In the last day" (TEST-3, with a fold), Up next (TEST-4). */
function homeHtml({ upNext = true } = {}) {
  return renderPage([], [{ projectId: 'p1', projectName: 'Alpha', roots: [n('TEST-1', 'Parent in progress', 'started', [n('TEST-2', 'Hidden child kiwi', 'unstarted', [], 1)])] }], [], 'Org', {
    urlKey: 'acme',
    workspace: { urlKey: 'acme', name: 'Acme', provider: 'local' },
    featureFlags: { owner: true, runControls: true },
    homeView: {
      recent: { nodes: [n('TEST-3', 'Recent banana', 'unstarted', [], 0, { projectName: 'Beta', activityKind: 'created', activityAt: NOW })], remaining: 2 },
      upNext: upNext ? [{ ...n('TEST-4', 'Next cherry', 'unstarted'), projectName: 'Gamma' }] : [],
      waiting: { cards: [], contextIds: [] },
    },
  });
}

/** Home's band, rail form and `<main>` parsed into a fresh fake DOM, with a waiting card standing in for an open question. */
function homeWorld() {
  const html = homeHtml();
  const { document, parse } = createFakeDom();
  parse(html.match(/<header class="frame-band"[\s\S]*?<\/header>/)[0]);
  parse(html.match(/<form class="frame-search"[\s\S]*?<\/form>/)[0]);
  parse(html.match(/<main[\s\S]*<\/main>/)[0]);
  const waitingBody = document.querySelector('.waiting-body');
  parse('<div class="waiting-question"><div data-testid="question-record-card" data-question-id="q1">Nothing about it matches</div></div>', waitingBody);
  document.querySelector('[data-testid="waiting-on-you"]').classList.remove('hidden');
  const observed = [];
  class Observer {
    constructor(cb) { this.cb = cb; observed.push(this); }
    observe(target, opts) { this.target = target; this.opts = opts; }
  }
  return { document, parse, observed, Observer };
}

const shownIds = (document) => [...document.querySelectorAll('.running-section .node, .up-next-section .node')]
  .filter(node => !node.parentElement.closest('.node') && !node.hasAttribute('data-filtered-out'))
  .map(node => node.getAttribute('data-id'));
const out = (document, selector) => document.querySelector(selector).hasAttribute('data-filtered-out');
const lineOf = (document) => document.querySelector('[data-testid="home-filter-line"]');
const type = (field, value) => { field.value = value; field.listenersOf('input').forEach(fn => fn({ target: field })); };

describe('LIN-4650: the pure rules', () => {
  const row = { identifier: 'TEST-7', title: 'Fix the Jira read', project: 'Harbour', children: [] };

  test('a query is trimmed, lowercased and split into words', () => {
    assert.deepEqual(queryWords('  Jira   READ '), ['jira', 'read']);
    assert.deepEqual(queryWords('   '), []);
    assert.deepEqual(queryWords(undefined), []);
  });

  test('a row matches on its identifier, title and project, in any case, every word', () => {
    assert.equal(rowMatches(queryWords('test-7'), row), true, 'identifier');
    assert.equal(rowMatches(queryWords('jira'), row), true, 'title');
    assert.equal(rowMatches(queryWords('HARBOUR'), row), true, 'project, case-insensitive');
    assert.equal(rowMatches(queryWords('jira harbour'), row), true, 'words across fields, ANDed');
    assert.equal(rowMatches(queryWords('jira linear'), row), false, 'every word must match');
    assert.equal(rowMatches(queryWords('description'), row), false, 'not what the row does not show');
  });

  test('a matching child keeps its parent; an open row always stays; no words shows everything', () => {
    const parent = { ...row, title: 'Parent', children: [{ identifier: 'TEST-8', title: 'kiwi child', children: [] }] };
    assert.equal(rowMatches(queryWords('kiwi'), parent), true);
    assert.equal(rowMatches(queryWords('nothing'), { ...row, open: true }), true);
    assert.deepEqual(decideRows('', [row, parent]), [true, true]);
    assert.deepEqual(decideRows('kiwi', [row, parent]), [false, true]);
  });

  test('the full search link trims, caps at the field\'s maxlength and encodes', () => {
    assert.equal(fullSearchHref('/workspace/acme/search', '  a&b “c” '), '/workspace/acme/search?q=a%26b%20%E2%80%9Cc%E2%80%9D');
    assert.equal(fullSearchHref('/workspace/acme/search', 'x'.repeat(250), 200), `/workspace/acme/search?q=${'x'.repeat(200)}`);
  });

  test('the line\'s words: showing N of M, or nothing on Home matches; nothing without a query', () => {
    assert.deepEqual(filterLineParts('  ', { shown: 1, total: 3 }), []);
    assert.equal(filterLineParts('kiwi', { shown: 1, total: 3 })[0].text, 'Showing 1 of 3 rows for “kiwi”. ');
    assert.equal(filterLineParts('zzz', { shown: 0, total: 3 })[0].text, 'No row on Home matches “zzz”. ');
    assert.equal(filterLineParts('zzz', { shown: 0, total: 3 })[1].link, 'Search the whole workspace for “zzz” ›');
  });
});

describe('LIN-4650: the filter on Home\'s markup', () => {
  test('a query hides what does not match by data-filtered-out, never .hidden, and never Waiting on you', () => {
    const { document } = homeWorld();
    const main = document.querySelector('main');
    const hiddenBefore = [...document.querySelectorAll('.hidden')].length;
    assert.deepEqual(applyHomeFilter(main, 'banana'), { shown: 1, total: 3 });
    assert.deepEqual(shownIds(document), ['TEST-3']);
    assert.equal(out(document, '.running-items'), true, 'the Running block with no row left is hidden');
    assert.equal(out(document, '.running-recent'), false);
    assert.equal(out(document, '.up-next-section'), true, 'a section with no row left is hidden whole, header included');
    assert.equal(out(document, '.running-section'), false);
    assert.equal([...document.querySelectorAll('.hidden')].length, hiddenBefore, 'the collapse state is untouched');
    assert.equal(document.querySelector('[data-testid="waiting-on-you"] [data-filtered-out]'), null, 'Waiting is never filtered');
    assert.equal(out(document, '[data-testid="waiting-on-you"]'), false);
  });

  test('a collapsed child\'s match keeps its parent without opening it; the project name matches', () => {
    const { document } = homeWorld();
    const main = document.querySelector('main');
    applyHomeFilter(main, 'KIWI');
    assert.deepEqual(shownIds(document), ['TEST-1']);
    assert.ok(document.querySelector('.node[data-id="TEST-2"]').classList.contains('hidden'), 'the child stays collapsed');
    applyHomeFilter(main, 'gamma');
    assert.deepEqual(shownIds(document), ['TEST-4']);
  });

  test('an open row stays whatever is typed; an empty query brings every row and section back', () => {
    const { document } = homeWorld();
    const main = document.querySelector('main');
    document.querySelector('.details[data-details-for="TEST-4"]').classList.remove('hidden');
    assert.deepEqual(applyHomeFilter(main, 'nothing matches this'), { shown: 1, total: 3 });
    assert.deepEqual(shownIds(document), ['TEST-4']);
    assert.deepEqual(applyHomeFilter(main, '   '), { shown: 3, total: 3 });
    assert.equal(document.querySelectorAll('[data-filtered-out]').length, 0);
  });
});

describe('LIN-4650: the fields, the line and live change', () => {
  test('typing in the rail filters in place, fills the line with the full search, and keeps the band\'s field in step', () => {
    const { document, Observer } = homeWorld();
    const filter = initHomeFilter({ doc: document, Observer });
    assert.ok(filter, 'Home wires the filter');
    const rail = document.querySelector('[data-testid="rail-search-input"]');
    const band = document.querySelector('[data-testid="frame-band-search-input"]');
    assert.ok(lineOf(document).classList.contains('hidden'), 'no query, no line');

    type(rail, 'banana');
    assert.deepEqual(shownIds(document), ['TEST-3']);
    assert.equal(band.value, 'banana', 'one query state');
    assert.equal(lineOf(document).classList.contains('hidden'), false);
    assert.equal(lineOf(document).textContent, 'Showing 1 of 3 rows for “banana”. Search the whole workspace for “banana” ›');
    const link = document.querySelector('[data-testid="home-filter-search-link"]');
    assert.equal(link.getAttribute('href'), '/workspace/acme/search?q=banana');

    type(band, 'zz <b>');
    assert.equal(rail.value, 'zz <b>');
    assert.equal(lineOf(document).textContent, 'No row on Home matches “zz <b>”. Search the whole workspace for “zz <b>” ›');
    assert.equal(lineOf(document).querySelector('b'), null, 'the query is text, never markup');
    assert.equal(document.querySelector('[data-testid="home-filter-search-link"]').getAttribute('href'), '/workspace/acme/search?q=zz%20%3Cb%3E');
    assert.equal(document.querySelector('[data-testid="home-desk-live"], [data-testid="home-filter-live"]').textContent, 'No row on Home matches');

    type(rail, '');
    assert.deepEqual(shownIds(document), ['TEST-1', 'TEST-3', 'TEST-4']);
    assert.ok(lineOf(document).classList.contains('hidden'));
  });

  test('the band\'s Search opens the band\'s field on Home instead of leaving', () => {
    const { document, Observer } = homeWorld();
    initHomeFilter({ doc: document, Observer });
    const linkEl = document.querySelector('[data-testid="frame-band-search"]');
    const form = document.querySelector('[data-testid="frame-band-find"]');
    assert.equal(form.hidden, true, 'drawn hidden: without JS the link is the way');
    let prevented = false;
    linkEl.listenersOf('click').forEach(fn => fn({ preventDefault: () => { prevented = true; } }));
    assert.equal(prevented, true);
    assert.equal(form.hidden, false);
    assert.equal(linkEl.hidden, true);
    assert.equal(document.activeElement, document.querySelector('[data-testid="frame-band-search-input"]'));
  });

  test('rows added after typing are filtered by the observer; the line\'s own writes do not wake it', async () => {
    const { document, parse, observed, Observer } = homeWorld();
    initHomeFilter({ doc: document, Observer });
    const main = document.querySelector('main');
    assert.equal(observed.length, 1);
    assert.equal(observed[0].target, main);
    assert.deepEqual(observed[0].opts, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    type(document.querySelector('[data-testid="rail-search-input"]'), 'banana');

    // A fold (or a placement swap) adds rows: one that matches, one that does not.
    const recent = document.querySelector('.running-recent-items');
    parse('<div class="node" data-id="TEST-5"><div class="line" data-identifier="TEST-5"><span class="title">More banana</span></div></div><div class="node" data-id="TEST-6"><div class="line" data-identifier="TEST-6"><span class="title">Apple</span></div></div>', recent);
    observed[0].cb([{ target: recent }]);
    await Promise.resolve();
    assert.deepEqual(shownIds(document), ['TEST-3', 'TEST-5']);
    assert.match(lineOf(document).textContent, /^Showing 2 of 5 rows/);

    // The filter's own line write: no re-apply (a row added without a desk mutation record stays as it is).
    parse('<div class="node" data-id="TEST-9"><div class="line" data-identifier="TEST-9"><span class="title">Pear</span></div></div>', recent);
    observed[0].cb([{ target: lineOf(document) }]);
    await Promise.resolve();
    assert.equal(document.querySelector('.node[data-id="TEST-9"]').hasAttribute('data-filtered-out'), false);
  });

  test('closing an opened row re-applies the filter (a class change on .details wakes the observer); other class changes do not', async () => {
    const { document, observed, Observer } = homeWorld();
    initHomeFilter({ doc: document, Observer });
    const details = document.querySelector('.details[data-details-for="TEST-4"]');
    details.classList.remove('hidden');
    type(document.querySelector('[data-testid="rail-search-input"]'), 'nothing matches this');
    assert.deepEqual(shownIds(document), ['TEST-4'], 'the open row stays');

    // Closing it is a `hidden` toggle on .details: the row goes with no further keystroke.
    details.classList.add('hidden');
    observed[0].cb([{ type: 'attributes', target: details }]);
    await Promise.resolve();
    assert.deepEqual(shownIds(document), []);
    assert.match(lineOf(document).textContent, /^No row on Home matches/);

    // A class change on anything else (a fold, the line's own hidden toggle) is not a reason to re-apply.
    details.classList.remove('hidden');
    observed[0].cb([{ type: 'attributes', target: document.querySelector('.node[data-id="TEST-1"]') }]);
    await Promise.resolve();
    assert.deepEqual(shownIds(document), [], 'an unrelated class record leaves the filter as it was');
  });

  test('the field\'s value at startup is applied (back-navigation can restore it)', () => {
    const { document, Observer } = homeWorld();
    document.querySelector('[data-testid="rail-search-input"]').value = 'cherry';
    initHomeFilter({ doc: document, Observer });
    assert.deepEqual(shownIds(document), ['TEST-4']);
  });

  test('off Home there is no line, so nothing is wired', () => {
    const { document, parse } = createFakeDom();
    parse('<form class="frame-search" action="/workspace/acme/search"><input data-testid="rail-search-input"></form><main></main>');
    assert.equal(initHomeFilter({ doc: document, Observer: null }), null);
  });
});

describe('LIN-4650: the markup', () => {
  test('Home draws the line empty and hidden, and the band\'s hidden field beside the band\'s Search link', () => {
    const html = homeHtml();
    assert.match(html, /<p class="home-filter-line hidden" data-testid="home-filter-line"><\/p>/);
    assert.match(html, /<a class="frame-band__search" href="\/workspace\/acme\/search" data-testid="frame-band-search">Search<\/a>/);
    assert.match(html, /<form class="frame-band__find" role="search" action="\/workspace\/acme\/search" method="get" hidden data-testid="frame-band-find">/);
    assert.match(html, /<input type="search" name="q" class="frame-search__input" aria-label="Filter tasks on Home"[^>]*maxlength="200"/);
  });

  test('Backlog and other pages draw neither', () => {
    const backlog = renderPage([], [], [], 'Org', { urlKey: 'acme', workspace: { urlKey: 'acme', name: 'Acme', provider: 'local' }, pageMode: 'backlog' });
    const search = renderFrame({ place: 'search', urlKey: 'acme' });
    for (const html of [backlog, search]) {
      assert.ok(!html.includes('home-filter-line'));
      assert.ok(!html.includes('frame-band-find'));
      assert.ok(html.includes('data-testid="frame-band-search"'), 'the band\'s Search link stays');
    }
  });
});
