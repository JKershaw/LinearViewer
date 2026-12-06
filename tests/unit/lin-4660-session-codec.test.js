// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4660 (LIN-1522 piece 2, plan D5): the session codec, and witness W6b.
 *
 * The codec (lib/session-codec.js) is the one seam for session rows: an encoder that sanitizes the live session and
 * stores a deep copy, with its secrets sealed since LIN-4662 (piece 4), a decoder that opens them, and readers that
 * keep each caller's expiry rule. W6b drives the headless refreshers through server.js's real `persistSessionRow`
 * (its source, run in a vm context; the one-line delegation to `writeSessionContent` is also pinned below) on a real
 * MangoDB engine: the stored token must be an envelope (LIN-4662), the row's `expires` must not move, the in-memory
 * session must keep its plaintext, and the next `MongoSessionStore.get` must return the session. The encryption
 * witnesses themselves (W6, fail-closed reads, the carrier sweep) are tests/unit/lin-4662-session-encryption.test.js.
 */
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import {
  encodeSessionRow, decodeSessionRow, readSessionRows, readSessionRow, writeSessionRow, writeSessionContent, sanitizeSessionForPersist,
} from '../../lib/session-codec.js';
import * as connectionCredential from '../../lib/connection-credential.js';
import { MongoSessionStore } from '../../lib/session-store.js';
import { refreshOwnerWorkspaceToken, mirrorRefreshedCredentialIntoOwnerRows, _resetInflightForTests } from '../../lib/workspace-token-refresh.js';
import { attemptSuspectCredentialRefresh } from '../../lib/suspect-credential-refresh.js';
import { fingerprintCredential } from '../../lib/credential-diagnostics.js';
import { isCredentialEnvelope } from '../../lib/credential-envelope.js';
import { sealSessionRow, openSessionRow } from './helpers/stored-credentials.js';

const SERVER_SRC = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');

const harness = createMangoTmpdir('lin-4660-');
before(() => harness.connect());
after(() => harness.close());

let db;
let collection;
beforeEach(() => {
  _resetInflightForTests();
  db = harness.freshDb();
  collection = db.collection('sessions');
});

/**
 * server.js's own persistSessionRow: its source text is cut out of server.js and run in a vm context holding the
 * names the codec seam gives it (the way tests/unit/lin-3126-proxy-harness.js runs resolveWorkspaceAccess), so a
 * change to the real function changes what W6b exercises. `encodeSessionRow` is injected too, so a body that wrote
 * through it directly would run and fail on the `expires` assertion rather than throw a ReferenceError.
 */
function extractPersistSessionRow(src) {
  const start = src.indexOf('function persistSessionRow(');
  if (start < 0) throw new Error('function persistSessionRow not found in server.js');
  const end = src.indexOf('\n}', start);
  if (end < 0) throw new Error("could not find persistSessionRow's top-level closing brace");
  return src.slice(start, end + 2);
}
const persistSessionRowOver = (sessionsCollection) => vm.runInContext(
  `${extractPersistSessionRow(SERVER_SRC)}\npersistSessionRow`,
  vm.createContext({ sessionsCollection, writeSessionContent, encodeSessionRow }),
);

const getSession = (store, sid) => new Promise((resolve, reject) => store.get(sid, (err, s) => (err ? reject(err) : resolve(s))));
const setSession = (store, sid, s) => new Promise((resolve, reject) => store.set(sid, s, (err) => (err ? reject(err) : resolve())));

// A connection-backed workspace that carries a stray credential the D1 backstop must strip.
const connectionBackedWorkspace = () => ({
  urlKey: 'acme-conn',
  provider: 'linear',
  accessToken: 'STRAY',
  credentials: { token: 'STRAY' },
  tokenExpiresAt: 1,
  activeBinding: { provider: 'linear', scope: 'org' },
  bindings: [{ provider: 'linear', scope: 'org', connectionId: 'conn-1', credentials: { token: 'STRAY' } }],
});

