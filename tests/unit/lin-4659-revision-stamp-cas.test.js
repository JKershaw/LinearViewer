/**
 * LIN-4659 (LIN-1522 plan D4, witness W1): every compare-and-set on a stored
 * credential matches an opaque revision stamp, never a secret value, and is
 * safe on rows that have no stamp yet.
 *
 * Runs on a real MangoDB engine (`tests/fixtures/mango-tmpdir.js`): inline
 * doubles ignore operators, and the unstamped-row rule depends on how the
 * engine matches `{stamp: null}` against an absent field.
 *
 * Every W1 case runs on two engines:
 *
 * - **plain**: the collection as production has it today (plaintext).
 * - **sealed**: a stand-in for LIN-1522 piece 3's randomised encryption. Every
 *   write of a secret (`token`, `refreshToken`, a Connection's
 *   `credentials.token`) stores a fresh random form of it, reads open it again,
 *   and filters reach the engine exactly as written. A filter that compares a
 *   secret by value can therefore never match, which is the way a build that
 *   still filters on a secret value breaks once encryption lands.
 *
 * What fails on a build that filters on a secret value (recorded in the PR,
 * by mutating the stores' expectation helpers back to a value compare):
 * every case where a CAS must WIN fails on the sealed engine (it misses, and
 * the rotated token is lost); every case where a CAS must LOSE to a write that
 * kept the same secret bytes (a re-consent that returns the same refresh token,
 * a fresher mirror write with the same access token) fails on the plain engine
 * (the value compare cannot see the change). The unstamped-row cases fail on a
 * build that matches only on the stamp (no legacy branch).
 *
 * Unstamped rows are inserted RAW, as production rows look before this change;
 * every other record goes through `put`/`putByConnection`/`link`, which mint
 * a stamp.
 */
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { OwnerCredentialStore, ownerCredentialExpectation, pendingSpendIsAbout } from '../../lib/owner-credential-store.js';
import { ConnectionStore, connectionExpectation } from '../../lib/connection-store.js';
import { refreshOwnerCredential, _resetInflightForTests } from '../../lib/workspace-token-refresh.js';
import { createConnectionRefresher } from '../../lib/connection-credential.js';
import { TokenRefreshError, LINEAR_REFRESH_TOKEN_REUSE_GRACE_MS } from '../../lib/token-refresh.js';

const HOUR = 3600_000;
const PAST_GRACE = () => new Date(Date.now() - LINEAR_REFRESH_TOKEN_REUSE_GRACE_MS - 60_000);

// ---------------------------------------------------------------------------
// The sealed engine: a randomised envelope at the collection boundary.
// ---------------------------------------------------------------------------

const SEALED = 'sealed:';
const seal = (v) => (typeof v === 'string' ? `${SEALED}${randomUUID()}:${v}` : v);
const unseal = (v) => (typeof v === 'string' && v.startsWith(SEALED) ? v.slice(v.indexOf(':', SEALED.length) + 1) : v);

function sealSet(set) {
  if (!set) return set;
  const out = { ...set };
  for (const key of ['token', 'refreshToken', 'credentials.token']) {
    if (key in out) out[key] = seal(out[key]);
  }
  if (out.credentials && typeof out.credentials === 'object' && 'token' in out.credentials) {
    out.credentials = { ...out.credentials, token: seal(out.credentials.token) };
  }
  return out;
}

function unsealDoc(doc) {
  if (!doc) return doc;
  const out = { ...doc };
  for (const key of ['token', 'refreshToken']) if (key in out) out[key] = unseal(out[key]);
  if (out.credentials && typeof out.credentials === 'object') {
    out.credentials = { ...out.credentials, token: unseal(out.credentials.token) };
    if (out.credentials.token === undefined) delete out.credentials.token;
  }
  return out;
}

/** Wrap a real collection so every secret is stored in a fresh random form. Filters pass through untouched. */
function sealedCollection(raw) {
  return {
    raw,
    async findOne(filter, options) { return unsealDoc(await raw.findOne(filter, options)); },
    find(filter, options) {
      const cursor = raw.find(filter, options);
      return { async toArray() { return (await cursor.toArray()).map(unsealDoc); } };
    },
    async updateOne(filter, update, options) {
      return raw.updateOne(filter, { ...update, ...(update.$set ? { $set: sealSet(update.$set) } : {}) }, options);
    },
    deleteOne: (...a) => raw.deleteOne(...a),
    deleteMany: (...a) => raw.deleteMany(...a),
    countDocuments: (...a) => raw.countDocuments(...a),
  };
}

