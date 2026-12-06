// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4662 (LIN-1522 piece 4, plan D5/D8): session rows are encrypted, fail closed on plaintext, and a pending-pick
 * carrier lives 30 minutes. Witness W6, the carrier sweep, and the background reader families on encrypted rows.
 *
 * The codec (lib/session-codec.js) seals every secret-named string anywhere in the stored copy of a session, bound
 * to the `sessions` collection, the row `_id` and the field path; the live session keeps its plaintext. A row with a
 * secret that is plaintext or does not open is dead: `MongoSessionStore.get` returns null and destroys it, and
 * `readSessionRows` skips it. Everything runs on a real MangoDB engine (`tests/fixtures/mango-tmpdir.js`): the carrier
 * sweep is a database filter and an inline double would ignore its operators.
 *
 * The other reader families are witnessed on sealed rows where their own tests live: observer sweep and pass, the
 * unattended OpenRouter key and the title resolver (tests/unit/lin-3506-expired-session-readers.test.js), the
 * credential-invariant sweep (tests/unit/lin-3124-acceptance-witness.test.js), `resolveWorkspaceAccess`
 * (tests/unit/canonical-account-resolution.test.js), and the headless refreshers with `loadSessions` (W6b,
 * tests/unit/lin-4660-session-codec.test.js). Close-out merges and the CI-wake sweep are below.
 */
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import {
  CREDENTIAL_KEY_ENV, resolveCredentialKey, installCredentialKey, isCredentialEnvelope, sealCredential,
} from '../../lib/credential-envelope.js';
import {
  SESSION_SECRET_FIELDS, SESSIONS_COLLECTION, PENDING_CARRIERS, PENDING_CARRIER_MAX_AGE_MS,
  readSessionRows, writeSessionRow, unsetStalePendingCarriers, encodeSessionRow, sessionHoldsPlaintextSecret,
} from '../../lib/session-codec.js';
import { MongoSessionStore } from '../../lib/session-store.js';
import { createHourlyCleanupRun } from '../../lib/hourly-cleanup.js';
import { createSessionWorkspaceIdResolver } from '../../lib/close-out-merges.js';
import { createTickWorkspaceResolver } from '../../lib/ci-wake-sweep.js';
import { sealSessionRow, openSessionRow } from './helpers/stored-credentials.js';

const HOUR = 3600_000;
const MIN = 60_000;

const harness = createMangoTmpdir('lin-4662-');
before(() => harness.connect());
after(() => harness.close());

let collection;
let store;
beforeEach(() => {
  collection = harness.freshDb().collection(SESSIONS_COLLECTION);
  store = new MongoSessionStore({ collection, ttl: 3600 });
});

const getSession = (sid) => new Promise((resolve, reject) => store.get(sid, (err, s) => (err ? reject(err) : resolve(s))));
const setSession = (sid, s) => new Promise((resolve, reject) => store.set(sid, s, (err) => (err ? reject(err) : resolve())));
/** `get` destroys a dead row without awaiting the delete (as it does an expired one); wait for it to land. */
async function gone(sid) {
  for (let i = 0; i < 100 && await collection.findOne({ _id: sid }); i++) await new Promise((r) => setTimeout(r, 2));
  return (await collection.findOne({ _id: sid })) === null;
}
async function withKey(b64, fn) {
  const previous = installCredentialKey(resolveCredentialKey({ NODE_ENV: 'test', [CREDENTIAL_KEY_ENV]: b64 }));
  try { return await fn(); } finally { if (previous) installCredentialKey(previous); }
}

/** Every string under a secret name in a stored value, with its path. */
function storedSecrets(value, path = 'session', secret = false, out = []) {
  if (typeof value === 'string') { if (secret) out.push([path, value]); return out; }
  if (Array.isArray(value)) { value.forEach((v, i) => storedSecrets(v, `${path}.${i}`, secret, out)); return out; }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    for (const [k, v] of Object.entries(value)) storedSecrets(v, `${path}.${k}`, SESSION_SECRET_FIELDS.includes(k), out);
  }
  return out;
}

