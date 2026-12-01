/**
 * LIN-3983 PR 2: a card says one thing once, in words.
 *
 * Each card is built from the real `buildSessionPayload` (the feed's own payload) and painted by the real
 * `fillSessionHead` into a fake head node, so these checks read what a person sees:
 *   - the state is the pill, and the summary line never repeats the pill's words;
 *   - no visible text carries a runner marker ([blocked] / [done] / [working]) or a bracketed option list;
 *   - an untitled run is named "Untitled run", never by its id;
 *   - the workspace name shows only when more than one workspace is showing;
 *   - the answer choices show only while the producer's question is open.
 *
 * public/observation.js is a native ES module (LIN-4463 piece 4), imported fresh through `importWorld` over the fake
 * DOM. Its workspace data and URL scope come from `init()`, which runs on DOMContentLoaded as it does on a page, so the
 * workspace list, the scope and the chips are the page's own.
 *
 * Run with: node --test tests/unit/observation-card-words.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildSessionPayload } from '../../routes/dashboard-feed.js';
import { stageLabel } from '../../lib/run-view.js';
import { loadCommonWindow } from '../fixtures/client-common.js';
import { importWorld } from './helpers/import-world.js';
import { clickOn, fireDOMContentLoaded } from './helpers/client-world.js';
import { withStep } from '../fixtures/legacy-loop-step.js'; // LIN-4623: legacy per-row fixture words → the step view a run read gives

const escapeHtml = (str) => (str == null ? '' : String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));

/**
 * observation.js imported into a world and initialised as a page initialises it: the workspace data is the page's own
 * (`window.__OBSERVATION_DATA__`), the URL scope is `search` (a query string without its `?`), and DOMContentLoaded runs
 * init(). `chipUrlKeys` draws the workspace chips that init() wires. The pollers never settle (their fetch and api never
 * resolve), so no timer or request outlives a test. The caller restores the world: `t.after(() => world.restore())`.
 */
async function loadPage({ workspaces, search = '', chipUrlKeys = [] }) {
  const common = loadCommonWindow();
  const world = await importWorld({
    window: {
      addEventListener() {},
      matchMedia: () => ({ matches: false }),
      renderStatusPill: common.renderStatusPill,
      renderSegmentBar: common.renderSegmentBar,
      ChatUI: { appendOptions() {}, resolveCaption: () => '' },
      __OBSERVATION_DATA__: { urlKey: 'acme', workspaces },
      location: { search: search ? `?${search}` : '' },
      api: () => new Promise(() => {}),
    },
    globals: {
      fetch: () => new Promise(() => {}),
      escapeHtml,
      relativeTime: (ts) => (ts ? `rel(${ts})` : ''),
      console: { warn() {}, error() {}, log() {} },
    },
  });
  const page = await world.importPage('observation.js');
  if (chipUrlKeys.length) {
    const chips = world.document.createElement('div');
    chips.id = 'obs-chips';
    for (const urlKey of chipUrlKeys) {
      const chip = world.document.createElement('button');
      chip.setAttribute('class', 'obs-chip is-on');
      chip.setAttribute('data-ws', urlKey);
      chips.appendChild(chip);
    }
    world.document.body.appendChild(chips);
  }
  await fireDOMContentLoaded(world.document);
  return { world, page };
}

const WS = { urlKey: 'acme', name: 'Acme' };
const RECENT = new Date(Date.now() - 60 * 1000).toISOString();
const EARLIER = new Date(Date.now() - 20 * 60 * 1000).toISOString();
const LONG_AGO = '2020-01-01T00:00:00.000Z';

function loop(over = {}) {
  return withStep({
    loopId: 'w', lineageId: null, kind: 'implementation', followUpTo: null, sessionId: 'S',
    issueIdentifier: 'LIN-900', issueTitle: 'Remove the old route', workspaceUrlKey: 'acme', dispatchedAt: RECENT, resolvedAt: null,
    decision: null, decisionCase: [], withdrawal: null,
    wakeMarker: null, waitingMessage: null,
    ...over
  });
}
const anchor = (over = {}) => loop({ loopId: 'ap', lineageId: 'ap', kind: 'autopilot', sessionId: 'ap', issueIdentifier: null, issueTitle: null, ...over });
const blocked = (over = {}) => loop({ wakeMarker: 'blocked', waitingMessage: '[blocked] Which sign-in method should I build?', ...over });
const decision = { decision_id: 'd-1', question: 'Which sign-in method?', options: [{ id: 'a', label: 'Email link' }, { id: 'b', label: 'Linear OAuth' }] };