describe('encodeSessionRow: sanitize the live session, store a copy', () => {
  test('the D1 backstop runs on the live session (as both writers always did) and the copy is sanitized too', () => {
    const live = { accountId: 'a', workspaces: [connectionBackedWorkspace()] };
    const stored = encodeSessionRow(live, 'sid');
    for (const s of [live, stored]) {
      assert.equal(s.workspaces[0].accessToken, undefined);
      assert.equal(s.workspaces[0].credentials, undefined);
      assert.equal(s.workspaces[0].tokenExpiresAt, undefined);
      assert.equal(s.workspaces[0].bindings[0].credentials, undefined);
    }
  });

  test('a legacy session is stored as a deep copy, equal in content once opened and sharing no object with the live one', () => {
    const live = { accountId: 'a', workspaces: [{ urlKey: 'acme', provider: 'linear', accessToken: 'tok', credentials: { token: 'tok' }, tokenExpiresAt: 5 }] };
    const stored = encodeSessionRow(live, 'sid');
    assert.deepStrictEqual(openSessionRow({ _id: 'sid', session: stored }).session, live);
    assert.notEqual(stored, live);
    assert.notEqual(stored.workspaces, live.workspaces);
    assert.notEqual(stored.workspaces[0].credentials, live.workspaces[0].credentials);
    stored.workspaces[0].credentials.token = 'changed';
    assert.equal(live.workspaces[0].credentials.token, 'tok', 'changing the copy never reaches the live session');
  });

  test('a class instance (express-session\'s Session/Cookie) is stored as its own enumerable fields; Dates copy, functions drop', () => {
    class Cookie { constructor() { this.originalMaxAge = 10; this._expires = new Date(1000); } get maxAge() { return 1; } }
    class Session { constructor() { Object.defineProperty(this, 'req', { value: { huge: true } }); this.cookie = new Cookie(); this.accountId = 'a'; this.fn = () => 1; } }
    const stored = encodeSessionRow(new Session(), 'sid');
    assert.deepStrictEqual(Object.keys(stored).sort(), ['accountId', 'cookie']);
    assert.deepStrictEqual(stored.cookie, { originalMaxAge: 10, _expires: new Date(1000) });
    assert.ok(stored.cookie._expires instanceof Date);
    assert.equal(Object.getPrototypeOf(stored), Object.prototype);
  });

  test('the sanitizer has one home: the codec (connection-credential.js no longer carries a copy or a re-export)', () => {
    assert.equal(connectionCredential.sanitizeSessionForPersist, undefined);
    assert.equal(sanitizeSessionForPersist(null), null);
    assert.equal(sanitizeSessionForPersist('x'), 'x');
  });
});