// One sentinel per carrier a session can hold, including the ones no path list named (plan D5).
const S = {
  wsAccess: 'SENT-4662-ws-access', wsCred: 'SENT-4662-ws-cred', binding: 'SENT-4662-binding',
  apiToken: 'SENT-4662-jira-basic', orKey: 'SENT-4662-openrouter',
  mergeRefresh: 'SENT-4662-merge-refresh', mergeWsAccess: 'SENT-4662-merge-ws-access', mergeWsCred: 'SENT-4662-merge-ws-cred',
  jiraAccess: 'SENT-4662-jira-pending-access', jiraRefresh: 'SENT-4662-jira-pending-refresh',
  ghPending: 'SENT-4662-github-pending', arrayItem: 'SENT-4662-array-item',
};
function fullSession() {
  return {
    cookie: { originalMaxAge: 1000, httpOnly: true },
    accountId: 'acct',
    openRouterApiKey: S.orKey,
    workspaces: [
      { id: 'ws-1', urlKey: 'acme', provider: 'linear', accessToken: S.wsAccess, credentials: { token: S.wsCred }, tokenExpiresAt: 5,
        bindings: [{ provider: 'linear', scope: 'org', credentials: { token: S.binding, tokenExpiresAt: 5 } }] },
      { id: 'ws-2', urlKey: 'jira', provider: 'jira', bindings: [{ provider: 'jira', scope: 'https://x.atlassian.net', credentials: { email: 'e@x', apiToken: S.apiToken } }] },
    ],
    pendingMerge: { canonicalAccountId: 'acct', mergedAccountId: 'other', refreshToken: S.mergeRefresh, createdAt: Date.now(),
      workspace: { urlKey: 'acme', accessToken: S.mergeWsAccess, credentials: { token: S.mergeWsCred } } },
    jiraPending: { mode: 'new', sites: [{ cloudId: 'c1' }], accessToken: S.jiraAccess, refreshToken: S.jiraRefresh, createdAt: Date.now() },
    githubPending: { token: S.ghPending, installationId: '99' },
    token: [S.arrayItem],
  };
}

describe('W6: the encoder seals every secret by name; the live session keeps its plaintext', () => {
  test('the secret names are exactly the plan\'s list', () => {
    assert.deepEqual([...SESSION_SECRET_FIELDS], ['accessToken', 'token', 'refreshToken', 'apiToken', 'openRouterApiKey']);
  });

  test('after set the live session is unchanged (plaintext), the row holds only envelopes, and the next get returns the session', async () => {
    const live = fullSession();
    const before = structuredClone(live);
    await setSession('sid', live);
    assert.deepEqual(live, before, 'no ciphertext leaks into the live session (req.session)');

    const row = await collection.findOne({ _id: 'sid' });
    const raw = JSON.stringify(row);
    for (const [name, sentinel] of Object.entries(S)) assert.ok(!raw.includes(sentinel), `${name} is in clear in the stored row`);
    const secrets = storedSecrets(row.session);
    assert.equal(secrets.length, Object.keys(S).length, 'every carrier was stored, so the sweep above is not vacuous');
    for (const [path, value] of secrets) assert.ok(isCredentialEnvelope(value), `${path} is an envelope`);
    assert.equal(row.session.pendingMerge.createdAt, before.pendingMerge.createdAt, 'non-secret fields stay readable');
    assert.equal(row.session.workspaces[0].tokenExpiresAt, 5);

    assert.deepEqual(await getSession('sid'), before, 'the next get returns the session, opened');
  });

  test('the stored form is new on every write (randomised): no database filter can compare a session secret', async () => {
    await setSession('sid', { accountId: 'a', workspaces: [{ urlKey: 'u', accessToken: 'same' }] });
    const first = (await collection.findOne({ _id: 'sid' })).session.workspaces[0].accessToken;
    await setSession('sid', { accountId: 'a', workspaces: [{ urlKey: 'u', accessToken: 'same' }] });
    const second = (await collection.findOne({ _id: 'sid' })).session.workspaces[0].accessToken;
    assert.notEqual(first, second);
  });

  test('a live session that already holds an envelope is refused: set reports the error and stores nothing', async () => {
    const envelope = sealCredential('x', { collection: SESSIONS_COLLECTION, id: 'sid', field: 'session.accessToken' });
    await assert.rejects(setSession('sid', { accessToken: envelope }), /already an envelope/);
    assert.equal(await collection.findOne({ _id: 'sid' }), null);
    assert.throws(() => encodeSessionRow({ accountId: 'a' }), /needs the row id/);
  });
});

