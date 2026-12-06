// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-2944 P3 — proxy default-on (server-side), red-first witnesses.
 *
 * Addendum 15 (verdict `15237eb1`): the durable key is TOP-LEVEL
 * `prefs.proxyDefault` (not `prefs.features.proxyDefault`), rehydrated into
 * `session.proxyDefault` in `applyUserPreferencesToSession` next to `theme`.
 *
 * Addendum 16: renderers emit `data-proxy-active="true"` unless the session value
 * is explicitly `false` — so a fresh session with no key (or a local workspace
 * that never rehydrated) is on. The `bodyAttrs` sites (five since LIN-4637 added the task page, one spelling:
 * `proxyActiveAttr` in lib/components/frame.js) take the session value in
 * their options; `isLanding` pages omit the attribute.
 *
 * Authored against the pre-P3 code: the store has no `proxyDefault` methods, the
 * rehydrate helper does not carry it, and no renderer emits `data-proxy-active`
 * (the attribute is only set client-side by ProxyToggle today).
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { UserPreferencesStore, applyUserPreferencesToSession } from '../../lib/user-preferences.js';
import { renderPage } from '../../lib/render.js';
import { renderSwipePage } from '../../lib/render-swipe.js';
import { renderDispatchPage } from '../../lib/render-dispatch.js';
import { renderFlightCompanionPage } from '../../lib/render-flight-companion.js';
import { renderTaskFrame, renderTaskPage, renderTaskNotFoundPage } from '../../lib/render-task-page.js';
import { renderTaskCreatePage } from '../../lib/render-task-create.js';
import { renderTaskEditPage } from '../../lib/render-task-edit.js';

// Minimal in-memory mock of the collection surface the store uses
// (findOne / updateOne with $set + $setOnInsert + upsert) — the same shape as
// tests/unit/openrouter-key-persistence.test.js.
function createMockCollection() {
  const docs = [];
  return {
    _docs: docs,
    async findOne(query) {
      const doc = docs.find(d => d._id === query._id);
      return doc ? { ...doc, preferences: { ...doc.preferences } } : null;
    },
    async updateOne(query, update, options = {}) {
      let doc = docs.find(d => d._id === query._id);
      if (!doc) {
        if (!options.upsert) return { matchedCount: 0 };
        doc = { _id: query._id, ...(update.$setOnInsert || {}) };
        docs.push(doc);
      }
      Object.assign(doc, update.$set || {});
      return { matchedCount: 1 };
    },
    async deleteOne(query) {
      const idx = docs.findIndex(d => d._id === query._id);
      if (idx === -1) return { deletedCount: 0 };
      docs.splice(idx, 1);
      return { deletedCount: 1 };
    },
  };
}

const ACCOUNT = 'acct-p3-proxy';

describe('LIN-2944 P3 — the durable top-level proxyDefault preference', () => {
  let store;
  beforeEach(() => { store = new UserPreferencesStore({ collection: createMockCollection() }); });

  test('a new account resolves proxyDefault ON', async () => {
    assert.equal(await store.getProxyDefault(ACCOUNT), true, 'default-on for a brand-new account');
  });

  test('an explicit OFF is stored at the TOP level and round-trips read-merge', async () => {
    await store.setProxyDefault(ACCOUNT, false);
    assert.equal(await store.getProxyDefault(ACCOUNT), false, 'explicit off survives');
    // The key is top-level, not nested under features (addendum 15).
    const prefs = await store.getUserPreferences(ACCOUNT);
    assert.equal(prefs.proxyDefault, false, 'stored top-level');
    // A sibling pref written between the two proxy writes must not be clobbered
    // by the read-merge (the theme route's precedent).
    await store.setOpenRouterApiKey(ACCOUNT, 'sk-or-v1-keep');
    await store.setProxyDefault(ACCOUNT, true);
    assert.equal(await store.getProxyDefault(ACCOUNT), true, 'explicit on survives');
    assert.equal(await store.getOpenRouterApiKey(ACCOUNT), 'sk-or-v1-keep', 'sibling prefs survive the merge');
  });
});

