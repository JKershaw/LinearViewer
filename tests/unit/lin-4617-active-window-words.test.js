// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4617: the Runs page's Active-tab window becomes words in one place, `activeWindowWords` (lib/time-words.js), from the
 * server's `activeTabWindowMs`. The server-rendered first-paint hint and the client's rewrite of it both draw it, so neither
 * holds the number. With the window at 6 hours both say "in the last 6 hours"; a copy of '24' in either file turns this red.
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4617-active-window-words.test.js
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { activeWindowWords } from '../../lib/time-words.js';
import { renderObservationPage } from '../../lib/render-observation.js';
import { importWorld } from './helpers/import-world.js';
import { fireDOMContentLoaded } from './helpers/client-world.js';
import { loadCommonWindow } from '../fixtures/client-common.js';

const HOUR = 3600000;

describe('activeWindowWords', () => {
  test('words the window from its length, and says "recently" when it is unknown', () => {
    assert.equal(activeWindowWords(24 * HOUR), 'in the last 24 hours');
    assert.equal(activeWindowWords(6 * HOUR), 'in the last 6 hours');
    assert.equal(activeWindowWords(HOUR), 'in the last hour');
    assert.equal(activeWindowWords(10 * 60000), 'in the last few minutes');
    assert.equal(activeWindowWords(null), 'recently');
    assert.equal(activeWindowWords(undefined), 'recently');
    assert.equal(activeWindowWords(0), 'recently');
    assert.equal(activeWindowWords(NaN), 'recently');
  });
});

describe('the Runs page hint', () => {
  test('the server-rendered hint is drawn from activeTabWindowMs', () => {
    const html = renderObservationPage(
      { workspaces: [{ urlKey: 'acme', name: 'Acme' }], activeTabWindowMs: 6 * HOUR },
      { urlKey: 'acme' }
    );
    assert.match(html, /id="obs-view-hint"[^>]*>Autopilot runs touched in the last 6 hours\. Older runs are in the archive below\.</);
    assert.ok(!html.includes('24 hours'), 'no 24 hours written into the page');
  });

  const worlds = [];
  afterEach(() => { while (worlds.length) worlds.pop().restore(); });

  test('the client rewrites the hint from the same window after syncViewChrome', async () => {
    const common = loadCommonWindow();
    const world = importWorld({
      window: {
        addEventListener() {},
        matchMedia: () => ({ matches: false }),
        location: { href: 'https://harbour.test/workspace/acme/observation' },
        history: { state: null, replaceState() {} },
        ChatUI: { appendOptions() {}, resolveCaption: () => '' },
        renderStatusPill: common.renderStatusPill,
        renderSegmentBar: common.renderSegmentBar,
        flushedFailureStatus: common.flushedFailureStatus,
        settledStatus: common.settledStatus,
        api: async () => { throw new Error('window.api not stubbed'); }
      },
      globals: {
        escapeHtml: (s) => String(s ?? ''),
        relativeTime: () => '',
        console: { warn() {}, error() {}, log() {} },
        fetch: async () => { throw new Error('no fetch stub configured'); }
      },
      timers: []
    });
    worlds.push(world);
    world.document.body.innerHTML = `
      <div id="obs-view-hint">stale</div>
      <p id="obs-waiting" hidden></p><div id="obs-rulings"></div><div id="obs-rulings-empty"></div>
      <div id="obs-session-views"></div><div id="obs-rulings-section"></div><div id="obs-poll-status"></div>
      <div id="obs-scope"><button type="button" data-scope="current"></button><button type="button" data-scope="all"></button></div>
      <ul id="obs-active"></ul><p id="obs-active-empty"></p>`;
    world.window.__OBSERVATION_DATA__ = { urlKey: 'acme', workspaces: [{ urlKey: 'acme', name: 'Acme' }], activeTabWindowMs: 6 * HOUR };
    await world.importPage('observation.js');
    world.document.hidden = true;
    await fireDOMContentLoaded(world.document);
    world.document.hidden = false;
    assert.equal(
      world.document.getElementById('obs-view-hint').textContent,
      'Autopilot runs touched in the last 6 hours. Older runs are in the archive below.'
    );
  });
});
