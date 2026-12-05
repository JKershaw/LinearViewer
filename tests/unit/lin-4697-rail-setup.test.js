/**
 * LIN-4697: a fresh workspace's owner can find where to set things up, from the rail.
 *
 * The rail hides Dispatch, Connect an agent, Runs, KPIs and Prompts until a key is live (LIN-4342, LIN-4562). That stays.
 * What this adds is the Set up group (lib/components/frame.js `railSetup`), drawn only when `runSetup` is true: the owner
 * with no way to run yet. It links to Settings › Taking work (the Simple Dispatcher key, the Claude Code runner) and
 * Settings › Agent access (agent keys made by hand), each named by its area's own label.
 *
 *  - Done when (1): on a brand-new workspace the owner sees it and its two links reach the two mint rows.
 *  - Done when (2): the same after a runner's key has lapsed (flags built by the real resolver, key past expiry).
 *  - Not for a member, an owner with a live key, or a public page.
 *  - Not a place: railFor is untouched, its links carry no data-place or aria-current, and Settings stays the one lit.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4697-rail-setup.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { renderFrame, renderPublicFrame, renderRail, SETUP_LINKS } from '../../lib/components/frame.js';
import { AREAS, getArea } from '../../lib/settings-areas.js';
import { railFor } from '../../lib/places.js';
import { createRunControlsResolver } from '../../lib/run-controls.js';
import { renderSettingsPage } from '../../lib/render-settings.js';

const WS = [{ urlKey: 'acme', name: 'Acme', id: 'w1' }];
const KEYLESS_OWNER = { runControls: false, runSetup: true };
const OWNER_WITH_KEY = { runControls: true, runSetup: false };
const MEMBER = { runControls: false, runSetup: false };

const rail = (featureFlags) => renderRail({ urlKey: 'acme', workspaces: WS, featureFlags });
const setupGroup = (html) => {
  const m = html.match(/<div class="frame-rail__group" data-group="setup"[\s\S]*?<\/div>/);
  return m ? m[0] : null;
};
const setupLinks = (html) => [...(setupGroup(html) || '').matchAll(/<a href="([^"]+)"[^>]*data-testid="rail-setup-([^"]+)"[^>]*><span class="frame-rail__label">([^<]+)<\/span>/g)]
  .map(m => ({ href: m[1], area: m[2], label: m[3] }));
/** Rail items lit (the workspace menu marks the active workspace too; that is not a rail item). */
const marked = (html) => [...html.matchAll(/<a [^>]*class="frame-rail__(?:item|setup-item)[^"]*"[^>]*>/g)].map(m => m[0]).filter(t => t.includes('aria-current'));

/** Flags as the real resolver builds them, with one Claude Code runner key that is live or has lapsed. */
async function flagsFor({ owner, key }) {
  const expiresAt = new Date(Date.now() + (key === 'live' ? 3600_000 : -3600_000)).toISOString();
  const resolve = createRunControlsResolver({
    ownerCheck: async () => ({ status: owner ? 'owner' : 'not-owner' }),
    proxyTokenStore: { listTokens: async () => (key ? [{ grants: ['take', 'dispatch'], expiresAt, consumed: false }] : []) },
    dispatchTokenStore: { listTokens: async () => [] },
  });
  return resolve({ workspace: { id: 'w1', urlKey: 'acme' }, accountId: 'a1' });
}

describe('the Set up group for the owner with no way to run', () => {
  test('a keyless owner sees Set up, with Taking work and Agent access, before Your desk', () => {
    const html = rail(KEYLESS_OWNER);
    const group = setupGroup(html);
    assert.ok(group, 'the Set up group is drawn');
    assert.match(group, /data-testid="rail-setup"/);
    assert.match(group, /<span class="frame-rail__group-title" id="frame-group-setup">Set up<\/span>/);
    assert.deepEqual(setupLinks(html), [
      { href: '/workspace/acme/settings/taking-work', area: 'taking-work', label: 'Taking work' },
      { href: '/workspace/acme/settings/agent-access', area: 'agent-access', label: 'Agent access' },
    ]);
    assert.ok(html.indexOf('data-testid="rail-search"') < html.indexOf('data-group="setup"'), 'under the search field');
    assert.ok(html.indexOf('data-group="setup"') < html.indexOf('data-group="desk"'), 'above Your desk');
  });

  test('each link says what it is for, in a word or two', () => {
    const group = setupGroup(rail(KEYLESS_OWNER));
    for (const { hint } of SETUP_LINKS) assert.ok(group.includes(`<span class="frame-rail__hint">${hint}</span>`), hint);
  });

  test('the links are Settings areas, named by the areas’ own labels (a rename breaks this test, not the rail)', () => {
    const ids = AREAS.map(a => a.id);
    assert.deepEqual(SETUP_LINKS.map(l => l.area), ['taking-work', 'agent-access']);
    for (const { area } of SETUP_LINKS) assert.ok(ids.includes(area), `${area} is an area`);
    assert.deepEqual(setupLinks(rail(KEYLESS_OWNER)).map(l => l.label), SETUP_LINKS.map(l => getArea(l.area).label));
  });

  test('the links are not places: no data-place, no aria-current, and not rail items', () => {
    const group = setupGroup(rail(KEYLESS_OWNER));
    assert.doesNotMatch(group, /data-place=/);
    assert.doesNotMatch(group, /aria-current/);
    assert.doesNotMatch(group, /class="frame-rail__item/);
  });

  test('on a Settings area page Settings is still the one item lit, with the group drawn', () => {
    for (const area of [null, 'taking-work', 'agent-access']) {
      const html = renderSettingsPage('Acme', { area, urlKey: 'acme', workspaces: WS, featureFlags: KEYLESS_OWNER, isOwner: true });
      assert.ok(setupGroup(html), `${area || 'index'}: the group is drawn`);
      const lit = marked(html);
      assert.equal(lit.length, 1, `${area || 'index'}: one item lit`);
      assert.match(lit[0], /data-place="settings"/);
    }
  });

  test('railFor is unchanged for every viewer: the group is drawn by the frame, not listed as a place', () => {
    for (const flags of [KEYLESS_OWNER, OWNER_WITH_KEY, MEMBER]) {
      const keys = railFor(flags).flatMap(g => g.places.map(p => p.key));
      assert.ok(!keys.includes('setup'));
      assert.ok(railFor(flags).every(g => g.key !== 'setup'));
    }
    assert.deepEqual(railFor(KEYLESS_OWNER).flatMap(g => g.places.map(p => p.key)), ['home', 'backlog', 'swipe', 'swim', 'settings']);
  });
});

describe('who does not see it', () => {
  test('an owner with a live key sees the rail as before', () => {
    assert.equal(setupGroup(rail(OWNER_WITH_KEY)), null);
  });

  test('a member who is not the owner does not see it', () => {
    assert.equal(setupGroup(rail(MEMBER)), null);
  });

  test('a page rendered with no runSetup flag at all does not see it (fails closed)', () => {
    assert.equal(setupGroup(rail({})), null);
    assert.equal(setupGroup(rail({ runSetup: 'true' })), null, 'only a real true');
  });

  test('a public page has no rail, so no group', () => {
    const html = renderPublicFrame({ title: 'Library', content: '<p>docs</p>' });
    assert.doesNotMatch(html, /rail-setup/);
  });
});

describe('the flags from the real resolver (Done when 2: after a runner’s key has lapsed)', () => {
  test('a brand-new workspace (no key at all): the owner sees Set up', async () => {
    const flags = await flagsFor({ owner: true, key: null });
    assert.equal(flags.runSetup, true);
    assert.ok(setupGroup(rail(flags)));
  });

  test('a live runner key: no group; the same key lapsed: the group is back', async () => {
    const live = await flagsFor({ owner: true, key: 'live' });
    const lapsed = await flagsFor({ owner: true, key: 'lapsed' });
    assert.equal(setupGroup(rail(live)), null, 'a live key: the rail shows only what is in use');
    assert.ok(setupGroup(rail(lapsed)), 'a lapsed key: the way in is shown again');
  });

  test('a member never sees it, key or not', async () => {
    for (const key of [null, 'live', 'lapsed']) assert.equal(setupGroup(rail(await flagsFor({ owner: false, key }))), null);
  });

  test('more than one framed page carries it for the keyless owner', async () => {
    const flags = await flagsFor({ owner: true, key: null });
    for (const place of ['home', 'backlog', 'swim', 'connect']) {
      const html = renderFrame({ place, urlKey: 'acme', workspaces: WS, featureFlags: flags, content: '<p>body</p>' });
      assert.ok(setupGroup(html), `${place}: the group is drawn`);
      assert.equal(marked(html).length, 1, `${place}: one item lit`);
    }
  });
});

describe('where the links lead does what the ticket needs (reach)', () => {
  const page = (area, isOwner = true) => renderSettingsPage('Acme', { area, urlKey: 'acme', workspaces: WS, featureFlags: KEYLESS_OWNER, isOwner });

  test('Taking work shows the keyless owner the Simple Dispatcher mint row and the runner set-up', () => {
    const html = page('taking-work');
    assert.match(html, /data-testid="settings-dispatcher-new"/);
    assert.match(html, /data-testid="settings-runner-setup"/);
  });

  test('Agent access shows the New key row, where agent keys are made by hand', () => {
    assert.match(page('agent-access'), /data-testid="settings-newkey"/);
  });
});