describe('W6: a row whose secret is plaintext or does not open is not live', () => {
  const live = () => new Date(Date.now() + HOUR);

  test('get of a plaintext row returns null and destroys it, whatever carrier holds the plaintext', async () => {
    const shapes = {
      'workspace token': { accountId: 'a', workspaces: [{ urlKey: 'u', accessToken: 'plain' }] },
      'merge carrier only': { accountId: 'a', pendingMerge: { refreshToken: 'plain', createdAt: Date.now() } },
      'jira pick only': { accountId: 'a', jiraPending: { accessToken: 'plain', createdAt: Date.now() } },
      'openrouter key': { accountId: 'a', openRouterApiKey: 'plain' },
      'string-encoded': JSON.stringify({ accountId: 'a', workspaces: [{ urlKey: 'u', accessToken: 'plain' }] }),
      'unparseable string': '{not json',
    };
    for (const [label, session] of Object.entries(shapes)) {
      const sid = `sid-${label}`;
      await collection.insertOne({ _id: sid, session, expires: live() });
      assert.equal(await getSession(sid), null, `${label}: get returns null`);
      assert.ok(await gone(sid), `${label}: the row is destroyed`);
    }
  });

  test('one plaintext secret beside sealed ones kills the whole row (never a half-opened session)', async () => {
    const row = sealSessionRow({ _id: 'sid', session: { accountId: 'a', workspaces: [{ urlKey: 'u', accessToken: 'tok' }] }, expires: live() });
    row.session.jiraPending = { accessToken: 'plain', createdAt: Date.now() };
    await collection.insertOne(row);
    assert.equal(await getSession('sid'), null);
    assert.ok(await gone('sid'));
  });

  test('a ciphertext from another row, from another field, under another key, or tampered, does not open: null, destroyed', async () => {
    const session = { accountId: 'a', workspaces: [{ urlKey: 'u', accessToken: 'tok-a', credentials: { token: 'tok-b' } }] };
    const good = sealSessionRow({ _id: 'sid-good', session, expires: live() });
    const variants = {
      'another row': { ...good, _id: 'sid-copied' },
      'another field': (() => {
        const r = structuredClone(good);
        const ws = r.session.workspaces[0];
        [ws.accessToken, ws.credentials.token] = [ws.credentials.token, ws.accessToken];
        return { ...r, _id: 'sid-swapped' };
      })(),
      'another key': await withKey(randomBytes(32).toString('base64'), async () => sealSessionRow({ _id: 'sid-otherkey', session, expires: live() })),
      tampered: (() => {
        const r = structuredClone(good);
        const v = r.session.workspaces[0].accessToken;
        r.session.workspaces[0].accessToken = v.slice(0, -1) + (v.endsWith('A') ? 'B' : 'A');
        return { ...r, _id: 'sid-tampered' };
      })(),
    };
    await collection.insertOne(good);
    for (const [label, row] of Object.entries(variants)) {
      await collection.insertOne(row);
      assert.equal(await getSession(row._id), null, `${label}: get returns null`);
      assert.ok(await gone(row._id), `${label}: the row is destroyed`);
    }
    assert.deepEqual(await getSession('sid-good'), session, 'the original row still opens');
  });

  test('a row with no secret at all is live (a fresh session that holds only its cookie)', async () => {
    await collection.insertOne({ _id: 'sid', session: { cookie: { originalMaxAge: 1 } }, expires: live() });
    assert.deepEqual(await getSession('sid'), { cookie: { originalMaxAge: 1 } });
  });

  test('readSessionRows skips dead rows, keeps sealed ones, and deletes nothing', async () => {
    await writeSessionRow(collection, 'sid-sealed', { accountId: 'a', workspaces: [{ urlKey: 'u', accessToken: 'tok' }] }, { expires: live() });
    await collection.insertOne({ _id: 'sid-plain', session: { accountId: 'b', workspaces: [{ urlKey: 'u', accessToken: 'plain' }] }, expires: live() });
    for (const options of [{}, { includeExpired: true }]) {
      const rows = await readSessionRows(collection, options);
      assert.deepEqual(rows.map((r) => r._id), ['sid-sealed']);
      assert.equal(rows[0].session.workspaces[0].accessToken, 'tok');
    }
    assert.equal(await collection.countDocuments({}), 2, 'a reader never deletes; get and the purge do');
  });

  test('sessionHoldsPlaintextSecret judges by form only: an envelope under another key is not plaintext', async () => {
    const other = await withKey(randomBytes(32).toString('base64'), async () => sealSessionRow({ _id: 's', session: { accessToken: 'x' } }));
    assert.equal(sessionHoldsPlaintextSecret(other.session), false);
    assert.equal(sessionHoldsPlaintextSecret({ accessToken: 'x' }), true);
    assert.equal(sessionHoldsPlaintextSecret(JSON.stringify({ pendingMerge: { refreshToken: 'x' } })), true);
    assert.equal(sessionHoldsPlaintextSecret({ cookie: {} }), false);
  });
});

