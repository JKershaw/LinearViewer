// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4697: a fresh workspace's owner can find where to set things up, from the rail.
 *
 * The Set up group (lib/components/frame.js `railSetup`) links to Settings › Taking work (the Simple Dispatcher key, the
 * Claude Code runner) and Settings › Agent access (agent keys made by hand), each named by its area's own label.
 * LIN-4735: it is drawn for every owner (`owner`), whatever their keys, after the places and just above Settings, so the
 * rail has one shape; before, it showed only while no key was live (`runSetup`). tests/unit/lin-4735-one-rail.test.js
 * holds the one-shape witness.
 *
 *  - Done when (1): on a brand-new workspace the owner sees it and its two links reach the two mint rows.
 *  - Done when (2): the same after a runner's key has lapsed (flags built by the real resolver, key past expiry), and,
 *    since LIN-4735, with a live key too.
 *  - Not for a member or a public page.
 *  - Not a place: railFor does not list it, its links carry no data-place or aria-current, and Settings stays the one lit.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4697-rail-setup.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { renderFrame, renderPublicFrame, renderRail, SETUP_LINKS } from '../../lib/components/frame.js';
import { AREAS, getArea } from '../../lib/settings-areas.js';
import { railFor } from '../../lib/places.js';
import { runControlsFor } from './helpers/run-flags.js';
import { renderSettingsPage } from '../../lib/render-settings.js';

const WS = [{ urlKey: 'acme', name: 'Acme', id: 'w1' }];
const KEYLESS_OWNER = { owner: true, runControls: false, runSetup: true };
const OWNER_WITH_KEY = { owner: true, runControls: true, runSetup: false };
const MEMBER = { owner: false, runControls: false, runSetup: false };

const rail = (featureFlags) => renderRail({ urlKey: 'acme', workspaces: WS, featureFlags });
const setupGroup = (html) => {
  const m = html.match(/<div class="frame-rail__group" data-group="setup"[\s\S]*?<\/div>/);
  return m ? m[0] : null;
};
const setupLinks = (html) => [...(setupGroup(html) || '').matchAll(/<a href="([^"]+)"[^>]*data-testid="rail-setup-([^"]+)"[^>]*><span class="frame-rail__label">([^<]+)<\/span>/g)]
  .map(m => ({ href: m[1], area: m[2], label: m[3] }));
/** Rail items lit (the workspace menu marks the active workspace too; that is not a rail item). */
const marked = (html) => [...html.matchAll(/<a [^>]*class="frame-rail__(?:item|setup-item)[^"]*"[^>]*>/g)].map(m => m[0]).filter(t => t.includes('aria-current'));


describe('the Set up group for the owner', () => {
  test('a keyless owner sees Set up, with Taking work and Agent access, after the places and above Settings', () => {
    const html = rail(KEYLESS_OWNER);
    const group = setupGroup(html);
    assert.ok(group, 'the Set up group is drawn');
    assert.match(group, /data-testid="rail-setup"/);
    assert.match(group, /<span class="frame-rail__group-title" id="frame-group-setup">Set up<\/span>/);
    assert.deepEqual(setupLinks(html), [
      { href: '/workspace/acme/settings/taking-work', area: 'taking-work', label: 'Taking work' },
      { href: '/workspace/acme/settings/agent-access', area: 'agent-access', label: 'Agent access' },
    ]);
    // LIN-4735: moved from the top of the rail to sit after Tools, just above Settings.
    assert.ok(html.indexOf('data-group="tools"') < html.indexOf('data-group="setup"'), 'after Tools');
    assert.ok(html.indexOf('data-group="setup"') < html.indexOf('data-testid="rail-place-settings"'), 'above Settings');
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

  test('railFor never lists it: the group is drawn by the frame, not listed as a place', () => {
    for (const flags of [KEYLESS_OWNER, OWNER_WITH_KEY, MEMBER]) {
      const keys = railFor(flags).flatMap(g => g.places.map(p => p.key));
      assert.ok(!keys.includes('setup'));
      assert.ok(railFor(flags).every(g => g.key !== 'setup'));
    }
    assert.deepEqual(railFor(MEMBER).flatMap(g => g.places.map(p => p.key)), ['home', 'backlog', 'swipe', 'swim', 'settings']);
  });
});

describe('who does not see it', () => {
  test('LIN-4735: an owner with a live key sees it too, the same group', () => {
    assert.equal(setupGroup(rail(OWNER_WITH_KEY)), setupGroup(rail(KEYLESS_OWNER)));
    assert.ok(setupGroup(rail(OWNER_WITH_KEY)));
  });

  test('a member who is not the owner does not see it', () => {
    assert.equal(setupGroup(rail(MEMBER)), null);
  });

  test('a page rendered with no owner flag at all does not see it (fails closed)', () => {
    assert.equal(setupGroup(rail({})), null);
    assert.equal(setupGroup(rail({ owner: 'true' })), null, 'only a real true');
    assert.equal(setupGroup(rail({ runSetup: true })), null, 'runSetup alone no longer draws it');
  });

  test('a public page has no rail, so no group', () => {
    const html = renderPublicFrame({ title: 'Library', content: '<p>docs</p>' });
    assert.doesNotMatch(html, /rail-setup/);
  });
});

describe('the flags from the real resolver (Done when 2: after a runner’s key has lapsed)', () => {
  test('a brand-new workspace (no key at all): the owner sees Set up', async () => {
    const flags = await runControlsFor({ owner: true, key: null });
    assert.equal(flags.runSetup, true);
    assert.ok(setupGroup(rail(flags)));
  });

  test('a live runner key and the same key lapsed: the group is there both times, the same (LIN-4735)', async () => {
    const live = await runControlsFor({ owner: true, key: 'live' });
    const lapsed = await runControlsFor({ owner: true, key: 'lapsed' });
    assert.ok(setupGroup(rail(live)), 'a live key: the way in stays');
    assert.ok(setupGroup(rail(lapsed)), 'a lapsed key: the way in stays');
    assert.equal(rail(live), rail(lapsed), 'the whole rail is the same');
  });

  test('a member never sees it, key or not', async () => {
    for (const key of [null, 'live', 'lapsed']) assert.equal(setupGroup(rail(await runControlsFor({ owner: false, key }))), null);
  });

  test('more than one framed page carries it for the keyless owner', async () => {
    const flags = await runControlsFor({ owner: true, key: null });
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
