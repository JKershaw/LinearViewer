// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4735: the sidebar has one way in, whether or not the workspace is set up yet.
 *
 * Before, the rail chose its places by `runControls` (the owner AND a live dispatcher or runner key), so it switched
 * between two shapes: a Set up group for a keyless owner, then Notes, Runs and Tools once a key was live. Copying the
 * runner prompt flipped it before anything ran; an agent key never did; a key not used lately kept the full set. Now the
 * rail reads `owner` (lib/run-controls.js) and never key state.
 *
 *  - Done when (1): the owner's rail is byte-identical across every key state a person can put the workspace in, through
 *    every path that builds the flags (requestFeatureFlags and the post-401 Home re-render, lib/dashboard-refresh.js).
 *  - Done when (2): a fresh workspace's owner still finds where to set things up: the Set up group is in that one rail
 *    (on a phone the rail is the ☰ drawer; tests/e2e/frame-rules.spec.js witnesses it at 390px).
 *  - A member's rail is unchanged, and the pages and reads the rail now always offers the owner stay refused to a member.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4735-one-rail.test.js
 */
import '../../lib/providers/index.js';
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { renderFrame, renderRail } from '../../lib/components/frame.js';
import { railFor } from '../../lib/places.js';
import { requestFeatureFlags, setRunControlsResolver, liveConsoleOn } from '../../lib/run-controls.js';
import { renderDashboardAfterRefresh } from '../../lib/dashboard-refresh.js';
import { renderPage } from '../../lib/render.js';
import { KEY_STATES, resolverFor, runControlsFor } from './helpers/run-flags.js';

const WS = [{ urlKey: 'acme', name: 'Acme', id: 'w1' }];
const STATES = Object.keys(KEY_STATES);
const OWNER_PLACES = ['home', 'backlog', 'notes', 'live', 'runs', 'swipe', 'swim', 'dispatch', 'connect', 'kpis', 'prompts', 'settings'];
const MEMBER_PLACES = ['home', 'backlog', 'swipe', 'swim', 'settings'];