const ENGINES = [
  { name: 'plain', wrap: (raw) => raw },
  { name: 'sealed (randomised envelope)', wrap: sealedCollection },
];

// ---------------------------------------------------------------------------
// Grants and timing helpers
// ---------------------------------------------------------------------------

/** A promise gate that opens once `n` callers have arrived. */
function barrier(n) {
  let arrived = 0;
  let open;
  const opened = new Promise((r) => { open = r; });
  return async () => {
    arrived += 1;
    if (arrived >= n) open();
    await opened;
  };
}

const invalidGrant = () => new TokenRefreshError('invalid_grant', 'EXPIRED');

describe('LIN-4659 W1: compare-and-set on a revision stamp, never a secret value', () => {
  const harness = createMangoTmpdir('lin-4659-');
  before(() => harness.connect());
  after(() => harness.close());
  beforeEach(() => _resetInflightForTests());

  for (const engine of ENGINES) {
    function world() {
      const db = harness.freshDb();
      const ownerRaw = db.collection('owner-credentials');
      const connRaw = db.collection('connections');
      return {
        ownerRaw,
        connRaw,
        owner: new OwnerCredentialStore({ collection: engine.wrap(ownerRaw) }),
        conn: new ConnectionStore({ collection: engine.wrap(connRaw) }),
        acct: randomUUID(),
        urlKey: `acme-${randomUUID().slice(0, 8)}`,
      };
    }
    const cred = (refreshToken, token = `access-${refreshToken}`, extra = {}) => ({
      provider: 'linear', scope: 'org-1', token, refreshToken, tokenExpiresAt: Date.now() + HOUR, ...extra,
    });
    const refresh = (w, exchange) => refreshOwnerCredential({
      ownerAccountId: w.acct, urlKey: w.urlKey, provider: 'linear', refreshAccessToken: exchange, store: w.owner,
    });

    describe(`on the ${engine.name} engine`, () => {
      // ---------------------------------------------------------------------
      // Two refreshers on a real engine: one wins, the loser converges.
      // ---------------------------------------------------------------------
      test('two refreshers (two instances, no shared single-flight), both exchanges succeed: one CAS wins, the loser converges on the winner', async () => {
        const w = world();
        await w.owner.put(w.acct, w.urlKey, cred('R0'));
        const before = await w.owner.get(w.acct, w.urlKey, 'linear');
        const gate = barrier(2);
        let n = 0;
        const exchange = async (rt) => {
          assert.equal(rt, 'R0');
          const i = ++n;
          await gate(); // both have read and marked before either writes
          return { access_token: `T${i}`, refresh_token: `R${i}`, expires_in: 3600 };
        };
        const a = refresh(w, exchange);
        _resetInflightForTests(); // the second instance does not share the first's single-flight
        const b = refresh(w, exchange);
        const [ra, rb] = await Promise.all([a, b]);

        const stored = await w.owner.get(w.acct, w.urlKey, 'linear');
        assert.ok(['R1', 'R2'].includes(stored.refreshToken), `a rotated token landed (got ${stored.refreshToken})`);
        assert.equal(ra.refreshToken, stored.refreshToken, 'refresher A ends on what is stored');
        assert.equal(rb.refreshToken, stored.refreshToken, 'refresher B ends on what is stored');
        assert.ok(stored.stamp && stored.stamp !== before.stamp, 'the winning write minted a fresh stamp');
        assert.equal(stored.pendingSpend, null, 'the winning write cleared the spend marker');
      });

      test('two refreshers, the loser\'s exchange is refused (invalid_grant): it converges on the winner and never reports revocation', async () => {
        const w = world();
        await w.owner.put(w.acct, w.urlKey, cred('R0'));
        const bothRead = barrier(2);
        let winnerDone;
        const winnerLanded = new Promise((r) => { winnerDone = r; });
        // Each refresher has its own exchange, so the roles never depend on
        // which one reaches the provider first.
        const winnerExchange = async () => {
          await bothRead();
          return { access_token: 'T1', refresh_token: 'R1', expires_in: 3600 };
        };
        const loserExchange = async () => {
          await bothRead();
          await winnerLanded;
          throw invalidGrant(); // R0 was already spent by the winner
        };
        const a = refresh(w, winnerExchange).then((r) => { winnerDone(); return r; });
        _resetInflightForTests();
        const b = refresh(w, loserExchange);
        const [ra, rb] = await Promise.all([a, b]);
        assert.equal(ra.refreshToken, 'R1');
        assert.equal(rb.refreshToken, 'R1', 'the loser adopts the winner\'s rotation');
        assert.equal((await w.owner.get(w.acct, w.urlKey, 'linear')).refreshToken, 'R1');
      });

      test('two connection refreshers (two instances) on one connection-keyed record: one wins, the loser converges', async () => {
        const w = world();
        await w.conn.link(w.acct, 'linear', 'org-1', { token: 'old', tokenExpiresAt: Date.now() - 1 }, { urlKey: w.urlKey, provider: 'linear', scope: 'org-1' });
        const connectionId = w.conn._id(w.acct, 'linear', 'org-1');
        await w.owner.putByConnection(connectionId, { accountId: w.acct, ...cred('R0', 'old') });
        const gate = barrier(2);
        let n = 0;
        const exchange = async () => {
          const i = ++n;
          await gate();
          return { access_token: `T${i}`, refresh_token: `R${i}`, expires_in: 3600 };
        };
        const one = createConnectionRefresher({ connectionStore: w.conn, ownerCredentialStore: w.owner, resolveExchange: () => exchange });
        const two = createConnectionRefresher({ connectionStore: w.conn, ownerCredentialStore: w.owner, resolveExchange: () => exchange });
        const [ra, rb] = await Promise.all([one(connectionId, w.acct), two(connectionId, w.acct)]);
        const stored = await w.owner.getByConnection(connectionId);
        assert.ok(['R1', 'R2'].includes(stored.refreshToken));
        assert.equal(ra.refreshToken, stored.refreshToken);
        assert.equal(rb.refreshToken, stored.refreshToken);
      });

      // ---------------------------------------------------------------------
      // A relink during a refresh loses.
      // ---------------------------------------------------------------------
      test('a relink during a refresh wins: the refresher\'s CAS loses and it converges on the relinked credential', async () => {
        const w = world();
        await w.owner.put(w.acct, w.urlKey, cred('R0'));
        const exchange = async () => {
          await w.owner.put(w.acct, w.urlKey, cred('R-relink', 'access-relink', { scope: 'org-1-new' }));
          return { access_token: 'T1', refresh_token: 'R1', expires_in: 3600 };
        };
        const result = await refresh(w, exchange);
        const stored = await w.owner.get(w.acct, w.urlKey, 'linear');
        assert.equal(stored.refreshToken, 'R-relink', 'the relink is never clobbered');
        assert.equal(result.refreshToken, 'R-relink', 'the refresher adopts it');
      });

      test('a relink that keeps the same refresh token (a re-consent returning it unchanged) still wins: the stamp changed, the secret did not', async () => {
        const w = world();
        await w.owner.put(w.acct, w.urlKey, cred('R0', 'access-0', { scope: 'org-1' }));
        const exchange = async () => {
          await w.owner.put(w.acct, w.urlKey, cred('R0', 'access-reconsent', { scope: 'org-1-wider' }));
          return { access_token: 'T1', refresh_token: 'R1', expires_in: 3600 };
        };
        const result = await refresh(w, exchange);
        const stored = await w.owner.get(w.acct, w.urlKey, 'linear');
        assert.equal(stored.scope, 'org-1-wider', 'the re-consent\'s wider scope is never clobbered');
        assert.equal(stored.token, 'access-reconsent');
        assert.equal(result.token, 'access-reconsent', 'the refresher converges on the re-consent');
      });

      // ---------------------------------------------------------------------
      // The spend marker is honoured only against its own stamp.
      // ---------------------------------------------------------------------
      test('spend marker: a marker past grace for the CURRENT stamp is credential-dead (EXPIRED) and nothing is spent', async () => {
        const w = world();
        await w.owner.put(w.acct, w.urlKey, cred('R0'));
        const read = await w.owner.get(w.acct, w.urlKey, 'linear');
        await w.owner.markSpendIntent(w.acct, w.urlKey, 'linear', read);
        await w.ownerRaw.updateOne({ _id: read._id }, { $set: { 'pendingSpend.attemptedAt': PAST_GRACE() } });
        let spent = 0;
        await assert.rejects(refresh(w, async () => { spent++; return {}; }), (err) => err.code === 'EXPIRED');
        assert.equal(spent, 0);
      });

      test('spend marker: a marker left for an EARLIER stamp is not about the record, even when the refresh token is the same value', async () => {
        const w = world();
        await w.owner.put(w.acct, w.urlKey, cred('R0'));
        const crashed = await w.owner.get(w.acct, w.urlKey, 'linear');
        await w.owner.markSpendIntent(w.acct, w.urlKey, 'linear', crashed); // a refresher died after marking
        await w.ownerRaw.updateOne({ _id: crashed._id }, { $set: { 'pendingSpend.attemptedAt': PAST_GRACE() } });
        // A re-consent hands back the same refresh token: a new record, new stamp.
        await w.owner.put(w.acct, w.urlKey, cred('R0', 'access-reconsent'));
        const record = await w.owner.get(w.acct, w.urlKey, 'linear');
        assert.ok(record.pendingSpend, 'the old marker is still on the row');
        assert.equal(pendingSpendIsAbout(record), false, 'but it names the old stamp');

        const result = await refresh(w, async (rt) => ({ access_token: 'T1', refresh_token: `${rt}+`, expires_in: 3600 }));
        assert.equal(result.refreshToken, 'R0+', 'the refresh proceeds and lands, it is not reported dead');
        assert.equal((await w.owner.get(w.acct, w.urlKey, 'linear')).pendingSpend, null);
      });

      test('spend marker: marking never changes the stamp, so a refresher never loses its own CAS; a replay within grace lands', async () => {
        const w = world();
        await w.owner.put(w.acct, w.urlKey, cred('R0'));
        const read = await w.owner.get(w.acct, w.urlKey, 'linear');
        await w.owner.markSpendIntent(w.acct, w.urlKey, 'linear', read);
        const marked = await w.owner.get(w.acct, w.urlKey, 'linear');
        assert.equal(marked.stamp, read.stamp);
        assert.deepEqual(Object.keys(marked.pendingSpend).sort(), ['attemptedAt', 'stamp'], 'the marker carries no copy of the token');
        assert.equal(pendingSpendIsAbout(marked), true);
        const result = await refresh(w, async () => ({ access_token: 'T1', refresh_token: 'R1', expires_in: 3600 }));
        assert.equal(result.refreshToken, 'R1');
      });

      // ---------------------------------------------------------------------
      // Promotion finalize deletes only an unchanged staged record.
      // ---------------------------------------------------------------------
      test('promotion: finalize deletes the staged record it copied, unchanged', async () => {
        const w = world();
        await w.owner.put(w.acct, w.urlKey, cred('R0', 'access-0', { provider: 'jira' }));
        const connectionId = `${w.acct}::jira::site-1`;
        const staged = await w.owner.copyToConnection(w.acct, w.urlKey, 'jira', connectionId);
        assert.ok(staged);
        assert.equal(await w.owner.finalizePromotion(w.acct, w.urlKey, 'jira', { connectionId, staged }), true);
        assert.equal(await w.owner.get(w.acct, w.urlKey, 'jira'), null);
        assert.equal((await w.owner.getByConnection(connectionId)).refreshToken, 'R0');
      });

      test('promotion: a staged record rewritten after the copy survives finalize, even with the same refresh token', async () => {
        const w = world();
        await w.owner.put(w.acct, w.urlKey, cred('R0', 'access-0', { provider: 'jira' }));
        const connectionId = `${w.acct}::jira::site-1`;
        const staged = await w.owner.copyToConnection(w.acct, w.urlKey, 'jira', connectionId);
        await w.owner.put(w.acct, w.urlKey, cred('R0', 'access-later', { provider: 'jira', scope: 'later-grant' }));
        assert.equal(await w.owner.finalizePromotion(w.acct, w.urlKey, 'jira', { connectionId, staged }), false);
        const survivor = await w.owner.get(w.acct, w.urlKey, 'jira');
        assert.equal(survivor?.scope, 'later-grant', 'the later write is never deleted');
      });

      // ---------------------------------------------------------------------
      // A stale mirror repair never overwrites a fresher one.
      // ---------------------------------------------------------------------
      test('mirror: a repair from a row read before a fresher write is refused, even when the fresher write kept the same access token', async () => {
        const w = world();
        await w.conn.link(w.acct, 'linear', 'org-1', { token: 'M', tokenExpiresAt: 1000 });
        const id = w.conn._id(w.acct, 'linear', 'org-1');
        const observed = await w.conn.readConnectionById(id);
        // A refresh mirrors a byte-identical access token with a later expiry.
        assert.equal(await w.conn.updateCredentials(id, { token: 'M', tokenExpiresAt: 5000 }), true);
        // The stale repair (its authoritative read was older) must not land.
        assert.equal(await w.conn.mirrorCredentialIfUnchanged(id, observed, { token: 'OLD', tokenExpiresAt: 2000 }), false);
        const row = await w.conn.readConnectionById(id);
        assert.equal(row.credentials.token, 'M');
        assert.equal(row.credentials.tokenExpiresAt, 5000, 'the fresher mirror is not regressed');
      });

      test('mirror: of two repairs from the same read, the first lands (and mints a stamp), the second is refused', async () => {
        const w = world();
        await w.conn.link(w.acct, 'linear', 'org-1', { token: 'STALE', tokenExpiresAt: 1000 });
        const id = w.conn._id(w.acct, 'linear', 'org-1');
        const observed = await w.conn.readConnectionById(id);
        assert.equal(await w.conn.mirrorCredentialIfUnchanged(id, observed, { token: 'FRESH', tokenExpiresAt: 3000 }), true);
        const repaired = await w.conn.readConnectionById(id);
        assert.ok(repaired.stamp && repaired.stamp !== observed.stamp);
        assert.equal(await w.conn.mirrorCredentialIfUnchanged(id, observed, { token: 'OLDER', tokenExpiresAt: 2000 }), false);
        assert.equal((await w.conn.readConnectionById(id)).credentials.token, 'FRESH');
      });

      // ---------------------------------------------------------------------
      // Rows with no stamp yet (as every production row is at deploy).
      // ---------------------------------------------------------------------
      describe('rows with no stamp yet (inserted raw, as production rows look before this change)', () => {
        const rawOwnerRow = (w, refreshToken, extra = {}) => w.ownerRaw.insertOne({
          _id: `${w.acct}::${w.urlKey}::linear`, accountId: w.acct, urlKey: w.urlKey, ...cred(refreshToken), ...extra,
        });

        test('an unstamped owner-credentials row: the rotated token lands, the next read carries a stamp, the winner does not converge on the spent token', async () => {
          const w = world();
          await rawOwnerRow(w, 'R0');
          assert.equal((await w.owner.get(w.acct, w.urlKey, 'linear')).stamp, undefined);
          const result = await refresh(w, async (rt) => { assert.equal(rt, 'R0'); return { access_token: 'T1', refresh_token: 'R1', expires_in: 3600 }; });
          assert.equal(result.refreshToken, 'R1', 'the winner keeps its own rotation, not the spent R0');
          const stored = await w.owner.get(w.acct, w.urlKey, 'linear');
          assert.equal(stored.refreshToken, 'R1');
          assert.ok(stored.stamp, 'the winning write minted a stamp');
        });

        test('two refreshers on an unstamped row: one wins, the loser converges', async () => {
          const w = world();
          await rawOwnerRow(w, 'R0');
          const gate = barrier(2);
          let n = 0;
          const exchange = async () => { const i = ++n; await gate(); return { access_token: `T${i}`, refresh_token: `R${i}`, expires_in: 3600 }; };
          const a = refresh(w, exchange);
          _resetInflightForTests();
          const b = refresh(w, exchange);
          const [ra, rb] = await Promise.all([a, b]);
          const stored = await w.owner.get(w.acct, w.urlKey, 'linear');
          assert.ok(['R1', 'R2'].includes(stored.refreshToken));
          assert.equal(ra.refreshToken, stored.refreshToken);
          assert.equal(rb.refreshToken, stored.refreshToken);
          assert.ok(stored.stamp);
        });

        test('an unstamped connection-keyed record and Connection row: a connection refresh lands and stamps both', async () => {
          const w = world();
          const connectionId = `${w.acct}::linear::org-1`;
          await w.connRaw.insertOne({
            _id: connectionId, accountId: w.acct, provider: 'linear', unitId: 'org-1', origin: 'connection',
            credentials: { token: 'old', tokenExpiresAt: Date.now() - 1 }, referents: [{ urlKey: w.urlKey, provider: 'linear', scope: 'org-1' }],
          });
          await w.ownerRaw.insertOne({ _id: connectionId, connectionId, accountId: w.acct, ...cred('R0', 'old') });
          const refresher = createConnectionRefresher({ connectionStore: w.conn, ownerCredentialStore: w.owner, resolveExchange: () => async () => ({ access_token: 'T1', refresh_token: 'R1', expires_in: 3600 }) });
          const result = await refresher(connectionId, w.acct);
          assert.equal(result.refreshToken, 'R1');
          const record = await w.owner.getByConnection(connectionId);
          assert.equal(record.refreshToken, 'R1');
          assert.ok(record.stamp);
          const row = await w.conn.readConnectionById(connectionId);
          assert.equal(row.credentials.token, 'T1');
          assert.ok(row.stamp, 'the mirror write stamped the Connection row');
        });

        test('a legacy {refreshToken} spend marker is honoured only against an unstamped record holding that token', async () => {
          // Equal token, past grace: credential-dead, nothing spent.
          const dead = world();
          await rawOwnerRow(dead, 'R0', { pendingSpend: { refreshToken: 'R0', attemptedAt: PAST_GRACE() } });
          let spent = 0;
          await assert.rejects(refresh(dead, async () => { spent++; return {}; }), (err) => err.code === 'EXPIRED');
          assert.equal(spent, 0);

          // A different token: the marker is about an earlier credential and is ignored.
          _resetInflightForTests();
          const moved = world();
          await rawOwnerRow(moved, 'R1', { pendingSpend: { refreshToken: 'R0', attemptedAt: PAST_GRACE() } });
          assert.equal((await refresh(moved, async () => ({ access_token: 'T2', refresh_token: 'R2', expires_in: 3600 }))).refreshToken, 'R2');

          // A stamped record: a legacy marker is never about it.
          _resetInflightForTests();
          const stamped = world();
          await stamped.owner.put(stamped.acct, stamped.urlKey, cred('R0'));
          await stamped.ownerRaw.updateOne({ _id: `${stamped.acct}::${stamped.urlKey}::linear` }, { $set: { pendingSpend: { refreshToken: 'R0', attemptedAt: PAST_GRACE() } } });
          assert.equal((await refresh(stamped, async () => ({ access_token: 'T1', refresh_token: 'R1', expires_in: 3600 }))).refreshToken, 'R1');
        });

        test('a marker written onto a still-unstamped row is honoured against it: a refresher that died there is detected past grace', async () => {
          const w = world();
          await rawOwnerRow(w, 'R0');
          const crashing = Object.create(w.owner);
          crashing.putIfUnchanged = async () => { throw new Error('simulated process death before the CAS write'); };
          await assert.rejects(refreshOwnerCredential({ ownerAccountId: w.acct, urlKey: w.urlKey, provider: 'linear', store: crashing, refreshAccessToken: async () => ({ access_token: 'T1', refresh_token: 'R1', expires_in: 3600 }) }), /simulated process death/);
          const record = await w.owner.get(w.acct, w.urlKey, 'linear');
          assert.equal(record.stamp, undefined, 'marking did not stamp the row');
          assert.deepEqual(record.pendingSpend.stamp, null);
          assert.equal(pendingSpendIsAbout(record), true);
          await w.ownerRaw.updateOne({ _id: `${w.acct}::${w.urlKey}::linear` }, { $set: { 'pendingSpend.attemptedAt': PAST_GRACE() } });
          _resetInflightForTests();
          await assert.rejects(refresh(w, async () => ({})), (err) => err.code === 'EXPIRED');
        });

        test('a stampless Connection row is repaired by mirrorCredentialIfUnchanged, which stamps it; a second repair from the same read is refused', async () => {
          const w = world();
          const id = `${w.acct}::linear::org-1`;
          await w.connRaw.insertOne({ _id: id, accountId: w.acct, provider: 'linear', unitId: 'org-1', credentials: { token: 'STALE', tokenExpiresAt: 1000 } });
          const observed = await w.conn.readConnectionById(id);
          assert.equal(observed.stamp, undefined);
          assert.equal(await w.conn.mirrorCredentialIfUnchanged(id, observed, { token: 'FRESH', tokenExpiresAt: 3000 }), true);
          const row = await w.conn.readConnectionById(id);
          assert.equal(row.credentials.token, 'FRESH');
          assert.ok(row.stamp);
          assert.equal(await w.conn.mirrorCredentialIfUnchanged(id, observed, { token: 'OLDER', tokenExpiresAt: 2000 }), false);
          assert.equal((await w.conn.readConnectionById(id)).credentials.token, 'FRESH');
        });

        test('a stampless Connection row with no mirror token yet can still be repaired', async () => {
          const w = world();
          const id = `${w.acct}::linear::org-1`;
          await w.connRaw.insertOne({ _id: id, accountId: w.acct, provider: 'linear', unitId: 'org-1', credentials: {} });
          const observed = await w.conn.readConnectionById(id);
          assert.equal(await w.conn.mirrorCredentialIfUnchanged(id, observed, { token: 'FRESH', tokenExpiresAt: 3000 }), true);
          assert.equal((await w.conn.readConnectionById(id)).credentials.token, 'FRESH');
        });

        test('an unstamped staged record: finalize deletes it unchanged, and refuses once it was rewritten', async () => {
          const deleted = world();
          await deleted.ownerRaw.insertOne({ _id: `${deleted.acct}::${deleted.urlKey}::jira`, accountId: deleted.acct, urlKey: deleted.urlKey, ...cred('R0', 'a', { provider: 'jira' }) });
          const cid = `${deleted.acct}::jira::site-1`;
          const staged = await deleted.owner.copyToConnection(deleted.acct, deleted.urlKey, 'jira', cid);
          assert.ok(staged);
          assert.equal(await deleted.owner.finalizePromotion(deleted.acct, deleted.urlKey, 'jira', { connectionId: cid, staged }), true);
          assert.equal(await deleted.owner.get(deleted.acct, deleted.urlKey, 'jira'), null);

          const kept = world();
          await kept.ownerRaw.insertOne({ _id: `${kept.acct}::${kept.urlKey}::jira`, accountId: kept.acct, urlKey: kept.urlKey, ...cred('R0', 'a', { provider: 'jira' }) });
          const cid2 = `${kept.acct}::jira::site-1`;
          const staged2 = await kept.owner.copyToConnection(kept.acct, kept.urlKey, 'jira', cid2);
          await kept.owner.put(kept.acct, kept.urlKey, cred('R0', 'b', { provider: 'jira' }));
          assert.equal(await kept.owner.finalizePromotion(kept.acct, kept.urlKey, 'jira', { connectionId: cid2, staged: staged2 }), false);
          assert.ok(await kept.owner.get(kept.acct, kept.urlKey, 'jira'));
        });
      });
    });
  }
});