describe('the decoder and the readers', () => {
  test('decodeSessionRow returns a new row with the session opened (a string-encoded one parsed) and passes non-rows through', () => {
    const session = { accountId: 'a', workspaces: [{ urlKey: 'acme', accessToken: 'tok' }] };
    const row = sealSessionRow({ _id: 's', session, expires: new Date(5) });
    const decoded = decodeSessionRow(row);
    assert.deepStrictEqual(decoded, { _id: 's', session, expires: new Date(5) });
    assert.notEqual(decoded.session, row.session, 'a new object: the stored row keeps its envelopes');
    assert.ok(isCredentialEnvelope(row.session.workspaces[0].accessToken));
    assert.deepStrictEqual(decodeSessionRow({ _id: 's', session: '{"a":1}' }).session, { a: 1 });
    assert.equal(decodeSessionRow(null), null);
    assert.equal(decodeSessionRow(undefined), undefined);
  });

  test('readSessionRows keeps live rows judged at the caller\'s `now`; includeExpired keeps every row', async () => {
    const NOW = Date.parse('2026-12-01T00:00:00Z');
    await collection.insertOne({ _id: 'live', session: { accountId: 'a' }, expires: new Date(NOW + 1000) });
    await collection.insertOne({ _id: 'expired', session: { accountId: 'b' }, expires: new Date(NOW - 1000) });
    await collection.insertOne({ _id: 'no-expiry', session: '{"accountId":"c"}' });
    const ids = (rows) => rows.map((r) => r._id).sort();
    assert.deepStrictEqual(ids(await readSessionRows(collection, { now: NOW })), ['live', 'no-expiry']);
    assert.deepStrictEqual(ids(await readSessionRows(collection, { now: NOW - 2000 })), ['expired', 'live', 'no-expiry'], 'a tick in the past sees the row as live then');
    assert.deepStrictEqual(ids(await readSessionRows(collection, { now: NOW, includeExpired: true })), ['expired', 'live', 'no-expiry']);
  });

  test('readSessionRows judges expiry at the wall clock when no `now` is given', async () => {
    await collection.insertOne({ _id: 'future', session: { accountId: 'a' }, expires: new Date(Date.now() + 60_000) });
    await collection.insertOne({ _id: 'past', session: { accountId: 'b' }, expires: new Date(Date.now() - 60_000) });
    assert.deepStrictEqual((await readSessionRows(collection)).map((r) => r._id), ['future']);
  });

  test('readSessionRows propagates a database error (each caller keeps its own fail-soft)', async () => {
    const boom = new Error('down');
    await assert.rejects(readSessionRows({ find: () => ({ toArray: async () => { throw boom; } }) }), boom);
  });

  test('readSessionRow returns the decoded row, or no row (and whether one existed but was dead)', async () => {
    await collection.insertOne({ _id: 'sid', session: { accountId: 'a' }, expires: new Date(Date.now() + 1000) });
    assert.deepStrictEqual((await readSessionRow(collection, 'sid')).row.session, { accountId: 'a' });
    assert.deepStrictEqual(await readSessionRow(collection, 'missing'), { row: null, dead: false });
  });
});

describe('the writers', () => {
  test('writeSessionRow upserts and sets expires (MongoSessionStore.set\'s write)', async () => {
    const expires = new Date(Date.now() + 60_000);
    await writeSessionRow(collection, 'new', { accountId: 'a' }, { expires });
    const row = await collection.findOne({ _id: 'new' });
    assert.deepStrictEqual(row.session, { accountId: 'a' });
    assert.equal(new Date(row.expires).getTime(), expires.getTime());
  });

  test('writeSessionContent sets only `session`: never `expires`, never an upsert', async () => {
    const expires = new Date(Date.now() + 60_000);
    await collection.insertOne({ _id: 'sid', session: { accountId: 'a' }, expires });
    await writeSessionContent(collection, 'sid', { accountId: 'a', note: 'refreshed' });
    const row = await collection.findOne({ _id: 'sid' });
    assert.equal(row.session.note, 'refreshed');
    assert.equal(new Date(row.expires).getTime(), expires.getTime());
    await writeSessionContent(collection, 'gone', { accountId: 'x' });
    assert.equal(await collection.findOne({ _id: 'gone' }), null, 'a row deleted meanwhile (logout) is not resurrected');
  });

  test('both writers store the encoder\'s copy, never the live object', async () => {
    const written = [];
    const fake = { updateOne: async (_f, update) => { written.push(update.$set.session); return {}; } };
    const live = { accountId: 'a', workspaces: [connectionBackedWorkspace()] };
    await writeSessionRow(fake, 's', live, { expires: new Date() });
    await writeSessionContent(fake, 's', live);
    for (const stored of written) {
      assert.notEqual(stored, live);
      assert.deepStrictEqual(stored, live);
      assert.equal(stored.workspaces[0].bindings[0].credentials, undefined, 'sanitized');
    }
  });

  test('MongoSessionStore: set rolls expires and stores a sanitized copy; get reads it back; an expired row is destroyed', async () => {
    const store = new MongoSessionStore({ collection, ttl: 60 });
    const live = { accountId: 'a', workspaces: [connectionBackedWorkspace()] };
    const before = Date.now();
    await setSession(store, 'sid', live);
    const row = await collection.findOne({ _id: 'sid' });
    assert.ok(new Date(row.expires).getTime() >= before + 60_000);
    assert.ok(!JSON.stringify(row).includes('STRAY'));
    assert.deepStrictEqual(await getSession(store, 'sid'), row.session);
    await collection.updateOne({ _id: 'sid' }, { $set: { expires: new Date(Date.now() - 1000) } });
    assert.equal(await getSession(store, 'sid'), null);
    // get() fires destroy() without awaiting it (unchanged); wait for the delete to land.
    for (let i = 0; i < 50 && await collection.findOne({ _id: 'sid' }); i++) await new Promise((r) => setTimeout(r, 2));
    assert.equal(await collection.findOne({ _id: 'sid' }), null);
  });
});