describe('LIN-2944 P3 — login rehydrate carries proxyDefault (next to theme)', () => {
  test('a persisted OFF is mirrored into the session', () => {
    const session = {};
    applyUserPreferencesToSession(session, { proxyDefault: false });
    assert.equal(session.proxyDefault, false);
  });

  test('a persisted ON is mirrored into the session', () => {
    const session = {};
    applyUserPreferencesToSession(session, { proxyDefault: true });
    assert.equal(session.proxyDefault, true);
  });

  test('an absent preference (new/legacy user) resolves ON, not undefined', () => {
    const fresh = {};
    applyUserPreferencesToSession(fresh, {});
    assert.equal(fresh.proxyDefault, true, 'new user is proxy-on by default');

    const themeOnly = {};
    applyUserPreferencesToSession(themeOnly, { theme: 'dark' });
    assert.equal(themeOnly.proxyDefault, true, 'a sibling pref does not turn proxy off');
  });

  test('theme is still rehydrated alongside it', () => {
    const session = {};
    applyUserPreferencesToSession(session, { theme: 'dark', proxyDefault: false });
    assert.equal(session.theme, 'dark');
    assert.equal(session.proxyDefault, false);
  });
});

// ---------------------------------------------------------------------------
// bodyAttrs emission — the five render sites
// ---------------------------------------------------------------------------

const WORKSPACE = { urlKey: 'ws', name: 'WS', provider: 'linear' };

function bodyTag(html) {
  const m = html.match(/<body[^>]*>/);
  assert.ok(m, 'page has a <body> tag');
  return m[0];
}

const EMPTY_TREES = { projectTrees: [], inProgressTrees: [], recentActivityTrees: [] };