// The fixtures: every state a card can be in, each as the feed sends it.
const CARDS = {
  running: () => ({ sessionId: 'S', loops: [anchor(), loop({ loopId: 'w', kind: 'implementation', dispatchedAt: EARLIER })] }),
  waitingWithChoices: () => ({ sessionId: 'S', loops: [anchor(), blocked({ loopId: 'w', decision })] }),
  waitingPlain: () => ({ sessionId: 'S', loops: [anchor(), blocked({ loopId: 'w' })] }),
  waitingNoMessage: () => ({ sessionId: 'S', loops: [anchor(), blocked({ loopId: 'w', waitingMessage: null, wakeMarker: null, decision })] }),
  // LIN-4622: a finished or failed run carries the end the loop builder read off its rows (`terminalStatus`); the
  // step-state rule reads that, never the agent-status `agentState` alone.
  done: () => ({ sessionId: 'S', loops: [anchor({ agentState: 'complete', terminalStatus: 'done', resolvedAt: RECENT, wakeMarker: 'done', waitingMessage: '[done] shipped' }), loop({ loopId: 'w', agentState: 'complete', terminalStatus: 'done', resolvedAt: RECENT })] }),
  failed: () => ({ sessionId: 'S', loops: [anchor({ agentState: 'error', terminalStatus: 'failed', resolvedAt: RECENT }), loop({ loopId: 'w', agentState: 'error', terminalStatus: 'failed', resolvedAt: RECENT })] }),
  idle: () => ({ sessionId: 'S', loops: [anchor({ dispatchedAt: LONG_AGO }), loop({ loopId: 'w', dispatchedAt: LONG_AGO })] }),
  untitled: () => ({ sessionId: 'S', loops: [anchor(), loop({ loopId: 'w', issueIdentifier: null, issueTitle: null, kind: 'implementation' })] }),
  // LIN-4555: a run dispatched on its own (no autopilot anchor): the feed's session has no seedIssue, only the one task it touched.
  // As lib/pipeline-loops.js assembles it: no anchor, so seedIssue null, and tasksTouched the one task.
  standalone: () => ({ sessionId: 'w', seedIssue: null, tasksTouched: ['LIN-900'], loops: [loop({ loopId: 'w', sessionId: null })] }),
};

// Paints a payload's card head with the real fillSessionHead, and returns the painted HTML.
function paint(page, payload) {
  const head = { innerHTML: '' };
  const li = { querySelector: (sel) => (sel === '.obs-session-head' ? head : null) };
  page.fillSessionHead(li, payload);
  return head.innerHTML;
}

const visibleText = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim();
const pillWord = (html) => /<span class="status-pill__label">([^<]*)<\/span>/.exec(html)?.[1] ?? null;
const summaryText = (html) => visibleText(/<span class="obs-session-summary">([\s\S]*?)<\/span>\s*(?:<span class="obs-session-meta-line"|<div class="obs-progress-row")/.exec(html)?.[1] ?? '');

describe('a card says its state once (LIN-3983 PR 2)', () => {
  for (const [name, make] of Object.entries(CARDS)) {
    test(`${name}: the summary line does not repeat the pill's word`, async (t) => {
      const { world, page } = await loadPage({ workspaces: [WS] });
      t.after(() => world.restore());
      const html = paint(page, buildSessionPayload(make(), WS, false));
      const word = pillWord(html);
      assert.ok(word, `${name} has a pill`);
      const summary = summaryText(html);
      assert.ok(summary.length > 0, `${name} has a summary line`);
      assert.ok(!new RegExp(`\\b${word}\\b`, 'i').test(summary), `"${summary}" repeats the pill's word "${word}"`);
    });

    test(`${name}: no visible text carries a runner marker or a bracketed option list`, async (t) => {
      const { world, page } = await loadPage({ workspaces: [WS] });
      t.after(() => world.restore());
      const html = paint(page, buildSessionPayload(make(), WS, false));
      const text = visibleText(html);
      assert.ok(!/\[(blocked|done|working)\]/.test(text), `marker in "${text}"`);
      assert.ok(!/\[[^\]]+ \/ [^\]]+\]/.test(text), `bracketed option list in "${text}"`);
    });
  }
});

// LIN-4622: the words are STATE_WORDS' (the run state's, sent by the server), the words the run page and the task page
// use: a running run reads "working" and a waiting one "needs you" (were "running" and "waiting"). Idle is a recency flag.
describe('the pill words are the task page\'s own (LIN-3983 PR 2)', () => {
  test('a running, waiting, finished, failed and idle card read working, needs you, done, failed, idle', async (t) => {
    const { world, page } = await loadPage({ workspaces: [WS] });
    t.after(() => world.restore());
    const word = (name) => pillWord(paint(page, buildSessionPayload(CARDS[name](), WS, false)));
    assert.equal(word('running'), 'working');
    assert.equal(word('waitingPlain'), 'needs you');
    assert.equal(word('done'), 'done');
    assert.equal(word('failed'), 'failed');
    assert.equal(word('idle'), 'idle');
  });
});