describe('pending-pick carriers live 30 minutes (D5, long-lived residue)', () => {
  const NOW = Date.now();
  const old = NOW - PENDING_CARRIER_MAX_AGE_MS - MIN;
  const fresh = NOW - PENDING_CARRIER_MAX_AGE_MS + MIN;
  const EXPIRES = new Date(NOW + 20 * 86_400_000);

  async function seed() {
    const base = { accountId: 'a', workspaces: [{ urlKey: 'u', accessToken: 'tok' }] };
    await writeSessionRow(collection, 'old-merge', { ...base, pendingMerge: { refreshToken: 'r', createdAt: old } }, { expires: EXPIRES });
    await writeSessionRow(collection, 'old-jira', { ...base, jiraPending: { accessToken: 'j', createdAt: old } }, { expires: EXPIRES });
    await writeSessionRow(collection, 'both-old', { ...base, pendingMerge: { refreshToken: 'r', createdAt: old }, jiraPending: { accessToken: 'j', createdAt: old } }, { expires: EXPIRES });
    await writeSessionRow(collection, 'fresh', { ...base, pendingMerge: { refreshToken: 'r', createdAt: fresh }, jiraPending: { accessToken: 'j', createdAt: fresh } }, { expires: EXPIRES });
    await writeSessionRow(collection, 'no-stamp', { ...base, jiraPending: { accessToken: 'j' } }, { expires: EXPIRES });
    await writeSessionRow(collection, 'none', base, { expires: EXPIRES });
  }

  test('carriers older than 30 minutes (or with no createdAt) are unset; fresh ones stay; nothing else changes', async () => {
    await seed();
    const before = Object.fromEntries((await collection.find({}).toArray()).map((r) => [r._id, r]));
    const changed = await unsetStalePendingCarriers(collection, { now: NOW });
    assert.equal(changed, 5, 'old-merge 1, old-jira 1, both-old 2 (one update per carrier), no-stamp 1');

    const rows = Object.fromEntries((await collection.find({}).toArray()).map((r) => [r._id, r]));
    for (const id of ['old-merge', 'old-jira', 'both-old', 'no-stamp']) {
      for (const carrier of PENDING_CARRIERS) assert.equal(rows[id].session[carrier], undefined, `${id}.${carrier} is gone`);
    }
    assert.equal(rows.fresh.session.pendingMerge.createdAt, fresh);
    assert.equal(rows.fresh.session.jiraPending.createdAt, fresh);
    assert.deepEqual(rows.none, before.none);
    for (const [id, row] of Object.entries(rows)) {
      assert.equal(new Date(row.expires).getTime(), EXPIRES.getTime(), `${id}: expires is not rolled`);
      assert.equal(row.session.workspaces[0].accessToken, before[id].session.workspaces[0].accessToken, `${id}: the rest of the session is untouched, envelope for envelope`);
      const opened = openSessionRow(row);
      assert.ok(opened, `${id}: the row still opens (live)`);
      assert.equal(opened.session.workspaces[0].accessToken, 'tok');
    }
    assert.equal(await unsetStalePendingCarriers(collection, { now: NOW }), 0, 'idempotent');
  });

  test('the sweep\'s filter has an $exists:false arm, because real MongoDB\'s $lt never matches a missing createdAt (MangoDB\'s does)', async () => {
    const calls = [];
    const recording = { updateMany: async (filter, update) => { calls.push({ filter, update }); return { modifiedCount: 0 }; } };
    assert.equal(await unsetStalePendingCarriers(recording, { now: NOW }), 0);
    const cutoff = NOW - PENDING_CARRIER_MAX_AGE_MS;
    assert.deepEqual(calls, PENDING_CARRIERS.map((c) => ({
      filter: {
        [`session.${c}`]: { $type: 'object' },
        $or: [{ [`session.${c}.createdAt`]: { $lt: cutoff } }, { [`session.${c}.createdAt`]: { $exists: false } }],
      },
      update: { $unset: { [`session.${c}`]: '' } },
    })));
  });

  test('the hourly cleanup run does it (MongoSessionStore.cleanup), beside the expiry sweep', async () => {
    await seed();
    await collection.updateOne({ _id: 'none' }, { $set: { expires: new Date(Date.now() - MIN) } });
    const noop = () => ({ cleanup: async () => 0 });
    const logs = [];
    const run = createHourlyCleanupRun({
      dispatchQueueStore: noop(), freeTierStore: noop(), proxyTokenStore: noop(), observationSessionsStore: noop(),
      harbourFeedbackTokenStore: noop(), observerStateStore: noop(), observerShadowLogStore: noop(), consumerHeartbeatStore: noop(),
      sessionStore: store, logger: { log: (...a) => logs.push(a), error: (...a) => logs.push(a) },
    });
    const realLog = console.log;
    console.log = () => {};
    try { await run(); } finally { console.log = realLog; }
    assert.equal(await collection.findOne({ _id: 'none' }), null, 'the expired row is swept as before');
    assert.equal((await collection.findOne({ _id: 'old-jira' })).session.jiraPending, undefined);
    assert.equal((await collection.findOne({ _id: 'old-merge' })).session.pendingMerge, undefined);
    assert.ok((await collection.findOne({ _id: 'fresh' })).session.jiraPending);
  });
});