const railOf = (html) => {
  const m = html.match(/<nav class="frame-rail"[\s\S]*?<\/nav>/);
  assert.ok(m, 'the page has a rail');
  return m[0];
};
const bandOf = (html) => html.match(/<header class="frame-band"[\s\S]*?<\/header>/)[0];
const placesIn = (rail) => [...rail.matchAll(/data-place="([^"]+)"/g)].map(m => m[1]);
const lit = (rail) => [...rail.matchAll(/<a [^>]*class="frame-rail__(?:item|setup-item)[^"]*"[^>]*>/g)].map(m => m[0]).filter(t => t.includes('aria-current'));

/** The flags a page gets, through the real requestFeatureFlags over the real resolver. */
async function pageFlags({ owner, keys, stored = undefined }) {
  setRunControlsResolver(resolverFor({ owner, keys }));
  const req = { workspace: { id: 'w1', urlKey: 'acme' }, session: { accountId: 'a1', features: stored === undefined ? {} : { liveConsole: stored } } };
  return requestFeatureFlags(req);
}

/** The flags the post-401 Home re-render builds (lib/dashboard-refresh.js `resolveFlags`), read off the HTML it sends. */
async function refreshedHome({ owner, keys }) {
  const resolve = resolverFor({ owner, keys });
  const workspace = { id: 'w1', urlKey: 'acme', name: 'Acme' };
  const res = { body: null, send(payload) { this.body = payload; return this; } };
  await renderDashboardAfterRefresh({
    customPromptsStore: { list: async () => [] },
    getDeployInfo: () => ({}),
    fetchAndPrepareProjects: async () => ({
      trees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'acme',
      teams: [], selectedTeamId: null, showSource: false, truncated: false, availableAssignees: [], appliedAssigneeName: null, stateIssues: [],
    }),
    orderIssuesForSwipe: () => [],
    renderPage,
    getFeatureFlags: () => ({}),
    homeRowStates: async () => null,
    resolveRunControls: ({ workspace: ws, accountId }) => resolve({ workspace: ws, accountId }),
  }, {
    workspace, session: { workspaces: [workspace], accountId: 'a1', features: {} }, teamId: null,
    assigneeState: { selectedAssignee: 'all', resolvedAssigneeName: null }, openRouterSource: null, res,
  });
  return res.body;
}

afterEach(() => setRunControlsResolver(null));

describe('Done when (1): no key state changes the owner’s rail', () => {
  test('the rail is byte-identical across every key state (requestFeatureFlags, a framed page)', async () => {
    const rails = {};
    for (const keys of STATES) {
      const featureFlags = await pageFlags({ owner: true, keys });
      rails[keys] = railOf(renderFrame({ place: 'home', urlKey: 'acme', workspaces: WS, featureFlags, content: '<p>body</p>' }));
    }
    const first = rails['no key'];
    for (const keys of STATES) assert.equal(rails[keys], first, `the rail with "${keys}" differs from the rail with no key`);
  });

  test('the phone band is the same across every key state too', async () => {
    const bands = {};
    for (const keys of STATES) {
      const featureFlags = await pageFlags({ owner: true, keys });
      bands[keys] = bandOf(renderFrame({ place: 'home', urlKey: 'acme', workspaces: WS, featureFlags, content: '' }));
    }
    for (const keys of STATES) assert.equal(bands[keys], bands['no key'], keys);
  });

  test('that one rail has every owner place, in order, the Set up group, and one lit item', async () => {
    const featureFlags = await pageFlags({ owner: true, keys: 'no key' });
    const rail = railOf(renderFrame({ place: 'home', urlKey: 'acme', workspaces: WS, featureFlags, content: '' }));
    assert.deepEqual(placesIn(rail), OWNER_PLACES);
    assert.match(rail, /data-testid="rail-setup"/);
    assert.match(rail, /data-testid="rail-setup-taking-work"/);
    assert.match(rail, /data-testid="rail-setup-agent-access"/);
    assert.equal(lit(rail).length, 1);
    assert.match(lit(rail)[0], /data-place="home"/);
  });

  test('the post-401 Home re-render draws the same rail in every key state', async () => {
    const rails = {};
    for (const keys of STATES) rails[keys] = railOf(await refreshedHome({ owner: true, keys }));
    for (const keys of STATES) assert.equal(rails[keys], rails['no key'], `re-render: "${keys}" differs`);
    assert.deepEqual(placesIn(rails['no key']), OWNER_PLACES);
    assert.match(rails['no key'], /data-testid="rail-setup"/);
  });

  test('the ticket’s four examples, each by name', async () => {
    const railFor = async (keys) => railOf(renderFrame({ place: 'home', urlKey: 'acme', workspaces: WS, featureFlags: await pageFlags({ owner: true, keys }), content: '' }));
    const fresh = await railFor('no key');
    // Making an agent key under Agent access never cleared Set up (and never brought Tools): nothing changes now.
    assert.equal(await railFor('agent key only'), fresh);
    // Copying the runner prompt cleared Set up before anything ran: nothing changes now.
    assert.equal(await railFor('runner prompt copied'), fresh);
    // A key not used lately showed the full Tools set; every owner has it now, so that is the same rail too.
    assert.equal(await railFor('runner key not used lately'), fresh);
    // The phone: the band carries no key-state prompt; the drawer is the rail, which holds the Set up group.
    assert.match(fresh, /data-testid="rail-setup"/);
  });

  test('a stored Live choice is the person’s own act and still wins; unset follows owner, not keys', async () => {
    for (const keys of STATES) {
      assert.equal((await pageFlags({ owner: true, keys })).liveConsole, true, `${keys}: unset → on for the owner`);
      assert.equal((await pageFlags({ owner: true, keys, stored: false })).liveConsole, false, `${keys}: stored off wins`);
      assert.equal((await pageFlags({ owner: false, keys })).liveConsole, false, `${keys}: a member, unset → off`);
    }
    assert.equal(liveConsoleOn(undefined, true), true);
    assert.equal(liveConsoleOn(undefined, false), false);
    assert.equal(liveConsoleOn(true, false), true);
  });
});

describe('the owner bit itself', () => {
  test('the resolver says owner in every key state, and keeps runControls / runSetup for what runs', async () => {
    for (const keys of STATES) {
      const flags = await runControlsFor({ owner: true, keys });
      assert.equal(flags.owner, true, keys);
      assert.equal(flags.runControls || flags.runSetup, true, `${keys}: owner is exactly runControls || runSetup`);
      assert.notEqual(flags.runControls, flags.runSetup, keys);
    }
  });

  test('a member is never owner, and nothing at all fails closed', async () => {
    for (const keys of STATES) assert.equal((await runControlsFor({ owner: false, keys })).owner, false, keys);
    setRunControlsResolver(null);
    const flags = await requestFeatureFlags({ workspace: { id: 'w1', urlKey: 'acme' }, session: { accountId: 'a1' } });
    assert.equal(flags.owner, false);
    assert.equal(flags.liveConsole, false);
  });
});

describe('a member’s rail is unchanged', () => {
  test('in every key state: Home, Backlog, Swipe, Swim, Settings; no Set up group, no questions or queue count', async () => {
    for (const keys of STATES) {
      const featureFlags = await pageFlags({ owner: false, keys });
      const html = renderFrame({ place: 'home', urlKey: 'acme', workspaces: WS, featureFlags, content: '' });
      const rail = railOf(html);
      assert.deepEqual(placesIn(rail), MEMBER_PLACES, keys);
      assert.doesNotMatch(rail, /rail-setup/, keys);
      assert.doesNotMatch(rail, /data-rulings-badge/, keys);
      assert.doesNotMatch(rail, /data-queue-badge/, keys);
      assert.doesNotMatch(bandOf(html), /data-rulings-badge/, keys);
    }
  });

  test('railFor admits the owner places only with a real true', () => {
    assert.deepEqual(railFor({ owner: 'true' }).flatMap(g => g.places.map(p => p.key)), MEMBER_PLACES);
    assert.deepEqual(railFor({}).flatMap(g => g.places.map(p => p.key)), MEMBER_PLACES);
  });
});

describe('what is drawn beside a rail item follows the item', () => {
  test('the questions count beside Home (rail and band) and the queue count on Dispatch, for a keyless owner', async () => {
    const featureFlags = await pageFlags({ owner: true, keys: 'no key' });
    assert.equal(featureFlags.runControls, false, 'a keyless owner');
    const html = renderFrame({ place: 'home', urlKey: 'acme', workspaces: WS, featureFlags, content: '' });
    assert.match(railOf(html), /data-testid="rail-questions"/);
    assert.match(railOf(html), /data-testid="rail-queued"/);
    assert.match(bandOf(html), /data-testid="band-questions"/);
  });

  test('Home’s Waiting on you, which the questions count links to, is drawn for the keyless owner and not a member', async () => {
    const page = async (owner) => renderPage([], [], [], 'acme', {
      urlKey: 'acme', workspaces: WS, featureFlags: await pageFlags({ owner, keys: 'no key' }),
      homeView: { inProgressTrees: [], trees: [], recent: { nodes: [], remaining: 0 }, upNext: [], waiting: { questions: [] } },
    });
    assert.match(await page(true), /id="waiting-on-you"/);
    assert.doesNotMatch(await page(false), /id="waiting-on-you"/);
  });
});

describe('the Waiting on you gates read owner, never key state', () => {
  // The live fragment route and the Home row read live in server.js and lib/home-row-states.js; their page halves are
  // witnessed above and in lin-4707-home-shell / lin-4114-owner-gate. This pins each gate's predicate where it lives, so a
  // gate left on `runControls` (the questions count would link to a section a keyless owner cannot load) fails here.
  test('/api/home-waiting refuses by `owner`, and the row states read questions by `owner`', async () => {
    const { readFileSync } = await import('node:fs');
    const server = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
    const start = server.indexOf("app.get('/workspace/:urlKey/api/home-waiting'");
    assert.ok(start > 0, 'the fragment route is found');
    const route = server.slice(start, server.indexOf('\n});', start));
    assert.match(route, /if \(featureFlags\.owner !== true\) return jsonError\(res, 403/);
    assert.doesNotMatch(route, /runControls/);
    const pipeline = readFileSync(new URL('../../lib/home-pipeline.js', import.meta.url), 'utf8');
    assert.match(pipeline, /owner: featureFlags\.owner === true/);
  });

  test('homeRowStates reads the questions for the owner with no live key, and keeps run state to runControls', async () => {
    const { createHomeRowStates } = await import('../../lib/home-row-states.js');
    const asked = [];
    const homeRowStates = createHomeRowStates({
      getLoopsForWorkspace: async () => [], dispatchStore: {}, agentStatusStore: {},
      enrichLoop: (l) => l, deriveRunWaiting: () => ({ waiting: false }), onError: (m) => { throw new Error(m); },
      waitingStanding: async (args) => { asked.push(args); return { loops: [], ruling: { rows: [{}] }, questions: [{ id: 'q1' }] }; },
    });
    const keyless = await homeRowStates({ urlKey: 'acme', issues: [], runControls: false, owner: true });
    assert.equal(asked.length, 1, 'the owner with no key is asked');
    assert.deepEqual(keyless.questions, [{ id: 'q1' }]);
    assert.equal(keyless.rulingCount, 1);
    const member = await homeRowStates({ urlKey: 'acme', issues: [], runControls: false, owner: false });
    assert.equal(asked.length, 1, 'a member is not');
    assert.deepEqual(member.questions, []);
  });
});

describe('the rail renderer alone', () => {
  test('Set up sits after the places, just above Settings', () => {
    const html = renderRail({ urlKey: 'acme', workspaces: WS, featureFlags: { owner: true } });
    const setup = html.indexOf('data-group="setup"');
    assert.ok(setup > html.indexOf('data-group="tools"'), 'after Tools');
    assert.ok(setup < html.indexOf('data-testid="rail-place-settings"'), 'above Settings');
  });
});
