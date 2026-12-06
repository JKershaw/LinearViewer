// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4709 (LIN-4706 piece 2 of 2): Home's Waiting on you holds only questions, and its header says its state.
 *
 * Witnesses (plan-488f8588):
 *  - Home never reads notes: the standing, the page's row states and the live fragment ask the records store for no finding
 *    (witness 3, spied at the store, the one boundary openFindingsFor reads through), and neither Home's markup nor the
 *    fragment carries a note line, even with notes waiting for the owner (witness 3 and 4's Home half; the Notes page half is
 *    tests/unit/lin-4708-notes-page.test.js).
 *  - The server draws both header states: black and minimised at 0, orange "Waiting on you · N" and open otherwise, with every
 *    label (both chevrons, the count part, the empty line) in the markup, and the header a real button.
 *  - The browser's state rules (public/app.js syncWaitingSection) over the shared fake DOM: a question that arrives opens the
 *    section from minimised or hand-collapsed; a hand collapse lasts across a refresh with the same questions; a question
 *    answered here goes black but stays open while its settled card is in the body; the section minimises once nothing is in it.
 *    The real-browser halves (witnesses 1, 2 and 5) are tests/e2e/lin-4709-waiting-header.spec.js.
 *
 * In process, on the real records store (a MangoDB engine).
 */
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { RecordsStore, RECORDS_COLLECTION, REFS_COLLECTION, QUERY_LOG_COLLECTION } from '../../lib/records-store.js';
import { INDEX_SPECS } from '../../lib/db-indexes.js';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { createRecordWrites } from '../../lib/records/writes.js';
import { isTerminalState } from '../../lib/providers/state-map.js';
import { createWaitingStanding, createHomeRowStates } from '../../lib/home-row-states.js';
import { gatherHomePage } from '../../lib/home-pipeline.js';
import { renderWaitingSection, waitingFragmentOf } from '../../lib/waiting-section.js';
import { renderPage } from '../../lib/render.js';
import { createFakeDom } from './helpers/fake-dom.js';
import { importWorld } from './helpers/import-world.js';

const URL_KEY = 'lin-4709-ws';
const OWNER = 'acc-owner';
const harness = createMangoTmpdir('lin-4709-');
let db;
let store;
let dispatchStore;

before(() => harness.connect());
after(() => harness.close());

beforeEach(async () => {
  db = harness.freshDb();
  for (const collection of [RECORDS_COLLECTION, REFS_COLLECTION]) {
    for (const spec of INDEX_SPECS.filter((x) => x.collection === collection && x.options?.unique)) {
      await db.collection(collection).createIndex(spec.keySpec, spec.options);
    }
  }
  store = new RecordsStore({ records: db.collection(RECORDS_COLLECTION), refs: db.collection(REFS_COLLECTION), queryLog: db.collection(QUERY_LOG_COLLECTION) });
  dispatchStore = new DispatchQueueStore({ collection: db.collection('dispatch-queue'), historyCollection: db.collection('dispatch-history') });
});

const writes = () => createRecordWrites({
  recordsStore: store, isTerminalState, readTicket: null, askedText: () => '', stageKinds: ['implementation', 'review'],
  listPeople: async () => [{ accountId: OWNER, name: 'Owner' }],
});

async function seed(kind, input) {
  const out = await writes().add({ urlKey: URL_KEY, kind, by: 'review', pass: null, input: { to: `person:${OWNER}`, ...input } });
  assert.ok(!out.problems, JSON.stringify(out.problems));
  return out.record.id;
}
const seedNote = (says) => seed('finding', { says, how: 'After deploy, confirm the footer on harbour.cat.' });
const seedQuestion = () => seed('question', { asks: 'Ship it now?', options: ['yes', 'no'], recommended: 'yes', 'if-unanswered': 'wait' });

/** The records store, watched: every `find` filter it is asked, so a read of the person's findings shows. */
function watched(target) {
  const finds = [];
  const spy = Object.create(target);
  spy.find = (urlKey, filter, ...rest) => { finds.push(filter); return target.find(urlKey, filter, ...rest); };
  return { spy, findingReads: () => finds.filter((f) => f?.kind === 'finding') };
}

const deps = (recordsStore) => ({
  getLoopsForWorkspace: async () => [], dispatchStore, agentStatusStore: {}, enrichLoop: (l) => l,
  recordsStore, canonicalAccountId: async (id) => id,
});

