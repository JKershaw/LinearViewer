// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4468 review (Finding 1 and Finding 2): a wake token carries the RESUMED parent's stage, and a
 * restricted follow-up through enqueueFollowUp carries its own kind's writes with the parent's ticket.
 *
 * A wake resumes the parent session (lib/dispatch-store.js `_deliverWake`), not the row that reported,
 * so its token must take the parent's kind and ticket on BOTH feedback routes: the dispatch route
 * (/api/dispatch/feedback/:itemId) and the runner route (/api/proxy/runner/feedback/:id). Every witness
 * here runs the real chain with no stub on the token path: a real DispatchQueueStore over mock
 * collections, a real ProxyTokenStore, mint -> exchange -> validate.
 *
 * The held-wake release (lib/dispatch-store.js releaseHeldWake) is covered too, through the factory
 * server.js binds (`buildHeldWakeProvisionerFactory`): the store hands it the producing build's id,
 * and the wake takes the resumed parent's stage the same way (LIN-4448 ruling: allow the store change).
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { createDispatchRoutes } from '../../routes/dispatch.js';
import { createProxyRunnerRoutes } from '../../routes/proxy-runner.js';
import { ProxyTokenStore } from '../../lib/proxy-tokens.js';
import { DispatchTokenStore } from '../../lib/dispatch-tokens.js';
import { enqueueFollowUp } from '../../lib/follow-up-dispatch.js';
import { createDispatchItem } from '../../lib/dispatch-factory.js';
import { createLeftoverStep } from '../../lib/dispatch-leftover-hook.js';
import { buildHeldWakeProvisionerFactory } from '../../lib/wake-credential.js';
import { BASE_DEPS, buildApp, call, makeFakeProvider } from './lib/proxy-fake-deps.js';
import { createMockCollection } from '../fixtures/mock-collection.js';

const URL_KEY = 'acme';
const OWNER = 'account-A';
const RUNNER_TOKEN_ID = 'runner-token-1';

async function makeWorld() {
  const collection = createMockCollection();
  const historyCollection = createMockCollection();
  const store = new DispatchQueueStore({ collection, historyCollection });
  const tokenStore = new ProxyTokenStore({ collection: createMockCollection() });
  const dispatchTokenStore = new DispatchTokenStore({ collection: createMockCollection() });
  const { token: consumerToken } = await dispatchTokenStore.createToken(URL_KEY, 'consumer', OWNER);
  return { store, collection, historyCollection, tokenStore, dispatchTokenStore, consumerToken };
}

/** A parent session, taken so it lives in history as a real run does, on the stage and ticket it works. */
async function seedParent(world, { kind, issueIdentifier }) {
  const parent = await world.store.addItem(URL_KEY, { prompt: 'parent work', kind, issueIdentifier, harness: 'claude-code' });
  await world.store.takeItem(parent._id, URL_KEY, 'orchestrator');
  return parent._id;
}

/** A child reporting to `parentId`, taken by the consumer token (dispatch route) or the runner (runner route). */
async function seedChild(world, parentId, { kind, route }) {
  const child = await world.store.addItem(URL_KEY, {
    prompt: 'child work', kind, issueIdentifier: 'LIN-42', subscription: 'terminal-only', reportsTo: parentId
  });
  if (route === 'dispatch') await world.store.takeItem(child._id, URL_KEY, 'consumer');
  else await world.store.takeItem(child._id, URL_KEY, 'runner', RUNNER_TOKEN_ID);
  return child._id;
}

function dispatchApp(world) {
  const app = express();
  app.use(express.json());
  app.use(createDispatchRoutes({
    dispatchQueueStore: world.store,
    dispatchTokenStore: world.dispatchTokenStore,
    workspaceFromUrl: (req, res, next) => { req.workspace = { urlKey: req.params.urlKey }; next(); },
    userPreferencesStore: {},
    harbourFeedbackTokenStore: null,
    proxyTokenStore: world.tokenStore
  }));
  return app;
}

function runnerApp(world) {
  const app = express();
  app.use(express.json());
  app.use(createProxyRunnerRoutes({
    proxyLimiter: (req, res, next) => next(),
    authenticateProxyToken: (req, res, next) => {
      req.proxyUrlKey = URL_KEY;
      req.proxyTokenLabel = 'runner';
      req.proxyTokenId = RUNNER_TOKEN_ID;
      req.proxyCreatedBy = OWNER;
      next();
    },
    requireGrant: () => (req, res, next) => next(),
    logEvent: () => {},
    dispatchQueueStore: world.store,
    dispatchTokenStore: {},
    proxyTokenStore: world.tokenStore,
    workspaceHaltStore: {}
  }));
  return app;
}