describe('background readers work on encrypted rows and skip dead ones', () => {
  const T = Date.now();
  async function seedTwo() {
    await collection.insertOne(sealSessionRow({ _id: 'sealed', expires: new Date(T + HOUR), session: { accountId: 'a', workspaces: [{ id: 'w-enc', urlKey: 'enc', provider: 'linear', accessToken: 'tok' }] } }));
    await collection.insertOne({ _id: 'plain', expires: new Date(T + HOUR), session: { accountId: 'a', workspaces: [{ id: 'w-plain', urlKey: 'plain', provider: 'linear', accessToken: 'tok' }] } });
  }

  test('close-out merges (createSessionWorkspaceIdResolver)', async () => {
    await seedTwo();
    const resolve = createSessionWorkspaceIdResolver({ sessionsCollection: collection, now: () => T });
    assert.equal(await resolve('enc'), 'w-enc');
    assert.equal(await resolve('plain'), null, 'a plaintext row is not live');
  });

  test('the CI-wake sweep (createTickWorkspaceResolver)', async () => {
    await seedTwo();
    const resolver = createTickWorkspaceResolver({
      sessionsCollection: collection,
      resolveWorkspaceAccess: async () => ({ token: 't', scope: 's', provider: 'linear', reason: 'ok' }),
      getProviderByName: () => ({}),
      now: () => T,
    });
    resolver.reset(T);
    assert.equal((await resolver.resolve('enc', { dispatchedBy: 'a' })).workspaceId, 'w-enc');
    assert.deepEqual(await resolver.resolve('plain', { dispatchedBy: 'a' }), { skip: 'no-live-session-for-url-key' });
  });
});