describe('LIN-2944 P3 — data-proxy-active is emitted from the render bodyAttrs', () => {
  test('Home: unset means ON; explicit false is the only off', () => {
    const unset = renderPage([], [], [], 'Org', { urlKey: 'ws', workspaces: [WORKSPACE], featureFlags: { proxy: true } });
    assert.match(bodyTag(unset), /data-proxy-active="true"/, 'a fresh session with no key is on');

    const on = renderPage([], [], [], 'Org', { urlKey: 'ws', workspaces: [WORKSPACE], featureFlags: { proxy: true }, proxyDefault: true });
    assert.match(bodyTag(on), /data-proxy-active="true"/);

    const off = renderPage([], [], [], 'Org', { urlKey: 'ws', workspaces: [WORKSPACE], featureFlags: {}, proxyDefault: false });
    assert.match(bodyTag(off), /data-proxy-active="false"/);
  });

  test('Swipe: unset means ON; explicit false is off', () => {
    const unset = renderSwipePage(EMPTY_TREES, { urlKey: 'ws', workspaces: [WORKSPACE], featureFlags: { proxy: true } });
    assert.match(bodyTag(unset), /data-proxy-active="true"/);
    const on = renderSwipePage(EMPTY_TREES, { urlKey: 'ws', workspaces: [WORKSPACE], featureFlags: { proxy: true }, proxyDefault: true });
    assert.match(bodyTag(on), /data-proxy-active="true"/);
    const off = renderSwipePage(EMPTY_TREES, { urlKey: 'ws', workspaces: [WORKSPACE], featureFlags: {}, proxyDefault: false });
    assert.match(bodyTag(off), /data-proxy-active="false"/);
  });

  test('Dispatch and Flight Companion also carry the attribute', () => {
    const dispatch = renderDispatchPage('WS', { urlKey: 'ws', featureFlags: {}, proxyDefault: false });
    assert.match(bodyTag(dispatch), /data-proxy-active="false"/);
    const fc = renderFlightCompanionPage({}, { urlKey: 'ws', featureFlags: { proxy: true }, proxyDefault: true });
    assert.match(bodyTag(fc), /data-proxy-active="true"/);
  });

  // LIN-4637: the task page's opened task has its own Copy (the copy-first view), and ProxyToggle.isActive reads this
  // attribute to decide whether that Copy carries the agent block. The task frame never emitted it, so the box started
  // unchecked and a prompt copied from a task page had no way into Harbour's API, whatever the person's default.
  test('the task page (renderTaskPage): unset means ON; explicit false is off; a guest has none', () => {
    const model = {
      identifier: 'LIN-50', title: 'A task', issueId: '11111111-1111-4111-8111-111111111111',
      tracker: { state: { name: 'In Progress', type: 'started' }, url: null, parent: null, subtasks: [], blockedBy: [] },
      status: 'idle', sentence: 'Nothing has run yet.', sentenceAt: null, readyHeader: null, live: false, finished: false,
      question: null, attempts: [], nextStep: null, stages: [], summary: null, brief: null, recap: null, contextMiss: null,
      evidence: null, description: null, comments: [], details: null,
    };
    const task = (pageOptions, viewer = 'owner') => renderTaskPage(model, {
      viewer, urlKey: 'ws', binding: { source: 'linear' }, now: new Date('2026-10-26T12:00:00.000Z'),
      pageOptions: { workspaces: [WORKSPACE], ...pageOptions },
    });
    assert.match(bodyTag(task({})), /data-proxy-active="true"/, 'a session with no key is on');
    assert.match(bodyTag(task({ proxyDefault: true })), /data-proxy-active="true"/);
    assert.match(bodyTag(task({ proxyDefault: false })), /data-proxy-active="false"/);
    assert.doesNotMatch(bodyTag(task({ proxyDefault: true }, 'guest')), /data-proxy-active/, 'a shared page mints no key');
  });

  // LIN-4637 close-out (blind-read finding-9cf0d6a3): only the task page mounts a prompt, so the pages that share its frame
  // (create, edit, not-found) must not claim a choice they never read.
  test('the task family\'s other pages omit data-proxy-active, even when agent access is off', () => {
    const off = { workspaces: [WORKSPACE], proxyDefault: false };
    assert.doesNotMatch(bodyTag(renderTaskCreatePage({ urlKey: 'ws' }, off)), /data-proxy-active/, 'create');
    assert.doesNotMatch(bodyTag(renderTaskEditPage({ issue: { id: 'i1', identifier: 'LIN-1', title: 'T', description: '', state: { id: 's', name: 'Todo', type: 'unstarted' } }, urlKey: 'ws', issueId: 'i1' }, off)), /data-proxy-active/, 'edit');
    assert.doesNotMatch(bodyTag(renderTaskNotFoundPage({ identifier: 'LIN-9', urlKey: 'ws' }, off)), /data-proxy-active/, 'not found');
    assert.doesNotMatch(bodyTag(renderTaskFrame({ urlKey: 'ws', pageName: 'Task', content: '', stylesheets: [], pageOptions: off })), /data-proxy-active/, 'bare frame');
  });

  // LIN-4637: the rule had five copies, one per page. It has one now, so a sixth page cannot spell it differently.
  test('only proxyActiveAttr (lib/components/frame.js) spells the attribute in lib/', () => {
    const spellers = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith('.js') && /data-proxy-active="/.test(readFileSync(path, 'utf8'))) spellers.push(path);
      }
    };
    walk(new URL('../../lib', import.meta.url).pathname.replace(/\/$/, ''));
    assert.deepEqual(spellers.map((p) => p.slice(p.indexOf('/lib/') + 1)), ['lib/components/frame.js']);
  });

  test('landing pages omit data-proxy-active (same rule as data-proxy-feature)', () => {
    const home = renderPage([], [], [], 'Org', { isLanding: true, proxyDefault: true });
    assert.doesNotMatch(bodyTag(home), /data-proxy-active/);
    const swipe = renderSwipePage(EMPTY_TREES, { isLanding: true, proxyDefault: true });
    assert.doesNotMatch(bodyTag(swipe), /data-proxy-active/);
  });
});