describe('Home never reads or shows notes (witness 3)', () => {
  test('the standing, the page\'s row states and the live fragment ask the store for no finding, with notes waiting', async () => {
    // Fails before LIN-4709: createWaitingStanding called openFindingsFor, a `find` of kind finding, on every page load and every tick.
    await seedNote('The footer is wrong.');
    await seedNote('The header is wrong.');
    await seedQuestion();
    const { spy, findingReads } = watched(store);
    const standing = createWaitingStanding(deps(spy));

    // The live fragment (`GET .../api/home-waiting`, server.js) is waitingFragmentOf over this standing.
    const fragmentStanding = await standing({ urlKey: URL_KEY, accountId: OWNER });
    const fragment = waitingFragmentOf(fragmentStanding, { urlKey: URL_KEY });
    // The page: createHomeRowStates over the same standing, then the one view.
    const homeRowStates = createHomeRowStates({ ...deps(spy), deriveRunWaiting: () => ({ waiting: false }), waitingStanding: standing });
    const states = await homeRowStates({ urlKey: URL_KEY, issues: [], runControls: true, owner: true, accountId: OWNER });

    assert.deepEqual(findingReads(), [], 'no read of the person\'s findings');
    assert.equal(fragmentStanding.questions.length, 1, 'the question is read');
    assert.equal(fragment.count, 1);
    assert.equal('records' in fragmentStanding, false);
    assert.equal('records' in states, false);
    assert.doesNotMatch(fragment.html, /waiting-note|Notes for you|footer is wrong/);
  });

  test('neither the standing\'s module nor the fragment route names the notes reader', () => {
    // A guard against a second caller sneaking back: the plan's completeness search, scoped to Home's two readers.
    const rowStates = readFileSync(new URL('../../lib/home-row-states.js', import.meta.url), 'utf8');
    assert.doesNotMatch(rowStates, /openFindingsFor/);
    const server = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
    const start = server.indexOf("app.get('/workspace/:urlKey/api/home-waiting'");
    assert.ok(start > 0, 'the fragment route is found');
    const route = server.slice(start, server.indexOf('\n});', start));
    assert.doesNotMatch(route, /openFindingsFor|records/);
  });

  test('Home\'s page, with notes but no questions, is black and minimised and draws no note (witness 4, Home half)', async () => {
    await seedNote('The footer is wrong.');
    const standing = createWaitingStanding(deps(store));
    const homeRowStates = createHomeRowStates({ ...deps(store), deriveRunWaiting: () => ({ waiting: false }), waitingStanding: standing });
    const gathered = await gatherHomePage({
      fetchPageProjects: async () => ({ trees: [], inProgressTrees: [], recentActivityTrees: [], stateIssues: [] }),
      orderIssuesForSwipe: () => [],
      homeRowStates,
    }, { workspace: { urlKey: URL_KEY }, teamId: null, accountId: OWNER, assigneeName: null, resolveFlags: async () => ({ owner: true, runControls: true }) });
    assert.equal('records' in gathered.homeView.waiting, false, 'the view carries no notes');
    const html = renderPage([], [], [], 'Org', { urlKey: URL_KEY, workspaces: [], featureFlags: { owner: true, runControls: true }, homeView: gathered.homeView, rowStates: new Map(), rulingCount: 0 });
    assert.doesNotMatch(html, /waiting-note|Notes for you|footer is wrong/);
    assert.match(html, /data-testid="waiting-on-you"[^>]*data-state="clear"/);
    assert.match(html, /data-testid="waiting-header" aria-expanded="false"/);
    assert.match(html, /class="waiting-body hidden"/);
  });
});

describe('the server draws both header states, every label in the markup', () => {
  const q = (id) => ({ questionId: id, asks: 'Which?', short: 'Which?', options: ['a'], recommended: null, ticket: 'LIN-7', title: 'Fix the footer', state: 'resumable', interactive: true });

  test('nothing waiting: drawn (not hidden), black, chevron right, body minimised, count part hidden, empty line shown', () => {
    // Fails before LIN-4709: the empty section was drawn `waiting-section hidden` (LIN-4242) with a div header.
    const html = renderWaitingSection({ questions: [] }, { urlKey: URL_KEY, owner: true });
    assert.doesNotMatch(html, /waiting-section hidden/);
    assert.match(html, /data-state="clear"/);
    assert.match(html, /<button type="button" class="waiting-header" data-testid="waiting-header" aria-expanded="false" aria-controls="waiting-body">/);
    assert.match(html, /class="waiting-body hidden" id="waiting-body"/);
    assert.match(html, /class="waiting-header-count hidden" data-testid="waiting-header-count-part"> · <span data-testid="waiting-header-count">0<\/span>/);
    assert.match(html, /<p class="waiting-empty" data-testid="waiting-empty">Nothing is waiting on you<\/p>/);
    assert.match(html, /waiting-header-arrow--open[^>]*>▼</);
    assert.match(html, /waiting-header-arrow--closed[^>]*>▶</);
  });

  test('two waiting: orange, "Waiting on you · 2", chevron down, body open, empty line hidden', () => {
    const html = renderWaitingSection({ questions: [q('q-1'), q('q-2')] }, { urlKey: URL_KEY, owner: true });
    assert.match(html, /data-state="waiting"/);
    assert.match(html, /aria-expanded="true"/);
    assert.match(html, /class="waiting-body" id="waiting-body"/);
    assert.match(html, /class="waiting-header-count" data-testid="waiting-header-count-part"> · <span data-testid="waiting-header-count">2<\/span>/);
    assert.match(html, /class="waiting-empty hidden"/);
    assert.equal((html.match(/data-testid="waiting-question"/g) || []).length, 2);
  });

  test('the tone is CSS over data-state: orange is the Waiting/Running headers\' amber, black is --text; the chevron follows aria-expanded', () => {
    const css = readFileSync(new URL('../../public/style.css', import.meta.url), 'utf8');
    assert.match(css, /\.waiting-header \{ color: var\(--amber-dim\); \}/);
    assert.match(css, /\.waiting-section\[data-state="clear"\] \.waiting-header \{ color: var\(--text\); \}/);
    assert.match(css, /\.waiting-header\[aria-expanded="true"\] \.waiting-header-arrow--closed,\n\.waiting-header\[aria-expanded="false"\] \.waiting-header-arrow--open \{ display: none; \}/);
  });
});