async function post(app, path, body, bearer) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body)
    });
    const text = await res.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed };
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

/** The one wake row a feedback write enqueued for `parentId`. */
function wakeFor(world, parentId) {
  const wakes = [...world.collection._docs, ...world.historyCollection._docs]
    .filter(d => d.kind === 'wake' && d.followUpTo === parentId);
  assert.equal(wakes.length, 1, 'the wake enqueued exactly once');
  return wakes[0];
}

/** The stamp the wake's own bootstrap exchanges to: mint -> exchange -> validate, no stubs. */
async function exchangedStamp(world, bootstrapToken) {
  assert.ok(bootstrapToken, 'the wake carries its own bootstrap');
  const working = await world.tokenStore.exchangeBootstrapToken(bootstrapToken);
  assert.ok(working?.token, 'the wake bootstrap exchanges for a working token');
  const validated = await world.tokenStore.validateToken(working.token);
  return { writes: validated.writes, writesTarget: validated.writesTarget };
}

const ROUTES = {
  dispatch: { path: (id) => `/api/dispatch/feedback/${id}`, bearer: (world) => world.consumerToken, app: dispatchApp },
  runner: { path: (id) => `/api/proxy/runner/feedback/${id}`, bearer: () => 'runner-bearer', app: runnerApp }
};

for (const route of ['dispatch', 'runner']) {
  const { path, bearer, app } = ROUTES[route];

  describe(`LIN-4468 review F1 — ${route} route: the wake token takes the RESUMED parent's stage`, () => {
    test('a work parent woken by a restricted child mints an unrestricted wake (the parent\'s stage, not the child\'s)', async () => {
      const world = await makeWorld();
      const parentId = await seedParent(world, { kind: 'implementation', issueIdentifier: 'LIN-9' });
      const childId = await seedChild(world, parentId, { kind: 'survey-task', route });
      const res = await post(app(world), path(childId), { message: '[done] surveyed' }, bearer(world));
      assert.equal(res.status, 200, JSON.stringify(res.body));

      const stamp = await exchangedStamp(world, wakeFor(world, parentId).bootstrapToken);
      assert.deepEqual(stamp, { writes: null, writesTarget: null });
    });

    test('a restricted parent woken by a work child keeps its own stage and its own ticket, not the child\'s', async () => {
      const world = await makeWorld();
      const parentId = await seedParent(world, { kind: 'look-into', issueIdentifier: 'LIN-9' });
      const childId = await seedChild(world, parentId, { kind: 'implementation', route });
      const res = await post(app(world), path(childId), { message: '[done] built' }, bearer(world));
      assert.equal(res.status, 200, JSON.stringify(res.body));

      const stamp = await exchangedStamp(world, wakeFor(world, parentId).bootstrapToken);
      assert.deepEqual(stamp, { writes: 'none', writesTarget: 'LIN-9' });
    });

    test('a restricted parent woken by a restricted child takes the parent\'s stage, never the child\'s', async () => {
      const world = await makeWorld();
      const parentId = await seedParent(world, { kind: 'look-into', issueIdentifier: 'LIN-9' });
      const childId = await seedChild(world, parentId, { kind: 'survey-task', route });
      const res = await post(app(world), path(childId), { message: '[done] surveyed' }, bearer(world));
      assert.equal(res.status, 200, JSON.stringify(res.body));

      const stamp = await exchangedStamp(world, wakeFor(world, parentId).bootstrapToken);
      assert.deepEqual(stamp, { writes: 'none', writesTarget: 'LIN-9' });
    });
  });
}

describe('LIN-4468 review F2 — enqueueFollowUp: a restricted kind takes its own writes and the parent\'s ticket', () => {
  async function followUp(world, { parentId, kind }) {
    return enqueueFollowUp({
      dispatchQueueStore: world.store,
      workspacePreferencesStore: null,
      proxyTokenStore: world.tokenStore,
      urlKey: URL_KEY,
      prompt: 'look at the ticket',
      baseUrl: 'http://127.0.0.1',
      dispatchedBy: OWNER,
      ownerCheck: async () => ({ status: 'owner' }),
      workspaceId: 'ws-1',
      followUpTo: parentId,
      target: 'cli',
      force: true,
      runId: parentId,
      kind
    });
  }

  test('a survey-task follow-up of a look-into parent on LIN-9 mints one-comment on LIN-9', async () => {
    const world = await makeWorld();
    const parentId = await seedParent(world, { kind: 'look-into', issueIdentifier: 'LIN-9' });
    const outcome = await followUp(world, { parentId, kind: 'survey-task' });
    assert.equal(outcome.status, 200, JSON.stringify(outcome.body));

    const row = world.collection._docs.find(d => d._id === outcome.body.itemId);
    const stamp = await exchangedStamp(world, row.bootstrapToken);
    assert.deepEqual(stamp, { writes: 'one-comment', writesTarget: 'LIN-9' }, 'its own kind\'s writes, the parent\'s ticket');
  });

  test('an implementation follow-up of a look-into parent is unstamped: it takes its own kind, not its parent\'s', async () => {
    const world = await makeWorld();
    const parentId = await seedParent(world, { kind: 'look-into', issueIdentifier: 'LIN-9' });
    const outcome = await followUp(world, { parentId, kind: 'implementation' });
    assert.equal(outcome.status, 200, JSON.stringify(outcome.body));

    const row = world.collection._docs.find(d => d._id === outcome.body.itemId);
    const stamp = await exchangedStamp(world, row.bootstrapToken);
    assert.deepEqual(stamp, { writes: null, writesTarget: null });
  });
});