describe('W6b (encryption on, LIN-4662): headless refreshers persist an envelope through the real persistSessionRow without rolling the TTL', () => {
  test('server.js\'s persistSessionRow is exactly the codec\'s TTL-preserving write, and is what the headless refreshers get', () => {
    assert.match(SERVER_SRC, /function persistSessionRow\(sid, session\) \{\n\s*return writeSessionContent\(sessionsCollection, sid, session\);\n\}/);
    assert.equal(SERVER_SRC.match(/persistSession: persistSessionRow\b/g)?.length, 2, 'refreshOwnerWorkspaceToken (resolveWorkspaceAccess) and attemptSuspectCredentialRefresh');
    assert.match(SERVER_SRC, /loadSessions: \(\) => readSessionRows\(sessionsCollection, \{ includeExpired: true \}\)/);
  });

  // Relative to the clock, never a calendar date: CI also runs the suite with the clock shifted (+400d), and a fixed
  // date would read as expired there, so `get` would rightly return null.
  const ORIGINAL_EXPIRES = new Date(Date.now() + 17 * 86_400_000);
  const FRESH_EXPIRY = Date.now() + 3_600_000;

  async function seedLegacyGitHubRow() {
    // LIN-4662: seeded as the codec writes it (secrets sealed); a plaintext seed is a dead row.
    await collection.insertOne(sealSessionRow({
      _id: 'sid-gh',
      expires: ORIGINAL_EXPIRES,
      session: {
        accountId: 'acct',
        workspaces: [{
          urlKey: 'acme-gh',
          provider: 'github',
          accessToken: 'ghs-stale',
          credentials: { token: 'ghs-stale' },
          tokenExpiresAt: Date.now() - 10_000,
          bindings: [{ provider: 'github', scope: 'octo/repo', credentials: { token: 'ghs-stale', installationId: '987' } }],
        }],
      },
    }));
  }
  const githubProvider = { async refreshCredential() { return { token: 'ghs-fresh', tokenExpiresAt: FRESH_EXPIRY, installationId: '987' }; } };
  const noLinear = async () => { throw new Error('no Linear exchange for a GitHub row'); };

  async function assertRowAfter(persistedSession) {
    const row = await collection.findOne({ _id: 'sid-gh' });
    assert.equal(new Date(row.expires).getTime(), ORIGINAL_EXPIRES.getTime(), 'the row\'s expires is unchanged (no TTL roll)');
    // LIN-4662: the stored tokens are envelopes, never the plaintext, and they open to the re-minted token.
    const stored = row.session.workspaces[0];
    for (const value of [stored.accessToken, stored.credentials.token, stored.bindings[0].credentials.token]) {
      assert.ok(isCredentialEnvelope(value), `stored as an envelope: ${value}`);
    }
    assert.ok(!JSON.stringify(row).includes('ghs-fresh') && !JSON.stringify(row).includes('ghs-stale'), 'no token in clear anywhere in the row');
    const opened = openSessionRow(row).session.workspaces[0];
    assert.equal(opened.accessToken, 'ghs-fresh', 'the re-minted token was persisted');
    assert.equal(opened.bindings[0].credentials.token, 'ghs-fresh');
    // The in-memory session the refresher holds after persisting is intact, with its plaintext.
    assert.equal(persistedSession.workspaces[0].accessToken, 'ghs-fresh');
    assert.equal(persistedSession.workspaces[0].bindings[0].credentials.token, 'ghs-fresh');
    assert.equal(persistedSession.workspaces[0].bindings[0].credentials.installationId, '987');
    const next = await getSession(new MongoSessionStore({ collection }), 'sid-gh');
    assert.ok(next, 'the next get returns the session, not null');
    assert.equal(next.workspaces[0].accessToken, 'ghs-fresh');
  }

  test('the headless doRefresh GitHub arm (refreshOwnerWorkspaceToken)', async () => {
    await seedLegacyGitHubRow();
    const persisted = [];
    const real = persistSessionRowOver(collection);
    const persistSession = async (sid, session) => { persisted.push(session); return real(sid, session); };
    const sessions = await readSessionRows(collection, { includeExpired: true });
    const result = await refreshOwnerWorkspaceToken({
      sessions, urlKey: 'acme-gh', ownerAccountId: 'acct', refreshAccessToken: noLinear, persistSession,
      resolveProvider: () => githubProvider, store: { async get() { return null; } },
    });
    assert.equal(result.token, 'ghs-fresh');
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0], sessions[0].session, 'the refresher persisted the in-memory session it read');
    await assertRowAfter(persisted[0]);
  });

  test('mirrorRefreshedCredentialIntoOwnerRows', async () => {
    await seedLegacyGitHubRow();
    const sessions = await readSessionRows(collection, { includeExpired: true });
    const ws = await mirrorRefreshedCredentialIntoOwnerRows({
      sessions, urlKey: 'acme-gh', ownerAccountId: 'acct', token: 'ghs-fresh', expiresAt: FRESH_EXPIRY, persistSession: persistSessionRowOver(collection),
    });
    assert.equal(ws.accessToken, 'ghs-fresh');
    await assertRowAfter(sessions[0].session);
  });

  test('the suspect-credential refresh (exchange arm, sessions loaded through the codec as server.js wires it)', async () => {
    await seedLegacyGitHubRow();
    let loaded = null;
    const loadSessions = async () => (loaded = await readSessionRows(collection, { includeExpired: true }));
    const result = await attemptSuspectCredentialRefresh({
      fingerprint: fingerprintCredential('ghs-stale'),
      urlKey: 'acme-gh',
      ownerAccountId: 'acct',
      provider: 'github',
      loadSessions,
      registry: { isSuspect: () => true, shouldAttemptRefresh: () => true, recordByteIdenticalRejection() {} },
      store: { async get() { return null; } },
      lifecycleEventStore: { async recordEvent() {} },
      refreshAccessToken: noLinear,
      persistSession: persistSessionRowOver(collection),
      resolveProvider: () => githubProvider,
    });
    assert.equal(result?.token, 'ghs-fresh');
    await assertRowAfter(loaded[0].session);
  });

  test('contrast: the store\'s set (the write persistSessionRow must not be) would have rolled expires', async () => {
    await seedLegacyGitHubRow();
    const [row] = await readSessionRows(collection, { includeExpired: true });
    await setSession(new MongoSessionStore({ collection }), 'sid-gh', row.session);
    const after = await collection.findOne({ _id: 'sid-gh' });
    assert.notEqual(new Date(after.expires).getTime(), ORIGINAL_EXPIRES.getTime(), 'so the expires assertion above can tell the two writes apart');
  });
});