describe('LIN-4659: who mints a stamp, and the expectation helpers', () => {
  const harness = createMangoTmpdir('lin-4659-mint-');
  before(() => harness.connect());
  after(() => harness.close());

  test('owner records: put, patch, putByConnection and a winning CAS mint a fresh stamp; get exposes it; mark and clear leave it alone', async () => {
    const store = new OwnerCredentialStore({ collection: harness.freshDb().collection('owner-credentials') });
    const stamps = new Set();
    const stampOf = async () => (await store.get('a', 'u', 'linear')).stamp;
    await store.put('a', 'u', { provider: 'linear', refreshToken: 'R0' });
    stamps.add(await stampOf());
    await store.patch('a', 'u', 'linear', { token: 'x' });
    stamps.add(await stampOf());
    const read = await store.get('a', 'u', 'linear');
    await store.markSpendIntent('a', 'u', 'linear', read);
    await store.clearSpendIntent('a', 'u', 'linear');
    assert.equal(await stampOf(), read.stamp, 'mark/clear never change the stamp');
    assert.equal(await store.putIfUnchanged('a', 'u', read, { provider: 'linear', refreshToken: 'R1' }), true);
    stamps.add(await stampOf());
    await store.putByConnection('a::linear::org', { provider: 'linear', refreshToken: 'R' });
    stamps.add((await store.getByConnection('a::linear::org')).stamp);
    assert.equal(stamps.size, 4, 'every credential-replacing write minted a distinct stamp');
    for (const s of stamps) assert.match(s, /^[0-9a-f-]{36}$/, 'an opaque random value, not a counter');
  });

  test('connections: put (unmanaged), link, updateCredentials and the repair mint a stamp; put on a managed row and referent writes do not', async () => {
    const store = new ConnectionStore({ collection: harness.freshDb().collection('connections') });
    const id = store._id('a', 'linear', 'org');
    const stampOf = async () => (await store.readConnectionById(id)).stamp;
    await store.put('a', 'linear', 'org', { token: 't0' });
    const s1 = await stampOf();
    assert.ok(s1);
    await store.link('a', 'linear', 'org', { token: 't1' }, { urlKey: 'u', provider: 'linear', scope: 'org' });
    const s2 = await stampOf();
    assert.notEqual(s2, s1);
    await store.put('a', 'linear', 'org', { token: 'legacy' });
    assert.equal(await stampOf(), s2, 'a managed row keeps its credentials and its stamp');
    await store.addReferent(id, { urlKey: 'v', provider: 'linear', scope: 'org' });
    assert.equal(await stampOf(), s2, 'a referent write is not a credential write');
    await store.updateCredentials(id, { token: 't2', tokenExpiresAt: 10 });
    const s3 = await stampOf();
    assert.notEqual(s3, s2);
    await store.mirrorCredentialIfUnchanged(id, await store.readConnectionById(id), { token: 't3' });
    assert.notEqual(await stampOf(), s3);
  });

  test('the expectation helpers: a stamp is matched alone; a missing stamp falls back to the value read; nothing to compare is null', () => {
    assert.deepEqual(ownerCredentialExpectation({ stamp: 's', refreshToken: 'R' }), { stamp: 's' });
    assert.deepEqual(ownerCredentialExpectation({ refreshToken: 'R' }), { stamp: null, refreshToken: 'R' });
    assert.equal(ownerCredentialExpectation({}), null);
    assert.equal(ownerCredentialExpectation(null), null);
    assert.deepEqual(connectionExpectation({ stamp: 's', credentials: { token: 'M' } }), { stamp: 's' });
    assert.deepEqual(connectionExpectation({ credentials: { token: 'M' } }), { stamp: null, 'credentials.token': 'M' });
    assert.deepEqual(connectionExpectation({ credentials: {} }).stamp, null);
  });

  test('pendingSpendIsAbout: its own stamp only; legacy markers only against an unstamped record with that token', () => {
    assert.equal(pendingSpendIsAbout({ stamp: 's', pendingSpend: { stamp: 's' } }), true);
    assert.equal(pendingSpendIsAbout({ stamp: 's', pendingSpend: { stamp: 'older' } }), false);
    assert.equal(pendingSpendIsAbout({ stamp: 's', refreshToken: 'R', pendingSpend: { refreshToken: 'R' } }), false);
    assert.equal(pendingSpendIsAbout({ refreshToken: 'R', pendingSpend: { refreshToken: 'R' } }), true);
    assert.equal(pendingSpendIsAbout({ refreshToken: 'R1', pendingSpend: { refreshToken: 'R0' } }), false);
    assert.equal(pendingSpendIsAbout({ refreshToken: 'R', pendingSpend: { stamp: null } }), true);
    assert.equal(pendingSpendIsAbout({ refreshToken: 'R', pendingSpend: null }), false);
  });
});