describe('the answer choices and the question (LIN-3983 PR 2)', () => {
  // LIN-4541: an old run's DECISION: block (history) offers no choices on the card, open or not: a question is answered on
  // its question record's card. The question itself still reads.
  test('an old decision\'s options are never offered as choices; the question still reads', async (t) => {
    const { world, page } = await loadPage({ workspaces: [WS] });
    t.after(() => world.restore());
    const payload = buildSessionPayload(CARDS.waitingWithChoices(), WS, false);
    page.setOpenLoopIds(new Set(['w']));
    const html = paint(page, payload);
    assert.ok(!html.includes('Email link'), 'no old option is offered as a choice');
    assert.match(visibleText(html), /Which sign-in method should I build\?/, 'the question itself still reads');
  });

  test('the sentence is the question with its marker taken out, not the marker', async (t) => {
    const { world, page } = await loadPage({ workspaces: [WS] });
    t.after(() => world.restore());
    const html = paint(page, buildSessionPayload(CARDS.waitingPlain(), WS, false));
    assert.equal(summaryText(html).split(' reply')[0], 'Which sign-in method should I build?');
  });
});

describe('names and places (LIN-3983 PR 2)', () => {
  test('an untitled run is named "Untitled run", never by its id', async (t) => {
    const { world, page } = await loadPage({ workspaces: [WS] });
    t.after(() => world.restore());
    const payload = buildSessionPayload(CARDS.untitled(), WS, false);
    const text = visibleText(paint(page, payload));
    assert.match(text, /Untitled run/);
    assert.ok(!text.includes(`run ${payload.sessionId.slice(0, 8)}`), 'no id-based name');
    assert.ok(!/\brun S\b/.test(text), 'the session id is not used as a name');
  });

  // LIN-4555 (the walk): a standalone run's session has no anchor, so the feed sends no seedIssue. The card put the task's TITLE in
  // the identifier cell (mono, the machine-fact face) and showed no identifier at all. A card is named by its task: the one task the
  // run touched is its identifier, in that cell, and the title reads in the name line, in the page face.
  test('a standalone run is named by its task: the identifier in the identifier cell, the title in the name line', async (t) => {
    const { world, page } = await loadPage({ workspaces: [WS] });
    t.after(() => world.restore());
    const payload = buildSessionPayload(CARDS.standalone(), WS, false);
    assert.equal(payload.seedIssue, null, 'the feed sends no seedIssue for a run with no anchor (the case under test)');
    const html = paint(page, payload);
    assert.equal(/<span class="obs-session-ident">([^<]*)<\/span>/.exec(html)?.[1], 'LIN-900', 'the identifier cell holds the identifier');
    assert.equal(/<span class="obs-session-name">([^<]*)<\/span>/.exec(html)?.[1], 'Remove the old route', 'the title reads in the name line');
  });

  test('the workspace name shows only when more than one workspace is showing', async (t) => {
    // Two pages in turn, each restored before the next loads: one page's globals must not be live under the other.
    const one = await loadPage({ workspaces: [WS], search: 'scope=all' });
    try {
      assert.ok(!paint(one.page, buildSessionPayload(CARDS.running(), WS, false)).includes('obs-meta-ws'));
    } finally {
      one.world.restore();
    }
    const two = await loadPage({ workspaces: [WS, { urlKey: 'other', name: 'Other' }], search: 'scope=all' });
    t.after(() => two.world.restore());
    assert.match(paint(two.page, buildSessionPayload(CARDS.running(), WS, false)), /obs-meta-ws/);
  });

  test('two connected workspaces under This workspace show one, so no card names its workspace', async (t) => {
    const { world, page } = await loadPage({ workspaces: [WS, { urlKey: 'other', name: 'Other' }] });
    t.after(() => world.restore());
    assert.ok(!paint(page, buildSessionPayload(CARDS.running(), WS, false)).includes('obs-meta-ws'), 'connected is not showing');
  });

  test('All workspaces with the other workspace chipped off shows one, so no card names its workspace', async (t) => {
    const { world, page } = await loadPage({ workspaces: [WS, { urlKey: 'other', name: 'Other' }], search: 'scope=all', chipUrlKeys: ['other'] });
    t.after(() => world.restore());
    // The chip is the page's own control: its click hides the workspace, as a person's press does.
    // The control is checked first: with both workspaces showing, the name is there to be hidden.
    assert.match(paint(page, buildSessionPayload(CARDS.running(), WS, false)), /obs-meta-ws/, 'both workspaces show before the chip is pressed');
    const chips = world.document.getElementById('obs-chips');
    await clickOn(chips, chips.querySelector('[data-ws="other"]'));
    assert.ok(!paint(page, buildSessionPayload(CARDS.running(), WS, false)).includes('obs-meta-ws'));
  });

  test('a running card names its stage in words and how long it has run, not in capitals', async (t) => {
    const { world, page } = await loadPage({ workspaces: [WS] });
    t.after(() => world.restore());
    const html = paint(page, buildSessionPayload(CARDS.running(), WS, false));
    assert.ok(summaryText(html).startsWith(stageLabel('implementation')), `summary "${summaryText(html)}"`);
    assert.ok(!/REVIEW|IMPLEMENTATION/.test(html), 'the stage is a plain word');
  });
});