describe('LIN-4468 — a held wake\'s release takes the RESUMED parent\'s stage (server.js factory)', () => {
  const TOKEN = 'token-a';
  const DONE = '[done] Built LIN-7. PR https://github.com/o/r/pull/12 is green.';

  /** A store bound to the real held-wake factory, and the leftover step that holds a build's wake. */
  async function heldWorld() {
    const world = await makeWorld();
    world.store.setWakeCredentialProvisionerFactory(buildHeldWakeProvisionerFactory({
      proxyTokenStore: world.tokenStore, baseUrl: 'http://127.0.0.1', store: world.store
    }));
    const step = createLeftoverStep({
      dispatchStore: world.store,
      ownerCheck: async () => ({ status: 'owner' }),
      haltReader: async () => null,
      resolveWorkspaceId: async () => 'ws-1',
      log: () => {}
    });
    world.hook = step.forRequest({ baseUrl: 'http://127.0.0.1', workspaceId: 'ws-1' });
    return world;
  }

  /** A parent on `kind`, a stage build reporting to it, the build's [done] held behind a queued leftover row. */
  async function heldBuild(world, { kind, issueIdentifier }) {
    const parent = await world.store.addItem(URL_KEY, { prompt: 'parent work', kind, issueIdentifier, harness: 'claude-code', dispatchedBy: OWNER });
    await world.store.takeItem(parent._id, URL_KEY, 'orchestrator');
    const build = await world.store.addItem(URL_KEY, {
      prompt: 'build it', kind: 'implementation', promptName: 'implementation', issueIdentifier: 'LIN-7',
      target: 'cli', dispatchedBy: OWNER, subscription: 'terminal-only', reportsTo: parent._id
    });
    await world.store.takeItem(build._id, URL_KEY, TOKEN);
    await world.store.addFeedback(build._id, URL_KEY, { message: DONE }, TOKEN, undefined, { wakeHook: world.hook });
    const all = () => [...world.collection._docs, ...world.historyCollection._docs];
    assert.equal(all().filter(d => d.kind === 'wake' && d.followUpTo === parent._id).length, 0, 'the build wake is held');
    const leftover = world.collection._docs.find(d => d.kind === 'leftover');
    assert.ok(leftover, 'a leftover row holds the wake');
    return { parentId: parent._id, leftover };
  }

  test('a restricted parent woken by a held wake\'s release keeps its own stage and ticket', async () => {
    const world = await heldWorld();
    const { parentId, leftover } = await heldBuild(world, { kind: 'look-into', issueIdentifier: 'LIN-9' });
    await world.store.removeItem(URL_KEY, leftover._id);

    const stamp = await exchangedStamp(world, wakeFor(world, parentId).bootstrapToken);
    assert.deepEqual(stamp, { writes: 'none', writesTarget: 'LIN-9' });
  });

  test('a work parent woken by a held wake\'s release is unrestricted, as before', async () => {
    const world = await heldWorld();
    const { parentId, leftover } = await heldBuild(world, { kind: 'autopilot', issueIdentifier: 'LIN-9' });
    await world.store.removeItem(URL_KEY, leftover._id);

    const stamp = await exchangedStamp(world, wakeFor(world, parentId).bootstrapToken);
    assert.deepEqual(stamp, { writes: null, writesTarget: null });
  });

  test('the held-wake token is refused a comment by the proxy over HTTP: the allowance names none, and nothing is written', async () => {
    const world = await heldWorld();
    const { parentId, leftover } = await heldBuild(world, { kind: 'look-into', issueIdentifier: 'LIN-9' });
    await world.store.removeItem(URL_KEY, leftover._id);

    const wake = wakeFor(world, parentId);
    assert.ok(wake.bootstrapToken, 'the held wake carries its own bootstrap');
    const working = await world.tokenStore.exchangeBootstrapToken(wake.bootstrapToken);
    const identity = await world.tokenStore.validateToken(working.token);
    const comments = [];
    const provider = {
      ...makeFakeProvider(),
      issueWriteGuard: async () => ({ id: 'uuid-9', trashed: false, team: { id: 't1' } }),
      createComment: async (_token, issueId, body) => { comments.push({ issueId, body }); return { id: 'c1', body }; }
    };
    const app = buildApp({ proxyTokenStore: { ...BASE_DEPS().proxyTokenStore, validateToken: async () => identity }, provider });
    const res = await call(app, 'POST', '/api/proxy/issues/LIN-9/comments', { body: { body: 'a finding' } });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.match(res.body.error, /write allowance \(none\)/, JSON.stringify(res.body));
    assert.deepEqual(comments, [], 'nothing written');
  });

  test('a held-wake release with no producing-build id mints nothing: it is refused, never minted unstamped', async () => {
    const world = await heldWorld();
    const minted = [];
    const realCreate = world.tokenStore.createToken.bind(world.tokenStore);
    world.tokenStore.createToken = async (...args) => { minted.push(args); return realCreate(...args); };
    const provision = buildHeldWakeProvisionerFactory({ proxyTokenStore: world.tokenStore, baseUrl: 'http://127.0.0.1', store: world.store })({ urlKey: URL_KEY, createdBy: OWNER, itemId: undefined });
    const outcome = await provision('claude-code', null);
    assert.equal(outcome.token, null, 'no token');
    assert.match(outcome.reason, /wake parent unresolvable/);
    assert.deepEqual(minted, [], 'no bootstrap was minted');
  });
});