// ── The browser's state rules, over the shared fake DOM ─────────────────────────

const card = (id) => ({ questionId: id, asks: `Question ${id}?`, short: `Question ${id}?`, options: ['a'], recommended: null, ticket: 'LIN-7', title: 'Fix the footer', state: 'resumable', interactive: true });

async function waitingWorld(t, questions) {
  const world = importWorld({ window: { addEventListener() {} } });
  t.after(() => world.restore());
  const app = await world.importPage('app.js');
  const dom = createFakeDom();
  dom.parse(renderWaitingSection({ questions }, { urlKey: URL_KEY, owner: true }), dom.document.body);
  const section = dom.document.querySelector('[data-testid="waiting-on-you"]');
  const body = section.querySelector('.waiting-body');
  // The page's startup: one sync over what the server drew records what the page has seen.
  app.syncWaitingSection(section);
  /** What a refresh does: the fresh fragment's cards merged in, then one sync (public/app.js loadWaiting). */
  const arrive = async (qs) => {
    const { mergeWaitingCards } = await import(`../../public/waiting-merge.js?w=${Math.random()}`);
    mergeWaitingCards(body, renderWaitingSection({ questions: qs }, { urlKey: URL_KEY, owner: true }));
    app.syncWaitingSection(section);
  };
  const look = () => ({
    state: section.dataset.state,
    expanded: section.querySelector('.waiting-header').getAttribute('aria-expanded'),
    bodyHidden: body.classList.contains('hidden'),
    count: section.querySelector('[data-testid="waiting-header-count"]').textContent,
    countShown: !section.querySelector('[data-testid="waiting-header-count-part"]').classList.contains('hidden'),
    emptyShown: !section.querySelector('[data-testid="waiting-empty"]').classList.contains('hidden'),
  });
  return { app, section, body, arrive, look };
}

describe('the browser follows the count (public/app.js syncWaitingSection)', () => {
  test('a question arriving while minimised at 0 opens the section, orange with a count (witness 1, unit half)', async (t) => {
    // Fails before LIN-4709: the browser only toggled `.hidden` on the whole section and kept the saved collapse.
    const w = await waitingWorld(t, []);
    assert.deepEqual(w.look(), { state: 'clear', expanded: 'false', bodyHidden: true, count: '0', countShown: false, emptyShown: true });
    await w.arrive([card('q-1')]);
    assert.deepEqual(w.look(), { state: 'waiting', expanded: 'true', bodyHidden: false, count: '1', countShown: true, emptyShown: false });
  });

  test('a hand collapse lasts across refreshes with the same questions, and a new question re-opens it', async (t) => {
    const w = await waitingWorld(t, [card('q-1')]);
    w.app.setWaitingExpanded(w.section, false);
    await w.arrive([card('q-1')]);
    assert.equal(w.look().expanded, 'false', 'the five-second tick does not spring it open');
    assert.equal(w.look().state, 'waiting', 'still orange: a question waits');
    await w.arrive([card('q-1'), card('q-2')]);
    assert.deepEqual(w.look(), { state: 'waiting', expanded: 'true', bodyHidden: false, count: '2', countShown: true, emptyShown: false });
  });

  test('a question answered here goes black but stays open while its settled card is in the body (witness 2, unit half)', async (t) => {
    const w = await waitingWorld(t, [card('q-1')]);
    const settled = w.body.querySelector('[data-testid="question-record-card"]');
    settled.dataset.settled = 'true';
    w.app.syncWaitingSection(w.section);
    assert.deepEqual(w.look(), { state: 'clear', expanded: 'true', bodyHidden: false, count: '0', countShown: false, emptyShown: true });
    // The next tick no longer lists it; the keep-a-card rule holds the settled card, so it stays readable and the body open.
    await w.arrive([]);
    assert.ok(w.body.querySelector('[data-settled="true"]'), 'the settled card is kept');
    assert.equal(w.look().expanded, 'true');
  });

  test('once no card is left, the section minimises; an answered-elsewhere question leaves it black and minimised', async (t) => {
    const w = await waitingWorld(t, [card('q-1')]);
    await w.arrive([]);
    assert.deepEqual(w.look(), { state: 'clear', expanded: 'false', bodyHidden: true, count: '0', countShown: false, emptyShown: true });
  });

  test('a hand open at 0 stays open across refreshes that bring nothing', async (t) => {
    const w = await waitingWorld(t, []);
    w.app.setWaitingExpanded(w.section, true);
    await w.arrive([]);
    assert.equal(w.look().expanded, 'true', 'the empty line stays readable');
    assert.equal(w.look().emptyShown, true);
  });
});