describe('a failed card keeps its summarise control (LIN-3983 PR 2)', () => {
  test('a failed run says where it stopped, and still offers to summarise it', async (t) => {
    const { world, page } = await loadPage({ workspaces: [WS] });
    t.after(() => world.restore());
    const html = paint(page, buildSessionPayload(CARDS.failed(), WS, false));
    assert.equal(pillWord(html), 'failed');
    assert.match(html, /obs-summary-gen/, 'the explicit summarise control is still there');
    assert.match(visibleText(html), /last activity/);
  });
});

// ─── LIN-4622 (finding-8dfdc4b3, part 1): with no server words, the card says the STATE_WORDS word ─────────────────

/**
 * The card and its run segments paint the server's words (`stateWords`, `runs[].words`). A payload without them (an
 * older server, a cached payload) falls back to the client's own table, and that table's words are the shared ones
 * (lib/state-words.js, served to the page as a shared leaf), never words spelled per page (lesson LIN-4552,
 * docs/areas/front-end-pages.md). Each card here is the feed's payload with the server's words taken out.
 */
describe('with no server words, the card and its segments say the STATE_WORDS word (LIN-4622, finding-8dfdc4b3)', () => {
  const withoutWords = (payload) => ({ ...payload, stateWords: undefined, runs: payload.runs.map(({ words: _w, ...r }) => r) });
  const segmentTitles = (html) => [...html.matchAll(/title="([^"]*)"/g)].map(m => m[1]);
  const want = async () => {
    const { STATE_WORDS, IDLE_WORD } = await import('../../lib/state-words.js');
    return { running: STATE_WORDS.working, waitingPlain: STATE_WORDS['needs-you'], done: STATE_WORDS.done, failed: STATE_WORDS.failed, idle: IDLE_WORD, STATE_WORDS };
  };

  for (const name of ['running', 'waitingPlain', 'done', 'failed', 'idle']) {
    test(`${name}: the pill says the shared word`, async (t) => {
      const { world, page } = await loadPage({ workspaces: [WS] });
      t.after(() => world.restore());
      const words = await want();
      assert.equal(pillWord(paint(page, withoutWords(buildSessionPayload(CARDS[name](), WS, false)))), words[name]);
    });
  }

  test('a run segment with no server word is titled with the shared word for its state', async (t) => {
    const { world, page } = await loadPage({ workspaces: [WS] });
    t.after(() => world.restore());
    const { STATE_WORDS } = await want();
    const cases = [['running', STATE_WORDS.working], ['done', STATE_WORDS.done], ['failed', STATE_WORDS.failed]];
    for (const [name, word] of cases) {
      const payload = withoutWords(buildSessionPayload(CARDS[name](), WS, false));
      const titles = segmentTitles(paint(page, payload)).filter(tt => tt.includes(' — '));
      assert.ok(titles.length > 0, `${name}: a segment is drawn`);
      for (const tt of titles) assert.ok(tt.endsWith(` — ${word}`), `${name}: "${tt}" ends with the shared word "${word}"`);
    }
  });

  test('public/observation.js spells no state word of its own (it reads lib/state-words.js)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../../public/observation.js', import.meta.url), 'utf8');
    assert.match(src, /from '\.\.\/lib\/state-words\.js'/, 'the page imports the shared words');
    // A word a person reads is a label; `agentState === 'stopped'` is a key the server sends, not a word.
    assert.deepEqual(src.match(/label:\s*(?:[\w.]+\s*\|\|\s*)?'[^']+'/g) ?? [], [], 'no hand-spelled state word');
  });
});