describe('LIN-4492 — a wake carries the RESUMED parent\'s run (credential at the mint boundary, row through getItemStatus)', () => {
  /** A parent stage row dispatched THROUGH THE FACTORY, so it has `passId === its _id`; then taken. */
  async function seedFactoryParent(world, { kind = 'implementation', issueIdentifier = 'LIN-9' } = {}) {
    const parent = await createDispatchItem({
      store: world.store, urlKey: URL_KEY, kind, prompt: 'parent work', applyDefaultHarness: false,
      fields: { promptName: kind, issueIdentifier, harness: 'claude-code', dispatchedBy: OWNER }
    });
    assert.equal(parent.passId, parent._id, 'seed: the factory gave the stage row its own id as its run');
    await world.store.takeItem(parent._id, URL_KEY, 'orchestrator');
    return parent._id;
  }

  test('a child\'s [done] wakes the parent: the wake mint carries origin dispatch and the PARENT\'s run, and so does the wake row', async () => {
    const world = await makeWorld();
    const minted = [];
    const realCreate = world.tokenStore.createToken.bind(world.tokenStore);
    world.tokenStore.createToken = async (urlKey, options) => { minted.push(options); return realCreate(urlKey, options); };
    const realGrant = world.tokenStore.mintGrantBootstrap.bind(world.tokenStore);
    world.tokenStore.mintGrantBootstrap = async (args) => { minted.push(args); return realGrant(args); };

    const parentId = await seedFactoryParent(world);
    const childId = await seedChild(world, parentId, { kind: 'survey-task', route: 'dispatch' });
    const childRow = [...world.collection._docs, ...world.historyCollection._docs].find(d => d._id === childId);
    assert.ok(!childRow.passId, 'seed: the reporting child has no run of its own, so a run on the wake can only be the parent\'s');

    const provision = buildHeldWakeProvisionerFactory({
      proxyTokenStore: world.tokenStore, baseUrl: 'http://127.0.0.1', store: world.store
    })({ urlKey: URL_KEY, createdBy: OWNER, itemId: childId });
    const written = await world.store.addFeedback(childId, URL_KEY, { message: '[done] surveyed' }, 'consumer', provision);
    assert.ok(written, 'the feedback write landed (the consumer took the child)');

    assert.equal(minted.length, 1, 'exactly one wake credential was minted');
    assert.equal(minted[0].origin, 'dispatch');
    assert.equal(minted[0].passId, parentId, 'the wake credential names the run it resumes');

    const wake = wakeFor(world, parentId);
    const status = await world.store.getItemStatus(URL_KEY, wake._id);
    assert.equal(status.passId, parentId, 'the wake row, read back through getItemStatus, carries the parent\'s run');

    // And the exchanged working token the woken session actually holds.
    const working = await world.tokenStore.exchangeBootstrapToken(wake.bootstrapToken);
    const validated = await world.tokenStore.validateToken(working.token);
    assert.equal(validated.origin, 'dispatch');
    assert.equal(validated.passId, parentId);
  });
});
